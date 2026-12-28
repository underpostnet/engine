'use strict';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  CORE_INSTALL_SCRIPT,
  INSTALL_MARK,
} from '../../../../packages/underpost-cli/src/server/release/core-environment.js';

// Real Git and the real script in a scratch directory. The npm of the test records each install and writes a small tree.
const SCRIPT = nodePath.join(import.meta.dirname, '../../../..', CORE_INSTALL_SCRIPT);

const NPM = `#!/bin/bash
if [ "$1" = --version ]; then echo 11.0.0; exit; fi
echo "$PWD $*" >> "$NPM_LOG"
mkdir -p node_modules/.bin packages/tool/node_modules/dep
echo partial > node_modules/dep.js
[ -z "\${NPM_FAILS:-}" ] || exit 1
[ -z "\${NPM_KILLED:-}" ] || kill -KILL $PPID
cat package-lock.json > node_modules/dep.js
test -f packages/tool/bin.js && ln -s ../../packages/tool/bin.js node_modules/.bin/tool
cp package-lock.json node_modules/.package-lock.json
`;

describe('the npm packages of an engine checkout install one time', () => {
  let scratch;
  let root;
  let log;

  const run = ({ args = [root], ...env } = {}) =>
    spawnSync('bash', [SCRIPT, ...args], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${nodePath.join(scratch, 'bin')}:${process.env.PATH}`, NPM_LOG: log, ...env },
    });
  const installs = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
  const at = (...path) => nodePath.join(root, ...path);
  const work = () => at('.git/underpost-core-install');
  const lockfile = (text, checkout = root) => fs.outputFileSync(nodePath.join(checkout, 'package-lock.json'), text);

  const sources = (checkout) => {
    fs.outputJsonSync(nodePath.join(checkout, 'package.json'), { name: 'engine', workspaces: ['packages/tool'] });
    fs.outputJsonSync(nodePath.join(checkout, 'packages/tool/package.json'), { name: 'tool' });
    fs.outputFileSync(nodePath.join(checkout, 'packages/tool/bin.js'), '');
    lockfile('one', checkout);
  };

  beforeAll(() => {
    scratch = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-core-install-')));
    fs.outputFileSync(nodePath.join(scratch, 'bin/npm'), NPM, { mode: 0o755 });
  });
  afterAll(() => fs.removeSync(scratch));

  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(scratch, 'engine-'));
    log = `${root}.log`;
    sources(root);
    fs.outputFileSync(at('volume/pod/data'), 'kept');
    fs.outputFileSync(at('.gitignore'), 'node_modules\nvolume\n');
    for (const args of [
      ['init', '-q'],
      ['add', '-A'],
    ])
      spawnSync('git', args, { cwd: root });
  });

  it('installs beside the checkout, and a second run of the same inputs installs nothing', () => {
    const first = run();
    expect(first.status, first.stderr).toBe(0);
    expect(installs()).toEqual([`${work()}/stage ci --no-audit --no-fund --no-update-notifier`]);
    expect(fs.realpathSync(at('node_modules/.bin/tool'))).toBe(at('packages/tool/bin.js'));
    expect(fs.existsSync(at('packages/tool/node_modules/dep'))).toBe(true);
    expect(fs.existsSync(work())).toBe(false);
    expect(run().stderr).toMatch(/the npm packages of .* are installed/);
    expect(installs()).toHaveLength(1);
    expect(fs.readFileSync(at('volume/pod/data'), 'utf8')).toBe('kept');
  });

  it('installs again for another lockfile, or a tree that npm changed after the install', () => {
    run();
    lockfile('two');
    expect(run().status).toBe(0);
    expect(fs.readFileSync(at('node_modules/dep.js'), 'utf8')).toBe('two');
    fs.writeFileSync(at('node_modules/.package-lock.json'), 'changed by hand');
    run();
    expect(installs()).toHaveLength(3);
  });

  it('keeps the packages in use when an install fails or is killed, and the next run removes its rest', () => {
    run();
    lockfile('two');
    for (const interrupted of [{ NPM_FAILS: '1' }, { NPM_KILLED: '1' }]) {
      expect(run(interrupted).status).not.toBe(0);
      expect(fs.readFileSync(at('node_modules/dep.js'), 'utf8')).toBe('one');
      expect(fs.existsSync(at(INSTALL_MARK))).toBe(true);
      expect(fs.existsSync(nodePath.join(work(), 'stage'))).toBe(true);
    }
    expect(run().status).toBe(0);
    expect(fs.readFileSync(at('node_modules/dep.js'), 'utf8')).toBe('two');
    expect(fs.existsSync(work())).toBe(false);
  });

  it('takes no tree without its mark: a partial install and a swap that stopped install again', () => {
    fs.outputFileSync(at('node_modules/dep.js'), 'partial');
    fs.outputFileSync(at('node_modules/.package-lock.json'), 'one');
    expect(run().status).toBe(0);
    expect(fs.readFileSync(at('node_modules/dep.js'), 'utf8')).toBe('one');
    fs.removeSync(at(INSTALL_MARK));
    fs.outputFileSync(nodePath.join(work(), 'previous/1/old'), '');
    expect(run().status).toBe(0);
    expect(installs()).toHaveLength(2);
    expect(fs.existsSync(work())).toBe(false);
  });

  it('links the tree of the checkout into a staged checkout of the same inputs, and installs there for others', () => {
    run();
    const stage = nodePath.join(scratch, 'stage');
    for (const [text, count] of [
      ['one', 1],
      ['two', 2],
    ]) {
      fs.removeSync(stage);
      sources(stage);
      lockfile(text, stage);
      const { status, stderr } = run({ args: [root, stage] });
      expect(status, stderr).toBe(0);
      expect(installs()).toHaveLength(count);
      expect(fs.readFileSync(nodePath.join(stage, 'node_modules/dep.js'), 'utf8')).toBe(text);
      expect(fs.existsSync(nodePath.join(stage, INSTALL_MARK))).toBe(true);
      const inode = (checkout) => fs.statSync(nodePath.join(checkout, 'node_modules/dep.js')).ino;
      expect(inode(stage) === inode(root)).toBe(text === 'one');
    }
    expect(fs.readFileSync(at('node_modules/dep.js'), 'utf8')).toBe('one');
  });
});
