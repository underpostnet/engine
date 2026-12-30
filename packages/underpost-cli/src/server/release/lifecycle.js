/**
 * The lifecycle of `underpost run template-deploy`: a read-only plan, a local execution of its stages, and a
 * deployment to validation only. Three layers stay apart: the platform packages, the runtime images and the
 * deployments of each configuration. The source channel names where each source comes from; the package registry and
 * its visibility name where packages go; the environment names where a release applies. None implies another.
 * Publication and production deployment are gated stages: this lifecycle lists them and never runs them.
 * @module packages/underpost-cli/src/server/release/lifecycle.js
 * @namespace Lifecycle
 */

import crypto from 'node:crypto';
import fs from 'fs-extra';
import nodePath from 'node:path';
import { canonicalJson } from '../runtime/canonical-json.js';
import { loadDeployCatalog } from '@underpostnet/runtime/catalog';
import {
  buildDeployPackageJson,
  productDependencyPlanFactory,
  productImageContextFactory,
  imageManifestMatchesPlan,
} from '../build/package.js';
import {
  currentBranch,
  githubSlug,
  headRevision,
  remoteUrl,
  repositoryIdentityFactory,
} from '@underpostnet/runtime/git';
import { workingTreeChanges } from '../git/git.js';
import { toolchainOf } from '../build/evidence.js';
import { acquireHostLock, hostLockName } from '../runtime/host-lock.js';
import { requireWorkspaceModule } from '../runtime/workspace-contract.js';
import { redactSensitiveText } from '@underpostnet/runtime/logging';
import { runCommand } from '../runtime/process.js';
import { contentDigest, storageRootsFactory, writeStorageFile } from '@underpostnet/runtime/storage';
import {
  PACKAGE_PROJECTIONS,
  projectionContractProblems,
  projectionRepository,
  releaseSetProblems,
  rootPublicationProblems,
} from './package-projection.js';
import { packageChannelFactory } from './package-channel.js';
import { releaseManifestFactory, releaseManifestProblems } from './release-manifest.js';
import { secretScannerVersion } from './secret-scanner.js';
import {
  SOURCE_CHANNELS,
  SOURCE_LOCK_FILE,
  assertSourceChannel,
  readSourceLockFile,
} from '@underpostnet/runtime/release';
import { channelRepository, engineSourceRepoFactory } from '@underpostnet/runtime/repository';

/** The plan and run record format. */
const LIFECYCLE_SCHEMA_VERSION = 2;

/** The environments a lifecycle plan names. `validation` is the only one `--deploy-plan` applies to. */
const LIFECYCLE_ENVIRONMENTS = Object.freeze(['validation', 'development', 'production']);

/** The layers of a release, in order: each has its own stages, gates and records. */
const LIFECYCLE_LAYERS = Object.freeze(['packages', 'images', 'deployments']);

/**
 * The stages, in order. `kind` says what a stage does: `read`, `local-write` (the run directory of the state root),
 * `image-build` (local container storage), `deploy` or `remote-write`. `runs` says which operation runs it; a `gated`
 * stage never runs from this lifecycle: it needs its own request and approval. A `deploy` or `remote-write` stage is
 * external: it has an idempotency key and a query of the external system. `needs` must succeed first; `reads` are
 * optional inputs: a stage runs again when one of them ran again.
 * @constant {ReadonlyArray<{id: string, layer: string, kind: string, needs: string[], reads?: string[], runs: string}>}
 * @memberof Lifecycle
 */
const LIFECYCLE_STAGES = Object.freeze([
  { id: 'source', layer: 'packages', kind: 'read', needs: [], runs: 'plan' },
  { id: 'dependency-plans', layer: 'images', kind: 'read', needs: ['source'], runs: 'plan' },
  { id: 'config', layer: 'images', kind: 'local-write', needs: ['dependency-plans'], runs: 'execute' },
  { id: 'package-projections', layer: 'packages', kind: 'local-write', needs: ['source'], runs: 'execute' },
  { id: 'template', layer: 'packages', kind: 'local-write', needs: ['package-projections'], runs: 'execute' },
  { id: 'image-contexts', layer: 'images', kind: 'local-write', needs: ['config'], runs: 'execute' },
  { id: 'images', layer: 'images', kind: 'image-build', needs: ['image-contexts'], runs: 'execute --build-images' },
  {
    id: 'checks',
    layer: 'images',
    kind: 'local-write',
    needs: ['config', 'image-contexts', 'package-projections', 'template'],
    reads: ['images'],
    runs: 'execute',
  },
  { id: 'release-manifest', layer: 'packages', kind: 'local-write', needs: ['checks'], runs: 'execute' },
  {
    id: 'validation-deploy',
    layer: 'deployments',
    kind: 'deploy',
    needs: ['release-manifest', 'images'],
    runs: 'deploy',
  },
  { id: 'publish-packages', layer: 'packages', kind: 'remote-write', needs: ['release-manifest'], runs: 'gated' },
  { id: 'publish-images', layer: 'images', kind: 'remote-write', needs: ['release-manifest', 'images'], runs: 'gated' },
  { id: 'production-deploy', layer: 'deployments', kind: 'deploy', needs: ['publish-images'], runs: 'gated' },
]);

const refusal = (message) => Object.assign(new Error(`[template-deploy] ${message}`), { expected: true });

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

/**
 * Checks the channel and the environment of a lifecycle operation. A private-channel run applies to validation only;
 * `--deploy-plan` applies to validation only.
 * @param {{channel: string, environment: string, operation?: 'plan'|'execute'|'deploy'}} scope
 * @returns {{channel: string, environment: string}}
 * @memberof Lifecycle
 */
const assertLifecycleScope = ({ channel, environment, operation = 'plan' }) => {
  if (!channel) throw refusal('name the source channel: --channel public|private');
  if (!environment) throw refusal(`name the environment: --environment ${LIFECYCLE_ENVIRONMENTS.join('|')}`);
  try {
    assertSourceChannel(channel);
  } catch (error) {
    throw refusal(error.message);
  }
  if (!LIFECYCLE_ENVIRONMENTS.includes(environment))
    throw refusal(`unknown environment "${environment}": use ${LIFECYCLE_ENVIRONMENTS.join(', ')}`);
  if (channel === 'private' && environment !== 'validation')
    throw refusal(
      'the private channel applies to validation here: a private-channel release is a production release, ' +
        'and production is a separate request',
    );
  if (operation === 'deploy' && environment !== 'validation')
    throw refusal('--deploy-plan applies to validation only: production is a separate request');
  return { channel, environment };
};

