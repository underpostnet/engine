/**
 * The operation catalog of the CLI. Each command route says which operations the action it selects is, and each
 * operation says its class, effect, provider, risk, scope dimensions and the roles that grant it. The permission of an
 * operation is its id. The authorization service reads only this catalog: no command decides its own access.
 * @module packages/underpost-cli/src/server/auth/operation-registry.js
 * @namespace AuthOperationRegistry
 */

import crypto from 'node:crypto';
import { parseRepositoryName } from '@underpostnet/runtime/repository';
import { EXECUTOR_ACTIONS } from './executor-actions.js';

/**
 * The classes of an operation: `local-development` needs no grant; `provider-managed` is a read from a provider, or a
 * write to a public source repository, which the gate records and its provider decides; `operational-protected` and
 * `read-only-operational` need a role that grants the operation, or the authority. A write to a private repository
 * of the platform, a repository lifecycle change and a deployment dispatch are protected.
 * @constant
 * @memberof AuthOperationRegistry
 */
const CLASSES = Object.freeze({
  LOCAL: 'local-development',
  PROTECTED: 'operational-protected',
  PROVIDER: 'provider-managed',
  READ: 'read-only-operational',
});

/** The scope dimensions of a grant. A dimension an operation needs and the target lacks grants nothing. */
const SCOPE_DIMENSIONS = Object.freeze(['deployIds', 'environments', 'instanceIds', 'nodeIds']);

const EFFECTS = Object.freeze([
  'local-read',
  'local-write',
  'provider-read',
  'host-read',
  'host-write',
  'cluster-read',
  'cluster-write',
  'credential-change',
  'external-publish',
]);

const RISKS = Object.freeze(['read', 'write', 'destructive', 'credential', 'production']);

/**
 * The roles. The root-workstation authority is no role: it is the policy authority binding.
 * @constant
 * @memberof AuthOperationRegistry
 */
const ROLES = Object.freeze({
  'cluster-viewer': 'reads cluster, node, deployment and operational status',
  'deployment-viewer': 'lists the Deployments of its deploy ids and whether they serve, and reads nothing else',
  'workload-operator': 'deploys, syncs, promotes, stops and configures approved workloads',
  'infrastructure-operator': 'bootstraps clusters, datastores, namespaces, TLS, ingress, images and LXD',
  'network-operator': 'WireGuard, HAProxy, firewall, forward proxy and edge egress',
  'host-operator': 'Unix accounts, SSH service, host configuration, permissions and fleet dispatch',
  'secrets-operator': 'the SOPS secret lifecycle and its projection into the cluster',
  'data-operator': 'database backups, restores, collections and metadata',
  'cron-operator': 'cron jobs and CronJob publication',
  'observability-operator': 'monitoring, events, alerting and runtime state',
  'baremetal-commissioner': 'the MAAS controller host: its services, machine images, machine records and boot files',
  'baremetal-operator':
    'the commissioning sessions of signed plans on a MAAS provisioning controller: delivery, address, start, records',
  'nfs-root-operator':
    'on the NFS target of network-root nodes: stores, exports, activates and restores their releases',
  'lxd-host-operator':
    'on a hypervisor: its LXD host, the VMs of its signed topology plan, and the join tokens of its K3s server VM',
  'private-release-operator': 'plans, acquires, builds, transfers and verifies private releases',
  'private-release-importer': 'imports the verified images of a private release into the runtime of a workload node',
  'private-release-build-agent':
    'on a build node: reports its builder, receives the signed plan and sources of one release, builds its images and returns them',
  'private-release-approver': 'approves a signed private release plan',
  'private-release-deployer':
    'on the control node: deploys one approved private release, and each operation of its release-group script',
  'public-release-operator': 'publishes client bundles and assets to the object store',
  'fleet-sync-operator': 'converges one fleet node: its deployment set, its policy and the steps of its node role',
  'cluster-membership-issuer':
    'on a control-plane node: issues and revokes the bootstrap token of one join and reads the membership of a node',
  'cluster-membership-joiner': 'on its own node: the Kubernetes host prerequisites and the typed join of that node',
  'cluster-lifecycle-operator':
    'on its own node: its inventory and the steps of a signed cluster lifecycle plan that name the node',
});

const VIEWER = 'cluster-viewer';
const DEPLOYMENT_VIEWER = 'deployment-viewer';

const local = (domain, effect = 'local-write') => ({
  class: CLASSES.LOCAL,
  domain,
  effect,
  risk: effect === 'local-read' ? 'read' : 'write',
  provider: 'local',
  roles: [],
  scopes: [],
});

const provided = (domain, provider, { effect = 'external-publish', risk = 'write' } = {}) => ({
  class: CLASSES.PROVIDER,
  domain,
  effect,
  risk,
  provider,
  roles: [],
  scopes: [],
});

const viewer = (domain, { effect = 'cluster-read', provider = 'kubernetes', scopes = ['nodeIds'], roles } = {}) => ({
  class: CLASSES.READ,
  domain,
  effect,
  risk: 'read',
  provider,
  roles: roles ?? [VIEWER],
  scopes,
});

/** A protected operation. `workload: true` registers it for a pod that declares its workload identity. */
const guarded = (
  domain,
  roles,
  { effect, provider, scopes, risk = 'write', capabilities = [], confirmation = false, workload = false },
) => ({
  class: CLASSES.PROTECTED,
  domain,
  effect,
  risk,
  provider,
  roles,
  scopes,
  capabilities,
  confirmation,
  ...(workload ? { workload: true } : {}),
});

/** An operation only the root-workstation authority runs: it changes the policy, its trust or the control plane. */
const authorityOnly = (domain, { effect = 'credential-change', provider = 'underpost', risk = 'credential' } = {}) => ({
  class: CLASSES.PROTECTED,
  domain,
  effect,
  risk,
  provider,
  roles: [],
  scopes: [],
  assignable: false,
});

/** An operation only product commands reach: the `commands` capability of a product catalog names it. */
const productOperation = (operation) => ({ ...operation, product: true });

/** An operation the CLI runs for no actor, the authority included: `refused` says what to do instead. */
const refused = (domain, reason, { effect = 'external-publish', provider = 'git', risk = 'production' } = {}) => ({
  class: CLASSES.PROTECTED,
  domain,
  effect,
  risk,
  provider,
  roles: [],
  scopes: [],
  assignable: false,
  refused: reason,
});

const WORKLOAD = ['workload-operator'];
const INFRA = ['infrastructure-operator'];
const NETWORK = ['network-operator'];
const HOST = ['host-operator'];
const DATA = ['data-operator'];
const OBSERVABILITY = ['observability-operator'];
const RELEASE = ['private-release-operator'];
const IMPORTER = ['private-release-importer'];
const BUILD_AGENT = ['private-release-build-agent'];
const DEPLOYER = ['private-release-deployer'];
const BAREMETAL = ['baremetal-commissioner'];
const OPERATOR = ['baremetal-operator'];
const NFS_ROOT = ['nfs-root-operator'];
const FLEET = ['fleet-sync-operator'];
const HYPERVISOR = ['lxd-host-operator'];
const ISSUER = ['cluster-membership-issuer'];
const JOINER = ['cluster-membership-joiner'];
const LIFECYCLE = ['cluster-lifecycle-operator'];

const hostWrite = (roles, extra = {}) => ({ effect: 'host-write', provider: 'unix', scopes: ['nodeIds'], ...extra });
const clusterWrite = (extra = {}) => ({
  effect: 'cluster-write',
  provider: 'kubernetes',
  scopes: ['nodeIds'],
  ...extra,
});
const workloadWrite = (extra = {}) => ({
  effect: 'cluster-write',
  provider: 'kubernetes',
  scopes: ['deployIds', 'environments'],
  ...extra,
});
/** A credential of a K3s cluster that the host of its server VM gives. */
const HYPERVISOR_CREDENTIAL = hostWrite(HYPERVISOR, {
  effect: 'credential-change',
  provider: 'lxd',
  risk: 'credential',
  capabilities: ['lxd-vm-host'],
});
/** A write to one instance family of a deployment: a grant of its deployment alone does not hold a sibling. */
const instanceWrite = (extra = {}) => workloadWrite({ scopes: ['deployIds', 'instanceIds', 'environments'], ...extra });
const dataOperation = (extra = {}) => ({
  effect: 'cluster-write',
  provider: 'kubernetes',
  scopes: ['deployIds'],
  ...extra,
});

/** The jobs of `cron`: each runs as its own operation. */
const CRON_JOBS = Object.freeze(['dns', 'backup', 'vultr']);

/** The runners of `run`, with the operation each one is. */
const RUNNERS = Object.freeze({
  'deploy-state': 'run.deploy-state',
  sync: 'run.sync',
  deploy: 'run.deploy',
  promote: 'run.promote',
  instance: 'run.instance',
  'instance-promote': 'run.instance-promote',
  stop: 'run.stop',
  'instance-build-manifest': 'run.instance-build-manifest',
  'template-deploy': 'run.template-deploy',
  'ssh-deploy': 'run.ssh-deploy',
  pull: 'run.pull',
  cluster: 'run.cluster',
  'get-traffic': 'run.get-traffic',
  expose: 'run.expose',
  'deploy-job': 'run.deploy-job',
});

/**
 * Every operation, by id.
 * @constant
 * @memberof AuthOperationRegistry
 */
