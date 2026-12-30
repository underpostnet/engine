'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import { execFileSync } from 'node:child_process';
import nodePath from 'node:path';
import os from 'node:os';
import { evidenceStampFactory } from '../../../packages/underpost-cli/src/server/build/evidence.js';

describe('evidence stamp', () => {
  let root;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-evidence-')));
    const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
    git('init', '-q', '-b', 'main');
    git(
      '-c',
      'user.name=fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'x',
    );
  });

  afterEach(() => fs.removeSync(root));

  const lock = (packages) =>
    fs.outputJsonSync(nodePath.join(root, 'package-lock.json'), { packages: { '': {}, ...packages } });

  it('names the commit, the toolchain, the identity and the state of node_modules', () => {
    const stamp = evidenceStampFactory({ root });
    expect(stamp.commit).to.match(/^[0-9a-f]{40}$/);
    expect(stamp).to.include({
      dirtyPaths: 0,
      node: process.version,
      arch: process.arch,
      nodeModules: 'not installed',
    });
    expect(new Date(stamp.generatedAt).toISOString()).to.equal(stamp.generatedAt);
    expect(stamp.identity).to.include({ uid: os.userInfo().uid });
  });

  it('compares the top-level packages with the lockfile, optional packages aside', () => {
    lock({
      'node_modules/a': { version: '1.0.0' },
      'node_modules/@s/b': { version: '1.0.0' },
      'node_modules/@esbuild/other-os': { version: '1.0.0', optional: true },
    });
    for (const name of ['a', '@s/b']) fs.mkdirpSync(nodePath.join(root, 'node_modules', name));
    expect(evidenceStampFactory({ root }).nodeModules).to.equal('matches lockfile');
    fs.mkdirpSync(nodePath.join(root, 'node_modules/stray'));
    fs.removeSync(nodePath.join(root, 'node_modules/a'));
    expect(evidenceStampFactory({ root }).nodeModules).to.equal(
      'reused: 1 top-level packages not in the lockfile, 1 missing',
    );
  });
});