/**
 * The deploy ids with a server configuration in the private configuration of a workspace.
 * @param {string} root - The workspace root.
 * @returns {string[]}
 * @memberof Lifecycle
 */
const configuredDeployIds = (root) => {
  const confRoot = nodePath.join(root, 'engine-private/conf');
  if (!fs.existsSync(confRoot)) return [];
  return fs
    .readdirSync(confRoot)
    .filter((name) => name.startsWith('dd-') && fs.existsSync(nodePath.join(confRoot, name, 'conf.server.json')))
    .sort();
};

/** What a generated deploy manifest adds, keeps and removes against the current one. */
const manifestDiffFactory = (planned = {}, current = {}) => ({
  kept: Object.keys(planned).filter((name) => current[name]),
  added: Object.keys(planned).filter((name) => !current[name]),
  removed: Object.keys(current).filter((name) => !planned[name]),
  changed: Object.keys(planned).filter((name) => current[name] && current[name] !== planned[name]),
});

/** The revision of a checkout, or '' when the path holds none. */
const checkoutRevision = (path) => (fs.existsSync(nodePath.join(path, '.git')) ? headRevision(path) : '');

/**
 * The revision of a checkout and a digest of its uncommitted changes: the status, path, size and time of each. It
 * reads no file content, so the digest of a configuration checkout holds no secret.
 * @param {string} root
 * @returns {{revision: string, changes: string}} '' for no checkout and for no change.
 * @memberof Lifecycle
 */
const checkoutSnapshot = (root) => {
  if (!fs.existsSync(nodePath.join(root, '.git'))) return { revision: '', changes: '' };
  const changes = workingTreeChanges(root).map(({ status, path }) => {
    const stat = fs.statSync(nodePath.join(root, path), { throwIfNoEntry: false });
    return { status, path, size: stat?.size ?? 0, modified: stat?.mtimeMs ?? 0 };
  });
  return { revision: headRevision(root), changes: changes.length ? sha256(canonicalJson(changes)) : '' };
};

/** The artifact channel of the plan inputs: a channel the environment names wrong is a problem, not a crash. */
const channelInputs = (env) => {
  try {
    const channel = packageChannelFactory(env);
    return {
      packages: { configured: channel.configured, registry: channel.registry, visibility: channel.visibility },
      images: channel.imageRegistry,
    };
  } catch (error) {
    return { packages: { configured: false, registry: '', visibility: '', problem: error.message }, images: '' };
  }
};

/**
 * Reads every input of a plan: the canonical source and its changes, the private configuration, each deploy with its
 * catalog-derived plan and image target, the source locks of the product deployment repositories, the package
 * workspaces with their publication contract, and the artifact channel. It writes nothing.
 * @param {{root: string, deployIds: string[], env?: object}} params
 * @returns {Promise<object>}
 * @memberof Lifecycle
 */
const collectLifecycleInputs = async ({ root, deployIds, env = process.env }) => {
  const changes = workingTreeChanges(root).map(({ status, path }) => {
    const absolute = nodePath.join(root, path);
    return { status, path, sha256: fs.existsSync(absolute) ? contentDigest(absolute) : '' };
  });
  const engine = {
    repository: githubSlug(remoteUrl(root)) || '',
    revision: headRevision(root),
    branch: currentBranch(root),
    changes,
  };
  const privateConf = { revision: checkoutRevision(nodePath.join(root, 'engine-private')) };
  const { owner } = repositoryIdentityFactory();
  const deploys = [];
  const sources = [];
  for (const deployId of deployIds) {
    const catalog = await loadDeployCatalog(deployId);
    const plan = await productDependencyPlanFactory({ deployId, catalog, root });
    const imageManifest = nodePath.join(root, plan.image.directory, 'package.json');
    const imageLock = nodePath.join(root, plan.image.directory, 'package-lock.json');
    const currentManifest = nodePath.join(root, 'engine-private/conf', deployId, 'package.json');
    const current = fs.existsSync(currentManifest) ? (fs.readJsonSync(currentManifest).dependencies ?? {}) : {};
    deploys.push({
      deployId,
      runtime: plan.runtime,
      buildTargets: catalog.buildTargets,
      engineSource: Object.fromEntries(
        SOURCE_CHANNELS.map((channel) => [channel, `${owner}/${engineSourceRepoFactory(deployId, channel)}`]),
      ),
      plan: {
        complete: plan.complete,
        counts: plan.counts,
        undeclared: plan.undeclared,
        unresolved: plan.unresolved,
        dependencies: plan.dependencies,
        sources: plan.sources,
      },
      image: {
        ...plan.image,
        lock: fs.existsSync(imageLock) ? sha256(fs.readFileSync(imageLock)) : '',
        lockMatchesPlan: fs.existsSync(imageManifest)
          ? imageManifestMatchesPlan(fs.readJsonSync(imageManifest), plan)
          : false,
      },
      manifest: {
        path: nodePath.relative(root, currentManifest),
        diff: manifestDiffFactory(plan.dependencies, current),
      },
      releaseRepositories: catalog.releaseRepositories.map(({ name, repository, profile }) => ({
        name,
        repository,
        profile,
      })),
    });
    for (const { name, repository } of catalog.releaseRepositories) {
      const checkout = nodePath.join(root, name);
      const lockFile = nodePath.join(checkout, SOURCE_LOCK_FILE);
      if (!fs.existsSync(lockFile)) continue;
      const lock = readSourceLockFile(lockFile);
      sources.push({ name, repository, revision: checkoutRevision(checkout), deployId, lock: true });
      for (const [sourceName, entry] of Object.entries(lock.sources))
        sources.push({ name: sourceName, ...entry, deployId, lockedBy: name });
    }
  }
  const packages = PACKAGE_PROJECTIONS.map(({ id, name, path, repository }) => {
    const manifest = nodePath.join(root, path, 'package.json');
    const present = fs.existsSync(manifest);
    return {
      id,
      name,
      path,
      repository,
      version: present ? fs.readJsonSync(manifest).version : '',
      manifestSha256: present ? sha256(fs.readFileSync(manifest)) : '',
      contract: present ? projectionContractProblems({ root, id }) : [],
    };
  });
  return {
    engine,
    privateConf,
    deploys,
    sources,
    packages,
    publication: { root: rootPublicationProblems(root), releaseSet: releaseSetProblems(root) },
    channel: channelInputs(env),
  };
};

