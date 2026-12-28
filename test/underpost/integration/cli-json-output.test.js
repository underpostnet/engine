import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { expect } from 'chai';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const CLI = nodePath.join(ROOT, 'bin/index.js');

/** Runs the CLI from the workspace: its exit status, stdout and stderr. */
const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 240000 });

/** Stdout of a JSON command: exactly one document, no ANSI code, no log line. */
const jsonDocument = (stdout) => {
  expect(stdout).to.not.include('\u001b');
  expect(stdout.trim().startsWith('{')).to.equal(true);
  return JSON.parse(stdout);
};

describe('CLI --json output', () => {
  let scratch;
  beforeAll(() => {
    scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-json-output-'));
  });
  afterAll(() => fs.removeSync(scratch));

  it('package --export --json: one JSON document on stdout, the command log on stderr', () => {
    const { status, stdout, stderr } = cli(
      'package',
      '--export',
      'underpost-runtime',
      '--out',
      nodePath.join(scratch, 'export'),
      '--json',
    );
    expect(status, stderr).to.equal(0);
    expect(jsonDocument(stdout).packages.map(({ name }) => name)).to.include('@underpostnet/runtime');
    expect(stderr).to.include('run:');
  }, 240000);

  it('package --application-template --json: one JSON document on stdout', () => {
    const { status, stdout, stderr } = cli(
      'package',
      '--application-template',
      nodePath.join(scratch, 'template'),
      '--json',
    );
    expect(status, stderr).to.equal(0);
    expect(jsonDocument(stdout).digest).to.match(/^sha256:[0-9a-f]{64}$/);
  }, 240000);

  it('a refusal exits non-zero, keeps stdout empty and explains itself on stderr', () => {
    const { status, stdout, stderr } = cli(
      'package',
      '--export',
      'unknown',
      '--out',
      nodePath.join(scratch, 'refused'),
      '--json',
    );
    expect(status).to.not.equal(0);
    expect(stdout).to.equal('');
    expect(stderr).to.include('Unknown package projection "unknown"');
  });
});

// A refusal of `run` reads no cluster: the checkout holds one deployment and no cluster configuration.
describe('run --json output', () => {
  let checkout;
  const run = (...args) =>
    spawnSync(process.execPath, [CLI, 'run', ...args], { cwd: checkout, encoding: 'utf8', timeout: 240000 });

  beforeAll(() => {
    checkout = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-run-json-'));
    fs.outputJsonSync(nodePath.join(checkout, 'engine-private/conf/dd-shop/conf.server.json'), {});
  });
  afterAll(() => fs.removeSync(checkout));

  it('a refusal of the contract exits 3, keeps stdout empty and explains itself on stderr', () => {
    const { status, stdout, stderr } = run(
      ...['deploy-state', '--deploy-id', 'dd-shop', '--env', 'development', '--json', '--replicas', '2'],
    );
    expect(status, stderr).to.equal(3);
    expect(stdout).to.equal('');
    expect(stderr).to.include('deploy-state takes no --replicas');
  }, 240000);

  it('a deployment the configuration does not hold exits 3 with an empty stdout', () => {
    const { status, stdout, stderr } = run(
      'deploy-state',
      '--deploy-id',
      'dd-absent',
      '--env',
      'development',
      '--json',
    );
    expect(status, stderr).to.equal(3);
    expect(stdout).to.equal('');
    expect(stderr).to.include('dd-absent is not a deployment of this configuration');
  }, 240000);
});
