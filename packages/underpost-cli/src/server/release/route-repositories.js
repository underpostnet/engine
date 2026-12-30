/**
 * What the routes of a server configuration serve. A route of `conf.server.json` names its content in one entry,
 * `repository: { repo, ref?, path?, fallback? }`, its `client` or its `redirect`: the configuration is the only list.
 * With no `ref`, a route serves the default branch. An image whose catalog declares `build.routes: "image"` carries
 * each repository at an exact commit, the configuration of each client and the route list; its Dockerfile builds the
 * clients and makes the server of all three.
 * @module packages/underpost-cli/src/server/release/route-repositories.js
 * @namespace RouteRepositories
 */

import fs from 'fs-extra';
import nodePath from 'node:path';
import { branchHead, headRevision, remoteUrlFactory } from '@underpostnet/runtime/git';
import { hostPortsFactory } from '@underpostnet/runtime/http';
import { assertPrivateRepository } from '../github/repository-catalog.js';
import { bulkScratch, removeScratch } from '../runtime/scratch.js';
import { stageBuildContext } from './image-build.js';

/** The directory of the staged context that holds the repositories, and the route list in it. */
const SITES_DIRECTORY = 'sites';
const ROUTES_FILE = `${SITES_DIRECTORY}/routes.json`;

/** The Builder configuration of the clients in the staged context. */
const CLIENT_CONF_DIRECTORY = `${SITES_DIRECTORY}/conf`;

/** The fields of a server entry that a client build reads. */
const CLIENT_FIELDS = Object.freeze(['client', 'apiBaseHost', 'apiBaseProxyPath']);

/** What an image that serves files only cannot run for a client. */
const SERVER_FIELDS = Object.freeze(['apis', 'ws', 'db', 'peer', 'valkey', 'mailer', 'publicRoutes']);

const REPOSITORY_FIELDS = Object.freeze(['repo', 'ref', 'path', 'fallback']);
const COMMIT = /^[0-9a-f]{40}$/;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9-]*\/[\w.-]+$/;
const REF = /^(?!-)(?!.*\.\.)[\w./-]+$/;
const RELATIVE_PATH = /^(?!.*(^|\/)\.\.?(\/|$))[\w.-]+(\/[\w.-]+)*$/;
const ROUTE_HOST = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;
const ROUTE_PATH = /^\/([\w.-]+(\/[\w.-]+)*)?$/;
const REDIRECT = /^https?:\/\/[a-z0-9.-]+(:\d+)?(\/[\w./-]*)?$/;

/**
 * The configuration files of a deploy that its routes read.
 * @param {(name: string) => string} read - The text of one file, e.g. `conf.server.json`.
 * @returns {{server: object, client: object, ssr: object}}
 * @memberof RouteRepositories
 */
const routeConfOf = (read) =>
  Object.fromEntries(['server', 'client', 'ssr'].map((name) => [name, JSON.parse(read(`conf.${name}.json`))]));

/** The longest source name of a plan. */
const SOURCE_NAME_LENGTH = 63;

/** The name of the source of a repository in a plan and in the context: a source name holds no underscore. */
const siteName = (repo) =>
  `site-${repo
    .split('/')[1]
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')}`.slice(0, SOURCE_NAME_LENGTH);

/** The problems of the `repository` entry of one route. */
const repositoryProblems = (repository) => {
  if (!repository || typeof repository !== 'object' || Array.isArray(repository))
    return ['repository is not { repo, ref?, path?, fallback? }'];
  const { repo, ref, path, fallback } = repository;
  return [
    ...Object.keys(repository)
      .filter((field) => !REPOSITORY_FIELDS.includes(field))
      .map((field) => `repository.${field} is not one of ${REPOSITORY_FIELDS.join(', ')}`),
    ...(SLUG.test(`${repo}`) ? [] : ['repository.repo is not owner/name']),
    ...(ref === undefined || REF.test(`${ref}`) ? [] : ['repository.ref is not a branch or a full commit']),
    ...(path === undefined || RELATIVE_PATH.test(`${path}`) ? [] : ['repository.path is not a relative directory']),
    ...(fallback === undefined || RELATIVE_PATH.test(`${fallback}`)
      ? []
      : ['repository.fallback is not a relative file']),
  ];
};

