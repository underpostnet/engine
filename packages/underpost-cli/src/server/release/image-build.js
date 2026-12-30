/**
 * The hermetic image build of a production deployment: the sources at exact commits become a staged build context with
 * no Git metadata, no environment file and no credential, the Dockerfile copies from it and clones nothing, and the
 * built image is checked layer by layer and described by a CycloneDX SBOM and an in-toto SLSA provenance statement
 * whose subject is its digest. The control host resolves the sources with its own Git access; the builder gets none.
 * @module packages/underpost-cli/src/server/release/image-build.js
 * @namespace ImageBuild
 */

import crypto from 'node:crypto';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import { fetchRevision, safeRunGit } from '@underpostnet/runtime/git';
import { writeStorageFile } from '@underpostnet/runtime/storage';
import { runCommandSync } from '../runtime/process.js';
import { credentialFindings } from '../runtime/config-guard.js';
import { canonicalJson, lifecycleRoot } from './lifecycle.js';

/** The build type of the provenance statements this builder writes. */
const BUILD_TYPE = 'https://underpost.net/image-build/staged-context/v1';

/** A path a staged context or an image layer never holds. */
const FORBIDDEN_PATH = [
  /(^|\/)\.git(\/|$)/,
  /(^|\/)\.env[^/]*$/,
  /(^|\/)(id_[a-z0-9]+(\.pub)?|\.netrc|\.git-credentials|kubeconfig(\.ya?ml)?|keys\.txt)$/,
  /(^|\/)\.kube\/config$/,
  /\.(pem|key|p12|pfx|jks|keystore|enc\.yaml)$/,
];

/** A Dockerfile instruction a staged build never runs: a clone, a fetch, a GitHub call or a build credential. */
const FORBIDDEN_INSTRUCTIONS = Object.freeze({
  clone: /\b(git\s+(clone|fetch|pull)|underpost\s+clone)\b/,
  github: /\bgh\s+(api|repo|release)\b|api\.github\.com/,
  'build-secret': /--mount=type=(secret|ssh)\b/,
  'credential-argument': /^\s*(ARG|ENV)\s+[A-Z0-9_]*(TOKEN|PASSWORD|SECRET|_KEY)\b/im,
});

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const posix = (path) => path.split(nodePath.sep).join('/');

/** The files under a directory, relative and sorted; symbolic links are listed, never followed. */
const filesUnder = (root) =>
  fs.existsSync(root)
    ? fs
        .readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((entry) => !entry.isDirectory())
        .map((entry) => posix(nodePath.relative(root, nodePath.join(entry.parentPath ?? entry.path, entry.name))))
        .sort()
    : [];

/**
 * Whether a path of a context or a layer is forbidden.
 * @param {string} path
 * @returns {boolean}
 * @memberof ImageBuild
 */
const forbiddenPath = (path) => FORBIDDEN_PATH.some((pattern) => pattern.test(path));

/**
 * The forbidden instructions of a Dockerfile, by rule.
 * @param {string} text
 * @returns {string[]}
 * @memberof ImageBuild
 */
const dockerfileProblems = (text) =>
  Object.entries(FORBIDDEN_INSTRUCTIONS)
    .filter(([, pattern]) => pattern.test(`${text}`))
    .map(([rule]) => rule);

/**
 * Writes one source at an exact commit into a directory of the context with `git archive`: no `.git`, no worktree
 * change of the checkout it reads. Environment files are removed and listed. A source with no local checkout is
 * fetched by commit into a scratch repository first.
 * @param {object} params
 * @param {string} params.repository - `owner/name`.
 * @param {string} params.commit - A full commit.
 * @param {string} [params.checkout] - A local checkout that holds the commit.
 * @param {string} [params.url] - The remote to fetch the commit from when there is no checkout.
 * @param {string} params.target - The directory to fill; it must not exist.
 * @returns {{repository: string, commit: string, tree: string, excluded: string[]}}
 * @memberof ImageBuild
 */
