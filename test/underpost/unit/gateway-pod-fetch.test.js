'use strict';

import { expect } from 'chai';
import shell from 'shelljs';
import { vi } from 'vitest';
import { gatewayPodFetch, parseRawHttpResponse } from '../../../packages/underpost-cli/src/server/network/underpost-gateway.js';

describe('gateway pod fetch', () => {
  let commands;
  let answer;

  beforeEach(() => {
    commands = [];
    answer = (command) =>
      command.includes('curl ') ? 'HTTP/1.1 502 Bad Gateway\r\nServer: nginx\r\n\r\n<h1>maintenance</h1>\n' : '';
    vi.spyOn(shell, 'exec').mockImplementation((command) => {
      commands.push(command);
      const stdout = answer(command);
      return { code: 0, stdout, stderr: '', toString: () => stdout };
    });
  });

  afterEach(() => vi.restoreAllMocks());

  it('reads the status and the body of an error response with one request that waits for the answer', () => {
    const result = gatewayPodFetch({ namespace: 'default', host: 'www.bymyelectrics.com', path: '/r1' });
    expect(result).to.deep.equal({ status: '502', body: '<h1>maintenance</h1>\n' });
    expect(commands).to.deep.equal([
      'kubectl exec -n default deploy/underpost-gateway -- sh -c ' +
        "\"curl -sS -i --noproxy '*' --max-time 10 -H 'Host: www.bymyelectrics.com' http://127.0.0.1:80/r1 2>/dev/null || true\"",
    ]);
  });

  it('names no status when the gateway does not answer', () => {
    answer = () => '';
    expect(gatewayPodFetch({ namespace: 'default', host: 'healthcare.nexodev.org' })).to.deep.equal({
      status: '',
      body: '',
    });
  });

  it('parses a raw response byte for byte after the first blank line', () => {
    expect(parseRawHttpResponse('')).to.deep.equal({ status: '', body: '' });
    expect(parseRawHttpResponse('HTTP/1.0 200 OK\r\nX: y\r\n\r\n')).to.deep.equal({ status: '200', body: '' });
    expect(parseRawHttpResponse('HTTP/1.1 504 Gateway Time-out\n\nline\n\nmore')).to.deep.equal({
      status: '504',
      body: 'line\n\nmore',
    });
  });
});

describe('gateway fetch', () => {
  afterEach(() => vi.restoreAllMocks());

  const mock = (answer) => {
    const commands = [];
    vi.spyOn(shell, 'exec').mockImplementation((command) => {
      commands.push(command);
      const stdout = answer(command);
      return { code: 0, stdout, stderr: '', toString: () => stdout };
    });
    return commands;
  };

  it('asks the gateway Service from this host with curl, keeping the error body', async () => {
    const { gatewayFetch } = await import('../../../packages/underpost-cli/src/server/network/underpost-gateway.js');
    const commands = mock((command) => {
      if (command.includes('kubectl get svc underpost-gateway-service')) return '10.96.151.82\n';
      if (command.startsWith('curl ')) return 'HTTP/1.1 502 Bad Gateway\r\nServer: nginx\r\n\r\n<h1>maintenance</h1>\n';
      return '';
    });
    const result = gatewayFetch({ namespace: 'default', host: 'healthcare.nexodev.org', path: '/' });
    expect(result).to.deep.equal({ status: '502', body: '<h1>maintenance</h1>\n', via: 'host' });
    expect(commands.find((command) => command.startsWith('curl '))).to.include(
      "-H 'Host: healthcare.nexodev.org' http://10.96.151.82:80/",
    );
    expect(commands.some((command) => command.includes('kubectl exec'))).to.equal(false);
  });

  it('falls back to the pod when the Service cannot be reached from here', async () => {
    const { gatewayFetch } = await import('../../../packages/underpost-cli/src/server/network/underpost-gateway.js');
    mock((command) => {
      if (command.includes('kubectl get svc underpost-gateway-service')) return '10.96.151.82\n';
      if (command.includes('kubectl exec')) return 'HTTP/1.1 503 Service Unavailable\r\n\r\nbody';
      return '';
    });
    expect(gatewayFetch({ namespace: 'default', host: 'healthcare.nexodev.org' })).to.deep.equal({
      status: '503',
      body: 'body',
      via: 'pod',
    });
  });
});