/**
 * The dry-run validation of the three layers of a plan. For each layer: its stages, what stops its local stages
 * (`blocked`), and what a gated stage still needs besides its approval (`gated`).
 * @param {object} inputs - {@link collectLifecycleInputs} output.
 * @param {{environment: string}} scope
 * @returns {Record<string, {stages: string[], blocked: string[], gated: string[]}>}
 * @memberof Lifecycle
 */
const lifecycleLayersFactory = (inputs, { environment }) => {
  const stagesOf = (layer) => LIFECYCLE_STAGES.filter((stage) => stage.layer === layer).map(({ id }) => id);
  const channel = inputs.channel ?? { packages: { configured: false }, images: '' };
  const dirty = inputs.engine.changes.length > 0;
  return {
    packages: {
      stages: stagesOf('packages'),
      blocked: [
        ...(inputs.publication?.root ?? []),
        ...(inputs.publication?.releaseSet ?? []),
        ...inputs.packages.flatMap(({ name, contract = [] }) => contract.map((problem) => `${name}: ${problem}`)),
      ],
      gated: [
        ...(channel.packages.problem ? [channel.packages.problem] : []),
        ...(channel.packages.configured
          ? []
          : ['no package channel: set UNDERPOST_PACKAGE_REGISTRY and UNDERPOST_PACKAGE_VISIBILITY (ADR 0021)']),
        ...(dirty ? ['a publication needs an exact source commit: the working tree has changes'] : []),
      ],
    },
    images: {
      stages: stagesOf('images'),
      blocked: inputs.deploys.flatMap((deploy) => [
        ...(deploy.plan.complete ? [] : [`${deploy.deployId}: the dependency plan is not complete`]),
        // An image with no npm dependency installs nothing: it has no lockfile.
        ...(deploy.plan.counts?.direct === 0
          ? []
          : !deploy.image?.lock
            ? [`${deploy.deployId}: no image lockfile (run underpost package ${deploy.deployId} --lock)`]
            : deploy.image.lockMatchesPlan
              ? []
              : [`${deploy.deployId}: the image lockfile does not match the plan (run underpost package --lock)`]),
      ]),
      gated: [
        ...(!channel.images || channel.images === 'localhost'
          ? ['no image registry: set UNDERPOST_IMAGE_REGISTRY (images stay in local container storage)']
          : []),
      ],
    },
    deployments: {
      stages: stagesOf('deployments'),
      blocked: [],
      gated: [
        ...(dirty ? ['a deployment needs an exact source commit: the working tree has changes'] : []),
        ...(environment === 'validation'
          ? []
          : [`--deploy-plan applies to validation; this plan is for ${environment}`]),
        'production deployment is a separate request: one configuration at a time, from a published image digest',
      ],
    },
  };
};

/**
 * The plan of one lifecycle run: every source at its revision, each repository the channel resolves, each deploy
 * with its dependency plan, image target and manifest diff, the package projections, the artifact channel, the
 * validation of each layer and every operation that writes or deploys. Its id is the digest of its inputs: the same
 * inputs give the same plan.
 * @param {{inputs: object, channel: string, environment: string, actor?: string}} params
 * @returns {object}
 * @memberof Lifecycle
 */
const lifecyclePlanFactory = ({ inputs, channel, environment, actor = '' }) => {
  assertLifecycleScope({ channel, environment });
  const fingerprint = sha256(canonicalJson({ channel, environment, inputs }));
  const layers = lifecycleLayersFactory(inputs, { environment });
  const blocked = [
    ...(inputs.engine.revision ? [] : ['the engine checkout has no commit']),
    ...layers.packages.blocked,
    ...layers.images.blocked,
  ];
  return {
    schemaVersion: LIFECYCLE_SCHEMA_VERSION,
    planId: `plan-${fingerprint.slice(0, 16)}`,
    fingerprint,
    createdAt: new Date().toISOString(),
    actor,
    channel,
    environment,
    registry: {
      packages: inputs.channel?.packages?.registry ?? '',
      visibility: inputs.channel?.packages?.visibility ?? '',
      images: inputs.channel?.images || 'localhost',
    },
    source: {
      canonical: {
        repository: inputs.engine.repository,
        revision: inputs.engine.revision,
        branch: inputs.engine.branch,
      },
      uncommitted: inputs.engine.changes.length,
      // A plan of uncommitted sources is no exact source release: its identity is the digest of its changes.
      identity: inputs.engine.changes.length > 0 ? 'local-dirty' : 'exact-commit',
      tree: sha256(canonicalJson(inputs.engine.changes)),
      privateConf: inputs.privateConf,
    },
    deploys: inputs.deploys.map((deploy) => ({
      ...deploy,
      engineSource: { repository: deploy.engineSource[channel], builtFrom: inputs.engine.revision },
    })),
    sources: inputs.sources.map((source) => ({
      ...source,
      channelRepository: channelRepository(source.repository, channel),
    })),
    packages: inputs.packages.map((entry) => ({
      ...entry,
      workspace: Boolean(entry.version),
      channelRepository: projectionRepository(entry.id, channel),
    })),
    destinations: {
      images: 'local container storage: no registry push',
      packages: 'run directory: npm pack, no publication',
      configuration: 'run directory: engine-private/conf is not written',
    },
    stages: LIFECYCLE_STAGES,
    layers,
    blocked,
  };
};

/** The lifecycle directory of the state root. */
const lifecycleRoot = () => nodePath.join(storageRootsFactory().stateRoot, 'lifecycle');

/**
 * Stores a plan under its id. A plan id names one content: an existing record with that id stays.
 * @param {object} plan
 * @returns {string} The record path.
 * @memberof Lifecycle
 */
