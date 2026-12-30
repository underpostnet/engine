/**
 * The release group: one append-only record per coordinated release of a workload, beside the deployment descriptors
 * in the lifecycle store. It references the descriptors of its components, the content release and the data-release
 * Jobs, and enforces the dependency graph of the deploy scripts: a step begins only when the steps it depends on are
 * done, a promotion only when every component matches the identities the group pinned. It is no transaction: a step
 * that cannot be undone moves a later failure to `recovery-required`. References only, never a value.
 * @module packages/underpost-cli/src/server/release/release-group.js
 * @namespace ReleaseGroup
 */

import crypto from 'node:crypto';
import fs from 'fs-extra';
import nodePath from 'node:path';
import { redactSensitiveText } from '@underpostnet/runtime/logging';
import { writeStorageFile } from '@underpostnet/runtime/storage';
import { canonicalJson, lifecycleRoot } from './lifecycle.js';

const GROUP_SCHEMA = 1;
const GROUP_ID = /^grp-\d{8}T\d{9}Z-[0-9a-f]{6}$/;

/**
 * The steps of a Cyberia release and the steps each depends on, as `deploy/dd-cyberia/sync-deploy.sh` and
 * `deploy/cyberia-{server,client}/deploy.sh` run them. The engine configures after its image (the bundle names the
 * image), runs the runtime-indexes Job and builds the content candidate on that image before its rollout, and promotes
 * the content after its pods are ready. The server starts only once the engine serves the content release of the
 * group. The client depends on no other component. `irreversible` marks a step a rollback cannot undo; `promotion` a
 * step that moves what players reach.
 * @constant {Readonly<Object<string, {after: string[], component: string, irreversible?: boolean, promotion?: boolean}>>}
 * @memberof ReleaseGroup
 */
const RELEASE_STEPS = Object.freeze({
  'engine.resolved': { component: 'engine', after: [] },
  'engine.built': { component: 'engine', after: ['engine.resolved'] },
  'engine.distributed': { component: 'engine', after: ['engine.built'] },
  'engine.configured': { component: 'engine', after: ['engine.distributed'] },
  'data.runtime-indexes': { component: 'data', after: ['engine.configured'], irreversible: true },
  'content.candidate': { component: 'content', after: ['data.runtime-indexes'] },
  'engine.candidate-ready': { component: 'engine', after: ['content.candidate'], promotion: true },
  'content.promoted': { component: 'content', after: ['engine.candidate-ready'], promotion: true },
  'engine.verified': { component: 'engine', after: ['content.promoted'] },
  'server.resolved': { component: 'server', after: [] },
  'server.built': { component: 'server', after: ['server.resolved'] },
  'server.distributed': { component: 'server', after: ['server.built'] },
  'server.configured': { component: 'server', after: ['server.distributed'] },
  'server.candidate-ready': { component: 'server', after: ['server.configured', 'engine.verified'] },
  'server.promoted': { component: 'server', after: ['server.candidate-ready'], promotion: true },
  'server.verified': { component: 'server', after: ['server.promoted'] },
  'client.resolved': { component: 'client', after: [] },
  'client.built': { component: 'client', after: ['client.resolved'] },
  'client.distributed': { component: 'client', after: ['client.built'] },
  'client.configured': { component: 'client', after: ['client.distributed'] },
  'client.candidate-ready': { component: 'client', after: ['client.configured'] },
  'client.promoted': { component: 'client', after: ['client.candidate-ready'], promotion: true },
  'client.verified': { component: 'client', after: ['client.promoted'] },
});

/** The components a group carries a deployment descriptor for. */
const DESCRIPTOR_COMPONENTS = Object.freeze(['engine', 'server', 'client']);

/**
 * The phases of a group, in order, with the step suffix each needs from every descriptor component. A phase holds once
 * every component reached it; `data-release-complete` and `content-ready` follow the data steps.
 * @constant {Readonly<Array<[string, string[]]>>}
 * @memberof ReleaseGroup
 */