const OPERATIONS = Object.freeze({
  // Scaffolding, configuration authoring and builds: they change the checkout only.
  'repository.new': local('local'),
  'repository.new-api': local('local'),
  'repository.new-ws': local('local'),
  'config.cluster-folder': local('config'),
  'config.template-build': local('config'),
  'config.template-clean': local('config'),
  'config.default-conf': local('config'),
  'config.sync-env-port': authorityOnly('config', { effect: 'local-write', provider: 'local' }),
  'site.create': local('config'),
  'site.clone-client': local('config'),
  'site.clone-route': local('config'),
  'site.add-api': local('config'),
  'site.add-component': local('config'),
  'client.build': local('build'),
  'static.build': local('build'),
  'start.build': local('build'),
  'start.run': local('runtime'),
  'install.dependencies': local('build'),
  'package.manifest': local('build'),
  'package.inspect': local('build', 'local-read'),
  'graphify.build': local('build'),
  'graphify.check': local('build', 'local-read'),
  'socketsecurity.audit': local('build', 'local-read'),
  'socketsecurity.fix': local('build'),
  'release.local': local('release'),
  'product.local': productOperation(local('product')),
  'test.local': local('test'),
  'sandbox.run': local('sandbox'),
  'docker-compose.run': local('sandbox'),
  'contract.read': local('contract', 'local-read'),
  'contract.run': local('contract'),
  'root.read': local('runtime', 'local-read'),
  'repository.status': local('repository', 'local-read'),
  'repository.commit': local('repository'),
  'repository.discard': local('repository'),
  'repository.init': local('repository'),
  'github.pr-check': local('repository', 'local-read'),
  'host.permissions.audit': local('host', 'local-read'),
  'host.config.local': local('host'),
  'host.tmp.read': local('host', 'local-read'),
  'host.tmp.clean': local('host'),
  'app.local': local('config'),
  'secret.clean': local('secrets'),
  'state.local': local('observability'),
  'image.build': local('build'),
  'image.local': local('build'),
  'pwa.bundle.local': local('build'),
  'cron.manifest': local('workload'),
  'fs.pull': local('build'),
  'deployment.check-pod': local('release', 'local-read'),
  'private-release.show': local('release', 'local-read'),
  'private-release.builder-check': local('release', 'local-read'),
  'private-release.deployer-evidence': local('release', 'local-read'),
  'deployment.show': local('release', 'local-read'),

  // The local view of the auth domain itself.
  'auth.session': local('auth'),
  'auth.read': local('auth', 'local-read'),

  // Reads from a provider, and writes to a public source repository: the provider decides, under its branch
  // protection and the pull request protocol. The trust root of a host is Unix root's: the gate allows uid 0 only.
  'repository.clone': provided('repository', 'git', { effect: 'provider-read', risk: 'read' }),
  'repository.fetch': provided('repository', 'git', { effect: 'provider-read', risk: 'read' }),
  'repository.pull': provided('repository', 'git', { effect: 'provider-read', risk: 'read' }),
  'repository.push': provided('repository', 'git'),
  'repository.sync': provided('repository', 'git', { effect: 'provider-read' }),
  'github.read': provided('repository', 'github', { effect: 'provider-read', risk: 'read' }),
  'github.dispatch': provided('repository', 'github'),
  'github.merge-dependabot': provided('repository', 'github'),
  'release.publish': provided('release', 'github'),
  'run.template-deploy': provided('release', 'github'),
  'auth.bootstrap': provided('auth', 'unix-root', { effect: 'credential-change', risk: 'credential' }),
  'auth.trust': provided('auth', 'unix-root', { effect: 'credential-change', risk: 'credential' }),
  'auth.reconcile': provided('auth', 'unix-root', { effect: 'credential-change', risk: 'credential' }),

  // The policy, the private repositories of the platform and the repository lifecycle: only the root-workstation
  // authority changes them. The provider still checks its own credential.
  'auth.users.change': authorityOnly('auth'),
  'auth.workloads.change': authorityOnly('auth'),
  'auth.confirm': authorityOnly('auth', { effect: 'credential-change', risk: 'destructive' }),
  'auth.authority.rotate': authorityOnly('auth'),
  'control-plane.publish': authorityOnly('release', {
    effect: 'external-publish',
    provider: 'github',
    risk: 'production',
  }),
  'repository.push-public-source': refused(
    'repository',
    'the public engine changes only through a merged pull request: push a branch, then open a pull request',
  ),
  'repository.push-private': authorityOnly('repository', {
    effect: 'external-publish',
    provider: 'git',
    risk: 'production',
  }),
  'repository.create': authorityOnly('repository', {
    effect: 'external-publish',
    provider: 'github',
    risk: 'production',
  }),
  'config.sync-private': authorityOnly('config', {
    effect: 'external-publish',
    provider: 'github',
    risk: 'credential',
  }),
  'config.purge': authorityOnly('config', { effect: 'external-publish', provider: 'github', risk: 'destructive' }),

  // A dispatch of the CD workflow of a deployment: GitHub decides the dispatch, the executor decides its request.
  'run.ssh-deploy': guarded('release', WORKLOAD, {
    effect: 'external-publish',
    provider: 'github',
    scopes: ['deployIds', 'environments'],
    risk: 'production',
  }),

  // Cluster bootstrap and lifecycle on this host.
  'cluster.info': viewer('cluster'),
  'cluster.init': guarded('cluster', INFRA, clusterWrite({ effect: 'host-write', risk: 'production' })),
  'cluster.reset': guarded(
    'cluster',
    INFRA,
    clusterWrite({ effect: 'host-write', risk: 'destructive', confirmation: true }),
  ),
  'cluster.host': guarded('cluster', [...INFRA, ...JOINER], hostWrite(INFRA)),
  // The typed membership of a commissioned node: the token on the control plane, the join on the node.
  'cluster.membership-token': guarded(
    'cluster',
    [...INFRA, ...ISSUER],
    clusterWrite({ effect: 'credential-change', risk: 'credential' }),
  ),
  'cluster.membership-read': viewer('cluster', { roles: [VIEWER, ...INFRA, ...ISSUER] }),
  'cluster.membership-join': guarded(
    'cluster',
    [...INFRA, ...JOINER],
    clusterWrite({ effect: 'host-write', risk: 'production' }),
  ),
  // A cluster lifecycle plan: the authority signs and applies it; each node runs only the steps that name it.
  'cluster.lifecycle-read': viewer('cluster', { roles: [VIEWER, ...INFRA] }),
  'cluster.lifecycle-plan': authorityOnly('cluster', {
    effect: 'local-write',
    provider: 'kubernetes',
    risk: 'production',
  }),
  'cluster.lifecycle-apply': authorityOnly('cluster', {
    effect: 'cluster-write',
    provider: 'kubernetes',
    risk: 'production',
  }),
  'cluster.lifecycle-inventory': viewer('cluster', {
    effect: 'host-read',
    provider: 'unix',
    roles: [VIEWER, ...LIFECYCLE],
  }),
  'cluster.lifecycle-maintain': guarded('cluster', LIFECYCLE, hostWrite(LIFECYCLE, { risk: 'production' })),
  'cluster.host-uninstall': guarded('cluster', INFRA, hostWrite(INFRA, { risk: 'destructive' })),
  'cluster.datastore': guarded('cluster', INFRA, clusterWrite()),
  'cluster.datastore-reset': guarded(
    'cluster',
    [...INFRA, ...DATA],
    clusterWrite({ risk: 'destructive', confirmation: true }),
  ),
  'cluster.platform': guarded('cluster', INFRA, clusterWrite()),
  'cluster.network': guarded('cluster', [...INFRA, ...NETWORK], clusterWrite()),
  'cluster.observability': guarded('cluster', [...INFRA, ...OBSERVABILITY], clusterWrite()),
  // The cluster admin credential: no role hands it to another account.
  'cluster.credentials': authorityOnly('cluster', { provider: 'kubernetes' }),
  // The authority gives the root of a node the access to a further cluster.
  'cluster.access': guarded('cluster', FLEET, hostWrite(FLEET, { effect: 'credential-change', risk: 'credential' })),
  'run.cluster': guarded('cluster', INFRA, clusterWrite({ risk: 'production', confirmation: true })),
  'namespace.read': viewer('cluster', { scopes: ['environments'], roles: [VIEWER, ...DEPLOYER] }),
  'namespace.change': guarded('cluster', INFRA, {
    effect: 'cluster-write',
    provider: 'kubernetes',
    scopes: ['environments'],
    risk: 'production',
  }),
  'namespace.migrate': guarded('cluster', INFRA, {
    effect: 'cluster-write',
    provider: 'kubernetes',
    scopes: ['environments'],
    risk: 'destructive',
    confirmation: true,
  }),
  'tls.read': viewer('tls', { scopes: ['environments'] }),
  'tls.change': guarded('tls', INFRA, {
    effect: 'cluster-write',
    provider: 'kubernetes',
    scopes: ['environments'],
    risk: 'production',
  }),
  'ingress.read': viewer('ingress', { scopes: ['environments'] }),
  'ingress.change': guarded('ingress', [...INFRA, ...NETWORK], {
    effect: 'cluster-write',
    provider: 'kubernetes',
    scopes: ['environments'],
    risk: 'production',
  }),
  'ingress.hosts': guarded('ingress', [...INFRA, ...NETWORK], hostWrite(INFRA)),
  'lxd.read': viewer('lxd', { effect: 'host-read', provider: 'lxd' }),
  'lxd.change': guarded('lxd', INFRA, hostWrite(INFRA, { provider: 'lxd' })),
  'lxd.power': guarded('lxd', [...INFRA, ...HYPERVISOR], hostWrite(INFRA, { provider: 'lxd' })),
  'lxd.destroy': guarded('lxd', INFRA, hostWrite(INFRA, { provider: 'lxd', risk: 'destructive', confirmation: true })),
  // The LXD host and the VMs of a signed topology plan, on the hypervisor that the plan names.
  'hypervisor.read': viewer('lxd', { effect: 'host-read', provider: 'lxd', roles: [VIEWER, ...HYPERVISOR] }),
  'hypervisor.reconcile': guarded(
    'lxd',
    HYPERVISOR,
    hostWrite(HYPERVISOR, { provider: 'lxd', risk: 'production', capabilities: ['lxd-vm-host'] }),
  ),
  'hypervisor.join-token': guarded('lxd', HYPERVISOR, HYPERVISOR_CREDENTIAL),
  'hypervisor.cluster-access': guarded('lxd', HYPERVISOR, HYPERVISOR_CREDENTIAL),
  'image.cluster-load': guarded('image', INFRA, clusterWrite({ effect: 'host-write' })),
  'image.node-runtime': guarded('image', [...INFRA, ...RELEASE], hostWrite(INFRA, { provider: 'openssh' })),
  'image.cluster-read': viewer('image'),
  'docker-compose.install': guarded('sandbox', HOST, hostWrite(HOST)),

  // Workloads.
  'deploy.read': viewer('workload', { scopes: ['deployIds'], roles: [VIEWER, DEPLOYMENT_VIEWER, ...DEPLOYER] }),
  'deploy.logs': viewer('workload', { scopes: ['deployIds'], roles: [...WORKLOAD, ...DEPLOYER] }),
  'deploy.apply': guarded('workload', [...WORKLOAD, ...DEPLOYER], workloadWrite({ risk: 'production' })),
  'deploy.manifest': guarded('workload', [...WORKLOAD, ...DEPLOYER], workloadWrite({ risk: 'credential' })),
  'deploy.sync': guarded('workload', [...WORKLOAD, ...DEPLOYER], workloadWrite()),
  'deploy.remove': guarded('workload', WORKLOAD, workloadWrite({ risk: 'destructive', confirmation: true })),
  'deploy.static': guarded('workload', WORKLOAD, workloadWrite()),
  'app.read': viewer('config', { scopes: ['environments'] }),
  'app.change': guarded('config', WORKLOAD, {
    effect: 'cluster-write',
    provider: 'kubernetes',
    scopes: ['deployIds', 'environments'],
    workload: true,
  }),
  'run.deploy-state': viewer('workload', {
    scopes: ['deployIds', 'environments'],
    roles: [VIEWER, ...WORKLOAD, ...RELEASE, ...DEPLOYER],
  }),
  'run.sync': guarded('workload', [...WORKLOAD, ...DEPLOYER], workloadWrite({ risk: 'production' })),
  'run.deploy': guarded('workload', WORKLOAD, workloadWrite({ risk: 'production' })),
  'run.promote': guarded('workload', [...WORKLOAD, ...DEPLOYER], workloadWrite({ risk: 'production' })),
  'run.instance': guarded('workload', [...WORKLOAD, ...DEPLOYER], instanceWrite()),
  'run.instance-promote': guarded('workload', [...WORKLOAD, ...DEPLOYER], instanceWrite({ risk: 'production' })),
  'run.stop': guarded('workload', WORKLOAD, workloadWrite({ risk: 'destructive' })),
  'run.instance-build-manifest': guarded('workload', WORKLOAD, {
    effect: 'cluster-write',
    provider: 'kubernetes',
    scopes: ['deployIds'],
  }),
  'run.pull': guarded('host', HOST, hostWrite(HOST, { provider: 'git' })),
  'run.get-traffic': viewer('workload', { scopes: ['environments'] }),
  'run.expose': guarded('workload', WORKLOAD, {
    effect: 'cluster-read',
    provider: 'kubernetes',
    scopes: ['nodeIds'],
    risk: 'read',
  }),
  'run.deploy-job': guarded('workload', WORKLOAD, {
    effect: 'cluster-write',
    provider: 'kubernetes',
    scopes: ['nodeIds'],
  }),
  'monitor.watch': guarded('observability', [...WORKLOAD, ...OBSERVABILITY], workloadWrite()),
  'monitor.promote': guarded('workload', WORKLOAD, workloadWrite({ risk: 'production' })),
  'test.cluster': guarded('test', WORKLOAD, { effect: 'cluster-write', provider: 'kubernetes', scopes: ['nodeIds'] }),

  // Secrets and configuration projections.
  'secret.read': viewer('secrets', { scopes: ['environments'], roles: [VIEWER, 'secrets-operator'] }),
  'secret.load': guarded('secrets', ['secrets-operator'], {
    effect: 'credential-change',
    provider: 'sops',
    scopes: ['environments'],
    risk: 'credential',
  }),
  'secret.change': guarded('secrets', ['secrets-operator'], {
    effect: 'credential-change',
    provider: 'sops',
    scopes: ['environments'],
    risk: 'credential',
  }),
  'secret.rotate': guarded('secrets', ['secrets-operator'], {
    effect: 'credential-change',
    provider: 'sops',
    scopes: ['environments'],
    risk: 'production',
  }),
  'secret.apply': guarded('secrets', ['secrets-operator'], {
    effect: 'cluster-write',
    provider: 'kubernetes',
    scopes: ['environments'],
    risk: 'credential',
  }),
  'host.config.change': guarded('host', HOST, hostWrite(HOST, { effect: 'credential-change', risk: 'credential' })),
  'host.config.read': viewer('host', { effect: 'host-read', provider: 'unix' }),
  'host.diagnose': viewer('host', {
    effect: 'host-read',
    provider: 'unix',
    roles: [VIEWER, ...OBSERVABILITY, ...FLEET],
  }),
  'host.access.read': viewer('host', { effect: 'host-read', provider: 'unix', roles: FLEET }),
  'host.accounts.password': guarded(
    'host',
    FLEET,
    hostWrite(FLEET, { effect: 'credential-change', provider: 'unix', risk: 'credential' }),
  ),
  'host.permissions.change': guarded('host', HOST, hostWrite(HOST)),
  'state.read': viewer('observability', { scopes: ['environments'] }),
  'state.change': guarded('observability', OBSERVABILITY, {
    effect: 'cluster-write',
    provider: 'kubernetes',
    scopes: ['environments'],
  }),

  // Data.
  'db.read': { ...viewer('data', { scopes: ['deployIds'], roles: [VIEWER, ...DATA] }), workload: true },
  'db.export': guarded('data', DATA, dataOperation({ effect: 'external-publish', provider: 'object-store' })),
  'db.import': guarded('data', DATA, dataOperation({ risk: 'destructive', confirmation: true })),
  'db.verify': guarded(
    'data',
    DATA,
    dataOperation({ effect: 'provider-read', provider: 'object-store', risk: 'read' }),
  ),
  'db.prune': guarded(
    'data',
    DATA,
    dataOperation({ effect: 'external-publish', provider: 'object-store', risk: 'destructive' }),
  ),
  // The retention rule of the host: it keeps the newest backups and each available one inside the age limit.
  'db.retain': guarded('data', DATA, dataOperation({ effect: 'external-publish', provider: 'object-store' })),
  'db.access': guarded('data', DATA, dataOperation({ effect: 'cluster-read', risk: 'read' })),
  'db.change': guarded('data', DATA, dataOperation({ risk: 'destructive', workload: true })),
  'chain.transaction': productOperation(
    guarded(
      'data',
      DATA,
      dataOperation({
        effect: 'external-publish',
        provider: 'besu',
        scopes: ['deployIds', 'environments'],
        risk: 'production',
      }),
    ),
  ),
  'db.replica-set': guarded('data', [...INFRA, ...DATA], clusterWrite()),
  'db.collection.plan': viewer('data', { scopes: ['deployIds'], roles: DATA }),
  'db.collection.change': guarded('data', DATA, dataOperation({ risk: 'destructive', confirmation: true })),
  'metadata.read': guarded('data', DATA, dataOperation({ effect: 'cluster-read', risk: 'read' })),
  'metadata.change': guarded('data', DATA, dataOperation()),

  // Cron.
  ...Object.fromEntries(
    CRON_JOBS.map((job) => [
      `cron.execute.${job}`,
      guarded('workload', ['cron-operator'], {
        effect: job === 'backup' ? 'external-publish' : 'host-write',
        provider: { dns: 'dns', backup: 'object-store', vultr: 'vultr' }[job],
        scopes: ['deployIds'],
        workload: true,
      }),
    ]),
  ),
  'cron.apply': guarded('workload', ['cron-operator', ...FLEET], {
    effect: 'cluster-write',
    provider: 'kubernetes',
    scopes: ['deployIds'],
  }),
  'cron.run-now': guarded('workload', ['cron-operator'], {
    effect: 'cluster-write',
    provider: 'kubernetes',
    scopes: ['deployIds'],
  }),

  // Assets and bundles in the object store.
  'fs.change': guarded('release', ['public-release-operator'], {
    effect: 'external-publish',
    provider: 'object-store',
    scopes: ['deployIds'],
  }),
  'pwa.bundle.publish': guarded('release', ['public-release-operator', ...DEPLOYER], {
    effect: 'external-publish',
    provider: 'object-store',
    scopes: ['deployIds'],
  }),

  // Network and edge.
  'network.host-read': viewer('network', { effect: 'host-read', provider: 'unix' }),
  'network.firewall': guarded('network', NETWORK, hostWrite(NETWORK, { provider: 'iptables' })),
  'network.static-ipv4': guarded('network', NETWORK, hostWrite(NETWORK, { provider: 'networkmanager' })),
  'wireguard.read': viewer('network', { effect: 'host-read', provider: 'wireguard' }),
  'wireguard.key': guarded(
    'network',
    NETWORK,
    hostWrite(NETWORK, { effect: 'credential-change', provider: 'wireguard', risk: 'credential' }),
  ),
  'wireguard.host': guarded('network', [...NETWORK, ...FLEET], hostWrite(NETWORK, { provider: 'wireguard' })),
  'wireguard.destroy': guarded(
    'network',
    NETWORK,
    hostWrite(NETWORK, { provider: 'wireguard', risk: 'destructive', confirmation: true }),
  ),
  'wireguard.topology': guarded(
    'network',
    NETWORK,
    hostWrite(NETWORK, { effect: 'local-write', provider: 'wireguard' }),
  ),
  'wireguard.peers': guarded('network', NETWORK, hostWrite(NETWORK, { provider: 'wireguard' })),
  'haproxy.change': guarded('network', [...NETWORK, ...FLEET], hostWrite(NETWORK, { provider: 'haproxy' })),
  'forward-proxy.change': guarded('network', [...NETWORK, ...FLEET], hostWrite(NETWORK, { provider: 'systemd' })),
  // The listener the unit of `forward-proxy.change` runs: it changes nothing, and the root-owned unit decides it runs.
  'forward-proxy.serve': provided('network', 'systemd', { effect: 'host-read', risk: 'read' }),
  // The dispatch of the fleet from this host: each node decides each request again with its own executor.
  'fleet.sync': guarded('host', HOST, hostWrite(HOST, { provider: 'openssh' })),
  'fleet.command': guarded('host', HOST, hostWrite(HOST, { provider: 'openssh', risk: 'production' })),
  // The requests the executor of a node runs for the fleet sync of the root workstation.
  'fleet.status': viewer('host', { effect: 'host-read', provider: 'underpost', roles: [VIEWER, ...FLEET] }),
  'fleet.deployment-set': guarded('host', FLEET, hostWrite(FLEET, { provider: 'git', risk: 'production' })),
  'fleet.confirm': guarded('host', FLEET, hostWrite(FLEET, { effect: 'credential-change', provider: 'underpost' })),
  'fleet.connect': viewer('host', { effect: 'host-read', provider: 'openssh', roles: [VIEWER, ...HOST] }),
  'fleet.node-exporter': guarded(
    'observability',
    [...OBSERVABILITY, ...FLEET],
    hostWrite(OBSERVABILITY, { provider: 'systemd' }),
  ),
  'vultr.egress': guarded('network', NETWORK, { effect: 'host-write', provider: 'vultr', scopes: ['deployIds'] }),

  // SSH service and Unix accounts.
  'ssh.read': viewer('host', { effect: 'host-read', provider: 'openssh' }),
  'ssh.service': guarded('host', HOST, hostWrite(HOST, { provider: 'openssh' })),
  // Accounts and keys outside the policy bypass it: the policy reconcile owns them.
  'ssh.account': authorityOnly('host', { provider: 'unix' }),
  'ssh.key': authorityOnly('host', { provider: 'openssh' }),

  // Observability and events.
  'monitor.observability': guarded('observability', OBSERVABILITY, clusterWrite()),
  'monitor.credentials': guarded(
    'observability',
    OBSERVABILITY,
    clusterWrite({ effect: 'cluster-read', risk: 'credential' }),
  ),
  'monitor.prune': guarded('observability', OBSERVABILITY, clusterWrite({ risk: 'destructive' })),
  'monitor.cockpit': guarded('observability', OBSERVABILITY, hostWrite(OBSERVABILITY)),
  'event.read': viewer('observability', { roles: [VIEWER, ...OBSERVABILITY] }),
  'event.publish': guarded('observability', OBSERVABILITY, clusterWrite()),
  'event.dispatch': guarded(
    'observability',
    [...OBSERVABILITY, ...NETWORK],
    hostWrite(OBSERVABILITY, { provider: 'openssh', risk: 'production' }),
  ),
  'event.service': guarded(
    'observability',
    [...OBSERVABILITY, ...FLEET],
    hostWrite(OBSERVABILITY, { provider: 'systemd', capabilities: ['event-service'] }),
  ),
  // Withdrawing the dispatcher needs no capability: a node that does not own it removes it.
  'event.service-stop': guarded(
    'observability',
    [...OBSERVABILITY, ...FLEET],
    hostWrite(OBSERVABILITY, { provider: 'systemd' }),
  ),
  'event.e2e-test': guarded(
    'observability',
    OBSERVABILITY,
    hostWrite(OBSERVABILITY, { provider: 'openssh', risk: 'destructive', confirmation: true }),
  ),

  // Baremetal and MAAS: MAAS still checks its own API credential.
  'baremetal.read': viewer('baremetal', {
    effect: 'provider-read',
    provider: 'maas',
    roles: [VIEWER, ...BAREMETAL, ...OPERATOR],
  }),
  'baremetal.controller': guarded(
    'baremetal',
    BAREMETAL,
    hostWrite(BAREMETAL, { provider: 'maas', capabilities: ['baremetal-provisioning'] }),
  ),
  'baremetal.controller-destroy': guarded(
    'baremetal',
    BAREMETAL,
    hostWrite(BAREMETAL, {
      provider: 'maas',
      risk: 'destructive',
      confirmation: true,
      capabilities: ['baremetal-provisioning'],
    }),
  ),
  'baremetal.machine-remove': guarded(
    'baremetal',
    BAREMETAL,
    hostWrite(BAREMETAL, {
      provider: 'maas',
      risk: 'destructive',
      confirmation: true,
      capabilities: ['baremetal-provisioning'],
    }),
  ),
  // The MAAS records of the management network on the MAAS controller: its subnet, ranges and DHCP, and the machines
  // and reservations of the fleet. No host, router or firewall change.
  'baremetal.network': guarded(
    'baremetal',
    BAREMETAL,
    hostWrite(BAREMETAL, { provider: 'maas', risk: 'production', capabilities: ['baremetal-provisioning'] }),
  ),
  // The command reaches MAAS on this host only after it asserts the capability; a commissioning workflow starts its
  // session on the provisioning controller of the plan, which `baremetal.session` gates.
  'baremetal.commission': guarded(
    'baremetal',
    BAREMETAL,
    hostWrite(BAREMETAL, { provider: 'maas', risk: 'production' }),
  ),
  // One commissioning session of a signed plan on its MAAS provisioning controller: the plan and the controller
  // stages. The check of the address reservation of the target reads only.
  'baremetal.session': guarded(
    'baremetal',
    OPERATOR,
    hostWrite(OPERATOR, { provider: 'maas', risk: 'production', capabilities: ['baremetal-provisioning'] }),
  ),
  // The releases of network-root nodes on their NFS target. A signed plan of the authority names each one.
  // The fleet sync reads the disks of a worker before the policy makes it an NFS target.
  'nfs-root.read': viewer('baremetal', {
    effect: 'host-read',
    provider: 'nfs',
    roles: [VIEWER, ...NFS_ROOT, ...FLEET],
  }),
  'nfs-root.publish': guarded(
    'baremetal',
    NFS_ROOT,
    hostWrite(NFS_ROOT, { provider: 'nfs', risk: 'production', capabilities: ['nfs-root-storage'] }),
  ),
  // The file system, the mount and the directories of an NFS target. Only the serial number of the disk of its policy
  // authorizes a format.
  'nfs-root.storage': guarded(
    'baremetal',
    NFS_ROOT,
    hostWrite(NFS_ROOT, { risk: 'production', capabilities: ['nfs-root-storage'] }),
  ),
  'nfs-root.storage-format': guarded(
    'baremetal',
    NFS_ROOT,
    hostWrite(NFS_ROOT, { risk: 'destructive', confirmation: true, capabilities: ['nfs-root-storage'] }),
  ),
  'nfs-root.service': guarded(
    'baremetal',
    [...NFS_ROOT, ...FLEET],
    hostWrite(NFS_ROOT, { provider: 'systemd', capabilities: ['nfs-root-storage'] }),
  ),
  'baremetal.boot': guarded('baremetal', BAREMETAL, hostWrite(BAREMETAL, { provider: 'unix' })),
  // The deployment policy of conf.baremetal.json, which the fleet takes with its next sync.
  'baremetal.policy': authorityOnly('baremetal', { effect: 'local-write', risk: 'production' }),
  // The authority signs a plan, whose storage policy approves the disk write, and builds its medium; the
  // enrollment sends the first pair.
  'baremetal.plan': authorityOnly('baremetal', { effect: 'local-write', risk: 'destructive' }),
  'baremetal.medium': authorityOnly('baremetal', { effect: 'local-write', risk: 'production' }),
  'baremetal.enroll': authorityOnly('baremetal', { effect: 'host-write', provider: 'openssh', risk: 'production' }),

  // Release and deployment descriptors.
  'source-release.read': viewer('release', {
    effect: 'provider-read',
    provider: 'git',
    scopes: ['environments'],
    roles: [VIEWER, ...RELEASE],
  }),
  'source-release.job': guarded('release', [...RELEASE, ...DEPLOYER], {
    effect: 'cluster-write',
    provider: 'kubernetes',
    scopes: ['deployIds', 'environments'],
    risk: 'production',
  }),
  'source-release.store': guarded(
    'release',
    [...RELEASE, ...DEPLOYER],
    hostWrite([...RELEASE, ...DEPLOYER], { provider: 'git' }),
  ),
  'deployment.plan': guarded('release', [...WORKLOAD, ...RELEASE, ...DEPLOYER], {
    effect: 'local-write',
    provider: 'underpost',
    scopes: ['deployIds', 'environments'],
  }),
  'deployment.build': guarded('release', [...WORKLOAD, ...RELEASE, ...DEPLOYER], {
    effect: 'host-write',
    provider: 'openssh',
    scopes: ['deployIds'],
    capabilities: ['release-execution'],
  }),
  'deployment.record': guarded('release', [...WORKLOAD, ...RELEASE, ...DEPLOYER], {
    effect: 'local-write',
    provider: 'underpost',
    scopes: ['deployIds'],
  }),
  'deployment.configure': guarded('release', [...WORKLOAD, ...DEPLOYER], {
    effect: 'cluster-write',
    provider: 'kubernetes',
    scopes: ['deployIds'],
    risk: 'credential',
  }),
  'deployment.verify': viewer('release', {
    scopes: ['deployIds'],
    roles: [VIEWER, ...WORKLOAD, ...RELEASE, ...DEPLOYER],
  }),
  'deployment.recover': guarded('release', [...WORKLOAD, ...DEPLOYER], {
    effect: 'cluster-write',
    provider: 'kubernetes',
    scopes: ['deployIds'],
    risk: 'production',
  }),
  'deployment.group': guarded('release', [...WORKLOAD, ...RELEASE, ...DEPLOYER], {
    effect: 'local-write',
    provider: 'underpost',
    scopes: ['deployIds', 'environments'],
  }),
  'deployment.prune': guarded('release', WORKLOAD, {
    effect: 'cluster-write',
    provider: 'kubernetes',
    scopes: ['deployIds'],
    risk: 'destructive',
    confirmation: true,
  }),
  'private-release.plan': guarded('release', RELEASE, {
    effect: 'local-write',
    provider: 'git',
    scopes: ['deployIds'],
    capabilities: ['release-execution'],
  }),
  'private-release.approve': guarded('release', ['private-release-approver'], {
    effect: 'credential-change',
    provider: 'openssh',
    scopes: ['deployIds'],
    risk: 'credential',
  }),
  // The stage that takes a signed approval: the key of a human approver signed it, and the stage checks that.
  'private-release.record-approval': guarded('release', RELEASE, {
    effect: 'local-write',
    provider: 'openssh',
    scopes: ['deployIds'],
    capabilities: ['release-execution'],
  }),
  'private-release.builder-setup': guarded('release', FLEET, hostWrite(FLEET)),
  'private-release.prune': guarded(
    'release',
    [...RELEASE, ...DEPLOYER],
    hostWrite([...RELEASE, ...DEPLOYER], { scopes: ['deployIds', 'nodeIds'] }),
  ),
  'private-release.dispatch': authorityOnly('release', { effect: 'host-write', risk: 'production' }),
  'private-release.bundle': guarded('release', RELEASE, {
    effect: 'local-write',
    provider: 'git',
    scopes: ['deployIds'],
  }),
  'private-release.acquire': guarded('release', RELEASE, {
    effect: 'local-write',
    provider: 'git',
    scopes: ['deployIds'],
    capabilities: ['release-execution'],
  }),
  // Installs the product dependencies of a release in its own isolated context: package code gets no privilege.
  'private-release.prepare-context': guarded('release', RELEASE, {
    effect: 'local-write',
    provider: 'context-isolation',
    scopes: ['deployIds'],
    capabilities: ['release-execution'],
  }),
  // One declared product command in a prepared context, for the deploy: read-only, without network or secrets.
  'private-release.host-operation': guarded('release', DEPLOYER, {
    effect: 'local-read',
    provider: 'context-isolation',
    scopes: ['deployIds'],
    capabilities: ['release-execution'],
  }),
  'private-release.dependencies': guarded('release', RELEASE, {
    effect: 'provider-read',
    provider: 'egress-proxy',
    scopes: ['deployIds'],
    capabilities: ['release-execution'],
  }),
  'private-release.build': guarded('release', RELEASE, {
    effect: 'local-write',
    provider: 'build-isolation',
    scopes: ['deployIds'],
    capabilities: ['release-execution'],
  }),
  'private-release.transfer': guarded('release', RELEASE, {
    effect: 'host-write',
    provider: 'openssh',
    scopes: ['deployIds'],
    capabilities: ['release-execution'],
  }),
  'private-release.import': guarded('release', IMPORTER, {
    effect: 'host-write',
    provider: 'unix',
    scopes: ['deployIds', 'nodeIds'],
    capabilities: ['release-import'],
  }),
  'private-release.build-report': guarded('release', BUILD_AGENT, {
    effect: 'local-read',
    provider: 'build-isolation',
    scopes: ['nodeIds'],
    risk: 'read',
    capabilities: ['private-release-build'],
  }),
  'private-release.build-execute': guarded('release', BUILD_AGENT, {
    effect: 'local-write',
    provider: 'build-isolation',
    scopes: ['deployIds', 'nodeIds'],
    capabilities: ['private-release-build'],
  }),
  'private-release.builders': viewer('release', {
    effect: 'host-read',
    provider: 'openssh',
    scopes: ['deployIds'],
    roles: [VIEWER, ...RELEASE, ...DEPLOYER],
  }),
  'private-release.verify': viewer('release', { scopes: ['deployIds'], roles: [VIEWER, ...RELEASE, ...DEPLOYER] }),
  // The journal of a release on its control node: status and follow read it and renew nothing.
  'private-release.status': viewer('release', {
    effect: 'local-read',
    provider: 'underpost',
    scopes: ['deployIds'],
    roles: [VIEWER, ...RELEASE, ...DEPLOYER],
  }),
  // Stops an open release operation: a right of the deployer, apart from the rights that start one.
  'private-release.cancel': guarded('release', DEPLOYER, {
    effect: 'host-write',
    provider: 'systemd',
    scopes: ['deployIds'],
    risk: 'destructive',
    capabilities: ['release-execution'],
  }),
  'private-release.deploy': guarded('release', DEPLOYER, {
    ...workloadWrite({ risk: 'production' }),
    capabilities: ['release-execution'],
  }),
  'private-release.recover': refused(
    'release',
    'a stopped release closes with deployment group-recover and deployment recover on the control node (ADR 0035)',
    { effect: 'cluster-write', provider: 'kubernetes' },
  ),
});

