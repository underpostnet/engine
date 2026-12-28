'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import { execFileSync } from 'node:child_process';
import nodePath from 'node:path';
import os from 'node:os';
import { remediationTransaction } from '../../../../packages/underpost-cli/src/cli/socketsecurity.js';

// The remediation and the audit are stand-ins: the case decides what the pass rewrites and whether the
// audit after it passes the gate. Git runs for real in a scratch repository.
describe('socketsecurity remediation transaction', () => {
  let root;

  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  const read = (file) => fs.readFileSync(nodePath.join(root, file), 'utf8');
  /** A pass that bumps a dependency in both manifests and records one patch. */
  const remediate = async () => {
    fs.writeFileSync(nodePath.join(root, 'package.json'), '{"dependencies":{"a":"2.0.0"}}\n');
    fs.writeFileSync(nodePath.join(root, 'package-lock.json'), '{"lockfileVersion":3,"a":"2.0.0"}\n');
    fs.outputFileSync(nodePath.join(root, '.socket/manifest.json'), '{"patches":{}}\n');
    return { 'npm audit fix': { ok: true } };
  };

  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-remediation-'));
    fs.writeFileSync(nodePath.join(root, 'package.json'), '{"dependencies":{"a":"1.0.0"}}\n');
    fs.writeFileSync(nodePath.join(root, 'package-lock.json'), '{"lockfileVersion":3,"a":"1.0.0"}\n');
    git('init', '-q');
    git('add', '.');
    git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.test', 'commit', '-q', '-m', 'base');
  });

  afterEach(() => fs.removeSync(root));

  it('keeps a remediation the audit after it passes', async () => {
    const audited = [];
    const result = await remediationTransaction({
      root,
      remediate,
      audit: async (remediation) => (audited.push(remediation), { violations: 0 }),
      passes: () => true,
    });
    expect(result).to.deep.include({ kept: true, restored: [] });
    expect(audited).to.deep.equal([{ 'npm audit fix': { ok: true } }]);
    expect(read('package.json')).to.include('2.0.0');
  });

  it('restores every file the pass rewrote when the audit after it fails the gate', async () => {
    const result = await remediationTransaction({
      root,
      remediate,
      audit: async () => ({ violations: 1 }),
      passes: () => false,
    });
    expect(result).to.deep.include({ kept: false, report: { violations: 1 } });
    expect(result.restored).to.deep.equal(['package.json', 'package-lock.json', '.socket/manifest.json']);
    expect(read('package.json')).to.include('1.0.0');
    expect(read('package-lock.json')).to.include('1.0.0');
    expect(fs.existsSync(nodePath.join(root, '.socket/manifest.json'))).to.equal(false);
    expect(git('status', '--porcelain')).to.equal('');
  });

  it('refuses to start over uncommitted changes to a file it rewrites, and runs nothing', async () => {
    fs.writeFileSync(nodePath.join(root, 'package.json'), '{"dependencies":{"a":"1.0.0","local":"1.0.0"}}\n');
    let ran = false;
    let error;
    try {
      await remediationTransaction({
        root,
        remediate: async () => (ran = true),
        audit: async () => ({}),
        passes: () => true,
      });
    } catch (caught) {
      error = caught;
    }
    expect(error?.expected).to.equal(true);
    expect(error.message).to.include('--fix rewrites package.json, which hold uncommitted changes');
    expect(ran).to.equal(false);
    expect(read('package.json')).to.include('"local"');
  });

  it('leaves an unrelated uncommitted change alone', async () => {
    fs.writeFileSync(nodePath.join(root, 'notes.md'), 'work in progress\n');
    const result = await remediationTransaction({ root, remediate, audit: async () => ({}), passes: () => false });
    expect(result.kept).to.equal(false);
    expect(read('notes.md')).to.equal('work in progress\n');
  });
});
