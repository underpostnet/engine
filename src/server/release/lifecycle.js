/**
 * The lifecycle of `underpost run template-deploy`: a read-only plan, a local execution of its stages, and a
 * deployment to validation only. The channel names where each source comes from; the environment names where a
 * release applies. Neither implies the other. Publication and production deployment are never stages of it.
 * @module src/server/release/lifecycle.js
 * @namespace Lifecycle
 */

import crypto from 'node:crypto';
import fs from 'fs-extra';
import nodePath from 'node:path';
import { loadDeployCatalog } from '@underpost/runtime/catalog';
import {
  buildDeployPackageJson,
  productDependencyPlanFactory,
  productImageContextFactory,
  productImageDirectory,
} from '../build/package.js';
import { currentBranch, githubSlug, headRevision, remoteUrl } from '@underpost/runtime/git';
import { workingTreeChanges } from '../git/git.js';
import { runCommandSync } from '../runtime/process.js';
import { contentDigest, storageRootsFactory, writeStorageFile } from '@underpost/runtime/storage';
import { PACKAGE_PROJECTIONS, projectionRepository } from './package-projection.js';
import { SOURCE_LOCK_FILE, readSourceLockFile } from './source-lock.js';
import { assertSourceChannel, channelRepository } from './source-release.js';

/** The plan and run record format. */
const LIFECYCLE_SCHEMA_VERSION = 1;

/** The environments a lifecycle plan names. `validation` is the only one `--deploy` applies to. */
const LIFECYCLE_ENVIRONMENTS = Object.freeze(['validation', 'development', 'production']);

/**
 * The stages, in order. `kind` says what a stage does: `read`, `local-write` (the run directory of the state root),
 * `image-build` (local container storage), `deploy` or `remote-write`. A `gated` stage never runs from this
 * lifecycle: it needs its own request and approval.
 * @constant {ReadonlyArray<{id: string, kind: string, needs: string[], runs: string}>}
 * @memberof Lifecycle
 */
const LIFECYCLE_STAGES = Object.freeze([
  { id: 'source', kind: 'read', needs: [], runs: 'plan' },
  { id: 'dependency-plans', kind: 'read', needs: ['source'], runs: 'plan' },
  { id: 'config', kind: 'local-write', needs: ['dependency-plans'], runs: 'execute' },
  { id: 'image-contexts', kind: 'local-write', needs: ['config'], runs: 'execute' },
  { id: 'images', kind: 'image-build', needs: ['image-contexts'], runs: 'execute --build-images' },
  { id: 'package-projections', kind: 'local-write', needs: ['source'], runs: 'execute' },
  { id: 'template', kind: 'local-write', needs: ['package-projections'], runs: 'execute' },
  {
    id: 'release-manifest',
    kind: 'local-write',
    needs: ['config', 'image-contexts', 'package-projections'],
    runs: 'execute',
  },
  { id: 'validation-deploy', kind: 'deploy', needs: ['release-manifest', 'images'], runs: 'deploy' },
  { id: 'publish', kind: 'remote-write', needs: ['release-manifest'], runs: 'gated' },
  { id: 'production-deploy', kind: 'deploy', needs: ['release-manifest'], runs: 'gated' },
]);

const refusal = (message) => Object.assign(new Error(`[template-deploy] ${message}`), { expected: true });

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

