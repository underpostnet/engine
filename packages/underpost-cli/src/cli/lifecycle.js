/**
 * The `underpost cluster lifecycle` command: the read-only status of a kubeadm cluster, and its signed lifecycle
 * plans. A plan holds the stages its options select: the API endpoint, the Rocky Linux baseline, the Calico upgrade,
 * the Kubernetes upgrade, or the rename of the control plane. The authority plans, signs and applies a plan. Each
 * step runs as a signed `cluster-lifecycle` request on the executor of its node, which verifies the plan and runs
 * only the steps that name the node. The configuration of a rename is prepared before its plan and finished after it.
 * @module packages/underpost-cli/src/cli/lifecycle.js
 * @namespace UnderpostClusterLifecycle
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { accessAuditOf } from '../server/auth/access-audit.js';
import { authorityReasons } from '../server/auth/authorization.js';
import { sendRequest } from '../server/auth/request-client.js';
import { BASELINE_MODES, baselineClassesOf, baselineStageOf } from '../server/cluster/lifecycle-baseline.js';
import { calicoStageOf } from '../server/cluster/lifecycle-calico.js';
import { endpointStageOf } from '../server/cluster/lifecycle-endpoint.js';
import { kubernetesPathOf, kubernetesStageOf } from '../server/cluster/lifecycle-kubernetes.js';
import {
  LIFECYCLE_CAPABILITIES,
  LIFECYCLE_FILES,
  configDigestOf,
  lifecycleDirectoryOf,
  lifecyclePlanIdOf,
  lifecyclePlanOf,
  lifecycleReportOf,
  pendingStepsOf,
  readLifecyclePlan,
  readLifecycleRecord,
  recordStep,
  stepsOf,
  writeLifecyclePlan,
  writeLifecycleRecord,
  writeLifecycleReport,
} from '../server/cluster/lifecycle-plan.js';
import { renameStageOf } from '../server/cluster/lifecycle-rename.js';
import { same } from '../server/cluster/lifecycle-step.js';
import { CLUSTER_CONF_PATH } from '../server/runtime/conf.js';
import { QUIET_MS, durationText, watched } from '../server/runtime/progress.js';
import { authContext, fleetNodes, masterKeyOf, renameNodeBindings } from './auth.js';
import { grantProblems, rootConnectionOf, sameCatalog } from './commissioning.js';
import { print, readClusterConf, renameGroupMember } from './namespace.js';
import {
  finishRenamedNode,
  lastFleetSync,
  lastSyncFile,
  prepareRenamedNode,
  readNodeConfigs,
  readTopology,
} from './wireguard.js';

const logger = loggerFactory(import.meta);

/** The operations of the command. */
const LIFECYCLE_OPERATIONS = Object.freeze([
  'status',
  'prepare',
  'plan',
  'apply',
  'resume',
  'abort',
  'report',
  'finish',
]);
/** The commands that send a change of engine-private to the fleet. */
const CONFIGURATION_STEPS = Object.freeze([
  'commit and push engine-private',
  'node bin wireguard --sync --config-only',
]);
/** The port of the API server of a kubeadm control plane. */
const API_SERVER_PORT = 6443;
/** The time between two requests to a step that answers `waiting`. */
const WAIT_POLL_MS = 15 * 1000;
/** The time between two reads of the progress of a step. */
const PROGRESS_POLL_MS = 15 * 1000;
/** The fact sets each capability reads. */
const CAPABILITY_FACTS = Object.freeze({
  endpoint: [],
  baseline: ['baseline'],
  calico: ['kubernetes'],
  kubernetes: ['kubernetes', 'maintenance'],
  rename: ['rename', 'maintenance'],
});
const VERSION = /^1\.[0-9]+\.[0-9]+$/;
const CALICO_VERSION = /^3\.[0-9]+\.[0-9]+$/;
const RENAME = /^([a-z0-9]([-a-z0-9.]*[a-z0-9])?)=([a-z0-9]([-a-z0-9.]*[a-z0-9])?)$/;

const refusal = (message) => Object.assign(new Error(`[cluster-lifecycle] ${message}`), { expected: true });

/** The policy and authority key of this host; refuses a policy that does not verify. */
const verifiedPolicy = () => {
  const context = authContext();
  if (context.verified.state !== 'verified') throw refusal(`the policy of this host is ${context.verified.state}`);
  return { context, authorityKey: context.verified.policy.authority.credential.publicKey };
};

/** Refuses unless this process is the root-workstation authority. */
const requireAuthority = (context) => {
  const reasons = authorityReasons(context.verified, context.identity);
  if (reasons.length) throw refusal(`only the root-workstation authority runs this: ${reasons.join('; ')}`);
};

/** The two names of `--rename-node <from>=<to>`. */
const renameOf = (value) => {
  const match = RENAME.exec(`${value}`);
  if (!match || match[1] === match[3]) throw refusal('--rename-node is <kubernetes-node>=<new-name>');
  return { from: match[1], to: match[3] };
};

/**
 * The capabilities the options of `plan` select. A rename is a plan of its own.
 * @param {{normalizeEndpoint?: boolean, upgradeBaseline?: string, upgradeCalico?: string,
 *   upgradeKubernetes?: string, renameNode?: string}} options
 * @returns {{endpoint?: boolean, baseline?: string, calico?: string, kubernetes?: string,
 *   rename?: {from: string, to: string}}}
 * @memberof UnderpostClusterLifecycle
 */
const capabilitiesOf = (options = {}) => {
  const capabilities = {};
  if (options.normalizeEndpoint) capabilities.endpoint = true;
  if (options.upgradeBaseline !== undefined) {
    if (!BASELINE_MODES.includes(options.upgradeBaseline))
      throw refusal(`--upgrade-baseline is ${BASELINE_MODES.join(' or ')}`);
    capabilities.baseline = options.upgradeBaseline;
  }
  if (options.upgradeCalico !== undefined) {
    if (options.upgradeCalico !== 'latest' && !CALICO_VERSION.test(`${options.upgradeCalico}`))
      throw refusal('--upgrade-calico is latest or 3.<minor>.<patch>');
    capabilities.calico = options.upgradeCalico;
  }
  if (options.upgradeKubernetes !== undefined) {
    if (options.upgradeKubernetes !== 'latest' && !VERSION.test(`${options.upgradeKubernetes}`))
      throw refusal('--upgrade-kubernetes is latest or 1.<minor>.<patch>');
    capabilities.kubernetes = options.upgradeKubernetes;
  }
  if (options.renameNode !== undefined) capabilities.rename = renameOf(options.renameNode);
  if (!Object.keys(capabilities).length)
    throw refusal(
      'select a stage: --normalize-endpoint, --upgrade-baseline live|reboot, --upgrade-calico latest|<version>, ' +
        '--upgrade-kubernetes latest|<version> or --rename-node <from>=<to>',
    );
  if (capabilities.rename && Object.keys(capabilities).length > 1)
    throw refusal('a rename is a plan of its own: apply the other stages first');
  return capabilities;
};

