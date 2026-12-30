/**
 * Cyberia CLI content catalog.
 *
 * A per-deploy product catalog: pure data, loaded dynamically by deploy id via
 * {@link module:packages/underpost-cli/src/server/build/catalog.js} so the base build and template assembly never
 * statically depend on it. Exports the uniform product-catalog shape:
 *
 *   - `sourcePaths`       — engine paths the deploy's source repo owns (`engine-<id>` public,
 *                           `engine-<id>-private` private); the engine tree is their working copy.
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
 *   - `capabilities`      — what Core reads from this product: its IPFS node, its development images, its version
 *                           files, the database keys of its data release, the application keys of its
 *                           workload environment, the modules of its hooks, its image build, the host operations of
 *                           its private release and its own CD workflow.
 *
 * The `package*` fields are the single declaration of what this product's manifests carry:
 * every generated manifest — the deploy's `engine-private/conf/<id>/package.json`, the product
 * repository's, and the published instance copy — is built from them by
 * {@link module:packages/underpost-cli/src/server/build/package.js}. Nothing else may name them.
 *
 * @module src/projects/cyberia/catalog-cyberia.js
 * @namespace CyberiaCatalog
 */

const DEPLOY_ID = 'dd-cyberia';
const DOCKER_COMPOSE_ID = 'cyberia';

const dockerScript = (action, flags = '') =>
  `underpost docker-compose --${action}${flags} --deploy-id ${DEPLOY_ID} --docker-compose-id ${DOCKER_COMPOSE_ID}`;

const PACKAGE_SCRIPTS = {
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
};

const CHAIN_TRANSACTIONS = [
  'deploy-contract',
  'register',
  'batch-register',
  'mint',
  'transfer',
  'burn',
  'pause',
  'unpause',
];

