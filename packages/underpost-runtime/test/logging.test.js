import { spawnSync } from 'node:child_process';
import { describe, it } from 'vitest';
import { expect } from 'chai';

const SCRIPT = `
import { loggerFactory, routeLogsToStderr } from '@underpostnet/runtime/logging';
const before = loggerFactory({ url: 'file:///before.js' });
before.info('line one');
routeLogsToStderr();
before.warn('line two');
loggerFactory({ url: 'file:///after.js' }).info('line three');
`;

describe('@underpostnet/runtime/logging', () => {
  it('routeLogsToStderr moves every logger of the process to stderr, the ones created before it too', () => {
    const { status, stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', SCRIPT], {
      cwd: new URL('..', import.meta.url),
      encoding: 'utf8',
      env: { ...process.env, FORCE_COLOR: '0' },
    });
    expect(status, stderr).to.equal(0);
    expect(stdout).to.include('line one');
    expect(stdout, 'the time of a line is UTC').to.match(/ \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z info line one/);
    expect(stdout).to.not.include('line two');
    expect(stderr).to.include('line two');
    expect(stderr).to.include('line three');
  });

  it('logs an Error and leaves it as it was, also with terminal colors', () => {
    const script = `
import { loggerFactory } from '@underpostnet/runtime/logging';
const error = new Error('the read failed');
loggerFactory({ url: 'file:///probe.js' }).error(error);
console.log(JSON.stringify({ message: error.message, keys: Object.keys(error) }));
`;
    const { status, stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: new URL('..', import.meta.url),
      encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '', FORCE_COLOR: '1' },
    });
    expect(status, stderr).to.equal(0);
    const lines = stdout.trim().split('\n');
    expect(lines[0]).to.include('the read failed');
    expect(JSON.parse(lines.pop())).to.deep.equal({ message: 'the read failed', keys: [] });
  });
});
