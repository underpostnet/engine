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
import { canonicalJson } from '../runtime/canonical-json.js';
import { bulkScratch, removeScratch } from '../runtime/scratch.js';
import { gitleaksScan, lifecycleRoot } from './lifecycle.js';
import { endpointAllowed, npmAllowed } from './dependency-policy.js';

/** The package database of an Alpine root file system. */
const APK_DATABASE = 'lib/apk/db/installed';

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

/** The public CA certificates that the OS packages of a base image install: a layer holds them, a context never. */
const OS_PUBLIC_CERTIFICATES =
  /^(etc\/pki\/ca-trust\/extracted\/pem\/.+|etc\/(pki\/tls|ssl(1\.1)?)\/cert|etc\/ssl\/certs\/ca-cert-[^/]+|usr\/share\/gnupg\/sks-keyservers\.netCA)\.pem$/;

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
const filesUnder = (root) => {
  const list = (directory) =>
    fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      const path = nodePath.join(directory, entry.name);
      return entry.isDirectory() ? list(path) : [posix(nodePath.relative(root, path))];
    });
  return fs.existsSync(root) ? list(root).sort() : [];
};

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

/** The logical instructions of a Dockerfile: comment lines dropped first, as Docker does, then continuations joined. */
const dockerfileInstructions = (text) =>
  `${text}`
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n')
    .replace(/\\\n/g, ' ')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

/** A command that writes outside the build: a package, image or Git publication. Refused in every profile. */
const PUBLICATION = /\b(npm\s+publish|(docker|podman|buildah)\s+push|git\s+push|gh\s+(release|workflow)\s)/;

/** The staged CLI package: its install resolves the CLI dependencies with no lockfile, a recorded limitation. */
const STAGED_CLI_INSTALL = /\bnpm\s+install\s+(-g|--global)\s+\S*underpost-cli\.tgz\b/;

/** The limitations a connected build records in its manifest: inputs no pin or digest covers. */
const BUILD_LIMITATIONS = Object.freeze({
  'staged-cli-dependencies': 'the staged CLI package resolves its dependencies without a lockfile',
  'rpm-versions': 'OS packages install the newest version of the pinned repositories; the SBOM records each one',
});

/**
 * What stops a Dockerfile from building in a profile. Every profile refuses a publication and a base image named by a
 * moving tag (`latest` or none). `offline` refuses every network read: a base not pinned by digest or build argument, a
 * download, an OS package installation, an npm install without `--offline`, a Go fetch without `GOPROXY=off`.
 * `connected` refuses a download from a host outside the dependency policy or with no checksum check, an OS package
 * installation in a stage that pins no `baseurl` to a policy host (a mirror list names random hosts), a downloaded
 * script run by a shell, an npm install under a policy with no npm registry, a mutating `npm install` (the staged CLI
 * install is the one recorded exception), and Go settings that skip checksum verification or fetch module sources
 * directly.
 * @param {{text: string, profile: 'connected'|'offline', policy?: object}} params
 * @returns {string[]} Empty when the Dockerfile builds in the profile.
 * @memberof ImageBuild
 */
