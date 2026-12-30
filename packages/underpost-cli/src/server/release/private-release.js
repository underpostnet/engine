/**
 * The private release coordinator: it plans one private production release, acquires its sources, builds its images
 * offline on the control host, transfers them to the workload nodes and keeps the evidence. It reads private
 * repositories only (see {@link SourcePolicy}), never a public remote, and publishes nothing. The deployment
 * lifecycle stays with the descriptors and release groups: a deploy names the release, and its descriptors take their
 * sources and images from the signed manifest.
 * @module packages/underpost-cli/src/server/release/private-release.js
 * @namespace PrivateRelease
 */

import crypto from 'node:crypto';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import { loggerFactory, redactSensitiveText } from '@underpostnet/runtime/logging';
import { gitOutput, remoteUrlFactory, repositoryIdentityFactory, runGit } from '@underpostnet/runtime/git';
import {
  CONTROL_PLANE_SOURCE_NAME,
  channelRepository,
  configRepoFactory,
  engineSourceRepoFactory,
  parseRepositoryName,
  publicationBranch,
} from '@underpostnet/runtime/repository';
import { SOURCE_LOCK_FILE, readSourceLock } from '@underpostnet/runtime/release';
import { loadDeployCatalog } from '@underpostnet/runtime/catalog';
import { missingConfSecrets } from '@underpostnet/runtime/config';
import { assertPrivateDestination, assertPrivateRepository } from '../github/repository-catalog.js';
import { githubRequest, repositoryMetadata } from '../github/github-client.js';
import { readAuthPolicy, releaseSignersFile } from '../auth/auth-store.js';
import { bindingGrantReasons, nodeCapabilityReasons } from '../auth/authorization.js';
import { bindingOf } from '../auth/policy.js';
import { credentialPaths } from '../runtime/config-guard.js';
import { runCommandSync } from '../runtime/process.js';
import { bulkScratch, removeScratch } from '../runtime/scratch.js';
import { gitleaksScan, lifecycleRoot } from './lifecycle.js';
import { IMPORT_ACCOUNT } from './image-import.js';
import { hostNodeOf } from '../hypervisor/topology.js';
import { RELEASE_JOB_COMPONENTS, STEP_COMPONENTS } from './release-group.js';
import { projectionTrailers, publishProjection } from './projection-publisher.js';
import { BUILD_LIMITATIONS, baseImagesOf, buildInputProblems } from './image-build.js';
import { lockfileProblems, nodeDistributionOf } from './dependency-policy.js';
import { routeConfOf, routeContext, routeRepositoriesOf } from './route-repositories.js';
import { proxyEnvironment, refusedHosts, startEgressProxy } from './egress-proxy.js';
import { builderEgress, builderPaths, builderRunFactory } from './rootless-builder.js';
import {
  RELEASE_ID,
  manifestProblems,
  planProblems,
  readSignedDocument,
  releaseDirectory,
  signReleaseFile,
  sourcesOfPlan,
  verifyReleaseFile,
  writeOnce,
} from './private-release-manifest.js';
import { assertPrivateRemote, sourceRemoteProblems } from './source-policy.js';

const logger = loggerFactory(import.meta);

const sha256File = (path) => crypto.createHash('sha256').update(fs.readFileSync(path)).digest('hex');

/**
 * The allowed signers of release signatures: the file given, else the signers the verified policy of this host names.
 * A file of a source the release reads is never its own trust root.
 * @param {string} [path]
 * @returns {string}
 * @memberof PrivateRelease
 */
const allowedSignersOf = (path = '') => (path ? nodePath.resolve(path) : releaseSignersFile(readAuthPolicy()));

/**
 * The private repositories of a release of a workload: its control plane, shared configuration, workload source and
 * workload configuration.
 * @param {{deployId: string, owner?: string}} params
 * @returns {{controlPlane: string, shared: string, workload: string, workloadConfig: string}} `owner/name` slugs.
 * @memberof PrivateRelease
 */
const releaseRepositories = ({ deployId, owner = repositoryIdentityFactory().owner }) => ({
  controlPlane: `${owner}/${CONTROL_PLANE_SOURCE_NAME}`,
  shared: `${owner}/${configRepoFactory('')}`,
  workload: `${owner}/${engineSourceRepoFactory(deployId, 'private')}`,
  workloadConfig: `${owner}/${configRepoFactory(deployId)}`,
});

/**
 * Every repository a release of a workload reads: {@link releaseRepositories} and the private channel of each
 * product of its catalog. The release read credential reads these, the site repositories of an image that serves its
 * routes, and no other.
 * @param {{deployId: string, products: Array<{name: string, repository: string}>, owner?: string}} params
 * @returns {string[]} `owner/name` slugs.
 * @memberof PrivateRelease
 */
const releaseReadScope = ({ deployId, products, owner }) => [
  ...Object.values(releaseRepositories({ deployId, owner })),
  ...products.map(({ repository }) => channelRepository(repository, 'private')),
];

/**
 * Why a token does not fit its scope of private repositories: it is no fine-grained token, it cannot read a repository
 * of the scope or that repository is not private, or it reads another private repository. Names repositories, never
 * the token.
 * @param {{token: string, scope: string[], label?: string, request?: Function}} params - `label`: how the problems
 *   name the token; `request`: the GitHub REST request.
 * @returns {Promise<string[]>}
 * @memberof PrivateRelease
 */
const releaseReadProblems = async ({
  token,
  scope,
  label = 'the release read credential',
  request = githubRequest,
}) => {
  const problems = [];
  if (!/^github_pat_[A-Za-z0-9_]{22,}$/.test(`${token}`)) problems.push(`${label} is no fine-grained token`);
  for (const slug of scope)
    try {
      const { data } = await request('GET', `/repos/${slug}`, { token });
      if (data?.private !== true) problems.push(`${slug} is not private`);
    } catch (error) {
      problems.push(`${label} cannot read ${slug} (${error.status ?? 'no answer'})`);
    }
  const read = [];
  try {
    for (let page = 1; page <= 20; page++) {
      const { data } = await request('GET', `/user/repos?per_page=100&page=${page}`, { token });
      read.push(...data);
      if (data.length < 100) break;
    }
  } catch (error) {
    problems.push(`${label} lists no repositories it reads (${error.status ?? 'no answer'})`);
  }
  const inScope = new Set(scope.map((slug) => slug.toLowerCase()));
  const outside = read
    .filter((repository) => repository.private && !inScope.has(`${repository.full_name}`.toLowerCase()))
    .map(({ full_name: name }) => name)
    .sort();
  if (outside.length) problems.push(`${label} also reads ${outside.join(', ')}`);
  return problems;
};

/**
 * The environment of a Git process that reads a release source: no global or system configuration, and no
 * configuration from the environment, so no `insteadOf` rule redirects a private URL. The credential is added by
 * the Git runner for the one remote it reaches.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {NodeJS.ProcessEnv}
 * @memberof PrivateRelease
 */
const isolatedGitEnv = (env = process.env) => ({
  ...Object.fromEntries(
    Object.entries(env).filter(
      ([key]) => !/^(GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)|GITHUB_TOKEN|GH_TOKEN)$/.test(key),
    ),
  ),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
});

