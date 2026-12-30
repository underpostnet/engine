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

// A refusal of `run` reads no cluster. The checkout holds one deployment and no policy, so the guard refuses each run
// before its action, on every host; run-callback.test.js checks the refusals of the contract in process.
describe('run --json output', () => {
  let checkout;
  const run = (...args) =>
    spawnSync(process.execPath, [CLI, 'run', ...args], {
      cwd: checkout,
      encoding: 'utf8',
      timeout: 240000,
      // The decision journal of the refusal stays in the checkout, and no global store changes the environment.
      env: {
        ...process.env,
        npm_config_prefix: nodePath.join(checkout, 'npm-global'),
        SUDO_USER: '',
        XDG_CONFIG_HOME: nodePath.join(checkout, 'config'),
        XDG_STATE_HOME: nodePath.join(checkout, 'state'),
      },
    });

  beforeAll(() => {
    checkout = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-run-json-'));
    fs.outputJsonSync(nodePath.join(checkout, 'engine-private/conf/dd-shop/conf.server.json'), {});
  });
  afterAll(() => fs.removeSync(checkout));

  it('a refusal exits 3, keeps stdout empty and explains itself on stderr in one JSON record', () => {
    const { status, stdout, stderr } = run(
      ...['deploy-state', '--deploy-id', 'dd-shop', '--env', 'development', '--json', '--replicas', '2'],
    );
    expect(status, stderr).to.equal(3);
    expect(stdout).to.equal('');
    const records = stderr.split('\n').filter((line) => line.startsWith('{'));
    expect(records).to.have.length(1);
    expect(JSON.parse(records[0])).to.deep.include({ authorization: 'denied', route: 'run' });
    expect(stderr).to.include('[auth] run is not authorized: run.deploy-state');
  }, 240000);
});