/** The problems of the entry of a client route. */
const clientProblems = (entry, clients) => [
  ...(clients[entry.client] ? [] : [`client ${entry.client} is not in conf.client.json`]),
  ...SERVER_FIELDS.filter((field) => (Array.isArray(entry[field]) ? entry[field].length : entry[field])).map(
    (field) => `the image serves files only, and ${field} needs a server`,
  ),
];

/**
 * The repositories and the routes of a server configuration. `offset` is the place of a route in the port order of the
 * platform: it listens on the internal port plus its offset. The `client` of a route is its whole build configuration.
 * @param {{server: object, client?: object, ssr?: object}} conf - The configuration files of a deploy.
 * @returns {{repositories: Array<{name: string, repository: string, ref?: string}>, routes: Array<{offset: number,
 *   host: string, path: string, redirect?: string, site?: string, directory?: string, fallback?: string,
 *   client?: {name: string, server: object, client: object, ssr: object}}>}}
 * @throws {Error} When a route names no content or two, or an entry is invalid.
 * @memberof RouteRepositories
 */
const routeRepositoriesOf = ({ server, client: clients = {}, ssr = {} }) => {
  const problems = [];
  const repositories = new Map();
  const routes = [];
  const offsets = hostPortsFactory(server, 1);
  for (const [host, paths] of Object.entries(server))
    for (const [path, entry] of Object.entries(paths)) {
      const { repository, redirect, client } = entry;
      const refuse = (problem) => problems.push(`${host}${path}: ${problem}`);
      const route = { offset: offsets[`${host}${path}`], host, path };
      if (!ROUTE_HOST.test(host) || !ROUTE_PATH.test(path)) refuse('is not a host and a path');
      if ([repository, redirect, client].filter(Boolean).length !== 1) {
        refuse('names one repository, one client or one redirect');
        continue;
      }
      if (client) {
        clientProblems(entry, clients).forEach(refuse);
        const fields = CLIENT_FIELDS.filter((field) => entry[field]).map((field) => [field, entry[field]]);
        const conf = { server: Object.fromEntries(fields), client: clients[client], ssr };
        routes.push({ ...route, client: { name: client, ...conf } });
        continue;
      }
      if (redirect) {
        if (!REDIRECT.test(redirect)) refuse('redirect is not an http(s) URL');
        routes.push({ ...route, redirect: redirect.replace(/\/$/, '') });
        continue;
      }
      const found = repositoryProblems(repository);
      found.forEach(refuse);
      if (found.length) continue;
      const { repo, ref, path: directory, fallback } = repository;
      const name = siteName(repo);
      const known = repositories.get(name);
      if (known && (known.repository !== repo || known.ref !== ref))
        refuse(`${repo}@${ref ?? 'default'} and ${known.repository}@${known.ref ?? 'default'} give one source ${name}`);
      repositories.set(name, { name, repository: repo, ...(ref ? { ref } : {}) });
      routes.push({ ...route, site: name, ...(directory ? { directory } : {}), ...(fallback ? { fallback } : {}) });
    }
  if (problems.length) throw new Error(`The server configuration has invalid routes: ${problems.join('; ')}`);
  return { repositories: [...repositories.values()], routes };
};

/**
 * The repositories of a server configuration at exact commits: the head of a branch is read from its remote with the
 * Git access of this host.
 * @param {{server: object, client?: object, ssr?: object}} conf
 * @param {{describe: (repository: string) => Promise<{defaultBranch: string}>, head?: Function}} options - `describe`
 *   refuses a repository the caller does not accept.
 * @returns {Promise<{sites: Array<{name: string, repository: string, ref: string, commit: string}>, routes: object[]}>}
 * @memberof RouteRepositories
 */
