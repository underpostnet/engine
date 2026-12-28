/**
 * Prepares the content of the static image from the `sites/` directory of its build context: the directory each route
 * serves, and the Caddy server of each route.
 * @module src/projects/static/image/sync-sites.js
 * @namespace StaticSites
 */

import fs from 'node:fs';
import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';

/** Where the image holds the served directories. */
const SITES_ROOT = '/srv/sites';

/** Where the image holds the built clients: the public tree of every workload, which the platform reads its pages from. */
const CLIENTS_ROOT = '/home/dd/engine/public';

/** Whether a served tree carries a file: a hidden entry stays out, except `.well-known`. */
const servedEntry = (name) => !name.startsWith('.') || name === '.well-known';

/**
 * The Caddy server of one route, on its own port. One `handle` holds the route, so the metrics count a request
 * once. Its matcher stays: Caddy flattens a block with none, and counts each handler inside.
 * @param {{offset: number, host: string, path: string, redirect?: string, client?: string, site?: string,
 *   directory?: string, fallback?: string}} route
 * @returns {string}
 * @memberof StaticSites
 */
const routeServer = ({ offset, host, path, redirect, client, site, directory, fallback }) => {
  const serve = client
    ? [`import client ${nodePath.posix.join(CLIENTS_ROOT, host, path)}`]
    : [
        `import site ${nodePath.posix.join(SITES_ROOT, `${site}`, directory || '.')}`,
        ...(fallback ? [`import fallback ${fallback}`] : []),
      ];
  const body = redirect
    ? [`redir ${redirect}{uri} 301`]
    : path === '/'
      ? serve
      : [`redir ${path} ${path}/ 308`, `handle_path ${path}/* {`, ...serve.map((line) => `\t${line}`), '}'];
  return [
    `# ${host}${path}`,
    `:{$ROUTE_PORT_${offset}} {`,
    '\thandle /* {',
    ...body.map((line) => `\t\t${line}`),
    '\t}',
    '}',
    '',
  ].join('\n');
};

/**
 * The name of the server of one route: the `server` label of its metrics.
 * @param {{offset: number, host: string, path: string}} route
 * @returns {string}
 * @memberof StaticSites
 */
const routeServerName = ({ offset, host, path }) =>
  [`servers :{$ROUTE_PORT_${offset}} {`, `\tname ${host}${path === '/' ? '' : path}`, '}', ''].join('\n');

/**
 * Writes `routes.caddy`, `servers.caddy` and `sites/` of the image. Refuses a route whose directory or fallback file
 * is missing.
 * @param {{from: string, out: string}} params - `from`: the `sites/` directory of the context.
 * @returns {object[]} The routes.
 * @memberof StaticSites
 */
const syncSites = ({ from, out }) => {
  const routes = JSON.parse(fs.readFileSync(nodePath.join(from, 'routes.json'), 'utf8'));
  fs.mkdirSync(nodePath.join(out, 'sites'), { recursive: true });
  for (const { host, path, site, directory = '', fallback } of routes.filter((route) => route.site)) {
    const source = nodePath.join(from, site, directory);
    for (const needed of [source, ...(fallback ? [nodePath.join(source, fallback)] : [])])
      if (!fs.existsSync(needed)) throw new Error(`${host}${path}: ${nodePath.relative(from, needed)} does not exist`);
    fs.cpSync(source, nodePath.join(out, 'sites', site, directory), {
      recursive: true,
      filter: (entry) => entry === source || servedEntry(nodePath.basename(entry)),
    });
  }
  fs.writeFileSync(nodePath.join(out, 'routes.caddy'), routes.map(routeServer).join('\n'));
  fs.writeFileSync(nodePath.join(out, 'servers.caddy'), routes.map(routeServerName).join(''));
  return routes;
};

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [from, out] = process.argv.slice(2);
  for (const { host, path, redirect, client, site } of syncSites({ from, out }))
    console.log(`${host}${path} -> ${redirect ?? client ?? site}`);
}

export { routeServer, routeServerName, syncSites };
