/**
 * The build stage of a private release, in two parts. The build node of the plan builds each image as its rootless
 * builder and returns the OCI archive with a receipt. The coordinator checks each archive from its bytes, records the
 * provenance and signs the manifest. A build node holds no signing key and reads no private remote: the coordinator
 * sends it the signed plan and the acquired sources.
 * @module packages/underpost-cli/src/server/release/release-build.js
 * @namespace ReleaseBuild
 */

import childProcess from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'fs-extra';
import nodePath from 'node:path';
import { pipeline } from 'node:stream/promises';
import { loggerFactory, redactSensitiveText } from '@underpostnet/runtime/logging';
import { runGit } from '@underpostnet/runtime/git';
import { nodeCapabilitiesOf } from '@underpostnet/runtime/edge';
import { runCommandSync } from '../runtime/process.js';
import { durationText } from '../runtime/progress.js';
import { megabytes } from '../runtime/resource-governor.js';
import { acquireHostLock } from '../runtime/host-lock.js';
import { bulkScratch, removeScratch } from '../runtime/scratch.js';
import { stageCliPackage } from '../build/package.js';
import { receiveParts } from '../auth/request-body.js';
import {
  archiveCheck,
  buildInputProblems,
  imageInventory,
  recordImageEvidence,
  saveBuiltImage,
  stageBuildContext,
} from './image-build.js';
import { proxyEnvironment } from './egress-proxy.js';
import {
  BUILDER_LOCK,
  buildCapacityOf,
  layerCacheBytes,
  buildFitProblems,
  builderEgress,
  builderPaths,
  builderProblems,
  builderReport,
  builderRunFactory,
  releaseBuilderImage,
  rootlessBuildArgs,
  scopeLayerCache,
} from './rootless-builder.js';
import {
  componentDockerfiles,
  dependencyReadError,
  findReleaseDirectory,
  hostCheckoutProblems,
  isolatedGitEnv,
  namedSources,
  readPlan,
  releaseBuildPlans,
  sha256File,
  sourceGitDir,
} from './private-release.js';
import {
  BUILD_CACHE,
  BUILD_NODE_CAPABILITY,
  readSignedDocument,
  planProblems,
  releaseDirectory,
  sealManifest,
  signReleaseFile,
  writeOnce,
} from './private-release-manifest.js';

const logger = loggerFactory(import.meta);

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

/** What a build node returns, relative to the release directory: the coordinator fetches these files alone. */
const BUILD_FILES = Object.freeze({
  dependencies: 'dependencies.json',
  egress: 'egress.jsonl',
  receipts: 'images/receipts.json',
  report: 'images/builder-report.json',
});

/** The OCI archive of one image of a release, relative to the release directory. */
const archiveFile = (component) => `images/${component}.oci.tar`;

/** The record of one checked image of a release: an attempt of its build that stops later resumes after it. */
const componentRecordFile = (component) => `images/${component}.json`;

/**
 * The image of a component that an earlier attempt of this build made and checked: its record names this plan and its
 * archive still has the recorded SHA-256. Else it removes what that attempt left of the image, and answers null.
 * @param {{directory: string, component: string, planDigest: string}} params
 * @returns {object|null} The component of the receipts.
 * @memberof ReleaseBuild
 */
const builtComponent = ({ directory, component, planDigest }) => {
  const record = nodePath.join(directory, componentRecordFile(component));
  const archive = nodePath.join(directory, archiveFile(component));
  const held = fs.existsSync(record) ? fs.readJsonSync(record, { throws: false }) : null;
  if (
    held?.planDigest === planDigest &&
    fs.existsSync(archive) &&
    sha256File(archive) === held.component?.archive?.sha256
  )
    return held.component;
  fs.rmSync(record, { force: true });
  fs.rmSync(archive, { force: true });
  return null;
};

/** The longest time a build node waits for the sources of a handoff. */
const HANDOFF_DEADLINE_MS = 30 * 60 * 1000;

/**
 * What the images of a plan need of one build node: the largest image. The images build one at a time, and a build
 * frees the layer cache before an image that does not fit.
 * @param {Array<{resources: object}>} components
 * @returns {{memoryBytes: number, cpus: number, diskBytes: number}}
 * @memberof ReleaseBuild
 */
const releaseNeed = (components) => ({
  memoryBytes: Math.max(...components.map(({ resources }) => resources.memoryBytes)),
  cpus: Math.max(...components.map(({ resources }) => resources.cpus)),
  diskBytes: Math.max(...components.map(({ resources }) => resources.diskBytes)),
});

/**
 * The report a build node gives a coordinator: its catalog, what keeps its rootless builder from building, and the
 * capacity it can give a build now.
 * @param {{node: string, builder: object, engineRoot: string, catalog: string, run?: Function}} params - `node`: this
 *   node.
 * @returns {{node: string, catalog: string, problems: string[], capacity: object|null}}
 * @memberof ReleaseBuild
 */
const buildNodeReport = ({ node, builder, engineRoot, catalog, run = runCommandSync }) => {
  const report = builderReport({ builder, engineRoot, run });
  const store = report.podman?.graphRoot;
  return {
    node,
    catalog,
    problems: builderProblems(report),
    capacity:
      store && fs.existsSync(store) ? buildCapacityOf({ store, cacheBytes: layerCacheBytes({ builder, run }) }) : null,
  };
};

