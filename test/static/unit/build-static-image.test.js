// The build context of the public static image: the default application, adapted to an image that serves files only.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import conf from '../../../underpost.config.js';
import { defaultContext, staticServerOf } from '../../../bin/build.static-image.js';

let scratch;
beforeEach(() => {
  scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-static-'));
});
afterEach(() => fs.rmSync(scratch, { recursive: true, force: true }));

describe('the build context of underpost/static', () => {
  it('keeps the client of a host, and redirects a host with none', () => {
    expect(staticServerOf(conf.server)).toEqual({
      'default.net': { '/': { client: 'default' } },
      'www.default.net': { '/': { redirect: 'https://default.net' } },
    });
  });

  it('holds the committed engine, the Dockerfile and one entry for each route', () => {
    const root = nodePath.join(scratch, 'engine');
    const image = 'src/projects/static/image/Dockerfile';
    fs.mkdirSync(nodePath.join(root, nodePath.dirname(image)), { recursive: true });
    fs.copyFileSync(image, nodePath.join(root, image));
    const git = (...args) =>
      childProcess.execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.test', ...args], {
        cwd: root,
      });
    git('init', '-q');
    git('add', '.');
    git('commit', '-q', '-m', 'fixture');
    fs.writeFileSync(nodePath.join(root, 'uncommitted'), '');

    const out = nodePath.join(scratch, 'context');
    expect(defaultContext({ out, conf, root })).toContain('sites/routes.json');
    expect(JSON.parse(fs.readFileSync(nodePath.join(out, 'sites/routes.json'), 'utf8'))).toHaveLength(2);
    expect(fs.existsSync(nodePath.join(out, 'Dockerfile'))).toBe(true);
    expect(fs.existsSync(nodePath.join(out, 'engine', image))).toBe(true);
    expect(fs.existsSync(nodePath.join(out, 'engine/uncommitted'))).toBe(false);
  });
});
