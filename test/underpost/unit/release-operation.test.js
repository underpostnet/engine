// The supervised operations of a private release: one record, journal and log per operation in its release directory;
// a transient service runs it apart from the follower; a reader derives an ended process as interrupted; resume never
// starts a deploy.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import { spawn } from 'node:child_process';
import {
  cancelOperation,
  followOperation,
  launchOperation,
  openOperation,
  operationFiles,
  readOperation,
  reconcileOperation,
  releaseOperations,
  releaseProgress,
  resumeStep,
} from '../../../packages/underpost-cli/src/server/release/release-operation.js';
import { processRecord } from '../../../packages/underpost-cli/src/server/runtime/host-lock.js';
import {
  EXECUTOR_ACTIONS,
  releaseOperationArgv,
} from '../../../packages/underpost-cli/src/server/auth/executor-actions.js';

const RELEASE = 'rel-20261221T212156225Z-57bae1';
const MODULE = nodePath.resolve('packages/underpost-cli/src/server/release/release-operation.js');

let root;
let directory;
beforeEach(() => {
  root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'release-operation-'));
  directory = nodePath.join(root, RELEASE);
  fs.mkdirpSync(directory);
});
afterEach(() => fs.removeSync(root));

const open = (stage, fields = {}) =>
  openOperation({
    directory,
    releaseId: RELEASE,
    deployId: 'dd-cyberia',
    stage,
    planDigest: 'a'.repeat(64),
    controlNode: 'control-01',
    engineRoot: '/srv/engine',
    argv: ['/usr/bin/node', '/srv/engine/bin', 'private-release', stage, RELEASE],
    ...fields,
  });

/** Stores a record as its supervised process left it. */
const store = (record, fields) =>
  fs.writeJsonSync(operationFiles(directory, record.operationId).record, { ...record, ...fields });

describe('the start of a release operation', () => {
  it('records it queued, then starts a transient service whose output goes to its log', async () => {
    const record = await open('deploy');
    expect(record).toMatchObject({ state: 'queued', stage: 'deploy', stageAttempt: 1, lastEventSequence: 1 });
    expect(record.unit).toBe(`underpost-release-${record.operationId}.service`);
    const calls = [];
    launchOperation(directory, record, { run: (command, args) => calls.push([command, args]) });
    const [[command, args]] = calls;
    expect(command).toBe('systemd-run');
    expect(args).toContain(`--unit=${record.unit}`);
    expect(args).not.toContain('--wait');
    expect(args).toContain('--working-directory=/srv/engine');
    const { log } = operationFiles(directory, record.operationId);
    expect(args).toContain(`--property=StandardOutput=append:${log}`);
    expect(args).toContain(`--setenv=UNDERPOST_RELEASE_OPERATION=${record.operationId}`);
    expect(args.slice(-record.argv.length)).toEqual(record.argv);
    // It ends with the delegation of the request that started it, two hours at most.
    const seconds = Number(
      args
        .find((arg) => arg.startsWith('--property=RuntimeMaxSec='))
        .split('=')
        .pop(),
    );
    expect(seconds).toBeGreaterThan(7100);
    expect(seconds).toBeLessThanOrEqual(7200);
  });

  it('fails the operation when its service does not start', async () => {
    const record = launchOperation(directory, await open('build'), {
      run: () => {
        throw new Error('Failed to start transient service unit');
      },
    });
    expect(record).toMatchObject({ state: 'failed', error: expect.stringMatching(/^its service did not start/) });
  });

  it('runs one operation of a release at a time: an open one refuses the next with its id', async () => {
    const first = await open('build');
    store(first, { state: 'running', process: processRecord() });
    await expect(open('deploy')).rejects.toMatchObject({
      operationId: first.operationId,
      message: expect.stringContaining('already-running'),
    });
    // Its process ended with no result: the next operation records it as interrupted, never as done.
    const second = await open('build', { alive: () => false });
    expect(readOperation(directory, first.operationId)).toMatchObject({
      state: 'interrupted',
      error: expect.stringMatching(/ended with no result/),
    });
    expect(second.stageAttempt).toBe(2);
  });
});

