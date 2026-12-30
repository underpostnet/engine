import { expect } from 'chai';
import fs from 'fs-extra';
import { spawnSync } from 'node:child_process';
import nodePath from 'node:path';
import os from 'node:os';

const BIN = new URL('../../../packages/underpost-cli/bin/index.js', import.meta.url).pathname;

describe('CLI workspace resolution from any directory', () => {
  let scratch;
  let workspace;

  beforeEach(() => {
    scratch = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-cli-workspace-')));
    workspace = nodePath.join(scratch, 'engine');
    fs.outputJsonSync(nodePath.join(workspace, 'package.json'), { name: 'engine' });
    fs.mkdirpSync(nodePath.join(workspace, 'engine-private/deploy'));
    fs.mkdirpSync(nodePath.join(workspace, 'src/cli'));
    fs.mkdirpSync(nodePath.join(scratch, 'elsewhere'));
  });

  afterEach(() => fs.removeSync(scratch));

  /** Runs the CLI binary in a directory under an isolated global install. */
  const run = (cwd, args, env = {}) =>
    spawnSync(process.execPath, [BIN, ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 60_000,
      env: { PATH: process.env.PATH, HOME: scratch, npm_config_prefix: nodePath.join(scratch, 'npm-global'), ...env },
    });

  it('discovers the workspace from a directory inside it', () => {
    const result = run(nodePath.join(workspace, 'src/cli'), ['root', '--json']);
    expect(result.status, result.stderr).to.equal(0);
    expect(JSON.parse(result.stdout)).to.include({
      workspaceRoot: workspace,
      workspaceSource: 'discovery',
      callerCwd: nodePath.join(workspace, 'src/cli'),
    });
  });

  it('runs a project command from the workspace that --project-dir or the shell names', () => {
    const missingIdentity = `has no identity in ${workspace}/engine-private/deploy/nodes`;
    const byOption = run(nodePath.join(scratch, 'elsewhere'), [
      'wireguard',
      '--connect-uri',
      '--project-dir',
      '../engine',
    ]);
    expect(byOption.stdout + byOption.stderr).to.include(missingIdentity);
    const byShell = run(nodePath.join(scratch, 'elsewhere'), ['wireguard', '--connect-uri'], {
      UNDERPOST_PROJECT_DIR: workspace,
    });
    expect(byShell.stdout + byShell.stderr).to.include(missingIdentity);
  });

  it('reads the workspace default from the host configuration that --config-dir names', () => {
    const configDir = nodePath.join(scratch, 'etc-underpost');
    fs.outputFileSync(nodePath.join(configDir, '.env'), `UNDERPOST_PROJECT_DIR=${workspace}\n`);
    for (const option of [['--config-dir', configDir], [`--config-dir=${configDir}`]]) {
      const result = run(nodePath.join(scratch, 'elsewhere'), ['root', '--json', ...option]);
      expect(result.status, result.stderr).to.equal(0);
      expect(JSON.parse(result.stdout)).to.include({
        hostConfigRoot: configDir,
        hostConfigSource: 'UNDERPOST_CONFIG_DIR',
        workspaceRoot: workspace,
        workspaceSource: 'UNDERPOST_PROJECT_DIR of the host configuration',
      });
    }
  });

  it('tells the operator how to name the workspace when none resolves', () => {
    const result = run(nodePath.join(scratch, 'elsewhere'), ['wireguard', '--connect-uri']);
    expect(result.status).to.equal(1);
    expect(result.stdout + result.stderr).to.include(
      `${scratch}/elsewhere/engine-private/deploy does not exist. Run the command inside the workspace, pass ` +
        '--project-dir <path>, or set the host default: underpost host set UNDERPOST_PROJECT_DIR <path>',
    );
  });

  it('refuses a --project-dir that is not a workspace with exit code 3', () => {
    const result = run(scratch, ['wireguard', '--connect-uri', '--project-dir', 'elsewhere']);
    expect(result.status).to.equal(3);
    expect(result.stderr).to.include(`--project-dir names ${scratch}/elsewhere, which is not an Underpost workspace`);
  });
});
