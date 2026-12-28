/**
 * The catalog of the Express runtime, the runtime the platform owns: what every deploy that runs it declares. A
 * product catalog of the same runtime adds its own entries to it.
 * @module src/runtime/express/catalog-express.js
 */

export default {
  runtime: 'nodejs',
  entryPoints: ['src/runtime/express/server.js'],
  buildTargets: ['runtime-image'],
  nodeVersion: '24.x',
  // One image per deploy; a product directory keeps the image directory of its deploy.
  image: {
    name: '<deploy-id>',
    directory: 'src/runtime/express/image/<deploy-id>',
    dockerfile: 'src/runtime/express/Dockerfile',
  },
  // The production image of a deployment: built on the control host from the workload source at its exact commit.
  capabilities: {
    build: {
      strategy: 'framework-default',
      image: 'underpost/express-workload',
      dockerfile: 'src/runtime/express/Dockerfile.staged',
      sources: [],
    },
    rollout: { baselineReplicas: 1 },
  },
  // The files the runtime reads by path, not by import.
  runtimeFiles: ['src/api/file/file.ref.json', 'src/client/ssr/mailer/*.js'],
  // Each module of the runtime with a computed import, and what it loads.
  computedImports: {
    'src/db/mongo/mongoose-db.js': 'src/api/<api>/<api>.model.js of each API of the host path',
    'src/runtime/express/domain/api-module.js': 'src/api/<api>/<api>.router.js of each API of the host path',
    'src/runtime/express/domain/consumed-api.js': 'src/projects/<project>/<api>.extension.js of each apiExtensions entry',
    'src/runtime/express/express.js':
      'src/grpc/<module>/grpc-server.js and src/ws/<ws>/<ws>.ws.server.js of the host path',
  },
};