/** The fleet-sync requests that renew the confirmation of a node: each one is a fresh request of the authority. */
const RENEWAL = Object.freeze(['fleet.status', 'fleet.deployment-set', 'fleet.confirm']);

/**
 * The freshness tier of an operation (`AuthPolicy.POLICY_FRESHNESS`): `none` for a local or provider-managed
 * operation and for a renewal; `read` for a read; `sensitive` for a credential, destructive or authority operation;
 * `write` otherwise.
 * @param {string} operation
 * @returns {'none'|'read'|'write'|'sensitive'}
 * @memberof AuthOperationRegistry
 */
const freshnessOf = (operation) => {
  const contract = OPERATIONS[operation];
  if (!contract || [CLASSES.LOCAL, CLASSES.PROVIDER].includes(contract.class) || RENEWAL.includes(operation))
    return 'none';
  if (contract.risk === 'read') return 'read';
  if (['credential', 'destructive'].includes(contract.risk) || contract.effect === 'credential-change')
    return 'sensitive';
  return contract.assignable === false ? 'sensitive' : 'write';
};

const listOf = (value) =>
  `${value ?? ''}`
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

const oneOf = (value) => (value === undefined || value === null || value === '' || value === true ? [] : [`${value}`]);

/** The namespace overrides every cluster command carries: they place resources, they select no action. */
const NAMESPACE_OVERRIDES = Object.freeze([
  'namespaceWorkloads',
  'namespaceReleases',
  'namespacePlatform',
  'namespaceOperations',
  'namespaceObservability',
  'namespaceMongodb',
  'namespaceMariadb',
  'namespaceMysql',
  'namespacePostgresql',
  'namespaceValkey',
  'namespaceIpfs',
  'namespaceEnvoyGateway',
  'namespaceCertManager',
]);

