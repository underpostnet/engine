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
    expect(stdout).to.not.include('line two');
    expect(stderr).to.include('line two');
    expect(stderr).to.include('line three');
  });
});