const saveLifecyclePlan = (plan) => {
  const path = nodePath.join(lifecycleRoot(), 'plans', plan.planId, 'plan.json');
  if (!fs.existsSync(path)) writeStorageFile(path, `${JSON.stringify(plan, null, 2)}\n`);
  return path;
};

/**
 * Reads a stored plan.
 * @param {string} planId
 * @returns {object}
 * @memberof Lifecycle
 */
const readLifecyclePlan = (planId) => {
  if (!/^plan-[0-9a-f]{16}$/.test(`${planId}`)) throw refusal(`invalid plan id "${planId}"`);
  const path = nodePath.join(lifecycleRoot(), 'plans', planId, 'plan.json');
  if (!fs.existsSync(path)) throw refusal(`no plan ${planId}: run template-deploy --plan`);
  const plan = fs.readJsonSync(path);
  if (plan.schemaVersion !== LIFECYCLE_SCHEMA_VERSION)
    throw refusal(`plan ${planId} has schema ${plan.schemaVersion}, not ${LIFECYCLE_SCHEMA_VERSION}: run --plan again`);
  return plan;
};

/**
 * Refuses a plan whose inputs changed after it was made: a commit, a working-tree change, a lockfile, a catalog, a
 * configuration or the artifact channel.
 * @param {object} plan
 * @param {object} inputs - {@link collectLifecycleInputs} now.
 * @memberof Lifecycle
 */
const assertPlanFresh = (plan, inputs) => {
  const now = sha256(canonicalJson({ channel: plan.channel, environment: plan.environment, inputs }));
  if (now !== plan.fingerprint) throw refusal(`plan ${plan.planId} is stale: its inputs changed; run --plan again`);
};

/**
 * The states of a stage. `succeeded` is final: a resume keeps the stage once its input digest and its artifacts
 * verify. `uncertain`: an external stage stopped while it ran, and only a query of the external system settles it.
 * @constant {ReadonlyArray<string>}
 * @memberof Lifecycle
 */
const STAGE_STATES = Object.freeze(['pending', 'running', 'succeeded', 'failed', 'skipped', 'cancelled', 'uncertain']);

/**
 * The states of a run. `succeeded`: every stage succeeded. `partial`: a stage was not requested, so the run is no
 * release. `incomplete`: a stage failed, or a stage it feeds was skipped. `cancelled` and `uncertain` as for a stage.
 * @constant {ReadonlyArray<string>}
 * @memberof Lifecycle
 */
const RUN_STATES = Object.freeze(['running', 'succeeded', 'partial', 'incomplete', 'cancelled', 'uncertain']);

/** The kinds of stage that change a system outside the run directory. */
const EXTERNAL_KINDS = Object.freeze(['remote-write', 'deploy']);

/** The id of a new run. */
const runIdFactory = () =>
  `run-${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '')}-${crypto.randomBytes(3).toString('hex')}`;

/** The sha256 of a file of a run directory, or '' when it does not exist. */
const artifactDigest = (directory, path) => {
  const file = nodePath.join(directory, path);
  return fs.existsSync(file) ? sha256(fs.readFileSync(file)) : '';
};

/** The artifact records of files of a run directory. */
const artifactsOf = (directory, paths) => paths.map((path) => ({ path, sha256: artifactDigest(directory, path) }));

/**
 * The state of a run from the states of its stages.
 * @param {Record<string, {state: string, requested?: boolean}>} stages
 * @returns {string} One of {@link RUN_STATES}.
 * @memberof Lifecycle
 */
const runStateOf = (stages) => {
  const all = Object.values(stages);
  if (all.some(({ state }) => state === 'uncertain')) return 'uncertain';
  if (all.some(({ state }) => state === 'cancelled')) return 'cancelled';
  if (all.some(({ state, requested }) => state === 'failed' || (state === 'skipped' && requested !== false)))
    return 'incomplete';
  if (all.some(({ state }) => state === 'skipped')) return 'partial';
  return 'succeeded';
};

/**
 * The stage states of an event log: the last event of each stage. The log is append-only, and it rebuilds the stage
 * states of the run record.
 * @param {Array<{stage: string, state: string, attempt?: number}>} events
 * @returns {Record<string, {state: string, attempt: number}>}
 * @memberof Lifecycle
 */
const reconstructRun = (events) => {
  const stages = {};
  for (const { stage, state, attempt = 0 } of events) stages[stage] = { state, attempt };
  return stages;
};

/**
 * Runs a stage graph in a run directory. Each stage change goes to `run.json` and, appended, to `events.jsonl`.
 * - A stage of a resumed run that succeeded stays when its input digest and each of its artifacts verify, and no
 *   stage it needs or reads ran again. Else it runs again.
 * - A local stage that stopped while it ran runs again. An external stage that stopped while it ran is `uncertain`:
 *   its reconciler queries the external system first, and the stage runs again only when the query finds no result.
 * - A stage that is not requested is `skipped` with `requested: false`. A stage whose needs did not succeed is
 *   `skipped`.
 * - The signal cancels the stage that runs (its action stops its child processes) and every later stage.
 * @param {object} params
 * @param {ReadonlyArray<{id: string, kind: string, needs: string[], reads?: string[]}>} params.graph - The stages, in
 *   order.
 * @param {Record<string, (context: {signal?: AbortSignal, attempt: number, stages: object}) => Promise<object>>}
 *   params.actions - Each returns the outputs of its stage; `artifacts` lists files of the run directory.
 * @param {Record<string, () => Promise<?object>>} [params.reconcilers] - Per external stage: the outputs of a result
 *   the external system has, or null when it has none.
 * @param {Record<string, string>} [params.notRequested] - The reason of each stage that is not requested.
 * @param {Record<string, string>} [params.inputs] - The input digest of each stage.
 * @param {string} params.directory - The run directory.
 * @param {object} [params.record] - Fields of `run.json` besides the state and the stages.
 * @param {Record<string, object>} [params.previous] - The stages of the resumed run.
 * @param {AbortSignal} [params.signal]
 * @param {string} [params.actor]
 * @returns {Promise<{state: string, stages: Record<string, object>}>}
 * @memberof Lifecycle
 */