/** A selection that depends on the invocation: `ids` lists every operation it can return. */
const choose = (ids, select) => Object.assign(select, { ids });

/** The configuration of a node rename: its node documents and groups, and one policy revision. */
const renameConfiguration = choose(['cluster.lifecycle-plan', 'auth.users.change'], () => [
  'cluster.lifecycle-plan',
  'auth.users.change',
]);

/** Every option of the route modifies the operation its verb or default selects. */
const ALL_OPTIONS = '*';

const here = ({ node }) => ({ nodeIds: oneOf(node) });

/** Whether an `image` invocation reads or removes what a runtime holds: its cluster flag then loads nothing. */
const managesImages = ({ ls, rm, prune }) => Boolean(ls || rm || prune);

const clusterLoad = choose(['image.cluster-load'], ({ options }) =>
  managesImages(options) ? [] : 'image.cluster-load',
);

/** A prune with the retention rule of the host, or with another number of backups to keep. */
const databasePrune = choose(['db.prune', 'db.retain'], ({ options }) =>
  options.keep === undefined ? 'db.retain' : 'db.prune',
);

/** The nodes an `image` invocation selects: this host reads and removes the images of its own VMs. */
const imageNodes = choose(['image.local', 'image.node-runtime'], ({ options, node, resolve }) => {
  const vms = resolve.hostedMachines?.(node) ?? [];
  const inside =
    managesImages(options) && vms.length && resolve.selectNodes(options).every((name) => vms.includes(name));
  return inside ? 'image.local' : 'image.node-runtime';
});

