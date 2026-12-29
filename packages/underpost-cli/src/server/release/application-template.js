/**
 * The application template: a versioned archive of the base application, addressed by its digest. `pack` writes it
 * from a workspace by an allowlist, with a manifest of its own; `unpack` checks the digest and writes the template into
 * an empty directory, with a record of where the project came from. The template is no CLI package and no runtime
 * dependency: an application depends on `@underpostnet/runtime` and builds with `@underpostnet/pwa-builder`.
 * @module packages/underpost-cli/src/server/release/application-template.js
 * @namespace ApplicationTemplate
 */

import crypto from 'node:crypto';
import fs from 'fs-extra';
import nodePath from 'node:path';
import os from 'node:os';
import { runGit } from '@underpostnet/runtime/git';
import { runCommandSync } from '@underpostnet/runtime/process';
import { distPackagesFactory, importMetafileFactory, importReachFactory } from '../build/package.js';
import { validateTemplatePath } from '../runtime/conf.js';
import { loadWorkspaceModule } from '../runtime/workspace-contract.js';
import { packageChannelFactory, resolveLockfile } from './package-channel.js';

/** The schema of a generated project: what the record of a project says it follows. */
const PROJECT_SCHEMA = 1;

/** The format of the template manifest. */
const TEMPLATE_MANIFEST_SCHEMA = 1;

/** The record a generated project keeps at its root. */
const TEMPLATE_RECORD = 'underpost.template.json';

/** The paths of a workspace the template may hold, before the base template filter. */
const TEMPLATE_ALLOWLIST = Object.freeze([
  'src/api/',
  'src/client/',
  'src/db/',
  'src/mailer/',
  'src/ws/',
  'src/runtime/express/',
  'src/server.js',
  'underpost.config.js',
  'tsconfig.docs.json',
  'typedoc.json',
]);

/** What the template never holds: secrets, private trees, dependencies, deploy image locks, other products. */
const TEMPLATE_EXCLUDED =
  /(^|\/)(\.env[^/]*|engine-private|\.underpost|node_modules)(\/|$)|^src\/runtime\/express\/image\//;

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

const stop = (message) => Object.assign(new Error(`[template] ${message}`), { expected: true });

/**
 * The files of a workspace the template holds: committed or untracked and not ignored, in the allowlist, kept by the
 * base template filter or restored by the catalog of the base template, and none that the template excludes.
 * @param {string} root - The workspace.
 * @returns {Promise<string[]>} Sorted paths, relative to the root.
 * @memberof ApplicationTemplate
 */
const templateFilesOf = async (root) => {
  const { TEMPLATE_RESTORE_PATHS } = await loadWorkspaceModule('catalog', { root });
  const restored = new Set(TEMPLATE_RESTORE_PATHS.map((path) => nodePath.posix.normalize(path)));
  return runGit(['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...TEMPLATE_ALLOWLIST], {
    cwd: root,
  })
    .stdout.split('\0')
    .filter(
      (file) =>
        file &&
        fs.existsSync(nodePath.join(root, file)) &&
        fs.statSync(nodePath.join(root, file)).isFile() &&
        !TEMPLATE_EXCLUDED.test(file) &&
        (validateTemplatePath(file) || restored.has(file)),
    )
    .sort();
};

/**
 * The manifest of a template application: the packages its runtime loads, and as development dependencies the packages
 * its client build bundles or copies, at the versions of the workspace.
 * @param {object} params
 * @param {string} params.root - The workspace.
 * @param {string[]} params.files - {@link templateFilesOf}.
 * @param {string} params.version - The template version.
 * @returns {Promise<object>}
 * @memberof ApplicationTemplate
 */
