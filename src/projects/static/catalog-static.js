/**
 * The product catalog of `dd-static`: the general-purpose static HTTP workload. Its image is Caddy with the content of
 * the repositories its `conf.server.json` names, and it serves every route itself. TLS ends at the Gateway.
 * @module src/projects/static/catalog-static.js
 * @namespace StaticCatalog
 */

export default {
  schemaVersion: 1,
  displayName: 'Static',
  runtime: 'static',
  systemTools: [
    {
      name: 'caddy',
      role: 'runtime',
      path: '/usr/bin/caddy',
      check: ['/usr/bin/caddy', 'version'],
      use: 'the HTTP server of every route',
    },
  ],
  buildTargets: ['runtime-image'],
  capabilities: {
    build: {
      strategy: 'project-hook',
      image: 'underpost/static-workload',
      dockerfile: 'src/projects/static/image/Dockerfile',
      sources: [],
    },
    rollout: { baselineReplicas: 1, cronJobs: 'none' },
  },
  // The base template drops what this product owns.
  templatePaths: ['/src/projects/static', '/test/static', '/.github/workflows/static-image.ci.yml'],
};
