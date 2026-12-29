// The game checkouts carry a projection of the engine: its deploy library, the deploy scripts of the project, its
// Dockerfiles and its CD and image workflows. `cyberia release build` writes it. A checkout that differs holds a
// stale copy: build it again.

import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import nodePath from 'node:path';

const PROJECTS = ['cyberia-server', 'cyberia-client'];

const filesOf = (root) =>
  fs
    .readdirSync(root, { recursive: true })
    .filter((name) => fs.statSync(nodePath.join(root, name)).isFile())
    .sort();

describe.each(PROJECTS)('the projection of the engine in %s', (project) => {
  // The checkout is a separate repository: a clone of the engine alone has none.
  const carried = fs.existsSync(`${project}/deploy`) ? it : it.skip;
  const pairs = [
    ['deploy/lib', `${project}/deploy/lib`],
    [`deploy/${project}`, `${project}/deploy/${project}`],
  ];

  carried('holds each deploy script of the engine, and no other', () => {
    for (const [source, copy] of pairs) expect(filesOf(copy), copy).toEqual(filesOf(source));
    expect(fs.readdirSync(`${project}/deploy`).sort()).toEqual([project, 'lib'].sort());
  });

  carried('holds each file with the text of the engine', () => {
    const differs = [];
    for (const [source, copy] of pairs)
      for (const name of filesOf(source))
        if (!fs.readFileSync(nodePath.join(source, name)).equals(fs.readFileSync(nodePath.join(copy, name))))
          differs.push(nodePath.join(copy, name));
    for (const name of [`${project}.cd.yml`, `docker-image.${project}.ci.yml`, `docker-image.${project}.dev.ci.yml`]) {
      const workflow = `.github/workflows/${name}`;
      if (!fs.readFileSync(workflow).equals(fs.readFileSync(`${project}/${workflow}`)))
        differs.push(`${project}/${workflow}`);
    }
    for (const dockerfile of ['Dockerfile', 'Dockerfile.dev'])
      if (!fs.readFileSync(`src/runtime/${project}/${dockerfile}`).equals(fs.readFileSync(`${project}/${dockerfile}`)))
        differs.push(`${project}/${dockerfile}`);
    expect(differs).toEqual([]);
  });

  carried('names no node in a development manifest: a Kind cluster has no production node', () => {
    const manifests = `${project}/manifests/deployments`;
    const pinned = fs
      .readdirSync(manifests)
      .filter((name) => name.endsWith('-development'))
      .filter((name) => /nodeAffinity/.test(fs.readFileSync(`${manifests}/${name}/deployment.yaml`, 'utf8')));
    expect(pinned).toEqual([]);
  });
});
