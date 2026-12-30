/**
 * The catalog of the Express runtime, the runtime the platform owns: what every deploy that runs it declares. A
 * product catalog of the same runtime adds its own entries to it.
 * @module src/runtime/express/catalog-express.js
 */

export default {
  runtime: 'express',
  entryPoints: ['src/runtime/express/server.js'],
  buildTargets: ['runtime-image'],
  nodeVersion: '24.x',
  // One image per deploy; a product directory keeps the image directory of its deploy.
  image: {
    name: '<deploy-id>',
    directory: 'src/runtime/express/image/<deploy-id>',
    dockerfile: 'src/runtime/express/Dockerfile',
  },
  // The Node distribution each build of the runtime installs, by platform: the builder checks the archive SHA-256.
  artifacts: {
    files: {
      'node-linux-x64': {
        file: 'node-v24.15.0-linux-x64.tar.xz',
        version: '24.15.0',
        url: 'https://nodejs.org/dist/v24.15.0/node-v24.15.0-linux-x64.tar.xz',
        sha256: '472655581fb851559730c48763e0c9d3bc25975c59d518003fc0849d3e4ba0f6',
      },
      'node-linux-arm64': {
        file: 'node-v24.15.0-linux-arm64.tar.xz',
        version: '24.15.0',
        url: 'https://nodejs.org/dist/v24.15.0/node-v24.15.0-linux-arm64.tar.xz',
        sha256: 'f3d5a797b5d210ce8e2cb265544c8e482eaedcb8aa409a8b46da7e8595d0dda0',
      },
    },
  },
  // The production image of a deployment: built on the control host from the workload source at its exact commit.
  capabilities: {
    build: {
      strategy: 'framework-default',
      image: 'underpost/express-workload',
      dockerfile: 'src/runtime/express/Dockerfile.staged',
      sources: [],
      // TypeDoc of a documented client peaks at 2.4 GB RSS: its container share of a 5 GiB limit holds that and a margin.
      resources: { engine: { memory: '5g' } },
      // The hosts the staged build reads: the base image, the OS packages, the pinned Node archive and the npm lockfile.
      endpoints: [
        { host: 'registry-1.docker.io', category: 'oci-registry' },
        { host: 'auth.docker.io', category: 'oci-registry' },
        { host: 'production.cloudflare.docker.com', category: 'oci-registry' },
        { host: 'production.cloudfront.docker.com', category: 'oci-registry' },
        { host: 'dl.rockylinux.org', category: 'rpm-repository' },
        { host: 'nodejs.org', category: 'tool-archive' },
        { host: 'registry.npmjs.org', category: 'npm-registry' },
      ],
    },
    rollout: { baselineReplicas: 1 },
    // The Express baseline: a group that carries the engine of the release alone.
    releaseGroup: { components: [] },
  },
  // The files the runtime reads by path, not by import.
  runtimeFiles: ['src/api/file/file.ref.json', 'src/client/ssr/mailer/*.js'],
  // Each module of the runtime with a computed import, and what it loads.
  computedImports: {
    'src/db/mongo/mongoose-db.js': 'src/api/<api>/<api>.model.js of each API of the host path',
    'src/runtime/express/domain/api-module.js': 'src/api/<api>/<api>.router.js of each API of the host path',
    'src/runtime/express/domain/consumed-api.js': 'src/projects/<project>/<api>.extension.js of each apiExtensions entry',
    'src/runtime/express/network/public-route-renderers.js':
      'src/api/<api>/<api>.shell.js of each public route an API renders',
    'src/runtime/express/express.js':
      'src/grpc/<module>/grpc-server.js and src/ws/<ws>/<ws>.ws.server.js of the host path',
  },
};