/**
 * One build node candidate of a plan and what keeps it from building: no assigned capability, a node in
 * commissioning, a report that failed, another operation catalog, a builder problem, or a capacity that does not fit.
 * @param {{node: object, report?: object|null, error?: string, need: object, platform: string,
 *   catalog: string}} params - `node`: a fleet node; `report`: {@link buildNodeReport}.
 * @returns {{node: string, role: string, problems: string[]}} With the capacity of the report.
 * @memberof ReleaseBuild
 */
const buildCandidate = ({ node, report = null, error = '', need, platform, catalog }) => {
  const problems = [];
  if (!nodeCapabilitiesOf(node).includes(BUILD_NODE_CAPABILITY))
    problems.push(`its node document assigns no ${BUILD_NODE_CAPABILITY}`);
  else if (node.lifecycle) problems.push(`it is in ${node.lifecycle}`);
  else if (error) problems.push(`its report failed: ${error}`);
  else if (!report) problems.push('it gave no report');
  else {
    if (report.node !== node.nodeName) problems.push(`it reports node ${report.node}`);
    if (report.catalog !== catalog) problems.push('it holds another operation catalog: sync the fleet');
    problems.push(...report.problems.map((problem) => `builder: ${problem}`));
    if (report.capacity) problems.push(...buildFitProblems({ resources: need, platform, capacity: report.capacity }));
    else problems.push('its builder store gives no capacity');
  }
  return { node: node.nodeName, role: node.role, ...(report?.capacity ?? {}), problems };
};

const headroom = ({ availableMemoryBytes = 0, reserveBytes = 0 }) => availableMemoryBytes - reserveBytes;

/**
 * The candidates in the order a build node is chosen: eligible first, then the most memory above the reserve, the most
 * CPUs, the most free storage, and the node id.
 * @param {object[]} candidates - {@link buildCandidate} outputs.
 * @returns {object[]}
 * @memberof ReleaseBuild
 */
const rankCandidates = (candidates) =>
  [...candidates].sort(
    (a, b) =>
      Number(a.problems.length > 0) - Number(b.problems.length > 0) ||
      headroom(b) - headroom(a) ||
      (b.cpus ?? 0) - (a.cpus ?? 0) ||
      (b.freeBytes ?? 0) - (a.freeBytes ?? 0) ||
      a.node.localeCompare(b.node),
  );

/**
 * The build node of a plan. `auto` takes the first eligible candidate of {@link rankCandidates}; a named node must be
 * an eligible candidate itself. The choice holds for the approved plan: no stage chooses again.
 * @param {{requested: string, candidates: object[], platform: string, catalog: string}} params
 * @returns {object} The `buildNode` section of the plan.
 * @throws {Error} When no candidate, or not the named one, is eligible.
 * @memberof ReleaseBuild
 */
const selectBuildNode = ({ requested, candidates, platform, catalog }) => {
  const ranked = rankCandidates(candidates);
  const chosen = ranked.find(({ node, problems }) => (requested === 'auto' ? !problems.length : node === requested));
  const why = ranked.map(({ node, problems }) => `${node}: ${problems.join(', ') || 'eligible'}`).join('; ');
  if (!chosen) throw new Error(`No build node for --build-node ${requested}: ${why || 'the fleet has no candidate'}`);
  if (chosen.problems.length) throw new Error(`${chosen.node} cannot build: ${chosen.problems.join('; ')}`);
  return {
    requested,
    selected: chosen.node,
    capability: BUILD_NODE_CAPABILITY,
    platform,
    catalog,
    cache: BUILD_CACHE,
    candidates: ranked,
  };
};

/** The build node of a plan; a plan of an earlier schema builds nothing. */
const plannedBuildNode = (plan) => {
  if (!plan.buildNode?.selected) throw new Error(`${plan.releaseId} names no build node: plan the release again`);
  return plan.buildNode.selected;
};

/** Why this node must not run the build stages of a plan. */
const buildNodeProblems = ({ plan, node, catalog }) => [
  ...(plan.buildNode?.selected === node
    ? []
    : [`the plan builds on ${plan.buildNode?.selected || 'no node'}, not ${node}`]),
  ...(plan.buildNode?.catalog === catalog ? [] : ['this node holds another operation catalog than the plan']),
];

/**
 * Writes a pack of one commit of a bare repository and every object it reaches: the transport of an acquired source
 * to a build node. The shallow boundary of the repository bounds the pack to that commit.
 * @param {{gitDir: string, commit: string, out: string}} params
 * @returns {{file: string, size: number, sha256: string}}
 * @memberof ReleaseBuild
 */
const writeSourcePack = ({ gitDir, commit, out }) => {
  const fd = fs.openSync(out, 'wx', 0o600);
  try {
    const packed = childProcess.spawnSync('git', [`--git-dir=${gitDir}`, 'pack-objects', '--revs', '--stdout', '-q'], {
      env: isolatedGitEnv(),
      input: `${commit}\n`,
      stdio: ['pipe', fd, 'pipe'],
    });
    if (packed.status !== 0) throw new Error(`git pack-objects of ${commit} failed: ${`${packed.stderr}`.trim()}`);
  } finally {
    fs.closeSync(fd);
  }
  return { file: out, size: fs.statSync(out).size, sha256: sha256File(out) };
};