/**
 * Whether the operator accepts that the drains of a plan delete emptyDir data. It refuses the option for a plan that
 * drains no node.
 * @param {{deleteEmptydirData?: boolean}} options
 * @param {object} capabilities - {@link capabilitiesOf}.
 * @returns {boolean}
 * @memberof UnderpostClusterLifecycle
 */
const deletesEmptyDirOf = (options, capabilities) => {
  if (!options.deleteEmptydirData) return false;
  if (capabilities.baseline !== 'reboot' && !capabilities.kubernetes && !capabilities.rename)
    throw refusal(
      '--delete-emptydir-data goes with a stage that drains a node: --upgrade-baseline reboot, ' +
        '--upgrade-kubernetes or --rename-node',
    );
  return true;
};

/** The fact sets an inventory of some capabilities reads. */
const factsOf = (capabilities, { access = false } = {}) => {
  const facts = new Set(Object.keys(capabilities).flatMap((name) => CAPABILITY_FACTS[name]));
  if (capabilities.baseline === 'reboot') facts.add('maintenance');
  if (access) facts.add('access');
  return [...facts].sort();
};

/** The cluster record of one node document: its role, management address and pinned host keys. */
const nodeRecordOf = (nodeId, { records, fleet }) => {
  const record = records.find(({ nodeName }) => nodeName === nodeId);
  const peer = fleet.find(({ nodeName }) => nodeName === nodeId);
  if (!record || !peer) return null;
  return {
    nodeId,
    kubernetesNodeName: record.kubernetesNodeName || nodeId,
    role: record.role,
    lifecycle: record.lifecycle ?? '',
    managementHost: peer.host,
    hostKeys: [...(record.sshHostKeys ?? [])].sort(),
    capabilities: peer.capabilities,
  };
};

/**
 * The cluster of an environment and its nodes: the fingerprint of conf.cluster.json, each node record of its node
 * groups with its management address and pinned host keys, and the WireGuard overlay the endpoint is never on.
 * @param {string} environment
 * @param {{sections?: object, records?: object[], fleet?: object[], topology?: object}} [sources]
 * @returns {{cluster: object, nodes: object[], config: string, tunnelAddresses: string[],
 *   wireguardInterface: string, recordOf: Function}}
 * @memberof UnderpostClusterLifecycle
 */
const clusterOf = (
  environment,
  { sections = readClusterConf(), records = readNodeConfigs(), fleet = fleetNodes(), topology = readTopology() } = {},
) => {
  const section = sections[environment];
  if (!section?.cluster) throw refusal(`conf.cluster.json declares no cluster for ${environment}`);
  const members = [...new Set(Object.values(section.groups ?? {}).flat())].sort();
  const recordOf = (nodeId) => nodeRecordOf(nodeId, { records, fleet });
  const nodes = members.map((nodeId) => {
    const node = recordOf(nodeId);
    if (!node) throw refusal(`node ${nodeId} of ${environment} has no node document`);
    return node;
  });
  const hubs = Object.values(topology ?? {});
  const tunnelAddresses = [
    ...new Set(
      hubs.flatMap((hub) => [`${hub.address}`.split('/')[0], ...(hub.peers ?? []).map(({ address }) => address)]),
    ),
  ].filter(Boolean);
  const cluster = { fingerprint: section.cluster.fingerprint, environment };
  return {
    cluster,
    nodes,
    config: configDigestOf({ cluster, groups: section.groups, nodes }),
    tunnelAddresses,
    wireguardInterface: hubs[0]?.interfaceName ?? 'wg0',
    recordOf,
  };
};

/**
 * The executor requests of the lifecycle, each to the root binding of its node.
 * @param {{scratch: string, send?: Function, connect?: Function}} params
 * @returns {{inventory: Function, progress: Function, step: Function}}
 * @memberof UnderpostClusterLifecycle
 */
const lifecycleRequestsOf = ({ scratch, send = sendRequest, connect = rootConnectionOf }) => {
  const answer = async ({ node, args, body }) => {
    const result = await send({
      connection: connect({ nodeId: node.nodeId, scratch }),
      action: 'cluster-lifecycle',
      args,
      ...(body ? { body } : {}),
      expect: sameCatalog,
    });
    if (!result.ok)
      throw refusal(`cluster-lifecycle on ${node.nodeId} failed: ${`${result.stderr}`.trim().slice(-400)}`);
    return JSON.parse(`${result.stdout}`.trim().split('\n').at(-1));
  };
  const argsOf = (stage, cluster, args) => ({
    stage,
    clusterFingerprint: cluster.fingerprint,
    endpoint: '',
    facts: [],
    planId: '',
    step: '',
    planSha256: '',
    ...args,
  });
  return {
    inventory: ({ node, cluster, endpoint, facts = [] }) =>
      answer({ node, args: argsOf('inventory', cluster, { endpoint, facts }) }),
    progress: ({ node, plan, stepId }) =>
      answer({ node, args: argsOf('progress', plan.cluster, { planId: plan.planId, step: stepId }) }),
    step: ({ node, plan, directory, stepId }) => {
      const body = nodePath.join(scratch, `${stepId}.json`);
      const data = JSON.stringify({
        plan: fs.readFileSync(nodePath.join(directory, LIFECYCLE_FILES.plan), 'utf8'),
        signature: fs.readFileSync(nodePath.join(directory, LIFECYCLE_FILES.signature), 'utf8'),
      });
      fs.writeFileSync(body, data, { mode: 0o600 });
      const planSha256 = crypto.createHash('sha256').update(data).digest('hex');
      return answer({
        node,
        args: argsOf('step', plan.cluster, { planId: plan.planId, step: stepId, planSha256 }),
        body,
      });
    },
  };
};

/**
 * The inventory of a cluster: the control-plane nodes first, then each other node that is a Kubernetes node of the
 * cluster. Each node probes the desired endpoint with the CA of the cluster. A node that does not answer is a
 * problem, not a silent gap.
 * @param {{cluster: object, nodes: object[], requests: object, facts?: string[]}} params
 * @returns {Promise<{desired: string, inventory: object[], problems: string[], absent: string[]}>}
 * @memberof UnderpostClusterLifecycle
 */
