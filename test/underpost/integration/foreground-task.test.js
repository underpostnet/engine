// Needs only Node on Linux. The tasks run under the monitor: no case needs a systemd manager.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { runForegroundTask } from '../../../packages/underpost-cli/src/server/runtime/managed-process.js';
import {
  MEMORY_RESERVE_ENV,
  RESOURCE_ISOLATION_ENV,
} from '../../../packages/underpost-cli/src/server/runtime/resource-governor.js';

describe('a foreground task', () => {
  let logPath;
  beforeEach(() => {
    vi.stubEnv(RESOURCE_ISOLATION_ENV, 'off');
    vi.stubEnv(MEMORY_RESERVE_ENV, '1');
    logPath = nodePath.join(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-task-')), 'task.log');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(nodePath.dirname(logPath), { recursive: true, force: true });
  });

  const task = (script, options = {}) =>
    runForegroundTask({
      name: 'fixture',
      profile: 'standard',
      command: process.execPath,
      args: ({ threads }) => ['-e', script, `${threads}`],
      cwd: os.tmpdir(),
      logPath,
      ...options,
    });

  it('runs a command with the arguments of its budget, keeps its output and leaves no signal listener', async () => {
    const listeners = process.listenerCount('SIGINT');
    const outcome = await task('console.log(`threads ${process.argv[1]}`)');
    expect(outcome.exitCode).toBe(0);
    expect(fs.readFileSync(logPath, 'utf8')).toMatch(/^threads [1-9]\d*\n$/);
    expect(process.listenerCount('SIGINT')).toBe(listeners);
  });

  it('says why a task failed and where its log is, and refuses a task the host cannot hold', async () => {
    await expect(task('process.exit(2)')).rejects.toThrow(`[fixture] failed: exit 2; the log is ${logPath}`);
    await expect(task('', { requiredBytes: 2 ** 50 })).rejects.toThrow(
      /\[fixture\] the host cannot take this task now/,
    );
  });

  it('stops the task on a signal of the operator', async () => {
    const started = task('console.log("up"); setInterval(() => {}, 1000)');
    await vi.waitFor(() => expect(fs.readFileSync(logPath, 'utf8')).toContain('up'), { timeout: 10000 });
    process.emit('SIGINT', 'SIGINT');
    await expect(started).rejects.toThrow(/\[fixture\] cancelled/);
  });
});
