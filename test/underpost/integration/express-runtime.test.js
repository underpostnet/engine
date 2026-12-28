import { expect } from 'chai';
import crypto from 'node:crypto';
import fs from 'fs-extra';
import nodePath from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { freePort } from '../../support/mongod.js';
import { alive } from '../../support/process.js';

const ENGINE = fs.realpathSync(nodePath.resolve(import.meta.dirname, '../../..'));
const ENTRY = nodePath.join(ENGINE, 'src/runtime/express/server.js');
const HOST = 'fixture.test';

/** Every file of an application root with its digest, by path; the linked sources are left out. */
const snapshot = (root) =>
  Object.fromEntries(
    fs
      .globSync('**/*', { cwd: root })
      .filter((file) => !file.startsWith('src') && fs.statSync(nodePath.join(root, file)).isFile())
      .sort()
      .map((file) => [
        file,
        crypto.createHash('sha256').update(fs.readFileSync(nodePath.join(root, file))).digest('hex'),
      ]),
  );

const request = async (url) => {
  try {
    const response = await fetch(url);
    return { status: response.status, body: await response.text() };
  } catch (error) {
    return { status: 0, body: error.message };
  }
};

const until = async (check, timeoutMs = 30000) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value || Date.now() > deadline) return value;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
};

// The Express entry point in an application root of its own: the configuration is read only, and no Core module runs.
describe('Express runtime entry point', () => {
  let scratch;
  const children = [];

  /** An application root with one host path, its configuration read only, and the entry point started in it. */
  const start = async (hostPath) => {
    const app = fs.mkdtempSync(nodePath.join(scratch, 'app-'));
    const conf = nodePath.join(app, 'engine-private/conf/dd-fixture');
    fs.mkdirpSync(conf);
    fs.symlinkSync(nodePath.join(ENGINE, 'src'), nodePath.join(app, 'src'));
    fs.writeJsonSync(nodePath.join(conf, 'conf.server.json'), { [HOST]: { '/': hostPath } });
    fs.writeJsonSync(nodePath.join(conf, 'conf.client.json'), {});
    fs.writeJsonSync(nodePath.join(conf, 'conf.ssr.json'), {});
    fs.outputFileSync(nodePath.join(app, 'public', HOST, 'index.html'), '<!doctype html><title>fixture</title>');
    for (const file of fs.readdirSync(conf)) fs.chmodSync(nodePath.join(conf, file), 0o444);
    fs.chmodSync(conf, 0o555);
    const ports = { base: await freePort(), status: await freePort() };
    const before = snapshot(app);
    const child = spawn(process.execPath, [ENTRY], {
      cwd: scratch,
      env: {
        PATH: process.env.PATH,
        HOME: scratch,
        XDG_STATE_HOME: nodePath.join(app, '..', `${nodePath.basename(app)}-state`),
        UNDERPOST_APP_ROOT: app,
        DEPLOY_ID: 'dd-fixture',
        NODE_ENV: 'production',
        PORT: `${ports.base}`,
        UNDERPOST_INTERNAL_PORT: `${ports.status}`,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push({ child, conf });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => (output += data));
    const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    return {
      app,
      child,
      exited,
      before,
      output: () => output,
      origin: `http://127.0.0.1:${ports.base + 1}`,
      status: `http://127.0.0.1:${ports.status}`,
    };
  };

  beforeAll(() => {
    scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-express-runtime-'));
  });

  afterAll(() => {
    for (const { child, conf } of children) {
      if (alive(child.pid)) child.kill('SIGKILL');
      fs.chmodSync(conf, 0o755);
    }
    fs.removeSync(scratch);
  });

  it('serves a host path from a read-only configuration and stops on SIGTERM', async () => {
    const runtime = await start({ runtime: 'express', client: null, origins: [`https://${HOST}`] });
    const ready = await until(async () => (await request(`${runtime.status}/_internal/ready`)).status === 200);
    expect(ready, runtime.output()).to.equal(true);
    expect((await request(`${runtime.origin}/`)).body).to.include('<title>fixture</title>');
    expect((await request(`${runtime.origin}/no/such/route`)).status).to.equal(404);
    // The public listener has no metrics route: the path is one more unknown path.
    const leaked = await request(`${runtime.origin}/metrics`);
    expect(leaked.status).to.equal(404);
    expect(leaked.body).to.not.include('_total');
    const metrics = await request(`${runtime.status}/metrics`);
    expect(metrics.status, metrics.body).to.equal(200);
    const requests = (status) =>
      `underpost_http_requests_total{host="${HOST}",path="/",method="GET",status_code="${status}",deploy_id="dd-fixture"}`;
    expect(metrics.body).to.include(`${requests(200)} 1\n`);
    expect(metrics.body).to.include(`${requests(404)} 2\n`);
    expect(metrics.body).to.include('process_start_time_seconds{deploy_id="dd-fixture"}');
    expect((await request(`${runtime.status}/_internal/health`)).status).to.equal(200);

    runtime.child.kill('SIGTERM');
    expect(await runtime.exited, runtime.output()).to.deep.equal({ code: 0, signal: null });
    expect(snapshot(runtime.app)).to.deep.equal(runtime.before);
  }, 60000);

  it('reports an error and never ready when a host path does not listen', async () => {
    // A host path with no `client` entry is refused by the listener.
    const runtime = await start({ runtime: 'express', origins: [`https://${HOST}`] });
    const failed = await until(async () =>
      (await request(`${runtime.status}/_internal/status`)).body.includes('"error"'),
    );
    expect(failed, runtime.output()).to.equal(true);
    expect((await request(`${runtime.status}/_internal/ready`)).status).to.equal(503);
    runtime.child.kill('SIGTERM');
    expect((await runtime.exited).code).to.equal(0);
  }, 60000);
});