const GROUP_PHASES = Object.freeze([
  ['resolved', DESCRIPTOR_COMPONENTS.map((component) => `${component}.resolved`)],
  ['built', DESCRIPTOR_COMPONENTS.map((component) => `${component}.built`)],
  ['distributed', DESCRIPTOR_COMPONENTS.map((component) => `${component}.distributed`)],
  ['configured', DESCRIPTOR_COMPONENTS.map((component) => `${component}.configured`)],
  ['data-release-complete', ['data.runtime-indexes']],
  ['content-ready', ['content.candidate']],
  ['candidate-ready', DESCRIPTOR_COMPONENTS.map((component) => `${component}.candidate-ready`)],
  ['promoted', ['content.promoted', 'server.promoted', 'client.promoted']],
  ['verified', DESCRIPTOR_COMPONENTS.map((component) => `${component}.verified`)],
]);

/** The states a group records itself; every other state derives from its steps. */
const RECORDED_STATES = Object.freeze([
  'failed-before-host-change',
  'failed-before-kubernetes-change',
  'failed-before-promotion',
  'rollback-started',
  'rolled-back',
  'rollback-failed',
  'recovery-required',
]);

/** The recorded states that end a group. */
const FINAL_STATES = Object.freeze([
  'failed-before-host-change',
  'failed-before-kubernetes-change',
  'failed-before-promotion',
  'rolled-back',
]);

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const groupIdFactory = (now = new Date()) =>
  `grp-${now.toISOString().replace(/[-:.]/g, '')}-${crypto.randomBytes(3).toString('hex')}`;
const groupDirectory = (deployId, env) => nodePath.join(lifecycleRoot(), 'release-groups', deployId, env);
const groupDigest = ({ digest, ...content }) => sha256(canonicalJson(content));

/**
 * The steps of a group that are done, begun and not done, and failed.
 * @param {object} group
 * @returns {{done: Set<string>, open: string[], failed: string[]}}
 * @memberof ReleaseGroup
 */
const stepStatus = (group) => {
  const done = new Set();
  const begun = new Set();
  const failed = new Set();
  for (const { type, step } of group.events) {
    if (type === 'begin') begun.add(step);
    if (type === 'done') done.add(step);
    if (type === 'failed') failed.add(step);
  }
  return { done, open: [...begun].filter((step) => !done.has(step) && !failed.has(step)), failed: [...failed] };
};

/**
 * The state of a group: its last recorded state, or the furthest phase all its components reached.
 * @param {object} group
 * @returns {string}
 * @memberof ReleaseGroup
 */
const groupState = (group) => {
  const recorded = group.events.filter(({ type }) => type === 'state').at(-1)?.state;
  if (recorded) return recorded;
  const { done } = stepStatus(group);
  let state = 'planned';
  for (const [phase, steps] of GROUP_PHASES) {
    if (!steps.every((step) => done.has(step))) break;
    state = phase;
  }
  return state;
};

/** Whether a group still owns its deploy id: no final state and not verified. */
const groupOpen = (group) => ![...FINAL_STATES, 'verified'].includes(groupState(group));

const readGroupFile = (path) => {
  const group = fs.readJsonSync(path);
  if (group.schema !== GROUP_SCHEMA) throw new Error(`${path} has release-group schema ${group.schema}`);
  if (group.digest !== groupDigest(group)) throw new Error(`${path} does not match its digest`);
  return group;
};

/**
 * The release groups of a deploy id in an environment, newest first.
 * @param {string} deployId
 * @param {string} env
 * @returns {object[]}
 * @memberof ReleaseGroup
 */
const releaseGroups = (deployId, env) => {
  const directory = groupDirectory(deployId, env);
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory)
    .filter((name) => GROUP_ID.test(name.replace(/\.json$/, '')))
    .map((name) => readGroupFile(nodePath.join(directory, name)))
    .sort((a, b) => b.groupId.localeCompare(a.groupId));
};

/**
 * Reads one group by id.
 * @param {string} groupId
 * @returns {object}
 * @memberof ReleaseGroup
 */
const readGroup = (groupId) => {
  if (!GROUP_ID.test(`${groupId}`)) throw new Error(`Invalid release group id "${groupId}"`);
  const root = nodePath.join(lifecycleRoot(), 'release-groups');
  for (const deployId of fs.existsSync(root) ? fs.readdirSync(root) : [])
    for (const env of fs.readdirSync(nodePath.join(root, deployId))) {
      const path = nodePath.join(root, deployId, env, `${groupId}.json`);
      if (fs.existsSync(path)) return readGroupFile(path);
    }
  throw new Error(`No release group ${groupId} in the lifecycle store`);
};

