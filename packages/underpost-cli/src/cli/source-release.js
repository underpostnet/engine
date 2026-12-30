/**
 * `underpost source-release`: the source channel resolver, the Release Job and the release store, for
 * the deploy scripts on a host.
 *
 * @module packages/underpost-cli/src/cli/source-release.js
 * @namespace UnderpostSourceRelease
 */
import Underpost from '../index.js';
import { appSecretName } from './app.js';
import { RELEASE_STORE_ROOT, assertReleaseId, assertSourceChannel } from '@underpostnet/runtime/release';
import { releaseJobManifestFactory, releaseJobName, runReleaseJob } from '../server/release/release-job.js';
import { imageDigestOf, knownGoodDescriptor, readDescriptor } from '../server/release/deployment-descriptor.js';
import { RELEASE_STEPS, beginStep, endStep, groupProblems, readGroup } from '../server/release/release-group.js';
import { acquireHostLock } from '../server/runtime/host-lock.js';
import { ReleaseWorkspace, pruneReleaseStore, stageReleaseEngine } from '../server/release/release-workspace.js';
import { ensureContainerStorage } from '../server/security/container-storage.js';
import { shellExec } from '../server/runtime/process.js';

/**
 * Puts the staged engine over the image's engine and installs its dependencies, so a Release Job runs
 * the CLI the deploy runs, not the one its image was published with.
 */
const ENGINE_OVERLAY =
  'cp -r --no-preserve=mode "$UNDERPOST_RELEASE_STORE/.engine/." /home/dd/engine/ && ' +
  'cd /home/dd/engine && npm install --no-audit --no-fund';

/** Parses `KEY=value,KEY=value` into an object. */
const variablesFactory = (value = '') =>
  Object.fromEntries(
    `${value}`
      .split(',')
      .map((pair) => pair.trim())
      .filter(Boolean)
      .map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]),
  );

/**
 * The data-release Secret a Release Job reads. A production Job reads the immutable Secret of an engine deployment:
 * the one `--deployment` names, or the newest verified one of the deploy id. Another environment reads the `app apply`
 * projection of its scope.
 * @param {Object} options
 * @returns {{name: string, namespace: string, revision: string, deploymentId: string}}
 */
const releaseSecretOf = (options) => {
  const env = options.env || 'production';
  if (env !== 'production' && !options.deployment)
    return {
      name: appSecretName(options.deployId, env, '', options.scope),
      namespace: Underpost.namespace.of('releases', { options }),
      revision: '',
      deploymentId: '',
    };
  const descriptor = options.deployment
    ? readDescriptor(options.deployment)
    : knownGoodDescriptor(options.deployId, env);
  if (!descriptor) throw new Error(`${options.deployId} ${env} has no verified deployment: pass --deployment <id>`);
  const release = descriptor.configuration?.release;
  if (descriptor.deployId !== options.deployId || !release?.secret?.name)
    throw new Error(`Deployment ${descriptor.deploymentId} holds no data-release Secret of ${options.deployId}`);
  return {
    name: release.secret.name,
    namespace: release.namespace,
    revision: release.secret.revision,
    deploymentId: descriptor.deploymentId,
  };
};

/** Runs one change of a release group under the host lock of its deploy id. */
const withGroup = async (groupId, change) => {
  const head = readGroup(groupId);
  const lock = await acquireHostLock({ name: `release-group-${head.deployId}-${head.env}`, timeoutMs: 30000 });
  if (!lock) throw new Error(`Another process changes a release group of ${head.deployId} ${head.env}`);
  try {
    return change(readGroup(groupId));
  } finally {
    lock.release();
  }
};

/**
 * @class UnderpostSourceRelease
 * @memberof UnderpostSourceRelease
 */
