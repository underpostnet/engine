// The deploy and the sync of the monitoring stack against a cluster the shell harness answers: the readiness gate comes
// before every change, the manifests are those of the package in every working directory, and the administrator of
// Grafana converges within the failed logins Grafana allows. A local HTTP server answers as Grafana.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs-extra';
import http from 'node:http';
import os from 'node:os';
import nodePath from 'node:path';
import Underpost from '../../../../packages/underpost-cli/src/index.js';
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
    vi.spyOn(Underpost.event, 'hubs').mockReturnValue([]);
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