/**
 * Reads a source pack into a new shallow bare repository at its one commit, and checks the commit and tree of the plan.
 * @param {{pack: string, gitDir: string, source: {repository: string, commit: string, tree: string}}} params
 * @returns {{repository: string, commit: string, tree: string}}
 * @memberof ReleaseBuild
 */
const readSourcePack = ({ pack, gitDir, source }) => {
  const env = isolatedGitEnv();
  const git = (args, options = {}) => runGit([`--git-dir=${gitDir}`, ...args], { env, ...options });
  fs.removeSync(gitDir);
  runGit(['init', '--quiet', '--bare', gitDir], { env });
  fs.writeFileSync(nodePath.join(gitDir, 'shallow'), `${source.commit}\n`);
  const fd = fs.openSync(pack, 'r');
  try {
    const indexed = childProcess.spawnSync('git', [`--git-dir=${gitDir}`, 'index-pack', '--stdin', '--strict'], {
      env,
      stdio: [fd, 'ignore', 'pipe'],
    });
    if (indexed.status !== 0)
      throw new Error(`the pack of ${source.repository} does not index: ${`${indexed.stderr}`.trim()}`);
  } finally {
    fs.closeSync(fd);
  }
  git(['update-ref', `refs/release/${source.commit}`, source.commit]);
  const tree = `${git(['rev-parse', `${source.commit}^{tree}`]).stdout}`.trim();
  if (tree !== source.tree)
    throw new Error(`the pack of ${source.repository} gives the tree ${tree}, not ${source.tree}`);
  return { repository: source.repository, commit: source.commit, tree };
};

/** The parts of a handoff body, in order: the signed plan, then one source pack per source of the plan. */
const handoffPartNames = (plan) => [
  'plan.json',
  'plan.json.sig',
  ...namedSources(plan).map(([name]) => `source:${name}`),
];

/**
 * The body of a handoff from the coordinator: its signed plan and one pack per acquired source, written to a scratch
 * directory the caller removes.
 * @param {{plan: object, directory: string, scratch: string}} params
 * @returns {{files: string[], parts: Array<{name: string, size: number, sha256: string}>}}
 * @memberof ReleaseBuild
 */
const handoffBody = ({ plan, directory, scratch }) => {
  const files = [nodePath.join(directory, 'plan.json'), nodePath.join(directory, 'plan.json.sig')];
  for (const [name, , source] of namedSources(plan))
    files.push(
      writeSourcePack({
        gitDir: sourceGitDir(directory, name),
        commit: source.commit,
        out: nodePath.join(scratch, `${name}.pack`),
      }).file,
    );
  const parts = handoffPartNames(plan).map((name, index) => ({
    name,
    size: fs.statSync(files[index]).size,
    sha256: sha256File(files[index]),
  }));
  return { files, parts };
};

/**
 * Receives the handoff of one approved release on its build node: the signed plan, which must verify, be approved by
 * an approver, carry the approved digest and name this node, and one pack per source, each at the commit and tree of
 * the plan. It writes the release directory with `acquired.json`; a received release answers `unchanged`.
 * @param {object} params
 * @param {{releaseId: string, deployId: string, approvalDigest: string, parts: object[]}} params.args
 * @param {AsyncIterable<Buffer>} params.body
 * @param {string} params.node - This node.
 * @param {string} params.catalog - The operation catalog of this node.
 * @param {string} params.allowedSigners
 * @param {(read: object) => void} params.checkApproval - Refuses a plan whose signer is no approver.
 * @param {Function} [params.run]
 * @returns {Promise<{releaseId: string, result: 'received'|'unchanged', sources: number}>}
 * @memberof ReleaseBuild
 */
