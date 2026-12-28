// The deploy and the sync of the monitoring stack against a cluster the shell harness answers: the readiness gate comes
// before every change, the manifests are those of the package in every working directory, and the administrator of
// Grafana converges within the failed logins Grafana allows. A local HTTP server answers as Grafana.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs-extra';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import nodePath from 'node:path';
import Underpost from '../../../../packages/underpost-cli/src/index.js';
import { HYPERVISOR_CONF_PATH } from '../../../../packages/underpost-cli/src/server/hypervisor/topology.js';
import { UNDERPOST_MONITORING } from '../../../../packages/underpost-cli/src/server/ops/monitoring.js';
import { shellHarness } from '../../../support/shell-harness.js';

const NAMESPACE = 'underpost-observability';
const EVENTS = [{ id: 'wireguard-spoke-down', probes: [] }];
const DEPLOYMENT = {
  metadata: { name: 'grafana' },
  spec: { template: { spec: { containers: [{ name: 'grafana' }] } } },
};
const ADMIN = { desired: { username: 'operator', password: 'new', email: 'ops@example.com' }, previousLogin: 'admin' };

let harness;

afterEach(() => {
  harness?.restore();
  vi.restoreAllMocks();
});

describe('the deploy of the monitoring stack', () => {
  let cwd;
  let scratch;
  let gate;

  beforeEach(() => {
    cwd = process.cwd();
    scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-observability-'));
    process.chdir(scratch);
    harness = shellHarness([{ match: 'kubectl create --dry-run=client', stdout: JSON.stringify(DEPLOYMENT) }]);
    vi.spyOn(Underpost.namespace, 'of').mockReturnValue(NAMESPACE);
    vi.spyOn(Underpost.namespace, 'ensure').mockResolvedValue();
    vi.spyOn(Underpost.namespace, 'cluster').mockReturnValue({ clusterDomain: 'cluster.local' });
    vi.spyOn(Underpost.namespace, 'serviceFqdn').mockReturnValue('grafana.fixture');
    vi.spyOn(Underpost.event, 'collectorHosts').mockReturnValue([]);
    vi.spyOn(Underpost.event, 'clusterNodes').mockReturnValue([]);
    gate = vi.spyOn(Underpost.event, 'publicationReady').mockReturnValue({ active: 'active', changed: false });
    const monitor = Underpost.monitor;
    vi.spyOn(monitor, 'ensureObservabilityPrerequisites').mockReturnValue(true);
    vi.spyOn(monitor, 'observabilityScheduling').mockReturnValue({ nodes: ['node-a'] });
    vi.spyOn(monitor, 'resetGrafanaForNode').mockReturnValue(false);
    vi.spyOn(monitor, 'observabilityContextFactory').mockReturnValue({
      namespace: NAMESPACE,
      env: 'production',
      deployIds: [],
      workloads: [],
      clusters: [],
      extraTargets: [],
      probes: [],
      events: EVENTS,
      webhookUrl: 'http://192.0.2.1:39111/event',
      token: 'fixture',
    });
    vi.spyOn(monitor, 'syncGrafanaAdminSecret').mockReturnValue({ ...ADMIN, resourceVersion: '7' });
    vi.spyOn(monitor, 'reloadMonitoringComponent').mockResolvedValue(true);
    vi.spyOn(monitor, 'verifyEventWebhook').mockResolvedValue({ status: 202, accepted: true, current: true });
    vi.spyOn(monitor, 'notifyObservabilitySync').mockResolvedValue();
    vi.spyOn(monitor, 'exposeGrafana').mockReturnValue({ rootUrl: 'http://192.0.2.1:32300', subPath: false, url: '' });
    vi.spyOn(monitor, 'waitForObservabilityDeployment').mockReturnValue();
    vi.spyOn(monitor, 'reconcileGrafanaAdmin').mockResolvedValue();
  });

  afterEach(() => {
    process.chdir(cwd);
    fs.removeSync(scratch);
  });

  it('gives kubectl the configuration through stdin, and no command passes the limit of one argument', async () => {
    await Underpost.monitor.syncObservability({});
    const configuration = harness.inputs[harness.calls.indexOf('kubectl apply -f -')];
    expect(configuration).toContain(`name: ${UNDERPOST_MONITORING.grafana.dashboardsConfigMapName}\n`);
    for (const call of harness.calls) expect(Buffer.byteLength(call), call.slice(0, 80)).toBeLessThan(128 * 1024);
  });

  it('applies the manifests of the package, and reconciles the dispatcher one time', async () => {
    const context = await Underpost.monitor.deployObservability({ nodePort: true });
    const applied = harness.calls.filter((call) => call.startsWith('kubectl apply')).join('\n');
    for (const name of ['prometheus', 'alertmanager', 'blackbox-exporter', 'grafana'])
      expect(applied, name).toContain(`"name":"${name}"`);
    const files = harness.calls.flatMap((call) => /-f (\/\S+\.yaml)/.exec(call)?.[1] ?? []);
    expect(files.map((file) => nodePath.basename(file))).toEqual([
      'storage-class.yaml',
      'pvc.yaml',
      'service.yaml',
      'deployment.yaml',
    ]);
    for (const file of files) expect(fs.existsSync(file), file).toBe(true);
    expect(gate.mock.calls).toEqual([[EVENTS]]);
    expect(context.dispatcher).toBeTruthy();
    expect(Underpost.monitor.reconcileGrafanaAdmin.mock.calls[0][0]).toMatchObject({ ...ADMIN, subPath: false });
  });

  it('names the deployments whose running pods give Prometheus no target', () => {
    harness = shellHarness([
      {
        match: "-n apps -l 'deploy-id in (dd-old-production,dd-new-production)'",
        stdout: JSON.stringify({
          items: [
            { metadata: { labels: { 'deploy-id': 'dd-old-production' } }, spec: { containers: [{}] } },
            {
              metadata: { labels: { 'deploy-id': 'dd-new-production' } },
              spec: { containers: [{ ports: [{ name: 'internal' }] }] },
            },
          ],
        }),
      },
    ]);
    const workloads = [
      { runtime: 'express', deployId: 'dd-old', namespace: 'apps' },
      { runtime: 'static', deployId: 'dd-old', namespace: 'apps' },
      { runtime: 'express', deployId: 'dd-new', namespace: 'apps' },
      { runtime: 'express', deployId: 'dd-absent', namespace: 'empty' },
    ];
    expect(Underpost.monitor.warnUnscrapedDeployments({ workloads, env: 'production' })).toEqual(['dd-old-production']);
    expect(harness.calls).toHaveLength(2);
  });

  describe('with a further cluster', () => {
    const FINGERPRINT = '7a1c2a3b-0000-4111-8222-000011112222';
    const KUBECONFIG = { server: 'https://10.0.0.8:6443', 'tls-server-name': '10.251.1.10' };
    const TOKENS = { match: 'kubectl get secret prometheus-clusters', stdout: JSON.stringify({ 'lxd-a': 'b2xk' }) };
    const cluster = {
      id: 'lxd-a',
      deployIds: ['dd-lab'],
      identity: { fingerprint: FINGERPRINT, servers: [] },
      namespace: 'obs-vm',
      envoyNamespace: 'envoy-vm',
      machines: [],
      hypervisors: [],
    };
    const grant = (hypervisors = []) =>
      Underpost.monitor.grantScrapeAccess({
        clusters: [{ ...cluster, hypervisors }],
        workloads: [{ deployId: 'dd-lab', namespace: 'apps', clusterId: 'lxd-a' }],
        env: 'production',
        namespace: NAMESPACE,
      });
    const applied = () => harness.calls.filter((call) => call.startsWith("kubectl apply -f - <<'EOF'"));

    it('gives the stack the token of the read account that it converges there', async () => {
      harness = shellHarness([
        TOKENS,
        { match: 'get namespace kube-system', stdout: FINGERPRINT },
        { match: 'get secret prometheus-scrape', stdout: 'bmV3' },
      ]);
      expect(await grant()).toEqual({ 'lxd-a': 'connected' });
      const manifest = harness.inputs[harness.calls.indexOf('kubectl --context lxd-a apply -f -')];
      for (const namespace of ['obs-vm', 'envoy-vm', 'apps']) expect(manifest).toContain(`namespace: ${namespace}\n`);
      expect(applied()).toEqual([expect.stringContaining('"data":{"lxd-a":"bmV3"}')]);
    });

    it('changes nothing in another cluster behind the same context, and keeps the last token', async () => {
      harness = shellHarness([TOKENS, { match: 'get namespace kube-system', stdout: 'another-cluster' }]);
      expect(await grant()).toEqual({ 'lxd-a': 'not converged' });
      expect(harness.ran('--context lxd-a apply')).toBe(false);
      expect(applied()).toEqual([expect.stringContaining('"data":{"lxd-a":"b2xk"}')]);
    });

    it('reads the API of the cluster from the kubeconfig of this host, and skips a cluster without a context', () => {
      vi.spyOn(Underpost.namespace, 'furtherClusters').mockReturnValue([
        { clusterId: 'lxd-a', deployIds: ['dd-lab'], cluster: cluster.identity },
        { clusterId: 'lxd-b', deployIds: ['dd-other'], cluster: cluster.identity },
      ]);
      const api = { ...KUBECONFIG, 'certificate-authority-data': Buffer.from('CERT').toString('base64') };
      harness = shellHarness([
        { match: '--context lxd-a', stdout: JSON.stringify(api) },
        { match: '--context lxd-b', code: 1 },
      ]);
      expect(Underpost.monitor.scrapedClusters('production', NAMESPACE)).toEqual([
        expect.objectContaining({ id: 'lxd-a', host: '10.0.0.8:6443', serverName: '10.251.1.10', ca: 'CERT' }),
      ]);
    });

    describe('and an LXD host', () => {
      let access;
      let home;

      beforeEach(() => {
        home = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'metrics-access-'));
        const pairOf = (...args) => {
          const [key, certificate] = ['key', 'crt'].map((name) => nodePath.join(home, name));
          const request = ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];
          execFileSync('openssl', [...request, '-subj', '/CN=test', ...args, '-keyout', key, '-out', certificate], {
            stdio: 'ignore',
          });
          return [key, certificate].map((file) => fs.readFileSync(file, 'utf8'));
        };
        const [key, certificate] = pairOf();
        const [, authority] = pairOf('-addext', 'subjectAltName=DNS:lxd-host,IP:127.0.0.1');
        access = { nodeId: 'hv-0', certificate, key, authority };
        fs.outputJsonSync(HYPERVISOR_CONF_PATH, { hypervisors: { 'hv-0': { cluster: 'lxd-a' } } });
        vi.spyOn(Underpost.event, 'spokes').mockReturnValue([{ nodeName: 'hv-0', managementHost: '192.0.2.20' }]);
      });

      afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

      const install = (document) => {
        const metricsAccess = nodePath.join(home, 'access.json');
        fs.writeFileSync(metricsAccess, JSON.stringify(document));
        return Underpost.monitor.installMetricsAccess({ metricsAccess, env: 'production' });
      };

      it('adds the access to the Secret, and keeps the token of the cluster', () => {
        harness = shellHarness([TOKENS]);
        expect(install(access)).toEqual({ hypervisor: 'hv-0', serverName: 'lxd-host' });
        const [secret] = applied().map((call) => JSON.parse(call.split('\n')[1]).data);
        const base64 = (text) => Buffer.from(text).toString('base64');
        expect(secret).toEqual({
          'lxd-a': 'b2xk',
          'hv-0.crt': base64(access.certificate),
          'hv-0.key': base64(access.key),
          'hv-0.ca': base64(access.authority),
        });
      });

      it('refuses a key of another certificate and an unknown hypervisor, with no text of the key', () => {
        harness = shellHarness([TOKENS]);
        expect(() => install({ ...access, certificate: access.authority })).toThrow(/^the metrics access is no/);
        expect(() => install({ ...access, nodeId: 'other' })).toThrow('has no hypervisor other');
        expect(harness.calls).toEqual([]);
      });

      it('reads a hypervisor only when it gave its access', () => {
        const held = { 'hv-0.ca': Buffer.from(access.authority).toString('base64') };
        harness = shellHarness([{ match: TOKENS.match, stdout: JSON.stringify(held) }]);
        expect(Underpost.monitor.scrapedHypervisors(['hv-0'], NAMESPACE)).toEqual([
          { nodeId: 'hv-0', project: 'underpost-k3s', endpoint: '192.0.2.20:8443', serverName: 'lxd-host' },
        ]);
        harness = shellHarness([TOKENS]);
        expect(Underpost.monitor.scrapedHypervisors(['hv-0'], NAMESPACE)).toEqual([]);
      });

      it('keeps the access of its hypervisors when a sync writes the token again', async () => {
        const held = { 'lxd-a': 'b2xk', 'hv-0.crt': 'Yw==', 'hv-0.key': 'aw==', 'hv-0.ca': 'YQ==', 'hv-9.ca': 'eA==' };
        harness = shellHarness([
          { match: TOKENS.match, stdout: JSON.stringify(held) },
          { match: 'get namespace kube-system', stdout: FINGERPRINT },
          { match: 'get secret prometheus-scrape', stdout: 'bmV3' },
        ]);
        await grant([{ nodeId: 'hv-0' }]);
        const [secret] = applied().map((call) => JSON.parse(call.split('\n')[1]).data);
        expect(secret).toEqual({ 'lxd-a': 'bmV3', 'hv-0.crt': 'Yw==', 'hv-0.key': 'aw==', 'hv-0.ca': 'YQ==' });
      });
    });

    it('refuses a second stack in that cluster', async () => {
      Underpost.namespace.cluster.mockReturnValue({ environment: 'production', clusterId: 'lxd-a' });
      await expect(Underpost.monitor.deployObservability({})).rejects.toThrow(
        'production has one observability stack, outside lxd-a',
      );
      expect(harness.calls).toEqual([]);
    });
  });

  it('changes nothing in the cluster when the gate refuses', async () => {
    gate.mockImplementation(() => {
      throw new Error('[event] remediation targets are unresolved');
    });
    await expect(Underpost.monitor.syncObservability({})).rejects.toThrow('remediation targets are unresolved');
    expect(Underpost.monitor.syncGrafanaAdminSecret).not.toHaveBeenCalled();
    expect(harness.calls).toEqual([]);
  });
});