const materializeSource = ({ repository, commit, checkout, url, target }) => {
  if (!/^[0-9a-f]{40}$/.test(`${commit}`)) throw new Error(`${repository} names no exact commit`);
  if (fs.existsSync(target)) throw new Error(`${target} exists: a source fills an empty directory`);
  const scratch = checkout ? '' : fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-source-'));
  try {
    const repo = checkout || nodePath.join(scratch, 'repo');
    if (!checkout) {
      fs.mkdirSync(repo, { mode: 0o700 });
      fetchRevision(repo, url, commit);
    }
    const tree = safeRunGit(repo, ['rev-parse', '--verify', '-q', `${commit}^{tree}`]).stdout.trim();
    if (!/^[0-9a-f]{40}$/.test(tree)) throw new Error(`${repository} holds no commit ${commit}`);
    fs.mkdirpSync(target);
    const extracted = runCommandSync(
      'bash',
      [
        '-o',
        'pipefail',
        '-c',
        'git -C "$1" archive --format=tar "$2" | tar -x -C "$3"',
        'archive',
        repo,
        commit,
        target,
      ],
      { disableLog: true, silentOnError: true },
    );
    if (extracted.code !== 0) throw new Error(`${repository}@${commit.slice(0, 12)} did not extract`);
    const excluded = filesUnder(target).filter((path) => /(^|\/)\.env[^/]*$/.test(path));
    for (const path of excluded) fs.removeSync(nodePath.join(target, path));
    return { repository, commit, tree, excluded };
  } finally {
    if (scratch) fs.removeSync(scratch);
  }
};

/**
 * What a staged context holds that a build must not see: forbidden paths and credential content, by path and rule.
 * @param {string} context
 * @returns {Array<{path: string, rule: string, line?: number}>}
 * @memberof ImageBuild
 */
const contextProblems = (context) => {
  const problems = [];
  for (const path of filesUnder(context)) {
    if (forbiddenPath(path)) {
      problems.push({ path, rule: 'forbidden-path' });
      continue;
    }
    const absolute = nodePath.join(context, path);
    const stat = fs.lstatSync(absolute);
    if (stat.isSymbolicLink()) {
      const resolved = nodePath.resolve(nodePath.dirname(absolute), fs.readlinkSync(absolute));
      if (!resolved.startsWith(`${nodePath.resolve(context)}${nodePath.sep}`))
        problems.push({ path, rule: 'link-outside-context' });
      continue;
    }
    if (stat.size > 1024 * 1024) continue;
    const content = fs.readFileSync(absolute);
    if (content.includes(0)) continue;
    for (const { line, rule } of credentialFindings(content.toString('utf8'))) problems.push({ path, line, rule });
  }
  return problems;
};

/**
 * The paths each layer of an exported OCI archive holds that an image never holds, a whiteout of one included: a file
 * a later layer deletes still ships in the layer that added it.
 * @param {Array<{digest: string, paths: string[]}>} layers
 * @returns {Array<{layer: string, path: string}>}
 * @memberof ImageBuild
 */
const layerProblems = (layers) =>
  layers.flatMap(({ digest, paths }) =>
    paths
      .map((path) => path.replace(/^\.\//, '').replace(/(^|\/)\.wh\.([^/]+)$/, '$1$2'))
      .filter((path) => path && forbiddenPath(path))
      .map((path) => ({ layer: digest, path })),
  );

/**
 * What an image configuration exposes: an environment variable or a label that names a credential, and a history
 * step or a variable value that carries one.
 * @param {{Config?: {Env?: string[], Labels?: Object<string, string>}, History?: Array<{created_by?: string}>}} inspect
 * @returns {Array<{where: string, rule: string}>}
 * @memberof ImageBuild
 */
const configProblems = (inspect) => {
  const problems = [];
  const env = inspect.Config?.Env ?? [];
  for (const entry of env) {
    const name = entry.slice(0, entry.indexOf('='));
    if (/(TOKEN|PASSWORD|SECRET|_KEY)$/.test(name)) problems.push({ where: `env ${name}`, rule: 'credential-name' });
    for (const { rule } of credentialFindings(entry)) problems.push({ where: `env ${name}`, rule });
  }
  for (const [name, value] of Object.entries(inspect.Config?.Labels ?? {}))
    for (const { rule } of credentialFindings(`${name}=${value}`)) problems.push({ where: `label ${name}`, rule });
  (inspect.History ?? []).forEach(({ created_by: step = '' }, index) => {
    for (const { rule } of credentialFindings(step)) problems.push({ where: `history ${index}`, rule });
    if (/--mount=type=(secret|ssh)/.test(step)) problems.push({ where: `history ${index}`, rule: 'build-secret' });
  });
  return problems;
};

/**
 * The CycloneDX 1.5 SBOM of an exported root file system: its RPM packages (read with `rpm --root`) and the npm
 * packages of every lockfile under the engine and of each global package. Packages only; never a file content.
 * @param {object} params
 * @param {string} params.rootfs
 * @param {{name: string, digest: string}} params.subject - The image repository and its digest.
 * @param {Function} [params.run]
 * @returns {object} The SBOM document.
 * @memberof ImageBuild
 */
const sbomOf = ({ rootfs, subject, run = runCommandSync }) => {
  const components = [];
  const rpm = run('rpm', ['--root', rootfs, '-qa', '--qf', '%{NAME}\\t%{VERSION}-%{RELEASE}\\t%{ARCH}\\n'], {
    disableLog: true,
    silentOnError: true,
  });
  for (const line of `${rpm.code === 0 ? rpm.stdout : ''}`.split('\n').filter(Boolean)) {
    const [name, version, arch] = line.split('\t');
    components.push({ type: 'library', name, version, purl: `pkg:rpm/${name}@${version}?arch=${arch}` });
  }
  const lockfiles = filesUnder(nodePath.join(rootfs, 'home/dd/engine'))
    .filter((path) => /(^|\/)package-lock\.json$/.test(path) && !path.includes('node_modules/'))
    .map((path) => nodePath.join(rootfs, 'home/dd/engine', path));
  for (const lockfile of lockfiles)
    for (const [path, entry] of Object.entries(fs.readJsonSync(lockfile).packages ?? {})) {
      if (!path || !entry.version) continue;
      const name = entry.name ?? path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length);
      components.push({ type: 'library', name, version: entry.version, purl: `pkg:npm/${name}@${entry.version}` });
    }
  const global = nodePath.join(rootfs, 'usr/local/lib/node_modules');
  for (const name of fs.existsSync(global) ? fs.readdirSync(global) : []) {
    const manifest = nodePath.join(global, name, 'package.json');
    if (!fs.existsSync(manifest)) continue;
    const { name: packageName = name, version } = fs.readJsonSync(manifest);
    components.push({ type: 'library', name: packageName, version, purl: `pkg:npm/${packageName}@${version}` });
  }
  const unique = [...new Map(components.map((component) => [component.purl, component])).values()].sort((a, b) =>
    a.purl.localeCompare(b.purl),
  );
  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    version: 1,
    metadata: {
      component: { type: 'container', name: subject.name, version: subject.digest },
      tools: { components: [{ type: 'application', name: 'underpost image-build' }] },
    },
    components: unique,
  };
};