const receiveHandoff = async ({ args, body, node, catalog, allowedSigners, checkApproval, run = runCommandSync }) => {
  const directory = releaseDirectory(args.deployId, args.releaseId);
  if (fs.existsSync(nodePath.join(directory, 'acquired.json'))) {
    const { plan } = readPlan({ releaseId: args.releaseId, allowedSigners, run });
    if (plan.digest !== args.approvalDigest) throw new Error(`${args.releaseId} holds another plan here`);
    return { releaseId: args.releaseId, result: 'unchanged', sources: namedSources(plan).length };
  }
  const scratch = bulkScratch('handoff');
  try {
    const file = (name) => nodePath.join(scratch, name.replace(/^source:/, 'source-'));
    await receiveParts({
      body,
      parts: args.parts.map(({ name, size, sha256: digest }) => ({
        file: file(name),
        size,
        sha256: digest,
        label: name,
      })),
      deadlineMs: HANDOFF_DEADLINE_MS,
    });
    const { document: plan, signer } = readSignedDocument({
      file: file('plan.json'),
      allowedSigners,
      problems: planProblems,
      run,
    });
    const problems = [
      ...(plan.releaseId === args.releaseId && plan.deployId === args.deployId
        ? []
        : ['the plan names another release']),
      ...(plan.digest === args.approvalDigest ? [] : ['the plan is not the approved one']),
      ...buildNodeProblems({ plan, node, catalog }),
    ];
    if (problems.length) throw new Error(`${args.releaseId} cannot build on ${node}: ${problems.join('; ')}`);
    if (args.parts.map(({ name }) => name).join() !== handoffPartNames(plan).join())
      throw new Error(`the handoff of ${args.releaseId} carries other parts than its plan`);
    checkApproval({ directory: scratch, plan, approvedBy: signer });
    const acquired = namedSources(plan).map(([name, , source]) =>
      readSourcePack({ pack: file(`source:${name}`), gitDir: sourceGitDir(directory, name), source }),
    );
    for (const name of ['plan.json', 'plan.json.sig'])
      writeOnce(nodePath.join(directory, name), fs.readFileSync(file(name), 'utf8'));
    writeOnce(
      nodePath.join(directory, 'acquired.json'),
      `${JSON.stringify({ releaseId: plan.releaseId, host: node, from: plan.controlHost, at: new Date().toISOString(), acquired }, null, 2)}\n`,
    );
    logger.info('Release sources received', { releaseId: plan.releaseId, sources: acquired.length });
    return { releaseId: plan.releaseId, result: 'received', sources: acquired.length };
  } finally {
    removeScratch(scratch);
  }
};

/**
 * Builds every image of an approved, acquired release on its build node, one at a time, as the rootless builder, and
 * writes each OCI archive and the receipts under `images/`. Before each image it checks that the node still fits the
 * resources of the plan: a build that does not fit never starts. It signs nothing. A built release answers its
 * receipts; a build that stopped resumes at its first image with no checked archive ({@link builtComponent}).
 * @param {object} params
 * @param {string} params.releaseId
 * @param {string} params.node - This node.
 * @param {string} params.allowedSigners
 * @param {string} params.engineRoot
 * @param {object} params.builder - {@link builderAccountOf}.
 * @param {string} params.catalog - The operation catalog of this node.
 * @param {Function} [params.openEgress]
 * @param {Function} [params.acquireLock]
 * @param {Function} [params.capacityOf]
 * @param {() => object[]} [params.reclaim] - Removes the release artifacts the retention of this host does not keep
 *   ({@link ReleaseRetention.reclaimReleases}): it runs before an image that the layer cache prune leaves short.
 * @param {Function} [params.run]
 * @returns {Promise<object>} The receipts.
 * @memberof ReleaseBuild
 */
