'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import nodePath from 'node:path';
import os from 'node:os';
import {
  API_BASE_PATH,
  apiPathOf,
  clientPublicTreesFactory,
  instanceOriginsFactory,
  metricsPathFactory,
  publicClientIdFactory,
  socketPathOf,
  staticContextRoutesFactory,
  statusPageBuildSegment,
  statusPageRoutesFactory,
  viewShipsBundle,
} from '@underpostnet/runtime/routes';

describe('@underpostnet/runtime/routes', () => {
  it('places the API, socket and metrics routes below a host path', () => {
    expect(API_BASE_PATH).to.equal('api/v1');
    expect(apiPathOf('/')).to.equal('/api/v1');
    expect(apiPathOf('/peer')).to.equal('/peer/api/v1');
    expect(socketPathOf('/')).to.equal('/socket.io/');
    expect(socketPathOf('/peer')).to.equal('/peer/socket.io/');
    expect(metricsPathFactory()).to.equal('/metrics');
    expect(metricsPathFactory('/api')).to.equal('/api/metrics');
  });

  it('builds the status pages and the intercepted documents where the edge serves them', () => {
    const views = [
      { path: '/', client: 'App', title: 'Home' },
      { path: '/404', client: 'App', title: 'Not found' },
      { path: '/maintenance', client: 'App', title: 'Maintenance', maintenanceDefault: true },
    ];
    expect(statusPageBuildSegment(503)).to.equal('status-pages/503/index.html');
    expect(statusPageRoutesFactory({ views, proxyPath: '/app/' })).to.deep.equal([
      { status: '404', routePath: '/app/404', indexUrl: '/app/404/index.html', title: 'Not found', client: 'App' },
    ]);
    expect(staticContextRoutesFactory({ views })).to.deep.equal([
      {
        context: 'maintenance',
        routePath: '/maintenance',
        indexUrl: '/maintenance/index.html',
        title: 'Maintenance',
        client: 'App',
      },
    ]);
  });

  it('names the public trees of the clients and the origins of the instances', () => {
    expect(publicClientIdFactory('app', { publicRef: 'shared' })).to.equal('shared');
    expect(clientPublicTreesFactory({ a: {}, b: { publicRef: 'a', publicCopyNonExistingFiles: 'base' } })).to.deep.equal(
      ['a', 'base'],
    );
    const instances = [
      { runtime: 'game', host: 'game.test', fromDebugPort: 4100 },
      { runtime: 'game', host: 'game.test', fromDebugPort: 4100 },
    ];
    expect(instanceOriginsFactory(instances, false)).to.deep.equal({ game: 'https://game.test' });
    expect(instanceOriginsFactory(instances, true)).to.deep.equal({ game: 'http://localhost:4100' });
    expect(() => instanceOriginsFactory([...instances, { runtime: 'game', host: 'other.test' }], false)).to.throw(
      /answers on/,
    );
  });

  it('ships a client bundle only for a view whose entry exists under the root', () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-routes-'));
    try {
      fs.outputFileSync(nodePath.join(root, 'src/client/App.index.js'), '');
      expect(viewShipsBundle({ client: 'App' }, root)).to.equal(true);
      expect(viewShipsBundle({ client: 'Static' }, root)).to.equal(false);
    } finally {
      fs.removeSync(root);
    }
  });
});
