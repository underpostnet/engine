/**
 * The import edges between the owners of the canonical checkout: each workspace package, each product of a catalog
 * and the application. One esbuild metafile resolves every module; an edge is one import that crosses two owners.
 * @module packages/underpost-cli/src/server/release/import-edges.js
 * @namespace ImportEdges
 */

import fs from 'fs-extra';
import nodePath from 'node:path';
import { builtinModules } from 'node:module';
import { NON_LITERAL_IMPORT, importMetafileFactory } from '../build/package.js';
import { TEMPLATE_ALLOWLIST } from './application-template.js';
import { PACKAGE_PROJECTIONS, specifierOf, workspaceExportsFactory } from './package-projection.js';

/** The format of the inventory. */
const IMPORT_EDGES_SCHEMA_VERSION = 1;

/** The modules of the inventory, relative to the root. */
const IMPORT_EDGE_SOURCES = Object.freeze([
  'bin/*.js',
  'src/**/*.js',
  'test/**/*.js',
  'packages/*/{bin,src,test}/**/*.js',
]);

const KINDS = Object.freeze({
  'import-statement': 'static',
  'require-call': 'require',
  'dynamic-import': 'dynamic',
  'require-resolve': 'require',
});

/** The directories whose entries are ids: an entry of a product is its suffix, or starts with `<suffix>-`. */
const ID_DIRECTORIES = Object.freeze([
  'src/api',
  'src/client',
  'src/client/components',
  'src/client/public',
  'src/client/services',
  'src/runtime',
  'src/ws',
]);

