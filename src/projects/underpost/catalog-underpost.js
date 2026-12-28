/**
 * Underpost platform content catalog — the base `pwa-microservices-template`.
 *
 * @module src/projects/underpost/catalog-underpost.js
 * @namespace UnderpostCatalog
 */

/**
 * Workflow, service and secret scan policy files re-added to the template after the engine-only strip.
 * @constant {string[]}
 * @memberof UnderpostCatalog
 */
const TEMPLATE_RESTORE_PATHS = [
  './.gitleaks.toml',
  `./.github/workflows/pwa-microservices-template-page.cd.yml`,
  `./.github/workflows/pwa-microservices-template-test.ci.yml`,
  `./.github/workflows/npmpkg.ci.yml`,
  `./.github/workflows/ghpkg.ci.yml`,
  `./.github/workflows/gitlab.ci.yml`,
  `./.github/workflows/publish.ci.yml`,
  `./.github/workflows/release.cd.yml`,
  `./deploy/lib`,
  './deploy/target.sh',
  './deploy/pwa-microservices-template',
  './src/client/services/user/GuestService.js',
  './src/client/ssr/body/CustomPage.js',
  './src/api/user/guest.service.js',
  './src/ws/io-interface.js',
  './src/ws/io-server.js',
  './manifests/deployment/dd-default-development',
];

/**
 * Template checkout entries a rebuild keeps. Everything else is reconstructed from
 * the engine tree, so a file the engine no longer produces cannot survive a build.
 * @constant {string[]}
 * @memberof UnderpostCatalog
 */
const TEMPLATE_PRESERVED_ENTRIES = ['.git', 'node_modules'];

/**
 * npm keywords for the standalone Underpost platform / template package.
 * @constant {string[]}
 * @memberof UnderpostCatalog
 */
const TEMPLATE_KEYWORDS = [
  'underpost',
  'underpost-platform',
  'cli',
  'toolchain',
  'ci-cd',
  'devops',
  'kubernetes',
  'k3s',
  'kubeadm',
  'lxd',
  'baremetal',
  'container-orchestration',
  'image-management',
  'pwa',
  'workbox',
  'microservices',
];

/**
 * npm description for the standalone Underpost platform / template package.
 * @constant {string}
 * @memberof UnderpostCatalog
 */
const TEMPLATE_DESCRIPTION =
  'Underpost Platform — end-to-end CI/CD and application-delivery toolchain CLI. Covers bare metal, Kubernetes, K3s, kubeadm, LXD, container/image orchestration, secrets, databases, cron jobs, monitoring, SSH, runners, PWA + Workbox delivery, and release orchestration. Extensible via downstream CLIs.';

/**
 * The code graph of the engine: its directory and the graph files it commits. `graph.json` stays
 * local. The template carries no engine graph: it describes the engine tree.
 * @constant {{out: string, files: string[]}}
 * @memberof UnderpostCatalog
 */
const ENGINE_GRAPH = Object.freeze({ out: 'docs/graphify-out', files: Object.freeze(['GRAPH_REPORT.md']) });

/**
 * The version of the application template archive (`underpost package --application-template`). A change of the
 * template files or of its generated manifest bumps it.
 * @constant {string}
 * @memberof UnderpostCatalog
 */
const TEMPLATE_VERSION = '1.0.0';

export {
  TEMPLATE_RESTORE_PATHS,
  TEMPLATE_VERSION,
  TEMPLATE_PRESERVED_ENTRIES,
  TEMPLATE_KEYWORDS,
  TEMPLATE_DESCRIPTION,
  ENGINE_GRAPH,
};
