/**
 * The package projections of the canonical engine: the npm workspaces a product repository distributes, each from the
 * directory of its workspace. The engine stays the only source; a projection is a deterministic copy of the
 * workspaces of one repository at one engine revision.
 * @module packages/underpost-cli/src/server/release/package-projection.js
 * @namespace PackageProjection
 */

import crypto from 'node:crypto';
import fs from 'fs-extra';
import nodePath from 'node:path';
import { builtinModules } from 'node:module';
import { NON_LITERAL_IMPORT, importMetafileFactory, importReachFactory, lockDeployManifest } from '../build/package.js';
import { githubSlug, headRevision, remoteUrl, runGit } from '@underpostnet/runtime/git';
import { runCommandSync } from '../runtime/process.js';
import { channelRepository } from '@underpostnet/runtime/repository';
import { packageChannelFactory, resolveLockfile } from './package-channel.js';

/** The format of `export.json`. */
const EXPORT_SCHEMA_VERSION = 2;

/**
 * The workspaces a product repository distributes. `repository` is the public repository, the same for the packages
 * it holds; `path` is the directory of the package in it (`repository.directory`); `role` names the package in an
 * import direction. The channel resolver names the private repository.
 * @constant {ReadonlyArray<{id: string, name: string, path: string, repository: string}>}
 * @memberof PackageProjection
 */
const PACKAGE_PROJECTIONS = Object.freeze([
  Object.freeze({
    id: 'underpost',
    role: 'core',
    name: 'underpost',
    path: 'packages/underpost-cli',
    repository: 'underpostnet/underpost',
    sources: Object.freeze(['packages/underpost-cli/bin/', 'packages/underpost-cli/src/']),
    entryPoints: Object.freeze(['packages/underpost-cli/bin/index.js', 'packages/underpost-cli/src/dev/*.js']),
  }),
  Object.freeze({
    id: 'underpost-runtime',
    role: 'runtime',
    name: '@underpostnet/runtime',
    path: 'packages/underpost-runtime',
    repository: 'underpostnet/underpost',
    sources: Object.freeze(['packages/underpost-runtime/src/']),
    entryPoints: Object.freeze(['packages/underpost-runtime/src/*.js']),
  }),
  Object.freeze({
    id: 'pwa-builder',
    role: 'builder',
    name: '@underpostnet/pwa-builder',
    path: 'packages/pwa-builder',
    repository: 'underpostnet/underpost',
    sources: Object.freeze(['packages/pwa-builder/src/']),
    entryPoints: Object.freeze(['packages/pwa-builder/src/*.js']),
  }),
]);

/** The names of the projected packages. */
const PROJECTED_NAMES = new Set(PACKAGE_PROJECTIONS.map(({ name }) => name));

/** The range of each projected package in a manifest, or in the lockfile entry of one. */
const internalRanges = (manifest) =>
  ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].flatMap((field) =>
    Object.entries(manifest[field] ?? {})
      .filter(([name]) => PROJECTED_NAMES.has(name))
      .map(([name, spec]) => ({ field, name, spec })),
  );

/**
 * The files of the engine a repository of packages carries at its root, beside its workspaces.
 * @constant {Record<string, ReadonlyArray<string>>}
 * @memberof PackageProjection
 */
const REPOSITORY_FILES = Object.freeze({
  'underpostnet/underpost': Object.freeze(['.github/workflows/publish.ci.yml', 'LICENSE']),
});

/**
 * One projection by id.
 * @param {string} id
 * @returns {{id: string, name: string, path: string, repository: string}}
 * @memberof PackageProjection
 */
const packageProjection = (id) => {
  const projection = PACKAGE_PROJECTIONS.find((entry) => entry.id === id);
  if (!projection)
    throw new Error(`Unknown package projection "${id}": use ${PACKAGE_PROJECTIONS.map((p) => p.id).join(' or ')}`);
  return projection;
};

/**
 * The repository a channel pushes a projection to.
 * @param {string} id
 * @param {string} channel
 * @returns {string}
 * @memberof PackageProjection
 */
const projectionRepository = (id, channel) => channelRepository(packageProjection(id).repository, channel);

/** The package name of a bare specifier, and its subpath (`.` or `./<path>`). */
const specifierOf = (specifier) => {
  const parts = specifier.replace(/^node:/, '').split('/');
  const size = specifier.startsWith('@') ? 2 : 1;
  const rest = parts.slice(size).join('/');
  return { name: parts.slice(0, size).join('/'), subpath: rest ? `./${rest}` : '.' };
};