/** The id of a directory entry: a client entry point `CyberiaPortal.index.js` is `cyberia-portal`. */
const entryIdOf = (entry) =>
  entry
    .replace(/\.index\.js$/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase();

/**
 * The owners of the checkout, most specific path first: each workspace package, each product, the application (the
 * paths of the application template) and the engine, which owns every other module: the tooling of the integration
 * checkout. A product owns `src/projects/<suffix>/`, the `templatePaths` of its catalog and the entries of its suffix
 * in the id directories.
 * @param {{root: string, catalogs?: Array<object>}} params - The product catalogs carry their `deployId`.
 * @returns {Array<{owner: string, role: string, package: string, paths: string[]}>}
 * @memberof ImportEdges
 */
const importOwnersFactory = ({ root, catalogs = [] }) => [
  ...PACKAGE_PROJECTIONS.map(({ id, role, name, path }) => ({ owner: id, role, package: name, paths: [path] })),
  ...catalogs.map(({ deployId, packageName, templatePaths = [] }) => {
    const suffix = deployId.slice('dd-'.length);
    const entries = ID_DIRECTORIES.flatMap((directory) =>
      fs.existsSync(nodePath.join(root, directory))
        ? fs
            .readdirSync(nodePath.join(root, directory))
            .filter((entry) => entryIdOf(entry) === suffix || entryIdOf(entry).startsWith(`${suffix}-`))
            .map((entry) => `${directory}/${entry}`)
        : [],
    );
    return {
      owner: suffix,
      role: suffix,
      package: packageName || deployId,
      paths: [
        `src/projects/${suffix}`,
        ...templatePaths.map((path) => path.replace(/^\/+|\/+$/g, '')),
        ...entries.sort(),
      ],
    };
  }),
  {
    owner: 'application',
    role: 'application',
    package: '',
    paths: TEMPLATE_ALLOWLIST.map((path) => path.replace(/\/+$/, '')),
  },
  { owner: 'engine', role: 'engine', package: '', paths: [''] },
];

/** The owner of a module: the one with the longest path that holds it. */
const ownerOfFactory = (owners) => {
  const table = owners
    .flatMap((owner) => owner.paths.map((path) => ({ path, owner })))
    .sort((a, b) => b.path.length - a.path.length);
  return (file) => table.find(({ path }) => !path || file === path || file.startsWith(`${path}/`)).owner;
};

/** `test` for a test module, `build` for a client module the Builder bundles, `runtime` otherwise. */
const phaseOf = (file) =>
  /^(?:packages\/[^/]+\/)?test\//.test(file) ? 'test' : file.startsWith('src/client/') ? 'build' : 'runtime';

/**
 * The policy of one edge between two owners. Another owner reaches a workspace through an exported subpath of Runtime
 * or Builder only: Core exports no public module, and Runtime and Builder import no other workspace. No workspace
 * imports a product, the application or the engine; no product imports another product or the engine. A product
 * imports application modules because its package carries the application. The engine is no package: its tooling
 * imports what it builds. A test may import what it tests.
 * @returns {{classification: string, forbidden: boolean}}
 */
const edgePolicy = ({ from, to, phase, bare, exported }) => {
  if (phase === 'test') return { classification: 'test-import', forbidden: false };
  if (from.owner === 'engine') return { classification: 'integration-import', forbidden: false };
  const workspace = (owner) => PACKAGE_PROJECTIONS.some(({ id }) => id === owner.owner);
  if (workspace(to)) {
    if (!bare) return { classification: 'relative-cross-package', forbidden: true };
    if (!exported) return { classification: 'private-subpath', forbidden: true };
    if (to.role === 'core') return { classification: 'private-core-import', forbidden: true };
    if (workspace(from) && from.role !== 'core') return { classification: 'workspace-to-workspace', forbidden: true };
    return { classification: 'public-package-import', forbidden: false };
  }
  const kindOf = (owner) => (['application', 'engine'].includes(owner.owner) ? owner.owner : 'product');
  if (workspace(from)) return { classification: `workspace-to-${kindOf(to)}`, forbidden: true };
  if (to.owner === 'application') return { classification: 'application-module', forbidden: false };
  if (from.owner === 'application') return { classification: `application-to-${kindOf(to)}`, forbidden: true };
  return { classification: `product-to-${kindOf(to)}`, forbidden: true };
};

/**
 * The import edges between the owners of a checkout, with their direction, phase, kind and policy, the modules that
 * compute an import, and the modules of other owners each product reaches.
 * @param {{root: string, catalogs?: Array<object>}} params
 * @returns {Promise<object>}
 * @memberof ImportEdges
 */
const importEdgeInventoryFactory = async ({ root, catalogs = [] }) => {
  const owners = importOwnersFactory({ root, catalogs });
  const ownerOf = ownerOfFactory(owners);
  const workspaces = workspaceExportsFactory(root);
  const { inputs } = await importMetafileFactory({ root, entryPoints: [...IMPORT_EDGE_SOURCES] });
  const modules = Object.keys(inputs).sort();
  const edges = [];
  const graph = new Map();
  const seen = new Set();
  for (const fromFile of modules) {
    const from = ownerOf(fromFile);
    const phase = phaseOf(fromFile);
    graph.set(fromFile, []);
    for (const { path, kind, external, original } of inputs[fromFile].imports) {
      let resolvedFile = external ? '' : path;
      let exported = true;
      const bare = external && !path.startsWith('.') && !nodePath.isAbsolute(path);
      if (bare) {
        const { name, subpath } = specifierOf(path);
        if (builtinModules.includes(name) || !workspaces[name]) continue;
        resolvedFile = workspaces[name][subpath] ?? '';
        exported = Boolean(resolvedFile);
      }
      if (!resolvedFile && exported) continue;
      if (resolvedFile) graph.get(fromFile).push(resolvedFile);
      const to = ownerOf(
        exported ? resolvedFile : PACKAGE_PROJECTIONS.find((p) => p.name === specifierOf(path).name).path,
      );
      if (to.owner === from.owner) continue;
      const importKind = KINDS[kind] ?? kind;
      const key = `${fromFile}\0${resolvedFile || path}\0${importKind}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({
        fromOwner: from.owner,
        fromPackage: from.package,
        fromFile,
        toOwner: to.owner,
        toPackage: to.package,
        specifier: original ?? path,
        resolvedFile,
        direction: `${from.role}-to-${to.role}`,
        phase,
        importKind,
        ...edgePolicy({ from, to, phase, bare, exported }),
      });
    }
  }
  const computedPattern = new RegExp(NON_LITERAL_IMPORT.source);
  const computed = modules
    .filter((file) => computedPattern.test(fs.readFileSync(nodePath.join(root, file), 'utf8')))
    .map((file) => {
      const owner = ownerOf(file);
      const declared = catalogs.map(({ computedImports = {} }) => computedImports[file]).find(Boolean) ?? '';
      return { file, owner: owner.owner, role: owner.role, phase: phaseOf(file), declared };
    });
  return {
    schemaVersion: IMPORT_EDGES_SCHEMA_VERSION,
    owners,
    modules: modules.length,
    edges,
    computed,
    totals: importEdgeTotals(edges),
    transitive: transitiveReach({ owners, ownerOf, graph, modules }),
  };
};

/** Edge counts by direction, then by phase and by classification. */
const importEdgeTotals = (edges) => {
  const totals = {};
  for (const { direction, phase, classification, forbidden } of edges) {
    const entry = (totals[direction] ??= { edges: 0, forbidden: 0, phases: {}, classifications: {} });
    entry.edges += 1;
    if (forbidden) entry.forbidden += 1;
    entry.phases[phase] = (entry.phases[phase] ?? 0) + 1;
    entry.classifications[classification] = (entry.classifications[classification] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(totals).sort(([a], [b]) => a.localeCompare(b)));
};

/**
 * The modules of other owners each product reaches from its runtime modules, through any module: what its package
 * needs beyond its own files. Test modules are not followed.
 */
const transitiveReach = ({ owners, ownerOf, graph, modules }) =>
  Object.fromEntries(
    owners
      .filter(
        ({ owner }) =>
          !['application', 'engine'].includes(owner) && !PACKAGE_PROJECTIONS.some(({ id }) => id === owner),
      )
      .map(({ owner }) => {
        const reached = new Set();
        const pending = modules.filter((file) => ownerOf(file).owner === owner && phaseOf(file) !== 'test');
        while (pending.length > 0) {
          const file = pending.pop();
          if (reached.has(file)) continue;
          reached.add(file);
          for (const next of graph.get(file) ?? []) if (phaseOf(next) !== 'test') pending.push(next);
        }
        const byOwner = {};
        for (const file of reached) {
          const target = ownerOf(file).owner;
          if (target !== owner) byOwner[target] = (byOwner[target] ?? 0) + 1;
        }
        return [owner, Object.fromEntries(Object.entries(byOwner).sort(([a], [b]) => a.localeCompare(b)))];
      }),
  );

export { IMPORT_EDGES_SCHEMA_VERSION, IMPORT_EDGE_SOURCES, importEdgeInventoryFactory, importOwnersFactory };
