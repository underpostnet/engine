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
      routes: 'image',
      endpoints: [
        { host: 'registry-1.docker.io', category: 'oci-registry' },
        { host: 'auth.docker.io', category: 'oci-registry' },
        { host: 'production.cloudflare.docker.com', category: 'oci-registry' },
        { host: 'production.cloudfront.docker.com', category: 'oci-registry' },
      ],
      resources: { engine: { memory: '1g', cpus: 1, disk: '4g', timeoutMinutes: 15 } },
    },
    rollout: { baselineReplicas: 1, cronJobs: 'none' },
    releaseGroup: { components: [] },
  },
  // The base template drops what this product owns.
  templatePaths: ['/src/projects/static', '/test/static', '/.github/workflows/static-image.ci.yml'],
};