const runStageGraph = async ({
  graph,
  actions,
  reconcilers = {},
  notRequested = {},
  inputs = {},
  directory,
  record = {},
  previous = {},
  signal,
  actor = '',
}) => {
  const stages = {};
  const write = (state) =>
    writeStorageFile(
      nodePath.join(directory, 'run.json'),
      `${JSON.stringify({ ...record, state, updatedAt: new Date().toISOString(), stages }, null, 2)}\n`,
    );
  const set = (id, stage) => {
    stages[id] = stage;
    fs.appendFileSync(
      nodePath.join(directory, 'events.jsonl'),
      `${JSON.stringify({
        at: new Date().toISOString(),
        stage: id,
        state: stage.state,
        attempt: stage.attempt ?? 0,
        ...(stage.reason ? { reason: stage.reason } : {}),
        ...(stage.termination ? { termination: stage.termination } : {}),
      })}\n`,
      { mode: 0o600 },
    );
    write('running');
  };
  const ran = new Set();
  const reverified = (id, sources, stage) =>
    stage.inputs === (inputs[id] ?? '') &&
    sources.every((source) => !ran.has(source)) &&
    (stage.artifacts ?? []).every(({ path, sha256: digest }) => artifactDigest(directory, path) === digest);
  const keep = (before) => ({ attempt: before?.attempt ?? 0 });

  for (const { id, kind, needs, reads = [] } of graph) {
    const before = previous[id];
    if (before?.state === 'succeeded') {
      if (reverified(id, [...needs, ...reads], before)) {
        stages[id] = before;
        continue;
      }
      set(id, { ...keep(before), state: 'pending', reason: 'an input, an artifact or a needed stage changed' });
    }
    if (EXTERNAL_KINDS.includes(kind) && ['running', 'uncertain'].includes(before?.state)) {
      const found = reconcilers[id] ? await reconcilers[id]() : undefined;
      if (found) {
        ran.add(id);
        set(id, { ...before, ...found, state: 'succeeded', reason: 'reconciled: the external system has the result' });
        continue;
      }
      if (found === undefined) {
        set(id, { ...before, state: 'uncertain', reason: 'it stopped while it ran, and no query settles it' });
        continue;
      }
    }
    if (signal?.aborted) {
      set(id, { ...keep(before), state: 'cancelled', reason: `stopped by ${signal.reason ?? 'a signal'}` });
      continue;
    }
    if (notRequested[id]) {
      set(id, { ...keep(before), state: 'skipped', requested: false, reason: notRequested[id] });
      continue;
    }
    const blocked = needs.filter(
      (need) => graph.some((stage) => stage.id === need) && stages[need]?.state !== 'succeeded',
    );
    if (blocked.length > 0) {
      set(id, { ...keep(before), state: 'skipped', reason: `needs ${blocked.join(', ')}` });
      continue;
    }
    const attempt = (before?.attempt ?? 0) + 1;
    const run = { attempt, actor, startedAt: new Date().toISOString(), inputs: inputs[id] ?? '' };
    ran.add(id);
    set(id, { ...run, state: 'running' });
    try {
      const outputs = await actions[id]({ signal, attempt, stages });
      set(id, { ...outputs, ...run, state: 'succeeded', endedAt: new Date().toISOString(), exit: { code: 0 } });
    } catch (error) {
      const termination = error.termination ?? null;
      set(id, {
        ...run,
        state: termination || signal?.aborted ? 'cancelled' : 'failed',
        endedAt: new Date().toISOString(),
        exit: { code: typeof error.code === 'number' ? error.code : null },
        ...(termination ? { termination } : {}),
        reason: redactSensitiveText(`${error.message}`.split('\n')[0]),
      });
    }
  }
  const state = runStateOf(stages);
  write(state);
  return { state, stages };
};

/**
 * The secret scan of a directory: gitleaks with the `.gitleaks.toml` the directory holds or the one the caller names,
 * its report redacted. A run with no scanner fails its checks.
 * @param {string} directory
 * @param {{signal?: AbortSignal, report?: string, config?: string}} [options] - `report`: where the report goes;
 *   `checks/gitleaks.json` of the directory otherwise.
 * @returns {Promise<{tool: string, config: string, findings: number}>}
 * @memberof Lifecycle
 */
const gitleaksScan = async (
  directory,
  {
    signal,
    report = nodePath.join(directory, 'checks', 'gitleaks.json'),
    config = nodePath.join(directory, '.gitleaks.toml'),
  } = {},
) => {
  fs.mkdirpSync(nodePath.dirname(report));
  const version = secretScannerVersion();
  if (!version) throw new Error('gitleaks is not installed: the run has no secret scan');
  await runCommand(
    'gitleaks',
    [
      'dir',
      directory,
      ...(fs.existsSync(config) ? ['--config', config] : []),
      '--redact',
      '--no-banner',
      '--report-format',
      'json',
      '--report-path',
      report,
    ],
    { signal, processGroup: true, silentOnError: true, disableLog: true },
  );
  if (!fs.existsSync(report)) throw new Error('gitleaks wrote no report');
  return {
    tool: `gitleaks ${version}`,
    config: fs.existsSync(config) ? `.gitleaks.toml sha256:${sha256(fs.readFileSync(config))}` : 'gitleaks default',
    findings: fs.readJsonSync(report).length,
  };
};

/** The podman build of an image context, in a process group the signal stops. It returns the image digest. */
const podmanBuild = async (context, tag, { signal } = {}) => {
  await runCommand('podman', ['build', '--security-opt', 'label=disable', '-t', tag, context], {
    signal,
    processGroup: true,
  });
  return (
    await runCommand('podman', ['image', 'inspect', '--format', '{{.Digest}}', tag], { disableLog: true })
  ).stdout.trim();
};

/**
 * Runs the local stages of a plan with {@link runStageGraph}, in the run directory of the state root. Nothing outside
 * the run directory and the local container storage changes. The gated stages are not in the graph.
 * @param {object} params
 * @param {object} params.plan - A stored plan.
 * @param {string} params.root - The workspace.
 * @param {boolean} [params.buildImages] - Builds the images in local container storage.
 * @param {(context: string, tag: string, options: {signal?: AbortSignal}) => Promise<string>} [params.build] - The
 *   image build; podman in a process group otherwise. It returns the image digest.
 * @param {(directory: string, options: {signal?: AbortSignal}) => Promise<{tool: string, findings: number}>}
 *   [params.scan] - The secret scan of the run directory; gitleaks otherwise.
 * @param {string} [params.resume] - The run to resume.
 * @param {AbortSignal} [params.signal] - Stops the stage that runs, its child processes and every later stage.
 * @param {string} [params.actor]
 * @returns {Promise<{runId: string, directory: string, state: string, stages: object}>}
 * @memberof Lifecycle
 */