/**
 * Reads one source: the private remote is checked by the source policy, then the exact commit is fetched into a bare
 * repository and kept under a ref. A fetch never falls back to another remote.
 * @param {object} params
 * @param {string} params.gitDir - A bare repository; created when absent.
 * @param {string} params.repository - `owner/name`.
 * @param {string} params.commit - A full commit, or a branch name to resolve on the remote.
 * @param {{repositories: string[]}} params.policy
 * @param {string} [params.token] - The release read credential; a GitHub remote needs it, no other credential is used.
 * @param {(slug: string) => string} [params.resolveUrl] - The URL Git fetches; the GitHub URL of the slug by default.
 * @param {boolean} [params.optional] - Returns null when the remote has no branch of that name.
 * @returns {{repository: string, commit: string, tree: string, branch?: string}|null} `branch`: the branch it was read
 *   from.
 * @memberof PrivateRelease
 */
const acquireRevision = ({
  gitDir,
  repository,
  commit,
  policy,
  token = '',
  resolveUrl = remoteUrlFactory,
  optional = false,
}) => {
  assertPrivateRemote(remoteUrlFactory(repository), policy);
  const url = resolveUrl(repository);
  // GitHub is read with the release read credential only, never a token of the host or the environment.
  if (!token && /^(https:\/\/|ssh:\/\/git@|git@)github\.com[/:]/i.test(url))
    throw new Error(`${repository}: a release reads GitHub with the release read credential only`);
  const env = isolatedGitEnv();
  if (!fs.existsSync(gitDir)) runGit(['init', '-q', '--bare', gitDir], { env });
  const git = (args, options = {}) => runGit([`--git-dir=${gitDir}`, ...args], { env, ...options });
  const reach = { remote: url, token };
  let exact = commit;
  if (!/^[0-9a-f]{40}$/.test(`${commit}`)) {
    const ref = `refs/heads/${commit}`;
    exact = /^([0-9a-f]{40})\t/m.exec(git(['ls-remote', '--', url, ref], reach).stdout)?.[1] ?? '';
    if (!exact && optional) return null;
    if (!exact) throw new Error(`${repository} has no ${commit} branch`);
  }
  if (git(['cat-file', '-e', `${exact}^{commit}`], { allowFailure: true }).code !== 0)
    git(['fetch', '--quiet', '--no-tags', '--depth', '1', '--', url, exact], reach);
  const tree = git(['rev-parse', '--verify', '-q', `${exact}^{tree}`], { allowFailure: true }).stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(tree)) throw new Error(`${repository} holds no commit ${exact}`);
  git(['update-ref', `refs/release/${exact}`, exact]);
  return { repository, commit: exact, tree, ...(exact === commit ? {} : { branch: commit }) };
};

/** A file of a commit in a bare repository, or null when the commit holds none. */
const fileAt = (gitDir, commit, path) => {
  const { code, stdout } = runGit([`--git-dir=${gitDir}`, 'show', `${commit}:${path}`], {
    env: isolatedGitEnv(),
    allowFailure: true,
  });
  return code === 0 ? stdout : null;
};

/** The SHA-256 of each lockfile a commit holds: `package-lock.json` and `go.sum`, outside `node_modules`. */
const lockfilesAt = (gitDir, commit, prefix) =>
  gitOutput([`--git-dir=${gitDir}`, 'ls-tree', '-r', '--name-only', commit], { env: isolatedGitEnv() })
    .split('\n')
    .filter((path) => /(^|\/)(package-lock\.json|go\.sum)$/.test(path) && !path.includes('node_modules/'))
    .map((path) => ({
      path: `${prefix}/${path}`,
      sha256: crypto
        .createHash('sha256')
        .update(fileAt(gitDir, commit, path) ?? '')
        .digest('hex'),
    }));

/** The bare repository of one source of a release, in its directory. */
const sourceGitDir = (directory, name) => nodePath.join(directory, 'sources', `${name}.git`);

/** The source policy of a plan: the repositories it recorded as private, and those of them a route serves. */
const sourcePolicyOf = (plan) => ({
  repositories: plan.visibility.map(({ repository }) => repository),
  sites: (plan.sources.sites ?? []).map(({ repository }) => repository),
});

/** The source sections of a plan with the name of their bare repository. */
const namedSources = (plan) =>
  sourcesOfPlan(plan).map(([section, source]) => [source.name ?? section, section, source]);

/**
 * Resolves every source of a private release to an exact commit and tree from its private repository: the control
 * plane, the shared and workload configuration, the workload source, and the products at the revisions the
 * deployment lock pins. It also reads the digest of each lockfile, the control-plane lineage and the live visibility
 * of every repository. It writes nothing but a scratch directory it removes.
 * @param {object} params
 * @param {string} params.deployId
 * @param {Array<{name: string, repository: string}>} params.releaseRepositories - The public names of the products.
 * @param {Object<string, string>} [params.commits] - An exact commit per source name, else the head of its branch.
 * @param {string} [params.branch] - The branch channel of the four engine sources; `main` otherwise. A product branch
 *   stays `main`.
 * @param {boolean} [params.routes] - The image serves its routes: the repositories its server configuration names are
 *   sources too, each at the head of its `ref` or of its default branch.
 * @param {string} [params.token] - The release-read credential ({@link credentialFileToken}).
 * @param {Function} [params.metadata] - Reads the live repository metadata.
 * @param {Function} [params.resolveUrl]
 * @param {string} [params.owner]
 * @returns {Promise<{sources: object, lockfiles: object[], visibility: object[], policy: object,
 *   installation: {manifest: string|null, lockfile: string|null}, serverConfig: object|null, routes?: object[]}>}
 *   `installation`: the package manifest and lockfile of the workload source. From the workload configuration:
 *   `serverConfig`, its server configuration, unresolved; `routes`, the routes its image serves.
 * @memberof PrivateRelease
 */