/**
 * The export map of each workspace package: its subpaths and the file each one names, relative to the root.
 * @param {string} root
 * @returns {Record<string, Record<string, string>>}
 * @memberof PackageProjection
 */
const workspaceExportsFactory = (root) =>
  Object.fromEntries(
    PACKAGE_PROJECTIONS.map(({ path }) => [path, nodePath.join(root, path, 'package.json')])
      .filter(([, manifest]) => fs.existsSync(manifest))
      .map(([path, manifest]) => {
        const { name, exports = {} } = fs.readJsonSync(manifest);
        const entries = typeof exports === 'string' ? { '.': exports } : exports;
        return [
          name,
          Object.fromEntries(
            Object.entries(entries).map(([subpath, target]) => [
              subpath,
              nodePath.posix.join(path, `${typeof target === 'string' ? target : (target.import ?? target.default)}`),
            ]),
          ),
        ];
      }),
  );

/**
 * The boundary of a projection: the imports that leave its sources. A relative or absolute import of a file outside
 * them is forbidden, and so is an import of a subpath another workspace package does not export. An import of a
 * public subpath of a package is allowed; Node built-ins are not counted. A computed import resolves at run time: the modules that hold one are
 * listed, for the contract that names what they load. Dynamic imports are followed.
 * @param {{root: string, id: string}} params
 * @returns {Promise<{id: string, modules: number, edges: Array<{from: string, to: string, kind: string}>,
 *   targets: Record<string, number>, packages: Record<string, number>, computed: string[]}>} `edges` and `targets`
 *   are the forbidden imports; `packages` counts the allowed imports by package.
 * @memberof PackageProjection
 */
const projectionBoundaryFactory = async ({ root, id }) => {
  const { sources, entryPoints } = packageProjection(id);
  const inside = (file) =>
    sources.some((source) => file === source || (source.endsWith('/') && file.startsWith(source)));
  const { inputs, entries } = await importMetafileFactory({ root, entryPoints: [...entryPoints] });
  const outside = new Set(Object.keys(inputs).filter((file) => !inside(file)));
  const { files } = importReachFactory(inputs, entries, { dynamic: true, stop: outside });
  const workspaces = workspaceExportsFactory(root);
  const edges = [];
  const packages = {};
  for (const file of [...files].sort())
    for (const { path, kind, external } of inputs[file].imports) {
      if (!external) {
        if (!inside(path)) edges.push({ from: file, to: path, kind });
        continue;
      }
      if (path.startsWith('.') || nodePath.isAbsolute(path)) {
        edges.push({ from: file, to: path, kind });
        continue;
      }
      const { name, subpath } = specifierOf(path);
      if (builtinModules.includes(name)) continue;
      if (workspaces[name] && !workspaces[name][subpath]) edges.push({ from: file, to: path, kind });
      else packages[name] = (packages[name] ?? 0) + 1;
    }
  const targets = {};
  for (const { to } of edges) targets[to] = (targets[to] ?? 0) + 1;
  const computed = new RegExp(NON_LITERAL_IMPORT.source);
  return {
    id,
    modules: files.size,
    edges,
    targets,
    packages: Object.fromEntries(Object.entries(packages).sort(([a], [b]) => a.localeCompare(b))),
    computed: [...files].filter((file) => computed.test(fs.readFileSync(nodePath.join(root, file), 'utf8'))).sort(),
  };
};

const sha256 = (path) => crypto.createHash('sha256').update(fs.readFileSync(path)).digest('hex');

/** Dependency specifiers that only resolve inside the canonical checkout. */
const LOCAL_SPECIFIER = /^(file|link|workspace|portal):/;

/**
 * The problems of the publication contract of a projection: its package manifest names the projection package and
 * repository, has a version, exports, a file allowlist with the README and the license, a Node engine range and a
 * license, depends on registry versions only, and is not private; its README and LICENSE exist.
 * @param {{root: string, id: string}} params
 * @returns {string[]} Empty when the contract holds.
 * @memberof PackageProjection
 */