const inventoryOf = async ({ cluster, nodes, requests, facts = [] }) => {
  const controls = nodes.filter(({ role }) => role === 'control');
  if (controls.length !== 1) throw refusal(`the cluster has ${controls.length} control-plane node records, not one`);
  const desired = `${controls[0].managementHost}:${API_SERVER_PORT}`;
  const problems = [];
  const read = async (node) => {
    try {
      return { ...(await requests.inventory({ node, cluster, endpoint: desired, facts })), ...node };
    } catch (error) {
      problems.push(`${node.nodeId}: ${error.message}`);
      return null;
    }
  };
  const control = await read(controls[0]);
  if (!control?.controlPlane) {
    if (control) problems.push(`${controls[0].nodeId} holds no admin kubeconfig: it is no kubeadm control plane`);
    return { desired, inventory: control ? [control] : [], problems, absent: [] };
  }
  const members = new Set(control.controlPlane.nodes.map(({ name }) => name));
  for (const name of members)
    if (!nodes.some(({ kubernetesNodeName }) => kubernetesNodeName === name))
      problems.push(`Kubernetes node ${name} has no node record in the cluster groups`);
  const absent = nodes.filter((node) => node !== controls[0] && !members.has(node.kubernetesNodeName));
  const inventory = [control];
  for (const node of nodes.filter((node) => node !== controls[0] && members.has(node.kubernetesNodeName))) {
    const facts = await read(node);
    if (facts) inventory.push(facts);
  }
  const port = Number(
    `${control.controlPlane.controlPlaneEndpoint || control.controlPlane.endpoint}`.split(':').at(-1),
  );
  if (port && port !== API_SERVER_PORT)
    problems.push(`the endpoint port is ${port}: the endpoint stage keeps port ${API_SERVER_PORT} only`);
  return { desired, inventory, problems, absent: absent.map(({ nodeId }) => nodeId) };
};

const NO_STAGE = Object.freeze({ stage: null, blockers: [], warnings: [], interruptions: [] });

/**
 * The state of a cluster and the stage of each capability: what it would change, what stops it, what it warns about
 * and what it interrupts.
 * @param {{environment: string, scratch?: string, requests?: object, planId?: string, capabilities?: object,
 *   deleteEmptyDir?: boolean, access?: boolean, policy?: object, cluster?: object}} params - `deleteEmptyDir`:
 *   {@link deletesEmptyDirOf}; `access`: audit the host access of each node against `policy`; `cluster`: a
 *   {@link clusterOf} result to read instead of the configuration.
 * @returns {Promise<object>}
 * @memberof UnderpostClusterLifecycle
 */
const stateOf = async ({
  environment,
  scratch,
  requests = lifecycleRequestsOf({ scratch }),
  planId = '',
  capabilities = {},
  deleteEmptyDir = false,
  access = false,
  policy = null,
  cluster: given = null,
}) => {
  const { cluster, nodes, config, tunnelAddresses, wireguardInterface, recordOf } = given ?? clusterOf(environment);
  const read = await inventoryOf({ cluster, nodes, requests, facts: factsOf(capabilities, { access }) });
  const control = read.inventory.find(({ controlPlane }) => controlPlane);
  const endpoint = control
    ? endpointStageOf({ nodes: read.inventory, desired: read.desired, planId, tunnelAddresses })
    : { ...NO_STAGE, references: [] };
  const pods = control?.controlPlane?.pods ?? [];
  const budgets = control?.controlPlane?.budgets ?? [];
  const stages = {};
  if (capabilities.endpoint) stages.endpoint = endpoint;
  if (capabilities.baseline)
    stages.baseline = control
      ? baselineStageOf({
          mode: capabilities.baseline,
          inventory: read.inventory,
          pods,
          budgets,
          planId,
          wireguardInterface,
          deleteEmptyDir,
        })
      : { ...NO_STAGE, blockers: ['the plan reaches no control plane'] };
  if (capabilities.calico || capabilities.kubernetes) {
    const facts = control?.controlPlane?.kubernetes;
    if (!facts) stages.kubernetes = { ...NO_STAGE, blockers: ['the control plane reports no Kubernetes facts'] };
    if (facts && capabilities.calico)
      stages.calico = calicoStageOf({
        target: capabilities.calico,
        facts: facts.calico,
        apiServer: facts.apiServer,
        control,
        inventory: read.inventory,
      });
    if (facts && capabilities.kubernetes) {
      // The Calico stage runs first: the path counts on the release it installs.
      const calico = stages.calico?.stage?.to ?? facts.calico.version;
      const path = kubernetesPathOf({
        target: capabilities.kubernetes,
        apiServer: facts.apiServer,
        calico,
        nodes: read.inventory,
      });
      const stage = kubernetesStageOf({
        path,
        inventory: read.inventory,
        control: facts,
        calico,
        pods,
        budgets,
        planId,
        deleteEmptyDir,
      });
      stages.kubernetes = {
        ...stage,
        path,
        blockers: [...path.blockers, ...stage.blockers],
        warnings: [...stage.warnings, ...path.limits.map((limit) => `no newer target: ${limit}`)],
      };
    }
  }
  if (capabilities.rename) {
    const { from, to } = capabilities.rename;
    stages.rename = renameStageOf({
      from,
      to,
      control,
      alias: recordOf(to),
      endpointSteps: endpoint.stage?.steps.length ?? 0,
      desired: read.desired,
      pods,
      budgets,
      wireguardInterface,
      nodes: control?.controlPlane?.nodes.map(({ name }) => name) ?? [],
      planId,
      deleteEmptyDir,
    });
  }
  const audits =
    access && policy
      ? read.inventory.map((node) =>
          node.access
            ? accessAuditOf({ policy, nodeId: node.nodeId, facts: node.access })
            : { nodeId: node.nodeId, converged: false, problems: ['the node reports no access facts'], warnings: [] },
        )
      : [];
  const selected = Object.values(stages);
  return {
    cluster,
    nodes,
    config,
    recordOf,
    ...read,
    endpoint,
    stages,
    access: audits,
    blockers: [...read.problems, ...selected.flatMap(({ blockers = [] }) => blockers)],
    warnings: selected.flatMap(({ warnings = [] }) => warnings),
    interruptions: selected.flatMap(({ interruptions = [] }) => interruptions),
  };
};

/** The text of a state. */
const statusText = ({ cluster, desired, inventory, absent, endpoint, access, blockers }) =>
  [
    `Cluster   ${cluster.fingerprint} (${cluster.environment})`,
    `Endpoint  ${desired} (the management address of the control plane)`,
    '',
    'Node                            Role     Kubelet      OS          Kernel                             Booted (UTC)',
    ...inventory.map(
      (node) =>
        `${node.nodeId.padEnd(32)}${node.role.padEnd(9)}${(node.packages?.kubelet ?? '-').padEnd(13)}` +
        `${`${node.os?.id ?? ''} ${node.os?.versionId ?? ''}`.padEnd(12)}${(node.kernel?.running ?? '').padEnd(35)}` +
        `${node.kernel?.bootedAt?.slice(0, 19).replace('T', ' ') ?? '-'}`,
    ),
    ...absent.map((nodeId) => `${nodeId.padEnd(32)}not a Kubernetes node of the cluster: not inventoried`),
    '',
    'Endpoint references',
    ...endpoint.references.map(
      ({ action, node, source, value, class: kind }) =>
        `  ${action.padEnd(7)}${node.padEnd(26)}${source.padEnd(36)}${`${value}`.padEnd(30)}${kind}`,
    ),
    '',
    `Endpoint stage  ${endpoint.stage ? `${endpoint.stage.steps.length} steps` : 'nothing to change'}`,
    ...endpoint.warnings.map((warning) => `  warning  ${warning}`),
    ...endpoint.blockers.map((blocker) => `  blocked  ${blocker}`),
    '',
    'Host access (auth reconcile converges it; a fleet sync runs it)',
    ...access.flatMap(({ nodeId, converged, problems, warnings }) => [
      `  ${(converged ? 'converged' : 'drift').padEnd(11)}${nodeId}`,
      ...problems.map((problem) => `    problem  ${problem}`),
      ...warnings.map((warning) => `    warning  ${warning}`),
    ]),
    ...blockers.filter((blocker) => !endpoint.blockers.includes(blocker)).map((blocker) => `  blocked  ${blocker}`),
  ].join('\n');

