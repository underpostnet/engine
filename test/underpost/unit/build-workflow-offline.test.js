'use strict';

import { expect } from 'chai';
import { execFileSync } from 'node:child_process';
import fs from 'fs-extra';
import {
  EXECUTION_PROFILE_ENV_KEY,
  withExecutionProfile,
} from '../../../packages/underpost-cli/src/server/build/execution.js';
import { runCommand, shellExec } from '../../../packages/underpost-cli/src/server/runtime/process.js';
import Underpost from '../../../packages/underpost-cli/src/index.js';

const sourceUrl = (relative) => new URL(`../../../${relative}`, import.meta.url);
const readSource = (relative) => fs.readFileSync(sourceUrl(relative), 'utf8');
const hasSource = (relative) => fs.existsSync(sourceUrl(relative));

// A product build strips the CLIs it does not own, so an absent product entrypoint
// is a CLI this tree does not ship, not a failure.
const CYBERIA_CLI = 'bin/cyberia.js';

describe('shellExec enforces the active execution profile', () => {
  const originalProfile = process.env[EXECUTION_PROFILE_ENV_KEY];

  afterEach(() => {
    if (originalProfile === undefined) delete process.env[EXECUTION_PROFILE_ENV_KEY];
    else process.env[EXECUTION_PROFILE_ENV_KEY] = originalProfile;
  });

  it('runs local build work under HERMETIC_BUILD', () => {
    withExecutionProfile('HERMETIC_BUILD', () => {
      expect(`${shellExec('echo hermetic', { stdout: true, silent: true, disableLog: true })}`.trim()).to.equal(
        'hermetic',
      );
    });
  });

  it('elides a cluster write and reports success rather than throwing', () => {
    withExecutionProfile('HERMETIC_BUILD', () => {
      // The gate must not look like a failure: the manifest build calls this on a box with
      // no apiserver, and a throw here is exactly the breakage the profile exists to remove.
      const result = shellExec('kubectl delete secret underpost-config -n default --ignore-not-found');
      expect(result.code).to.equal(0);
      expect(result.stderr).to.equal('');
    });
  });

  it('answers an elided cluster read with the empty result callers already handle', () => {
    withExecutionProfile('HERMETIC_BUILD', () => {
      expect(shellExec('kubectl get svc x -n default', { stdout: true })).to.equal('');
      expect(`${shellExec('kubectl get svc x -n default')}`).to.equal('');
    });
  });

  it('marks an elided program run, so a caller tells a skipped read from an empty cluster', async () => {
    await withExecutionProfile('HERMETIC_BUILD', async () => {
      expect(await runCommand('kubectl', ['get', 'services', '--all-namespaces'], { disableLog: true })).to.deep.equal({
        code: 0,
        stdout: '',
        stderr: '',
        elided: true,
      });
      // A manifest build checks endpoints against the placement only, never against "no Services".
      expect(await Underpost.namespace.services({ environment: 'development' })).to.equal(null);
    });
  });

  it('runs the same cluster command under LIVE_CLUSTER', () => {
    withExecutionProfile('LIVE_CLUSTER', () => {
      // Reaches the shell; without a cluster it exits non-zero, which is the live contract.
      const result = shellExec('kubectl get svc definitely-absent -n default', {
        silentOnError: true,
        silent: true,
        disableLog: true,
      });
      expect(result.code).to.not.equal(0);
    });
  });
});

describe('the cluster deployment manifest build runs without a cluster', () => {
  const releaseSource = readSource('packages/underpost-cli/src/cli/release.js');
  const runner = releaseSource.slice(
    releaseSource.indexOf('clusterManifests: () =>'),
    releaseSource.indexOf('@method genericTarget'),
  );

  it('declares HERMETIC_BUILD instead of appending bypass flags', () => {
    expect(runner).to.include(`withExecutionProfile('HERMETIC_BUILD'`);
    expect(runner).to.not.include('--disable-update-underpost-config');
  });

  it('builds only development: a production manifest needs a deployment descriptor', () => {
    const deployCommands = runner.match(/\$\{underpost\} deploy [^`]*/g) ?? [];
    expect(deployCommands).to.have.lengthOf(1);
    expect(runner).to.include('--all development');
    expect(runner).to.not.include('production`');
  });

  it('re-enters this checkout rather than any globally installed underpost', () => {
    // Regression: auto-resolution prefers a global install, which on a root shell runs a
    // different package against this repo's cwd — it failed on a missing dd.routes.
    expect(runner).to.include(`cli('underpost', { local: true })`);
    expect(runner).to.not.match(/\bcli\(\)/);
  });
});

describe('binary resolution is centralized', () => {
  it('leaves no hand-rolled underpost/node-bin branch behind', () => {
    for (const file of [
      'packages/underpost-cli/src/cli/run.js',
      'packages/underpost-cli/src/cli/db.js',
      'packages/underpost-cli/src/cli/monitor.js',
    ]) {
      expect(readSource(file), file).to.not.include(`'node bin' : 'underpost'`);
    }
  });

  it('re-enters the executing package from every multi-stage runner', () => {
    // Regression: `run dev-cluster` resolved to whatever underpost was globally installed.
    // A stale one looked for credential seeds under engine-private/ after this version moved
    // them to engine-private/deploy/, so MongoDB bootstrapped with empty root credentials and
    // died on "not authorized". A re-entrant stage must run the code its parent runs.
    for (const file of ['packages/underpost-cli/src/cli/run.js', 'packages/underpost-cli/src/cli/monitor.js']) {
      const source = readSource(file);
      expect(source, file).to.not.match(/cli\('underpost',\s*\{\s*local:\s*options\.dev/);
      expect(source, file).to.not.match(/\bcli\(\)/);
    }
  });

  it.skipIf(!hasSource(CYBERIA_CLI))('never shells out to a bare global underpost from the cyberia CLI', () => {
    const shelledOut = readSource(CYBERIA_CLI).match(
      /(?<!\$\{cli\(\)\} )\bunderpost (?=clone|pull|push|cmt|run|start|deploy|secret)/g,
    );
    expect(shelledOut, `unresolved underpost invocations: ${shelledOut}`).to.equal(null);
  });

  it('replaces a checkout without depending on what that checkout installed', () => {
    // Regression: the pre-pull clean ran through the global `underpost`, which is linked at
    // the very tree being replaced — a node left without dependencies failed the pull that
    // would have repaired it, and the fresh checkout was then used uninstalled.
    const runner = readSource('packages/underpost-cli/src/server/git/source-pair.js');
    expect(runner).to.not.match(/shellExec\(`underpost /);
    expect(runner).to.include('syncRepository({ path: root');
    expect(runner).to.include('npm install');
  });

  it('exposes the profile as one root-level flag rather than per-command bypasses', () => {
    const cliSource = readSource('packages/underpost-cli/src/cli/index.js');
    expect(cliSource).to.include(`program.option(\n  '--execution-profile <profile>'`);
    expect(cliSource).to.include(`program.hook('preAction'`);
  });
});