class UnderpostSourceRelease {
  static API = {
    /**
     * Prints the repository a source channel fetches a public repository from.
     * @param {string} repository - The public repository.
     * @param {{channel?: string}} [options]
     * @returns {string}
     * @memberof UnderpostSourceRelease
     */
    repository(repository, options = {}) {
      const slug = Underpost.repo.sourceRepoFactory(repository, assertSourceChannel(options.channel || 'public'));
      console.log(slug);
      return slug;
    },

    /**
     * Runs one command in a Release Job on the engine the deploy runs, staged from this checkout, and
     * waits for its end.
     * The Job reads one Secret ({@link releaseSecretOf}). With `--group` and `--step`, the release group records
     * the intent of the step before the Job starts and its result after: Job, image digest, Secret revision, status
     * and the idempotency key `<group>:<step>`.
     * @param {string} releaseId
     * @param {Object} options - `deployId`, `image`, `cmd`, `scope`, and optionally `deployment`, `group`, `step`,
     *   `env`, `setEnv`, `nodeName`, `namespace`, `store`, `timeout`, `imagePullPolicy`, `dryRun`.
     * @returns {Promise<boolean>} Whether the Job succeeded.
     * @memberof UnderpostSourceRelease
     */
    async job(releaseId, options = {}) {
      const id = assertReleaseId(releaseId);
      for (const key of ['deployId', 'image', 'cmd', 'scope'])
        if (!options[key])
          throw new Error(`source-release job needs --${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`);
      if (!!options.group !== !!options.step) throw new Error('source-release job takes --group and --step together');
      if (
        options.step &&
        RELEASE_STEPS[options.step]?.component !== 'data' &&
        RELEASE_STEPS[options.step]?.component !== 'content'
      )
        throw new Error(`${options.step} is no data or content step of a release group`);
      const secret = releaseSecretOf(options);
      const namespace = secret.namespace;
      const timeoutSeconds = Number(options.timeout) || 3600;
      const name = releaseJobName({ deployId: options.deployId, releaseId: id });
      const storePath = options.store || RELEASE_STORE_ROOT;
      const manifest = releaseJobManifestFactory({
        name,
        namespace,
        image: options.image,
        command: `${ENGINE_OVERLAY} && ${options.cmd}`,
        secretName: secret.name,
        variables: variablesFactory(options.setEnv),
        deployId: options.deployId,
        releaseId: id,
        scheduling: Underpost.namespace.podScheduling({ resource: 'releases', options, node: options.nodeName }),
        storePath,
        timeoutSeconds,
        imagePullPolicy: options.imagePullPolicy || 'IfNotPresent',
      });
      if (options.dryRun) {
        console.log(manifest);
        return true;
      }
      await Underpost.namespace.ensure({ resource: 'releases', options });
      const engine = stageReleaseEngine({ root: storePath, deployId: options.deployId });
      // The Job reads the store through a hostPath, so the store carries the label a container reads.
      ensureContainerStorage(storePath, { execute: shellExec });
      const result = {
        job: name,
        image: imageDigestOf(options.image),
        secret: secret.name,
        secretRevision: secret.revision,
        idempotencyKey: options.group ? `${options.group}:${options.step}` : '',
        irreversible: `${!!RELEASE_STEPS[options.step]?.irreversible}`,
      };
      if (options.group)
        await withGroup(options.group, (group) =>
          beginStep(group, options.step, {
            intent: result,
            problems: RELEASE_STEPS[options.step].promotion
              ? groupProblems(
                  group,
                  Object.fromEntries(
                    Object.entries(group.components).map(([component, id]) => [component, readDescriptor(id)]),
                  ),
                )
              : [],
          }),
        );
      console.log(`Release Job ${name} runs engine ${engine.revision}`);
      let succeeded = false;
      try {
        succeeded = await runReleaseJob({ manifest, name, namespace, timeoutSeconds });
        return succeeded;
      } finally {
        if (options.group)
          await withGroup(options.group, (group) =>
            endStep(group, options.step, {
              result: { ...result, status: succeeded ? 'succeeded' : 'failed' },
              failed: !succeeded,
              error: succeeded ? '' : `Release Job ${name} did not succeed`,
            }),
          );
      }
    },

    /**
     * Fetches the exact source revision of a release into the release store of this host and seals it with its
     * record. A workspace of the same revision is reused; one of another revision is refused.
     * @param {string} releaseId
     * @param {{record?: string, fetchFrom?: string, store?: string}} [options] - `record` is a JSON object that names
     *   `sourceRepository` and `sourceRevision`; `fetchFrom` is where the source is fetched from, the
     *   `sourceRepository` of the record by default.
     * @returns {string} The workspace directory.
     * @memberof UnderpostSourceRelease
     */
    workspace(releaseId, options = {}) {
      if (!options.record) throw new Error('source-release workspace needs --record');
      const record = JSON.parse(options.record);
      if (!record || typeof record !== 'object' || Array.isArray(record) || !record.sourceRepository)
        throw new Error('--record is a JSON object that names sourceRepository and sourceRevision');
      const { dir } = ReleaseWorkspace.materialize({
        root: options.store || RELEASE_STORE_ROOT,
        releaseId,
        record,
        repository: options.fetchFrom || record.sourceRepository,
      });
      console.log(dir);
      return dir;
    },

    /**
     * Removes the release workspaces of the store on this host, but the one of the kept release.
     * @param {string} releaseId - The release whose workspace stays.
     * @param {{store?: string}} [options]
     * @returns {string[]} The release ids whose workspaces were removed.
     * @memberof UnderpostSourceRelease
     */
    prune(releaseId, options = {}) {
      const removed = pruneReleaseStore({ root: options.store || RELEASE_STORE_ROOT, keep: [releaseId] });
      console.log(removed.length ? `Removed the workspaces of ${removed.join(', ')}` : 'No workspace to remove');
      return removed;
    },

    /**
     * Commander action: `source-release <operation> <subject>`.
     * @param {string} operation - `repository`, `job`, `workspace` or `prune`.
     * @param {string} subject - The public repository, or the release id.
     * @param {Object} options
     * @memberof UnderpostSourceRelease
     */
    async callback(operation, subject, options = {}) {
      if (operation === 'repository') return UnderpostSourceRelease.API.repository(subject, options);
      if (operation === 'workspace') return UnderpostSourceRelease.API.workspace(subject, options);
      if (operation === 'prune') return UnderpostSourceRelease.API.prune(subject, options);
      if (operation === 'job') {
        if (!(await UnderpostSourceRelease.API.job(subject, options))) process.exit(1);
        return;
      }
      throw new Error(`Unknown source-release operation "${operation}": use repository, job, workspace or prune`);
    },
  };
}

export default UnderpostSourceRelease;
