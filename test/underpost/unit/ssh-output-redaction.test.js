'use strict';

import { expect } from 'chai';
import { vi } from 'vitest';

const request = vi.hoisted(() => ({ chunks: [] }));
vi.mock('../../../packages/underpost-cli/src/server/auth/request-client.js', async (importOriginal) => ({
  ...(await importOriginal()),
  sendRequest: async ({ stream }) => {
    for (const [name, text] of request.chunks) stream(name, text);
    for (const name of ['stdout', 'stderr']) stream(name, '', true);
    return { ok: true, code: 0, stdout: request.chunks.map(([, text]) => text).join(''), stderr: '' };
  },
}));

const { default: Underpost } = await import('../../../packages/underpost-cli/src/index.js');

describe('request output redaction', () => {
  afterEach(() => vi.restoreAllMocks());

  it('redacts the output of a node before it reaches the terminal, also when a secret splits across writes', async () => {
    const token = 'opaque-remote-credential_123';
    const url = `https://x-access-token:${token}@github.com/owner/repo`;
    request.chunks = [
      ['stdout', `fetch ${url.slice(0, 30)}`],
      ['stdout', `${url.slice(30)}\ndone`],
    ];
    let written = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      written += `${chunk}`;
      return true;
    });
    const output = await Underpost.ssh.runRequest({
      action: 'cli',
      args: { argv: ['--version'] },
      remote: true,
      host: '203.0.113.10',
      user: 'underpost-cd',
      keyPath: '/dev/null',
    });
    expect(written).to.not.include(token);
    expect(written).to.include('***');
    expect(written).to.include('done');
    expect(output).to.not.include(token);
  });

  it('keeps the progress of a request on stderr when the caller reads its stdout', async () => {
    request.chunks = [
      ['stderr', 'removing a:1\n'],
      ['stdout', '[]\n'],
    ];
    const written = { stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr'])
      vi.spyOn(process[name], 'write').mockImplementation((chunk) => {
        written[name] += `${chunk}`;
        return true;
      });
    await Underpost.ssh.runRequest({
      action: 'cli',
      args: { argv: ['--version'] },
      remote: true,
      host: '203.0.113.10',
      user: 'underpost-cd',
      keyPath: '/dev/null',
      silent: 'stdout',
    });
    vi.restoreAllMocks();
    expect(written.stderr).to.include('removing a:1');
    expect(written.stdout).to.not.include('[]');
  });
});
