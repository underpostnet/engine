'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import http from 'node:http';
import {
  INTERNAL_METRICS_PATH,
  publishRuntimeMetrics,
  startInternalStatusServer,
  stopInternalStatusServer,
} from '@underpostnet/runtime/status';

const metric = (name, samples) => `# HELP ${name} Help of ${name}.\n# TYPE ${name} counter\n${samples.join('\n')}`;

// One process of a container serves the internal port; each runtime process gives it its metrics.
describe('the metrics of a container', () => {
  const sockets = [];
  let origin;

  const publish = async (name, read) => {
    const server = publishRuntimeMetrics(name, read);
    sockets.push(server);
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    return server;
  };
  const scrape = async () => {
    const response = await fetch(`${origin}${INTERNAL_METRICS_PATH}`);
    return { status: response.status, type: response.headers.get('content-type'), body: await response.text() };
  };

  beforeEach(async () => {
    const probe = http.createServer().listen(0, '127.0.0.1');
    await new Promise((resolve) => probe.once('listening', resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    const server = startInternalStatusServer(port);
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    origin = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    for (const socket of sockets.splice(0)) await new Promise((resolve) => socket.close(resolve));
    await stopInternalStatusServer();
  });

  it('answers 503 while no runtime process gives metrics', async () => {
    expect((await scrape()).status).to.equal(503);
  });

  it('joins the metrics of each process, and writes each metric name one time', async () => {
    await publish('dd-shop', async () => `${metric('a_total', ['a_total{deploy_id="dd-shop"} 1'])}\n`);
    await publish(
      'dd-shop-r2',
      async () =>
        `${metric('a_total', ['a_total{deploy_id="dd-shop-r2"} 2'])}\n\n${metric('b_total', ['b_total{deploy_id="dd-shop-r2"} 3'])}\n`,
    );
    const { status, type, body } = await scrape();
    expect(status).to.equal(200);
    expect(type).to.match(/^text\/plain; version=0\.0\.4/);
    expect(body.match(/^# TYPE a_total counter$/gm)).to.have.length(1);
    for (const sample of ['a_total{deploy_id="dd-shop"} 1', 'a_total{deploy_id="dd-shop-r2"} 2', 'b_total'])
      expect(body).to.include(sample);
  });

  it('serves the processes that answer when one stopped or fails, and lets a process start again', async () => {
    const stopped = await publish('dd-shop-r2', async () => metric('b_total', ['b_total 1']));
    await publish('dd-shop-r3', async () => {
      throw new Error('registry not readable');
    });
    await publish('dd-shop', async () => metric('a_total', ['a_total 1']));
    await new Promise((resolve) => stopped.close(resolve));
    expect((await scrape()).body)
      .to.include('a_total 1')
      .and.not.include('b_total');
    await publish('dd-shop-r2', async () => metric('b_total', ['b_total 2']));
    expect((await scrape()).body).to.include('b_total 2');
  });

  it('removes its directory at the stop, and then takes no metrics', async () => {
    const directory = process.env.UNDERPOST_METRICS_DIRECTORY;
    expect(fs.existsSync(directory)).to.equal(true);
    await stopInternalStatusServer();
    expect(fs.existsSync(directory)).to.equal(false);
    expect(publishRuntimeMetrics('dd-shop', async () => '')).to.equal(undefined);
  });
});