/** The deploy ids a `[deploy-list]` argument or `--all` selects; none when the invocation gives neither. */
const selectedDeployIds = ({ args: [deployList], options: { all }, resolve }) =>
  deployList || all ? resolve.selectDeployIds({ deployList, all }) : [];

const deployScope = (context) => ({
  deployIds: selectedDeployIds(context),
  environments: oneOf(context.args[1] ?? context.options.env),
});

/** The roles of the private repositories of the platform: the control plane, its configuration and private sources. */
const PRIVATE_REPOSITORY_ROLES = Object.freeze(['control-plane-source', 'workload-config', 'private-source-channel']);

/** Whether a repository reference names a private repository of the platform; an unknown reference counts as one. */
const isPrivateRepository = (reference) => {
  try {
    return PRIVATE_REPOSITORY_ROLES.includes(parseRepositoryName(reference).role);
  } catch {
    return true;
  }
};

/** A private release stage: run here, or sent to the control node of `--node` by the authority. */
const runnerStage = (id) =>
  choose([id, 'private-release.dispatch'], ({ options }) => (options.node ? 'private-release.dispatch' : id));

/** The branches of the public engine that change only through a merged pull request. */
const PROTECTED_BRANCHES = Object.freeze(['master', 'main']);

/**
 * The operation of a push, by the repository it writes (the argument, else the remote the checkout pushes to) and the
 * branch (`--delete`, `--branch`, else the current branch). An unknown branch of the public engine is protected.
 */
const pushOperation = ({ args, options, resolve }) => {
  const repository = args[1] || resolve.pushRepository?.(args[0] ?? '.', options.remote) || '';
  if (isPrivateRepository(repository)) return 'repository.push-private';
  const branch = `${options.delete || options.branch || resolve.pushBranch?.(args[0] ?? '.') || ''}`;
  return parseRepositoryName(repository).role === 'canonical-monorepo' &&
    (!branch || PROTECTED_BRANCHES.includes(branch))
    ? 'repository.push-public-source'
    : 'repository.push';
};

/** The value of one `--input key=value` of a workflow dispatch. */
const dispatchInput = (options, key) =>
  (options.input ?? [])
    .map((entry) => `${entry}`)
    .find((entry) => entry.startsWith(`${key}=`))
    ?.slice(key.length + 1) ?? '';

/** A dispatch of a CD workflow is a deployment dispatch; any other workflow is a provider write. */
const isCdWorkflow = (workflow) => /\.cd\.ya?ml$/.test(`${workflow ?? ''}`);

const domainScope = ({ options }) => {
  const deployId = /(?:^|,)\s*deploy-id=([^,]+)/.exec(`${options.args ?? ''}`)?.[1];
  return { environments: oneOf(options.env), deployIds: oneOf(deployId) };
};

/** The options of a collection operation between a source and a target, and of one on a single collection. */
const COLLECTION_PAIR = Object.freeze([
  'sourceDeployId',
  'sourceHost',
  'sourcePath',
  'sourceDatabase',
  'targetDeployId',
  'targetHost',
  'targetPath',
  'targetDatabase',
]);
const COLLECTION_ONE = Object.freeze(['deployId', 'host', 'path', 'database']);

const domainRoute = ({ setup, load, publish, apply, status, rotate, clean, store = {} }) => ({
  verb: 0,
  verbs: { setup, load, publish, apply, status, rotate, clean, ...store },
  modifiers: [
    'env',
    'namespace',
    'args',
    'dryRun',
    'force',
    ...(Object.keys(store).length ? ['plain', 'filter', 'copy'] : []),
  ],
  scope: domainScope,
});

const clientRoute = {
  selectors: { syncEnvPort: 'config.sync-env-port' },
  otherwise: 'client.build',
  modifiers: [
    'singleReplica',
    'buildZip',
    'split',
    'unzip',
    'mergeZip',
    'liteBuild',
    'iconsBuild',
    'ssr',
    'env',
    'dev',
    'docs',
    'docsOnly',
    'docsProfile',
    'buildId',
  ],
};

const staticRoute = { otherwise: 'static.build', modifiers: ALL_OPTIONS };

const edgeRoute = {
  selectors: {
    wireguardInstall: 'wireguard.host',
    wireguardKey: 'wireguard.key',
    wireguardSetup: 'wireguard.host',
    nodeConfig: 'wireguard.topology',
    buildConf: 'wireguard.topology',
    peerAdd: 'wireguard.peers',
    peerRemove: 'wireguard.peers',
    haproxySetup: 'haproxy.change',
    haproxySync: 'haproxy.change',
    status: 'wireguard.read',
    forwardProxyServer: 'forward-proxy.change',
    forwardProxyListen: 'forward-proxy.serve',
    sshForwardPort: 'haproxy.change',
    sync: 'fleet.sync',
    confirm: 'fleet.sync',
    connectUri: 'fleet.connect',
    cmd: 'fleet.command',
    nodeExporter: 'fleet.node-exporter',
    wireguardStart: 'wireguard.host',
    wireguardRestart: 'wireguard.host',
    wireguardStop: 'wireguard.host',
    check: 'wireguard.read',
    wireguardReset: 'wireguard.destroy',
    wireguardReinstall: 'wireguard.destroy',
  },
  otherwise: 'wireguard.read',
  modifiers: [
    'deployId',
    'interface',
    'nodeName',
    'nodeRole',
    'nodeCapabilities',
    'hubHost',
    'port',
    'cidr',
    'peerIp',
    'peerId',
    'sshPort',
    'publicKey',
    'allowedIps',
    'hosts',
    'instances',
    'managementHost',
    'provisioningWorkflow',
    'provisioningMac',
    'provisioningDiskAction',
    'provisioningModel',
    'provisioningNfsTarget',
    'provisioningNfsMountPoint',
    'provisioningNetworkMode',
    'default',
    'forwardProxyServerHost',
    'forwardProxyServerPort',
    'nodes',
    'copy',
    'canary',
    'consoleAccount',
    'nodeExporterHost',
    'repoEngine',
    'repoEnginePrivate',
    'expectEngineHead',
    'expectEnginePrivateHead',
    'branch',
    'configOnly',
    'checkTimeout',
    'expectedRole',
    'expectedId',
    'dryRun',
  ],
  scope: ({ options, node }) => ({ nodeIds: options.nodes ? listOf(options.nodes) : oneOf(options.nodeName ?? node) }),
};

/**
 * Every command route, by its command path: `verb` names the argument that selects the operation, `selectors` the
 * options that each add one, `otherwise` the operation when nothing selects one, `modifiers` the options that select
 * nothing, and `scope` the target of the invocation.
 * @constant
 * @memberof AuthOperationRegistry
 */