const executeBuild = async ({
  releaseId,
  node,
  allowedSigners,
  engineRoot,
  builder,
  catalog,
  openEgress = builderEgress,
  acquireLock = acquireHostLock,
  capacityOf = buildCapacityOf,
  reclaim = () => [],
  run = runCommandSync,
}) => {
  const { plan, directory } = readPlan({ releaseId, allowedSigners, run });
  const receiptsFile = nodePath.join(directory, BUILD_FILES.receipts);
  if (fs.existsSync(receiptsFile)) return fs.readJsonSync(receiptsFile);
  for (const record of ['acquired.json', BUILD_FILES.dependencies])
    if (!fs.existsSync(nodePath.join(directory, record)))
      throw new Error(`${releaseId} has no ${record}: run its step first`);
  const resolved = fs.readJsonSync(nodePath.join(directory, BUILD_FILES.dependencies));
  const { profile, policy } = plan.dependencies;
  const report = builderReport({ builder, engineRoot, run });
  const podman = builderRunFactory({ builder, run });
  const problems = [
    ...buildNodeProblems({ plan, node, catalog }),
    ...builderProblems(report).map((problem) => `builder: ${problem}`),
    ...hostCheckoutProblems({ plan, engineRoot, directory, buildNode: true }),
  ];
  for (const { image, id } of resolved.baseImages) {
    const held = podman('podman', ['image', 'inspect', '--format', '{{.Id}}', image], {
      disableLog: true,
      silentOnError: true,
    });
    if (held.code !== 0 || `${held.stdout}`.trim() !== id)
      problems.push(`${image} is not the base the dependency step recorded`);
  }
  for (const { component, text } of componentDockerfiles({ plan, directory, engineRoot }))
    problems.push(...buildInputProblems({ text, profile, policy }).map((problem) => `${component}: ${problem}`));
  if (problems.length) throw new Error(`${releaseId} cannot build here: ${problems.join('; ')}`);
  const lock = await acquireLock({ name: BUILDER_LOCK, timeoutMs: 1 });
  if (!lock) throw new Error(`Another image build runs on ${node}: one build at a time`);
  const paths = builderPaths(builder.root);
  const store = report.podman.graphRoot;
  fs.mkdirpSync(nodePath.join(directory, 'images'), { mode: 0o700 });
  const log = nodePath.join(directory, BUILD_FILES.egress);
  const cacheKey = {
    platform: plan.buildNode.platform,
    policy: policy.revision,
    profile,
    podman: report.podman.version,
  };
  const cache = { key: '' };
  const connected = profile === 'connected' ? await openEgress({ builder, policy, log }) : null;
  const components = [];
  try {
    const builds = releaseBuildPlans({ plan, directory, engineRoot });
    for (const [index, build] of builds.entries()) {
      const { resources } = plan.components.find(({ component }) => component === build.component);
      const startedAt = Date.now();
      const step = (text) =>
        logger.info(
          `Image ${index + 1} of ${builds.length}, ${build.component}, ${durationText(Date.now() - startedAt)}: ${text}`,
        );
      const earlier = builtComponent({ directory, component: build.component, planDigest: plan.digest });
      if (earlier) {
        components.push(earlier);
        step(`built by an earlier attempt, ${earlier.digest}`);
        continue;
      }
      const usable = () => {
        const now = capacityOf({ store });
        return now.freeBytes - now.diskReserveBytes;
      };
      const scoped = scopeLayerCache({
        key: cacheKey,
        root: builder.root,
        freeBytes: usable,
        needBytes: resources.diskBytes,
        run: podman,
      });
      cache.key = scoped.key;
      if (usable() < resources.diskBytes) {
        const reclaimed = reclaim().filter(({ result }) => result === 'removed');
        if (reclaimed.length)
          step(
            `removed the archives and sources of ${reclaimed.map(({ releaseId }) => releaseId).join(', ')}: ` +
              `${megabytes(reclaimed.reduce((sum, { bytes }) => sum + bytes, 0))}`,
          );
      }
      const before = capacityOf({ store });
      const fit = buildFitProblems({ resources, platform: plan.buildNode.platform, capacity: before });
      if (fit.length) throw new Error(`${build.component} cannot start on ${node}: ${fit.join('; ')}`);
      const buildArgs = { ...build.buildArgs, ...(connected ? proxyEnvironment(connected.proxyUrl) : {}) };
      const leaked = Object.keys(buildArgs).filter(
        (name) => redactSensitiveText(`${buildArgs[name]}`) !== `${buildArgs[name]}`,
      );
      if (leaked.length)
        throw new Error(`${build.component}: the build arguments ${leaked.join(', ')} carry a credential`);
      const input = fs.mkdtempSync(nodePath.join(paths.input, `${releaseId}-${build.component}-`));
      const work = fs.mkdtempSync(nodePath.join(paths.output, `${releaseId}-${build.component}-`));
      const tag = `${build.repository.split('/').pop()}:${releaseId}`;
      const reference = `localhost/${tag}`;
      try {
        fs.chmodSync(input, 0o755);
        fs.chownSync(work, builder.uid, builder.gid);
        step('staging the sources and scanning them for secrets');
        const staged = await stageBuildContext({
          sources: build.sources,
          dockerfile: build.dockerfile,
          files: build.files,
          work: input,
          scanConfig: nodePath.join(engineRoot, '.gitleaks.toml'),
        });
        stageCliPackage(staged.context);
        const startedOn = new Date().toISOString();
        step('building the image');
        try {
          podman(
            'podman',
            rootlessBuildArgs({
              dockerfile: nodePath.join(staged.context, 'Dockerfile'),
              tag,
              context: staged.context,
              buildArgs,
              network: connected ? connected.namespace : 'none',
              dependencyCache: connected ? '' : paths.cache,
              resources,
            }),
            { inherit: true, timeoutMs: resources.timeoutMs },
          );
        } catch (error) {
          throw dependencyReadError(`${build.component} did not build`, error, log);
        }
        step('checking the configuration, the layers and the packages of the image');
        const saved = saveBuiltImage({ reference, work, run: podman });
        if (!fs.readdirSync(saved.rootfs).length)
          throw new Error(`${build.component}: the image gives no package record for its SBOM`);
        const archive = nodePath.join(directory, archiveFile(build.component));
        fs.copyFileSync(saved.archive, archive);
        const check = archiveCheck({ archive, run });
        if (check.problems.length)
          throw new Error(`The image ${reference} is not clean: ${check.problems.slice(0, 20).join('; ')}`);
        step('recording the SBOM');
        const inventory = imageInventory({
          repository: build.repository,
          digest: check.digest,
          inspection: { layers: check.layers, rootfs: saved.rootfs },
          staged,
          run: podman,
        });
        const finishedOn = new Date().toISOString();
        components.push({
          component: build.component,
          repository: build.repository,
          digest: check.digest,
          platform: check.platform,
          archive: { file: archiveFile(build.component), size: fs.statSync(archive).size, sha256: sha256File(archive) },
          materials: staged.materials.map(({ at, repository, commit, tree }) => ({ at, repository, commit, tree })),
          dockerfile: { sha256: sha256(staged.dockerfileText) },
          lockfiles: staged.lockfiles,
          inventory,
          resources,
          telemetry: {
            startedOn,
            finishedOn,
            durationMs: Date.parse(finishedOn) - Date.parse(startedOn),
            cachePruned: scoped.pruned,
            freeBytesBefore: before.freeBytes,
            freeBytesAfter: capacityOf({ store }).freeBytes,
            availableMemoryBytes: before.availableMemoryBytes,
          },
        });
        writeOnce(
          nodePath.join(directory, componentRecordFile(build.component)),
          `${JSON.stringify({ planDigest: plan.digest, component: components.at(-1) }, null, 2)}\n`,
        );
        step(`done, ${check.digest}`);
      } finally {
        releaseBuilderImage({ reference, run: podman });
        fs.removeSync(input);
        fs.removeSync(work);
      }
    }
  } finally {
    if (connected) await connected.close();
    lock.release();
  }
  fs.writeFileSync(nodePath.join(directory, BUILD_FILES.report), `${JSON.stringify(report, null, 2)}\n`);
  const receipts = {
    releaseId,
    planDigest: plan.digest,
    node,
    network: connected ? connected.network : 'none',
    cache,
    egress: fs.existsSync(log) ? { file: BUILD_FILES.egress, sha256: sha256File(log) } : null,
    components,
  };
  writeOnce(receiptsFile, `${JSON.stringify(receipts, null, 2)}\n`);
  return receipts;
};

