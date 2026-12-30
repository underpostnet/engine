'use strict';

import { expect } from 'chai';
import { spawnSync } from 'node:child_process';
import fs from 'fs-extra';
import nodePath from 'node:path';
import os from 'node:os';

const MODULE = new URL('../../../src/server/runtime/conf-reader.js', import.meta.url).href;

// The reader runs in a child process: it resolves the configuration from its working directory.
describe('server configuration replicas', () => {
  let root, file;
  const load = () =>
    spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { loadReplicas } = await import(${JSON.stringify(MODULE)});` +
          `const fs = await import('node:fs');` +
          `const conf = JSON.parse(fs.readFileSync('engine-private/conf/dd-x/conf.server.json', 'utf8'));` +
          `console.log(JSON.stringify(loadReplicas('dd-x', conf)));`,
      ],
      { cwd: root, encoding: 'utf8', env: { ...process.env, NODE_ENV: 'production' } },
    );

  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-replicas-'));
    file = nodePath.join(root, 'engine-private/conf/dd-x/conf.server.json');
  });
  afterEach(() => {
    fs.chmodSync(file, 0o644);
    fs.removeSync(root);
  });

  it('reads a read-only configuration in any format, and writes nothing', () => {
    fs.outputFileSync(file, JSON.stringify({ 'a.test': { '/': { runtime: 'wp' } } }));
    fs.chmodSync(file, 0o444);
    const result = load();
    expect(result.status, result.stderr).to.equal(0);
    expect(JSON.parse(result.stdout)).to.deep.equal({ 'a.test': { '/': { runtime: 'wp' } } });
    expect(fs.readFileSync(file, 'utf8')).to.equal(JSON.stringify({ 'a.test': { '/': { runtime: 'wp' } } }));
  });

  it('writes the file when the order of a single replica changes', () => {
    fs.outputFileSync(file, JSON.stringify({ 'a.test': { '/': { singleReplica: true, replicas: ['/b', '/a'] } } }));
    expect(load().status).to.equal(0);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))['a.test']['/'].replicas).to.deep.equal(['/a', '/b']);
  });
});
