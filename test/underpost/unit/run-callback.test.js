// The run callback: the options that reach a runner, and the exit code of a stop.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import Underpost from '../../../packages/underpost-cli/src/index.js';
import UnderpostRun from '../../../packages/underpost-cli/src/cli/run.js';
import { RUNNER_INPUTS } from '../../../packages/underpost-cli/src/server/rollout/runner-input.js';
import { shellHarness } from '../../support/shell-harness.js';
import { authorizeTestProcess } from '../support/authorized-process.js';

authorizeTestProcess();

/** The commander command the callback reads: its raw arguments and the source of each option. */
const commandOf = (given) => ({
  parent: { rawArgs: ['node', 'bin', 'run', 'deploy-state'] },
  getOptionValueSource: (name) => (given.includes(name) ? 'cli' : 'default'),
});

describe('run callback', () => {
  const deployState = UnderpostRun.RUNNERS['deploy-state'];

  beforeEach(() => {
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw Object.assign(new Error(`exit ${code}`), { code });
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    UnderpostRun.RUNNERS['deploy-state'] = deployState;
    vi.restoreAllMocks();
  });

  it('gives a runner with an input contract only the options the caller gave', async () => {
    let received;
    UnderpostRun.RUNNERS['deploy-state'] = async (path, options) => {
      received = options;
    };
    await Underpost.run.callback(
      'deploy-state',
      '',
      { deployId: 'dd-core', env: 'development', replicas: '1', kubeadm: false },
      commandOf(['deployId', 'env']),
    );
    expect(received).toEqual({ deployId: 'dd-core', env: 'development' });
  });

  it('gives no default count: --replicas reaches a runner only when the caller gives it', async () => {
    let received;
    UnderpostRun.RUNNERS['deploy-state'] = async (path, options) => {
      received = options;
    };
    await Underpost.run.callback('deploy-state', '', { replicas: '1' }, commandOf([]));
    expect(received).toEqual({});
  });

  it('refuses an unknown runner with exit 3 and names the runners', async () => {
    await expect(Underpost.run.callback('service', '', {}, commandOf([]))).rejects.toMatchObject({ code: 3 });
    expect(Object.keys(UnderpostRun.RUNNERS)).not.toContain('service');
  });

  it('refuses a flag given twice with exit 3', async () => {
    const command = {
      ...commandOf(['env']),
      parent: { rawArgs: ['node', 'bin', 'run', 'deploy-state', '--env', 'a', '--env', 'b'] },
    };
    await expect(Underpost.run.callback('deploy-state', '', { env: 'b' }, command)).rejects.toMatchObject({ code: 3 });
  });

  it('exits 3 on a refusal and prints its message, not the error', async () => {
    await expect(
      Underpost.run.callback('deploy-state', '', { deployId: 'dd-core' }, commandOf(['deployId'])),
    ).rejects.toMatchObject({ code: 3 });
    expect(console.error).not.toHaveBeenCalledWith(expect.any(Error));
  });

  it('exits 1 on a failure and prints the whole error', async () => {
    UnderpostRun.RUNNERS['deploy-state'] = async () => {
      throw new Error('the cluster read failed');
    };
    await expect(Underpost.run.callback('deploy-state', '', {}, commandOf([]))).rejects.toMatchObject({ code: 1 });
    expect(console.error).toHaveBeenCalledWith(expect.objectContaining({ message: 'the cluster read failed' }));
  });
});

describe('run --json', () => {
  const deployState = UnderpostRun.RUNNERS['deploy-state'];
  const log = console.log;

  afterEach(() => {
    UnderpostRun.RUNNERS['deploy-state'] = deployState;
    vi.restoreAllMocks();
  });

  it('keeps stdout for the one document: a line the use case prints goes to stderr', async () => {
    const stdout = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => (stdout.push(`${chunk}`), true));
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    UnderpostRun.RUNNERS['deploy-state'] = async () => {
      console.log('reading the cluster');
      process.stdout.write(`${JSON.stringify({ state: 'initialized' })}\n`);
    };
    await Underpost.run.callback('deploy-state', '', { json: true }, commandOf(['json']));
    expect(JSON.parse(stdout.join(''))).toEqual({ state: 'initialized' });
    expect(stderr).toHaveBeenCalledWith('reading the cluster');
    expect(console.log).toBe(log);
  });

  it('prints one document for deploy-state, also when the state refuses the operation', async () => {
    const cwd = process.cwd();
    const checkout = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-run-json-'));
    const harness = shellHarness([
      {
        match: 'kubectl get namespace',
        code: 1,
        stdout: 'a line of the client',
        stderr: 'Unable to connect to the server',
      },
    ]);
    const stdout = [];
    try {
      process.chdir(checkout);
      fs.outputJsonSync('./engine-private/conf/dd-shop/conf.server.json', {});
      vi.spyOn(Underpost.ingress, 'provider').mockReturnValue('gateway-api');
      vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => (stdout.push(`${chunk}`), true));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(process, 'exit').mockImplementation((code) => {
        throw Object.assign(new Error(`exit ${code}`), { code });
      });
      await expect(
        Underpost.run.callback(
          'deploy-state',
          '',
          { deployId: 'dd-shop', env: 'development', json: true },
          commandOf(['deployId', 'env', 'json']),
        ),
      ).rejects.toMatchObject({ code: 3 });
    } finally {
      process.chdir(cwd);
      fs.removeSync(checkout);
      harness.restore();
    }
    const document = JSON.parse(stdout.join(''));
    expect(document).toMatchObject({ deployId: 'dd-shop', env: 'development', state: 'unknown', permitted: false });
    expect(document.refusal).toContain('is unknown');
    expect(stdout.join('')).not.toContain('a line of the client');
  });

  it('gives console.log back after a runner that stops', async () => {
    vi.spyOn(process, 'exit').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    UnderpostRun.RUNNERS['deploy-state'] = async () => {
      throw new Error('the cluster read failed');
    };
    await Underpost.run.callback('deploy-state', '', { json: true }, commandOf(['json']));
    expect(console.log).toBe(log);
  });
});