const saveGroup = (group) => {
  const written = { ...group, revision: group.events.length, updatedAt: new Date().toISOString() };
  written.state = groupState(written);
  written.digest = groupDigest(written);
  writeStorageFile(
    nodePath.join(groupDirectory(written.deployId, written.env), `${written.groupId}.json`),
    `${JSON.stringify(written, null, 2)}\n`,
  );
  return written;
};

/**
 * Plans a release group. Refuses while another group of the deploy id is open.
 * @param {{deployId: string, env: string, actor?: string, controlHost?: string}} params
 * @returns {object} The saved group.
 * @memberof ReleaseGroup
 */
const planGroup = ({ deployId, env, actor = '', controlHost = '' }) => {
  const groups = releaseGroups(deployId, env);
  const open = groups.find(groupOpen);
  if (open)
    throw new Error(`Release group ${open.groupId} of ${deployId} ${env} is ${groupState(open)}: close it first`);
  const now = new Date();
  return saveGroup({
    schema: GROUP_SCHEMA,
    groupId: groupIdFactory(now),
    deployId,
    env,
    actor,
    controlHost,
    createdAt: now.toISOString(),
    previous: groups.find((group) => groupState(group) === 'verified')?.groupId ?? '',
    components: {},
    pins: {},
    restorePoint: null,
    events: [],
  });
};

/**
 * Appends one event to a group: compare-and-swap on its revision, so a writer that read an older group is refused.
 * @param {object} group - The group as the writer read it.
 * @param {object} event
 * @param {object} [sections] - Top-level sections to merge (`components`, `pins`, `restorePoint`).
 * @returns {object} The saved group.
 * @memberof ReleaseGroup
 */
const appendGroupEvent = (group, event, sections = {}) => {
  const stored = readGroup(group.groupId);
  if (stored.revision !== group.revision)
    throw new Error(
      `Release group ${group.groupId} changed since it was read (revision ${group.revision}, now ${stored.revision})`,
    );
  if (!groupOpen(stored) && event.type !== 'state')
    throw new Error(`Release group ${group.groupId} is ${groupState(stored)}: it records no step`);
  const at = new Date().toISOString();
  const entry = { ...event, at, ...(event.error ? { error: redactSensitiveText(event.error).slice(0, 500) } : {}) };
  return saveGroup({ ...stored, ...sections, events: [...stored.events, entry] });
};

/**
 * Attaches a component deployment descriptor to a group. One descriptor per component; a component never changes.
 * @param {object} group
 * @param {{component: string, deploymentId: string}} params
 * @returns {object}
 * @memberof ReleaseGroup
 */
const attachComponent = (group, { component, deploymentId }) => {
  if (!DESCRIPTOR_COMPONENTS.includes(component)) throw new Error(`Unknown release component "${component}"`);
  const attached = group.components[component];
  if (attached && attached !== deploymentId)
    throw new Error(`Release group ${group.groupId} already holds ${component} deployment ${attached}`);
  if (attached) return group;
  return appendGroupEvent(
    group,
    { type: 'attach', component, deploymentId },
    { components: { ...group.components, [component]: deploymentId } },
  );
};

/**
 * Records the verified restore point an irreversible step of the group needs. One per group.
 * @param {object} group
 * @param {{reference: string, verifiedBy: string, at: string}} restorePoint
 * @returns {object}
 * @memberof ReleaseGroup
 */
const appendRestorePoint = (group, restorePoint) => {
  if (group.restorePoint) throw new Error(`Release group ${group.groupId} already holds a restore point`);
  for (const value of [restorePoint.reference, restorePoint.verifiedBy])
    if (!/^[\w.:/@-]{1,200}$/.test(`${value}`)) throw new Error(`"${value}" is not a restore point name`);
  return appendGroupEvent(group, { type: 'restore-point', reference: restorePoint.reference }, { restorePoint });
};

/**
 * Records the intent of a step before its side effect. Refuses a step whose dependencies are not done, an irreversible
 * step without a restore point, a step begun twice, and a promotion step while {@link groupProblems} finds any
 * difference.
 * @param {object} group
 * @param {string} step
 * @param {{intent?: object, problems?: string[]}} [options] - `problems`: the group check of a promotion step.
 * @returns {object}
 * @memberof ReleaseGroup
 */