/**
 * The in-toto statement of an image build with an SLSA v1 provenance predicate: its subject is the image digest; the
 * resolved dependencies are the source commits, the base images, the lockfiles and the CLI package; no SLSA level is
 * claimed.
 * @param {object} params
 * @param {{name: string, digest: string}} params.subject
 * @param {object} params.externalParameters - The image, Dockerfile and build arguments.
 * @param {Array<{uri: string, digest: Object<string, string>, name?: string}>} params.dependencies
 * @param {{id: string, version: Object<string, string>}} params.builder
 * @param {{invocationId: string, startedOn: string, finishedOn: string}} params.metadata
 * @param {Array<{name: string, digest: Object<string, string>}>} [params.byproducts]
 * @returns {object}
 * @memberof ImageBuild
 */
const provenanceOf = ({ subject, externalParameters, dependencies, builder, metadata, byproducts = [] }) => ({
  _type: 'https://in-toto.io/Statement/v1',
  subject: [{ name: subject.name, digest: { sha256: subject.digest.replace(/^sha256:/, '') } }],
  predicateType: 'https://slsa.dev/provenance/v1',
  predicate: {
    buildDefinition: {
      buildType: BUILD_TYPE,
      externalParameters,
      internalParameters: { network: 'host', pull: 'never', buildSecrets: [] },
      resolvedDependencies: dependencies,
    },
    runDetails: { builder, metadata, byproducts },
  },
});

/**
 * Stores the evidence of one image beside the lifecycle records: `<state>/lifecycle/images/<name>/<hex>/<file>`.
 * @param {{repository: string, digest: string, documents: Object<string, object>}} params
 * @returns {Object<string, {path: string, sha256: string}>} Per document: where it is and the digest of its bytes.
 * @memberof ImageBuild
 */
const storeImageEvidence = ({ repository, digest, documents }) => {
  const directory = nodePath.join(
    lifecycleRoot(),
    'images',
    repository.replace(/[^a-z0-9._-]+/gi, '_'),
    digest.replace(/^sha256:/, ''),
  );
  return Object.fromEntries(
    Object.entries(documents).map(([file, document]) => {
      const text = `${canonicalJson(document)}\n`;
      const path = nodePath.join(directory, file);
      writeStorageFile(path, text);
      return [file, { path, sha256: sha256(text) }];
    }),
  );
};

/**
 * The SHA-256 of each lockfile of a staged context: a resolved dependency of the build.
 * @param {string} context
 * @returns {Array<{uri: string, digest: {sha256: string}}>}
 * @memberof ImageBuild
 */
