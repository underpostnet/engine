// The game checkouts carry a projection of the engine: its deploy library, the deploy scripts of the project and its CD
// workflow. `cyberia release build` writes it. A checkout that differs holds a stale copy: build it again.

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
    const workflow = `.github/workflows/${project}.cd.yml`;
    if (!fs.readFileSync(workflow).equals(fs.readFileSync(`${project}/${workflow}`)))
      differs.push(`${project}/${workflow}`);
    expect(differs).toEqual([]);
  });
});