const executeLifecyclePlan = async ({
  plan,
  root,
  buildImages = false,
  build = podmanBuild,
  scan = gitleaksScan,
  resume = '',
  signal,
  actor = '',
}) => {
  if (plan.blocked.length > 0) throw refusal(`plan ${plan.planId} is blocked: ${plan.blocked.join('; ')}`);
  const runs = nodePath.join(lifecycleRoot(), 'plans', plan.planId, 'runs');
  // One process runs the stages of a plan at a time.
  const lock = await acquireHostLock({ name: hostLockName('template-deploy', runs), timeoutMs: 1, pollMs: 1 });
  if (!lock) throw refusal(`another process runs a stage of ${plan.planId}`);
  try {
    return await executeStages({ plan, root, buildImages, build, scan, resume, signal, runs, actor });
  } finally {
    lock.release();
  }
};

/** The stages of {@link executeLifecyclePlan}, under its lock. */
const executeStages = async ({ plan, root, buildImages, build, scan, resume, signal, runs, actor }) => {
  let runId = runIdFactory();
  let previous = {};
  if (resume) {
    if (!/^run-[0-9T]+-[0-9a-f]{6}$/.test(resume)) throw refusal(`invalid run id "${resume}"`);
    const promoted = nodePath.join(runs, resume);
    if (fs.existsSync(promoted)) fs.renameSync(promoted, `${promoted}.staging`);
    const file = nodePath.join(runs, `${resume}.staging`, 'run.json');
    if (!fs.existsSync(file)) throw refusal(`no run ${resume} of ${plan.planId}`);
    runId = resume;
    previous = fs.readJsonSync(file).stages ?? {};
  }
  const staging = nodePath.join(runs, `${runId}.staging`);
  if (!resume) writeStorageFile(nodePath.join(staging, 'plan.json'), `${JSON.stringify(plan, null, 2)}\n`);
  const toolchain = toolchainOf();

  const actions = {
    source: async () => ({
      revision: plan.source.canonical.revision,
      identity: plan.source.identity,
      tree: plan.source.tree,
    }),
    'dependency-plans': async () => ({ deploys: plan.deploys.length }),
    config: async () => {
      const outputs = {};
      const files = [];
      const enginePackageJson = fs.readJsonSync(nodePath.join(root, 'package.json'));
      for (const deploy of plan.deploys) {
        const currentPath = nodePath.join(root, deploy.manifest.path);
        const manifest = buildDeployPackageJson({
          deployId: deploy.deployId,
          enginePackageJson,
          catalog: await loadDeployCatalog(deploy.deployId),
          currentPackageJson: fs.existsSync(currentPath) ? fs.readJsonSync(currentPath) : {},
          dependencies: deploy.plan.dependencies,
        });
        const file = `config/${deploy.deployId}/package.json`;
        writeStorageFile(nodePath.join(staging, file), `${JSON.stringify(manifest, null, 2)}\n`);
        writeStorageFile(
          nodePath.join(staging, 'config', deploy.deployId, 'diff.json'),
          `${JSON.stringify(deploy.manifest, null, 2)}\n`,
        );
        files.push(file);
        outputs[deploy.deployId] = { sha256: artifactDigest(staging, file), diff: deploy.manifest.diff };
      }
      return { outputs, artifacts: artifactsOf(staging, files) };
    },
    'package-projections': async ({ signal: stop }) => {
      const packages = {};
      const files = [];
      const out = nodePath.join(staging, 'packages');
      fs.mkdirpSync(out);
      const names = new Set(plan.packages.map(({ name }) => name));
      for (const entry of plan.packages.filter(({ workspace }) => workspace)) {
        const directory = nodePath.join(root, entry.path);
        const { stdout } = await runCommand('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', out], {
          cwd: directory,
          signal: stop,
          processGroup: true,
          disableLog: true,
        });
        const [pack] = JSON.parse(stdout);
        const manifest = fs.readJsonSync(nodePath.join(directory, 'package.json'));
        const onSet = (field) =>
          Object.fromEntries(Object.entries(manifest[field] ?? {}).filter(([name]) => names.has(name)));
        const tarball = `packages/${pack.filename}`;
        files.push(tarball);
        packages[pack.name] = {
          version: pack.version,
          integrity: pack.integrity,
          shasum: pack.shasum,
          files: pack.files.length,
          tarball,
          engines: manifest.engines ?? {},
          dependencies: onSet('dependencies'),
          peerDependencies: onSet('peerDependencies'),
          // The export run of the projection repository: empty until the projection is exported.
          exportRun: { id: '', url: '' },
        };
      }
      return { packages, artifacts: artifactsOf(staging, files) };
    },
    template: async () => {
      const { packApplicationTemplate } = await import('./application-template.js');
      const { archive, manifest } = await packApplicationTemplate({
        root,
        out: nodePath.join(staging, 'template'),
        version: requireWorkspaceModule('catalog', { root }).TEMPLATE_VERSION,
      });
      const file = nodePath.relative(staging, archive);
      return {
        file,
        version: manifest.version,
        projectSchema: manifest.projectSchema,
        digest: manifest.digest,
        runtime: manifest.runtime,
        builder: manifest.builder,
        lockfile: manifest.lockfile,
        files: manifest.files.length,
        artifacts: artifactsOf(staging, [file, `${file}.json`]),
      };
    },
    'image-contexts': async () => {
      const { routeImageContext } = await import('./route-repositories.js');
      const contexts = {};
      const files = [];
      for (const deploy of plan.deploys) {
        const catalog = await loadDeployCatalog(deploy.deployId);
        const full = await productDependencyPlanFactory({ deployId: deploy.deployId, catalog, root });
        const target = {
          out: nodePath.join(staging, 'images', deploy.deployId, 'context'),
          source: {
            repository: plan.source.canonical.repository,
            commit: plan.source.canonical.revision,
            planId: plan.planId,
          },
          root,
        };
        const context =
          full.routes === 'image'
            ? await routeImageContext({ ...target, deployId: deploy.deployId, dockerfile: full.image.dockerfile })
            : productImageContextFactory({ ...target, plan: full });
        const file = `images/${deploy.deployId}/context/image-manifest.json`;
        files.push(file);
        contexts[deploy.deployId] = { name: full.image.name, files: context.files, lockfile: context.lockfile };
      }
      return { contexts, artifacts: artifactsOf(staging, files) };
    },
    images: async ({ signal: stop, stages }) => {
      const images = {};
      for (const [deployId, { name }] of Object.entries(stages['image-contexts'].contexts ?? {})) {
        const tag = `localhost/${name}:${plan.planId}`;
        const digest = await build(nodePath.join(staging, 'images', deployId, 'context'), tag, { signal: stop });
        images[deployId] = { name, tag, digest };
      }
      return { images };
    },
    checks: async ({ signal: stop, stages }) => {
      // Every artifact an earlier stage recorded still has its digest.
      const changed = Object.values(stages)
        .flatMap(({ artifacts = [] }) => artifacts)
        .filter(({ path, sha256: digest }) => artifactDigest(staging, path) !== digest)
        .map(({ path }) => path);
      if (changed.length > 0) throw new Error(`artifacts changed after their stage: ${changed.join(', ')}`);
      // The npm layer of each image: a CycloneDX SBOM from its lockfile. The OS layer needs the built image.
      const sbom = {};
      const files = [];
      for (const [deployId, { lockfile }] of Object.entries(stages['image-contexts'].contexts ?? {})) {
        if (!lockfile) continue;
        const { stdout } = await runCommand(
          'npm',
          ['sbom', '--package-lock-only', '--omit', 'dev', '--sbom-format', 'cyclonedx'],
          {
            cwd: nodePath.join(staging, 'images', deployId, 'context'),
            signal: stop,
            processGroup: true,
            disableLog: true,
          },
        );
        const file = `checks/sbom/${deployId}.cdx.json`;
        writeStorageFile(nodePath.join(staging, file), stdout);
        files.push(file);
        sbom[deployId] = { file, layer: 'npm', components: (JSON.parse(stdout).components ?? []).length };
      }
      const secrets = await scan(staging, { signal: stop });
      if (secrets.findings !== 0) throw new Error(`${secrets.tool} found ${secrets.findings} secret(s) in the run`);
      return {
        artifactsVerified: true,
        secrets: { tool: secrets.tool, findings: secrets.findings },
        sbom,
        artifacts: artifactsOf(staging, files),
      };
    },
    'release-manifest': async ({ stages }) => {
      const template = stages.template ?? {};
      const contexts = stages['image-contexts']?.contexts ?? {};
      const manifest = releaseManifestFactory({
        plan,
        runId,
        packages: stages['package-projections']?.packages ?? {},
        template:
          template.state === 'succeeded'
            ? {
                version: template.version,
                projectSchema: template.projectSchema,
                digest: template.digest,
                runtime: template.runtime,
                builder: template.builder,
                lockfile: template.lockfile ?? null,
              }
            : null,
        images: Object.fromEntries(
          Object.entries(stages.images?.images ?? {}).map(([deployId, { name, digest }]) => [
            deployId,
            { name, digest, lockfile: contexts[deployId]?.lockfile ?? '' },
          ]),
        ),
        configuration: Object.fromEntries(
          Object.entries(stages.config?.outputs ?? {}).map(([deployId, { sha256: digest }]) => [
            deployId,
            { sha256: digest },
          ]),
        ),
        toolchain,
      });
      const problems = releaseManifestProblems(manifest);
      if (problems.length > 0) throw new Error(`the release manifest is not valid: ${problems.join('; ')}`);
      const file = 'release-manifest.json';
      writeStorageFile(nodePath.join(staging, file), `${JSON.stringify(manifest, null, 2)}\n`);
      return {
        sha256: artifactDigest(staging, file),
        complete: manifest.complete,
        missing: manifest.missing,
        artifacts: artifactsOf(staging, [file]),
      };
    },
  };

  const graph = LIFECYCLE_STAGES.filter(({ runs: mode }) => mode === 'plan' || mode.startsWith('execute'));
  const result = await runStageGraph({
    graph,
    actions,
    notRequested: buildImages ? {} : { images: 'not requested: no --build-images' },
    inputs: Object.fromEntries(graph.map(({ id }) => [id, plan.fingerprint])),
    directory: staging,
    record: { schemaVersion: LIFECYCLE_SCHEMA_VERSION, runId, planId: plan.planId, toolchain },
    previous,
    signal,
    actor,
  });
  const directory = nodePath.join(runs, runId);
  fs.renameSync(staging, directory);
  return { runId, directory, state: result.state, stages: result.stages };
};

