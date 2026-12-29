// The request a public CD sends, against a stand-in of ssh. The log of a runner is public: it holds the result, the
// request id and the release id, and no word the host or ssh wrote.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';

const CLIENT = nodePath.resolve('packages/underpost-cli/bin/request.js');
const FAILURE =
  /^::error::The control node made no release plan of dd-core \([^()]*\)\. Its journal holds the reason\.\n$/;

let directory;

/** A stand-in of ssh that answers the status, then the plan as `mode` says. */
const standIn = (fingerprint) => `#!${process.execPath}
const fs = require('node:fs');
const line = fs.readFileSync(0, 'utf8').split('\\n')[0];
const mode = fs.readFileSync(${JSON.stringify(nodePath.join(directory, 'mode'))}, 'utf8');
if (mode === 'down') {
  console.error('ssh: connect to host private-host port 22: refused');
  process.exit(255);
}
if (JSON.parse(line).action === 'status') {
  console.log(JSON.stringify({
    protocol: 1, nodeId: 'private-node', account: 'private-user', uid: 1001, catalog: 'c',
    policy: { revision: 1, digest: 'd' },
    binding: { principalId: 'service:cd-engine-core', credentialId: 'c1', fingerprint: ${JSON.stringify(fingerprint)} },
  }));
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(nodePath.join(directory, 'sent'))}, line);
if (mode === 'refuse') {
  console.error('denied on private-host');
  process.exit(7);
}
console.log('plan on private-host\\n' + (mode === 'mute' ? '' : 'rel-20261228T101112131Z-abc123 waits'));
`;

const request = (mode, more = []) => {
  fs.writeFileSync(nodePath.join(directory, 'mode'), mode);
  const file = (name) => nodePath.join(directory, name);
  const args = ['--host', 'private-host', '--user', 'private-user', '--key', file('key')];
  return spawnSync(
    process.execPath,
    [CLIENT, ...args, '--known-hosts', file('key.pub'), '--deploy-id', 'dd-core', '--branch', 'main', ...more],
    { encoding: 'utf8', env: { ...process.env, PATH: `${directory}:${process.env.PATH}` } },
  );
};

beforeEach(() => {
  directory = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-plan-request-'));
  const key = nodePath.join(directory, 'key');
  spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
  const [fingerprint] = /SHA256:\S+/.exec(spawnSync('ssh-keygen', ['-lf', key], { encoding: 'utf8' }).stdout);
  fs.writeFileSync(nodePath.join(directory, 'ssh'), standIn(fingerprint), { mode: 0o755 });
});
afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

describe('the release plan request of a CD', () => {
  it('sends one plan of its deployment, and prints the release id only', () => {
    const { status, stdout, stderr } = request('plan');
    expect({ status, stderr }).toEqual({ status: 0, stderr: '' });
    expect(stdout).toMatch(
      /^Planned rel-20261228T101112131Z-abc123 of dd-core \(request [0-9a-f-]{36}\)\. It waits for the approval of the operator\.\n$/,
    );
    const { action, args } = JSON.parse(fs.readFileSync(nodePath.join(directory, 'sent'), 'utf8'));
    expect(action).toBe('private-release');
    expect(args).toMatchObject({
      stage: 'plan',
      deployId: 'dd-core',
      branch: 'main',
      buildNode: 'auto',
      signature: '',
    });
  });

  it.each(['down', 'refuse', 'mute'])('fails with no word of the host when the host is %s', (mode) => {
    const { status, stdout, stderr } = request(mode);
    expect({ status, stdout }).toEqual({ status: 1, stdout: '' });
    expect(stderr).toMatch(FAILURE);
    expect(stderr).not.toMatch(/private-(host|user|node)/);
  });

  it('sends nothing for a branch that is no release channel, and takes no other option', () => {
    const { status, stderr } = request('plan', ['--branch', '../main']);
    expect(status).toBe(1);
    expect(stderr).toMatch(FAILURE);
    expect(fs.existsSync(nodePath.join(directory, 'sent'))).toBe(false);
    expect(request('plan', ['--action', 'cli']).status).not.toBe(0);
  });
});
