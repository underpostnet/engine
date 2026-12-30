import { expect } from 'chai';
import fs from 'fs-extra';
import nodePath from 'node:path';
import { projectionBoundaryFactory } from '../../../src/server/release/package-projection.js';

const ROOT = fs.realpathSync(nodePath.resolve(import.meta.dirname, '../../..'));

/**
 * The imports that still leave the sources of each package projection (2026-12-02). The sources move into their
 * workspace when this reaches zero: a cut lowers the count here, and no change may add an import across the boundary.
 */
const BOUNDARY = {
  underpost: {
    edges: 61,
    targets: [
      'src/api/document/document.service.js',
      'src/api/file/file.ref.js',
      'src/client-builder/build-manifest.js',
      'src/client-builder/client-build.js',
      'src/client-builder/client-bundle.js',
      'src/client-builder/client-formatted.js',
      'src/client-builder/ssr.js',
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
    edges: 53,
    targets: [
      'src/client/components/core/BuildManifest.js',
      'src/client/components/core/CommonJs.js',
      'src/index.js',
      'src/server/build/coverage.js',
      'src/server/build/docs.js',
      'src/server/build/publication.js',
      'src/server/domain/api-contract.js',
      'src/server/network/router.js',
      'src/server/network/underpost-gateway.js',
      'src/server/network/view-routes.js',
      'src/server/ops/logger.js',
      'src/server/release/release-workspace.js',
      'src/server/release/source-release.js',
      'src/server/runtime/conf.js',
      'src/server/runtime/host-lock.js',
      'src/server/runtime/managed-process.js',
      'src/server/runtime/process.js',
      'src/server/runtime/resource-governor.js',
      'src/server/runtime/watch-runner.js',
      'src/server/storage/object-store.js',
      'src/server/storage/repository.js',
      'src/server/storage/zip.js',
    ],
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
});
