'use strict';

/**
 * @module start-options.test
 * @description Covers the option contract of `underpost start`: every flag the command
 * registers must be a key the callback receives, since the pod's whole bootstrap is one
 * invocation of it.
 *
 * Uses 'chai' for assertions.
 */

import { expect } from 'chai';
import fs from 'fs-extra';
import shell from 'shelljs';
import { vi } from 'vitest';
import { program } from '../../../packages/underpost-cli/src/cli/index.js';
import Underpost from '../../../packages/underpost-cli/src/index.js';

const startCommand = () => program.commands.find((command) => command.name() === 'start');
const camelCase = (flag) => flag.replace(/^--/, '').replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());

describe('start receives every flag its command registers', () => {
  const source = fs.readFileSync(new URL('../../../packages/underpost-cli/src/server/runtime/start.js', import.meta.url), 'utf8');
  const contract = source.slice(source.indexOf('async callback('), source.indexOf('Underpost.host.load'));
  const buildStart = source.indexOf('async build(');
  const buildContract = source.slice(buildStart, source.indexOf('async run(', buildStart));

  it('names each registered flag in the callback options', () => {
    // A flag the callback contract does not name reaches a default that drops it.
    for (const { long } of startCommand().options) expect(contract, long).to.include(`${camelCase(long)}:`);
  });

  it('gives build its own switch per source it can pull', () => {
    for (const flag of ['--skip-pull-repo-base', '--skip-pull-private-repo'])
      expect(buildContract, flag).to.include(`${camelCase(flag)}:`);
    expect(buildContract).to.include('if (options.skipPullRepoBase !== true) Underpost.start.pullRepoBase(');
    expect(buildContract).to.include('if (options.skipPullPrivateRepo !== true)');
    expect(buildContract).to.include('Underpost.repo.privateEngineRepoFactory(deployId,');
    expect(buildContract).to.include('{ force: Underpost.state.isInsideContainer() }');
  });

  it('withdraws the ephemeral engine-private clone once a production container is serving', () => {
    // Regression: the domain-split withdraw passed `force: false` to every domain, and only
    // `host clean --force` removes `engine-private` — the clone outlived the boot in the pod.
    const runStart = source.indexOf('async run(');
    const withdraw = source.slice(
      source.indexOf('for (const domain of', runStart),
      source.indexOf('setTimeout', runStart),
    );
    expect(withdraw).to.include('[Underpost.secret, Underpost.host, Underpost.app]');
    expect(withdraw).to.include('force: domain === Underpost.host');
  });

  it('runs the container in one phase, with no re-entry through the global CLI', () => {
    // The pod's own bootstrap replaces the checkout and links the CLI before `start` is
    // invoked, so re-execing `underpost start` here only pulled and installed a second time.
    expect(source).to.not.include('startFlagsFactory');
    expect(source).to.not.match(/shellExec\(`underpost start /);
  });
});

describe('the build phase of a pod', () => {
  const TREE_CLI = 'node packages/underpost-cli/bin/index.js';
  // The suite can run in a container: a case names the host that runs the build.
  beforeEach(() => vi.spyOn(Underpost.state, 'isInsideContainer').mockReturnValue(false));
  afterEach(() => vi.restoreAllMocks());

  /** Runs the build phase with every shell command recorded, none executed. */
  const build = async (options) => {
    const commands = [];
    vi.spyOn(process, 'chdir').mockImplementation(() => {});
    vi.spyOn(shell, 'exec').mockImplementation((command, shellOptions, callback) => {
      commands.push(command);
      callback?.(0, '', '');
      return { code: 0, stdout: '', stderr: '' };
    });
    await Underpost.start.build('dd-test', 'production', {
      skipPullRepoBase: true,
      skipPullPrivateRepo: true,
      ...options,
    });
    return commands;
  };

  it('restores the bundle the conf names and never builds the client', async () => {
    const commands = await build({ pullBundle: true });
    expect(commands).to.include(`${TREE_CLI} pwa bundle pull --deploy-id dd-test`);
    expect(commands.some((command) => /index\.js client|typedoc/.test(command))).to.equal(false);
  });

  it('runs the platform CLI of the tree: `node bin` is the CLI of the product there', async () => {
    const commands = await build({});
    expect(commands).to.include(`${TREE_CLI} app load --env production --args deploy-id=dd-test`);
    expect(commands.some((command) => /\bnode bin\b/.test(command))).to.equal(false);
  });

  it('builds the client from source only without a bundle', async () => {
    expect(await build({})).to.include(`${TREE_CLI} client dd-test --env production`);
  });

  it('refuses to run in a production pod', async () => {
    vi.spyOn(Underpost.state, 'isInsideContainer').mockReturnValue(true);
    for (const options of [{}, { pullBundle: true }, { skipFullBuild: true }]) {
      const error = await build(options).catch((caught) => caught);
      expect(error.message).to.equal(
        'A production pod builds nothing: its image holds the engine and the client (start --run)',
      );
    }
  });
});

describe('the run phase of a pod', () => {
  const ENV_FILE = './engine-private/conf/dd-test/.env.production';
  const internalPort = process.env.UNDERPOST_INTERNAL_PORT;
  afterEach(() => {
    vi.restoreAllMocks();
    if (internalPort === undefined) delete process.env.UNDERPOST_INTERNAL_PORT;
    else process.env.UNDERPOST_INTERNAL_PORT = internalPort;
  });

  it('refuses a manifest whose internal port is not the base port of its environment', async () => {
    const commands = [];
    vi.spyOn(shell, 'exec').mockImplementation((command, shellOptions, callback) => {
      commands.push(command);
      callback?.(0, '', '');
      return { code: 0, stdout: '', stderr: '' };
    });
    const { existsSync, readFileSync } = fs;
    vi.spyOn(fs, 'existsSync').mockImplementation((path) => !`${path}`.startsWith(ENV_FILE) && existsSync(path));
    vi.spyOn(fs, 'readFileSync').mockImplementation((path, ...rest) =>
      `${path}` === ENV_FILE ? 'PORT=3016\n' : readFileSync(path, ...rest),
    );
    process.env.UNDERPOST_INTERNAL_PORT = '3019';

    const error = await Underpost.start.run('dd-test', 'production').catch((caught) => caught);

    expect(error.message).to.equal(
      'The manifest of dd-test names the internal port 3019, but its production environment sets PORT 3016: ' +
        'redeploy it with node bin deploy dd-test production --build-manifest',
    );
    expect(commands).to.deep.equal([]);
  });
});