/** The source pair the fleet runs: the pair of the last fleet sync of this host. */
const fleetSourceOf = () => {
  const synced = lastFleetSync();
  if (!synced)
    throw refusal(
      `this host recorded no fleet sync: run node bin wireguard --sync first (${lastSyncFile()} is absent)`,
    );
  return { engine: synced.engine.commit, enginePrivate: synced.enginePrivate.commit };
};

/** The plan record of a node: what a plan binds of it. */
const planNodeOf = ({ nodeId, kubernetesNodeName, role, managementHost, hostKeys }) => ({
  nodeId,
  kubernetesNodeName,
  role,
  managementHost,
  hostKeys,
});

/** What a plan binds of the verified policy that grants its steps. */
const planPolicyOf = ({ policy, digest }) => ({ revision: policy.revision, digest });

/**
 * Refuses a plan whose policy, source pair, configuration or node records changed since it was signed.
 * @param {object} plan - The plan as {@link readLifecyclePlan} returns it.
 * @param {{policy: object, digest: string}} verified - The policy of this host.
 * @param {{cluster?: object, source?: object}} [current] - What to compare with: the configuration and the last
 *   fleet sync of this host by default.
 * @memberof UnderpostClusterLifecycle
 */
const assertCurrent = (
  plan,
  verified,
  { cluster = clusterOf(plan.cluster.environment), source = fleetSourceOf() } = {},
) => {
  const { environment } = plan.cluster;
  if (verified.digest !== plan.policy.digest)
    throw refusal(`the policy is revision ${verified.policy.revision} since plan ${plan.planId}: plan again`);
  if (source.engine !== plan.source.engine || source.enginePrivate !== plan.source.enginePrivate)
    throw refusal(`the fleet runs ${source.engine}/${source.enginePrivate} since plan ${plan.planId}: plan again`);
  if (cluster.config !== plan.config)
    throw refusal(`the configuration of ${environment} changed since plan ${plan.planId}: plan again`);
  for (const node of plan.nodes) {
    const current = cluster.recordOf(node.nodeId);
    if (!current || !same(planNodeOf(current), node))
      throw refusal(`the node record of ${node.nodeId} changed since plan ${plan.planId}: plan again`);
  }
};