// A runner reads its contract before it reads or changes anything: a refused call runs no command and sends no request.
describe('the contract of each runner', () => {
  const RUNNERS = Object.keys(RUNNER_INPUTS);
  let harness;
  let requests;

  beforeEach(() => {
    harness = shellHarness();
    requests = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('a refused call sends no request'));
  });

  afterEach(() => {
    expect(harness.calls).toEqual([]);
    expect(requests).not.toHaveBeenCalled();
    harness.restore();
    vi.restoreAllMocks();
  });

  const refusalOf = async (runner, path, options) => {
    const error = await UnderpostRun.RUNNERS[runner](path, options).catch((caught) => caught);
    expect(error, runner).toBeInstanceOf(Error);
    expect(error.expected, `${runner}: ${error.message}`).toBe(true);
    return error.message;
  };

  it('registers the runners of the contracts, and no other', () => {
    expect(Object.keys(UnderpostRun.RUNNERS).sort()).toEqual([...RUNNERS].sort());
    expect([...RUNNERS].sort()).toEqual(
      [
        'cluster',
        'deploy',
        'deploy-job',
        'deploy-state',
        'expose',
        'get-traffic',
        'instance',
        'instance-build-manifest',
        'instance-promote',
        'promote',
        'pull',
        'ssh-deploy',
        'stop',
        'sync',
        'template-deploy',
      ].sort(),
    );
  });

  it.each(RUNNERS)('%s refuses an option outside its contract', async (runner) => {
    expect(await refusalOf(runner, '', { notAnOption: 'x' })).toContain('--not-an-option');
  });

  it.each(RUNNERS.filter((runner) => !RUNNER_INPUTS[runner].path))('%s refuses a positional path', async (runner) => {
    expect(await refusalOf(runner, 'dd-core')).toContain(`${runner} takes no positional path ("dd-core")`);
  });

  it.each(RUNNERS.filter((runner) => RUNNER_INPUTS[runner].requires))(
    '%s refuses a call without the options it needs, and prints its usage',
    async (runner) => {
      expect(await refusalOf(runner, '', {})).toBe(`${runner}: ${RUNNER_INPUTS[runner].usage}`);
    },
  );

  it('deploy-state refuses a pod count and a deployment that the configuration does not hold', async () => {
    const cwd = process.cwd();
    const checkout = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-run-contract-'));
    try {
      process.chdir(checkout);
      fs.outputJsonSync('./engine-private/conf/dd-shop/conf.server.json', {});
      const target = { deployId: 'dd-shop', env: 'development', json: true };
      expect(await refusalOf('deploy-state', '', { ...target, replicas: '2' })).toContain(
        'deploy-state takes no --replicas',
      );
      expect(await refusalOf('deploy-state', '', { ...target, deployId: 'dd-absent' })).toContain(
        'dd-absent is not a deployment of this configuration',
      );
    } finally {
      process.chdir(cwd);
      fs.removeSync(checkout);
    }
  });

  it.each([
    ['sync', { deployId: 'dd-core', env: 'production', replicas: 'two' }, '--replicas'],
    ['sync', { deployId: 'dd-core', env: 'staging' }, '--env'],
    ['deploy', { deployId: 'Not An Id', env: 'production' }, '--deploy-id'],
    ['promote', { deployId: 'dd-core', env: 'production', traffic: 'red' }, '--traffic'],
    ['cluster', { env: 'production', dev: true }, '--env development'],
    ['get-traffic', { probeConcurrency: 'many' }, '--probe-concurrency'],
  ])('%s refuses a value of the wrong type: %o', async (runner, options, flag) => {
    expect(await refusalOf(runner, '', options)).toContain(flag);
  });
});