/**
 * The runs of a plan, newest first.
 * @param {string} planId
 * @returns {object[]}
 * @memberof Lifecycle
 */
const lifecycleRuns = (planId) => {
  const runs = nodePath.join(lifecycleRoot(), 'plans', planId, 'runs');
  if (!fs.existsSync(runs)) return [];
  return fs
    .readdirSync(runs)
    .filter((name) => !name.endsWith('.staging') && fs.existsSync(nodePath.join(runs, name, 'run.json')))
    .sort()
    .reverse()
    .map((name) => ({
      ...fs.readJsonSync(nodePath.join(runs, name, 'run.json')),
      directory: nodePath.join(runs, name),
    }));
};

/**
 * Checks a validation deployment of one deploy id: a plan for validation from a clean commit, a run of it that
 * succeeded with a complete release manifest and an image digest for the deploy id, and a validation target. It
 * returns the deployment record; it applies nothing.
 * @param {{plan: object, runs: object[], deployId: string, environment: string, target?: string}} params
 * @returns {object}
 * @memberof Lifecycle
 */
const validationDeployGate = ({ plan, runs, deployId, environment, target = '' }) => {
  assertLifecycleScope({ channel: plan.channel, environment, operation: 'deploy' });
  if (plan.environment !== 'validation')
    throw refusal(`plan ${plan.planId} is for ${plan.environment}, not validation`);
  if (plan.source.uncommitted > 0) throw refusal(`plan ${plan.planId} was made from uncommitted changes`);
  if (!plan.deploys.some((deploy) => deploy.deployId === deployId))
    throw refusal(`plan ${plan.planId} does not name ${deployId}`);
  const run = runs.find(
    (entry) =>
      entry.state === 'succeeded' &&
      entry.stages?.['release-manifest']?.complete === true &&
      entry.stages?.images?.images?.[deployId]?.digest,
  );
  if (!run)
    throw refusal(
      `no run of ${plan.planId} succeeded with a complete release manifest and an image of ${deployId}: ` +
        'run --execute --build-images',
    );
  if (!target)
    throw refusal('no validation target: set UNDERPOST_VALIDATION_CONTEXT to a non-production cluster context');
  const { tag, digest } = run.stages.images.images[deployId];
  return {
    planId: plan.planId,
    runId: run.runId,
    deployId,
    environment,
    channel: plan.channel,
    source: plan.source.canonical,
    sources: plan.sources.filter((source) => source.deployId === deployId),
    image: { tag, digest },
    releaseManifest: run.stages['release-manifest'].sha256,
    target,
  };
};