const ROUTES = Object.freeze({
  new: {
    selectors: {
      cluster: 'config.cluster-folder',
      buildRepos: 'repository.create',
      build: 'config.template-build',
      cleanTemplate: 'config.template-clean',
      syncConf: 'config.sync-private',
      purge: 'config.purge',
      defaultConf: 'config.default-conf',
    },
    otherwise: 'repository.new',
    modifiers: ['deployId', 'subConf', 'placement', 'dev', 'confWorkflowId', 'template', 'templateDigest'],
  },
  'new api': { otherwise: 'repository.new-api', modifiers: ALL_OPTIONS },
  'new ws': { otherwise: 'repository.new-ws', modifiers: ALL_OPTIONS },
  'site create': { otherwise: 'site.create', modifiers: ALL_OPTIONS },
  'site clone-client': { otherwise: 'site.clone-client', modifiers: ALL_OPTIONS },
  'site clone-route': { otherwise: 'site.clone-route', modifiers: ALL_OPTIONS },
  'site add-api': { otherwise: 'site.add-api', modifiers: ALL_OPTIONS },
  'site add-component': { otherwise: 'site.add-component', modifiers: ALL_OPTIONS },
  client: clientRoute,
  'client sync-data-deploy': { otherwise: 'config.sync-env-port', modifiers: [] },
  start: {
    selectors: { run: 'start.run', build: 'start.build' },
    otherwise: 'start.run',
    modifiers: [
      'underpostQuicklyInstall',
      'skipPullRepoBase',
      'skipPullPrivateRepo',
      'skipFullBuild',
      'pullBundle',
      'channel',
    ],
  },
  clone: { otherwise: 'repository.clone', modifiers: ALL_OPTIONS },
  fetch: { otherwise: 'repository.fetch', modifiers: ALL_OPTIONS },
  pull: { otherwise: 'repository.pull', modifiers: ALL_OPTIONS },
  push: {
    otherwise: choose(['repository.push', 'repository.push-public-source', 'repository.push-private'], pushOperation),
    modifiers: ALL_OPTIONS,
  },
  sync: { otherwise: 'repository.sync', modifiers: ALL_OPTIONS },
  discard: { otherwise: 'repository.discard', modifiers: ALL_OPTIONS },
  init: { otherwise: 'repository.init', modifiers: ALL_OPTIONS },
  status: { otherwise: 'repository.status', modifiers: ALL_OPTIONS },
  cmt: { otherwise: 'repository.commit', modifiers: ALL_OPTIONS },
  'merge-dependabot': { otherwise: 'github.merge-dependabot', modifiers: ALL_OPTIONS },
  'github dispatch': {
    otherwise: choose(['github.dispatch', 'run.ssh-deploy'], ({ args }) =>
      isCdWorkflow(args[1]) ? 'run.ssh-deploy' : 'github.dispatch',
    ),
    modifiers: ALL_OPTIONS,
    scope: ({ args, options }) =>
      isCdWorkflow(args[1])
        ? { deployIds: oneOf(dispatchInput(options, 'deploy_id')), environments: ['production'] }
        : {},
  },
  'github repo': { otherwise: 'github.read', modifiers: [] },
  'github repos observed': { otherwise: 'github.read', modifiers: ALL_OPTIONS },
  'github repos validate': { otherwise: 'github.read', modifiers: ALL_OPTIONS },
  'github repos reconcile': { otherwise: 'github.read', modifiers: ALL_OPTIONS },
  'github repos plan': { otherwise: 'github.read', modifiers: ALL_OPTIONS },
  'github pr-check': { otherwise: 'github.pr-check', modifiers: ALL_OPTIONS },
  static: staticRoute,
  'pwa build': clientRoute,
  'pwa static': staticRoute,
  'pwa bundle': {
    verb: 0,
    verbs: {
      local: 'pwa.bundle.local',
      push: 'pwa.bundle.publish',
      pull: 'pwa.bundle.local',
      verify: 'pwa.bundle.local',
      prune: 'pwa.bundle.publish',
    },
    modifiers: ALL_OPTIONS,
    scope: ({ options }) => ({ deployIds: oneOf(options.deployId) }),
  },
  'permissions audit': { otherwise: 'host.permissions.audit', modifiers: ALL_OPTIONS },
  'permissions repair': {
    selectors: { apply: 'host.permissions.change' },
    otherwise: 'host.permissions.audit',
    modifiers: ['json', 'shared'],
    scope: here,
  },
  'permissions share': { otherwise: 'host.permissions.change', modifiers: ALL_OPTIONS, scope: here },
  'permissions rollback': { otherwise: 'host.permissions.change', modifiers: ALL_OPTIONS, scope: here },
  root: { otherwise: 'root.read', modifiers: ALL_OPTIONS },
  tmp: {
    selectors: { apply: 'host.tmp.clean' },
    otherwise: 'host.tmp.read',
    modifiers: ['minAge', 'field', 'table', 'json'],
  },
  ip: {
    selectors: {
      banIngressAdd: 'network.firewall',
      banIngressRemove: 'network.firewall',
      banIngressClear: 'network.firewall',
      banEgressAdd: 'network.firewall',
      banEgressRemove: 'network.firewall',
      banEgressClear: 'network.firewall',
      banBothAdd: 'network.firewall',
      banBothRemove: 'network.firewall',
      blockAllEgress: 'network.firewall',
      unblockAllEgress: 'network.firewall',
      blockAllIngress: 'network.firewall',
      unblockAllIngress: 'network.firewall',
      blockIngressPort: 'network.firewall',
      unblockIngressPort: 'network.firewall',
      staticIpv4: 'network.static-ipv4',
      removeStaticIpv4: 'network.static-ipv4',
      banIngressList: 'network.host-read',
      banEgressList: 'network.host-read',
      dhcp: 'network.host-read',
      mac: 'network.host-read',
      tables: 'network.host-read',
    },
    otherwise: 'network.host-read',
    modifiers: ['copy', 'dryRun'],
    scope: here,
  },
  cluster: {
    selectors: {
      calicoNodeInternalIp: 'cluster.network',
      infoCapacity: 'cluster.info',
      listPods: 'cluster.info',
      reset: 'cluster.reset',
      resetMongodb: 'cluster.datastore-reset',
      mariadb: 'cluster.datastore',
      mysql: 'cluster.datastore',
      mongodb: 'cluster.datastore',
      postgresql: 'cluster.datastore',
      kafka: 'cluster.datastore',
      mongodb4: 'cluster.datastore',
      mongoExpress: 'cluster.datastore',
      valkey: 'cluster.datastore',
      ipfs: 'cluster.datastore',
      contour: 'cluster.platform',
      gatewayApi: 'cluster.platform',
      certManager: 'cluster.platform',
      dedicatedGpu: 'cluster.platform',
      grafana: 'cluster.observability',
      prom: 'cluster.observability',
      initHost: 'cluster.host',
      config: 'cluster.host',
      uninstallHost: 'cluster.host-uninstall',
      chown: 'cluster.credentials',
      access: 'cluster.access',
    },
    otherwise: 'cluster.init',
    modifiers: [
      'kind',
      'kindCluster',
      'kubernetesVersion',
      'crioVersion',
      'serviceHost',
      'gatewayClass',
      'ingressNode',
      'nodePort',
      'nodeName',
      'kubeadm',
      'podNetworkCidr',
      'controlPlaneEndpoint',
      'dev',
      'pullImage',
      'k3s',
      'removeVolumeHostPaths',
      'resetMode',
      'namespace',
      'replicas',
      ...NAMESPACE_OVERRIDES,
    ],
    scope: here,
  },
  'cluster lifecycle': {
    verb: 0,
    verbs: {
      status: 'cluster.lifecycle-read',
      prepare: renameConfiguration,
      plan: 'cluster.lifecycle-plan',
      apply: 'cluster.lifecycle-apply',
      resume: 'cluster.lifecycle-apply',
      abort: 'cluster.lifecycle-apply',
      report: 'cluster.lifecycle-plan',
      finish: renameConfiguration,
    },
    modifiers: ALL_OPTIONS,
    scope: here,
  },
  deploy: {
    selectors: {
      ls: 'deploy.read',
      logs: 'deploy.logs',
      remove: 'deploy.remove',
      sync: 'deploy.sync',
      infoRouter: choose(['deploy.read', 'deploy.manifest'], ({ options }) =>
        options.disableUpdateUnderpostConfig || options.deployment ? 'deploy.read' : 'deploy.manifest',
      ),
      buildManifest: 'deploy.manifest',
      syncStatic: 'deploy.static',
    },
    otherwise: 'deploy.apply',
    modifiers: [
      'all',
      'node',
      'ingressNode',
      'sshKeyPath',
      'replicas',
      'image',
      'versions',
      'traffic',
      'timeoutResponse',
      'timeoutIdle',
      'retryCount',
      'retryPerTryTimeout',
      'disableUpdateDeployment',
      'disableRuntimeProbes',
      'tcpProbes',
      'disableUpdateProxy',
      'disableDeploymentProxy',
      'gatewayClass',
      'disableHttp3',
      'quicPort',
      'disableUpdateVolume',
      'kubeadm',
      'k3s',
      'kind',
      'gitClean',
      'disableUpdateUnderpostConfig',
      'namespace',
      'cmd',
      'skipFullBuild',
      'pullBundle',
      'imagePullPolicy',
      'deployment',
      'active',
      'inactive',
      'tail',
      'follow',
      'field',
      'table',
      'json',
      ...NAMESPACE_OVERRIDES,
    ],
    scope: deployScope,
  },
  secret: domainRoute({
    setup: 'secret.change',
    load: 'secret.load',
    publish: 'secret.change',
    apply: 'secret.apply',
    status: 'secret.read',
    rotate: 'secret.rotate',
    clean: 'secret.clean',
  }),
  host: domainRoute({
    setup: 'host.config.change',
    load: 'host.config.local',
    publish: 'host.config.change',
    apply: 'host.config.change',
    status: 'host.config.read',
    rotate: 'host.config.change',
    clean: 'host.config.local',
    store: {
      get: 'host.config.local',
      set: 'host.config.local',
      delete: 'host.config.local',
      list: 'host.config.local',
    },
  }),
  app: domainRoute({
    setup: 'app.change',
    load: 'app.local',
    publish: 'app.change',
    apply: 'app.change',
    status: 'app.read',
    rotate: 'app.change',
    clean: 'app.local',
  }),
  state: domainRoute({
    setup: 'state.change',
    load: 'state.local',
    publish: 'state.change',
    apply: 'state.change',
    status: 'state.read',
    rotate: 'state.change',
    clean: 'state.local',
    // The store is one file of the container or host that runs the command: a pod reads and stamps its own status.
    store: { get: 'state.local', set: 'state.local', delete: 'state.local', list: 'state.local' },
  }),
  image: {
    selectors: {
      build: 'image.build',
      ls: 'image.local',
      rm: 'image.local',
      prune: 'image.local',
      pullBase: 'image.local',
      pullDockerhub: 'image.local',
      dockerCompose: 'image.local',
      spec: 'image.cluster-read',
      kind: clusterLoad,
      kubeadm: clusterLoad,
      k3s: clusterLoad,
      importTar: 'image.cluster-load',
      nodes: imageNodes,
      deployId: imageNodes,
      release: 'image.node-runtime',
      digest: 'image.node-runtime',
    },
    otherwise: 'image.local',
    modifiers: [
      'path',
      'imageName',
      'imageOutPath',
      'dockerfileName',
      'target',
      'buildArg',
      'buildSecretEnv',
      'podmanSave',
      'namespace',
      'sshKeyPath',
      'reset',
      'dev',
      'revision',
      'active',
      'inactive',
      'includeLocal',
      'activeOnly',
      'keepRelease',
      'dryRun',
      'field',
      'table',
      'json',
    ],
    scope: ({ options, node, resolve }) => ({
      nodeIds: options.nodes || options.deployId ? resolve.selectNodes?.(options) : oneOf(node),
    }),
  },
  install: { otherwise: 'install.dependencies', modifiers: ALL_OPTIONS },
  db: {
    selectors: {
      export: 'db.export',
      import: 'db.import',
      list: 'db.read',
      inspect: 'db.read',
      stats: 'db.read',
      dbHash: 'db.read',
      verify: 'db.verify',
      prune: databasePrune,
      forwardPrimary: 'db.access',
      snapshot: 'db.access',
      cleanFsCollection: 'db.change',
      migrateStableSlugs: 'db.change',
      initReplicaSet: 'db.replica-set',
    },
    otherwise: 'db.read',
    modifiers: [
      'all',
      'restorePoint',
      'field',
      'table',
      'json',
      'backup',
      'renameDatabase',
      'restoreTest',
      'keep',
      'dryRun',
      'podName',
      'allPods',
      'primaryPod',
      'collections',
      'outPath',
      'drop',
      'preserveUUID',
      'hosts',
      'paths',
      'endpointFile',
      'namespace',
      'cleanFsDryRun',
      'dev',
      'kubeadm',
      'kind',
      'k3s',
      ...NAMESPACE_OVERRIDES,
    ],
    scope: (context) => ({ deployIds: selectedDeployIds(context), nodeIds: oneOf(context.node) }),
  },
  'db collection inspect': {
    otherwise: 'db.collection.plan',
    modifiers: ALL_OPTIONS,
    scope: ({ options }) => ({ deployIds: [...oneOf(options.deployId), ...oneOf(options.targetDeployId)] }),
  },
  ...Object.fromEntries(
    Object.entries({
      clone: [...COLLECTION_PAIR, 'sourceBackupId', 'aggregate', 'disableFileSync', 'allowMissingFiles', 'batchSize'],
      move: [
        ...COLLECTION_PAIR,
        'aggregate',
        'disableFileSync',
        'allowMissingFiles',
        'batchSize',
        'confirmSourceDelete',
      ],
      rename: ['to', ...COLLECTION_ONE],
      empty: [...COLLECTION_ONE, 'batchSize'],
    }).map(([verb, modifiers]) => [
      `db collection ${verb}`,
      {
        selectors: { apply: 'db.collection.change' },
        otherwise: 'db.collection.plan',
        modifiers,
        scope: ({ options }) => ({
          deployIds: [
            ...new Set([
              ...oneOf(options.sourceDeployId),
              ...oneOf(options.targetDeployId ?? options.sourceDeployId),
              ...oneOf(options.deployId),
            ]),
          ],
        }),
      },
    ]),
  ),
  metadata: {
    selectors: { import: 'metadata.change', generate: 'metadata.change', export: 'metadata.read' },
    otherwise: 'metadata.read',
    modifiers: ['crons', 'instances', 'itc', 'dev'],
    scope: ({ args }) => ({ deployIds: oneOf(args[0]) }),
  },
  cron: {
    selectors: {
      generateK8sCronjobs: 'cron.manifest',
      apply: 'cron.apply',
      setupStart: 'cron.apply',
      createJobNow: 'cron.run-now',
    },
    otherwise: choose(
      CRON_JOBS.map((job) => `cron.execute.${job}`),
      ({ args }) => (listOf(args[1]).length ? listOf(args[1]) : CRON_JOBS).map((job) => `cron.execute.${job}`),
    ),
    modifiers: [
      'namespace',
      'image',
      'nodeName',
      'cmd',
      'dev',
      'k3s',
      'kind',
      'kubeadm',
      'dryRun',
      ...NAMESPACE_OVERRIDES,
    ],
    scope: ({ args, resolve }) => ({ deployIds: args[0] ? listOf(args[0]) : oneOf(resolve.cronDeployId?.()) }),
  },
  fs: {
    selectors: { rm: 'fs.change', pull: 'fs.pull' },
    otherwise: 'fs.change',
    modifiers: [
      'git',
      'recursive',
      'tracked',
      'deployId',
      'omitUnzip',
      'force',
      'storageId',
      'key',
      'fromKey',
      'toKey',
      'keyRegex',
    ],
    scope: ({ options }) => ({ deployIds: oneOf(options.deployId) }),
  },
  monitor: {
    selectors: {
      promote: 'monitor.promote',
      observability: 'monitor.observability',
      syncProm: 'monitor.observability',
      metricsAccess: 'monitor.observability',
      metricsServer: 'monitor.observability',
      exposeGrafana: 'monitor.observability',
      webhookToken: 'monitor.credentials',
      pruneSeries: 'monitor.prune',
      cockpit: 'monitor.cockpit',
      cockpitStop: 'monitor.cockpit',
    },
    otherwise: 'monitor.watch',
    modifiers: [
      'all',
      'msInterval',
      'now',
      'single',
      'replicas',
      'type',
      'sync',
      'namespace',
      'timeoutResponse',
      'timeoutIdle',
      'retryCount',
      'retryPerTryTimeout',
      'versions',
      'readyDeployment',
      'events',
      'webhookUrl',
      'extraTargets',
      'grafanaHost',
      'nodePort',
      'dryRun',
      'nodeName',
      'kubeadm',
      'kind',
      'k3s',
      'force',
      'dev',
    ],
    scope: ({ node, ...context }) => ({ ...deployScope(context), nodeIds: oneOf(node) }),
  },
  event: {
    selectors: {
      deploy: 'event.publish',
      undeploy: 'event.publish',
      suspendEvents: 'event.publish',
      resumeEvents: 'event.publish',
      serve: 'event.dispatch',
      service: 'event.service',
      serviceStop: 'event.service-stop',
      serviceStatus: 'event.read',
      serviceCheck: 'event.read',
      list: 'event.read',
      e2eTest: 'event.e2e-test',
    },
    otherwise: 'event.dispatch',
    modifiers: ['port', 'cooldownMs', 'spoke', 'nodes', 'namespace', 'webhookUrl', 'dev', 'dryRun', 'notify'],
    scope: ({ options, node }) => ({ nodeIds: options.nodes ? listOf(options.nodes) : oneOf(node) }),
  },
  ssh: {
    selectors: {
      userAdd: 'ssh.account',
      userRemove: 'ssh.account',
      userLs: 'ssh.read',
      start: 'ssh.service',
      stop: 'ssh.service',
      status: 'ssh.read',
      reset: 'ssh.key',
      keysList: 'ssh.read',
      hostsList: 'ssh.read',
    },
    // A node id is the login of a person to that node: its sshd decides the account binding.
    otherwise: choose(['ssh.read', 'fleet.connect'], ({ args }) => (args[0] ? 'fleet.connect' : 'ssh.read')),
    modifiers: ['user', 'password', 'port', 'filter', 'groups', 'disablePassword'],
    scope: ({ args, node }) => (args[0] ? { nodeIds: [args[0]] } : here({ node })),
  },
  wireguard: edgeRoute,
  haproxy: edgeRoute,
  vultr: {
    otherwise: 'vultr.egress',
    modifiers: ALL_OPTIONS,
    scope: ({ args }) => ({ deployIds: listOf(args[0]) }),
  },
  sandbox: {
    verb: 0,
    verbs: {
      up: 'sandbox.run',
      dev: 'sandbox.run',
      status: 'sandbox.run',
      down: 'sandbox.run',
      reset: choose(['cluster.reset', 'cluster.datastore-reset'], ({ options }) => [
        'cluster.reset',
        ...(options.resetMongodb ? ['cluster.datastore-reset'] : []),
      ]),
    },
    modifiers: ALL_OPTIONS,
    scope: here,
  },
  namespace: {
    verb: 0,
    verbs: {
      target: 'namespace.read',
      status: 'namespace.read',
      resolve: 'namespace.read',
      env: 'namespace.read',
      profile: 'namespace.read',
      nodes: choose(['namespace.change', 'namespace.read'], ({ args }) =>
        ['identify', 'assign', 'unassign'].includes(args[1]) ? 'namespace.change' : 'namespace.read',
      ),
      audit: 'namespace.read',
      capture: 'namespace.read',
      adopt: 'namespace.change',
      plan: 'namespace.read',
      migrate: 'namespace.migrate',
      reconcile: 'namespace.change',
      repair: 'namespace.change',
    },
    modifiers: ALL_OPTIONS,
    scope: ({ options }) => ({ environments: oneOf(options.env ?? (options.dev ? 'development' : 'production')) }),
  },
  tls: {
    verb: 0,
    verbs: {
      status: 'tls.read',
      audit: 'tls.read',
      reconcile: 'tls.change',
      renew: 'tls.change',
      issuer: choose(['tls.change', 'tls.read'], ({ args }) => (args[1] === 'reconcile' ? 'tls.change' : 'tls.read')),
    },
    modifiers: ALL_OPTIONS,
    scope: ({ options }) => ({ environments: oneOf(options.env ?? 'production') }),
  },
  ingress: {
    verb: 0,
    verbs: {
      status: 'ingress.read',
      audit: 'ingress.read',
      reconcile: 'ingress.change',
      gateway: 'ingress.read',
      refresh: 'ingress.change',
      hosts: choose(['ingress.hosts', 'ingress.read'], ({ options }) =>
        options.apply ? 'ingress.hosts' : 'ingress.read',
      ),
    },
    modifiers: ALL_OPTIONS,
    scope: ({ options, node }) => ({ environments: oneOf(options.env ?? 'production'), nodeIds: oneOf(node) }),
  },
  run: {
    verb: 0,
    verbs: RUNNERS,
    modifiers: ALL_OPTIONS,
    scope: ({ args, options, node, resolve }) => {
      const deployment = options.deployment ? (resolve.deploymentTarget?.(options.deployment) ?? null) : null;
      return {
        deployIds: [
          ...new Set([
            ...listOf(options.deployId),
            ...listOf(args[1]).filter((v) => /^dd-/.test(v)),
            ...oneOf(deployment?.deployId),
          ]),
        ],
        environments: listOf(options.env === true ? '' : (options.env ?? deployment?.env)),
        instanceIds: [...new Set([...oneOf(options.instanceId), ...(deployment?.instanceIds ?? [])])],
        nodeIds: oneOf(options.nodeName ?? node),
      };
    },
  },
  test: {
    selectors: {
      job: 'test.cluster',
      dashboard: 'test.cluster',
      deployList: 'test.cluster',
      podName: 'image.cluster-read',
    },
    otherwise: 'test.local',
    modifiers: [
      'itc',
      'changed',
      'list',
      'print',
      'grep',
      'productContext',
      'watch',
      'coverage',
      'footprint',
      'batchTimeout',
      'diagnose',
      'allure',
      'image',
      'nodeName',
      'host',
      'namespace',
      'dryRun',
      'podStatus',
      'kindType',
    ],
    scope: ({ options, node }) => ({ nodeIds: oneOf(options.nodeName ?? node) }),
  },
  'docker-compose': {
    selectors: { install: 'docker-compose.install' },
    otherwise: 'docker-compose.run',
    modifiers: [
      'reset',
      'force',
      'deployId',
      'dockerComposeId',
      'env',
      'generate',
      'up',
      'down',
      'volumes',
      'restart',
      'build',
      'pull',
      'logs',
      'status',
      'shell',
      'exec',
      'composeFile',
      'envFile',
      'nginxConf',
    ],
    scope: here,
  },
  lxd: {
    selectors: {
      init: 'lxd.change',
      reset: 'lxd.destroy',
      purge: 'lxd.destroy',
      shutdown: 'lxd.power',
      restore: 'lxd.power',
      install: 'lxd.change',
      createVirtualNetwork: 'lxd.change',
      createAdminProfile: 'lxd.change',
      control: 'lxd.change',
      worker: 'lxd.change',
      vmCreate: 'lxd.change',
      vmDelete: 'lxd.destroy',
      vmInit: 'lxd.change',
      vmInfo: 'lxd.read',
      vmTest: 'lxd.read',
      vmSyncEngine: 'lxd.change',
      joinNode: 'lxd.change',
      expose: 'lxd.change',
      deleteExpose: 'lxd.change',
      moveToProject: 'lxd.change',
      topologySync: 'hypervisor.reconcile',
    },
    otherwise: 'lxd.read',
    modifiers: ['dev', 'ipv4Address', 'rootSize', 'nodePort', 'copy', 'namespace', 'maasProject'],
    scope: here,
  },
  baremetal: {
    selectors: {
      controlServerInstall: 'baremetal.controller',
      controlServerUninstall: 'baremetal.controller-destroy',
      controlServerRestart: 'baremetal.controller',
      controlServerStop: 'baremetal.controller',
      controlServerDbInstall: 'baremetal.controller',
      controlServerDbStatus: 'baremetal.read',
      controlServerDbTables: 'baremetal.read',
      controlServerDbDrop: 'baremetal.controller-destroy',
      controlServerDbUninstall: 'baremetal.controller-destroy',
      ipxeBuildIso: 'baremetal.boot',
      removeMachines: 'baremetal.machine-remove',
      networkNormalize: 'baremetal.read',
      maasReconcile: 'baremetal.read',
      apply: choose(
        ['baremetal.network', 'baremetal.commission', 'baremetal.policy', 'baremetal.enroll'],
        ({ options }) => {
          if (options.configSet || options.configure) return 'baremetal.policy';
          if (options.infraReconcile || options.storagePrepare || options.topologyReconcile) return 'baremetal.enroll';
          return options.maasReconcile ? 'baremetal.commission' : 'baremetal.network';
        },
      ),
      configSet: 'baremetal.policy',
      configure: 'baremetal.read',
      topologyShow: 'baremetal.read',
      topologyPlan: 'baremetal.plan',
      topologyReconcile: 'baremetal.read',
      topologyRemove: 'baremetal.enroll',
      clusterAccess: 'baremetal.enroll',
      infraReconcile: 'baremetal.read',
      storageInspect: choose(['baremetal.read', 'nfs-root.read'], ({ args }) =>
        args[0] ? 'baremetal.read' : 'nfs-root.read',
      ),
      storagePrepare: 'baremetal.read',
      storageFormat: 'baremetal.enroll',
      eepromConfig: 'baremetal.boot',
      configShow: 'baremetal.read',
      commission: 'baremetal.commission',
      nfsBuild: 'baremetal.boot',
      nfsRollback: 'baremetal.enroll',
      nfsTargetSetup: 'nfs-root.service',
      nfsSh: 'baremetal.read',
      rockyToolsTest: 'baremetal.boot',
      logs: 'baremetal.read',
      ls: 'baremetal.read',
      commissioningPlan: 'baremetal.plan',
      commissioningMedium: 'baremetal.medium',
      enroll: 'baremetal.enroll',
      unenroll: 'baremetal.enroll',
    },
    otherwise: 'baremetal.read',
    modifiers: [
      'controlServerDbPurgeData',
      'dryRun',
      'onboard',
      'plan',
      'consoleAccount',
      'controllerKey',
      'bootIso',
      'managementIp',
      'provisioningMac',
      'workflow',
      'hostProfile',
      'clusterId',
      'vmRole',
      'vmRemove',
      'vmResources',
      'diskAction',
      'diskById',
      'model',
      'bootService',
      'tftpAddress',
      'nfsTarget',
      'nfsPrimaryDiskMount',
      'nfsDevice',
      'nfsSerial',
      'nfsMountPoint',
      'valuesFile',
      'networkMode',
      'peerId',
      'baremetalConfig',
      'withoutCluster',
      'approveHubChange',
      'commissioningStatus',
      'controllerAddress',
      'authorityAddress',
      'planLifetime',
      'masterKey',
      'repoEngine',
      'repoEnginePrivate',
      'expectEngineHead',
      'expectEnginePrivateHead',
      'branch',
      'bootstrapHttpServerPort',
      'dev',
    ],
    scope: here,
  },
  contract: { otherwise: 'contract.read', modifiers: ALL_OPTIONS },
  'contract run': { otherwise: 'contract.run', modifiers: ALL_OPTIONS },
  package: {
    selectors: {
      dependencyInventory: 'package.inspect',
      plan: 'package.inspect',
      boundary: 'package.inspect',
      edges: 'package.inspect',
      runtimeMap: 'package.inspect',
    },
    otherwise: 'package.manifest',
    modifiers: [
      'sync',
      'install',
      'rename',
      'setRepo',
      'dryRun',
      'lock',
      'imageContext',
      'export',
      'out',
      'lockPackage',
      'applicationTemplate',
      'templateVersion',
      'stageCli',
      'writeManifest',
      'lockfile',
      'switchPlan',
      'json',
    ],
  },
  socketsecurity: {
    selectors: {
      fix: 'socketsecurity.fix',
      patchGet: 'socketsecurity.fix',
      patchApply: 'socketsecurity.fix',
      patchSetup: 'socketsecurity.fix',
    },
    otherwise: 'socketsecurity.audit',
    modifiers: ['audit', 'ci', 'failOn', 'patchScan', 'out', 'dryRun'],
  },
  graphify: {
    selectors: { check: 'graphify.check' },
    otherwise: 'graphify.build',
    modifiers: ['out', 'revision', 'json'],
  },
  release: {
    selectors: { deploy: 'release.publish', ciPush: 'release.publish', pwaBuild: 'release.publish' },
    otherwise: 'release.local',
    modifiers: [
      'build',
      'message',
      'dryRun',
      'mongoHost',
      'mongoUser',
      'mongoPassword',
      'valkeyHost',
      'graphify',
      'cliDocs',
      'changelog',
      'changelogMinVersion',
      'changeSummary',
      'fromNCommit',
      'since',
      'fallback',
      'format',
      'githubEnv',
      'clusterManifests',
      'genericTarget',
      'checkWorkflows',
      'deploymentInventory',
    ],
  },
  'source-release': {
    verb: 0,
    verbs: {
      repository: 'source-release.read',
      job: 'source-release.job',
      workspace: 'source-release.store',
      prune: 'source-release.store',
    },
    modifiers: ALL_OPTIONS,
    scope: ({ options, node }) => ({
      deployIds: oneOf(options.deployId),
      environments: oneOf(options.env),
      nodeIds: oneOf(options.nodeName ?? node),
    }),
  },
  deployment: {
    verb: 0,
    verbs: {
      plan: 'deployment.plan',
      build: 'deployment.build',
      record: 'deployment.record',
      configure: 'deployment.configure',
      verify: 'deployment.verify',
      recover: 'deployment.recover',
      'check-pod': 'deployment.check-pod',
      show: 'deployment.show',
      'rollback-target': 'deployment.show',
      'group-plan': 'deployment.group',
      'group-step': 'deployment.group',
      'group-check': 'deployment.verify',
      'group-restore-point': 'deployment.group',
      'group-show': 'deployment.show',
      'group-recover': 'deployment.recover',
      'prune-plan': 'deployment.verify',
      'prune-apply': 'deployment.prune',
    },
    modifiers: ALL_OPTIONS,
    scope: ({ args, options, resolve }) => ({
      deployIds: oneOf(resolve.deploymentDeployId(args[0], args[1])),
      environments: oneOf(options.env),
      instanceIds: /^dep-/.test(`${args[1]}`) ? resolve.deploymentTarget(args[1]).instanceIds : oneOf(options.instance),
    }),
  },
  'private-release': {
    verb: 0,
    verbs: {
      plan: runnerStage('private-release.plan'),
      approve: choose(
        ['private-release.approve', 'private-release.record-approval', 'private-release.dispatch'],
        ({ options }) =>
          options.node
            ? 'private-release.dispatch'
            : options.signature
              ? 'private-release.record-approval'
              : 'private-release.approve',
      ),
      bundle: 'private-release.bundle',
      acquire: runnerStage('private-release.acquire'),
      'prepare-context': runnerStage('private-release.prepare-context'),
      dependencies: runnerStage('private-release.dependencies'),
      build: runnerStage('private-release.build'),
      transfer: runnerStage('private-release.transfer'),
      verify: runnerStage('private-release.verify'),
      'host-operation': 'private-release.host-operation',
      deploy: runnerStage('private-release.deploy'),
      show: runnerStage('private-release.show'),
      status: runnerStage('private-release.status'),
      follow: runnerStage('private-release.status'),
      cancel: runnerStage('private-release.cancel'),
      resume: 'private-release.dispatch',
      recover: runnerStage('private-release.recover'),
      'publish-control-plane': 'control-plane.publish',
      builders: 'private-release.builders',
      prune: 'private-release.prune',
      'builder-check': 'private-release.builder-check',
      'builder-setup': 'private-release.builder-setup',
      'deployer-evidence': 'private-release.deployer-evidence',
    },
    modifiers: ALL_OPTIONS,
    scope: ({ args, options, node, resolve }) => ({
      deployIds: oneOf(
        ['plan', 'builders', 'prune'].includes(args[0])
          ? args[1]
          : options.node
            ? options.deployId
            : resolve.releaseDeployId(args[1]),
      ),
      environments: args[0] === 'deploy' ? ['production'] : undefined,
      nodeIds: oneOf(['builder-setup', 'prune'].includes(args[0]) ? node : options.node),
    }),
  },
  'auth bootstrap': { otherwise: 'auth.bootstrap', modifiers: ALL_OPTIONS },
  'auth login': { otherwise: 'auth.session', modifiers: ALL_OPTIONS },
  'auth profiles': { otherwise: 'auth.read', modifiers: ALL_OPTIONS },
  'auth use': { otherwise: 'auth.session', modifiers: ALL_OPTIONS },
  'auth whoami': { otherwise: 'auth.read', modifiers: ALL_OPTIONS },
  'auth status': { otherwise: 'auth.read', modifiers: ALL_OPTIONS },
  'auth logout': { otherwise: 'auth.session', modifiers: ALL_OPTIONS },
  'auth doctor': { otherwise: 'auth.read', modifiers: ALL_OPTIONS },
  'auth check': { otherwise: 'auth.read', modifiers: ALL_OPTIONS },
  'auth guard': { otherwise: 'auth.read', modifiers: ALL_OPTIONS },
  'auth link': { otherwise: 'auth.session', modifiers: ALL_OPTIONS },
  'auth users list': { otherwise: 'auth.read', modifiers: ALL_OPTIONS },
  'auth users show': { otherwise: 'auth.read', modifiers: ALL_OPTIONS },
  'auth users add': { otherwise: 'auth.users.change', modifiers: ALL_OPTIONS },
  'auth users grant': { otherwise: 'auth.users.change', modifiers: ALL_OPTIONS },
  'auth users revoke': { otherwise: 'auth.users.change', modifiers: ALL_OPTIONS },
  'auth users rotate-key': { otherwise: 'auth.users.change', modifiers: ALL_OPTIONS },
  'auth accounts list': { otherwise: 'host.access.read', modifiers: ALL_OPTIONS, scope: here },
  'auth accounts add': { otherwise: 'auth.users.change', modifiers: ALL_OPTIONS },
  'auth accounts retire': { otherwise: 'auth.users.change', modifiers: ALL_OPTIONS },
  'auth accounts password': { otherwise: 'host.accounts.password', modifiers: ALL_OPTIONS, scope: here },
  'auth confirm': { otherwise: 'auth.confirm', modifiers: ALL_OPTIONS },
  'auth clusters pin': { otherwise: 'auth.workloads.change', modifiers: ALL_OPTIONS },
  'auth workloads add': { otherwise: 'auth.workloads.change', modifiers: ALL_OPTIONS },
  'auth workloads revoke': { otherwise: 'auth.workloads.change', modifiers: ALL_OPTIONS },
  'auth roles list': { otherwise: 'auth.read', modifiers: ALL_OPTIONS },
  'auth roles show': { otherwise: 'auth.read', modifiers: ALL_OPTIONS },
  'auth operations list': { otherwise: 'auth.read', modifiers: ALL_OPTIONS },
  'auth operations map': { otherwise: 'auth.read', modifiers: ALL_OPTIONS },
  'auth reconcile': { otherwise: 'auth.reconcile', modifiers: ALL_OPTIONS },
  'auth trust install': { otherwise: 'auth.trust', modifiers: ALL_OPTIONS },
  'auth trust remove': { otherwise: 'auth.trust', modifiers: ALL_OPTIONS },
  'auth authority stage': { otherwise: 'auth.authority.rotate', modifiers: ALL_OPTIONS },
  'auth authority commit': { otherwise: 'auth.authority.rotate', modifiers: ALL_OPTIONS },
});

