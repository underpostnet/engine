'use strict';

import { expect } from 'chai';
import fs from 'node:fs';
import nodePath from 'node:path';
import os from 'node:os';
import { MAX_OUTPUT_BYTES, processGroupRuns, runCommand, runCommandSync } from '@underpostnet/runtime/process';

const node = process.execPath;
const print = (script) => ['-e', script];

describe('@underpostnet/runtime/process', () => {
  it('passes each argument as it is, with no shell', async () => {
    const argv = ['$HOME', '`id`', 'a;b', "it's"];
    const script = 'process.stdout.write(JSON.stringify(process.argv.slice(1)))';
    expect(
      JSON.parse((await runCommand(node, [...print(script), ...argv], { disableLog: true })).stdout),
    ).to.deep.equal(argv);
    expect(JSON.parse(runCommandSync(node, [...print(script), ...argv], { disableLog: true }).stdout)).to.deep.equal(
      argv,
    );
  });

  it('runs in the given directory with the given environment only', async () => {
    const script =
      'process.stdout.write(JSON.stringify([process.cwd(), process.env.ONLY ?? null, process.env.HOME ?? null]))';
    const { stdout } = await runCommand(node, print(script), { cwd: '/', env: { ONLY: 'yes' }, disableLog: true });
    expect(JSON.parse(stdout)).to.deep.equal(['/', 'yes', null]);
  });

  it('appends both output streams to a file, and the result holds no output', async () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'runtime-output-'));
    const outputFile = nodePath.join(root, 'run.log');
    const script = "process.stdout.write('out\\n'); process.stderr.write('err\\n')";
    try {
      const result = await runCommand(node, print(script), { outputFile, disableLog: true });
      expect([result.code, result.stdout, result.stderr]).to.deep.equal([0, '', '']);
      const failure = await runCommand(node, print('process.exit(3)'), { outputFile, disableLog: true }).catch(
        (e) => e,
      );
      expect(failure.message).to.match(/exit=3/);
      expect(fs.readFileSync(outputFile, 'utf8').split('\n').sort()).to.deep.equal(['', 'err', 'out']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('gives each part of the output as it arrives, and the result still holds it', async () => {
    for (const processGroup of [false, true]) {
      const seen = [];
      const script = "process.stdout.write('out'); process.stderr.write('err')";
      const onOutput = (name, text) => seen.push(`${name}:${text}`);
      const { stdout, stderr } = await runCommand(node, print(script), { onOutput, processGroup, disableLog: true });
      expect(seen.sort()).to.deep.equal(['stderr:err', 'stdout:out']);
      expect([stdout, stderr]).to.deep.equal(['out', 'err']);
    }
  });

  it('stops a command whose output passes the bound', async () => {
    const script = "process.stdout.write('x'.repeat(4096)); setTimeout(() => {}, 10000)";
    const failure = await runCommand(node, print(script), { maxOutputBytes: 1024, disableLog: true }).catch((e) => e);
    expect(failure.message).to.match(/exit=-1/);
    expect(failure.stderr).to.match(/stdout passed 1024 bytes/);
    expect(() => runCommandSync(node, print(script), { maxOutputBytes: 1024, disableLog: true })).to.throw(/exit=-1/);
    expect(MAX_OUTPUT_BYTES).to.be.greaterThan(0);
  });

  it('stops a command at its timeout and when its signal aborts', async () => {
    const wait = print('setTimeout(() => {}, 10000)');
    const timed = await runCommand(node, wait, { timeoutMs: 200, disableLog: true }).catch((e) => e);
    expect(timed.stderr).to.match(/stopped by SIGTERM \(timeout 200ms\)/);
    const controller = new AbortController();
    const aborted = runCommand(node, wait, { signal: controller.signal, disableLog: true }).catch((e) => e);
    controller.abort();
    expect((await aborted).stderr).to.equal('aborted');
  });

  /** Runs a module script in a child with the given environment; answers its standard output and error. */
  const child = (script, env = { PATH: process.env.PATH }) =>
    runCommand(
      node,
      [
        '--input-type=module',
        '-e',
        `const runtime = await import(${JSON.stringify(new URL('../src/process.js', import.meta.url).href)});\n${script}`,
      ],
      { env, disableLog: true },
    );

  it('writes the output of the child to the streams of this process with inherit', async () => {
    const { stdout, stderr } = await child(`
      const options = { inherit: true, disableLog: true };
      const sync = runtime.runCommandSync(process.execPath, ['-e', "process.stdout.write('sync ')"], options);
      const run = await runtime.runCommand(process.execPath, ['-e', "process.stdout.write('async')"], options);
      process.stderr.write('\\n' + JSON.stringify([sync.stdout, run.stdout]));`);
    expect(stdout).to.equal('sync async');
    expect(JSON.parse(stderr.trim().split('\n').pop())).to.deep.equal(['', '']);
  });

  it('records the keys an env file sets, and gives back the shell values alone', async () => {
    const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'runtime-env-'));
    const file = nodePath.join(dir, '.env');
    fs.writeFileSync(file, 'A=file\nB=file\n');
    const load = async (override) =>
      JSON.parse(
        (
          await child(
            `runtime.loadEnvFile(${JSON.stringify(file)}, { override: ${override} });
            const pick = (env) => Object.fromEntries(['A', 'B'].filter((key) => key in env).map((key) => [key, env[key]]));
            process.stdout.write(JSON.stringify({ process: pick(process.env), shell: pick(runtime.shellEnvFactory()) }));`,
            { PATH: process.env.PATH, B: 'shell' },
          )
        ).stdout,
      );
    try {
      expect(await load(false)).to.deep.equal({ process: { A: 'file', B: 'shell' }, shell: { B: 'shell' } });
      expect(await load(true)).to.deep.equal({ process: { A: 'file', B: 'file' }, shell: { B: 'shell' } });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves a non-zero exit only when the caller asks for it', async () => {
    const exit = print('process.exit(3)');
    expect((await runCommand(node, exit, { silentOnError: true, disableLog: true })).code).to.equal(3);
    expect(runCommandSync(node, exit, { silentOnError: true, disableLog: true }).code).to.equal(3);
    const failure = await runCommand(node, exit, { disableLog: true }).catch((e) => e);
    expect(failure.code).to.equal(3);
  });

  it('appends both streams of a child to a file, and returns the exit code', () => {
    const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'runtime-process-output-'));
    const outputFile = nodePath.join(dir, 'step.log');
    try {
      fs.writeFileSync(outputFile, 'before\n');
      const script = print("console.log('out'); console.error('err'); process.exit(4)");
      const result = runCommandSync(node, script, { outputFile, silentOnError: true, disableLog: true });
      expect(result).to.deep.equal({ code: 4, stdout: '', stderr: '' });
      expect(fs.readFileSync(outputFile, 'utf8')).to.equal('before\nout\nerr\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('a process group', () => {
    let scratch;
    beforeEach(() => {
      scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-process-group-'));
    });
    afterEach(() => fs.rmSync(scratch, { recursive: true, force: true }));

    // A process runs when /proc shows it in a state other than zombie.
    const runs = (pid) => {
      try {
        return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').pop().split(' ')[0] !== 'Z';
      } catch {
        return false;
      }
    };
    // The child writes its own pid, then the pid of the descendant it starts.
    const started = async (file) => {
      for (let attempt = 0; attempt < 200; attempt++) {
        const pids = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : [];
        if (pids.length === 2) return pids.map(Number);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error('the child did not start its descendant');
    };
    const script = (file, prefix = '') => `${prefix}echo $$ > ${file}; sleep 30 & echo $! >> ${file}; wait`;

    it('stops the active child and its descendant when its signal aborts', async () => {
      const file = nodePath.join(scratch, 'pids');
      const abort = new AbortController();
      const running = runCommand('sh', ['-c', script(file)], {
        processGroup: true,
        signal: abort.signal,
        disableLog: true,
      }).catch((error) => error);
      const [child, descendant] = await started(file);
      expect([runs(child), runs(descendant)]).to.deep.equal([true, true]);
      abort.abort('SIGTERM');
      const error = await running;
      expect(error.termination).to.deep.equal({ reason: 'aborted by SIGTERM', group: 'ended' });
      expect([runs(child), runs(descendant), processGroupRuns(child) === true]).to.deep.equal([false, false, false]);
    });

    it('kills a group that ignores SIGTERM after the grace time', async () => {
      const file = nodePath.join(scratch, 'pids');
      const abort = new AbortController();
      const running = runCommand('sh', ['-c', script(file, "trap '' TERM; ")], {
        processGroup: true,
        signal: abort.signal,
        graceMs: 300,
        disableLog: true,
      }).catch((error) => error);
      const [child, descendant] = await started(file);
      abort.abort();
      const error = await running;
      expect(error.termination).to.deep.equal({ reason: 'aborted', group: 'killed' });
      expect([runs(child), runs(descendant)]).to.deep.equal([false, false]);
    });

    it('ends the processes a child leaves behind when it exits', async () => {
      const file = nodePath.join(scratch, 'pids');
      const result = await runCommand(
        'sh',
        ['-c', `echo $$ > ${file}; sleep 30 > /dev/null 2>&1 & echo $! >> ${file}`],
        { processGroup: true, disableLog: true },
      );
      expect(result.code).to.equal(0);
      const [, descendant] = await started(file);
      expect(runs(descendant)).to.equal(false);
    });

    it('stops the group at its timeout', async () => {
      const file = nodePath.join(scratch, 'pids');
      const error = await runCommand('sh', ['-c', script(file)], {
        processGroup: true,
        timeoutMs: 300,
        disableLog: true,
      }).catch((caught) => caught);
      expect(error.termination).to.deep.equal({ reason: 'timeout 300ms', group: 'ended' });
    });
  });
});