const templatePackageJson = async ({ root, files, version }) => {
  const workspace = fs.readJsonSync(nodePath.join(root, 'package.json'));
  const versions = { ...workspace.devDependencies, ...workspace.dependencies };
  const reach = async (entries) => {
    if (entries.length === 0) return [];
    const { inputs } = await importMetafileFactory({ root, entryPoints: entries });
    return Object.keys(importReachFactory(inputs, entries, { dynamic: true }).packages);
  };
  const js = files.filter((file) => file.endsWith('.js'));
  const browser = js.filter((file) => /^src\/client\/([^/]+\.index\.js|sw\/)/.test(file));
  const runtime = await reach(js.filter((file) => !file.startsWith('src/client/')));
  const copied = distPackagesFactory({ root, sources: ['underpost.config.js'], declared: Object.keys(versions) });
  const build = [...(await reach(browser)), ...Object.keys(copied)].filter((name) => !runtime.includes(name));
  const pick = (names) =>
    Object.fromEntries(
      names
        .filter((name) => versions[name])
        .sort()
        .map((name) => [name, versions[name]]),
    );
  return {
    name: 'underpost-application',
    version,
    private: true,
    type: 'module',
    scripts: {
      start: 'node src/runtime/express/server.js',
      build: 'pwa-builder build dd-default',
      dev: 'NODE_ENV=development node src/runtime/express/server.js',
    },
    dependencies: pick(runtime),
    devDependencies: { ...pick(build), '@underpostnet/pwa-builder': versions['@underpostnet/pwa-builder'] },
  };
};

/**
 * Writes the template archive of a workspace: `<out>/application-template-<version>.tar.gz`, with sorted entries,
 * no owner and no time, so the same files give the same bytes; and its manifest, `<archive>.json`: version, digest,
 * project schema, the runtime and Builder ranges, the lockfile, and each file with its digest. The template depends on
 * the runtime and the Builder, so its lockfile resolves through the package channel: with no channel it has none.
 * @param {{root: string, out: string, version: string, env?: object}} params
 * @returns {Promise<{archive: string, manifest: object}>}
 * @memberof ApplicationTemplate
 */
const packApplicationTemplate = async ({ root, out, version, env = process.env }) => {
  if (!/^\d+\.\d+\.\d+$/.test(`${version ?? ''}`)) throw stop(`"${version}" is not a template version`);
  const files = await templateFilesOf(root);
  const packageJson = await templatePackageJson({ root, files, version });
  const channel = packageChannelFactory(env);
  const locked = channel.configured ? resolveLockfile({ packageJson, channel, env }) : null;
  const staging = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-template-'));
  try {
    for (const file of files) fs.copySync(nodePath.join(root, file), nodePath.join(staging, file));
    fs.writeFileSync(nodePath.join(staging, 'package.json'), `${JSON.stringify(packageJson, null, 2)}\n`);
    if (locked) fs.writeFileSync(nodePath.join(staging, 'package-lock.json'), locked.text);
    fs.mkdirpSync(out);
    const archive = nodePath.resolve(out, `application-template-${version}.tar.gz`);
    runCommandSync('tar', [
      '--sort=name',
      '--mtime=@0',
      '--owner=0',
      '--group=0',
      '--numeric-owner',
      '--mode=u+rwX,go+rX,go-w',
      '--format=ustar',
      '--use-compress-program=gzip -n',
      '-C',
      staging,
      '-cf',
      archive,
      '.',
    ]);
    const entries = [...files, 'package.json', ...(locked ? ['package-lock.json'] : [])].sort();
    const manifest = {
      schema: TEMPLATE_MANIFEST_SCHEMA,
      name: packageJson.name,
      version,
      digest: `sha256:${sha256(fs.readFileSync(archive))}`,
      projectSchema: PROJECT_SCHEMA,
      runtime: packageJson.dependencies['@underpostnet/runtime'] ?? '',
      builder: packageJson.devDependencies['@underpostnet/pwa-builder'] ?? '',
      lockfile: locked ? { registry: channel.registry, sha256: sha256(locked.text) } : null,
      files: entries.map((path) => ({ path, sha256: sha256(fs.readFileSync(nodePath.join(staging, path))) })),
    };
    fs.writeFileSync(`${archive}.json`, `${JSON.stringify(manifest, null, 2)}\n`);
    return { archive, manifest };
  } finally {
    fs.removeSync(staging);
  }
};