/** JSON with sorted keys: one text for one value. */
const canonicalJson = (value) =>
  JSON.stringify(value, (key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
      : item,
  );

/**
 * Checks the channel and the environment of a lifecycle operation. A private-channel run applies to validation only;
 * `--deploy` applies to validation only.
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
    throw refusal('--deploy applies to validation only: production is a separate request');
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
 * Reads every input of a plan: the canonical source and its changes, the private configuration, each deploy and its
 * catalog-derived plan, the source locks of the product deployment repositories, and the package workspaces. It
 * writes nothing.
 * @param {{root: string, deployIds: string[]}} params
 * @returns {Promise<object>}
 * @memberof Lifecycle
 */
const collectLifecycleInputs = async ({ root, deployIds }) => {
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
  const deploys = [];
  const sources = [];
  for (const deployId of deployIds) {
    const catalog = await loadDeployCatalog(deployId);
    const plan = await productDependencyPlanFactory({ deployId, catalog, root });
    const imageDirectory = productImageDirectory(deployId);
    const imageManifest = nodePath.join(root, imageDirectory, 'package.json');
    const imageLock = nodePath.join(root, imageDirectory, 'package-lock.json');
    const image = fs.existsSync(nodePath.join(root, imageDirectory, 'Dockerfile'))
      ? {
          directory: imageDirectory,
          lock: fs.existsSync(imageLock) ? sha256(fs.readFileSync(imageLock)) : '',
          lockMatchesPlan:
            fs.existsSync(imageManifest) &&
            canonicalJson(fs.readJsonSync(imageManifest).dependencies) === canonicalJson(plan.dependencies),
        }
      : null;
    const currentManifest = nodePath.join(root, 'engine-private/conf', deployId, 'package.json');
    const current = fs.existsSync(currentManifest) ? (fs.readJsonSync(currentManifest).dependencies ?? {}) : {};
    deploys.push({
      deployId,
      runtime: catalog.runtime || 'nodejs',
      buildTargets: catalog.buildTargets,
      engineSource: {
        public: `underpostnet/engine-${deployId.slice(3)}`,
        private: `underpostnet/engine-test-${deployId.slice(3)}`,
      },
      plan: {
        complete: plan.complete,
        counts: plan.counts,
        undeclared: plan.undeclared,
        unresolved: plan.unresolved,
        dependencies: plan.dependencies,
        sources: plan.sources,
      },
      image,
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
    return {
      id,
      name,
      path,
      repository,
      version: fs.existsSync(manifest) ? fs.readJsonSync(manifest).version : '',
      manifestSha256: fs.existsSync(manifest) ? sha256(fs.readFileSync(manifest)) : '',
    };
  });
  return { engine, privateConf, deploys, sources, packages };
};

/**
 * The plan of one lifecycle run: every source at its revision, each repository the channel resolves, each deploy
 * with its dependency plan, image target and manifest diff, the package projections, and every operation that
 * writes or deploys. Its id is the digest of its inputs: the same inputs give the same plan.
 * @param {{inputs: object, channel: string, environment: string, actor?: string}} params
 * @returns {object}
 * @memberof Lifecycle
 */
const lifecyclePlanFactory = ({ inputs, channel, environment, actor = '' }) => {
  assertLifecycleScope({ channel, environment });
  const fingerprint = sha256(canonicalJson({ channel, environment, inputs }));
  const blocked = [];
  if (!inputs.engine.revision) blocked.push('the engine checkout has no commit');
  for (const deploy of inputs.deploys) {
    if (!deploy.plan.complete) blocked.push(`${deploy.deployId}: the dependency plan is not complete`);
    if (deploy.image && !deploy.image.lockMatchesPlan)
      blocked.push(`${deploy.deployId}: the image lockfile does not match the plan (run underpost package --lock)`);
  }
  return {
    schemaVersion: LIFECYCLE_SCHEMA_VERSION,
    planId: `plan-${fingerprint.slice(0, 16)}`,
    fingerprint,
    createdAt: new Date().toISOString(),
    actor,
    channel,
    environment,
    source: {
      canonical: {
        repository: inputs.engine.repository,
        revision: inputs.engine.revision,
        branch: inputs.engine.branch,
      },
      uncommitted: inputs.engine.changes.length,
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
  return fs.readJsonSync(path);
};

/**
 * Refuses a plan whose inputs changed after it was made: a commit, a working-tree change, a lockfile, a catalog or a
 * configuration.
 * @param {object} plan
 * @param {object} inputs - {@link collectLifecycleInputs} now.
 * @memberof Lifecycle
 */
const assertPlanFresh = (plan, inputs) => {
  const now = sha256(canonicalJson({ channel: plan.channel, environment: plan.environment, inputs }));
  if (now !== plan.fingerprint) throw refusal(`plan ${plan.planId} is stale: its inputs changed; run --plan again`);
};

/**
 * Runs the local stages of a plan into a staging directory of the state root, in stage order. A failed stage stops
 * every stage that needs it; the run is promoted to its final directory either way, with the state of each stage.
 * Nothing outside the run directory and the local container storage changes.
 * @param {{plan: object, root: string, buildImages?: boolean, build?: (context: string, tag: string) => string}} params
 * @returns {Promise<{runId: string, directory: string, state: string, stages: object}>}
 * @memberof Lifecycle
 */
const executeLifecyclePlan = async ({ plan, root, buildImages = false, build }) => {
  if (plan.blocked.length > 0) throw refusal(`plan ${plan.planId} is blocked: ${plan.blocked.join('; ')}`);
  const runId = `run-${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '')}-${crypto.randomBytes(3).toString('hex')}`;
  const runs = nodePath.join(lifecycleRoot(), 'plans', plan.planId, 'runs');
  const staging = nodePath.join(runs, `${runId}.staging`);
  const stages = {};
  const run = async (id, action) => {
    const stage = LIFECYCLE_STAGES.find((entry) => entry.id === id);
    const failed = stage.needs.filter((need) => stages[need] && stages[need].state !== 'done');
    if (failed.length > 0) return (stages[id] = { state: 'skipped', reason: `needs ${failed.join(', ')}` });
    try {
      stages[id] = { state: 'done', ...(await action()) };
    } catch (error) {
      stages[id] = { state: 'failed', reason: error.message };
    }
    return stages[id];
  };
  writeStorageFile(nodePath.join(staging, 'plan.json'), `${JSON.stringify(plan, null, 2)}\n`);
  stages.source = { state: 'done', revision: plan.source.canonical.revision };
  stages['dependency-plans'] = { state: 'done', deploys: plan.deploys.length };

  // The deploy manifest from the catalog-exact plan: what the generator switch writes to engine-private/conf.
  await run('config', async () => {
    const outputs = {};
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
      const file = nodePath.join(staging, 'config', deploy.deployId, 'package.json');
      writeStorageFile(file, `${JSON.stringify(manifest, null, 2)}\n`);
      writeStorageFile(
        nodePath.join(staging, 'config', deploy.deployId, 'diff.json'),
        `${JSON.stringify(deploy.manifest, null, 2)}\n`,
      );
      outputs[deploy.deployId] = { sha256: sha256(fs.readFileSync(file)), diff: deploy.manifest.diff };
    }
    return { outputs };
  });

  await run('image-contexts', async () => {
    const contexts = {};
    for (const deploy of plan.deploys.filter(({ image }) => image)) {
      const catalog = await loadDeployCatalog(deploy.deployId);
      const full = await productDependencyPlanFactory({ deployId: deploy.deployId, catalog, root });
      const out = nodePath.join(staging, 'images', deploy.deployId, 'context');
      const context = productImageContextFactory({
        plan: full,
        out,
        source: {
          repository: plan.source.canonical.repository,
          commit: plan.source.canonical.revision,
          planId: plan.planId,
        },
        root,
      });
      contexts[deploy.deployId] = { files: context.files, lockfile: context.lockfile };
    }
    return { contexts };
  });

  if (buildImages)
    await run('images', () => {
      const images = {};
      const builder =
        build ??
        ((context, tag) => {
          runCommandSync('podman', ['build', '--security-opt', 'label=disable', '-t', tag, context]);
          return runCommandSync('podman', ['image', 'inspect', '--format', '{{.Digest}}', tag]).stdout.trim();
        });
      for (const deployId of Object.keys(stages['image-contexts'].contexts ?? {})) {
        const tag = `localhost/${deployId}:${plan.planId}`;
        images[deployId] = { tag, digest: builder(nodePath.join(staging, 'images', deployId, 'context'), tag) };
      }
      return { images };
    });
  else stages.images = { state: 'skipped', reason: 'no --build-images' };

  await run('package-projections', () => {
    const packages = {};
    for (const entry of plan.packages) {
      if (!entry.workspace) {
        packages[entry.id] = { state: 'absent', reason: `${entry.path} is not a workspace` };
        continue;
      }
      const result = runCommandSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
        cwd: nodePath.join(root, entry.path),
      });
      const [pack] = JSON.parse(result.stdout);
      packages[entry.id] = {
        name: pack.name,
        version: pack.version,
        files: pack.files.length,
        size: pack.size,
        unpackedSize: pack.unpackedSize,
        integrity: pack.integrity,
        shasum: pack.shasum,
      };
    }
    return { packages };
  });

  await run('template', () => {
    throw new Error('the pinned application template archive is not implemented');
  });

  await run('release-manifest', () => {
    const manifest = {
      schemaVersion: LIFECYCLE_SCHEMA_VERSION,
      planId: plan.planId,
      runId,
      channel: plan.channel,
      environment: plan.environment,
      actor: plan.actor,
      source: plan.source,
      sources: plan.sources,
      packages: stages['package-projections'].packages ?? {},
      images: stages.images.images ?? {},
      configuration: stages.config.outputs ?? {},
      template: null,
    };
    writeStorageFile(nodePath.join(staging, 'release-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    return { sha256: sha256(fs.readFileSync(nodePath.join(staging, 'release-manifest.json'))) };
  });

  const state = Object.values(stages).some(({ state }) => state === 'failed') ? 'incomplete' : 'done';
  const record = { runId, planId: plan.planId, state, endedAt: new Date().toISOString(), stages };
  writeStorageFile(nodePath.join(staging, 'run.json'), `${JSON.stringify(record, null, 2)}\n`);
  const directory = nodePath.join(runs, runId);
  fs.renameSync(staging, directory);
  return { runId, directory, state, stages };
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
 * Checks a validation deployment of one deploy id: a plan for validation from a clean commit, a run of it with an
 * image digest for the deploy id and its release manifest, and a validation target. It returns the deployment record;
 * it applies nothing.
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
    (entry) => entry.stages?.['release-manifest']?.state === 'done' && entry.stages?.images?.images?.[deployId]?.digest,
  );
  if (!run) throw refusal(`no run of ${plan.planId} built an image of ${deployId}: run --execute --build-images`);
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

export {
  LIFECYCLE_ENVIRONMENTS,
  LIFECYCLE_SCHEMA_VERSION,
  LIFECYCLE_STAGES,
  assertLifecycleScope,
  assertPlanFresh,
  collectLifecycleInputs,
  configuredDeployIds,
  executeLifecyclePlan,
  lifecyclePlanFactory,
  lifecycleRuns,
  manifestDiffFactory,
  readLifecyclePlan,
  saveLifecyclePlan,
  validationDeployGate,
};