const beginStep = (group, step, { intent = {}, problems = [] } = {}) => {
  const spec = RELEASE_STEPS[step];
  if (!spec) throw new Error(`Unknown release step "${step}"`);
  const { done, open, failed } = stepStatus(group);
  if (done.has(step) || open.includes(step)) throw new Error(`Step ${step} of ${group.groupId} is already begun`);
  if (failed.length) throw new Error(`Release group ${group.groupId} has the failed step ${failed[0]}`);
  const missing = spec.after.filter((dependency) => !done.has(dependency));
  if (missing.length) throw new Error(`Step ${step} of ${group.groupId} waits for ${missing.join(', ')}`);
  if (spec.irreversible && !group.restorePoint)
    throw new Error(`Step ${step} cannot be undone: record the verified restore point of ${group.groupId} first`);
  if (spec.promotion && problems.length)
    throw new Error(`Release group ${group.groupId} refuses ${step}: ${problems.join('; ')}`);
  return appendGroupEvent(group, { type: 'begin', step, intent });
};

/**
 * Records the result of a begun step, and pins what it produced: the first value pinned for a key is the group's.
 * @param {object} group
 * @param {string} step
 * @param {{result?: object, pins?: object, failed?: boolean, error?: string}} [options]
 * @returns {object}
 * @memberof ReleaseGroup
 */
const endStep = (group, step, { result = {}, pins = {}, failed = false, error = '' } = {}) => {
  if (!stepStatus(group).open.includes(step)) throw new Error(`Step ${step} of ${group.groupId} is not begun`);
  for (const [key, value] of Object.entries(pins))
    if (group.pins[key] !== undefined && group.pins[key] !== value)
      throw new Error(`Release group ${group.groupId} pins ${key} to ${group.pins[key]}, not ${value}`);
  return appendGroupEvent(
    group,
    { type: failed ? 'failed' : 'done', step, result, ...(error ? { error } : {}) },
    failed ? {} : { pins: { ...group.pins, ...pins } },
  );
};

/**
 * Records a state of a group: one of {@link RECORDED_STATES}.
 * @param {object} group
 * @param {string} state
 * @param {{error?: string}} [options]
 * @returns {object}
 * @memberof ReleaseGroup
 */
const recordGroupState = (group, state, { error = '' } = {}) => {
  if (!RECORDED_STATES.includes(state)) throw new Error(`A release group records no state "${state}"`);
  return appendGroupEvent(group, { type: 'state', state, ...(error ? { error } : {}) });
};

/**
 * The identities a component descriptor must share with its group: the control plane, engine-private, the pinned image
 * and the pinned configuration and Secret revisions.
 * @param {string} component
 * @param {object} descriptor
 * @returns {Object<string, string>}
 * @memberof ReleaseGroup
 */
const componentPins = (component, descriptor) => {
  const pins = {
    'controlPlane.commit': descriptor.sources?.controlPlane?.commit ?? '',
    'shared.commit': descriptor.sources?.shared?.commit ?? '',
  };
  if (descriptor.artifacts?.image?.digest) pins[`${component}.image`] = descriptor.artifacts.image.digest;
  const configuration = descriptor.configuration ?? {};
  if (configuration.digest) pins[`${component}.config`] = configuration.digest;
  if (configuration.secret?.revision) pins[`${component}.secret`] = configuration.secret.revision;
  if (configuration.release?.secret?.revision) pins['data.secret'] = configuration.release.secret.revision;
  for (const [instance, secret] of Object.entries(configuration.secrets ?? {}))
    pins[`${component}.secret.${instance}`] = secret.revision;
  if (descriptor.artifacts?.content?.release) pins['content.release'] = descriptor.artifacts.content.release;
  return Object.fromEntries(Object.entries(pins).filter(([, value]) => value));
};

/**
 * What stops a promotion of a group: a component without its descriptor, a descriptor of another group, any identity
 * that differs from the pin of the group, or a data-release Job that did not succeed on the pinned image and Secret.
 * @param {object} group
 * @param {Object<string, object>} descriptors - The component descriptors by component.
 * @param {string[]} [required] - The components the check covers.
 * @returns {string[]} Empty when the group may promote.
 * @memberof ReleaseGroup
 */