/** Why the receipt of one image does not hold against the plan, the coordinator checkout and its own archive. */
const receiptProblems = ({ build, receipt, plan, dockerfile, directory, run }) => {
  if (!receipt) return [`${build.component}: the build node returned no receipt`];
  const problems = [];
  const archive = nodePath.join(directory, archiveFile(build.component));
  if (receipt.archive?.file !== archiveFile(build.component)) problems.push(`${build.component}: another archive file`);
  if (!fs.existsSync(archive)) return [...problems, `${build.component}: no archive`];
  if (fs.statSync(archive).size !== receipt.archive.size) problems.push(`${build.component}: the archive size differs`);
  if (sha256File(archive) !== receipt.archive.sha256) problems.push(`${build.component}: the archive sha256 differs`);
  if (problems.length) return problems;
  const check = archiveCheck({ archive, run });
  if (check.digest !== receipt.digest) problems.push(`${build.component}: the archive is ${check.digest}`);
  if (check.platform !== plan.buildNode.platform) problems.push(`${build.component}: the archive is ${check.platform}`);
  problems.push(...check.problems.map((problem) => `${build.component}: ${problem}`));
  const expected = build.sources.map(({ at, repository, commit }) => `${at} ${repository} ${commit}`).join();
  if (
    (receipt.materials ?? []).map(({ at, repository, commit }) => `${at} ${repository} ${commit}`).join() !== expected
  )
    problems.push(`${build.component}: the build read other sources`);
  const trees = Object.fromEntries(namedSources(plan).map(([, , source]) => [source.commit, source.tree]));
  if ((receipt.materials ?? []).some(({ commit, tree }) => trees[commit] !== tree))
    problems.push(`${build.component}: a source tree differs from the plan`);
  if (receipt.dockerfile?.sha256 !== sha256(dockerfile)) problems.push(`${build.component}: another Dockerfile`);
  const sbom = receipt.inventory?.documents?.['sbom.cdx.json'];
  if (sbom?.metadata?.component?.version !== receipt.digest || !sbom?.components?.length)
    problems.push(`${build.component}: the SBOM names no package of this image`);
  if (receipt.inventory?.documents?.['scan.json']?.subject?.digest !== receipt.digest)
    problems.push(`${build.component}: the scan names another image`);
  return problems;
};

/**
 * Seals the build of a release on its coordinator: it checks every receipt of the build node against the plan, its
 * own checkout and the archive bytes, records the SBOM, scan and provenance of each image, then seals the manifest and
 * signs it with the release-manifest-signing key of this host.
 * @param {object} params
 * @param {string} params.releaseId
 * @param {string} params.allowedSigners
 * @param {string} params.engineRoot
 * @param {string} params.key - The SSH signing key of the manifest; never sent to a build node.
 * @param {string} params.version - The version of the CLI the provenance records.
 * @param {object} [params.authorization]
 * @param {Function} [params.run]
 * @returns {object} The manifest.
 * @memberof ReleaseBuild
 */
