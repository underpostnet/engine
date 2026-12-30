import { spawn } from 'node:child_process';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alive } from '../../support/process.js';

const ROOT = nodePath.resolve(import.meta.dirname, '../../..');
// A repository of another product ships no Cyberia adapter.
const ADAPTER = nodePath.join(ROOT, 'src/projects/cyberia/stack/underpost-cli.js');
const shipsAdapter = fs.existsSync(ADAPTER);
const { runUnderpostCapability, runUnderpostCapabilitySync, underpostExecutable } = shipsAdapter
  ? await import(pathToFileURL(ADAPTER).href)
  : {};

/** An executable that answers like the CLI: its contract, then the behaviour UNDERPOST_FAKE_MODE names. */
const FAKE = `
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const mode = process.env.UNDERPOST_FAKE_MODE ?? 'ok';
const args = process.argv.slice(2);
if (args[0] === 'contract' && args[1] === '--json') {
  const contract = { name: 'underpost-cli', major: mode === 'major' ? 2 : 1 };
  const capabilities = mode === 'capability' ? {} : { 'demo.echo': { readOnly: true } };
  process.stdout.write(JSON.stringify({ schemaVersion: 1, cli: { name: 'underpost', version: '9.9.9' }, contract, capabilities, commands: ['host'] }) + '\\n');
  process.exit(0);
}
if (process.env.UNDERPOST_FAKE_MARKER) fs.appendFileSync(process.env.UNDERPOST_FAKE_MARKER, args.join(' ') + '\\n');
let text = '';
for await (const chunk of process.stdin) text += chunk;
const request = JSON.parse(text);
const envelope = (fields) => process.stdout.write(JSON.stringify({ schemaVersion: 1, requestId: request.requestId, capability: args[2], ...fields }) + '\\n');
const hold = async (group) => {
  if (process.env.UNDERPOST_FAKE_WATCH) (await import(process.env.UNDERPOST_FAKE_WATCH)).exitWithParent({ intervalMs: 100 });
  const pids = [process.pid];
  if (group) pids.push(spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }).pid);
  fs.writeFileSync(process.env.UNDERPOST_FAKE_PIDS, pids.join(' '));
  setInterval(() => {}, 1000);
};
switch (mode) {
  case 'ok':
    envelope({ ok: true, data: { request, argv: args, env: Object.keys(process.env).sort() } });
    break;
  case 'request':
    envelope({ ok: true, data: {}, requestId: 'another' });
    break;
  case 'group':
    await hold(true);
    break;
  case 'watch':
    await hold(false);
    break;
  case 'log':
    process.stdout.write('info run: something\\n');
    envelope({ ok: true, data: {} });
    break;
  case 'two':
    envelope({ ok: true, data: {} });
    envelope({ ok: true, data: {} });
    break;
  case 'exit':
    envelope({ ok: true, data: {} });
    process.exitCode = 3;
    break;
  case 'failure':
    envelope({ ok: false, error: { code: 'ERR_DEMO', message: 'refused with ghp_abcdefghijklmnopqrstuvwxyz0123456789' } });
    process.exitCode = 1;
    break;
  case 'other':
    process.stdout.write(JSON.stringify({ schemaVersion: 1, requestId: request.requestId, ok: true, capability: 'other', data: {} }) + '\\n');
    break;
  case 'hang':
    setInterval(() => {}, 1000);
    break;
  case 'flood':
    process.stdout.write('x'.repeat(256 * 1024));
    setInterval(() => {}, 1000);
    break;
  case 'kill':
    process.kill(process.pid, 'SIGKILL');
    break;
}
`;