/** Whether a Commander option value selects: given, and not false. */
const isSelected = (value) => value !== undefined && value !== false && value !== null;

const expand = (entry, context) => {
  const value = typeof entry === 'function' ? entry(context) : entry;
  return Array.isArray(value) ? value : [value];
};

/**
 * The operations one invocation is, each with its target scope. An unknown route, verb or operation id is
 * `unclassified`: it is denied to every actor but the root-workstation authority.
 * @param {{path: string, args: Array<*>, options: object, node?: string, resolve?: object}} invocation - `resolve`
 *   reads a target that the arguments name only by reference (a release, a deployment), without a side effect.
 * @returns {Array<{operation: string, scope: object, unclassified?: string}>}
 * @memberof AuthOperationRegistry
 */
const operationsOf = ({ path, args = [], options = {}, node = '', resolve = {} }) => {
  const route = ROUTES[path];
  if (!route) return [{ operation: path, scope: {}, unclassified: `route ${path || '(none)'} is not in the catalog` }];
  const context = { args, options, node, resolve };
  const ids = [];
  if (route.verb !== undefined) {
    const verb = args[route.verb];
    if (!Object.hasOwn(route.verbs, verb))
      return [
        { operation: `${path} ${verb}`, scope: {}, unclassified: `${path} ${verb ?? '(none)'} is not in the catalog` },
      ];
    ids.push(...expand(route.verbs[verb], context));
  }
  for (const [option, entry] of Object.entries(route.selectors ?? {}))
    if (isSelected(options[option])) ids.push(...expand(entry, context));
  if (!ids.length && route.otherwise) ids.push(...expand(route.otherwise, context));
  let scope = {};
  try {
    scope = route.scope?.(context) ?? {};
  } catch (error) {
    scope = { problem: error.message };
  }
  return [...new Set(ids)].map((operation) =>
    OPERATIONS[operation]
      ? { operation, scope }
      : { operation, scope, unclassified: `operation ${operation} is not in the catalog` },
  );
};