/** A scratch directory for one run; removed after it. */
const withScratch = async (work) => {
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-lifecycle-'));
  try {
    return await work(scratch);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
};

/**
 * Runs one step until it answers a final state. A step that answers `waiting`, such as a reboot, is asked again
 * every poll until its `waitSeconds` pass; a node that does not answer while it waits is still waiting.
 * @param {{step: object, ask: Function, pause?: Function, now?: Function, pollMs?: number}} params
 * @returns {Promise<object>} The final answer.
 * @memberof UnderpostClusterLifecycle
 */
const settleStep = async ({ step, ask, pause = delay, now = Date.now, pollMs = WAIT_POLL_MS, onWait }) => {
  const deadline = now() + Number(step.args.waitSeconds ?? 0) * 1000;
  let waited = false;
  for (;;) {
    let answer;
    try {
      answer = await ask();
    } catch (error) {
      answer = waited
        ? { state: 'waiting', problems: [error.message] }
        : { state: 'failed', problems: [error.message] };
    }
    if (answer.state !== 'waiting') return answer;
    waited = true;
    if (now() >= deadline)
      return {
        state: 'failed',
        problems: [`${step.id} waits longer than ${step.args.waitSeconds ?? 0} seconds: resume once its node is back`],
      };
    onWait?.(answer);
    await pause(pollMs);
  }
};

/** The progress of a step from its node; a node that does not answer is a problem of the progress only. */
const progressOf = async ({ requests, plan, step }) => {
  try {
    return await requests.progress({
      node: plan.nodes.find(({ nodeId }) => nodeId === step.node),
      plan,
      stepId: step.id,
    });
  } catch (error) {
    return { problem: error.message.slice(0, 200) };
  }
};

/**
 * One line on a step: how long it runs, whether its change runs, the age of its last output and that output.
 * @param {{startedAt: string, answer: object, now?: number}} params - `answer`: what its node reports.
 * @returns {string}
 * @memberof UnderpostClusterLifecycle
 */
const progressText = ({ startedAt, answer, now = Date.now() }) => {
  const elapsed = durationText(now - Date.parse(startedAt));
  if (answer.problem) return `${elapsed}  the node gives no progress: ${answer.problem}`;
  if (!answer.loggedAt) return `${elapsed}  no output yet`;
  // Both times are of the node, so a clock difference with this workstation does not count.
  const age = Date.parse(answer.now) - Date.parse(answer.loggedAt);
  return [
    elapsed,
    answer.running ? 'change runs' : 'no change runs',
    `${answer.running && age >= QUIET_MS ? 'QUIET, ' : ''}last output ${durationText(age)} ago`,
    answer.lines.at(-1) ?? '',
  ].join('  ');
};

const lockOf = (directory) => nodePath.join(directory, 'apply.lock');

/** Whether a run of this workstation holds a plan. */
const runHolds = (directory) =>
  fs.existsSync(lockOf(directory)) && fs.existsSync(`/proc/${Number(fs.readFileSync(lockOf(directory), 'utf8'))}`);

/** Runs some work while this process holds the plan. It replaces the lock of a run whose process ended. */
const withRunLock = async ({ plan, directory }, work) => {
  const lock = lockOf(directory);
  if (!runHolds(directory)) fs.rmSync(lock, { force: true });
  try {
    fs.writeFileSync(lock, `${process.pid}\n`, { flag: 'wx', mode: 0o600 });
  } catch {
    throw refusal(`another run holds ${lock}: remove it when no apply of ${plan.planId} runs`);
  }
  try {
    return await work();
  } finally {
    fs.rmSync(lock, { force: true });
  }
};

/** Each node that a run drained and did not return to service, with the uncordon step of its plan or null. */
const drainedOf = (plan, record) => {
  const steps = stepsOf(plan);
  return steps.flatMap((step, index) => {
    if (step.kind !== 'node-drain' || !record.steps[step.id]) return [];
    const name = step.args.kubernetesNodeName;
    const uncordon = steps
      .slice(index)
      .find(({ kind, args }) => kind === 'node-uncordon' && args.kubernetesNodeName === name);
    return record.steps[uncordon?.id]?.state === 'completed' ? [] : [{ name, uncordon: uncordon ?? null }];
  });
};

/** The last step a run reached, or undefined. */
const currentStepOf = (plan, record) => stepsOf(plan).findLast(({ id }) => record.steps[id]);

/**
 * Reads the progress of a plan: its record, and the log of the step it reached. With `follow` it reads again at each
 * interval until no run holds the plan and no change runs on the node.
 * @param {{plan: object, digest: string, directory: string, requests: object, show: Function, follow?: boolean,
 *   pause?: Function}} params - `show` receives `{plan, record, active, step, answer, lines, whole}`: `lines` are the
 *   log lines it did not show, and `whole` marks the first and the last read.
 * @memberof UnderpostClusterLifecycle
 */
const followRun = async ({ plan, digest, directory, requests, show, follow = false, pause = delay }) => {
  let seen = [];
  for (let first = true; ; first = false) {
    const active = runHolds(directory);
    const record = readLifecycleRecord(directory, { planId: plan.planId, digest });
    const step = currentStepOf(plan, record) ?? null;
    const open = step && record.steps[step.id].state !== 'completed';
    const answer = open ? await progressOf({ requests, plan, step }) : null;
    const lines = answer?.lines ?? [];
    const last = !follow || !(active || answer?.running);
    show({
      plan,
      record,
      active,
      step,
      answer,
      lines: lines.slice(lines.lastIndexOf(seen.at(-1)) + 1),
      whole: first || last,
    });
    if (last) return;
    if (lines.length) seen = lines;
    await pause(PROGRESS_POLL_MS);
  }
};

/**
 * Ends a run that stopped: it runs the signed uncordon step of each node the run drained, and the plan takes no other
 * run. It restores no other change. It refuses while the change of a step still runs on its node.
 * @param {{plan: object, digest: string, directory: string, requests: object}} params
 * @returns {Promise<object>} The record.
 * @memberof UnderpostClusterLifecycle
 */
const abortRun = async ({ plan, digest, directory, requests }) =>
  withRunLock({ plan, directory }, async () => {
    const record = readLifecycleRecord(directory, { planId: plan.planId, digest });
    const drained = drainedOf(plan, record);
    const fixed = drained.filter(({ uncordon }) => !uncordon).map(({ name }) => name);
    if (fixed.length) throw refusal(`plan ${plan.planId} has no step that returns ${fixed.join(', ')} to service`);
    const nodeOf = (step) => plan.nodes.find(({ nodeId }) => nodeId === step.node);
    const step = currentStepOf(plan, record);
    if (step && record.steps[step.id].state !== 'completed') {
      const { running } = await requests.progress({ node: nodeOf(step), plan, stepId: step.id });
      if (running) throw refusal(`the change of ${step.id} still runs on ${step.node}: follow it until it ends`);
    }
    writeLifecycleRecord(directory, Object.assign(record, { abortedAt: new Date().toISOString() }));
    for (const { uncordon } of drained) {
      logger.info(`[cluster-lifecycle] ${uncordon.id} on ${uncordon.node}`);
      writeLifecycleRecord(directory, recordStep(record, uncordon.id, 'started'));
      const { state, ...facts } = await settleStep({
        step: uncordon,
        ask: () => requests.step({ node: nodeOf(uncordon), plan, directory, stepId: uncordon.id }),
      });
      writeLifecycleRecord(directory, recordStep(record, uncordon.id, state, facts));
      if (state !== 'completed')
        throw refusal(`${uncordon.id} is ${state}: ${(facts.problems ?? []).join('; ')}. Abort again once it is fixed`);
    }
    return record;
  });

/**
 * Runs the pending steps of a plan in order, one request at a time, and records each state before and after it. The
 * first step that does not complete stops the run.
 * @param {{plan: object, digest: string, directory: string, requests: object, verify: Function, actor?: string,
 *   pause?: Function, now?: Function}} params - `verify`: the final check, which returns its problems; `actor`: the
 *   principal that runs the plan.
 * @returns {Promise<object>} The record.
 * @memberof UnderpostClusterLifecycle
 */
const runSteps = async ({ plan, digest, directory, requests, verify, actor = '', pause, now, ...options }) => {
  const { show = (line) => logger.info(line), progressMs = PROGRESS_POLL_MS } = options;
  return withRunLock({ plan, directory }, async () => {
    const record = readLifecycleRecord(directory, { planId: plan.planId, digest });
    record.actor = actor;
    show(
      `[cluster-lifecycle] follow: node bin cluster lifecycle status ${plan.planId} --follow; ` +
        `after a stop of this command: node bin cluster lifecycle resume ${plan.planId}`,
    );
    for (const step of pendingStepsOf(plan, record)) {
      const node = plan.nodes.find(({ nodeId }) => nodeId === step.node);
      writeLifecycleRecord(directory, recordStep(record, step.id, 'started'));
      const { startedAt } = record.steps[step.id];
      show(`[cluster-lifecycle] ${step.id} on ${step.node}`);
      let restarts = false;
      const answer = await settleStep({
        step,
        ask: () =>
          watched(
            requests.step({ node, plan, directory, stepId: step.id }),
            async () => {
              if (!restarts)
                show(`  ${progressText({ startedAt, answer: await progressOf({ requests, plan, step }) })}`);
            },
            progressMs,
          ),
        onWait: ({ problems = [] }) => {
          restarts = true;
          show(
            `  ${durationText(Date.now() - Date.parse(startedAt))} of ${durationText(step.args.waitSeconds * 1000)}  ` +
              `${step.node} restarts` +
              (problems.length ? `, no answer yet, as expected (${problems.at(-1).split(': ').at(-1).trim()})` : ''),
          );
        },
        ...(pause ? { pause } : {}),
        ...(now ? { now } : {}),
      });
      const { state, ...facts } = answer;
      writeLifecycleRecord(directory, recordStep(record, step.id, state, facts));
      if (state !== 'completed') {
        const drained = drainedOf(plan, record).filter(({ uncordon }) => uncordon);
        throw refusal(
          `${step.id} on ${step.node} is ${state}: ${(facts.problems ?? []).join('; ')}. ` +
            (state === 'recovery-required'
              ? `Restore its backup in the lifecycle backups of ${step.node} or bring it to its recorded state, ` +
                'then resume'
              : `resume ${plan.planId} once the cause is fixed`) +
            (drained.length
              ? `. ${drained.map(({ name }) => name).join(', ')} takes no pods until then; to end this plan and ` +
                `return the node to service: node bin cluster lifecycle abort ${plan.planId}`
              : ''),
        );
      }
    }
    record.verification = { at: new Date().toISOString(), problems: await verify() };
    return writeLifecycleRecord(directory, record);
  });
};

/**
 * The problems the state of a cluster still holds for each stage of a plan: what a complete plan converges.
 * @param {{plan: object, state: object}} params - `state`: a {@link stateOf} result read after the plan.
 * @returns {string[]}
 * @memberof UnderpostClusterLifecycle
 */
const convergenceProblemsOf = ({ plan, state }) => {
  const problems = [...state.problems];
  const stage = (kind) => plan.stages.find((candidate) => candidate.kind === kind);
  const endpoint = stage('endpoint');
  if (endpoint) {
    problems.push(
      ...state.endpoint.blockers,
      ...state.endpoint.references
        .filter(({ action }) => action === 'change')
        .map(({ node, source, value }) => `${source} of ${node} still reaches ${value}`),
    );
    if (endpoint.desired !== state.desired)
      problems.push(`the desired endpoint is ${state.desired} now, not ${endpoint.desired} of the plan`);
  }
  const baseline = stage('baseline');
  if (baseline)
    for (const node of state.inventory) {
      if (!node.baseline?.upgrades) {
        problems.push(`${node.nodeId} reports no baseline facts`);
        continue;
      }
      const { live, reboot } = baselineClassesOf(node.baseline);
      const left = baseline.mode === 'live' ? live : [...live, ...reboot];
      if (left.length) problems.push(`${node.nodeId} still has ${left.length} ${baseline.mode} upgrades`);
      if (baseline.mode === 'reboot' && node.baseline.kernel.default !== node.baseline.kernel.running)
        problems.push(`${node.nodeId} runs ${node.baseline.kernel.running}, not ${node.baseline.kernel.default}`);
    }
  const calico = stage('calico');
  const kubernetes = stage('kubernetes');
  const control = state.inventory.find(({ controlPlane }) => controlPlane);
  const registered = control?.controlPlane?.nodes ?? [];
  if (calico) {
    const facts = control?.controlPlane?.kubernetes?.calico;
    if (facts?.version !== calico.to) problems.push(`Calico is ${facts?.version || 'not found'}, not ${calico.to}`);
    problems.push(...(facts?.problems ?? []));
  }
  if (kubernetes)
    for (const node of registered)
      if (node.kubeletVersion !== `v${kubernetes.to}` || !node.ready)
        problems.push(`node ${node.name} is ${node.ready ? 'Ready' : 'not Ready'} with ${node.kubeletVersion}`);
  const rename = stage('rename');
  if (rename) {
    if (control?.hostname !== rename.to) problems.push(`the control plane is ${control?.hostname}, not ${rename.to}`);
    if (!registered.some(({ name, ready }) => name === rename.to && ready))
      problems.push(`node ${rename.to} is not Ready`);
    if (registered.some(({ name }) => name === rename.from)) problems.push(`node ${rename.from} is still registered`);
  }
  return problems;
};

/** The cluster a verification reads: after a rename, the control plane under its new node document. */
const verifiedClusterOf = (plan) => {
  const cluster = clusterOf(plan.cluster.environment);
  const rename = plan.stages.find(({ kind }) => kind === 'rename');
  if (!rename) return cluster;
  const alias = cluster.recordOf(rename.steps.find(({ kind }) => kind === 'kubelet-identity').node);
  return {
    ...cluster,
    nodes: cluster.nodes.map((node) => (node.kubernetesNodeName === rename.from && alias ? alias : node)),
  };
};

/** A step and its node, as each plan and report shows them. */
const stepPlaceOf = ({ id, node }) => `${id.padEnd(52)} ${node}`;

/** The text of a record. */
const recordText = (plan, record) =>
  [
    `Plan  ${plan.planId}${record.abortedAt ? `  aborted ${record.abortedAt}` : ''}`,
    ...stepsOf(plan).map(
      (step) =>
        `  ${(record.steps[step.id]?.state ?? 'pending').padEnd(18)}${stepPlaceOf(step)}` +
        `${(record.steps[step.id]?.problems ?? []).map((problem) => `\n    ${problem}`).join('')}`,
    ),
    `Verification  ${record.verification ? (record.verification.problems.length ? record.verification.problems.join('; ') : 'passed') : 'not run'}`,
  ].join('\n');

/** The text of one progress read: the record on the first and the last one, and the new lines of the step log. */
const runText = ({ plan, record, active, step, answer, lines, whole }) =>
  [
    ...(whole ? [recordText(plan, record), `Run   ${active ? 'active' : 'not active'}`] : []),
    ...(answer
      ? [
          `${new Date().toISOString().slice(11, 19)}Z  ${step.id}  ` +
            progressText({ startedAt: record.steps[step.id].startedAt, answer }),
          ...lines.map((line) => `    ${line}`),
        ]
      : []),
  ].join('\n');

/** Prints the record of a run; a failed verification exits 3. */
const printRecord = ({ plan, record }, options) => {
  print(record, options, () => recordText(plan, record));
  if (record.verification?.problems.length) process.exitCode = 3;
};

/** The text of a signed plan, or the message of an empty one. */
const planText = (result) => {
  if (!result.planId) return [result.message, ...result.state.warnings.map((line) => `  warning  ${line}`)].join('\n');
  const { plan } = result;
  const stageLines = plan.stages.flatMap((stage) => [
    `Stage ${stage.id}${stage.from ? `  ${stage.from} -> ${stage.to}` : ''}`,
    ...(stage.components ?? []).map(
      ({ name, from, to, reason }) => `  component  ${name}: ${from} -> ${to} (${reason})`,
    ),
    ...(stage.nodes ?? []).map(
      ({ nodeId, from, to, install, deferred, deferredSecurity }) =>
        `  node       ${nodeId}: Rocky ${from} -> ${to}, ${install} packages, ${deferred.length} deferred` +
        `${deferredSecurity.length ? ` (${deferredSecurity.join(', ')})` : ''}`,
    ),
    ...(stage.volumes ?? []).map(
      ({ name, type, source, claim, action }) =>
        `  volume     ${name} (${type} ${source}) ${claim ? `${claim.namespace}/${claim.name}` : 'unclaimed'}: ${action}`,
    ),
    ...stage.steps.map((step) => `  ${stepPlaceOf(step)}`),
  ]);
  return [
    `Signed plan ${result.planId} (${result.digest})`,
    ...stageLines,
    ...plan.maintenance.interruptions.map((line) => `  interruption  ${line}`),
    ...plan.preflight.warnings.map((line) => `  warning       ${line}`),
    `Apply it: node bin cluster lifecycle apply ${result.planId}`,
  ].join('\n');
};

/** The text of a rename preparation or its end: each change, then the commands that follow. */
const renameText = ({ from, to, policy, document, groups, removed, dryRun, next }) =>
  [
    `Rename    ${from} -> ${to}${dryRun ? ' (dry run: nothing is written)' : ''}`,
    `Policy    revision ${policy.revision}: ${
      policy.changed
        ? Object.entries(policy.changed)
            .map(([change, accounts]) => `${change} ${accounts.join(', ')}`)
            .join('; ')
        : 'no change'
    }`,
    ...(groups ? [`Groups    ${groups.join(', ') || 'no change'}`] : []),
    `Document  ${document.file}: ${document.changed ? 'written' : 'no change'}`,
    ...(removed ? [`Removed   ${removed}`] : []),
    ...next.map((step, index) => `${index ? '         ' : 'Next     '} ${index + 1}. ${step}`),
  ].join('\n');

/**
 * @class UnderpostClusterLifecycle
 * @memberof UnderpostClusterLifecycle
 */
class UnderpostClusterLifecycle {
  static API = {
    /**
     * The read-only state of the cluster of an environment: each node, each reference to the API server endpoint,
     * the endpoint stage a plan holds, and the host access of each node against its account bindings. It changes
     * nothing.
     * @param {{options?: object}} params - `env`.
     * @returns {Promise<object>}
     * @memberof UnderpostClusterLifecycle
     */
    async status({ options = {} } = {}) {
      const { context } = verifiedPolicy();
      return withScratch((scratch) =>
        stateOf({ environment: options.env || 'production', scratch, access: true, policy: context.verified.policy }),
      );
    },

    /**
     * Prepares the configuration a rename plan needs: one policy revision that gives the new name each binding and
     * scope of the control plane, and its node document in commissioning. It changes no node, and a second run changes
     * nothing.
     * @param {{options?: object}} params - `renameNode`, `env`, `dryRun`, `masterKey`.
     * @returns {object}
     * @memberof UnderpostClusterLifecycle
     */
    prepare({ options = {} } = {}) {
      const { context } = verifiedPolicy();
      requireAuthority(context);
      if (options.renameNode === undefined) throw refusal('prepare needs --rename-node <from>=<to>');
      const { from, to } = renameOf(options.renameNode);
      const environment = options.env || 'production';
      const control = clusterOf(environment).nodes.find(({ role }) => role === 'control');
      if (control?.kubernetesNodeName !== from)
        throw refusal(
          `${from} is not the control plane of ${environment}, which is ${control?.kubernetesNodeName ?? 'not recorded'}`,
        );
      const names = { from: control.nodeId, to };
      const dryRun = Boolean(options.dryRun);
      // The document refuses a name in use before the policy takes a revision.
      prepareRenamedNode(names, { dryRun: true });
      const policy = renameNodeBindings({ ...options, dryRun }, { ...names, context });
      return {
        from,
        to,
        policy,
        document: prepareRenamedNode(names, { dryRun }),
        dryRun,
        next: dryRun ? [] : [...CONFIGURATION_STEPS, `node bin cluster lifecycle plan --rename-node ${from}=${to}`],
      };
    },

    /**
     * Finishes the configuration of a complete rename plan: the node groups name the new node, its document goes in
     * service, the old document goes, and one policy revision retires the old name. A second run changes nothing.
     * @param {string} planId
     * @param {{options?: object}} [params] - `dryRun`, `masterKey`.
     * @returns {object}
     * @memberof UnderpostClusterLifecycle
     */
    finish(planId, { options = {} } = {}) {
      const { context, authorityKey } = verifiedPolicy();
      requireAuthority(context);
      const directory = lifecycleDirectoryOf(planId);
      const { plan, digest } = readLifecyclePlan({ directory, authorityKey, now: null });
      const rename = plan.stages.find(({ kind }) => kind === 'rename');
      if (!rename) throw refusal(`plan ${planId} renames no node: there is nothing to finish`);
      if (!lifecycleReportOf(plan, readLifecycleRecord(directory, { planId, digest })).complete)
        throw refusal(`plan ${planId} is not complete: node bin cluster lifecycle resume ${planId}`);
      const { from, to } = rename;
      const names = { from: plan.nodes.find(({ kubernetesNodeName }) => kubernetesNodeName === from).nodeId, to };
      const dryRun = Boolean(options.dryRun);
      finishRenamedNode(names, { dryRun: true });
      const policy = renameNodeBindings({ ...options, dryRun }, { ...names, retire: true, context });
      const { groups } = renameGroupMember(CLUSTER_CONF_PATH, names, { dryRun });
      const { removed, ...document } = finishRenamedNode(names, { dryRun });
      return {
        from,
        to,
        policy,
        groups,
        document,
        removed,
        dryRun,
        next: dryRun ? [] : [...CONFIGURATION_STEPS, 'node bin cluster lifecycle status'],
      };
    },

    /**
     * Signs a plan of the selected stages. Each node of a step must hold the grant of its step. A blocker or an
     * empty plan signs nothing. It changes nothing on a node.
     * @param {{options?: object}} params - `env`, `normalizeEndpoint`, `upgradeBaseline`, `upgradeCalico`,
     *   `upgradeKubernetes`, `renameNode`, `deleteEmptydirData`, `masterKey`.
     * @returns {Promise<object>}
     * @memberof UnderpostClusterLifecycle
     */
    async plan({ options = {} } = {}) {
      const { context } = verifiedPolicy();
      requireAuthority(context);
      const capabilities = capabilitiesOf(options);
      const deleteEmptyDir = deletesEmptyDirOf(options, capabilities);
      const environment = options.env || 'production';
      const planId = lifecyclePlanIdOf();
      return withScratch(async (scratch) => {
        const state = await stateOf({ environment, scratch, planId, capabilities, deleteEmptyDir });
        const stages = LIFECYCLE_CAPABILITIES.map((name) => state.stages[name])
          .filter((entry) => entry?.stage)
          .map(({ stage, nodes, components, volumes }) => ({
            ...stage,
            ...(nodes ? { nodes } : {}),
            ...(components ? { components } : {}),
            ...(volumes ? { volumes } : {}),
          }));
        const ids = [...new Set(stages.flatMap(({ steps }) => steps.map(({ node }) => node)))];
        const records = ids.map((nodeId) => state.recordOf(nodeId)).filter(Boolean);
        const blockers = [
          ...state.blockers,
          ...records.flatMap((record) =>
            grantProblems({
              policy: context.verified.policy,
              node: { nodeName: record.nodeId, role: record.role, capabilities: record.capabilities },
              action: 'cluster-lifecycle',
              operation: 'cluster.lifecycle-maintain',
            }).map((problem) => `${problem}: grant it, then plan again`),
          ),
        ];
        if (blockers.length) throw refusal(`no plan is signed:\n  ${[...new Set(blockers)].join('\n  ')}`);
        if (!stages.length)
          return {
            planId: null,
            state,
            message: 'the cluster needs no change of the selected stages: no plan is signed',
          };
        const inventoryIds = new Set(state.inventory.map(({ nodeId }) => nodeId));
        const nodes = [
          ...state.inventory.map(planNodeOf),
          ...records.filter(({ nodeId }) => !inventoryIds.has(nodeId)).map(planNodeOf),
        ];
        const plan = lifecyclePlanOf({
          planId,
          cluster: state.cluster,
          source: fleetSourceOf(),
          config: state.config,
          policy: planPolicyOf(context.verified),
          capabilities,
          nodes,
          stages,
          warnings: state.warnings,
          interruptions: state.interruptions,
        });
        const directory = lifecycleDirectoryOf(planId);
        const { digest } = writeLifecyclePlan({ directory, plan, key: masterKeyOf(context.verified.paths, options) });
        return { planId, digest, directory, plan };
      });
    },

    /**
     * Applies a signed plan that no run has started: it checks the plan is current, then runs each step and the
     * convergence check of each stage.
     * @param {string} planId
     * @param {{resume?: boolean}} [params] - `resume`: continue a plan whose run stopped.
     * @returns {Promise<object>} The record.
     * @memberof UnderpostClusterLifecycle
     */
    async apply(planId, { resume = false } = {}) {
      const { context, authorityKey } = verifiedPolicy();
      requireAuthority(context);
      const directory = lifecycleDirectoryOf(planId);
      const { plan, digest } = readLifecyclePlan({ directory, authorityKey });
      const record = readLifecycleRecord(directory, { planId, digest });
      if (record.abortedAt) throw refusal(`plan ${planId} is aborted: plan again`);
      const started = Object.keys(record.steps).length > 0;
      if (resume && !started) throw refusal(`plan ${planId} has not started: apply it`);
      if (!resume && started) throw refusal(`plan ${planId} has started: resume it`);
      assertCurrent(plan, context.verified);
      return withScratch(async (scratch) => {
        const requests = lifecycleRequestsOf({ scratch });
        const verify = async () => {
          const capabilities = Object.fromEntries(
            Object.entries(plan.capabilities ?? {}).filter(([name]) => name !== 'rename'),
          );
          const state = await stateOf({
            environment: plan.cluster.environment,
            scratch,
            requests,
            planId,
            capabilities,
            cluster: verifiedClusterOf(plan),
          });
          return convergenceProblemsOf({ plan, state });
        };
        return {
          plan,
          record: await runSteps({ plan, digest, directory, requests, verify, actor: context.actor.principalId }),
        };
      });
    },

    /**
     * Shows the progress of a plan this workstation applies, see {@link followRun}. It changes nothing.
     * @param {string} planId
     * @param {{options?: object}} [params] - `follow`, `json`.
     * @memberof UnderpostClusterLifecycle
     */
    async progress(planId, { options = {} } = {}) {
      const { context, authorityKey } = verifiedPolicy();
      requireAuthority(context);
      const directory = lifecycleDirectoryOf(planId);
      const { plan, digest } = readLifecyclePlan({ directory, authorityKey, now: null });
      await withScratch((scratch) =>
        followRun({
          plan,
          digest,
          directory,
          requests: lifecycleRequestsOf({ scratch }),
          follow: options.follow,
          show: (state) => {
            const { record, active, answer } = state;
            print({ record, active, progress: answer }, options, () => runText(state));
          },
        }),
      );
    },

    /**
     * Ends a plan whose run stopped, see {@link abortRun}.
     * @param {string} planId
     * @returns {Promise<{plan: object, record: object}>}
     * @memberof UnderpostClusterLifecycle
     */
    async abort(planId) {
      const { context, authorityKey } = verifiedPolicy();
      requireAuthority(context);
      const directory = lifecycleDirectoryOf(planId);
      const { plan, digest } = readLifecyclePlan({ directory, authorityKey });
      const { steps } = readLifecycleRecord(directory, { planId, digest });
      if (!Object.keys(steps).length) throw refusal(`plan ${planId} has not started: it needs no abort`);
      if (stepsOf(plan).every(({ id }) => steps[id]?.state === 'completed'))
        throw refusal(`each step of plan ${planId} is complete: it needs no abort`);
      return withScratch(async (scratch) => ({
        plan,
        record: await abortRun({ plan, digest, directory, requests: lifecycleRequestsOf({ scratch }) }),
      }));
    },

    /**
     * The report of a plan: each step and the final verification. A complete plan gets one signed report.
     * @param {string} planId
     * @param {{options?: object}} [params] - `masterKey`.
     * @returns {object}
     * @memberof UnderpostClusterLifecycle
     */
    report(planId, { options = {} } = {}) {
      const { context, authorityKey } = verifiedPolicy();
      requireAuthority(context);
      const directory = lifecycleDirectoryOf(planId);
      const { plan, digest } = readLifecyclePlan({ directory, authorityKey, now: null });
      const report = lifecycleReportOf(plan, readLifecycleRecord(directory, { planId, digest }));
      const file = nodePath.join(directory, LIFECYCLE_FILES.report);
      if (report.complete && !fs.existsSync(file))
        writeLifecycleReport({ directory, report, key: masterKeyOf(context.verified.paths, options) });
      return { report, signed: fs.existsSync(file) ? file : null };
    },

    /**
     * The `underpost cluster lifecycle` command.
     * @param {string} operation - One of {@link LIFECYCLE_OPERATIONS}.
     * @param {string} [planId] - For apply, resume, report and finish.
     * @param {object} [options]
     * @memberof UnderpostClusterLifecycle
     */
    async callback(operation, planId, options = {}) {
      try {
        const needsPlan = ['apply', 'resume', 'abort', 'report', 'finish'].includes(operation);
        if (needsPlan && !planId) throw refusal(`${operation} needs a plan id`);
        if (!needsPlan && operation !== 'status' && planId) throw refusal(`${operation} takes no plan id`);
        if (options.follow && (operation !== 'status' || !planId)) throw refusal('--follow goes with status <plan-id>');
        const run = {
          prepare: async () => print(UnderpostClusterLifecycle.API.prepare({ options }), options, renameText),
          finish: async () => print(UnderpostClusterLifecycle.API.finish(planId, { options }), options, renameText),
          status: async () =>
            planId
              ? UnderpostClusterLifecycle.API.progress(planId, { options })
              : print(await UnderpostClusterLifecycle.API.status({ options }), options, statusText),
          plan: async () => print(await UnderpostClusterLifecycle.API.plan({ options }), options, planText),
          apply: async () => printRecord(await UnderpostClusterLifecycle.API.apply(planId), options),
          resume: async () => printRecord(await UnderpostClusterLifecycle.API.apply(planId, { resume: true }), options),
          abort: async () => printRecord(await UnderpostClusterLifecycle.API.abort(planId), options),
          report: async () =>
            print(UnderpostClusterLifecycle.API.report(planId, { options }), options, ({ report, signed }) =>
              [
                `Plan      ${report.planId}`,
                `Complete  ${report.complete ? 'yes' : 'no'}`,
                ...report.steps.map((step) => `  ${step.state.padEnd(18)}${stepPlaceOf(step)}`),
                `Signed    ${signed ?? 'no: the plan is not complete'}`,
              ].join('\n'),
            ),
        }[operation];
        if (!run) throw refusal(`unknown operation ${operation}: ${LIFECYCLE_OPERATIONS.join(', ')}`);
        await run();
      } catch (error) {
        logger.error(error.message);
        process.exitCode = error.expected ? 3 : 1;
      }
    },
  };
}

export {
  LIFECYCLE_OPERATIONS,
  abortRun,
  assertCurrent,
  capabilitiesOf,
  deletesEmptyDirOf,
  clusterOf,
  convergenceProblemsOf,
  factsOf,
  followRun,
  inventoryOf,
  lifecycleRequestsOf,
  planNodeOf,
  progressText,
  runSteps,
  settleStep,
  stateOf,
};
export default UnderpostClusterLifecycle;