const lockfileDependencies = (context) =>
  filesUnder(context)
    .filter((path) => /(^|\/)(package-lock\.json|go\.sum)$/.test(path) && !path.includes('node_modules/'))
    .map((path) => ({
      uri: `file:${path}`,
      digest: { sha256: sha256(fs.readFileSync(nodePath.join(context, path))) },
    }));

/**
 * The base images a Dockerfile names: each `FROM` that is not a stage of the same file.
 * @param {string} text
 * @returns {string[]}
 * @memberof ImageBuild
 */
const baseImagesOf = (text) => {
  const stages = new Set();
  const images = [];
  for (const [, image, , stage] of `${text}`.matchAll(/^\s*FROM\s+(?:--\S+\s+)*(\S+)(\s+AS\s+(\S+))?/gim)) {
    if (!stages.has(image.toLowerCase())) images.push(image);
    if (stage) stages.add(stage.toLowerCase());
  }
  return [...new Set(images)];
};

/** The paths an SBOM reads from a root file system: the RPM database and the npm manifests. */
const SBOM_PATHS = Object.freeze([
  'var/lib/rpm/*',
  'usr/lib/sysimage/rpm/*',
  'home/dd/engine/*package-lock.json',
  'usr/local/lib/node_modules/*/package.json',
]);

const runOrThrow = (run, command, args, what) => {
  const result = run(command, args, { disableLog: true, silentOnError: true });
  if (result.code !== 0) throw new Error(`${what} failed: ${`${result.stderr ?? ''}`.trim().split('\n')[0]}`);
  return result;
};

/**
 * The layers of a built image and the paths each holds, read from its OCI archive: the files a later layer deletes
 * included. Read-only on the image.
 * @param {{reference: string, scratch: string, run?: Function}} params
 * @returns {Array<{digest: string, paths: string[]}>}
 * @memberof ImageBuild
 */
const imageLayers = ({ reference, scratch, run = runCommandSync }) => {
  const archive = nodePath.join(scratch, 'image.oci.tar');
  runOrThrow(run, 'podman', ['save', '--format', 'oci-archive', '-o', archive, reference], `podman save ${reference}`);
  const read = (path) => runOrThrow(run, 'tar', ['-xOf', archive, path], `reading ${path}`).stdout;
  const blob = (digest) => `blobs/sha256/${digest.replace(/^sha256:/, '')}`;
  const index = JSON.parse(read('index.json'));
  const manifest = JSON.parse(read(blob(index.manifests[0].digest)));
  return manifest.layers.map(({ digest, mediaType = '' }) => {
    const flag = mediaType.endsWith('+gzip') ? '-z' : mediaType.endsWith('+zstd') ? '--zstd' : '';
    const listed = runOrThrow(
      run,
      'bash',
      ['-o', 'pipefail', '-c', `tar -xOf "$1" "$2" | tar -t ${flag}`, 'layer', archive, blob(digest)],
      `listing layer ${digest}`,
    );
    return { digest, paths: `${listed.stdout}`.split('\n').filter(Boolean) };
  });
};

/**
 * Extracts the SBOM paths of a built image ({@link SBOM_PATHS}) into a directory, from a container that never starts.
 * @param {{reference: string, target: string, run?: Function}} params
 * @returns {string} The directory.
 * @memberof ImageBuild
 */
const exportSbomPaths = ({ reference, target, run = runCommandSync }) => {
  fs.mkdirpSync(target);
  const container = runOrThrow(run, 'podman', ['create', reference, '/bin/true'], `podman create ${reference}`)
    .stdout.trim()
    .split('\n')
    .at(-1);
  try {
    run(
      'bash',
      [
        '-o',
        'pipefail',
        '-c',
        'podman export "$1" | tar -x -C "$2" --wildcards "${@:3}"',
        'export',
        container,
        target,
        ...SBOM_PATHS,
      ],
      { disableLog: true, silentOnError: true },
    );
  } finally {
    run('podman', ['rm', '-f', container], { disableLog: true, silentOnError: true });
  }
  return target;
};

export {
  BUILD_TYPE,
  FORBIDDEN_INSTRUCTIONS,
  baseImagesOf,
  configProblems,
  contextProblems,
  dockerfileProblems,
  exportSbomPaths,
  filesUnder,
  forbiddenPath,
  imageLayers,
  layerProblems,
  lockfileDependencies,
  materializeSource,
  provenanceOf,
  sbomOf,
  storeImageEvidence,
};