/**
 * The catalog as data: each operation with the routes and the executor actions that reach it, for `auth operations`
 * and the inventory.
 * @returns {Array<object>}
 * @memberof AuthOperationRegistry
 */
const operationCatalog = () => {
  const routesOf = new Map(Object.keys(OPERATIONS).map((id) => [id, new Set()]));
  for (const [path, route] of Object.entries(ROUTES))
    for (const entry of [
      ...Object.values(route.verbs ?? {}),
      ...Object.values(route.selectors ?? {}),
      ...(route.otherwise ? [route.otherwise] : []),
    ])
      for (const id of typeof entry === 'function' ? entry.ids : [entry]) routesOf.get(id)?.add(path);
  return Object.entries(OPERATIONS).map(([id, operation]) => ({
    id,
    permission: id,
    ...operation,
    capabilities: operation.capabilities ?? [],
    confirmation: Boolean(operation.confirmation),
    assignable: operation.assignable !== false,
    freshness: freshnessOf(id),
    routes: [...routesOf.get(id)].sort(),
    actions: Object.entries(EXECUTOR_ACTIONS)
      .filter(([, action]) => action.ids.includes(id))
      .map(([name]) => name)
      .sort(),
  }));
};

let digest = '';

/**
 * The digest of the catalog: a session or a request names it, so it never authorizes under another catalog.
 * @returns {string}
 * @memberof AuthOperationRegistry
 */
const catalogDigest = () =>
  (digest ||= crypto.createHash('sha256').update(JSON.stringify(operationCatalog())).digest('hex'));

/**
 * The operations a role grants.
 * @param {string} role
 * @returns {string[]}
 * @memberof AuthOperationRegistry
 */
const operationsOfRole = (role) =>
  Object.entries(OPERATIONS)
    .filter(([, operation]) => operation.roles.includes(role))
    .map(([id]) => id)
    .sort();

export {
  ALL_OPTIONS,
  CLASSES,
  CRON_JOBS,
  EFFECTS,
  OPERATIONS,
  RISKS,
  ROLES,
  ROUTES,
  RUNNERS,
  SCOPE_DIMENSIONS,
  catalogDigest,
  freshnessOf,
  operationCatalog,
  operationsOf,
  operationsOfRole,
};