const projectionContractProblems = ({ root, id }) => {
  const projection = packageProjection(id);
  const directory = nodePath.join(root, projection.path);
  if (!fs.existsSync(nodePath.join(directory, 'package.json'))) return [`${projection.path} has no package.json`];
  const manifest = fs.readJsonSync(nodePath.join(directory, 'package.json'));
  const problems = [];
  if (manifest.name !== projection.name) problems.push(`name is ${manifest.name}, not ${projection.name}`);
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(`${manifest.version}`)) problems.push('no version');
  if (manifest.private) problems.push('private: the projection is published');
  if (!manifest.exports && !manifest.bin) problems.push('no exports and no bin');
  if (!Array.isArray(manifest.files)) problems.push('no files allowlist');
  else
    for (const file of ['README.md', 'LICENSE'])
      if (!manifest.files.includes(file)) problems.push(`files omits ${file}`);
  if (!manifest.engines?.node) problems.push('no Node engine range');
  if (!manifest.license) problems.push('no license');
  const repository = `git+https://github.com/${projection.repository}.git`;
  if (manifest.repository?.url !== repository) problems.push(`repository.url is not ${repository}`);
  if (manifest.repository?.directory !== projection.path)
    problems.push(`repository.directory is not ${projection.path}`);
  for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies'])
    for (const [name, spec] of Object.entries(manifest[field] ?? {}))
      if (LOCAL_SPECIFIER.test(`${spec}`)) problems.push(`${field}.${name} is ${spec}: not a registry version`);
  for (const file of ['README.md', 'LICENSE'])
    if (!fs.existsSync(nodePath.join(directory, file))) problems.push(`${file} does not exist`);
  return problems;
};

/**
 * The problems of the canonical root manifest: it stays private, and no projection is the root.
 * @param {string} root
 * @returns {string[]}
 * @memberof PackageProjection
 */
const rootPublicationProblems = (root) => {
  const manifest = fs.readJsonSync(nodePath.join(root, 'package.json'));
  const problems = [];
  if (manifest.private !== true)
    problems.push(`${manifest.name} is not private: the canonical root is never published`);
  if (PACKAGE_PROJECTIONS.some(({ path }) => !path || path === '.')) problems.push('a projection is the root');
  return problems;
};

/**
 * The problems of the coordinated release set. The version of the root manifest is the release-set version: each
 * projected package carries it, and every manifest of the workspace ranges a projected package as `^<version>`.
 * @param {string} root - The engine checkout.
 * @returns {string[]} Empty when the release set holds.
 * @memberof PackageProjection
 */
const releaseSetProblems = (root) => {
  const read = (path) => fs.readJsonSync(nodePath.join(root, path, 'package.json'));
  const { version } = read('.');
  const range = `^${version}`;
  const problems = [];
  for (const path of ['.', ...PACKAGE_PROJECTIONS.map((projection) => projection.path)]) {
    const manifest = read(path);
    if (path !== '.' && manifest.version !== version)
      problems.push(`${manifest.name} is ${manifest.version}, not the release-set version ${version}`);
    for (const { field, name, spec } of internalRanges(manifest))
      if (spec !== range) problems.push(`${manifest.name} ${field} ${name} is ${spec}, not ${range}`);
  }
  return problems;
};

/**
 * Aligns the coordinated release set with the version of the root manifest: the version of each projected package,
 * every range between them, and the same values in the lockfiles.
 * @param {{root: string, version: string, dryRun?: boolean}} params - `version` is the one the root manifest holds,
 *   or will hold in a dry run.
 * @returns {string[]} The files that change, relative to the root.
 * @throws {Error} When {@link releaseSetProblems} finds a problem after the write.
 * @memberof PackageProjection
 */
const alignReleaseSet = ({ root, version, dryRun = false }) => {
  const paths = PACKAGE_PROJECTIONS.map(({ path }) => path);
  const alignRanges = (entry) => {
    for (const { field, name } of internalRanges(entry)) entry[field][name] = `^${version}`;
  };
  const alignPackage = (entry) => {
    entry.version = version;
    alignRanges(entry);
  };
  const alignments = [
    ['package.json', alignRanges],
    [
      'package-lock.json',
      ({ packages }) => {
        alignRanges(packages['']);
        for (const path of paths) alignPackage(packages[path]);
      },
    ],
    ...paths.flatMap((path) => [
      [`${path}/package.json`, alignPackage],
      [
        `${path}/package-lock.json`,
        (lock) => {
          lock.version = version;
          alignPackage(lock.packages['']);
        },
      ],
    ]),
  ];
  const changed = [];
  for (const [file, align] of alignments) {
    const path = nodePath.join(root, file);
    if (!fs.existsSync(path)) continue;
    const current = fs.readFileSync(path, 'utf8');
    const document = JSON.parse(current);
    align(document);
    const aligned = `${JSON.stringify(document, null, 2)}\n`;
    if (aligned === current) continue;
    changed.push(file);
    if (!dryRun) fs.writeFileSync(path, aligned);
  }
  const problems = dryRun ? [] : releaseSetProblems(root);
  if (problems.length > 0) throw new Error(`[release] the release set is not ${version}: ${problems.join('; ')}`);
  return changed;
};