const resolvePlanSources = async ({
  deployId,
  releaseRepositories: products,
  commits = {},
  branch,
  routes = false,
  token = '',
  metadata = (slug) => repositoryMetadata(slug, { token }),
  resolveUrl,
  owner,
}) => {
  const repositories = releaseRepositories({ deployId, owner });
  const productRepositories = Object.fromEntries(
    products.map(({ name, repository }) => [name, channelRepository(repository, 'private')]),
  );
  const policy = { repositories: releaseReadScope({ deployId, products, owner }), sites: [] };
  const scratch = bulkScratch('release-plan');
  try {
    const read = (name, repository, commit, optional = false) =>
      acquireRevision({
        gitDir: sourceGitDir(scratch, name),
        repository,
        commit: commits[name] ?? commit ?? publicationBranch(parseRepositoryName(repository).role),
        policy,
        token,
        resolveUrl,
        optional,
      });
    const sources = Object.fromEntries(
      Object.entries(repositories).map(([section, repository]) => [
        section,
        read(section, repository, publicationBranch(parseRepositoryName(repository).role, branch)),
      ]),
    );
    // A product the deployment lock pins needs no publication branch: its head is read only where it exists.
    const heads = Object.fromEntries(
      products.map(({ name }) => [name, read(name, productRepositories[name], commits[name], !commits[name])]),
    );
    const pins = {};
    for (const [name, head] of Object.entries(heads)) {
      if (!head) continue;
      const text = fileAt(sourceGitDir(scratch, name), head.commit, SOURCE_LOCK_FILE);
      if (text === null) continue;
      for (const [pinned, entry] of Object.entries(readSourceLock(JSON.parse(text)).sources))
        pins[pinned] = { ...entry, lockedBy: name };
    }
    const unknown = Object.keys(pins).filter((name) => !productRepositories[name]);
    if (unknown.length)
      throw new Error(`The deployment lock pins ${unknown.join(', ')}, which the catalog does not name`);
    sources.products = products.map(({ name }) => {
      const pin = pins[name];
      const source = pin && !commits[name] ? read(name, productRepositories[name], pin.revision) : heads[name];
      if (!source)
        throw new Error(
          `${productRepositories[name]} has no ${publicationBranch('private-source-channel')} branch, ` +
            'and the deployment lock pins no revision of it',
        );
      return {
        name,
        ...source,
        ...(pin ? { lockedBy: pin.lockedBy } : {}),
        ...(pin?.artifact ? { artifact: pin.artifact } : {}),
      };
    });
    const controlPlaneMessage = gitOutput(
      [`--git-dir=${sourceGitDir(scratch, 'controlPlane')}`, 'log', '-1', '--format=%B', sources.controlPlane.commit],
      { env: isolatedGitEnv() },
    );
    const { source: lineage } = projectionTrailers(controlPlaneMessage);
    sources.controlPlane = {
      ...sources.controlPlane,
      transport: 'git',
      lineage: /^engine@[0-9a-f]{40}$/.test(lineage)
        ? { repository: 'engine', commit: lineage.slice('engine@'.length) }
        : null,
    };
    const lockfiles = namedSources({ sources })
      .flatMap(([name, , source]) => lockfilesAt(sourceGitDir(scratch, name), source.commit, name))
      .sort((a, b) => a.path.localeCompare(b.path));
    const visibility = [];
    for (const repository of policy.repositories) {
      const live = await assertPrivateDestination({
        slug: repository,
        role: parseRepositoryName(repository).role,
        metadata,
      });
      visibility.push({ repository, visibility: live.visibility });
    }
    const configurationFile = (name) =>
      fileAt(sourceGitDir(scratch, 'workloadConfig'), sources.workloadConfig.commit, `conf/${deployId}/${name}`);
    const serverConfig = JSON.parse(configurationFile('conf.server.json') ?? 'null');
    const served =
      routes && serverConfig ? routeRepositoriesOf(routeConfOf((name) => configurationFile(name) ?? '{}')) : null;
    if (served) {
      sources.sites = [];
      for (const { name, repository, ref } of served.repositories) {
        const live = await assertPrivateRepository({ slug: repository, metadata });
        visibility.push({ repository, visibility: live.visibility });
        policy.repositories.push(repository);
        policy.sites.push(repository);
        sources.sites.push({ name, ...read(name, repository, ref ?? live.defaultBranch) });
      }
    }
    const workloadFile = (name) => fileAt(sourceGitDir(scratch, 'workload'), sources.workload.commit, name);
    const installation = { manifest: workloadFile('package.json'), lockfile: workloadFile('package-lock.json') };
    return {
      sources,
      lockfiles,
      visibility,
      policy,
      installation,
      serverConfig,
      ...(served ? { routes: served.routes } : {}),
    };
  } finally {
    removeScratch(scratch);
  }
};

/** The fields each runtime dependency block of a server configuration connects with. */
const RUNTIME_DEPENDENCY_FIELDS = Object.freeze({
  db: ['provider', 'host', 'name'],
  valkey: ['host', 'port'],
  mailer: ['sender.email', 'transport.host', 'transport.port'],
});

/**
 * What the production runtime of a deploy cannot connect with: each database, Valkey and mailer block of its server
 * configuration names the fields it connects with, and each `env:` reference of the block is a key the sealed
 * workload environment carries. Names only.
 * @param {{server: object, keys: string[]}} params - The unresolved server configuration, and the keys with a value
 *   in the sealed workload environment.
 * @returns {{problems: string[], dependencies: string[]}} `dependencies`: `<host><path> <block>`, each block found.
 * @memberof PrivateRelease
 */
const runtimeDependencyProblems = ({ server, keys }) => {
  const env = Object.fromEntries(keys.map((key) => [key, key]));
  const problems = [];
  const dependencies = [];
  for (const [host, paths] of Object.entries(server))
    for (const [path, conf] of Object.entries(paths ?? {}))
      for (const [block, fields] of Object.entries(RUNTIME_DEPENDENCY_FIELDS)) {
        if (!conf?.[block]) continue;
        const at = `${host}${path} ${block}`;
        dependencies.push(at);
        const absent = fields.filter(
          (field) => `${field.split('.').reduce((value, key) => value?.[key], conf[block]) ?? ''}` === '',
        );
        if (absent.length) problems.push(`${at} names no ${absent.join(', ')}`);
        const missing = missingConfSecrets(conf[block], env);
        if (missing.length) problems.push(`${at} reads ${missing.join(', ')}: the sealed environment has no value`);
      }
  return { problems, dependencies };
};

/** The release directories of the lifecycle store, by release id. */
const findReleaseDirectory = (releaseId) => {
  if (!RELEASE_ID.test(`${releaseId}`)) throw new Error(`Invalid release id "${releaseId}"`);
  const root = nodePath.join(lifecycleRoot(), 'releases');
  for (const deployId of fs.existsSync(root) ? fs.readdirSync(root) : []) {
    const directory = releaseDirectory(deployId, releaseId);
    if (fs.existsSync(directory)) return directory;
  }
  throw new Error(`No release ${releaseId} in the lifecycle store`);
};

/**
 * Reads the signed plan of a release.
 * @param {{releaseId: string, allowedSigners: string, run?: Function}} params
 * @returns {{plan: object, signer: string, directory: string}}
 * @memberof PrivateRelease
 */
const readPlan = ({ releaseId, allowedSigners, run }) => {
  const directory = findReleaseDirectory(releaseId);
  const { document, signer } = readSignedDocument({
    file: nodePath.join(directory, 'plan.json'),
    allowedSigners,
    problems: planProblems,
    run,
  });
  if (document.releaseId !== releaseId) throw new Error(`plan.json of ${releaseId} names ${document.releaseId}`);
  return { plan: document, signer, directory };
};

/**
 * Reads the signed manifest of a release and its signed plan: both signatures, both digests and every field the
 * manifest shares with the plan.
 * @param {{releaseId: string, allowedSigners: string, run?: Function}} params
 * @returns {{manifest: object, plan: object, signer: string, approvedBy: string, directory: string}} `signer`: the
 *   principal that signed the manifest; `approvedBy`: the principal that signed the plan.
 * @memberof PrivateRelease
 */
const readManifest = ({ releaseId, allowedSigners, run }) => {
  const { plan, directory, signer: approvedBy } = readPlan({ releaseId, allowedSigners, run });
  const { document, signer } = readSignedDocument({
    file: nodePath.join(directory, 'manifest.json'),
    allowedSigners,
    problems: (manifest) => manifestProblems(manifest, plan),
    run,
  });
  return { manifest: document, plan, signer, approvedBy, directory };
};

/**
 * Writes a plan into a new release directory and signs it: the signature is the approval of the plan.
 * @param {{plan: object, key?: string, run?: Function}} params - Without `key` the plan stays unsigned for review.
 * @returns {{directory: string, plan: string, signature: string}}
 * @memberof PrivateRelease
 */