const buildInputProblems = ({ text, profile, policy }) => {
  const instructions = dockerfileInstructions(text);
  const env = instructions.filter((line) => /^(ENV|ARG)\s/i.test(line)).join(' ');
  const stages = new Set();
  const problems = [];
  let pinned = false;
  for (const line of instructions) {
    const from = /^FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(line);
    if (from) {
      pinned = false;
      const [, image, stage] = from;
      const named = !stages.has(image.toLowerCase()) && !/^\$\{?\w+\}?$/.test(image);
      if (named && !/@sha256:[0-9a-f]{64}$/.test(image)) {
        if (profile === 'offline') problems.push(`FROM ${image}: pin a base image by digest or by a build argument`);
        else if (!/:[\w][\w.-]*$/.test(image.split('/').pop()) || /:latest$/.test(image))
          problems.push(`FROM ${image}: name a fixed tag; the dependency step pins its digest`);
      }
      if (stage) stages.add(stage.toLowerCase());
      continue;
    }
    if (!/^RUN\s/i.test(line)) continue;
    if (PUBLICATION.test(line)) problems.push('RUN publishes outside the build');
    const urls = [...line.matchAll(/\b(?:curl|wget)\b[^|;&]*?\b(https?:\/\/[^\s"'|;&]+)/g)].map(([, url]) => url);
    const npm = [...line.matchAll(/\bnpm\s+(?:install|ci|i)\b[^;&|]*/g)].map(([command]) => command);
    const go = /\bgo\s+(mod\s+download|build|get|install)\b/.test(line);
    if (profile === 'offline') {
      if (urls.length) problems.push('RUN downloads from a URL');
      if (/\b(dnf|yum|microdnf)\s+(-\S+\s+)*install\b|\bapt-get\s+(-\S+\s+)*install\b|\bapk\s+add\b/.test(line))
        problems.push('RUN installs OS packages: put them in a pinned base image');
      if (/\bpip3?\s+install\b/.test(line)) problems.push('RUN installs Python packages');
      for (const command of npm)
        if (!/--offline\b/.test(command) && !/npm_config_offline=true/.test(`${env} ${line}`))
          problems.push('RUN npm install without --offline');
      if (go && !/GOPROXY=off/.test(`${env} ${line}`)) problems.push('RUN go fetches modules: set GOPROXY=off');
      continue;
    }
    for (const url of urls) {
      let host = '';
      try {
        host = new URL(url.replace(/\$\{?\w+\}?/g, 'x')).hostname;
      } catch {
        host = '';
      }
      if (!endpointAllowed(policy, host))
        problems.push(`RUN downloads from ${host || url}, outside the dependency policy`);
    }
    for (const [, host] of line.matchAll(/\bbaseurl=https:\/\/([a-z0-9.-]+)/g))
      pinned = pinned || endpointAllowed(policy, host);
    if (!pinned && /\b(dnf|yum|microdnf)\s+(-\S+\s+)*install\b/.test(line))
      problems.push('RUN installs OS packages from a mirror list: pin baseurl to a host of the dependency policy');
    if (urls.length && !/\bsha256sum\s+(-c|--check)\b/.test(line))
      problems.push('RUN downloads without a sha256sum check in the same instruction');
    if (/\b(curl|wget)\b[^;&]*\|\s*(sudo\s+)?(ba|z)?sh\b/.test(line)) problems.push('RUN runs a downloaded script');
    if (npm.length && !npmAllowed(policy))
      problems.push('RUN installs npm packages: the dependency policy names no npm registry');
    for (const command of npm)
      if (/\bnpm\s+(install|i)\b/.test(command) && !STAGED_CLI_INSTALL.test(command))
        problems.push('RUN npm install mutates the dependency tree: use npm ci with its lockfile');
    if (/\bGOSUMDB=off\b|\bGONOSUMDB=|\bGOINSECURE=|-insecure\b/.test(`${env} ${line}`))
      problems.push('RUN skips Go checksum verification');
    if (/\bGOPROXY=[^\s]*\bdirect\b/.test(`${env} ${line}`)) problems.push('RUN fetches Go module sources directly');
  }
  return [...new Set(problems)];
};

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
  const scratch = checkout ? '' : bulkScratch('source');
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
    if (scratch) removeScratch(scratch);
  }
};

/**
 * The paths of a staged context that a build must not see: credential paths, and links out of the context. The
 * content is the part of gitleaks: the literal rules of a configuration tree refuse ordinary source code.
 * @param {string} context
 * @returns {Array<{path: string, rule: string}>}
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
    if (!fs.lstatSync(absolute).isSymbolicLink()) continue;
    const resolved = nodePath.resolve(nodePath.dirname(absolute), fs.readlinkSync(absolute));
    if (!resolved.startsWith(`${nodePath.resolve(context)}${nodePath.sep}`))
      problems.push({ path, rule: 'link-outside-context' });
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
      .filter((path) => path && forbiddenPath(path) && !OS_PUBLIC_CERTIFICATES.test(path))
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
 * The CycloneDX 1.5 SBOM of an exported root file system: its RPM packages (read with `rpm --root`), its Alpine
 * packages and the npm packages of every lockfile under the engine and of each global package. Packages only; never a file content.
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
  const apk = nodePath.join(rootfs, APK_DATABASE);
  for (const record of fs.existsSync(apk) ? fs.readFileSync(apk, 'utf8').split('\n\n') : []) {
    const field = (key) => new RegExp(`^${key}:(.+)$`, 'm').exec(record)?.[1];
    const [name, version, arch] = [field('P'), field('V'), field('A')];
    if (name)
      components.push({ type: 'library', name, version, purl: `pkg:apk/alpine/${name}@${version}?arch=${arch}` });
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
 * @param {string} [params.network] - The network of the build: `host`, or `none` for an offline build.
 * @returns {object}
 * @memberof ImageBuild
 */
const provenanceOf = ({
  subject,
  externalParameters,
  dependencies,
  builder,
  metadata,
  byproducts = [],
  network = 'host',
}) => ({
  _type: 'https://in-toto.io/Statement/v1',
  subject: [{ name: subject.name, digest: { sha256: subject.digest.replace(/^sha256:/, '') } }],
  predicateType: 'https://slsa.dev/provenance/v1',
  predicate: {
    buildDefinition: {
      buildType: BUILD_TYPE,
      externalParameters,
      internalParameters: { network, pull: 'never', buildSecrets: [] },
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

/** The paths an SBOM reads from a root file system: the RPM and Alpine databases and the npm manifests. */
const SBOM_PATHS = Object.freeze([
  APK_DATABASE,
  'var/lib/rpm/*',
  'usr/lib/sysimage/rpm/*',
  'home/dd/engine/*package-lock.json',
  'usr/local/lib/node_modules/*/package.json',
]);

/** The OCI archive of a built image in its work directory: {@link saveBuiltImage} writes it. */
const IMAGE_ARCHIVE = 'image.oci.tar';

const blobPath = (digest) => `blobs/sha256/${digest.replace(/^sha256:/, '')}`;

const runOrThrow = (run, command, args, what) => {
  const result = run(command, args, { disableLog: true, silentOnError: true });
  if (result.code !== 0) throw new Error(`${what} failed: ${`${result.stderr ?? ''}`.trim().split('\n')[0]}`);
  return result;
};

const archiveBlob = ({ archive, digest, run }) =>
  JSON.parse(runOrThrow(run, 'tar', ['-xOf', archive, blobPath(digest)], `reading ${digest}`).stdout);

/** The image manifest of an OCI archive. */
const archiveManifest = ({ archive, run }) => archiveBlob({ archive, digest: ociArchiveDigest({ archive, run }), run });

/**
 * The layers of the image of an OCI archive and the paths each holds, the files a later layer deletes included.
 * @param {{archive: string, run?: Function, manifest?: object}} params
 * @returns {Array<{digest: string, paths: string[]}>}
 * @memberof ImageBuild
 */
const archiveLayers = ({ archive, run = runCommandSync, manifest = archiveManifest({ archive, run }) }) =>
  manifest.layers.map(({ digest, mediaType = '' }) => {
    const flag = mediaType.endsWith('+gzip') ? '-z' : mediaType.endsWith('+zstd') ? '--zstd' : '';
    const listed = runOrThrow(
      run,
      'bash',
      ['-o', 'pipefail', '-c', `tar -xOf "$1" "$2" | tar -t ${flag}`, 'layer', archive, blobPath(digest)],
      `listing layer ${digest}`,
    );
    return { digest, paths: `${listed.stdout}`.split('\n').filter(Boolean) };
  });

/**
 * The manifest digest of an OCI archive: the digest every store that loads the archive reports for the image.
 * @param {{archive: string, run?: Function}} params
 * @returns {string} `sha256:<hex>`.
 * @memberof ImageBuild
 */
const ociArchiveDigest = ({ archive, run = runCommandSync }) => {
  const index = JSON.parse(runOrThrow(run, 'tar', ['-xOf', archive, 'index.json'], 'reading index.json').stdout);
  const digest = index.manifests?.[0]?.digest ?? '';
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`${nodePath.basename(archive)} names no manifest digest`);
  return digest;
};

/**
 * Checks the image of an OCI archive from its bytes alone, as a node that did not build it: its configuration, its
 * history and every layer.
 * @param {{archive: string, run?: Function}} params
 * @returns {{digest: string, platform: string, layers: number, problems: string[]}}
 * @memberof ImageBuild
 */
const archiveCheck = ({ archive, run = runCommandSync }) => {
  const digest = ociArchiveDigest({ archive, run });
  const manifest = archiveBlob({ archive, digest, run });
  const config = archiveBlob({ archive, digest: manifest.config.digest, run });
  const layers = archiveLayers({ archive, run, manifest });
  return {
    digest,
    platform: `${config.os}/${config.architecture}`,
    layers: layers.length,
    problems: [
      ...configProblems({ Config: config.config, History: config.history }).map(
        ({ where, rule }) => `${where}: ${rule}`,
      ),
      ...layerProblems(layers).map(({ layer, path }) => `${layer.slice(0, 19)} ${path}: forbidden-path`),
    ],
  };
};

/** The source section that holds the published configuration of a deploy. */
const CONFIGURATION_SOURCE = 'workloadConfig';

/**
 * The sources the context of a workload image carries beside the workload source, each at the directory of its name:
 * the release repositories its catalog build names, and for the image of the platform runtime the published
 * configuration its client is built from.
 * @param {{strategy: string, sources?: string[]}} build - The `build` capability of the catalog.
 * @returns {string[]}
 * @memberof ImageBuild
 */
const contextSourcesOf = ({ strategy, sources = [] }) =>
  strategy === 'framework-default' ? [...sources, CONFIGURATION_SOURCE] : sources;

/**
 * Stages the build context of an image from exact sources and refuses it unless it is clean: no forbidden path, no
 * credential, no forbidden Dockerfile instruction, no gitleaks finding.
 * @param {object} params
 * @param {Array<{at: string, repository: string, commit: string, checkout?: string, url?: string}>} params.sources -
 *   `at`: the directory of the context, `.` for its root.
 * @param {string} [params.dockerfile] - The Dockerfile to copy into the context; the source root holds one otherwise.
 * @param {Object<string, string>} [params.files] - Generated files of the context: path and text.
 * @param {string} params.work - An empty work directory; the context is `<work>/context`.
 * @param {string} params.scanConfig - The gitleaks rules of the platform: a source never names its own.
 * @param {Function} [params.scan]
 * @returns {Promise<{context: string, materials: object[], dockerfileText: string, scan: object, lockfiles: object[]}>}
 * @memberof ImageBuild
 */
const stageBuildContext = async ({ sources, dockerfile = '', files = {}, work, scanConfig, scan = gitleaksScan }) => {
  const context = nodePath.join(work, 'context');
  if (sources[0].at !== '.') fs.mkdirpSync(context);
  const materials = sources.map(({ at, ...source }) => ({
    at,
    ...materializeSource({ ...source, target: at === '.' ? context : nodePath.join(context, at) }),
  }));
  for (const [path, text] of Object.entries(files)) fs.outputFileSync(nodePath.join(context, path), text);
  if (dockerfile) fs.copyFileSync(dockerfile, nodePath.join(context, 'Dockerfile'));
  const dockerfileText = fs.readFileSync(nodePath.join(context, 'Dockerfile'), 'utf8');
  const scanned = await scan(context, { report: nodePath.join(work, 'gitleaks.json'), config: scanConfig });
  const problems = [
    ...dockerfileProblems(dockerfileText).map((rule) => `Dockerfile: ${rule}`),
    ...contextProblems(context).map(({ path, rule }) => `${path}: ${rule}`),
    ...(scanned.findings ? [`${scanned.findings} gitleaks findings`] : []),
  ];
  if (problems.length) throw new Error(`The build context is not clean: ${problems.slice(0, 20).join('; ')}`);
  return { context, materials, dockerfileText, scan: scanned, lockfiles: lockfileDependencies(context) };
};

/**
 * Checks a locally built image before any other node gets it: its configuration, history and every layer. Leaves its
 * OCI archive in the work directory ({@link IMAGE_ARCHIVE}) and its SBOM paths in `<work>/rootfs`.
 * @param {{reference: string, work: string, run?: Function}} params
 * @returns {{layers: number, rootfs: string, archive: string}}
 * @throws {Error} When the image is not clean.
 * @memberof ImageBuild
 */
const inspectBuiltImage = ({ reference, work, run = runCommandSync }) => {
  const saved = saveBuiltImage({ reference, work, run });
  const { layers, problems } = archiveCheck({ archive: saved.archive, run });
  if (problems.length) throw new Error(`The image ${reference} is not clean: ${problems.slice(0, 20).join('; ')}`);
  return { layers, ...saved };
};

/**
 * Saves a built image as an OCI archive in the work directory ({@link IMAGE_ARCHIVE}) and its SBOM paths in
 * `<work>/rootfs`, for a node that checks the archive itself ({@link archiveCheck}).
 * @param {{reference: string, work: string, run?: Function}} params
 * @returns {{rootfs: string, archive: string}}
 * @memberof ImageBuild
 */
const saveBuiltImage = ({ reference, work, run = runCommandSync }) => {
  const archive = nodePath.join(work, IMAGE_ARCHIVE);
  runOrThrow(run, 'podman', ['save', '--format', 'oci-archive', '-o', archive, reference], `podman save ${reference}`);
  return { rootfs: exportSbomPaths({ reference, target: nodePath.join(work, 'rootfs'), run }), archive };
};

/** The local digest of a base image, or '' when root Podman does not hold it. */
const baseImageDigest = (image, run = runCommandSync) => {
  const { code, stdout } = run('podman', ['image', 'inspect', '--format', '{{.Digest}}', image], {
    disableLog: true,
    silentOnError: true,
  });
  return code === 0 ? `${stdout}`.trim().replace(/^sha256:/, '') : '';
};

/**
 * What the build node knows of one built image: its SBOM and scan documents, bound to its digest, the digest of each
 * base image it names, and the Podman that built it.
 * @param {object} params
 * @param {string} params.repository
 * @param {string} params.digest - `sha256:<hex>`.
 * @param {{layers: number, rootfs: string}} params.inspection - The layer count and the SBOM paths of the image.
 * @param {object} params.staged - {@link stageBuildContext} output.
 * @param {Function} [params.run]
 * @returns {{documents: {'sbom.cdx.json': object, 'scan.json': object}, baseImages: object[], podman: string}}
 * @memberof ImageBuild
 */
const imageInventory = ({ repository, digest, inspection, staged, run = runCommandSync }) => {
  const subject = { name: repository, digest };
  return {
    documents: {
      'sbom.cdx.json': sbomOf({ rootfs: inspection.rootfs, subject, run }),
      'scan.json': {
        subject,
        context: {
          problems: 0,
          gitleaks: staged.scan,
          excluded: staged.materials.flatMap(({ at, excluded }) => excluded.map((path) => `${at}/${path}`)),
        },
        image: { layers: inspection.layers, problems: 0 },
      },
    },
    baseImages: baseImagesOf(staged.dockerfileText)
      .filter((image) => !image.includes('$'))
      .map((image) => ({ uri: `oci://${image}`, digest: { sha256: baseImageDigest(image, run) } })),
    podman: `${run('podman', ['--version'], { disableLog: true, silentOnError: true }).stdout}`.trim(),
  };
};

/**
 * Stores the SBOM, scan and provenance of one built image, bound to its digest, and returns their references.
 * @param {object} params
 * @param {string} params.repository
 * @param {string} params.digest - `sha256:<hex>`.
 * @param {{documents: object, baseImages: object[], podman: string}} params.inventory - {@link imageInventory}.
 * @param {Array<{at: string, repository: string, commit: string, tree: string}>} params.materials - The sources of
 *   the context.
 * @param {object[]} params.lockfiles - The lockfiles of the context ({@link lockfileDependencies}).
 * @param {object} params.externalParameters
 * @param {{repository: string, commit: string}} params.controlPlane - The source of the staged CLI package.
 * @param {{invocationId: string, startedOn: string, finishedOn: string}} params.metadata
 * @param {string} params.version - The version of the CLI that builds.
 * @param {string} [params.network]
 * @param {string} [params.builderNode] - The node that built the image.
 * @returns {{baseImages: object[], builder: object, sbom: object, scan: object, provenance: object}}
 * @memberof ImageBuild
 */
const recordImageEvidence = ({
  repository,
  digest,
  inventory,
  materials,
  lockfiles,
  externalParameters,
  controlPlane,
  metadata,
  version,
  network = 'host',
  builderNode = os.hostname(),
}) => {
  const subject = { name: repository, digest };
  const evidence = storeImageEvidence({ repository, digest, documents: inventory.documents });
  const builder = {
    id: `https://underpost.net/builder/node/${builderNode}`,
    version: { underpost: version, podman: inventory.podman },
  };
  const provenance = storeImageEvidence({
    repository,
    digest,
    documents: {
      'provenance.intoto.json': provenanceOf({
        subject,
        externalParameters,
        dependencies: [
          ...materials.map(({ at, repository: source, commit, tree }) => ({
            name: at,
            uri: `git+https://github.com/${source}@${commit}`,
            digest: { gitCommit: commit, gitTree: tree },
          })),
          {
            name: 'underpost-cli',
            uri: `git+https://github.com/${controlPlane.repository}@${controlPlane.commit}#packages/underpost-cli`,
            digest: { gitCommit: controlPlane.commit },
          },
          ...inventory.baseImages,
          ...lockfiles,
        ],
        builder,
        metadata,
        byproducts: Object.entries(evidence).map(([name, { sha256: value }]) => ({ name, digest: { sha256: value } })),
        network,
      }),
    },
  });
  return {
    baseImages: inventory.baseImages,
    builder,
    sbom: { format: 'CycloneDX 1.5', ...evidence['sbom.cdx.json'] },
    scan: evidence['scan.json'],
    provenance: { format: 'in-toto v1, SLSA provenance v1', ...provenance['provenance.intoto.json'] },
  };
};

/**
 * Extracts the SBOM paths of a built image ({@link SBOM_PATHS}) into a directory, from a container that never starts.
 * @param {{reference: string, target: string, run?: Function}} params
 * @returns {string} The directory.
 * @memberof ImageBuild
 */
const exportSbomPaths = ({ reference, target, run = runCommandSync }) => {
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
        'mkdir -p "$2" && podman export "$1" | tar -x -C "$2" --wildcards "${@:3}"',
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
  fs.mkdirpSync(target);
  return target;
};

export {
  BUILD_LIMITATIONS,
  BUILD_TYPE,
  CONFIGURATION_SOURCE,
  FORBIDDEN_INSTRUCTIONS,
  IMAGE_ARCHIVE,
  archiveCheck,
  archiveLayers,
  baseImagesOf,
  buildInputProblems,
  configProblems,
  contextProblems,
  contextSourcesOf,
  dockerfileProblems,
  exportSbomPaths,
  filesUnder,
  forbiddenPath,
  imageInventory,
  inspectBuiltImage,
  layerProblems,
  lockfileDependencies,
  materializeSource,
  ociArchiveDigest,
  provenanceOf,
  recordImageEvidence,
  saveBuiltImage,
  sbomOf,
  stageBuildContext,
  storeImageEvidence,
};