/**
 * The projections a repository holds: the projection of `id` and every other one of its repository.
 * @param {string} id
 * @returns {Array<object>}
 * @memberof PackageProjection
 */
const repositoryProjections = (id) =>
  PACKAGE_PROJECTIONS.filter(({ repository }) => repository === packageProjection(id).repository);

/**
 * The README of a repository of packages: what each one is and how to install it.
 * @param {{repository: string, manifests: Array<object>}} params
 * @returns {string}
 * @memberof PackageProjection
 */
const repositoryReadme = ({ repository, manifests }) =>
  [
    `# ${repository.split('/')[1]}`,
    '',
    '| Package | Directory | Install | Content |',
    '| --- | --- | --- | --- |',
    ...manifests.map(
      ({ name, description = '', repository: { directory } = {}, bin }) =>
        `| \`${name}\` | \`${directory}\` | \`npm install ${bin ? '-g ' : ''}${name}\` | ${description} |`,
    ),
    '',
    'Each file here is a copy: the source is `underpostnet/engine`, and `export.json` names its commit. Send a change to',
    'that repository.',
    '',
  ].join('\n');

/**
 * Writes the tree of a product repository into a directory outside the checkout: every file of its workspaces
 * (committed, or changed and not ignored) at the directory each one has in the engine, the {@link REPOSITORY_FILES} of
 * the repository, a private root manifest whose workspaces are those directories, their lockfile, a README, its
 * `export.json`, and a Git repository with no remote and no commit. The engine stays the source. Without the run that
 * publishes it, the tree is a preview for review.
 * @param {object} params
 * @param {string} params.root - The engine checkout.
 * @param {string} params.out - An absent or empty directory outside the checkout.
 * @param {string} [params.id] - A projection id: the preview holds its repository.
 * @param {object[]} [params.projections] - The projections of one repository; those of `id` otherwise.
 * @param {string} [params.toolVersion] - The version of the tool that exports.
 * @param {{id: string, url: string}} [params.run] - The workflow run that publishes the tree.
 * @returns {{out: string, files: number, export: object}}
 * @memberof PackageProjection
 */