const savePlan = ({ plan, key = '', run }) => {
  const problems = planProblems(plan);
  if (problems.length) throw new Error(`Plan ${plan.releaseId} is invalid: ${problems.join('; ')}`);
  const directory = releaseDirectory(plan.deployId, plan.releaseId);
  const file = nodePath.join(directory, 'plan.json');
  writeOnce(file, `${JSON.stringify(plan, null, 2)}\n`);
  return { directory, plan: file, signature: key ? signReleaseFile({ file, key, run }) : '' };
};

/** The engine files a deploy host rewrites itself: the dependency manifest of the deploy it installs. */
const DEPLOY_MANIFEST_PATHS = Object.freeze(['package.json', 'package-lock.json']);

/**
 * Whether a control node writes a path of its control-plane checkout itself: the installed deploy manifest, and the
 * CronJob manifests the fleet sync renders for the node.
 * @param {string} path
 * @returns {boolean}
 * @memberof PrivateRelease
 */
const generatedControlPlane = (path) => DEPLOY_MANIFEST_PATHS.includes(path) || path.startsWith('manifests/cronjobs/');

/**
 * Whether a deploy writes a path of the shared configuration itself: the reference of the client bundle it published,
 * and the manifests it renders for the workload and its instances.
 * @param {string} deployId
 * @returns {(path: string) => boolean}
 */
const generatedConfiguration = (deployId) => (path) =>
  path === `conf/${deployId}/client-bundle.json` ||
  path.startsWith(`conf/${deployId}/build/`) ||
  (path.startsWith(`conf/${deployId}/instances/`) && path.split('/')[4] === 'build');

/** The product checkouts of a release: detached worktrees of its acquired sources, owned by the release. */
const releaseCheckoutsDir = (directory) => nodePath.join(directory, 'checkouts');

/**
 * Why a checkout is not the source a release reads: it is missing or stands at another commit; a generated checkout
 * also holds another tree or has uncommitted changes outside its generated files.
 * @param {{name: string, dir: string, source: {commit: string, tree: string}, generated?: Function}} checkout
 * @returns {string[]}
 * @memberof PrivateRelease
 */
const checkoutProblems = ({ name, dir, source, generated }) => {
  if (!fs.existsSync(dir)) return [`${name} has no checkout at ${dir}`];
  const read = (args) => runGit(args, { cwd: dir, allowFailure: true }).stdout.trim();
  const problems = [];
  if (read(['rev-parse', 'HEAD']) !== source.commit) problems.push(`${name} does not stand at ${source.commit}`);
  if (!generated) return problems;
  if (read(['rev-parse', 'HEAD^{tree}']) !== source.tree)
    problems.push(`${name} does not hold the tree ${source.tree}`);
  const changed = runGit(['status', '--porcelain=v1', '--untracked-files=no'], { cwd: dir, allowFailure: true })
    .stdout.split('\n')
    .filter(Boolean)
    .map((line) => line.slice(3))
    .filter((path) => !generated(path));
  if (changed.length) problems.push(`${name} has uncommitted changes: ${changed.slice(0, 5).join(', ')}`);
  return problems;
};

/**
 * What the source policy refuses on a control host that runs a release: the control-plane runner and the shared
 * configuration stand at the commits and trees of the plan with no change but what the node writes itself
 * ({@link generatedControlPlane}, the client bundle reference, the rendered manifests), with private remotes only; each
 * product checkout of the release stands at its commit (its generated files may differ). A build node checks its
 * control plane alone: the build reads no other checkout.
 * @param {{plan: object, engineRoot: string, directory: string, buildNode?: boolean}} params - `directory`: the
 *   release directory.
 * @returns {string[]}
 * @memberof PrivateRelease
 */
const hostCheckoutProblems = ({ plan, engineRoot, directory, buildNode = false }) => {
  const policy = sourcePolicyOf(plan);
  const checkouts = [
    {
      name: 'control plane',
      dir: engineRoot,
      source: plan.sources.controlPlane,
      generated: generatedControlPlane,
    },
    ...(buildNode
      ? []
      : [
          {
            name: 'engine-private',
            dir: nodePath.join(engineRoot, 'engine-private'),
            source: plan.sources.shared,
            generated: generatedConfiguration(plan.deployId),
          },
          ...plan.sources.products.map((source) => ({
            name: source.name,
            dir: nodePath.join(releaseCheckoutsDir(directory), source.name),
            source,
            workspace: true,
          })),
        ]),
  ].map((checkout) => ({ ...checkout, commit: checkout.source.commit }));
  const problems = checkouts.flatMap(checkoutProblems);
  for (const found of sourceRemoteProblems({ checkouts, ...policy }))
    problems.push(
      `${found.checkout} ${found.direction} ${found.remote}: ${found.url} (${found.class}) ${found.reason}`,
    );
  return problems;
};

/**
 * Acquires the sources of a signed plan on the control host: each source from its private remote into the release
 * directory (or the control plane from a verified bundle), checked against the commit and tree of the plan, and a
 * detached worktree of each product in `checkouts/`, with its private repository as `origin`: the trees the host
 * stages of the deploy read. It never changes a checkout of the operator; it refuses a control host whose runner
 * differs from the plan.
 * @param {object} params
 * @param {string} params.releaseId
 * @param {string} params.allowedSigners
 * @param {string} params.engineRoot
 * @param {string} [params.bundle] - A signed bundle of the control-plane source.
 * @param {string} [params.token] - The release-read credential ({@link credentialFileToken}).
 * @param {Function} [params.resolveUrl]
 * @param {Function} [params.run]
 * @returns {{releaseId: string, sources: object[]}}
 * @memberof PrivateRelease
 */
const acquireRelease = ({ releaseId, allowedSigners, engineRoot, bundle = '', token = '', resolveUrl, run }) => {
  const { plan, directory } = readPlan({ releaseId, allowedSigners, run });
  const policy = sourcePolicyOf(plan);
  const acquired = [];
  for (const [name, section, source] of namedSources(plan)) {
    const gitDir = sourceGitDir(directory, name);
    const found =
      section === 'controlPlane' && bundle
        ? verifySourceBundle({ bundle, allowedSigners, gitDir, source, run })
        : acquireRevision({ gitDir, repository: source.repository, commit: source.commit, policy, token, resolveUrl });
    if (found.commit !== source.commit || found.tree !== source.tree)
      throw new Error(`${source.repository} gave ${found.commit}^{tree} ${found.tree}, not the planned ${source.tree}`);
    acquired.push({ name, repository: source.repository, commit: found.commit, tree: found.tree, ...found.bundle });
    if (!section.startsWith('products')) continue;
    const checkout = nodePath.join(releaseCheckoutsDir(directory), name);
    const git = (args) => runGit([`--git-dir=${gitDir}`, ...args], { env: isolatedGitEnv() });
    // The content release records the repository of each checkout from its origin.
    git(['config', 'remote.origin.url', remoteUrlFactory(source.repository)]);
    if (!fs.existsSync(checkout)) git(['worktree', 'add', '--quiet', '--detach', checkout, source.commit]);
  }
  const problems = hostCheckoutProblems({ plan, engineRoot, directory });
  if (problems.length) throw new Error(`The control host differs from ${releaseId}: ${problems.join('; ')}`);
  const record = nodePath.join(directory, 'acquired.json');
  if (!fs.existsSync(record))
    writeOnce(
      record,
      `${JSON.stringify({ releaseId, host: os.hostname(), at: new Date().toISOString(), acquired }, null, 2)}\n`,
    );
  logger.info('Release sources acquired', { releaseId, sources: acquired.length });
  return { releaseId, sources: acquired };
};