const sealBuild = ({ releaseId, allowedSigners, engineRoot, key, version, authorization, run = runCommandSync }) => {
  const { plan, directory } = readPlan({ releaseId, allowedSigners, run });
  const at = (file) => nodePath.join(directory, file);
  for (const file of [BUILD_FILES.dependencies, BUILD_FILES.receipts, BUILD_FILES.report])
    if (!fs.existsSync(at(file))) throw new Error(`${releaseId} has no ${file}: run the build stage`);
  const receipts = fs.readJsonSync(at(BUILD_FILES.receipts));
  const resolved = fs.readJsonSync(at(BUILD_FILES.dependencies));
  const report = fs.readJsonSync(at(BUILD_FILES.report));
  const problems = [];
  if (receipts.releaseId !== releaseId || receipts.planDigest !== plan.digest)
    problems.push('the receipts name another plan');
  if (receipts.node !== plannedBuildNode(plan)) problems.push(`the receipts come from ${receipts.node}`);
  const log = at(BUILD_FILES.egress);
  if ((fs.existsSync(log) ? sha256File(log) : null) !== (receipts.egress?.sha256 ?? null))
    problems.push('the egress log differs from the receipts');
  const dockerfiles = Object.fromEntries(
    componentDockerfiles({ plan, directory, engineRoot }).map(({ component, text }) => [component, text]),
  );
  const builds = releaseBuildPlans({ plan, directory, engineRoot });
  const receiptOf = (component) => receipts.components?.find((receipt) => receipt.component === component);
  for (const build of builds)
    problems.push(
      ...receiptProblems({
        build,
        receipt: receiptOf(build.component),
        plan,
        dockerfile: dockerfiles[build.component],
        directory,
        run,
      }),
    );
  if (problems.length) throw new Error(`${releaseId}: the build is not accepted: ${problems.join('; ')}`);
  const { profile, policy } = plan.dependencies;
  const network =
    receipts.network === 'none' ? 'none' : `${receipts.network} via the egress proxy of policy ${policy.revision}`;
  const images = {};
  for (const build of builds) {
    const receipt = receiptOf(build.component);
    const evidence = recordImageEvidence({
      repository: build.repository,
      digest: receipt.digest,
      inventory: receipt.inventory,
      materials: receipt.materials,
      lockfiles: receipt.lockfiles,
      externalParameters: {
        image: build.repository,
        revision: build.revision,
        buildArgs: build.buildArgs,
        releaseId,
        profile,
      },
      controlPlane: plan.sources.controlPlane,
      metadata: {
        invocationId: `${releaseId}/${build.component}`,
        startedOn: receipt.telemetry.startedOn,
        finishedOn: receipt.telemetry.finishedOn,
      },
      version,
      network,
      builderNode: receipts.node,
    });
    images[build.component] = {
      repository: build.repository,
      reference: `localhost/${build.repository.split('/').pop()}@${receipt.digest}`,
      digest: receipt.digest,
      platform: receipt.platform,
      context: {
        sha256: sha256(
          JSON.stringify({
            sources: receipt.materials,
            dockerfile: receipt.dockerfile.sha256,
            lockfiles: receipt.lockfiles,
            buildArgs: build.buildArgs,
          }),
        ),
      },
      archive: { path: receipt.archive.file, sha256: receipt.archive.sha256, size: receipt.archive.size },
      sbom: { path: evidence.sbom.path, sha256: evidence.sbom.sha256 },
      provenance: { path: evidence.provenance.path, sha256: evidence.provenance.sha256 },
      baseImages: evidence.baseImages,
      build: { node: receipts.node, resources: receipt.resources, telemetry: receipt.telemetry },
    };
  }
  const manifest = sealManifest({
    plan,
    images,
    build: {
      profile,
      policy: policy.revision,
      network: receipts.network,
      node: receipts.node,
      cache: receipts.cache,
      receipts: { path: BUILD_FILES.receipts, sha256: sha256File(at(BUILD_FILES.receipts)) },
      egress: receipts.egress && { path: BUILD_FILES.egress, sha256: receipts.egress.sha256 },
      builder: {
        report: { path: BUILD_FILES.report, sha256: sha256File(at(BUILD_FILES.report)) },
        egressRule: report.egress,
        probes: report.probes,
        account: report.account,
        uid: report.uid,
        podman: report.podman.version,
        rootless: report.podman.rootless,
        driver: report.podman.driver,
        backingFilesystem: report.podman.backingFilesystem,
        networkBackend: report.podman.networkBackend,
      },
      resolved,
      ...(authorization ? { authorization } : {}),
    },
  });
  const file = at('manifest.json');
  writeOnce(file, `${JSON.stringify(manifest, null, 2)}\n`);
  signReleaseFile({ file, key, run });
  return manifest;
};

/**
 * @typedef {object} BuildNodeLink - The signed `release-build` requests of a coordinator to one build node.
 * @property {(args: object, options?: {body?: string[], stream?: boolean}) => Promise<string>} request - One stage;
 *   resolves with its output, throws when it fails.
 * @property {(args: object, out: string) => Promise<void>} fetch - Writes one returned file to `out`.
 * @memberof ReleaseBuild
 */

/** Fetches one file a build node returned into the release directory of the coordinator, through a partial file. */
const fetchBuildFile = async ({ link, ids, directory, file }) => {
  const out = nodePath.join(directory, file);
  if (fs.existsSync(out)) return;
  fs.mkdirpSync(nodePath.dirname(out), { mode: 0o700 });
  const partial = `${out}.partial`;
  fs.rmSync(partial, { force: true });
  try {
    await link.fetch({ stage: 'fetch', ...ids, file }, partial);
    fs.renameSync(partial, out);
  } finally {
    fs.rmSync(partial, { force: true });
  }
};

/** The release fields of every `release-build` request after the report. */
const releaseIds = (plan) => ({ releaseId: plan.releaseId, deployId: plan.deployId, approvalDigest: plan.digest });

/**
 * Resolves the dependencies of an approved, acquired release on its build node. On the coordinator itself it runs
 * `prepare`; else it hands the signed plan and the acquired sources to the build node, runs the step there and fetches
 * `dependencies.json`.
 * @param {{releaseId: string, node: string, allowedSigners: string, prepare: () => Promise<object>,
 *   link?: BuildNodeLink, run?: Function}} params - `node`: this node; `link`: required when the plan builds on
 *   another node.
 * @returns {Promise<object>} The resolved inventory.
 * @memberof ReleaseBuild
 */
