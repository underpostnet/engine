// Every CLI route is in the operation catalog: each command with an action has a route, each of its options selects an
// operation or modifies one, each verb a module accepts maps to an operation, and each protected operation names the
// roles that grant it and the scope it needs. Each protected operation is allowed to a grant of its role inside its
// scope and a fresh policy, and denied without it. A write to a protected target is the operation of that target. The
// fleet-sync role holds the node convergence operations only.
// Every protected route runs a use case of the public API that refuses to start undecided, and only the authorization
// service enters a decided context. A new command, option or verb without a classification fails here.

import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import nodePath from 'node:path';
import { program, resolveInvocation } from '../../../packages/underpost-cli/src/cli/index.js';
import Underpost from '../../../packages/underpost-cli/src/index.js';
import { DOMAIN_ACTIONS, DOMAIN_STORE_OPERATORS } from '../../../packages/underpost-cli/src/cli/domains.js';
import { TLS_OPERATIONS } from '../../../packages/underpost-cli/src/cli/tls.js';
import { INGRESS_OPERATIONS } from '../../../packages/underpost-cli/src/cli/ingress.js';
import { NAMESPACE_OPERATIONS } from '../../../packages/underpost-cli/src/cli/namespace.js';
import { LIFECYCLE_OPERATIONS } from '../../../packages/underpost-cli/src/cli/lifecycle.js';
import { clusterTypeFactory } from '../../../packages/underpost-cli/src/server/runtime/conf.js';
import { SANDBOX_OPERATIONS } from '../../../packages/underpost-cli/src/cli/sandbox.js';
import { decide } from '../../../packages/underpost-cli/src/server/auth/authorization.js';
import {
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
  freshnessOf,
  operationCatalog,
  operationsOf,
  operationsOfRole,
} from '../../../packages/underpost-cli/src/server/auth/operation-registry.js';
import { PROTECTED_USE_CASES } from '../../../packages/underpost-cli/src/server/auth/use-case-guard.js';
import { EXECUTOR_ACTIONS } from '../../../packages/underpost-cli/src/server/auth/executor-actions.js';
import { loadProductCatalogs } from '../../../packages/underpost-runtime/src/catalog.js';
import { nodeCapabilitiesOf } from '../../../packages/underpost-runtime/src/edge.js';

/** Every command that runs an action, by its command path, with its options. */
const routes = (command, path = []) =>
  command.commands.flatMap((child) => {
    const here = [...path, child.name()];
    return [...(child._actionHandler ? [{ path: here.join(' '), command: child }] : []), ...routes(child, here)];
  });

const commands = routes(program);

const idsOf = (entry) => (typeof entry === 'function' ? entry.ids : [entry]);