/**
 * Writes a signed Git bundle of one exact commit of a private repository: the recovery transport of a source. The
 * commit is read from its private remote into a scratch repository; no checkout changes.
 * @param {object} params
 * @param {string} params.repository - `owner/name`.
 * @param {string} params.commit
 * @param {string} params.out - The bundle path; it must not exist.
 * @param {string} params.key - The SSH signing key.
 * @param {string} [params.token] - The release-read credential ({@link credentialFileToken}).
 * @param {Function} [params.resolveUrl]
 * @param {Function} [params.run]
 * @returns {{bundle: string, signature: string, sha256: string, commit: string, tree: string}}
 * @memberof PrivateRelease
 */
const createSourceBundle = ({ repository, commit, out, key, token = '', resolveUrl, run }) => {
  if (fs.existsSync(out)) throw new Error(`${out} exists: a bundle is written once`);
  const scratch = bulkScratch('bundle');
  try {
    const gitDir = nodePath.join(scratch, 'source.git');
    const found = acquireRevision({
      gitDir,
      repository,
      commit,
      policy: { repositories: [repository] },
      token,
      resolveUrl,
    });
    const env = isolatedGitEnv();
    runGit([`--git-dir=${gitDir}`, 'update-ref', 'refs/heads/release', found.commit], { env });
    runGit([`--git-dir=${gitDir}`, 'bundle', 'create', nodePath.resolve(out), 'refs/heads/release'], { env });
    const signature = signReleaseFile({ file: out, key, run });
    return { bundle: out, signature, sha256: sha256File(out), ...found };
  } finally {
    removeScratch(scratch);
  }
};

/**
 * Verifies a signed source bundle and reads its commit into a bare repository: the signature of an allowed signer,
 * the bundle check of Git, and the commit and tree the source names.
 * @param {{bundle: string, allowedSigners: string, gitDir: string, source: object, run?: Function}} params
 * @returns {{repository: string, commit: string, tree: string, bundle: {bundle: {sha256: string, signer: string}}}}
 * @memberof PrivateRelease
 */
const verifySourceBundle = ({ bundle, allowedSigners, gitDir, source, run }) => {
  const signer = verifyReleaseFile({ file: bundle, allowedSigners, run });
  const env = isolatedGitEnv();
  if (!fs.existsSync(gitDir)) runGit(['init', '-q', '--bare', gitDir], { env });
  const git = (args, options = {}) => runGit([`--git-dir=${gitDir}`, ...args], { env, ...options });
  if (git(['bundle', 'verify', '-q', nodePath.resolve(bundle)], { allowFailure: true }).code !== 0)
    throw new Error(`${nodePath.basename(bundle)} is no complete bundle`);
  git(['fetch', '--quiet', '--no-tags', nodePath.resolve(bundle), `+refs/heads/*:refs/bundle/*`]);
  const tree = git(['rev-parse', '--verify', '-q', `${source.commit}^{tree}`], { allowFailure: true }).stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(tree)) throw new Error(`${nodePath.basename(bundle)} holds no commit ${source.commit}`);
  git(['update-ref', `refs/release/${source.commit}`, source.commit]);
  return {
    repository: source.repository,
    commit: source.commit,
    tree,
    bundle: { bundle: { sha256: sha256File(bundle), signer } },
  };
};

/** The projection of the control-plane source: its algorithm, its version and the tracked paths it never publishes. */
const CONTROL_PLANE_PROJECTION = Object.freeze({
  algorithm: 'git-archive-exclude',
  version: 1,
  excluded: Object.freeze(['.github']),
});

/** The schema of a control-plane receipt. */
const CONTROL_PLANE_RECEIPT_SCHEMA = 1;

/**
 * Publishes the private control-plane source: the tracked files of one exact, committed engine commit, without the
 * excluded paths of {@link CONTROL_PLANE_PROJECTION}, to one named branch of `engine-control-private` through the one
 * projection publisher (fast-forward, trailers, `--expect-head`). The commit need not be in the public engine. The
 * authority alone runs it. The receipt names its schema, the projection, the digest of the projected paths and the
 * tracked paths the projection left out.
 * @param {{engineRoot?: string, owner?: string, branch: string, sourceCommit?: string, dryRun?: boolean,
 *   expectHead?: string, metadata?: Function, scan?: Function}} params - `sourceCommit`: the reviewed commit; a
 *   publication needs it, and HEAD must be it.
 * @returns {Promise<object>} The receipt.
 * @memberof PrivateRelease
 */
const publishControlPlaneSource = async ({
  engineRoot = process.cwd(),
  owner = repositoryIdentityFactory().owner,
  branch,
  sourceCommit,
  dryRun = false,
  expectHead,
  metadata,
  scan = gitleaksScan,
} = {}) => {
  if (!branch) throw new Error('publish-control-plane takes --branch <branch>: it never infers a branch');
  if (!dryRun && !sourceCommit)
    throw new Error('A publication takes --source-commit <commit>: the commit of the reviewed dry run');
  const dirty = runGit(['status', '--porcelain=v1', '--untracked-files=all'], { cwd: engineRoot }).stdout.trim();
  if (dirty)
    throw new Error('The control-plane source publishes committed source only: commit or keep the changes first');
  const commit = gitOutput(['rev-parse', 'HEAD'], { cwd: engineRoot });
  if (sourceCommit && sourceCommit !== commit)
    throw new Error(`The engine checkout is at ${commit}, not the reviewed --source-commit ${sourceCommit}`);
  const sourceTree = gitOutput(['rev-parse', 'HEAD^{tree}'], { cwd: engineRoot });
  const scratch = bulkScratch('control-plane');
  try {
    const tree = nodePath.join(scratch, 'tree');
    fs.mkdirpSync(tree);
    runCommandSync(
      'bash',
      [
        '-o',
        'pipefail',
        '-c',
        'git -C "$1" archive --format=tar "$3" | tar -x -C "$2"',
        'archive',
        engineRoot,
        tree,
        commit,
      ],
      {
        disableLog: true,
      },
    );
    for (const path of CONTROL_PLANE_PROJECTION.excluded) fs.removeSync(nodePath.join(tree, path));
    const receipt = await publishProjection({
      repository: `${owner}/${CONTROL_PLANE_SOURCE_NAME}`,
      role: 'control-plane-source',
      source: { repository: 'engine', commit, tree: sourceTree },
      directory: tree,
      check: async ({ tree: staged, paths }) => {
        const scanned = await scan(staged, { report: nodePath.join(scratch, 'gitleaks.json') });
        return {
          scan: scanned,
          problems: [
            ...credentialPaths(paths).map((path) => ({ path, class: 'secret', rule: 'credential-path' })),
            ...(scanned.findings
              ? [{ path: '(tree)', class: 'source', rule: `${scanned.findings} gitleaks findings` }]
              : []),
          ],
        };
      },
      subject: `Update ${CONTROL_PLANE_SOURCE_NAME}`,
      branch,
      dryRun,
      expectHead,
      metadata,
    });
    const excludedPaths = gitOutput(
      ['ls-tree', '-r', '--name-only', commit, '--', ...CONTROL_PLANE_PROJECTION.excluded],
      {
        cwd: engineRoot,
      },
    )
      .split('\n')
      .filter(Boolean);
    return {
      schema: CONTROL_PLANE_RECEIPT_SCHEMA,
      ...receipt,
      projection: { ...CONTROL_PLANE_PROJECTION, excludedPaths },
    };
  } finally {
    removeScratch(scratch);
  }
};

