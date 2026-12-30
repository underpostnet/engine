/**
 * `underpost source-release`: the source channel resolver, the Release Job and the release store, for
 * the deploy scripts on a host.
 *
 * @module packages/underpost-cli/src/cli/source-release.js
 * @namespace UnderpostSourceRelease
 */
import nodePath from 'node:path';
import Underpost from '../index.js';
import { appSecretName } from './app.js';
import {
  RELEASE_STORE_ROOT,
  assertReleaseId,
  assertSourceChannel,
  workspaceRecordFactory,
} from '@underpostnet/runtime/release';
import { releaseJobManifestFactory, releaseJobName, runReleaseJob } from '../server/release/release-job.js';
import { WORKLOAD_TRUST_PATH, syncWorkloadTrust } from '../server/auth/workload-pod.js';
import { commandLineOperation, loadDeployCatalog } from '@underpostnet/runtime/catalog';
import { domainOriginVariable } from '@underpostnet/runtime/routes';
import { imageDigestOf, knownGoodDescriptor, readDescriptor } from '../server/release/deployment-descriptor.js';
import { RELEASE_STEPS, beginStep, endStep, groupProblems, readGroup } from '../server/release/release-group.js';
import { allowedSignersOf, readPlan, releaseCheckoutsDir } from '../server/release/private-release.js';
import { acquireHostLock } from '../server/runtime/host-lock.js';
import { ReleaseWorkspace, pruneReleaseStore, stageReleaseEngine } from '../server/release/release-workspace.js';
import { ensureContainerStorage } from '../server/security/container-storage.js';
import { shellExec } from '../server/runtime/process.js';

/** A word of the command line of a Release Job: it may hold spaces, but no quote and no shell syntax. */
const RELEASE_ARGUMENT = /^[A-Za-z0-9._:/=,@+ -]{1,256}$/;
const RELEASE_ARGUMENTS_LIMIT = 32;

/**
 * The command of a Release Job: a command of the product CLI of the deployment that its catalog names, as the
 * arguments of `node`. Any other command line is refused.
 * @param {string} deployId
 * @param {string[]} command - The command line after the CLI name.
 * @returns {Promise<{argv: string[], operation: string}>}
 */
const releaseCommandOf = async (deployId, command = []) => {
  if (!command.length) throw new Error('source-release job needs the product command after --');
  if (command.length > RELEASE_ARGUMENTS_LIMIT)
    throw new Error(`source-release job takes at most ${RELEASE_ARGUMENTS_LIMIT} words of a product command`);
  const bad = command.find((word) => !RELEASE_ARGUMENT.test(word));
  if (bad !== undefined) throw new Error(`source-release job refuses the word ${JSON.stringify(bad)}`);
  const catalog = await loadDeployCatalog(deployId);
  const [cli] = Object.keys(catalog.packageBin ?? {});
  const { operation } = commandLineOperation(catalog.capabilities?.commands ?? {}, command);
  if (!cli || !operation) throw new Error(`${command.join(' ')} is no command of the ${deployId} catalog`);
  return { argv: [`bin/${cli}`, ...command], operation };
};

