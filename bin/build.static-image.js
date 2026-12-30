#! /usr/bin/env node

/**
 * The build context of the public static image: the default application of `underpost.config.js`, adapted to an image
 * that serves files only. A host keeps its client and loses what needs a server; a host with no client redirects to
 * the first host that has one.
 * @module bin/build.static-image.js
 * @namespace StaticImageContext
 */

import fs from 'node:fs';
import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCommandSync } from '@underpostnet/runtime/process';
import { routeContext, routeRepositoriesOf } from '../packages/underpost-cli/src/server/release/route-repositories.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

/**
 * The static form of a server configuration.
 * @param {object} server - `conf.server.json`: each host with its paths.
 * @returns {object}
 * @memberof StaticImageContext
 */
const staticServerOf = (server) => {
  const main = Object.keys(server).find((host) => server[host]['/']?.client);
  return Object.fromEntries(
    Object.entries(server).map(([host, paths]) => [
      host,
      Object.fromEntries(
        Object.entries(paths).map(([path, { client }]) => [
          path,
          client ? { client } : { redirect: `https://${main}` },
        ]),
      ),
    ]),
  );
};

/**
 * Writes the context: the committed engine, the Dockerfile and the routes with their client configuration.
 * @param {{out: string, conf: {server: object, client: object, ssr: object}, root?: string}} params
 * @returns {string[]} The files of the routes.
 * @memberof StaticImageContext
 */
const defaultContext = ({ out, conf, root = ROOT }) => {
  const { routes } = routeRepositoriesOf({ ...conf, server: staticServerOf(conf.server) });
  const { files } = routeContext({ sites: [], routes });
  fs.mkdirSync(nodePath.join(out, 'engine'), { recursive: true });
  const archive = nodePath.join(out, 'engine.tar');
  runCommandSync('git', ['archive', `--output=${archive}`, 'HEAD'], { cwd: root, disableLog: true });
  runCommandSync('tar', ['-xf', archive, '-C', nodePath.join(out, 'engine')], { disableLog: true });
  fs.rmSync(archive);
  fs.copyFileSync(nodePath.join(root, 'src/projects/static/image/Dockerfile'), nodePath.join(out, 'Dockerfile'));
  for (const [path, text] of Object.entries(files)) {
    fs.mkdirSync(nodePath.dirname(nodePath.join(out, path)), { recursive: true });
    fs.writeFileSync(nodePath.join(out, path), text);
  }
  return Object.keys(files);
};

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { default: conf } = await import('../underpost.config.js');
  console.log(defaultContext({ out: nodePath.resolve(process.argv[2]), conf }).join('\n'));
}

export { defaultContext, staticServerOf };