/** The dependency cache an offline build mounts read-only: the npm cache, the Go module cache and Node archives. */
const dependencyCacheRoot = () => builderPaths().cache;

/** The environment of a host-side dependency read: the path, a scratch home and the proxy; never a credential. */
const readerEnvironment = (home, proxyUrl) => ({ PATH: process.env.PATH, HOME: home, ...proxyEnvironment(proxyUrl) });

/** The Dockerfile of each component of a plan: from the control-plane runner, or from the acquired product source. */
const componentDockerfiles = ({ plan, directory, engineRoot }) => {
  const sources = Object.fromEntries(namedSources(plan).map(([name, , source]) => [name, source]));
  return plan.components.map(({ component, source, dockerfile = '' }) => {
    const text = dockerfile
      ? fs.readFileSync(nodePath.join(engineRoot, dockerfile), 'utf8')
      : fileAt(sourceGitDir(directory, source), sources[source].commit, 'Dockerfile');
    if (text === null) throw new Error(`${component}: ${source} holds no Dockerfile at ${sources[source].commit}`);
    return { component, text };
  });
};

/**
 * What the lockfiles of a plan hold, and what makes them unusable: each npm lockfile with the manifest beside it
 * ({@link lockfileProblems}), each `go.sum` with its `go.mod`.
 * @param {{plan: object, directory: string}} params
 * @returns {{lockfiles: object[], problems: string[]}}
 * @memberof PrivateRelease
 */
const lockfileInventory = ({ plan, directory }) => {
  const sources = Object.fromEntries(namedSources(plan).map(([name, , source]) => [name, source]));
  const problems = [];
  const lockfiles = plan.dependencies.lockfiles.map(({ path, sha256 }) => {
    const [name, ...rest] = path.split('/');
    const file = rest.join('/');
    const folder = nodePath.posix.dirname(file);
    const beside = (entry) =>
      fileAt(sourceGitDir(directory, name), sources[name].commit, folder === '.' ? entry : `${folder}/${entry}`);
    if (file.endsWith('go.sum')) {
      if (beside('go.mod') === null) problems.push(`${path} has no go.mod beside it`);
      return { path, sha256, ecosystem: 'go' };
    }
    const manifest = beside('package.json');
    if (manifest === null) {
      problems.push(`${path} has no package.json beside it`);
      return { path, sha256, ecosystem: 'npm' };
    }
    const found = lockfileProblems({
      manifest: JSON.parse(manifest),
      lock: JSON.parse(beside('package-lock.json')),
      policy: plan.dependencies.policy,
    });
    problems.push(...found.problems.map((problem) => `${path}: ${problem}`));
    return { path, sha256, ecosystem: 'npm', packages: found.packages, registries: found.registries };
  });
  return { lockfiles, problems };
};

/** The error of a failed dependency read: its last output line, and the hosts that the dependency policy lacks. */
const dependencyReadError = (what, error, log) => {
  const reason = redactSensitiveText(`${error.stderr || error.message}`.trim().split('\n').pop());
  const hosts = refusedHosts(log);
  const refused = hosts.length ? `; the egress proxy refused ${hosts.join(', ')}` : '';
  return new Error(`${what}: ${reason}${refused}`, { cause: error });
};

/**
 * Fills the dependency cache of the offline profile as root, through the egress proxy: the packages of each lockfile and
 * the pinned Node distribution.
 * @param {{plan: object, directory: string, lockfiles: object[], node: {url: string, sha256: string}, log: string,
 *   scratch: string, run: Function}} params
 * @memberof PrivateRelease
 */
const fillDependencyCache = async ({ plan, directory, lockfiles, node, log, scratch, run }) => {
  const cache = dependencyCacheRoot();
  const sources = Object.fromEntries(namedSources(plan).map(([name, , source]) => [name, source]));
  const proxy = await startEgressProxy({ policy: plan.dependencies.policy, log });
  try {
    const env = readerEnvironment(scratch, proxy.url);
    for (const { path, ecosystem } of lockfiles) {
      const [name, ...rest] = path.split('/');
      const folder = nodePath.posix.dirname(rest.join('/'));
      const work = fs.mkdtempSync(nodePath.join(scratch, 'lock-'));
      for (const entry of ecosystem === 'go' ? ['go.mod', 'go.sum'] : ['package.json', 'package-lock.json'])
        fs.writeFileSync(
          nodePath.join(work, entry),
          fileAt(sourceGitDir(directory, name), sources[name].commit, folder === '.' ? entry : `${folder}/${entry}`),
        );
      if (ecosystem === 'go')
        run('go', ['mod', 'download'], {
          cwd: work,
          env: { ...env, GOMODCACHE: nodePath.join(cache, 'go'), GOFLAGS: '-mod=readonly' },
          inherit: true,
        });
      else
        run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--cache', nodePath.join(cache, 'npm')], {
          cwd: work,
          env,
          inherit: true,
        });
    }
    const archive = nodePath.join(cache, 'node', nodePath.posix.basename(new URL(node.url).pathname));
    fs.mkdirpSync(nodePath.dirname(archive));
    if (!fs.existsSync(archive) || sha256File(archive) !== node.sha256)
      run('curl', ['-fsSL', '--proxy', proxy.url, '-o', archive, node.url], { env, disableLog: true });
    if (sha256File(archive) !== node.sha256) throw new Error(`${node.url} does not match its pinned sha256`);
  } finally {
    await proxy.close();
  }
};

/**
 * Resolves the public dependencies of an approved, acquired release on the control host, through the egress proxy:
 * the Dockerfile of each component against its profile, every lockfile, each base image (pulled and recorded by
 * digest) and the pinned Node distribution. The offline profile also fills the dependency cache. Writes
 * `dependencies.json` and `egress.jsonl` once; no cluster, node or source changes.
 * @param {object} params
 * @param {string} params.releaseId
 * @param {string} params.allowedSigners
 * @param {string} params.engineRoot
 * @param {{account: string, uid: number, gid: number, home: string, root: string}} params.builder - The builder
 *   account: its store gets the base images.
 * @param {(base: {image: string, env: object, run: Function}) => object} params.resolveBase - Pulls one base image by
 *   its tag with `run` and returns its identity: the image domain.
 * @param {Function} [params.openEgress] - {@link builderEgress}: the one way out of the builder.
 * @param {Function} [params.run]
 * @returns {Promise<object>} The resolved inventory.
 * @memberof PrivateRelease
 */