describe('the CLI operation catalog', () => {
  it('has one route for each command with an action, and no route without a command', () => {
    const paths = commands.map(({ path }) => path);
    expect(paths.filter((path) => !ROUTES[path])).toEqual([]);
    expect(Object.keys(ROUTES).filter((path) => !paths.includes(path))).toEqual([]);
  });

  it('classifies every option of every route once: a selector or a modifier', () => {
    const problems = [];
    for (const { path, command } of commands) {
      const route = ROUTES[path];
      const selectors = Object.keys(route.selectors ?? {});
      const options = [...new Set(command.options.map((option) => option.attributeName()))];
      if (route.modifiers === ALL_OPTIONS) {
        if (selectors.length) problems.push(`${path}: a route whose options all modify has no selector`);
        continue;
      }
      for (const name of options) {
        const count = selectors.filter((s) => s === name).length + route.modifiers.filter((m) => m === name).length;
        if (count !== 1) problems.push(`${path} --${name}: classified ${count} times`);
      }
      for (const name of [...selectors, ...route.modifiers])
        if (!options.includes(name)) problems.push(`${path}: ${name} is no option of the command`);
      for (const option of command.options)
        if (selectors.includes(option.attributeName()) && option.defaultValue !== undefined)
          problems.push(`${path} --${option.attributeName()}: a selector has no default value`);
    }
    expect(problems).toEqual([]);
  });

  it('maps every verb a module accepts to an operation', () => {
    const verbs = (path) => Object.keys(ROUTES[path].verbs).sort();
    expect(verbs('run')).toEqual([...Underpost.run.RUNNERS].sort());
    expect(Object.keys(RUNNERS).sort()).toEqual([...Underpost.run.RUNNERS].sort());
    expect(verbs('tls')).toEqual([...TLS_OPERATIONS].sort());
    expect(verbs('ingress')).toEqual([...INGRESS_OPERATIONS].sort());
    expect(verbs('namespace')).toEqual([...NAMESPACE_OPERATIONS].sort());
    expect(verbs('cluster lifecycle')).toEqual([...LIFECYCLE_OPERATIONS].sort());
    expect(verbs('sandbox')).toEqual([...SANDBOX_OPERATIONS].sort());
    const actions = DOMAIN_ACTIONS.map(({ name }) => name);
    for (const domain of ['secret', 'app']) expect(verbs(domain)).toEqual([...actions].sort());
    for (const domain of ['host', 'state'])
      expect(verbs(domain)).toEqual([...actions, ...DOMAIN_STORE_OPERATORS].sort());
    expect([...CRON_JOBS].sort()).toEqual(Object.keys(Underpost.cron.JOB).sort());
  });

  it('takes a Kind cluster with --kind and with no runtime option, and names it kind by default', async () => {
    const optionsOf = async (line) => (await resolveInvocation(line.split(' '))).options;
    expect(clusterTypeFactory(await optionsOf('cluster --dev --reset'))).toBe('kind');
    expect(clusterTypeFactory(await optionsOf('cluster --dev --reset --kind'))).toBe('kind');
    expect(clusterTypeFactory(await optionsOf('cluster --dev --reset --kubeadm'))).toBe('kubeadm');
    expect(clusterTypeFactory(await optionsOf('cluster --dev --reset --k3s'))).toBe('k3s');
    expect(await optionsOf('cluster --dev --reset --kind-cluster e2e-1')).toMatchObject({ kindCluster: 'e2e-1' });
    const reset = await resolveInvocation(['sandbox', 'reset', '--reset-mongodb']);
    expect(reset).toMatchObject({ path: 'sandbox', args: ['reset', 'kind'], options: { resetMongodb: true } });
  });

  it('names only catalogued operations, and catalogues none that no route, executor action or product reaches', async () => {
    const declared = new Set(
      (await loadProductCatalogs(process.cwd())).flatMap(({ capabilities }) =>
        Object.values(capabilities?.commands ?? {}),
      ),
    );
    // A tree without a product that declares its commands keeps the product operations unreached.
    const reachable = (id) => !OPERATIONS[id].product || declared.size > 0;
    const named = new Set(declared);
    for (const route of Object.values(ROUTES))
      for (const entry of [
        ...Object.values(route.verbs ?? {}),
        ...Object.values(route.selectors ?? {}),
        ...(route.otherwise ? [route.otherwise] : []),
      ])
        for (const id of idsOf(entry)) named.add(id);
    for (const action of Object.values(EXECUTOR_ACTIONS)) for (const id of action.ids) named.add(id);
    expect([...named].filter((id) => !OPERATIONS[id])).toEqual([]);
    expect(Object.keys(OPERATIONS).filter((id) => !named.has(id) && reachable(id))).toEqual([]);
    expect(
      operationCatalog()
        .filter(({ id, routes: reached, actions }) => !reached.length && !actions.length && !declared.has(id))
        .filter(({ id }) => reachable(id))
        .map(({ id }) => id),
    ).toEqual([]);
  });

  it('gives each operation a known class, effect and risk, and each protected one its roles and scope', () => {
    const problems = [];
    for (const [id, operation] of Object.entries(OPERATIONS)) {
      if (!Object.values(CLASSES).includes(operation.class)) problems.push(`${id}: class ${operation.class}`);
      if (!EFFECTS.includes(operation.effect)) problems.push(`${id}: effect ${operation.effect}`);
      if (!RISKS.includes(operation.risk)) problems.push(`${id}: risk ${operation.risk}`);
      for (const role of operation.roles) if (!ROLES[role]) problems.push(`${id}: role ${role}`);
      for (const dimension of operation.scopes)
        if (!SCOPE_DIMENSIONS.includes(dimension)) problems.push(`${id}: scope ${dimension}`);
      const granted = [CLASSES.PROTECTED, CLASSES.READ].includes(operation.class);
      if (granted && operation.assignable !== false && (!operation.roles.length || !operation.scopes.length))
        problems.push(`${id}: a protected operation names its roles and its scope`);
      if (!granted && operation.roles.length) problems.push(`${id}: a ${operation.class} operation grants no role`);
    }
    expect(problems).toEqual([]);
    for (const role of Object.keys(ROLES))
      expect(
        Object.values(OPERATIONS).some(({ roles }) => roles.includes(role)),
        role,
      ).toBe(true);
  });

  it('keeps local development free and gates the operational leaf of a mixed command', () => {
    const classOf = (path, args, options = {}) =>
      operationsOf({ path, args, options }).map(({ operation }) => OPERATIONS[operation].class);
    expect(classOf('client', ['dd-default'])).toEqual([CLASSES.LOCAL]);
    expect(classOf('client', ['dd-default'], { syncEnvPort: true })).toEqual([CLASSES.PROTECTED]);
    expect(classOf('test', ['underpost'])).toEqual([CLASSES.LOCAL]);
    expect(classOf('test', ['underpost'], { job: true })).toEqual([CLASSES.PROTECTED]);
    expect(classOf('image', [], { build: true })).toEqual([CLASSES.LOCAL]);
    expect(classOf('image', [], { build: true, kubeadm: true })).toEqual([CLASSES.LOCAL, CLASSES.PROTECTED]);
    for (const options of [{ ls: true }, { prune: true }, { rm: 'a' }])
      for (const cluster of ['kind', 'kubeadm', 'k3s'])
        expect(classOf('image', [], { ...options, [cluster]: true })).toEqual([CLASSES.LOCAL]);
    const resolve = {
      hostedMachines: (node) => (node === 'host' ? ['vm-0', 'vm-1'] : []),
      selectNodes: ({ nodes, deployId }) => (deployId ? ['vm-1'] : nodes.split(',')),
    };
    const imageOn = (node, options) =>
      operationsOf({ path: 'image', options: { k3s: true, ...options }, node, resolve }).map(
        ({ operation }) => operation,
      );
    for (const selected of [{ nodes: 'vm-0' }, { deployId: 'dd-test' }]) {
      expect(imageOn('host', { prune: true, ...selected })).toEqual(['image.local']);
      expect(imageOn('other', { prune: true, ...selected })).toContain('image.node-runtime');
      expect(imageOn('host', { digest: 'a', ...selected })).toContain('image.node-runtime');
    }
    expect(imageOn('host', { prune: true, nodes: 'vm-0,worker-1' })).toContain('image.node-runtime');
    expect(classOf('new', ['app'])).toEqual([CLASSES.LOCAL]);
    expect(classOf('pwa static', [])).toEqual([CLASSES.LOCAL]);
    expect(classOf('install', [])).toEqual([CLASSES.LOCAL]);
    expect(operationsOf({ path: 'cron', args: ['dd-cron', 'vultr'], options: {} })).toEqual([
      { operation: 'cron.execute.vultr', scope: { deployIds: ['dd-cron'] } },
    ]);
  });

  it('routes a write to a protected target to the operation of that target, never to its provider alone', () => {
    const resolve = {
      pushRepository: () => 'https://github.com/o/engine-private.git',
      selectDeployIds: ({ deployList, all }) => (all ? ['dd-a', 'dd-b'] : [deployList]),
      deploymentTarget: () => ({ deployId: 'dd-cyberia', env: 'production', instanceIds: ['mmo-client'] }),
    };
    const of = (path, args, options = {}) => operationsOf({ path, args, options, resolve });
    const reads = (args, options) => of('deploy', args, { ls: true, ...options })[0].scope.deployIds;
    expect(of('deploy', ['', 'production'], { ls: true, all: true })).toEqual([
      { operation: 'deploy.read', scope: { deployIds: ['dd-a', 'dd-b'], environments: ['production'] } },
    ]);
    expect([reads(['dd-a', 'production']), reads([undefined, 'production'])]).toEqual([['dd-a'], []]);
    expect(of('db', [undefined], { list: true, all: true })[0].scope.deployIds).toEqual(['dd-a', 'dd-b']);
    expect(of('monitor', [undefined, 'development'], { syncProm: true })[0].scope.deployIds).toEqual([]);
    expect(of('push', ['.', 'o/engine'], { branch: 'fix-x' })[0].operation).toBe('repository.push');
    for (const options of [{}, { branch: 'master' }, { branch: 'main' }, { branch: 'fix-x', delete: 'master' }])
      expect(of('push', ['.', 'o/engine'], options)[0].operation, JSON.stringify(options)).toBe(
        'repository.push-public-source',
      );
    expect(of('push', ['.', 'o/engine-core'], { branch: 'master' })[0].operation).toBe('repository.push');
    const authority = { kind: 'authority', principalId: 'authority', reasons: [] };
    expect(
      decide({ operation: 'repository.push-public-source', actor: authority, executor: { nodeRole: 'workstation' } }),
    ).toMatchObject({ decision: 'deny', reasons: [OPERATIONS['repository.push-public-source'].refused] });
    for (const target of ['o/engine-private', 'o/engine-control-private', 'o/engine-cyberia-private', 'o/Not Named'])
      expect(of('push', ['.', target])[0].operation, target).toBe('repository.push-private');
    expect(of('push', ['.'])[0].operation).toBe('repository.push-private');
    expect(of('private-release', ['publish-control-plane'])[0].operation).toBe('control-plane.publish');
    expect(
      of('github dispatch', ['o/engine-cyberia', 'engine-cyberia.cd.yml'], { input: ['deploy_id=dd-cyberia'] }),
    ).toEqual([{ operation: 'run.ssh-deploy', scope: { deployIds: ['dd-cyberia'], environments: ['production'] } }]);
    expect(of('github dispatch', ['o/engine', 'docker-image.ci.yml'])[0].operation).toBe('github.dispatch');
    expect(of('run', ['instance'], { deployment: 'dep-x' })[0]).toMatchObject({
      operation: 'run.instance',
      scope: { deployIds: ['dd-cyberia'], instanceIds: ['mmo-client'] },
    });
    for (const id of ['control-plane.publish', 'repository.push-private', 'repository.create', 'config.sync-private'])
      expect(OPERATIONS[id], id).toMatchObject({ class: CLASSES.PROTECTED, assignable: false });
    // A CronJob and the Release Job of a deployment: a registration names the operations of one workload.
    expect(
      Object.keys(OPERATIONS)
        .filter((id) => OPERATIONS[id].workload)
        .sort(),
    ).toEqual(['app.change', 'cron.execute.backup', 'cron.execute.dns', 'cron.execute.vultr', 'db.change', 'db.read']);
    expect(OPERATIONS['auth.bootstrap']).toMatchObject({ class: CLASSES.PROVIDER, provider: 'unix-root' });
  });

  it('writes the public engine through no workflow: it changes only through a merged pull request', () => {
    const directory = '.github/workflows';
    const writes = fs.readdirSync(directory).flatMap((file) =>
      fs
        .readFileSync(nodePath.join(directory, file), 'utf8')
        .split('\n')
        .filter((line) => /\b(bin push|git\b.*\bpush)\b.*\bunderpostnet\/engine(\.git)?(["'\s]|$)/.test(line))
        .map((line) => `${file}: ${line.trim()}`),
    );
    expect(writes).toEqual([]);
  });

  it('allows each protected operation to a grant of its role in scope, a destructive one only confirmed', () => {
    const problems = [];
    const fresh = { current: true, revision: 1, confirmedAt: new Date().toISOString() };
    const stale = { ...fresh, confirmedAt: new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString() };
    const account = (grants) => ({ kind: 'account', principalId: 'user:probe', binding: { grants }, reasons: [] });
    for (const [id, operation] of Object.entries(OPERATIONS)) {
      if (![CLASSES.PROTECTED, CLASSES.READ].includes(operation.class)) continue;
      const capabilities = operation.capabilities ?? [];
      const nodeRole = ['worker', 'control', 'hypervisor'].find((role) =>
        capabilities.every((capability) => nodeCapabilitiesOf({ role, capabilities }).includes(capability)),
      );
      const executor = { nodeRole, capabilities };
      const scope = Object.fromEntries(operation.scopes.map((dimension) => [dimension, ['probe']]));
      const outside = Object.fromEntries(operation.scopes.map((dimension) => [dimension, ['other']]));
      const decision = (grants, target = scope, freshness = fresh, confirmed = [id]) =>
        decide({ operation: id, scope: target, actor: account(grants), executor, freshness, confirmed }).decision;
      if (operation.assignable === false) {
        if (decision([{ role: Object.keys(ROLES)[0], scope }]) !== 'deny') problems.push(`${id}: not authority only`);
        continue;
      }
      const grant = { role: operation.roles[0], scope };
      if (decision([grant]) !== 'allow') problems.push(`${id}: a grant of ${grant.role} in scope is denied`);
      if (operation.confirmation && decision([grant], scope, fresh, []) !== 'deny')
        problems.push(`${id}: it runs without a signed confirmation`);
      const tier = freshnessOf(id);
      if (tier !== 'none' && decision([grant], scope, stale) !== 'deny')
        problems.push(`${id}: a ${tier} operation is allowed on a node confirmed a week ago`);
      if (decision([grant], outside) !== 'deny') problems.push(`${id}: a target outside the grant is allowed`);
      if (decision([grant], {}) !== 'deny') problems.push(`${id}: a missing target is allowed`);
      const other = Object.keys(ROLES).find((role) => !operation.roles.includes(role));
      if (decision([{ role: other, scope }]) !== 'deny') problems.push(`${id}: ${other} is allowed`);
      if (
        decide({ operation: id, scope, actor: { kind: 'unknown', reasons: ['no session'] }, executor }).decision !==
        'deny'
      )
        problems.push(`${id}: an unknown actor is allowed`);
    }
    expect(problems).toEqual([]);
  });

  it('names the target of every scoped operation: a route without a scope is denied to every grant', () => {
    const untargeted = Object.entries(ROUTES)
      .filter(([, route]) => !route.scope)
      .filter(([, { verbs = {}, selectors = {}, otherwise = [] }]) =>
        [...Object.values(verbs), ...Object.values(selectors), otherwise]
          .flat()
          .flatMap(idsOf)
          .some((id) => OPERATIONS[id].scopes.length),
      )
      .map(([path]) => path);
    expect(untargeted).toEqual([]);
    for (const path of ['auth accounts list', 'auth accounts password'])
      expect(operationsOf({ path, node: 'node-a' })[0].scope, path).toEqual({ nodeIds: ['node-a'] });
  });

  it('gives the fleet-sync role the convergence of a node and nothing else', () => {
    expect(operationsOfRole('fleet-sync-operator')).toEqual([
      'cluster.access',
      'cron.apply',
      'event.service',
      'event.service-stop',
      'fleet.confirm',
      'fleet.deployment-set',
      'fleet.node-exporter',
      'fleet.status',
      'forward-proxy.change',
      'haproxy.change',
      'host.access.read',
      'host.accounts.password',
      'host.diagnose',
      'nfs-root.read',
      'nfs-root.service',
      'private-release.builder-setup',
      'wireguard.host',
    ]);
  });

  it('gives the deployment-viewer role the Deployment list of its deploy ids and nothing else', () => {
    expect(operationsOfRole('deployment-viewer')).toEqual(['deploy.read']);
    const actor = {
      kind: 'account',
      principalId: 'service:probe',
      binding: { grants: [{ role: 'deployment-viewer', scope: { deployIds: ['dd-a', 'dd-b'] } }] },
      reasons: [],
    };
    const of = (operation, deployIds) =>
      decide({
        operation,
        scope: { deployIds, environments: ['production'] },
        actor,
        executor: { nodeRole: 'control' },
        freshness: { current: true, revision: 1, confirmedAt: new Date().toISOString() },
      }).decision;
    expect([of('deploy.read', ['dd-a', 'dd-b']), of('deploy.read', ['dd-c'])]).toEqual(['allow', 'deny']);
    for (const operation of ['db.read', 'secret.read', 'run.deploy-state', 'deploy.apply'])
      expect(of(operation, ['dd-a']), operation).toBe('deny');
  });

  it('keeps the trust path with the authority, and rotation apart from a secret change', () => {
    for (const operation of ['cluster.credentials', 'ssh.account', 'ssh.key', 'private-release.dispatch'])
      expect(OPERATIONS[operation].assignable, operation).toBe(false);
    expect(operationsOfRole('secrets-operator')).toEqual(
      expect.arrayContaining(['secret.change', 'secret.rotate', 'secret.apply']),
    );
  });

  it('runs each protected route through a use case of the public API that refuses to start undecided', () => {
    // The module of the public API each protected route runs; `auth` decides its own authority, and the rest are not
    // exported by the package.
    const USE_CASE_OF = {
      app: 'app',
      baremetal: 'baremetal',
      client: 'client',
      cluster: 'cluster',
      'cluster lifecycle': 'lifecycle',
      cron: 'cron',
      db: 'db',
      deploy: 'deploy',
      deployment: 'deployment',
      'docker-compose': 'dockerCompose',
      event: 'event',
      fs: 'fs',
      github: 'github',
      haproxy: 'wireguard',
      host: 'host',
      image: 'image',
      ingress: 'ingress',
      ip: 'ip',
      lxd: 'lxd',
      metadata: 'db',
      monitor: 'monitor',
      namespace: 'namespace',
      new: 'repo',
      'private-release': 'privateRelease',
      push: 'repo',
      run: 'run',
      sandbox: 'sandbox',
      secret: 'secret',
      'source-release': 'sourceRelease',
      ssh: 'ssh',
      state: 'state',
      test: 'test',
      tls: 'tls',
      vultr: 'vultr',
      wireguard: 'wireguard',
    };
    const OUTSIDE_API = ['auth', 'permissions', 'pwa'];
    const exported = JSON.parse(fs.readFileSync('packages/underpost-cli/package.json', 'utf8')).exports;
    expect(Object.values(exported).filter((target) => /\/(cli|server\/auth)\//.test(target))).toEqual([]);
    const protectedRoutes = Object.entries(ROUTES)
      .filter(([, route]) =>
        [
          ...Object.values(route.verbs ?? {}),
          ...Object.values(route.selectors ?? {}),
          ...(route.otherwise ? [route.otherwise] : []),
        ]
          .flatMap(idsOf)
          .some((id) => [CLASSES.PROTECTED, CLASSES.READ].includes(OPERATIONS[id]?.class)),
      )
      .map(([path]) => path);
    const unmapped = protectedRoutes.filter(
      (path) =>
        !Object.hasOwn(USE_CASE_OF, path) &&
        !Object.hasOwn(USE_CASE_OF, path.split(' ')[0]) &&
        !OUTSIDE_API.includes(path.split(' ')[0]),
    );
    expect(unmapped).toEqual([]);
    for (const module of new Set(Object.values(USE_CASE_OF))) {
      expect(PROTECTED_USE_CASES[module], module).toBeDefined();
      for (const method of PROTECTED_USE_CASES[module])
        expect(() => Underpost[module][method](), `${module}.${method}`).toThrow(/is a protected use case/);
    }
  });

  it('lets only the authorization service enter a decided context', () => {
    const sources = [];
    const visit = (directory) => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const path = nodePath.join(directory, entry.name);
        if (entry.isDirectory() && entry.name !== 'node_modules') visit(path);
        else if (entry.name.endsWith('.js') && fs.readFileSync(path, 'utf8').includes('enterAuthorization'))
          sources.push(path);
      }
    };
    for (const root of [
      'packages/underpost-cli/src',
      'packages/underpost-runtime/src',
      'packages/pwa-builder/src',
      'src',
    ])
      if (fs.existsSync(root)) visit(root);
    expect(sources.sort()).toEqual([
      'packages/underpost-cli/src/cli/auth.js',
      'packages/underpost-cli/src/server/auth/use-case-guard.js',
    ]);
  });

  it('marks an unknown route, verb or job unclassified', () => {
    expect(operationsOf({ path: 'nothing', args: [] })[0].unclassified).toMatch(/not in the catalog/);
    expect(operationsOf({ path: 'tls', args: ['wipe'] })[0].unclassified).toMatch(/tls wipe is not in the catalog/);
    expect(operationsOf({ path: 'cron', args: ['dd-cron', 'mine'] })[0].unclassified).toMatch(
      /cron.execute.mine is not in the catalog/,
    );
  });
});