describe('the reconciliation of a release operation', () => {
  it('reads an operation of an earlier boot as interrupted, and a read writes nothing', async () => {
    const record = await open('deploy');
    store(record, { state: 'running', process: { pid: process.pid, startTicks: 1, bootId: 'another-boot' } });
    expect(reconcileOperation(readOperation(directory, record.operationId))).toMatchObject({
      state: 'interrupted',
      error: 'the host restarted while it ran',
    });
    expect(readOperation(directory, record.operationId).state).toBe('running');
    expect(releaseOperations(directory)[0].state).toBe('interrupted');
  });

  it('stops an open operation through its service, and stops nothing that ended', async () => {
    const record = await open('transfer');
    store(record, { state: 'running', process: processRecord() });
    const calls = [];
    const run = (command, args) => calls.push([command, ...args]);
    expect(cancelOperation(directory, record.operationId, { run }).state).toBe('running');
    expect(calls).toEqual([['systemctl', 'stop', '--no-block', record.unit]]);
    calls.length = 0;
    expect(cancelOperation(directory, record.operationId, { run, alive: () => false }).state).toBe('interrupted');
    expect(calls).toEqual([]);
  });
});

describe('a supervised operation apart from its follower', () => {
  /** Starts the service as systemd does: a detached process with the environment of its unit, output to its log. */
  const launcher = (record) => (command, args) => {
    const env = Object.fromEntries(
      args.filter((arg) => arg.startsWith('--setenv=')).map((arg) => arg.slice('--setenv='.length).split(/=(.*)/s)),
    );
    const log = fs.openSync(operationFiles(directory, record.operationId).log, 'a');
    spawn(record.argv[0], record.argv.slice(1), { detached: true, stdio: ['ignore', log, log], env }).unref();
    fs.closeSync(log);
  };

  it('keeps running when its follower goes away, and a new follower continues from its offset', async () => {
    const helper = nodePath.join(root, 'stage.mjs');
    fs.writeFileSync(
      helper,
      `import { runSupervised } from ${JSON.stringify(MODULE)};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
await runSupervised({
  directory: process.argv[2],
  operationId: process.env.UNDERPOST_RELEASE_OPERATION,
  releaseId: process.argv[3],
  stage: 'build',
  work: async () => {
    for (let line = 1; line <= 6; line++) {
      console.log('line ' + line);
      await sleep(150);
    }
  },
  settle: () => ({ manifest: 'sha256:built' }),
});
`,
    );
    const queued = await open('build', { argv: [process.execPath, helper, directory, RELEASE] });
    const record = launchOperation(directory, queued, { run: launcher(queued) });
    const { operationId } = record;
    // The first follower takes chunks until line 2, then goes away as Ctrl-C ends it.
    const taken = [];
    await expect(
      followOperation({
        directory,
        operationId,
        json: true,
        pollMs: 50,
        write: (line) => {
          if (taken.some(({ text }) => text.includes('line 2'))) throw new Error('detached');
          taken.push(JSON.parse(line));
        },
      }),
    ).rejects.toThrow('detached');
    const last = taken.at(-1);
    const from = last.offset + Buffer.byteLength(last.text);
    // A new follower continues from that offset to the end, with nothing lost or twice.
    let rest = '';
    const ended = await followOperation({
      directory,
      operationId,
      from,
      pollMs: 50,
      write: (chunk) => (rest += chunk),
    });
    expect(taken.map(({ text }) => text).join('') + rest).toBe(
      [1, 2, 3, 4, 5, 6].map((line) => `line ${line}\n`).join(''),
    );
    expect(ended.record).toMatchObject({ state: 'succeeded', exitCode: 0, result: { manifest: 'sha256:built' } });
    expect(ended.record.process.pid).not.toBe(process.pid);
    expect(ended.record.resultDigest).toMatch(/^[0-9a-f]{64}$/);
    // An operation that ended prints its whole log and result at once.
    let whole = '';
    const again = await followOperation({ directory, operationId, write: (chunk) => (whole += chunk) });
    expect(whole).toBe(taken.map(({ text }) => text).join('') + rest);
    expect(again.record.state).toBe('succeeded');
    const events = fs
      .readFileSync(operationFiles(directory, operationId).events, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(events.map(({ sequence, state }) => [sequence, state])).toEqual([
      [1, 'queued'],
      [2, 'running'],
      [3, 'succeeded'],
    ]);
  }, 30_000);
});

describe('the progress and the resume of a release', () => {
  const done = {
    approved: true,
    acquire: true,
    'prepare-context': true,
    dependencies: true,
    build: true,
    transfer: true,
  };
  const deploy = (state) => ({ operationId: 'op-20261221T215741426Z-1ff5ac', stage: 'deploy', state });
  const group = (state, open) => ({
    groupId: 'grp-20261221T215745236Z-1ff5ac',
    state,
    open,
    operationId: 'op-20261221T215741426Z-1ff5ac',
  });

  it('reads the stages done from the records each stage writes', () => {
    for (const name of ['plan.json.sig', 'acquired.json']) fs.writeFileSync(nodePath.join(directory, name), '{}');
    fs.writeJsonSync(nodePath.join(directory, 'plan.json'), { executionContexts: [{ contextId: 'dd-x-host' }] });
    expect(releaseProgress(directory)).toEqual({
      approved: true,
      acquire: true,
      'prepare-context': false,
      dependencies: false,
      build: false,
      transfer: false,
    });
    fs.outputJsonSync(nodePath.join(directory, 'contexts/dd-x-host/receipt.json'), {});
    fs.writeJsonSync(nodePath.join(directory, 'dependencies.json'), {});
    fs.writeJsonSync(nodePath.join(directory, 'manifest.json'), {
      images: { engine: { digest: 'sha256:e' } },
      target: { nodes: ['control-01'] },
    });
    expect(releaseProgress(directory)).toMatchObject({ build: true, transfer: false });
    fs.writeFileSync(
      nodePath.join(directory, 'transfers.jsonl'),
      `${JSON.stringify({ component: 'engine', node: 'control-01', digest: 'sha256:e', result: 'imported' })}\n`,
    );
    expect(releaseProgress(directory).transfer).toBe(true);
  });

  it('follows an open operation and runs only the stages a release still needs', () => {
    expect(resumeStep({ progress: done, operations: [deploy('running')], groups: [] })).toMatchObject({
      outcome: 'already-running',
      operationId: 'op-20261221T215741426Z-1ff5ac',
    });
    expect(resumeStep({ progress: { ...done, approved: false }, operations: [], groups: [] }).outcome).toBe(
      'not-approved',
    );
    expect(
      resumeStep({ progress: { ...done, build: false, transfer: false }, operations: [], groups: [] }),
    ).toMatchObject({ outcome: 'pending', stages: ['build', 'transfer', 'verify'] });
    expect(resumeStep({ progress: done, operations: [], groups: [] })).toMatchObject({
      outcome: 'ready',
      stages: ['verify'],
    });
  });

  it('reports what the last deploy left and never starts a deploy', () => {
    const step = (state, groups) => resumeStep({ progress: done, operations: [deploy(state)], groups });
    expect(step('succeeded', [group('verified', false)])).toMatchObject({ outcome: 'verified', stages: [] });
    // An interrupted deploy whose group is open: an operator closes it.
    expect(step('interrupted', [group('content-ready', true)])).toMatchObject({
      outcome: 'recovery-required',
      stages: [],
      groupId: 'grp-20261221T215745236Z-1ff5ac',
    });
    expect(step('failed', [group('failed-before-promotion', false)])).toMatchObject({
      outcome: 'deploy-ended',
      stages: ['verify'],
    });
    expect(step('failed', [])).toMatchObject({ outcome: 'deploy-ended', reason: /before it planned a release group/ });
    for (const groups of [[group('verified', false)], [group('content-ready', true)], []])
      expect(step('failed', groups).stages).not.toContain('deploy');
  });
});

describe('the release-operation request', () => {
  const action = EXECUTOR_ACTIONS['release-operation'];
  const args = {
    stage: 'follow',
    releaseId: RELEASE,
    deployId: 'dd-cyberia',
    operationId: '',
    from: 4096,
    json: false,
  };

  it('names one release, its deployment and a byte offset for follow, and an operation for cancel', () => {
    expect(action.args(args)).toEqual([]);
    expect(action.operations(args)).toEqual([
      { operation: 'private-release.status', scope: { deployIds: ['dd-cyberia'] } },
    ]);
    expect(releaseOperationArgv(args)).toEqual(['private-release', 'follow', RELEASE, '--from', '4096']);
    expect(action.args({ ...args, stage: 'status' })).toContain('from is a byte offset of follow and 0 otherwise');
    expect(action.args({ ...args, stage: 'cancel', from: 0 })).toContain(
      'operationId is an op-<time>-<hex>, empty for the newest operation, and named for cancel',
    );
    const cancel = { ...args, stage: 'cancel', from: 0, operationId: 'op-20261221T215741426Z-1ff5ac' };
    expect(action.args(cancel)).toEqual([]);
    expect(action.operations(cancel)[0].operation).toBe('private-release.cancel');
    expect(action.args({ ...args, stage: 'deploy' })).toEqual(['stage is not status, follow, cancel']);
  });
});
