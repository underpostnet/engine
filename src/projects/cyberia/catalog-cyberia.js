/**
 * Cyberia CLI content catalog.
 *
 * A per-deploy product catalog: pure data, loaded dynamically by deploy id via
 * {@link module:src/server/build/catalog.js} so the base build and template assembly never
 * statically depend on it. Exports the uniform product-catalog shape:
 *
 *   - `sourcePaths`       — engine paths the deploy's source repo owns (`engine-<id>` public,
 *                           `engine-test-<id>` private); the engine tree is their working copy.
 *   - `privateConfPaths`  — extra payloads synced into the deploy's private repo.
 *   - `templatePaths`     — engine paths this product owns: its template ships them, the base
 *                           `pwa-microservices-template` drops them, and the test projects under
 *                           them run only in this product's context.
 *   - `moves`             — `[src, dest]` pairs moved into the template during assembly.
 *   - `copies`            — `[src, dest]` pairs copied into the template during assembly (like moves but copied instead of moved).
 *   - `keywords`          — npm keywords for the standalone product CLI package.
 *   - `description`       — npm description for the standalone product CLI package.
 *   - `packageName`       — npm name of the product package; the deploy id without `dd-` otherwise.
 *   - `packageBin`        — bin map of the standalone product CLI.
 *   - `packageDependencies` — runtime dependencies this product adds to the engine's.
 *   - `packageScripts`    — npm scripts this product adds to the engine's.
 *   - `releaseRepositories` — each product repository, its release profile and the directory of its code graph.
 *   - `graphify`          — whether release stages build and check the code graphs.
 *
 * The `package*` fields are the single declaration of what this product's manifests carry:
 * every generated manifest — the deploy's `engine-private/conf/<id>/package.json`, the product
 * repository's, and the published instance copy — is built from them by
 * {@link module:src/server/build/package.js}. Nothing else may name them.
 *
 * @module src/projects/cyberia/catalog-cyberia.js
 * @namespace CyberiaCatalog
 */

const DEPLOY_ID = 'dd-cyberia';
const DOCKER_COMPOSE_ID = 'cyberia';

const dockerScript = (action, flags = '') =>
  `node bin docker-compose --${action}${flags} --deploy-id ${DEPLOY_ID} --docker-compose-id ${DOCKER_COMPOSE_ID}`;

export default {
  runtime: 'nodejs',
  // `bin/index.js`: pods link this checkout as the `underpost` command until the image starts its own runtime.
  entryPoints: ['src/server.js', 'bin/index.js', 'bin/cyberia.js'],
  buildTargets: ['runtime-image'],
  nodeVersion: '24.x',
  packageName: 'cyberia',
  // Pod bootstraps link this product checkout over the image CLI before continuing.
  packageBin: { cyberia: 'bin/index.js', underpost: 'bin/index.js' },
  // Packages that the APIs of this product import and the engine manifest does not declare.
  packageDependencies: {
    'maxrects-packer': '^2.7.3',
    passport: '^0.7.0',
    'passport-google-oauth20': '^2.0.0',
    pngjs: '^7.0.0',
    sharp: '^0.35.5',
  },
  packageScripts: {
    'docker:generate': dockerScript('generate'),
    'docker:up': dockerScript('up'),
    'docker:up:build': dockerScript('up', ' --build'),
    'docker:down': dockerScript('down'),
    'docker:down:volumes': dockerScript('down', ' --volumes'),
    'docker:restart': dockerScript('restart'),
    'docker:pull': dockerScript('pull'),
    'docker:logs': dockerScript('logs'),
    'docker:status': dockerScript('status'),
    'docker:reset': dockerScript('reset'),
  },
  // The release profile of each product repository; its build stays in its own scripts and Dockerfile.
  releaseRepositories: [
    {
      name: 'cyberia-content',
      repository: 'underpostnet/cyberia-content',
      profile: 'data-release',
      graph: 'docs/graphify-out',
    },
    {
      name: 'cyberia-audio',
      repository: 'underpostnet/cyberia-audio',
      profile: 'source-sync',
      graph: 'docs/graphify-out',
    },
    {
      name: 'cyberia-hardhat',
      repository: 'underpostnet/cyberia-hardhat',
      profile: 'source-sync',
      graph: 'docs/graphify-out',
    },
    { name: 'cyberia-deployment', repository: 'underpostnet/cyberia-deployment', profile: 'source-sync' },
    {
      name: 'cyberia-server',
      repository: 'underpostnet/cyberia-server',
      profile: 'container-release',
      graph: 'docs/graphify-out',
    },
    {
      name: 'cyberia-client',
      repository: 'underpostnet/cyberia-client',
      profile: 'container-release',
      graph: 'docs/graphify-out',
    },
  ],
  graphify: true,
  sourcePaths: [],
  privateConfPaths: [],
  templatePaths: [
    '/src/grpc/cyberia',
    '/src/client/ssr/views/CyberiaServerMetrics.js',
    '/src/client/ssr/views/Cyberia404.js',
    '/src/client/ssr/head/CyberiaPublicCss.js',
    '/src/client/ssr/body/CyberiaPublicLanding.js',
    '/src/client/public/cyberia-public',
    '/test/cyberia',
    '/test/object-layer',
    '/test/item-ledger',
    '/test/cryptokoyn',
    '/src/projects/cyberia',
    '/src/runtime/cyberia-server',
    '/src/runtime/cyberia-client',
    '/src/runtime/engine-cyberia',
    '/src/api/cyberia-server-defaults',
    '/.github/workflows/docker-image.cyberia-client.ci.yml',
    '/.github/workflows/docker-image.cyberia-client.dev.ci.yml',
    '/.github/workflows/docker-image.cyberia-server.ci.yml',
    '/.github/workflows/docker-image.cyberia-server.dev.ci.yml',
    '/.github/workflows/cyberia-client.cd.yml',
    '/.github/workflows/cyberia-server.cd.yml',
    '/.github/workflows/coverall.cyberia.ci.yml',
    '/bin/cyberia.js',
    // The deploy scripts `release build` mirrors into each generated instance
    // repository. The base template drops the whole `deploy/` tree, so the product CLI only has
    // them if it packages them here.
    '/deploy/cyberia-client',
    '/deploy/cyberia-server',
  ],
  moves: [],
  copies: [
    ['./src/runtime/engine-cyberia/docker-compose.yml', './docker-compose.yml'],
    ['./src/runtime/engine-cyberia/compose.env', './.env.example'],
    ['./src/runtime/engine-cyberia/.', './'],
  ],
  keywords: [
    'cyberia',
    'cyberia-cli',
    'engine-cyberia',
    'sidecar',
    'data-layer',
    'object-layer',
    'atlas-sprite-sheet',
    'ipfs',
    'erc-1155',
    'object-layer-token',
    'hardhat',
    'hyperledger-besu',
    'blockchain',
    'web3',
    'underpost-platform',
    'mmorpg',
  ],
  description:
    'Cyberia CLI — toolchain for the Cyberia MMO data layer, content pipeline, persistence, gRPC services, and ERC-1155 lifecycle on Hyperledger Besu.',
};