/** The origins of the domain APIs a Release Job reads, from `<domain>=<https origin>` values. */
const domainOriginsOf = (values = []) =>
  Object.fromEntries(
    values.map((value) => {
      const [domain, origin] = [value.slice(0, value.indexOf('=')), value.slice(value.indexOf('=') + 1)];
      let url = null;
      try {
        url = new URL(origin);
      } catch {}
      if (!/^[a-z][a-z0-9-]*$/.test(domain) || url?.protocol !== 'https:' || url.origin !== origin)
        throw new Error(`--domain-origin ${value} is no <domain>=<https origin>`);
      return [domainOriginVariable(domain), origin];
    }),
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

/**
 * The workspace of a product source of an approved private release: its record from the signed plan, and the checkout
 * the release acquired. No product code runs and no remote is read.
 * @param {string} releaseId - The private release.
 * @param {string} name - The product source.
 * @returns {Promise<{record: object, repository: string}>}
 */
const plannedWorkspace = async (releaseId, name) => {
  const { plan, directory } = readPlan({ releaseId, allowedSigners: allowedSignersOf() });
  const { controlPlane, products } = plan.sources;
  const source = products.find((product) => product.name === name);
  if (!source?.artifact) throw new Error(`The plan of ${releaseId} pins no artifact of a product source ${name}`);
  const { releaseRepositories } = await loadDeployCatalog(plan.deployId);
  return {
    record: workspaceRecordFactory({
      repository: releaseRepositories.find((declared) => declared.name === name).repository,
      revision: source.commit,
      digest: source.artifact.digest,
      channel: plan.channel,
      sourceRepository: source.repository,
      sources: [{ ...controlPlane, name: 'engine' }, ...products].map(({ name: at, repository, commit }) => ({
        name: at,
        repository,
        sourceRevision: commit,
      })),
    }),
    repository: nodePath.join(releaseCheckoutsDir(directory), name),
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
     * Runs one command of the product CLI in a Release Job on the engine the deploy runs, staged from this checkout,
     * and waits for its end. The catalog of the deployment names the command; no shell parses it.
     * The Job reads one Secret ({@link releaseSecretOf}). With `--group` and `--step`, the release group records
     * the intent of the step before the Job starts and its result after: Job, image digest, Secret revision, status
     * and the idempotency key `<group>:<step>`.
     * @param {string} releaseId
     * @param {string[]} command - The command line of the product CLI, after its name.
     * @param {Object} options - `deployId`, `image`, `scope`, and optionally `deployment`, `group`, `step`,
     *   `env`, `domainOrigin`, `nodeName`, `namespace`, `store`, `timeout`, `imagePullPolicy`, `dryRun`.
     * @returns {Promise<boolean>} Whether the Job succeeded.
     * @memberof UnderpostSourceRelease
     */
    async job(releaseId, command = [], options = {}) {
      const id = assertReleaseId(releaseId);
      for (const key of ['deployId', 'image', 'scope'])
        if (!options[key])
          throw new Error(`source-release job needs --${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`);
      if (!!options.group !== !!options.step) throw new Error('source-release job takes --group and --step together');
      if (
        options.step &&
        RELEASE_STEPS[options.step]?.component !== 'data' &&
        RELEASE_STEPS[options.step]?.component !== 'content'
      )
        throw new Error(`${options.step} is no data or content step of a release group`);
      const { argv } = await releaseCommandOf(options.deployId, command);
      const secret = releaseSecretOf(options);
      const env = options.env || 'production';
      const production = env === 'production';
      const namespace = secret.namespace;
      const timeoutSeconds = Number(options.timeout) || 3600;
      const name = releaseJobName({ deployId: options.deployId, releaseId: id });
      const storePath = options.store || RELEASE_STORE_ROOT;
      const manifest = releaseJobManifestFactory({
        name,
        namespace,
        image: options.image,
        argv,
        stage: !production,
        secretName: secret.name,
        variables: {
          NODE_ENV: env,
          DEFAULT_DEPLOY_ID: options.deployId,
          ...domainOriginsOf(options.domainOrigin),
        },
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
      const engine = production ? null : stageReleaseEngine({ root: storePath, deployId: options.deployId });
      // The Job reads the store and the trust files through hostPaths, so both carry the label a container reads.
      syncWorkloadTrust();
      ensureContainerStorage([storePath, WORKLOAD_TRUST_PATH], { execute: shellExec });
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
      console.log(`Release Job ${name} runs ${engine ? `engine ${engine.revision}` : `image ${options.image}`}`);
      let succeeded = false;
      try {
        succeeded = await runReleaseJob({ manifest, name, deployId: options.deployId, namespace, timeoutSeconds });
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
     * @param {{privateRelease?: string, source?: string, record?: string, store?: string}} [options] -
     *   `privateRelease` with `source`: a product source of an approved private release ({@link plannedWorkspace}).
     *   `record`: a JSON object that names `sourceRepository`, which the source is fetched from, and `sourceRevision`.
     * @returns {Promise<string>} The workspace directory.
     * @memberof UnderpostSourceRelease
     */
    async workspace(releaseId, options = {}) {
      const { privateRelease, source } = options;
      if (Boolean(options.record) === Boolean(privateRelease) || Boolean(privateRelease) !== Boolean(source))
        throw new Error('source-release workspace needs --record, or --private-release and --source');
      const { record, repository } = privateRelease
        ? await plannedWorkspace(privateRelease, source)
        : { record: JSON.parse(options.record) };
      if (!record || typeof record !== 'object' || Array.isArray(record) || !record.sourceRepository)
        throw new Error('--record is a JSON object that names sourceRepository and sourceRevision');
      const { dir } = ReleaseWorkspace.materialize({
        root: options.store || RELEASE_STORE_ROOT,
        releaseId,
        record,
        repository: repository ?? record.sourceRepository,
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
     * @param {string[]} command - For job: the command line of the product CLI.
     * @param {Object} options
     * @memberof UnderpostSourceRelease
     */
    async callback(operation, subject, command = [], options = {}) {
      if (operation !== 'job' && command.length) throw new Error(`source-release ${operation} takes no command`);
      if (operation === 'repository') return UnderpostSourceRelease.API.repository(subject, options);
      if (operation === 'workspace') return UnderpostSourceRelease.API.workspace(subject, options);
      if (operation === 'prune') return UnderpostSourceRelease.API.prune(subject, options);
      if (operation === 'job') {
        if (!(await UnderpostSourceRelease.API.job(subject, command, options))) process.exit(1);
        return;
      }
      throw new Error(`Unknown source-release operation "${operation}": use repository, job, workspace or prune`);
    },
  };
}

export default UnderpostSourceRelease;
