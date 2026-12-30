import { expect } from 'chai';
import fs from 'fs-extra';
import { spawn } from 'node:child_process';
import net from 'node:net';
import nodePath from 'node:path';
import os from 'node:os';

const moduleOf = (path) => JSON.stringify(new URL(path, import.meta.url).href);

// The guard denies run.get-traffic in a checkout with no policy. The child enters the context of an allowed call, then
// runs the command as the CLI does after its guard: logs on stderr for --json, the placement, the run callback.
const GET_TRAFFIC = `
const { routeLogsToStderr } = await import(${moduleOf('../../../../packages/underpost-runtime/src/logging.js')});
const { authorizeTestProcess } = await import(${moduleOf('../../support/authorized-process.js')});
const { default: Underpost } = await import(${moduleOf('../../../../packages/underpost-cli/src/index.js')});
const options = { env: 'production', namespace: 'qa', probeConcurrency: '1', probeTimeout: '30', json: true };
routeLogsToStderr();
authorizeTestProcess('run');
Underpost.namespace.pin({ environment: '', options, runtime: '' });
await Underpost.run.callback('get-traffic', '', options, { getOptionValueSource: () => 'cli' });
`;

/** Resolves when the stream has printed text that matches, or rejects after the limit. */
const waitFor = (stream, pattern, limitMs) =>
  new Promise((resolve, reject) => {
    let text = '';
    const timer = setTimeout(() => reject(new Error(`no ${pattern} after ${limitMs}ms:\n${text}`)), limitMs);
    stream.on('data', (chunk) => {
      text += chunk;
      if (pattern.test(text)) {
        clearTimeout(timer);
        resolve(text);
      }
    });
  });

describe('get-traffic', () => {
  let scratch;
  let server;
  let port;

  beforeEach(async () => {
    scratch = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-traffic-cli-')));
    // A server that accepts and never answers: each probe waits until it is stopped.
    server = net.createServer(() => {});
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
    const workspace = nodePath.join(scratch, 'ws');
    fs.outputJsonSync(nodePath.join(workspace, 'package.json'), { name: 'ws' });
    fs.outputJsonSync(nodePath.join(workspace, 'engine-private/deploy/conf.cluster.json'), {
      environments: { production: { profile: 'recommended', routing: { provider: 'gateway-api' } } },
    });
    fs.outputJsonSync(nodePath.join(workspace, 'engine-private/conf/dd-x/conf.server.json'), {
      [`127.0.0.1:${port}`]: { '/': {}, '/a': {} },
    });
    // The cluster is out of reach on a host and in a container: the report must still print its inventory.
    fs.outputFileSync(
      nodePath.join(scratch, 'bin/kubectl'),
      '#!/bin/sh\necho "error: context was not found for specified context: qa" >&2\nexit 1\n',
      { mode: 0o755 },
    );
  });

  afterEach(() => {
    server.close();
    fs.removeSync(scratch);
  });

  it('stops the probes on Ctrl+C, prints the partial report as JSON and exits 130', async () => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', GET_TRAFFIC], {
      cwd: nodePath.join(scratch, 'ws'),
      env: {
        PATH: `${nodePath.join(scratch, 'bin')}:${process.env.PATH}`,
        HOME: scratch,
        npm_config_prefix: nodePath.join(scratch, 'npm-global'),
      },
    });
    let stdout = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    const exited = new Promise((resolve) => child.on('close', (code) => resolve(code)));

    await waitFor(child.stderr, /Probing 2 public URLs, 1 at once/, 30_000);
    child.kill('SIGINT');
    const code = await exited;

    expect(code).to.equal(130);
    const report = JSON.parse(stdout);
    expect(report).to.include({ schemaVersion: 1, canceled: true, inventory: 'partial' });
    expect(Number.isNaN(Date.parse(report.observedAt))).to.equal(false);
    expect(report.probes).to.deep.equal({ total: 2, probed: 1, skipped: 0, canceled: true, overBudget: false });
    expect(report.rows[0].probes.map(({ path, state }) => `${path} ${state}`)).to.deep.equal([
      '/ canceled',
      '/a canceled',
    ]);
    expect(report.reads.deployments.error).to.equal('no-context');
    expect(report.rows[0]).to.include({ traffic: null });
  }, 60_000);
});