export default {
  schemaVersion: 1,
  displayName: 'Cyberia',
  runtime: 'express',
  // The image starts the Express runtime; the operator CLIs stay on the hosts.
  entryPoints: ['src/runtime/express/server.js'],
  buildTargets: ['runtime-image'],
  nodeVersion: '24.x',
  // The modules of this product with a computed import, and what each loads; the Express runtime declares its own.
  computedImports: {
    'src/projects/cyberia/instance/seed-audio.js': 'src/dispatcher.js of the optional cyberia-audio checkout',
  },
  // The files the runtime reads by path: the Express runtime declares its own.
  runtimeFiles: ['src/api/file/file.ref.json', 'src/client/ssr/mailer/*.js', 'src/grpc/cyberia/cyberia.proto'],
  packageName: 'cyberia',
  // The product package exposes its own command only: the underpost command belongs to the underpost package.
  packageBin: { cyberia: 'bin/index.js' },
  // Packages that the APIs of this product import and the engine manifest does not declare.
  packageDependencies: {
    'maxrects-packer': '^2.7.3',
    passport: '^0.7.0',
    'passport-google-oauth20': '^2.0.0',
    pngjs: '^7.0.0',
    sharp: '^0.35.5',
  },
  packageScripts: PACKAGE_SCRIPTS,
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
  capabilities: {
    ipfs: { replicas: 1 },
    images: [
      { instance: 'mmo-server', environment: 'development', name: 'underpost/cyberia-server-dev' },
      { instance: 'mmo-client', environment: 'development', name: 'underpost/cyberia-client-dev' },
    ],
    release: {
      versionFiles: [
        { file: 'src/projects/cyberia/readme.md', patterns: ['socket-badge'] },
        { file: 'src/runtime/engine-cyberia/docker-compose.yml', patterns: ['compose-tag'] },
        {
          file: 'engine-private/conf/dd-cyberia/docker-compose/cyberia/docker-compose.yml',
          patterns: ['compose-tag'],
          optional: true,
        },
        { file: 'bin/cyberia.js', patterns: ['dev-image'] },
      ],
    },
    database: { keys: ['DB_NAME_CYBERIA', 'DB_NAME_CYBERIA_CONTENT'] },
    environment: {
      keys: ['CYBERIA_SERVER_API_KEY', 'CYBERIA_SESSION_MODE'],
      // The exact keys each instance runtime reads: its own code and its command line.
      instances: {
        'cyberia-server': [
          'APP_ENV',
          'CONTAINER_DEPLOY_ID',
          'CYBERIA_AUTH_TIMEOUT_SEC',
          'CYBERIA_BASE_PATH',
          'CYBERIA_CORS_ALLOWED_ORIGINS',
          'CYBERIA_DATA_SERVER_URL',
          'CYBERIA_DISABLE_CONNECTION_LIMITS',
          'CYBERIA_DRAIN_TIMEOUT_SEC',
          'CYBERIA_HOT_RELOAD_GRPC_ADDRESS',
          'CYBERIA_PROBLEM_BASE_URI',
          'CYBERIA_PUBLIC_URL',
          'CYBERIA_SERVER_API_KEY',
          'CYBERIA_SESSION_MODE',
          'ENGINE_GRPC_RELOAD_INTERVAL_SEC',
          'GOMEMLIMIT',
          'INSTANCE_CODE',
          'LOG_LEVEL',
          'SERVER_PORT',
          'STATIC_DIR',
        ],
        'cyberia-client': ['CONTAINER_DEPLOY_ID', 'CYBERIA_BASE_PATH', 'CYBERIA_DATA_SERVER_URL', 'CYBERIA_WS_ORIGIN'],
      },
    },
    hooks: { composeStacks: 'compose-stack.js', instanceEnv: 'instance-data.js', ssrData: 'instance-data.js' },
    build: {
      strategy: 'project-hook',
      image: 'underpost/engine-cyberia',
      dockerfile: 'src/runtime/engine-cyberia/Dockerfile.staged',
      sources: ['cyberia-deployment', 'cyberia-content'],
      // The Dockerfile builds the client from the locked sources: a production pod only runs it.
      client: 'image',
      // TypeDoc of the engine image peaks at 2.4 GB RSS: its container share of a 5 GiB limit holds that and a margin.
      // The server and client archives are under 200 MiB: 4 GiB holds their build layers, archive and SBOM rootfs.
      resources: { engine: { memory: '5g' }, server: { disk: '4g' }, client: { disk: '4g' } },
      endpoints: [
        { host: 'registry-1.docker.io', category: 'oci-registry' },
        { host: 'auth.docker.io', category: 'oci-registry' },
        { host: 'production.cloudflare.docker.com', category: 'oci-registry' },
        { host: 'production.cloudfront.docker.com', category: 'oci-registry' },
        { host: 'registry.npmjs.org', category: 'npm-registry' },
        { host: 'proxy.golang.org', category: 'go-proxy' },
        { host: 'sum.golang.org', category: 'go-checksum' },
        { host: 'dl.rockylinux.org', category: 'rpm-repository' },
        { host: 'dl.fedoraproject.org', category: 'rpm-repository' },
        { host: 'download1.rpmfusion.org', category: 'rpm-repository' },
        { host: 'nodejs.org', category: 'tool-archive' },
      ],
    },
    rollout: { baselineReplicas: 1, timeoutResponse: '10000ms' },
    // The runtime-indexes Job and the content release run beside the engine, server and client of the release.
    releaseGroup: { components: ['data', 'content'] },
    // What a private release runs with the packages of this product on its control node.
    hostOperations: {
      'validate-domains': {
        command: ['run-workflow', 'validate-domains', '--env', 'production'],
        component: 'engine',
        values: ['PORT', 'OBJECT_LAYER_API_ORIGIN', 'DB_NAME_CYBERIA', 'DB_NAME_CYBERIA_CONTENT'],
        presence: ['DOMAIN_API_SERVICE_KEY'],
      },
    },
    cdWorkflow: '.github/workflows/engine-cyberia.cd.yml',
    // The platform operation of each command of bin/cyberia: the deployment inventory and the audit resolve it.
    commands: {
      stats: 'product.local',
      'stat-contract': 'product.local',
      debug: 'product.local',
      'content status': 'product.local',
      'content audit': 'db.read',
      'content import': 'db.change',
      'content object-layer': 'db.change',
      'content object-layer --show-atlas-sprite-sheet': 'db.read',
      'content object-layer --show-frame': 'db.read',
      'content audio': 'db.change',
      'content release prepare': 'repository.fetch',
      'content release build': 'db.change',
      'content release validate': 'db.change',
      'content release retire': 'app.change',
      'content release promote': 'app.change',
      'content release rollback': 'app.change',
      'content release live-changes': 'db.read',
      'content release status': 'db.read',
      'content release inspect': 'db.read',
      'content release prune': 'db.change',
      'content release rebase': 'db.change',
      'content release activate': 'db.read',
      'content baseline capture': 'db.export',
      'content baseline list': 'db.read',
      'content baseline inspect': 'db.read',
      'content baseline verify': 'db.verify',
      'content baseline download': 'db.read',
      'content baseline restore': 'db.import',
      'content baseline prune': 'db.prune',
      'content catalog check': 'db.read',
      'content catalog reconcile': 'db.change',
      'content map-registry': 'db.read',
      'content map-registry --apply': 'db.change',
      'content skill migrate': 'db.change',
      'content population migrate': 'db.change',
      'content population prune': 'db.change',
      'content saga list': 'db.read',
      'content saga inspect': 'db.read',
      'content saga check': 'db.read',
      'content saga consolidate': 'db.change',
      'content saga sync': 'db.read',
      'content saga sync --apply': 'db.change',
      'content source export-live': 'db.read',
      'content workspace inspect': 'db.read',
      'content workspace import': 'db.change',
      'content workspace drop': 'db.change',
      'content workspace reset': 'db.change',
      'content lifecycle observe': 'host.diagnose',
      'content lifecycle doctor': 'host.diagnose',
      'content lifecycle list': 'db.read',
      'content lifecycle plan': 'db.read',
      'content lifecycle handoff': 'db.read',
      'content lifecycle inspect': 'db.read',
      'content lifecycle start': 'db.change',
      'content lifecycle verify': 'db.change',
      'content lifecycle cancel': 'db.change',
      'content lifecycle share': 'run.expose',
      'content lifecycle revoke-share': 'run.expose',
      'instance list': 'db.read',
      'instance snapshot': 'db.read',
      'instance snapshot --import': 'db.change',
      'instance hints': 'db.read',
      'instance hints --import': 'db.change',
      'instance hints --seed-defaults': 'db.change',
      'instance hints --drop': 'db.change',
      'ipfs migrate': 'db.change',
      'runtime-indexes': 'db.read',
      'runtime-indexes --apply': 'db.change',
      'player held': 'db.read',
      'player rebind-held': 'db.change',
      'cache status': 'app.read',
      'cache clear': 'app.change',
      'chain compile': 'product.local',
      'chain test': 'product.local',
      'chain generate-manifests': 'product.local',
      'chain key-gen': 'product.local',
      'chain deploy': 'deploy.apply',
      'chain remove': 'deploy.remove',
      'chain status': 'app.read',
      'chain balance': 'app.read',
      'chain set-coinbase': 'secret.change',
      ...Object.fromEntries(CHAIN_TRANSACTIONS.map((verb) => [`chain ${verb}`, 'chain.transaction'])),
      'chain bind': 'db.change',
      'chain index': 'db.change',
      'chain reconcile': 'db.change',
      'run-workflow validate-domains': 'product.local',
      'run-workflow build-server-dashboard': 'product.local',
      'run-workflow build-status-page': 'product.local',
      'run-workflow build-cyberia-404': 'product.local',
      'run-workflow test': 'test.local',
      'run-workflow seed-audio': 'docker-compose.run',
      'run-workflow seed-universe': 'docker-compose.run',
      'run-workflow dev-env': 'docker-compose.run',
      ...Object.fromEntries(Object.keys(PACKAGE_SCRIPTS).map((name) => [`run-workflow ${name}`, 'docker-compose.run'])),
      'run-workflow setup-workspace': 'repository.clone',
      'run-workflow cluster': 'run.cluster',
      'run-workflow deploy': 'github.dispatch',
      'release list': 'product.local',
      'release build': 'product.local',
      'release build --cycle': 'db.change',
      'release lock': 'product.local',
      'release lock --cycle': 'db.change',
      'release verify': 'product.local',
      'release clean': 'product.local',
      'release publish --dry-run': 'repository.fetch',
      'release publish --channel private': 'repository.push-private',
      'release publish --channel public': 'repository.push-public-source',
    },
  },
  sourcePaths: [],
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
    ['./src/runtime/engine-cyberia/compose.env.example', './.env.example'],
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
