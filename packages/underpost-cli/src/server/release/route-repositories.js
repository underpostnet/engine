/**
 * The repositories the routes of a server configuration serve. A route of `conf.server.json` names its content in one
 * structured entry, `repository: { repo, ref?, path?, fallback? }`, or its `redirect`: the configuration is the only
 * list. With no `ref`, a route serves the default branch. An image whose catalog declares `build.routes: "image"` carries each repository at an exact commit and the
 * route list; its Dockerfile makes the server of both.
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

const REPOSITORY_FIELDS = Object.freeze(['repo', 'ref', 'path', 'fallback']);
const COMMIT = /^[0-9a-f]{40}$/;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9-]*\/[\w.-]+$/;
const REF = /^(?!-)(?!.*\.\.)[\w./-]+$/;
const RELATIVE_PATH = /^(?!.*(^|\/)\.\.?(\/|$))[\w.-]+(\/[\w.-]+)*$/;
const ROUTE_HOST = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;
const ROUTE_PATH = /^\/([\w.-]+(\/[\w.-]+)*)?$/;
const REDIRECT = /^https?:\/\/[a-z0-9.-]+(:\d+)?(\/[\w./-]*)?$/;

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

/**
 * The repositories and the routes of a server configuration. `offset` is the place of a route in the port order of the
 * platform: it listens on the internal port plus its offset.
 * @param {object} server - A server configuration: host, path, entry.
 * @returns {{repositories: Array<{name: string, repository: string, ref?: string}>, routes: Array<{offset: number,
 *   host: string, path: string, redirect?: string, site?: string, directory?: string, fallback?: string}>}}
 * @throws {Error} When a route names no content or two, or an entry is invalid.
 * @memberof RouteRepositories
 */
const routeRepositoriesOf = (server) => {
  const problems = [];
  const repositories = new Map();
  const routes = [];
  const offsets = hostPortsFactory(server, 1);
  for (const [host, paths] of Object.entries(server))
    for (const [path, { repository, redirect }] of Object.entries(paths)) {
      const refuse = (problem) => problems.push(`${host}${path}: ${problem}`);
      const route = { offset: offsets[`${host}${path}`], host, path };
      if (!ROUTE_HOST.test(host) || !ROUTE_PATH.test(path)) refuse('is not a host and a path');
      if (!repository === !redirect) {
        refuse('names one repository or one redirect');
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
 * @param {object} server
 * @param {{describe: (repository: string) => Promise<{defaultBranch: string}>, head?: Function}} options - `describe`
 *   refuses a repository the caller does not accept.
 * @returns {Promise<{sites: Array<{name: string, repository: string, ref: string, commit: string}>, routes: object[]}>}
 * @memberof RouteRepositories
 */
const resolveRouteRepositories = async (server, { describe, head = branchHead }) => {
  const { repositories, routes } = routeRepositoriesOf(server);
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

/**
 * What a staged context carries for the routes of an image: each repository and the route list.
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
  files: { [ROUTES_FILE]: `${JSON.stringify(routes, null, 2)}\n` },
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
  const server = fs.readJsonSync(nodePath.join(root, 'engine-private/conf', deployId, 'conf.server.json'));
  const resolved = await resolveRouteRepositories(server, { describe: (slug) => assertPrivateRepository({ slug }) });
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

export { ROUTES_FILE, resolveRouteRepositories, routeContext, routeImageContext, routeRepositoriesOf };