const resolveRouteRepositories = async (conf, { describe, head = branchHead }) => {
  const { repositories, routes } = routeRepositoriesOf(conf);
  const sites = [];
  for (const site of repositories) {
    const { defaultBranch } = await describe(site.repository);
    const ref = site.ref ?? defaultBranch;
    const commit = COMMIT.test(ref) ? ref : head(site.repository, ref);
    if (!commit) throw new Error(`${site.repository} has no ${ref} branch`);
    sites.push({ ...site, ref, commit });
  }
  return { sites, routes };
};

/** The Builder configuration of the client routes, by file name: `conf.server.json`, `conf.client.json`, `conf.ssr.json`. */
const clientConfOf = (routes) => {
  const files = { server: {}, client: {}, ssr: {} };
  for (const { host, path, client } of routes) {
    (files.server[host] ??= {})[path] = client.server;
    files.client[client.name] = client.client;
    Object.assign(files.ssr, client.ssr);
  }
  return files;
};

/**
 * What a staged context carries for the routes of an image: each repository, the Builder configuration of the clients
 * and the route list, where a client is its name.
 * @param {{sites: Array<{name: string, repository: string, commit: string}>, routes: object[],
 *   reach: (site: object) => {checkout?: string, url?: string}}} params - `reach`: where the commit of a site is read.
 * @returns {{sources: object[], files: Object<string, string>}}
 * @memberof RouteRepositories
 */
const routeContext = ({ sites, routes, reach }) => ({
  sources: sites.map((site) => ({
    at: `${SITES_DIRECTORY}/${site.name}`,
    repository: site.repository,
    commit: site.commit,
    ...reach(site),
  })),
  files: Object.fromEntries(
    [
      [ROUTES_FILE, routes.map((route) => (route.client ? { ...route, client: route.client.name } : route))],
      ...(routes.some(({ client }) => client)
        ? Object.entries(clientConfOf(routes.filter(({ client }) => client))).map(([name, conf]) => [
            `${CLIENT_CONF_DIRECTORY}/conf.${name}.json`,
            conf,
          ])
        : []),
    ].map(([path, document]) => [path, `${JSON.stringify(document, null, 2)}\n`]),
  ),
});

/**
 * Writes the build context of an image that serves its routes: the commit of this checkout, each repository of the
 * server configuration of the workspace, the route list and `image-manifest.json`.
 * @param {object} params
 * @param {string} params.deployId
 * @param {string} params.dockerfile - From the root.
 * @param {string} params.out - An empty or missing directory.
 * @param {object} params.source - What the manifest records as its source.
 * @param {string} params.root - The engine checkout.
 * @returns {Promise<{out: string, files: number, lockfile: string}>} `files`: the sources of the context.
 * @memberof RouteRepositories
 */
const routeImageContext = async ({ deployId, dockerfile, out, source, root }) => {
  if (fs.existsSync(out) && fs.readdirSync(out).length > 0) throw new Error(`${out} is not empty`);
  const conf = routeConfOf((name) =>
    fs.readFileSync(nodePath.join(root, 'engine-private/conf', deployId, name), 'utf8'),
  );
  const resolved = await resolveRouteRepositories(conf, { describe: (slug) => assertPrivateRepository({ slug }) });
  const served = routeContext({
    ...resolved,
    reach: ({ repository }) => ({ url: remoteUrlFactory(repository) }),
  });
  const work = bulkScratch('image-context');
  try {
    const { context, materials } = await stageBuildContext({
      sources: [{ at: 'engine', repository: 'engine', commit: headRevision(root), checkout: root }, ...served.sources],
      dockerfile: nodePath.join(root, dockerfile),
      files: served.files,
      work,
      scanConfig: nodePath.join(root, '.gitleaks.toml'),
    });
    fs.writeJsonSync(
      nodePath.join(context, 'image-manifest.json'),
      { schemaVersion: 1, deployId, source, sources: materials },
      { spaces: 2 },
    );
    fs.moveSync(context, out, { overwrite: true });
    return { out, files: materials.length, lockfile: '' };
  } finally {
    removeScratch(work);
  }
};

export { ROUTES_FILE, resolveRouteRepositories, routeConfOf, routeContext, routeImageContext, routeRepositoriesOf };