/**
 * Writes a template into a new project: the destination is absent or empty, the archive digest is the one pinned,
 * and the project records the template version, its digest, the Builder range and its schema. Nothing of the CLI
 * installation is copied.
 * @param {object} params
 * @param {string} params.archive - The template archive; a URL is fetched first.
 * @param {string} params.destination - The project directory.
 * @param {string} [params.digest] - `sha256:<hex>`; the manifest beside a local archive otherwise.
 * @returns {Promise<{destination: string, record: object}>}
 * @throws {Error} On a non-empty destination, an archive with no pinned digest, or a digest mismatch.
 * @memberof ApplicationTemplate
 */
const unpackApplicationTemplate = async ({ archive, destination, digest = '' }) => {
  const target = nodePath.resolve(destination);
  if (fs.existsSync(target) && fs.readdirSync(target).length > 0)
    throw stop(`${target} is not empty: a new project goes into an empty directory`);
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-template-fetch-'));
  try {
    let file = archive;
    let manifest = null;
    if (/^https?:\/\//.test(archive)) {
      const response = await fetch(archive);
      if (!response.ok) throw stop(`${archive} answered ${response.status}`);
      file = nodePath.join(scratch, 'template.tar.gz');
      fs.writeFileSync(file, Buffer.from(await response.arrayBuffer()));
    } else if (fs.existsSync(`${archive}.json`)) manifest = fs.readJsonSync(`${archive}.json`);
    const pinned = digest || manifest?.digest || '';
    if (!/^sha256:[0-9a-f]{64}$/.test(pinned)) throw stop(`${archive} has no pinned digest: pass --template-digest`);
    const actual = `sha256:${sha256(fs.readFileSync(file))}`;
    if (actual !== pinned) throw stop(`${archive} is ${actual}, not the pinned ${pinned}`);
    fs.mkdirpSync(target);
    runCommandSync('tar', ['--no-same-owner', '-xzf', file, '-C', target]);
    const packageJson = fs.readJsonSync(nodePath.join(target, 'package.json'));
    const record = {
      projectSchema: manifest?.projectSchema ?? PROJECT_SCHEMA,
      template: { name: packageJson.name, version: packageJson.version, digest: actual },
      builder: packageJson.devDependencies?.['@underpostnet/pwa-builder'] ?? '',
      runtime: packageJson.dependencies?.['@underpostnet/runtime'] ?? '',
    };
    fs.writeFileSync(nodePath.join(target, TEMPLATE_RECORD), `${JSON.stringify(record, null, 2)}\n`);
    return { destination: target, record };
  } finally {
    fs.removeSync(scratch);
  }
};

/**
 * Installs the dependencies of an application from its own lockfile with `npm ci`: the development dependencies
 * too, which build the client, unless `omitDev` asks for the runtime ones only.
 * @param {{root?: string, omitDev?: boolean}} [params] - The application root.
 * @returns {void}
 * @throws {Error} When the application has no manifest or no lockfile, or the lockfile does not match it.
 * @memberof ApplicationTemplate
 */
const installApplication = ({ root = process.cwd(), omitDev = false } = {}) => {
  for (const name of ['package.json', 'package-lock.json'])
    if (!fs.existsSync(nodePath.join(root, name)))
      throw stop(`${nodePath.join(root, name)} does not exist: an install reads the lockfile of the application`);
  const manifest = fs.readJsonSync(nodePath.join(root, 'package.json'));
  const lock = fs.readJsonSync(nodePath.join(root, 'package-lock.json'));
  const declared = { ...manifest.dependencies, ...manifest.devDependencies };
  const locked = { ...lock.packages?.['']?.dependencies, ...lock.packages?.['']?.devDependencies };
  if (JSON.stringify(Object.entries(declared).sort()) !== JSON.stringify(Object.entries(locked).sort()))
    throw stop('package-lock.json does not match package.json: run npm install and commit the lockfile');
  runCommandSync('npm', ['ci', omitDev ? '--omit=dev' : '--include=dev', '--no-audit', '--no-fund'], { cwd: root });
};

export {
  PROJECT_SCHEMA,
  TEMPLATE_ALLOWLIST,
  TEMPLATE_RECORD,
  installApplication,
  packApplicationTemplate,
  templateFilesOf,
  unpackApplicationTemplate,
};
