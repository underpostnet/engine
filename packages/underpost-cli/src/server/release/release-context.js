/**
 * The execution contexts of a private release plan: the isolated environment that runs the product commands a release
 * needs on a node, outside its images. A product catalog declares the commands (`hostOperations`); the plan binds the
 * source, the configuration, the lockfile, the toolchain and the limits of the environment. A release whose product
 * declares none has no context.
 * @module packages/underpost-cli/src/server/release/release-context.js
 * @namespace ReleaseContext
 */

import crypto from 'node:crypto';
import { canonicalJson } from '../runtime/canonical-json.js';
import { lockfileProblems } from './dependency-policy.js';

/** How a context runs: a transient systemd unit of a dynamic user, with no capability, no credential and no home. */
const CONTEXT_ISOLATION = 'transient-unit';

/** What a context reaches: its install the hosts of the dependency policy, its operations nothing. */
const CONTEXT_NETWORK = Object.freeze({ install: 'dependency-policy', run: 'none' });

/** The limits of each unit of a context, and the size of its tree. */
const CONTEXT_RESOURCES = Object.freeze({
  memoryBytes: 2 * 1024 ** 3,
  cpus: 2,
  diskBytes: 4 * 1024 ** 3,
  timeoutMs: 15 * 60_000,
});

/** The capability of the node that runs a context: a release coordinator. */
const CONTEXT_CAPABILITY = 'release-execution';

const CONTEXT_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const SHA256 = /^[0-9a-f]{64}$/;

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

const same = (left, right) => canonicalJson(left ?? null) === canonicalJson(right ?? null);

/** The lockfile that a context installs from, as the plan names it: the build of the workload source writes it. */
const CONTEXT_LOCKFILE = 'workload/package-lock.json';

/** The directory of a deploy in the workload configuration. */
const configurationPath = (deployId) => `conf/${deployId}`;

/**
 * The contexts a release needs: one for the host operations of its product whose component the release carries, else
 * none. It refuses a product with such an operation and no usable manifest and lockfile.
 * @param {object} params
 * @param {string} params.deployId
 * @param {object} params.catalog - The product catalog.
 * @param {Array<{component: string}>} params.components - The images of the release.
 * @param {object} params.sources - The sources of the plan.
 * @param {{manifest: string|null, lockfile: string|null}} params.installation - The text of both files of the workload
 *   source.
 * @param {object} params.policy - The dependency policy of the plan.
 * @param {{node: string, npm: string, platform: string}} params.toolchain - The toolchain of the node.
 * @param {string} params.node - The node that runs the operations: the control node of the release.
 * @returns {object[]}
 * @memberof ReleaseContext
 */
const releaseContextsFactory = ({ deployId, catalog, components, sources, installation, policy, toolchain, node }) => {
  const { hostOperations = {}, releaseGroup } = catalog.capabilities ?? {};
  const released = [...components.map(({ component }) => component), ...(releaseGroup?.components ?? [])];
  const [cli] = Object.keys(catalog.packageBin ?? {});
  const operations = Object.entries(hostOperations)
    .filter(([, { component }]) => released.includes(component))
    .map(([name, { command, component, values = [], presence = [] }]) => ({
      name,
      component,
      argv: [`bin/${cli}`, ...command],
      values,
      presence,
    }));
  if (!operations.length) return [];
  const { manifest, lockfile } = installation;
  const { repository } = sources.workload;
  if (!manifest || !lockfile)
    throw new Error(
      `${repository} holds no package.json and package-lock.json: ` +
        `${operations.map(({ name }) => name).join(', ')} of ${deployId} needs both`,
    );
  const { problems, packages } = lockfileProblems({
    manifest: JSON.parse(manifest),
    lock: JSON.parse(lockfile),
    policy,
  });
  if (problems.length) throw new Error(`package-lock.json of ${repository} cannot install: ${problems.join('; ')}`);
  return [
    {
      contextId: `${deployId}-host`,
      product: deployId,
      adapter: catalog.packageName,
      runtime: catalog.runtime,
      node,
      capabilities: [CONTEXT_CAPABILITY],
      source: { commit: sources.workload.commit, tree: sources.workload.tree },
      configuration: {
        commit: sources.workloadConfig.commit,
        tree: sources.workloadConfig.tree,
        path: configurationPath(deployId),
      },
      manifest: sha256(manifest),
      lockfile: sha256(lockfile),
      packages,
      toolchain,
      policy: policy.revision,
      isolation: CONTEXT_ISOLATION,
      privileges: 'none',
      network: { ...CONTEXT_NETWORK },
      resources: { ...CONTEXT_RESOURCES },
      operations,
    },
  ];
};

/**
 * What makes the contexts of a plan invalid: a context of another source, configuration, lockfile, policy or toolchain
 * than the plan, an unknown isolation, a privilege, or no operation.
 * @param {object} plan
 * @returns {string[]}
 * @memberof ReleaseContext
 */
const releaseContextProblems = ({ deployId, executionContexts, sources, dependencies }) => {
  if (!Array.isArray(executionContexts)) return ['executionContexts is no list'];
  const problems = [];
  const ids = new Set();
  for (const context of executionContexts) {
    const at = `context ${context?.contextId}`;
    const { workload, workloadConfig } = sources ?? {};
    const path = configurationPath(deployId);
    const locked = dependencies?.lockfiles?.find((entry) => entry.path === CONTEXT_LOCKFILE);
    const { node, npm } = context?.toolchain ?? {};
    const refuse = (problem) => problems.push(`${at}: ${problem}`);
    if (!CONTEXT_ID.test(`${context?.contextId}`) || ids.has(context.contextId)) refuse('no unique id');
    ids.add(context?.contextId);
    if (context?.product !== deployId) refuse(`it belongs to ${context?.product}, not to ${deployId}`);
    if (!context?.node) refuse('no node');
    if (!same(context?.source, { commit: workload?.commit, tree: workload?.tree }))
      refuse('its source is not the workload source of the plan');
    if (!same(context?.configuration, { commit: workloadConfig?.commit, tree: workloadConfig?.tree, path }))
      refuse('its configuration is not the workload configuration of the plan');
    if (!SHA256.test(`${context?.manifest}`)) refuse('no manifest sha256');
    if (!SHA256.test(`${context?.lockfile}`) || context.lockfile !== locked?.sha256)
      refuse('its lockfile is no lockfile of the plan');
    if (!node || node !== dependencies?.toolchain?.node || !npm || npm !== dependencies?.toolchain?.npm)
      refuse('its toolchain is not the toolchain of the plan');
    if (context?.policy !== dependencies?.policy?.revision) refuse('it names another dependency policy');
    if (context?.isolation !== CONTEXT_ISOLATION) refuse(`isolation ${context?.isolation} is unknown`);
    if (context?.privileges !== 'none') refuse('it asks for a privilege');
    if (!same(context?.network, CONTEXT_NETWORK)) refuse('its network policy is unknown');
    if (Object.keys(CONTEXT_RESOURCES).some((name) => !(context?.resources?.[name] > 0))) refuse('no resource limits');
    if (!context?.operations?.length || context.operations.some(({ name, argv }) => !name || !argv?.length))
      refuse('no operation');
  }
  return problems;
};

export { CONTEXT_CAPABILITY, CONTEXT_ISOLATION, CONTEXT_RESOURCES, releaseContextProblems, releaseContextsFactory };