const prepareDependencies = async ({
  releaseId,
  allowedSigners,
  engineRoot,
  builder,
  resolveBase,
  openEgress = builderEgress,
  run = runCommandSync,
}) => {
  const { plan, directory } = readPlan({ releaseId, allowedSigners, run });
  const record = nodePath.join(directory, 'dependencies.json');
  if (fs.existsSync(record)) return fs.readJsonSync(record);
  if (!fs.existsSync(nodePath.join(directory, 'acquired.json')))
    throw new Error(`Acquire the sources of ${releaseId} first`);
  const { profile, policy } = plan.dependencies;
  const dockerfiles = componentDockerfiles({ plan, directory, engineRoot });
  const { lockfiles, problems } = lockfileInventory({ plan, directory });
  for (const { component, text } of dockerfiles)
    problems.push(...buildInputProblems({ text, profile, policy }).map((problem) => `${component}: ${problem}`));
  if (problems.length) throw new Error(`${releaseId} has unusable build inputs: ${problems.join('; ')}`);
  const node = nodeDistributionOf(policy);
  const log = nodePath.join(directory, 'egress.jsonl');
  const scratch = bulkScratch('dependencies');
  try {
    const images = [
      ...new Set(dockerfiles.flatMap(({ text }) => baseImagesOf(text).filter((image) => !image.includes('$')))),
    ];
    const baseImages = [];
    const egress = await openEgress({ builder, policy, log });
    try {
      const env = readerEnvironment(scratch, egress.proxyUrl);
      const inNamespace = builderRunFactory({ builder, namespace: egress.namespace, run });
      for (const [index, image] of images.sort().entries())
        try {
          logger.info(`Base image ${index + 1} of ${images.length}: pulling ${image}`);
          baseImages.push(resolveBase({ image, env, run: inNamespace }));
        } catch (error) {
          throw dependencyReadError(`${image} did not pull`, error, log);
        }
    } finally {
      await egress.close();
    }
    if (profile === 'offline') await fillDependencyCache({ plan, directory, lockfiles, node, log, scratch, run });
    const resolved = {
      releaseId,
      profile,
      policy: policy.revision,
      at: new Date().toISOString(),
      baseImages,
      artifacts: node ? [{ id: `node-linux-${process.arch}`, ...node }] : [],
      lockfiles,
      limitations: Object.entries(BUILD_LIMITATIONS).map(([id, text]) => ({ id, text })),
    };
    writeOnce(record, `${JSON.stringify(resolved, null, 2)}\n`);
    return resolved;
  } finally {
    removeScratch(scratch);
  }
};

/**
 * The image builds of a plan: each component from the bare repositories the release acquired, its Dockerfile from the
 * control plane of the plan, and the pinned Node distribution as build arguments. An image that serves its routes also
 * takes the site repositories and the route list ({@link RouteRepositories.routeContext}).
 * @param {{plan: object, directory: string, engineRoot: string}} params
 * @returns {Array<{component: string, repository: string, revision: string, sources: object[], files: object,
 *   dockerfile: string, buildArgs: object}>}
 * @memberof PrivateRelease
 */
const releaseBuildPlans = ({ plan, directory, engineRoot }) => {
  const sources = Object.fromEntries(namedSources(plan).map(([name, , source]) => [name, source]));
  const node = nodeDistributionOf(plan.dependencies.policy);
  return plan.components.map(({ component, source, routes, dockerfile = '', with: extra = [], ...declared }) => {
    const { repository, buildArgs = {} } = declared;
    const main = sources[source];
    const served = routes
      ? routeContext({
          sites: plan.sources.sites,
          routes,
          reach: ({ name }) => ({ checkout: sourceGitDir(directory, name) }),
        })
      : { sources: [], files: {} };
    return {
      component,
      repository,
      revision: main.commit,
      dockerfile: dockerfile ? nodePath.join(engineRoot, dockerfile) : '',
      sources: [
        {
          at: dockerfile ? 'engine' : '.',
          repository: main.repository,
          commit: main.commit,
          checkout: sourceGitDir(directory, source),
        },
        ...extra.map((name) => ({
          at: name,
          repository: sources[name].repository,
          commit: sources[name].commit,
          checkout: sourceGitDir(directory, name),
        })),
        ...served.sources,
      ],
      files: served.files,
      buildArgs: {
        ...buildArgs,
        ...(node ? { NODE_VERSION: node.version, NODE_SHA256: node.sha256 } : {}),
        WORKLOAD_REPOSITORY: main.repository,
        WORKLOAD_COMMIT: main.commit,
        WORKLOAD_DEPLOY_ID: plan.deployId,
      },
    };
  });
};

/** The transfer journal of a release: one line per node and image, appended. */
const transferJournal = (directory) => nodePath.join(directory, 'transfers.jsonl');

/**
 * The transfers a release recorded, by component and node: the last result of each pair.
 * @param {string} directory
 * @returns {Array<{component: string, node: string, digest: string, sha256: string, result: string, at: string}>}
 * @memberof PrivateRelease
 */