const releaseDependencies = async ({ releaseId, node, allowedSigners, prepare, link, run = runCommandSync }) => {
  const { plan, directory } = readPlan({ releaseId, allowedSigners, run });
  if (plannedBuildNode(plan) === node) return prepare();
  if (!fs.existsSync(nodePath.join(directory, 'acquired.json')))
    throw new Error(`Acquire the sources of ${releaseId} first`);
  const ids = releaseIds(plan);
  const scratch = bulkScratch('handoff');
  try {
    const { files, parts } = handoffBody({ plan, directory, scratch });
    await link.request({ stage: 'handoff', ...ids, parts }, { body: files });
  } finally {
    removeScratch(scratch);
  }
  await link.request({ stage: 'dependencies', ...ids }, { stream: true });
  await fetchBuildFile({ link, ids, directory, file: BUILD_FILES.dependencies });
  return fs.readJsonSync(nodePath.join(directory, BUILD_FILES.dependencies));
};

/**
 * Builds every image of an approved release on its build node and seals the manifest on this coordinator. On the
 * coordinator itself it runs `execute`; else it runs the build there, fetches the receipts, the host report, each
 * archive and the egress log the receipts name, and removes them from the build node once the manifest is signed.
 * @param {{releaseId: string, node: string, allowedSigners: string, engineRoot: string, key: string, version: string,
 *   authorization?: object, execute: () => Promise<object>, link?: BuildNodeLink, run?: Function}} params - `node`:
 *   this node.
 * @returns {Promise<object>} The manifest.
 * @memberof ReleaseBuild
 */
const buildRelease = async ({ releaseId, node, allowedSigners, execute, link, run = runCommandSync, ...seal }) => {
  const { plan, directory } = readPlan({ releaseId, allowedSigners, run });
  if (fs.existsSync(nodePath.join(directory, 'manifest.json')))
    throw new Error(`${releaseId} is built: a release builds once`);
  const local = plannedBuildNode(plan) === node;
  const ids = releaseIds(plan);
  if (local) await execute();
  else {
    await link.request({ stage: 'build', ...ids }, { stream: true });
    await fetchBuildFile({ link, ids, directory, file: BUILD_FILES.receipts });
    const receipts = fs.readJsonSync(nodePath.join(directory, BUILD_FILES.receipts));
    for (const file of [
      BUILD_FILES.report,
      ...plan.components.map(({ component }) => archiveFile(component)),
      ...(receipts.egress ? [BUILD_FILES.egress] : []),
    ])
      await fetchBuildFile({ link, ids, directory, file });
  }
  const manifest = sealBuild({ releaseId, allowedSigners, run, ...seal });
  if (!local) await link.request({ stage: 'clean', ...ids });
  return manifest;
};

/**
 * Answers one `release-build` request on a build node: its report, the handoff of a release, its dependency step, its
 * build, one returned file, or the removal of a release the coordinator has sealed. Each stage after the report reads
 * the release of the request alone.
 * @param {object} params
 * @param {object} params.args - A valid `release-build` request ({@link releaseBuildProblems}).
 * @param {AsyncIterable<Buffer>} [params.body]
 * @param {string} params.node - This node.
 * @param {string} params.catalog - The operation catalog of this node.
 * @param {string} params.allowedSigners
 * @param {(read: object) => void} params.checkApproval
 * @param {{report: Function, dependencies: Function, build: Function}} params.steps - The report, dependency and build
 *   steps of this node.
 * @param {import('node:stream').Writable} [params.output] - Where `fetch` writes the file.
 * @param {Function} [params.run]
 * @returns {Promise<object|null>} The answer; `fetch` writes the file and answers null.
 * @memberof ReleaseBuild
 */
const releaseBuildAction = async ({
  args,
  body,
  node,
  catalog,
  allowedSigners,
  checkApproval,
  steps,
  output = process.stdout,
  run = runCommandSync,
}) => {
  if (args.stage === 'report') return steps.report();
  if (args.stage === 'handoff')
    return receiveHandoff({ args, body, node, catalog, allowedSigners, checkApproval, run });
  const directory = findReleaseDirectory(args.releaseId);
  const { plan } = readPlan({ releaseId: args.releaseId, allowedSigners, run });
  const problems = [
    ...(plan.deployId === args.deployId && plan.digest === args.approvalDigest ? [] : ['not the approved plan']),
    ...buildNodeProblems({ plan, node, catalog }),
  ];
  if (problems.length) throw new Error(`${args.releaseId} on ${node}: ${problems.join('; ')}`);
  if (args.stage === 'dependencies') return steps.dependencies(args.releaseId);
  if (args.stage === 'build') return steps.build(args.releaseId);
  if (args.stage === 'clean') {
    fs.removeSync(directory);
    return { releaseId: args.releaseId, result: 'removed' };
  }
  const file = nodePath.join(directory, args.file);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) throw new Error(`${args.releaseId} holds no ${args.file} here`);
  await pipeline(fs.createReadStream(file), output, { end: false });
  return null;
};

export {
  BUILD_FILES,
  archiveFile,
  buildCandidate,
  buildNodeReport,
  buildRelease,
  builtComponent,
  componentRecordFile,
  executeBuild,
  handoffBody,
  rankCandidates,
  readSourcePack,
  receiveHandoff,
  releaseBuildAction,
  releaseDependencies,
  releaseNeed,
  sealBuild,
  selectBuildNode,
  writeSourcePack,
};