const exportPackageProjection = ({
  root,
  out,
  id,
  projections = repositoryProjections(id),
  toolVersion = '',
  run = { id: '', url: '' },
}) => {
  const stop = (message) => Object.assign(new Error(`[package] ${message}`), { expected: true });
  const checkout = fs.realpathSync(root);
  const [{ repository }] = projections;
  if (projections.some((projection) => projection.repository !== repository))
    throw stop('a preview holds the projections of one repository');
  for (const { path } of projections)
    if (!fs.existsSync(nodePath.join(checkout, path, 'package.json')))
      throw stop(`${path} is not a workspace: it has no package.json`);
  const target = nodePath.resolve(out);
  let existing = target;
  while (!fs.existsSync(existing)) existing = nodePath.dirname(existing);
  const parent = fs.realpathSync(existing);
  if (parent === checkout || parent.startsWith(`${checkout}${nodePath.sep}`))
    throw stop(`${target} is inside the checkout: a preview goes outside it`);
  if (fs.existsSync(target) && fs.readdirSync(target).length > 0) throw stop(`${target} is not empty`);

  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  const paths = projections.map(({ path }) => path);
  const sources = [...paths, ...(REPOSITORY_FILES[repository] ?? [])];
  const listed = runGit(['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...sources], {
    cwd: checkout,
  })
    .stdout.split('\0')
    .filter((file) => file && fs.existsSync(nodePath.join(checkout, file)));
  const changed = runGit(['status', '--porcelain', '--', ...sources], { cwd: checkout }).stdout.trim() !== '';
  const rootManifest = {
    name: repository.replace('/', '-'),
    private: true,
    workspaces: paths,
    repository: { type: 'git', url: `git+https://github.com/${repository}.git` },
    scripts: { test: 'npm test --workspaces --if-present' },
  };
  for (const file of listed) fs.copySync(nodePath.join(checkout, file), nodePath.join(target, file));
  const manifests = paths.map((path) => fs.readJsonSync(nodePath.join(checkout, path, 'package.json')));
  const generated = {
    '.gitignore': 'node_modules\n',
    'README.md': repositoryReadme({ repository, manifests }),
    'package.json': `${JSON.stringify(rootManifest, null, 2)}\n`,
  };
  for (const [file, text] of Object.entries(generated)) fs.outputFileSync(nodePath.join(target, file), text);
  lockDeployManifest({ manifestPath: nodePath.join(target, 'package.json'), root: checkout });
  const files = [...listed, ...Object.keys(generated), 'package-lock.json']
    .sort()
    .map((file) => ({ path: file, sha256: sha256(nodePath.join(target, file)) }));
  const packages = projections.map(({ path }, index) => {
    const directory = nodePath.join(checkout, path);
    const manifest = manifests[index];
    const [pack] = JSON.parse(
      runCommandSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: directory }).stdout,
    );
    const lockfile = nodePath.join(directory, 'package-lock.json');
    return {
      name: manifest.name,
      version: manifest.version,
      path,
      lockfile: fs.existsSync(lockfile) ? { sha256: sha256(lockfile) } : null,
      tarball: {
        files: pack.files.map(({ path: file }) => file).sort(),
        integrity: pack.integrity,
        shasum: pack.shasum,
      },
    };
  });
  const record = {
    schemaVersion: EXPORT_SCHEMA_VERSION,
    preview: !run.id,
    source: {
      repository: githubSlug(remoteUrl(checkout)) || '',
      commit: headRevision(checkout),
      uncommittedChanges: changed,
      // A preview of uncommitted sources is no exact source release: its identity is the digest of its files.
      identity: changed ? 'local-dirty' : 'exact-commit',
      tree: crypto.createHash('sha256').update(JSON.stringify(files)).digest('hex'),
      paths,
    },
    repository: { public: repository, private: channelRepository(repository, 'private') },
    packages,
    exportTool: { name: 'underpost', version: toolVersion },
    run,
    files,
  };
  fs.outputFileSync(nodePath.join(target, 'export.json'), `${JSON.stringify(record, null, 2)}\n`);
  runGit(['init', '--quiet', '--initial-branch=main', target]);
  runGit(['config', 'underpost.projection', `${repository} at ${record.source.commit}`], { cwd: target });
  return { out: target, files: files.length, export: record };
};

/**
 * Writes the lockfile of a package projection: npm resolves the package manifest alone, in a scratch directory with no
 * install script, as the projection repository resolves it. A projection that depends on another projection resolves
 * through the package channel; the others resolve from the public registry. The lockfile carries no credential.
 * @param {{root: string, id: string, env?: object}} params
 * @returns {{lockfile: string, sha256: string, resolved: number, registry: string}}
 * @throws {Error} When the projection needs the channel and none is configured, or the lockfile is not clean.
 * @memberof PackageProjection
 */
const lockPackageProjection = ({ root, id, env = process.env }) => {
  const workspace = nodePath.join(root, packageProjection(id).path);
  const manifest = fs.readJsonSync(nodePath.join(workspace, 'package.json'));
  const needsChannel = Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies }).some((name) =>
    PROJECTED_NAMES.has(name),
  );
  const channel = needsChannel ? packageChannelFactory(env) : null;
  const { lock, text } = resolveLockfile({ packageJson: manifest, channel, env });
  const lockfile = nodePath.join(workspace, 'package-lock.json');
  fs.writeFileSync(lockfile, text);
  return {
    lockfile: nodePath.relative(root, lockfile),
    sha256: sha256(lockfile),
    resolved: Object.keys(lock.packages ?? {}).filter(Boolean).length,
    registry: channel ? channel.registry : 'https://registry.npmjs.org/',
  };
};

export {
  EXPORT_SCHEMA_VERSION,
  lockPackageProjection,
  PACKAGE_PROJECTIONS,
  REPOSITORY_FILES,
  alignReleaseSet,
  exportPackageProjection,
  packageProjection,
  projectionBoundaryFactory,
  projectionContractProblems,
  projectionRepository,
  repositoryProjections,
  releaseSetProblems,
  rootPublicationProblems,
  specifierOf,
  workspaceExportsFactory,
};