const groupProblems = (group, descriptors, required = Object.keys(group.components)) => {
  const problems = [];
  for (const component of required) {
    const descriptor = descriptors[component];
    if (!group.components[component] || !descriptor) {
      problems.push(`${component} has no deployment descriptor`);
      continue;
    }
    if (descriptor.deploymentId !== group.components[component])
      problems.push(`${component} is ${descriptor.deploymentId}, not ${group.components[component]}`);
    if (descriptor.group !== group.groupId)
      problems.push(`${descriptor.deploymentId} belongs to ${descriptor.group || 'no group'}`);
    for (const [key, value] of Object.entries(componentPins(component, descriptor)))
      if (group.pins[key] !== undefined && group.pins[key] !== value)
        problems.push(`${component} ${key} is ${value}, not ${group.pins[key]}`);
  }
  const { done } = stepStatus(group);
  for (const step of ['data.runtime-indexes', 'content.candidate'])
    if (done.has(step)) {
      const result = [...group.events].reverse().find((event) => event.type === 'done' && event.step === step).result;
      if (result.status !== 'succeeded') problems.push(`${step} ended ${result.status || 'without a status'}`);
      if (group.pins['engine.image'] && result.image !== group.pins['engine.image'])
        problems.push(`${step} ran ${result.image || 'no image'}, not ${group.pins['engine.image']}`);
      if (group.pins['data.secret'] && result.secretRevision !== group.pins['data.secret'])
        problems.push(
          `${step} read Secret revision ${result.secretRevision || 'none'}, not ${group.pins['data.secret']}`,
        );
    }
  return problems;
};

/**
 * How an open group whose run stopped is closed, from its steps and the recovery of its component descriptors. A group
 * with no side effect is failed; a group with an open step, a done irreversible step and a later failure, or a promoted
 * component without a rollback target is `recovery-required`. A promoted group whose promoted components each rolled
 * back is `rolled-back`; one whose promoted components can each roll back is `rollback-started`.
 * @param {object} group
 * @param {Object<string, object>} descriptors - The component descriptors by component.
 * @returns {{action: 'none'|'record', state?: string, reason?: string, rollback?: string[]}}
 * @memberof ReleaseGroup
 */
const groupRecoveryOf = (group, descriptors) => {
  if (!groupOpen(group) || RECORDED_STATES.includes(groupState(group)))
    return { action: 'none', state: groupState(group) };
  const { done, open, failed } = stepStatus(group);
  const required = (reason) => ({ action: 'record', state: 'recovery-required', reason });
  if (open.length) return required(`the step ${open[0]} began and recorded no result`);
  // A failed step may have made part of its change: it counts as one that happened.
  const steps = [...done, ...failed];
  const promoted = steps.filter((step) => RELEASE_STEPS[step].promotion);
  const irreversible = steps.filter((step) => RELEASE_STEPS[step].irreversible);
  if (!promoted.length) {
    if (irreversible.length) return required(`${irreversible.join(', ')} cannot be undone: check the data first`);
    if (steps.some((step) => /\.(configured)$/.test(step)))
      return { action: 'record', state: 'failed-before-promotion' };
    if (steps.some((step) => /\.(built|distributed)$/.test(step)))
      return { action: 'record', state: 'failed-before-kubernetes-change' };
    return { action: 'record', state: 'failed-before-host-change' };
  }
  if (irreversible.length)
    return required(`${irreversible.join(', ')} ran before the promotion: no automatic rollback`);
  const components = [...new Set(promoted.map((step) => RELEASE_STEPS[step].component))].filter((component) =>
    DESCRIPTOR_COMPONENTS.includes(component),
  );
  if (components.every((component) => descriptors[component]?.state === 'rolled-back'))
    return { action: 'record', state: 'rolled-back' };
  const missing = components.filter((component) => !descriptors[component]?.previous?.deploymentId);
  if (missing.length) return required(`${missing.join(', ')} has no previous verified deployment`);
  return { action: 'record', state: 'rollback-started', rollback: components };
};

export {
  DESCRIPTOR_COMPONENTS,
  GROUP_PHASES,
  RECORDED_STATES,
  RELEASE_STEPS,
  appendGroupEvent,
  appendRestorePoint,
  attachComponent,
  beginStep,
  componentPins,
  endStep,
  groupProblems,
  groupRecoveryOf,
  groupState,
  planGroup,
  readGroup,
  recordGroupState,
  releaseGroups,
  stepStatus,
};
