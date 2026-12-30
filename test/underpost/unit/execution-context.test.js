import { expect } from 'chai';
import fs from 'fs-extra';
import { execFileSync } from 'node:child_process';
import nodePath from 'node:path';
import os from 'node:os';
import {
  CLI_ROOT,
  discoverWorkspaceRoot,
  executionContextFactory,
  isWorkspaceRoot,
  resourceRootFactory,
} from '../../../packages/underpost-cli/src/server/runtime/environment.js';
import { storageScopeFactory } from '@underpostnet/runtime/storage';

describe('execution context', () => {
  let scratch;
  let workspace;
  let other;

  /** A workspace root: package.json and one marker. */
  const workspaceAt = (dir, marker = 'engine-private/') => {
    fs.outputJsonSync(nodePath.join(dir, 'package.json'), { name: nodePath.basename(dir) });
    if (marker.endsWith('/')) fs.mkdirpSync(nodePath.join(dir, marker));
    else fs.outputFileSync(nodePath.join(dir, marker), 'export default {};\n');
    return dir;
  };

  beforeEach(() => {
    scratch = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-context-')));
    workspace = workspaceAt(nodePath.join(scratch, 'engine'));
    other = workspaceAt(nodePath.join(scratch, 'template'), 'underpost.config.js');
    fs.mkdirpSync(nodePath.join(workspace, 'src/cli'));
  });

  afterEach(() => fs.removeSync(scratch));

  const context = (params) => executionContextFactory({ shellValue: '', storeValue: '', ...params });

  it('marks a package with private configuration or a conf manifest as a workspace', () => {
    expect(isWorkspaceRoot(workspace)).to.equal(true);
    expect(isWorkspaceRoot(other)).to.equal(true);
    expect(isWorkspaceRoot(nodePath.join(workspace, 'src'))).to.equal(false);
    fs.mkdirpSync(nodePath.join(scratch, 'bare/engine-private'));
    expect(isWorkspaceRoot(nodePath.join(scratch, 'bare')), 'no package.json').to.equal(false);
  });

  it('discovers the nearest workspace at or above the caller directory', () => {
    expect(discoverWorkspaceRoot(nodePath.join(workspace, 'src/cli'))).to.equal(workspace);
    expect(discoverWorkspaceRoot(workspace)).to.equal(workspace);
    expect(discoverWorkspaceRoot(scratch)).to.equal('');
    expect(context({ cwd: nodePath.join(workspace, 'src/cli') })).to.include({
      workspaceRoot: workspace,
      workspaceSource: 'discovery',
      callerCwd: nodePath.join(workspace, 'src/cli'),
      cliRoot: CLI_ROOT,
    });
  });

  it('takes the option, then the shell, then discovery, then the host configuration', () => {
    const inside = nodePath.join(workspace, 'src');
    expect(context({ cwd: inside, projectDir: other, shellValue: workspace, storeValue: workspace })).to.include({
      workspaceRoot: other,
      workspaceSource: '--project-dir',
    });
    expect(context({ cwd: inside, shellValue: other, storeValue: workspace })).to.include({
      workspaceRoot: other,
      workspaceSource: 'UNDERPOST_PROJECT_DIR of the shell',
    });
    expect(context({ cwd: inside, storeValue: other })).to.include({
      workspaceRoot: workspace,
      workspaceSource: 'discovery',
    });
    expect(context({ cwd: scratch, storeValue: other })).to.include({
      workspaceRoot: other,
      workspaceSource: 'UNDERPOST_PROJECT_DIR of the host configuration',
    });
    expect(context({ cwd: scratch })).to.include({ workspaceRoot: '', workspaceSource: '' });
  });

  it('resolves a relative named root from the caller directory', () => {
    expect(context({ cwd: scratch, projectDir: './template' }).workspaceRoot).to.equal(other);
    expect(context({ cwd: workspace, projectDir: '../template' }).workspaceRoot).to.equal(other);
  });

  it('refuses a named root that is not a workspace, as an expected error', () => {
    let error;
    try {
      context({ cwd: scratch, projectDir: nodePath.join(workspace, 'src') });
    } catch (caught) {
      error = caught;
    }
    expect(error?.expected).to.equal(true);
    expect(error.message).to.include(`--project-dir names ${nodePath.join(workspace, 'src')}`);
    expect(() => context({ cwd: scratch, storeValue: nodePath.join(scratch, 'gone') })).to.throw(
      /UNDERPOST_PROJECT_DIR of the host configuration names .*gone, which is not an Underpost workspace/,
    );
  });

  it('takes the host configuration root from UNDERPOST_CONFIG_DIR, and the user roots from XDG', () => {
    const configDir = nodePath.join(scratch, 'etc-underpost');
    fs.outputFileSync(nodePath.join(configDir, '.env'), `UNDERPOST_PROJECT_DIR=${other}\n`);
    const saved = Object.fromEntries(
      ['UNDERPOST_CONFIG_DIR', 'XDG_STATE_HOME', 'XDG_DATA_HOME'].map((key) => [key, process.env[key]]),
    );
    Object.assign(process.env, {
      UNDERPOST_CONFIG_DIR: configDir,
      XDG_STATE_HOME: '/srv/state',
      XDG_DATA_HOME: 'relative/is/ignored',
    });
    try {
      expect(executionContextFactory({ cwd: scratch, shellValue: '' })).to.include({
        hostConfigRoot: configDir,
        hostConfigSource: 'UNDERPOST_CONFIG_DIR',
        workspaceRoot: other,
        workspaceSource: 'UNDERPOST_PROJECT_DIR of the host configuration',
        stateRoot: '/srv/state/underpost',
        logRoot: '/srv/state/underpost/logs',
        dataRoot: nodePath.join(storageScopeFactory().home, '.local/share/underpost'),
        tlsRoot: nodePath.join(storageScopeFactory().home, '.local/share/underpost/tls'),
        extensionRoot: nodePath.join(storageScopeFactory().home, '.local/share/underpost/extensions'),
      });
    } finally {
      for (const [key, value] of Object.entries(saved))
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
  });

  it('runs the scripts and manifest templates of this package', () => {
    expect(resourceRootFactory()).to.equal(CLI_ROOT);
    expect(fs.existsSync(nodePath.join(CLI_ROOT, 'bin/index.js'))).to.equal(true);
    expect(fs.existsSync(nodePath.join(CLI_ROOT, 'scripts/ssl.sh'))).to.equal(true);
    expect(fs.existsSync(nodePath.join(CLI_ROOT, 'manifests/mongodb/kustomization.yaml'))).to.equal(true);
  });

  it('enters the workspace once and loads its .env when no host store exists', () => {
    fs.writeFileSync(nodePath.join(workspace, '.env'), 'WORKSPACE_KEY=from-workspace\n');
    const environment = new URL('../../../packages/underpost-cli/src/server/runtime/environment.js', import.meta.url).href;
    const seen = JSON.parse(
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const { enterWorkspace, executionContextFactory, loadCliEnv } = await import(${JSON.stringify(environment)});
          loadCliEnv();
          const context = executionContextFactory();
          enterWorkspace(context);
          process.stdout.write(JSON.stringify({ cwd: process.cwd(), key: process.env.WORKSPACE_KEY ?? '', context }));`,
        ],
        {
          cwd: nodePath.join(workspace, 'src/cli'),
          env: { PATH: process.env.PATH, HOME: scratch, npm_config_prefix: nodePath.join(scratch, 'npm-global') },
          encoding: 'utf8',
        },
      ),
    );
    expect(seen.cwd).to.equal(workspace);
    expect(seen.key).to.equal('from-workspace');
    expect(seen.context).to.include({ workspaceRoot: workspace, workspaceSource: 'discovery' });
  });
});
