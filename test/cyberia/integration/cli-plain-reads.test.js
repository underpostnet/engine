'use strict';

import { expect } from 'chai';
import { spawnSync } from 'node:child_process';
import fs from 'fs-extra';
import os from 'node:os';

// The cyberia command runs its own commands: an underpost command is an underpost command. Spawning the real CLI is
// the only way to observe the two streams apart, and it belongs to this tier because the cyberia CLI boots on the
// native packages the product manifest pins.
describe('the cyberia command and the underpost commands', () => {
  const CYBERIA_CLI = 'bin/cyberia.js';
  const repoRoot = new URL('../../..', import.meta.url);

  it.skipIf(!fs.existsSync(new URL(CYBERIA_CLI, repoRoot)))(
    'refuses an underpost command, prints nothing on stdout and runs nothing of Core',
    () => {
      const { status, stdout, stderr } = spawnSync(
        process.execPath,
        [CYBERIA_CLI, 'host', 'get', '--plain', 'UNDERPOST_TEST_MISSING_KEY'],
        { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
      expect(status).to.not.equal(0);
      expect(stdout).to.equal('');
      expect(stderr).to.include("unknown command 'host': it is an underpost command, run `underpost host`");
      expect(stderr).to.not.include('Rerouting');
    },
    60000,
  );
});

const GUARD = new URL('../support/underpost-guard.cjs', import.meta.url).pathname;

// Each action runs after `underpost auth guard` decided its command line for the deployment of the process.
describe('the authorization of a cyberia command line', () => {
  const cli = new URL('../../../bin/cyberia.js', import.meta.url).pathname;

  it.skipIf(!fs.existsSync(cli))(
    'asks the engine before the action and runs nothing when it denies',
    () => {
      const scratch = fs.mkdtempSync(`${os.tmpdir()}/cyberia-guard-`);
      try {
        const log = `${scratch}/guard.log`;
        const { status, stdout, stderr } = spawnSync(process.execPath, [cli, 'content', 'status'], {
          cwd: scratch,
          encoding: 'utf8',
          env: {
            ...process.env,
            UNDERPOST_BIN: GUARD,
            GUARD_LOG: log,
            GUARD_EXIT: '1',
            DEFAULT_DEPLOY_ID: 'dd-x',
            NODE_ENV: 'development',
          },
          timeout: 50000,
        });
        expect(status).to.not.equal(0);
        expect(`${stdout}${stderr}`).to.not.match(/content artifact/i);
        expect(
          fs
            .readFileSync(log, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line)),
        ).to.deep.equal([
          ['auth', 'guard', 'cyberia', '--deploy-id', 'dd-x', '--env', 'development', '--', 'content', 'status'],
        ]);
      } finally {
        fs.removeSync(scratch);
      }
    },
    60000,
  );
});

// A pod has no env file: its environment arrives from a Secret, and the data commands read it there.
describe('data commands without an env file', () => {
  const cli = new URL('../../../bin/cyberia.js', import.meta.url).pathname;

  it.skipIf(!fs.existsSync(cli)).each([
    ['instance snapshot', 'TEST'],
    ['content object-layer', 'x'],
  ])(
    '%s resolves the deploy from the process environment',
    (command, target) => {
      const pod = fs.mkdtempSync(`${os.tmpdir()}/cyberia-no-env-`);
      try {
        fs.outputJsonSync(`${pod}/engine-private/conf/dd-x/conf.server.json`, {
          h: { '/': { db: { provider: 'mongoose', host: 'mongodb://127.0.0.1:1', name: 'x' } } },
        });
        const { stdout, stderr } = spawnSync(
          process.execPath,
          [cli, ...command.split(' '), target, '--import', '--release', 'r1'],
          {
            cwd: pod,
            encoding: 'utf8',
            env: {
              ...process.env,
              DEFAULT_DEPLOY_ID: 'dd-x',
              DEFAULT_DEPLOY_HOST: 'h',
              DEFAULT_DEPLOY_PATH: '/',
              // An empty global npm root: the host's underpost store `.env` overrides the process env.
              npm_config_prefix: `${pod}/npm-global`,
              UNDERPOST_BIN: GUARD,
            },
            timeout: 50000,
          },
        );
        const output = `${stdout}${stderr}`;
        expect(output).to.not.include('Env file not found');
        // The next check after env resolution: the minimal conf declares no content partition.
        expect(output).to.include('no "content" partition');
      } finally {
        fs.removeSync(pod);
      }
    },
    60000,
  );
});

// cyberia-content is an optional checkout: only a content command resolves it, and then explicitly.
describe('content is resolved by content commands only', () => {
  const cli = new URL('../../../bin/cyberia.js', import.meta.url).pathname;
  const run = (...args) =>
    spawnSync(process.execPath, [cli, ...args], {
      encoding: 'utf8',
      env: { ...process.env, CYBERIA_CONTENT_ROOT: `${os.tmpdir()}/cyberia-content-absent` },
      timeout: 50000,
    });

  it.skipIf(!fs.existsSync(cli))(
    'runs a command that needs no content without the checkout, and fails a content command explicitly',
    () => {
      expect(run('chain', 'status', '--help').status).to.equal(0);
      const status = run('content', 'status');
      expect(status.status).to.not.equal(0);
      expect(`${status.stdout}${status.stderr}`).to.include('No content artifact at');
    },
    120000,
  );
});