describe.skipIf(!shipsAdapter)('the Underpost CLI contract as Cyberia calls it', () => {
  let scratch;
  let count = 0;
  /** A new fake executable: the contract is read once per executable. */
  const fake = (mode, extra = {}) => {
    const file = nodePath.join(scratch, `underpost-${mode}-${count++}.mjs`);
    fs.writeFileSync(file, FAKE);
    return { env: { PATH: process.env.PATH, UNDERPOST_BIN: file, UNDERPOST_FAKE_MODE: mode, ...extra }, cwd: scratch };
  };
  const failure = async (promise) => {
    try {
      await promise;
    } catch (error) {
      return error;
    }
    throw new Error('the call did not fail');
  };

  beforeAll(() => {
    scratch = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'cyberia-underpost-cli-')));
  });
  afterAll(() => fs.removeSync(scratch));

  it('finds the underpost package Cyberia resolves, UNDERPOST_BIN first, and stops where neither exists', () => {
    expect(underpostExecutable({ env: {} })).to.equal(nodePath.join(ROOT, 'packages/underpost-cli/bin/index.js'));
    const file = nodePath.join(scratch, 'bin.mjs');
    fs.writeFileSync(file, '');
    expect(underpostExecutable({ env: { UNDERPOST_BIN: file } })).to.equal(file);
    expect(() => underpostExecutable({ env: { UNDERPOST_BIN: 'underpost' } })).toThrow(/absolute path/);
    expect(() =>
      underpostExecutable({ env: {}, from: pathToFileURL(nodePath.join(scratch, 'cyberia.js')).href }),
    ).toThrow(expect.objectContaining({ code: 'ERR_CYBERIA_UNDERPOST_NOT_FOUND' }));
  });

  it('runs a capability of the real CLI, asynchronous and blocking, with the same data', async () => {
    const options = { env: { PATH: process.env.PATH }, cwd: scratch };
    const input = { resource: 'mongodb', member: 'mongodb-0', env: 'development' };
    const data = await runUnderpostCapability('cluster.placement', input, options);
    expect(data).to.deep.include({
      resource: 'mongodb',
      environment: 'development',
      serviceHost: 'mongodb-0.mongodb-service',
    });
    expect(runUnderpostCapabilitySync('cluster.placement', input, options)).to.deep.equal(data);
    const refused = await failure(runUnderpostCapability('cluster.placement', { resource: 'queue' }, options));
    expect(refused).to.include({ code: 'ERR_UNDERPOST_INVALID_INPUT', exitCode: 2, capability: 'cluster.placement' });
  });

  it('passes an argument vector with no shell, the input on stdin and the environment allowlist only', async () => {
    const options = fake('ok', { SECRET_TOKEN: 's3cret', UNDERPOST_CONFIG_DIR: '/etc/underpost' });
    const data = await runUnderpostCapability(
      'demo.echo',
      { text: '$(touch pwned); echo `id`' },
      {
        ...options,
        correlationId: 'corr-1',
      },
    );
    expect(data.request).to.deep.equal({
      schemaVersion: 1,
      requestId: 'corr-1',
      capability: 'demo.echo',
      input: { text: '$(touch pwned); echo `id`' },
    });
    expect(data.argv).to.deep.equal(['contract', 'run', 'demo.echo', '--major', '1']);
    expect(data.env).to.include.members([
      'PATH',
      'UNDERPOST_CONFIG_DIR',
      'UNDERPOST_CORRELATION_ID',
      'UNDERPOST_FAKE_MODE',
    ]);
    expect(data.env).to.not.include.members(['SECRET_TOKEN', 'UNDERPOST_BIN']);
    expect(fs.existsSync(nodePath.join(scratch, 'pwned'))).to.equal(false);
  });

  it('stops before the capability runs when the contract has another major or lacks the capability', async () => {
    for (const mode of ['major', 'capability']) {
      const marker = nodePath.join(scratch, `${mode}.runs`);
      const error = await failure(
        runUnderpostCapability('demo.echo', {}, fake(mode, { UNDERPOST_FAKE_MARKER: marker })),
      );
      expect(error.code).to.equal(
        mode === 'major' ? 'ERR_CYBERIA_UNDERPOST_CONTRACT' : 'ERR_CYBERIA_UNDERPOST_CAPABILITY',
      );
      expect(fs.existsSync(marker)).to.equal(false);
    }
  });

  it('takes exactly one envelope of the capability asked, with an exit code that agrees', async () => {
    for (const mode of ['log', 'two', 'exit', 'other', 'request', 'kill'])
      expect((await failure(runUnderpostCapability('demo.echo', {}, fake(mode)))).code, mode).to.equal(
        mode === 'kill' ? 'ERR_CYBERIA_UNDERPOST_SIGNAL' : 'ERR_CYBERIA_UNDERPOST_PROTOCOL',
      );
    const error = await failure(runUnderpostCapability('demo.echo', {}, fake('failure')));
    expect(error).to.include({ code: 'ERR_DEMO', exitCode: 1 });
    expect(error.message).to.not.include('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    expect(() => runUnderpostCapabilitySync('demo.echo', {}, fake('log'))).toThrow(
      expect.objectContaining({ code: 'ERR_CYBERIA_UNDERPOST_PROTOCOL' }),
    );
  });

  it('ends a call past its timeout, on its abort signal and past its output bound, and never runs it twice', async () => {
    const hang = fake('hang', { UNDERPOST_FAKE_MARKER: nodePath.join(scratch, 'hang.runs') });
    expect((await failure(runUnderpostCapability('demo.echo', {}, { ...hang, timeout: 1500 }))).code).to.equal(
      'ERR_CYBERIA_UNDERPOST_TIMEOUT',
    );
    expect(fs.readFileSync(nodePath.join(scratch, 'hang.runs'), 'utf8').trim().split('\n')).to.have.lengthOf(1);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    const aborted = await failure(
      runUnderpostCapability('demo.echo', {}, { ...fake('hang'), signal: controller.signal }),
    );
    expect(aborted.code).to.equal('ERR_CYBERIA_UNDERPOST_ABORTED');
    const flood = await failure(runUnderpostCapability('demo.echo', {}, { ...fake('flood'), maxBuffer: 64 * 1024 }));
    expect(flood.code).to.equal('ERR_CYBERIA_UNDERPOST_OUTPUT');
    expect(() => runUnderpostCapabilitySync('demo.echo', {}, { ...fake('hang'), timeout: 1500 })).toThrow(
      expect.objectContaining({ code: 'ERR_CYBERIA_UNDERPOST_TIMEOUT' }),
    );
  }, 30000);

  /** A parent process that runs one call of the fake executable, as a Cyberia command runs one. */
  const parentOf = (mode, { sync = false, watch = false } = {}) => {
    const pids = nodePath.join(scratch, `${mode}-${count}.pids`);
    const options = fake(mode, {
      UNDERPOST_FAKE_PIDS: pids,
      ...(watch
        ? { UNDERPOST_FAKE_WATCH: pathToFileURL(nodePath.join(ROOT, 'packages/underpost-runtime/src/process.js')).href }
        : {}),
    });
    const adapter = pathToFileURL(ADAPTER).href;
    const script = [
      `const adapter = await import(${JSON.stringify(adapter)});`,
      `const options = ${JSON.stringify(options)};`,
      sync
        ? `adapter.runUnderpostCapabilitySync('demo.echo', {}, options);`
        : `await adapter.runUnderpostCapability('demo.echo', {}, options).catch(() => {});`,
    ].join('\n');
    const parent = spawn(process.execPath, ['--input-type=module', '-e', script], { cwd: scratch, stdio: 'ignore' });
    const exited = new Promise((resolve) => parent.on('exit', (code, signal) => resolve({ code, signal })));
    return { parent, exited, pids };
  };
  const until = async (check, ms = 10000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 50)))
      if (check()) return true;
    return check();
  };

  for (const name of ['SIGTERM', 'SIGINT'])
    it(`stops the process group of a call on ${name} of its caller, then ends the caller on that signal`, async () => {
      const { parent, exited, pids } = parentOf('group');
      expect(await until(() => fs.existsSync(pids) && fs.readFileSync(pids, 'utf8').includes(' '))).to.equal(true);
      const [child, grandchild] = fs.readFileSync(pids, 'utf8').split(' ').map(Number);
      parent.kill(name);
      expect(await exited).to.deep.equal({ code: null, signal: name });
      expect(await until(() => !alive(child) && !alive(grandchild))).to.equal(true);
    }, 30000);

  it('ends the process group of a call that runs past its timeout: no process of it runs on', async () => {
    const pids = nodePath.join(scratch, 'timeout.pids');
    const error = await failure(
      runUnderpostCapability('demo.echo', {}, { ...fake('group', { UNDERPOST_FAKE_PIDS: pids }), timeout: 1500 }),
    );
    expect(error.code).to.equal('ERR_CYBERIA_UNDERPOST_TIMEOUT');
    const [child, grandchild] = fs.readFileSync(pids, 'utf8').split(' ').map(Number);
    expect(await until(() => !alive(child) && !alive(grandchild))).to.equal(true);
  }, 30000);

  it('a child that watches its caller ends when the caller is killed during a blocking call', async () => {
    const { parent, exited, pids } = parentOf('watch', { sync: true, watch: true });
    expect(await until(() => fs.existsSync(pids))).to.equal(true);
    const [child] = fs.readFileSync(pids, 'utf8').split(' ').map(Number);
    parent.kill('SIGKILL');
    expect((await exited).signal).to.equal('SIGKILL');
    expect(await until(() => !alive(child), 5000)).to.equal(true);
  }, 30000);
});