describe('the administrator of Grafana', () => {
  let server;
  let grafana;

  // Grafana 13: the fifth refused password locks the login, and a password reset does not unlock it.
  beforeEach(async () => {
    grafana = { login: 'admin', password: 'old', prefix: '', failures: {}, updates: [] };
    harness = shellHarness();
    server = http.createServer((request, response) => {
      const answer = (status, body = {}) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(body));
      };
      if (!request.url.startsWith(`${grafana.prefix}/api/`)) return answer(404);
      const path = request.url.slice(`${grafana.prefix}/api`.length);
      if (path === '/health') return answer(200, { database: 'ok' });
      const [login, password] = Buffer.from(`${request.headers.authorization}`.slice('Basic '.length), 'base64')
        .toString()
        .split(':');
      const accepted = harness.ran('admin reset-admin-password') ? 'new' : grafana.password;
      const failures = grafana.failures[login] ?? 0;
      if (failures >= 5 || login !== grafana.login || password !== accepted) {
        grafana.failures[login] = failures + 1;
        return answer(401);
      }
      if (request.method === 'GET') return answer(200, { id: 1, login, email: '', isGrafanaAdmin: true });
      let body = '';
      request.on('data', (chunk) => (body += chunk));
      request.on('end', () => {
        grafana.updates.push([path, JSON.parse(body)]);
        answer(200);
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    vi.spyOn(Underpost.monitor, 'findFreePort').mockResolvedValue(server.address().port);
  });

  afterEach(() => new Promise((resolve) => server.close(resolve)));

  it('takes the new password in one run, with no login near its lock', async () => {
    await Underpost.monitor.reconcileGrafanaAdmin({ namespace: NAMESPACE, ...ADMIN });
    expect(harness.count('admin reset-admin-password')).toBe(1);
    expect(grafana.failures).toEqual({ operator: 2, admin: 1 });
    expect(grafana.updates).toEqual([['/users/1', expect.objectContaining({ login: 'operator' })]]);
  });

  it('resets nothing when Grafana already has the password, at its sub path', async () => {
    Object.assign(grafana, { login: 'operator', password: 'new', prefix: '/grafana' });
    await Underpost.monitor.reconcileGrafanaAdmin({ namespace: NAMESPACE, subPath: true, ...ADMIN });
    expect(harness.ran('admin reset-admin-password')).toBe(false);
    expect(grafana.failures).toEqual({});
  });

  it('names the login lock when Grafana still refuses', async () => {
    grafana.failures = { admin: 5 };
    await expect(Underpost.monitor.reconcileGrafanaAdmin({ namespace: NAMESPACE, ...ADMIN })).rejects.toThrow(
      'locks a login for 5 minutes',
    );
  });
});
