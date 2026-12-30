import { expect } from 'chai';
import fs from 'fs-extra';
import nodePath from 'node:path';
import { projectionBoundaryFactory } from '../../../src/server/release/package-projection.js';

const ROOT = fs.realpathSync(nodePath.resolve(import.meta.dirname, '../../..'));

/**
 * The imports that still leave the sources of each package projection The sources move into their
 * workspace when this reaches zero: a cut lowers the count here, and no change may add an import across the boundary.
 */
const BOUNDARY = {
  underpost: {
    edges: 61,
    targets: [
      'src/api/document/document.service.js',
      'src/api/file/file.ref.js',
      'src/client/components/core/BuildManifest.js',
      'src/client/components/core/CommonJs.js',
      'src/client/components/objectlayer-studio/ObjectLayerProtocol.js',
      'src/db/data-operations.js',
      'src/db/database-provider.js',
      'src/db/mongo/mongo-bootstrap.js',
      'src/db/mongo/mongo-express.js',
      'src/db/mongo/mongo-topology.js',
      'src/db/mongo/mongoose-db.js',
      'src/mailer/mailer-interceptor.js',
      'src/mailer/mailer-provider.js',
      'src/projects/underpost/catalog-underpost.js',
      'src/runtime/nginx/nginx.js',
      'underpost.cluster.config.js',
      'underpost.config.js',
    ],
  },
  'pwa-builder': {
    edges: 0,
    targets: [],
  },
};

describe('package projection boundaries', () => {
  for (const [id, { edges, targets }] of Object.entries(BOUNDARY))
    it(`${id}: adds no import across its boundary`, async () => {
      const boundary = await projectionBoundaryFactory({ root: ROOT, id });
      const added = Object.keys(boundary.targets).filter((target) => !targets.includes(target));
      expect(added, 'new targets outside the package').to.deep.equal([]);
      expect(boundary.edges.length).to.be.at.most(edges);
    }, 120000);

  // The Builder runs without Core and without the runtime package: its host installs its services.
  it('pwa-builder: imports only its own modules, Node built-ins and npm packages', () => {
    const outside = fs.globSync('packages/pwa-builder/src/*.js', { cwd: ROOT }).flatMap((file) =>
      [...fs.readFileSync(nodePath.join(ROOT, file), 'utf8').matchAll(/(?:from|import\()\s*'([^']+)'/g)]
        .map(([, specifier]) => specifier)
        .filter((specifier) => specifier.startsWith('../') || specifier.startsWith('@underpost/'))
        .map((specifier) => `${file}: ${specifier}`),
    );
    expect(outside).to.deep.equal([]);
  });
});