/** The deployment directory of a deploy id. */
const deploymentDirectory = (deployId) => nodePath.join(lifecycleRoot(), 'deployments', deployId);

/**
 * The validation deployment records of a deploy id, newest first.
 * @param {string} deployId
 * @returns {object[]}
 * @memberof Lifecycle
 */
const lifecycleDeployments = (deployId) => {
  const directory = deploymentDirectory(deployId);
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .reverse()
    .map((name) => fs.readJsonSync(nodePath.join(directory, name)));
};

/**
 * The digest a rollback of a deploy id returns to: the newest ready deployment before the newest one.
 * @param {string} deployId
 * @returns {?object} Its deployment record; null when there is none.
 * @memberof Lifecycle
 */
const rollbackTarget = (deployId) =>
  lifecycleDeployments(deployId)
    .slice(1)
    .find((entry) => entry.readiness === 'ready') ?? null;

/** The idempotency key of a deployment: one deploy id, one target, one image digest, one release manifest. */
const deploymentKey = ({ deployId, target, image, releaseManifest }) =>
  sha256(canonicalJson({ deployId, target, digest: image.digest, releaseManifest })).slice(0, 16);

/**
 * Applies a checked validation deployment and records it: actor, environment, source commit, image digest, release
 * manifest digest, the previous ready digest, the readiness result, and the rollback result when the new digest is not
 * ready. The record is written before the apply (`running`), so an interrupted apply leaves an `uncertain` record. The
 * next apply of the deploy id first queries the target for it: a target that runs the digest settles it as
 * `reconciled`; a target that does not settles it as `not-applied`; with no query, the deploy id stays refused. A
 * deployment with the key of a settled ready deployment is not applied again.
 * @param {object} params
 * @param {object} params.record - {@link validationDeployGate} output.
 * @param {(image: {tag: string, digest: string}) => Promise<void>} params.apply - Applies one image to the target.
 * @param {() => Promise<boolean>} params.readiness - Whether the deployment answers ready.
 * @param {() => Promise<string>} [params.current] - The image digest the target runs.
 * @param {string} params.actor
 * @returns {Promise<object>} The deployment record.
 * @memberof Lifecycle
 */
const applyValidationDeployment = async ({ record, apply, readiness, current, actor }) => {
  const directory = deploymentDirectory(record.deployId);
  const save = (entry) => writeStorageFile(nodePath.join(directory, entry.file), `${JSON.stringify(entry, null, 2)}\n`);
  for (const open of lifecycleDeployments(record.deployId).filter(({ state }) => state === 'running')) {
    if (!current)
      throw refusal(
        `the deployment ${open.key} of ${record.deployId} is uncertain: query the target before a new apply`,
      );
    const runs = (await current()) === open.image.digest;
    save({
      ...open,
      state: runs ? 'reconciled' : 'not-applied',
      readiness: runs ? ((await readiness()) ? 'ready' : 'not-ready') : 'not-applied',
      reconciledAt: new Date().toISOString(),
    });
  }
  const key = deploymentKey(record);
  const done = lifecycleDeployments(record.deployId).find((entry) => entry.key === key && entry.readiness === 'ready');
  if (done) return { ...done, repeated: true };
  const previous = lifecycleDeployments(record.deployId).find((entry) => entry.readiness === 'ready') ?? null;
  const startedAt = new Date().toISOString();
  const entry = {
    ...record,
    key,
    actor,
    startedAt,
    previousDigest: previous?.image.digest ?? '',
    state: 'running',
    file: `${startedAt.replace(/[-:.]/g, '')}-${record.runId}.json`,
  };
  save(entry);
  await apply(record.image);
  entry.readiness = (await readiness()) ? 'ready' : 'not-ready';
  if (entry.readiness !== 'ready' && previous) {
    await apply(previous.image);
    entry.rollback = { to: previous.image.digest, readiness: (await readiness()) ? 'ready' : 'not-ready' };
  }
  entry.state = entry.readiness === 'ready' ? 'succeeded' : 'failed';
  entry.endedAt = new Date().toISOString();
  save(entry);
  return entry;
};

export {
  LIFECYCLE_ENVIRONMENTS,
  LIFECYCLE_LAYERS,
  LIFECYCLE_SCHEMA_VERSION,
  LIFECYCLE_STAGES,
  RUN_STATES,
  STAGE_STATES,
  applyValidationDeployment,
  assertLifecycleScope,
  assertPlanFresh,
  checkoutSnapshot,
  collectLifecycleInputs,
  configuredDeployIds,
  executeLifecyclePlan,
  gitleaksScan,
  lifecycleLayersFactory,
  lifecyclePlanFactory,
  lifecycleDeployments,
  lifecycleRoot,
  lifecycleRuns,
  manifestDiffFactory,
  readLifecyclePlan,
  reconstructRun,
  rollbackTarget,
  runStageGraph,
  runStateOf,
  saveLifecyclePlan,
  validationDeployGate,
};