const releaseTransfers = (directory) => {
  const path = transferJournal(directory);
  const lines = fs.existsSync(path)
    ? fs
        .readFileSync(path, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
  return [...new Map(lines.map((entry) => [`${entry.component}/${entry.node}`, entry])).values()];
};

/** The arguments of the `image-import` request of one component of a manifest. */
const imageRequestOf = ({ manifest, component, approvalDigest, vm }) => {
  const image = manifest.images[component];
  return {
    releaseId: manifest.releaseId,
    deployId: manifest.deployId,
    approvalDigest,
    component,
    reference: image.reference,
    digest: image.digest,
    sha256: image.archive.sha256,
    size: image.archive.size,
    platform: image.platform,
    vm,
  };
};

/** Sends one image of a release to a node and refuses an answer that is no receipt of that image on that node. */
const sendReleaseImage = async ({ manifest, directory, component, node, approvalDigest, sendImage }) => {
  const image = manifest.images[component];
  const host = hostNodeOf(node);
  const receipt = await sendImage({
    node: host,
    args: imageRequestOf({ manifest, component, approvalDigest, vm: host === node ? '' : node }),
    archive: nodePath.join(directory, image.archive.path),
  });
  if (receipt?.digest !== image.digest || receipt?.sha256 !== image.archive.sha256 || receipt?.nodeId !== node)
    throw new Error(`${node} sent no receipt of ${component} ${image.digest}`);
  return receipt;
};

/**
 * Asks each node for its receipt of one image of a release: a node that holds the image changes nothing and answers
 * with the receipt, and one that lost it refuses.
 * @param {{manifest: object, directory: string, component: string, nodes: string[], approvalDigest: string,
 *   sendImage: Function}} params
 * @returns {Promise<Array<{node: string, digest: string}>>}
 * @memberof PrivateRelease
 */
const confirmReleaseImage = async ({ nodes, ...request }) => {
  const held = [];
  for (const node of nodes) {
    const { digest } = await sendReleaseImage({ ...request, node });
    held.push({ node, digest });
  }
  return held;
};

/**
 * Transfers every image of a signed manifest to the nodes of its plan: one `image-import` request per image
 * and node, with the archive after the request line. The node checks the size and SHA-256 of the archive and reports
 * the manifest digest after the import. Each result is appended to the transfer journal; a retry transfers what did
 * not succeed.
 * @param {object} params
 * @param {string} params.releaseId
 * @param {string} params.allowedSigners
 * @param {string} params.approvalDigest - The approved plan digest the requests name.
 * @param {(request: {node: string, args: object, archive: string}) => Promise<object>} params.sendImage - Sends one
 *   `image-import` request to a fleet node, the hypervisor of a VM, and returns the receipt.
 * @param {Function} [params.run]
 * @returns {Promise<object[]>} The transfers.
 * @memberof PrivateRelease
 */
const transferRelease = async ({ releaseId, allowedSigners, approvalDigest, sendImage, run }) => {
  const { manifest, directory } = readManifest({ releaseId, allowedSigners, run });
  const done = new Set(
    releaseTransfers(directory)
      .filter(({ result }) => result === 'imported')
      .map(({ component, node }) => `${component}/${node}`),
  );
  for (const [component, image] of Object.entries(manifest.images)) {
    const archive = nodePath.join(directory, image.archive.path);
    if (sha256File(archive) !== image.archive.sha256 || fs.statSync(archive).size !== image.archive.size)
      throw new Error(`The archive of ${component} differs from the manifest`);
    for (const node of manifest.target.nodes) {
      if (done.has(`${component}/${node}`)) continue;
      const entry = { component, node, digest: image.digest, sha256: image.archive.sha256 };
      logger.info(`Sending ${component} to ${node}: ${Math.ceil(image.archive.size / 1024 ** 2)} MiB`);
      try {
        const receipt = await sendReleaseImage({ manifest, directory, component, node, approvalDigest, sendImage });
        fs.appendFileSync(
          transferJournal(directory),
          `${JSON.stringify({ ...entry, result: 'imported', requestId: receipt.requestId, at: new Date().toISOString() })}\n`,
        );
      } catch (error) {
        fs.appendFileSync(
          transferJournal(directory),
          `${JSON.stringify({ ...entry, result: 'failed', error: `${error.message}`.slice(0, 300), at: new Date().toISOString() })}\n`,
        );
        throw error;
      }
    }
  }
  return releaseTransfers(directory);
};

/**
 * Whether every image of a manifest reached every node of its plan.
 * @param {{manifest: object, directory: string}} params
 * @returns {string[]} The pairs still missing, `component/node`.
 * @memberof PrivateRelease
 */
const missingTransfers = ({ manifest, directory }) => {
  const imported = new Set(
    releaseTransfers(directory)
      .filter(({ result, digest, component }) => result === 'imported' && digest === manifest.images[component]?.digest)
      .map(({ component, node }) => `${component}/${node}`),
  );
  return Object.keys(manifest.images).flatMap((component) =>
    manifest.target.nodes.map((node) => `${component}/${node}`).filter((pair) => !imported.has(pair)),
  );
};

/**
 * The release group a private release of a workload runs, as its catalog declares it: the step components the group
 * carries beside the images of the release. `deploy/target.sh <deploy-id> release-group` runs it. Refuses a catalog
 * that declares none and an unknown component.
 * @param {string} deployId
 * @param {{root?: string}} [options]
 * @returns {Promise<{components: string[]}>}
 * @memberof PrivateRelease
 */
const releaseGroupOf = async (deployId, { root = '.' } = {}) => {
  const declared = (await loadDeployCatalog(deployId, { root })).capabilities?.releaseGroup;
  if (!declared) throw new Error(`The catalog of ${deployId} declares no release group: it runs no private release`);
  const unknown = declared.components.filter((component) => !STEP_COMPONENTS.includes(component));
  if (unknown.length) throw new Error(`The release group of ${deployId} names no step component ${unknown.join(', ')}`);
  return { components: [...declared.components] };
};

/**
 * The components a release group of a release carries: the component of each image of the release, then the step
 * components of its release group.
 * @param {string[]} images - The components of the images, e.g. `Object.keys(manifest.images)`.
 * @param {{components: string[]}} group - {@link releaseGroupOf}.
 * @returns {string[]}
 * @memberof PrivateRelease
 */
const releaseScopeOf = (images, group) => [...new Set([...images, ...group.components])];

/**
 * The nodes of a release: the workload nodes, which run its pods, and every node that takes its images, which adds the
 * nodes of its Release Jobs when its group runs any.
 * @param {object} params
 * @param {string} params.deployId
 * @param {{components: string[]}} params.group - {@link releaseGroupOf}.
 * @param {string[]} params.workloadNodes - `UnderpostNamespace.workloadNodes`.
 * @param {() => string[]} params.jobNodesOf - The nodes the placement gives the Release Jobs.
 * @returns {{workloadNodes: string[], nodes: string[]}}
 * @memberof PrivateRelease
 */
const releaseNodesFactory = ({ deployId, group, workloadNodes, jobNodesOf }) => {
  const runsJobs = group.components.some((component) => RELEASE_JOB_COMPONENTS.includes(component));
  const jobNodes = runsJobs ? jobNodesOf() : [];
  if (runsJobs && !jobNodes.length) throw new Error(`The placement of ${deployId} names no node of its Release Jobs`);
  return { workloadNodes, nodes: [...new Set([...workloadNodes, ...jobNodes])] };
};

/**
 * Why the policy does not carry a release to its target: the deployer of the control node, and the importer of every
 * other node that takes the images. The importer of a VM is the one of its hypervisor.
 * @param {{policy: object, deployId: string, nodes: string[], controlNode: string, fleet: object[]}} params - `fleet`:
 *   the node documents.
 * @returns {string[]}
 * @memberof PrivateRelease
 */
const releaseAccessProblems = ({ policy, deployId, nodes, controlNode, fleet }) =>
  [
    { nodeId: controlNode, unixUsername: 'root', operation: 'private-release.deploy' },
    ...[...new Set(nodes.map((node) => hostNodeOf(node)))]
      .filter((node) => node !== controlNode)
      .map((nodeId) => ({ nodeId, unixUsername: IMPORT_ACCOUNT, operation: 'private-release.import' })),
  ].flatMap(({ nodeId, unixUsername, operation }) => {
    const binding = bindingOf(policy, { nodeId, unixUsername });
    const reasons =
      binding && binding.status !== 'revoked'
        ? bindingGrantReasons({
            binding,
            operation,
            scope: { deployIds: [deployId], environments: ['production'], nodeIds: [nodeId] },
          })
        : ['no active binding in the policy'];
    const node = fleet.find(({ nodeName }) => nodeName === nodeId) ?? {};
    return [...reasons, ...nodeCapabilityReasons({ operation, node })].map(
      (reason) => `${unixUsername}@${nodeId}: ${reason}`,
    );
  });

export {
  allowedSignersOf,
  acquireRelease,
  acquireRevision,
  componentDockerfiles,
  confirmReleaseImage,
  createSourceBundle,
  dependencyCacheRoot,
  dependencyReadError,
  findReleaseDirectory,
  generatedControlPlane,
  checkoutProblems,
  generatedConfiguration,
  hostCheckoutProblems,
  isolatedGitEnv,
  lockfileInventory,
  missingTransfers,
  namedSources,
  prepareDependencies,
  CONTROL_PLANE_PROJECTION,
  CONTROL_PLANE_RECEIPT_SCHEMA,
  publishControlPlaneSource,
  readManifest,
  readPlan,
  releaseBuildPlans,
  releaseCheckoutsDir,
  releaseReadProblems,
  releaseReadScope,
  releaseGroupOf,
  releaseAccessProblems,
  releaseNodesFactory,
  releaseRepositories,
  releaseScopeOf,
  releaseTransfers,
  resolvePlanSources,
  runtimeDependencyProblems,
  savePlan,
  sha256File,
  sourceGitDir,
  transferRelease,
  verifySourceBundle,
};
