'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import http from 'node:http';
import Underpost from '../../../../packages/underpost-cli/src/index.js';
import UnderpostMonitor from '../../../../packages/underpost-cli/src/cli/monitor.js';
import { cronJobYamlFactory } from '../../../../packages/underpost-cli/src/server/ops/cron.js';
import {
  UNDERPOST_MONITORING,
  alertRulesFactory,
  deployedEventIdsFactory,
  dispatcherReportFactory,
  observabilitySyncNoticeFactory,
  nodeExporterManifestFactory,
  nodeExporterServiceFactory,
  nodeExporterServiceScriptFactory,
  k3sVmsDashboardFactory,
  nodeMetricsDashboardFactory,
  alertmanagerConfFactory,
  blackboxConfFactory,
  envoyDashboardFactory,
  eventsDashboardFactory,
  expressDashboardFactory,
  grafanaAdminSecretFactory,
  grafanaDeploymentFactory,
  grafanaDeploymentPatchFactory,
  grafanaExposureFactory,
  grafanaNodePortFactory,
  grafanaResetPlanFactory,
  grafanaStorageResetRequiredFactory,
  monitoringConfigFactory,
  probeGroupsFactory,
  prometheusConfFactory,
  scrapeAccessManifestFactory,
  scrapeDeployListFactory,
  servedRuntimesFactory,
  serviceDnsFactory,
  staleSeriesMatchersFactory,
  staticDashboardFactory,
  unscrapedDeploymentsFactory,
  webhookSecretFactory,
} from '../../../../packages/underpost-cli/src/server/ops/monitoring.js';
import { INTERNAL_METRICS_PATH, INTERNAL_PORT_NAME } from '@underpostnet/runtime/status';
import { hubTunnelAddressFactory } from '../../../../packages/underpost-cli/src/cli/wireguard.js';
import { podSchedulingFactory } from '../../../../packages/underpost-cli/src/server/runtime/pod-scheduling.js';
import { shellHarness } from '../../../support/shell-harness.js';

// A deploy that mixes every runtime shape the router can carry: two scrapeable
// Express paths, one non-Express runtime, and one redirect-only entry.
const CONF_SERVER = {
  'www.example.com': {
    '/': { runtime: 'express' },
    '/api': { runtime: 'express' },
    '/legacy': { runtime: 'static' },
  },
  'old.example.com': {
    '/': { runtime: 'express', redirect: 'https://www.example.com' },
  },
};

const PROBES = [
  { eventId: 'wireguard-server-down', module: 'icmp', targets: ['10.0.0.1'], labels: { underpost_role: 'hub' } },
  {
    eventId: 'wireguard-spoke-down',
    module: 'icmp',
    targets: ['10.0.0.2'],
    labels: { underpost_role: 'spoke', underpost_spoke: 'node-a' },
  },
  {
    eventId: 'wireguard-spoke-down',
    module: 'icmp',
    targets: ['10.0.0.3'],
    labels: { underpost_role: 'spoke', underpost_spoke: 'node-b' },
  },
  { eventId: 'other-down', module: 'tcp_connect', targets: ['1.2.3.4:443'] },
];

const docs = (yaml) => yaml.split('\n---\n').filter((doc) => doc.trim());
const kind = (yaml, name) => docs(yaml).find((doc) => doc.includes(`\nkind: ${name}\n`));
const configMap = (yaml, name) => docs(yaml).find((doc) => doc.includes(`  name: ${name}\n`));

describe('servedRuntimesFactory', () => {
  it('names each runtime that serves a host path one time, and no redirect', () => {
    expect(servedRuntimesFactory(CONF_SERVER)).to.deep.equal(['express', 'static']);
    expect(
      servedRuntimesFactory({ 'a.test': { '/': { runtime: 'static', redirect: 'https://b.test' } } }),
    ).to.deep.equal([]);
    expect(servedRuntimesFactory()).to.deep.equal([]);
  });
});

describe('scrapeDeployListFactory', () => {
  const routers = { cronDeployId: 'dd-cron', routerDeployIds: ['dd-core', 'dd-cyberia'] };

  it('defaults to the cron deploy plus the router deploys, the set loadCronDeployEnv loads', () => {
    expect(scrapeDeployListFactory(routers)).to.deep.equal(['dd-cron', 'dd-core', 'dd-cyberia']);
  });

  it('narrows to an explicit id or list without re-adding the defaults', () => {
    expect(scrapeDeployListFactory({ ...routers, deployId: 'dd-cyberia' })).to.deep.equal(['dd-cyberia']);
    expect(scrapeDeployListFactory({ ...routers, deployId: 'dd-core, dd-test' })).to.deep.equal(['dd-core', 'dd-test']);
  });

  it('never scrapes one deploy twice when the cron deploy is also in the router', () => {
    expect(scrapeDeployListFactory({ cronDeployId: 'dd-core', routerDeployIds: ['dd-core', 'dd-core'] })).to.deep.equal(
      ['dd-core'],
    );
  });

  it('resolves to nothing rather than guessing when neither router file has content', () => {
    expect(scrapeDeployListFactory({})).to.deep.equal([]);
    expect(scrapeDeployListFactory()).to.deep.equal([]);
  });
});

describe('probeGroupsFactory', () => {
  it('groups probes by module so one job serves every event probing that way', () => {
    const groups = probeGroupsFactory(PROBES);
    expect(groups.map((group) => group.module)).to.deep.equal(['icmp', 'tcp_connect']);
    expect(groups[0].groups).to.have.length(3);
  });

  it('keeps each probe its own labelled group, so a fan-out event names its subject', () => {
    const [icmp] = probeGroupsFactory(PROBES);
    expect(icmp.groups.map((group) => group.labels)).to.deep.equal([
      { underpost_event: 'wireguard-server-down', underpost_role: 'hub' },
      { underpost_event: 'wireguard-spoke-down', underpost_role: 'spoke', underpost_spoke: 'node-a' },
      { underpost_event: 'wireguard-spoke-down', underpost_role: 'spoke', underpost_spoke: 'node-b' },
    ]);
  });

  it('always labels a probe with its event, even when it carries no labels of its own', () => {
    const [group] = probeGroupsFactory([{ eventId: 'solo', module: 'icmp', targets: ['1.1.1.1'] }]);
    expect(group.groups[0].labels).to.deep.equal({ underpost_event: 'solo' });
  });

  it('drops probes that carry no target, module, or event', () => {
    expect(
      probeGroupsFactory([
        { eventId: 'a', module: 'icmp', targets: [] },
        { eventId: '', module: 'icmp', targets: ['1.1.1.1'] },
        { eventId: 'a', module: '', targets: ['1.1.1.1'] },
      ]),
    ).to.deep.equal([]);
  });
});

describe('prometheusConfFactory', () => {
  const conf = prometheusConfFactory({
    workloads: [
      { runtime: 'express', deployId: 'dd-core', namespace: 'apps' },
      { runtime: 'express', deployId: 'dd-shop', namespace: 'shop' },
      { runtime: 'static', deployId: 'dd-pages', namespace: 'apps' },
    ],
    env: 'production',
    extraTargets: ['127.0.0.1:9100'],
    probes: PROBES,
    namespace: 'obs',
    envoyNamespace: 'gateway-system',
  });

  const job = (name) => conf.split('\n\n').find((block) => block.includes(`job_name: '${name}'`));

  it('discovers the pods of each runtime at their internal port, and names no public host', () => {
    const express = job('underpost-express');
    expect(express).to.include(`metrics_path: ${INTERNAL_METRICS_PATH}`);
    expect(express).to.include("names: ['apps', 'shop']");
    expect(express).to.include(
      `source_labels: [__meta_kubernetes_pod_container_port_name]\n        regex: ${INTERNAL_PORT_NAME}\n        action: keep`,
    );
    expect(express).to.include("regex: '(?:dd-core|dd-shop)-production'\n        action: keep");
    expect(express).to.include('honor_labels: true');
    expect(express).to.not.include('static_configs');
    expect(job('underpost-static')).to.include("regex: '(?:dd-pages)-production'\n        action: keep");
  });

  it('discovers the Envoy data plane instead of naming its generated Deployment', () => {
    expect(conf).to.include('kubernetes_sd_configs');
    expect(conf).to.include(`names: ['gateway-system']`);
    expect(conf).to.include(`replacement: '$1:${UNDERPOST_MONITORING.envoy.metricsPort}'`);
    expect(conf).to.include(`metrics_path: ${UNDERPOST_MONITORING.envoy.metricsPath}`);
  });

  it('labels every probe target with the event whose rule selects on it', () => {
    expect(conf).to.include("underpost_event: 'wireguard-server-down'");
    expect(conf).to.include("underpost_event: 'other-down'");
  });

  it('carries the spoke id into the scrape config, so the alert can name it', () => {
    expect(conf).to.include("underpost_spoke: 'node-a'");
    expect(conf).to.include("underpost_spoke: 'node-b'");
  });

  it('addresses the exporter and Alertmanager by namespace-qualified name', () => {
    expect(conf).to.include(
      serviceDnsFactory(UNDERPOST_MONITORING.blackbox.name, UNDERPOST_MONITORING.blackbox.port, 'obs'),
    );
    expect(conf).to.include(
      serviceDnsFactory(UNDERPOST_MONITORING.alertmanager.name, UNDERPOST_MONITORING.alertmanager.port, 'obs'),
    );
  });

  it('omits the extra-target job when nothing extra is requested', () => {
    expect(prometheusConfFactory({})).to.not.include('underpost-extra');
  });
});

describe('the scrape of a further cluster', () => {
  const cluster = {
    id: 'lxd-a',
    host: '10.0.0.8:6443',
    serverName: '10.251.1.10',
    ca: 'CERT\nLINE\n',
    namespace: 'obs-vm',
    envoyNamespace: 'envoy-vm',
    machines: [
      { id: 'vm-a', hypervisor: 'hv-0' },
      { id: 'vm-b', hypervisor: 'hv-1' },
    ],
    hypervisors: [{ nodeId: 'hv-0', project: 'vms', endpoint: '192.0.2.20:8443', serverName: 'lxd-host' }],
  };
  const conf = prometheusConfFactory({
    workloads: [
      { runtime: 'express', deployId: 'dd-core', namespace: 'apps' },
      { runtime: 'express', deployId: 'dd-lab', namespace: 'apps', clusterId: 'lxd-a' },
    ],
    clusters: [cluster],
    env: 'production',
    envoyNamespace: 'envoy',
  });
  const job = (name) => conf.split('\n\n').find((block) => block.includes(`job_name: '${name}'`));

  it('keeps the deployments of each cluster in the jobs of that cluster', () => {
    expect(job('underpost-express')).to.include("regex: '(?:dd-core)-production'");
    expect(job('underpost-express')).to.not.include('api_server');
    expect(job('underpost-express-lxd-a')).to.include("regex: '(?:dd-lab)-production'");
  });

  it('discovers and reads the pods through the API of the cluster, with its token and its certificate', () => {
    for (const [name, namespace] of [
      ['envoy-gateway-lxd-a', 'envoy-vm'],
      ['underpost-express-lxd-a', 'apps'],
      ['node-exporter-lxd-a', 'obs-vm'],
      ['kubelet-metrics-lxd-a', 'obs-vm'],
    ]) {
      const block = job(name);
      expect(block, name).to.include("api_server: 'https://10.0.0.8:6443'");
      expect(block, name).to.include(`names: ['${namespace}']`);
      expect(block.split('credentials_file: /etc/prometheus/clusters/lxd-a').length, name).to.equal(3);
      expect(block, name).to.include('server_name: 10.251.1.10');
      expect(block, name).to.include('ca: "CERT\\nLINE\\n"');
      expect(block, name).to.include("replacement: '/api/v1/namespaces/$1/pods/$2:$3/proxy$4'");
    }
  });

  it('keeps the job and the instance of a direct target, and names the cluster', () => {
    const block = job('node-exporter-lxd-a');
    expect(block).to.include("target_label: job\n        replacement: 'node-exporter'");
    expect(block).to.include("target_label: cluster\n        replacement: 'lxd-a'");
    expect(block).to.include("target_label: underpost_role\n        replacement: 'vm'");
    expect(block.indexOf('target_label: instance')).to.be.below(block.indexOf('target_label: __metrics_path__'));
    expect(block.indexOf('target_label: __metrics_path__')).to.be.below(block.indexOf("replacement: '10.0.0.8:6443'"));
  });

  it('names the VM and its hypervisor on each series of a VM', () => {
    for (const name of ['node-exporter-lxd-a', 'kubelet-metrics-lxd-a']) {
      const block = job(name);
      expect(block, name).to.include('__meta_kubernetes_pod_node_name]\n        target_label: node');
      for (const [vm, hypervisor] of [
        ['vm-a', 'hv-0'],
        ['vm-b', 'hv-1'],
      ])
        expect(block, name).to.include(
          `regex: '${vm}'\n        target_label: hypervisor\n        replacement: '${hypervisor}'`,
        );
    }
    expect(job('lxd-hv-0')).to.include("source_labels: [name]\n        regex: '(.+)'\n        target_label: node");
  });

  it('reads the VMs from the LXD host with the identity of Prometheus, and one project of it', () => {
    const block = job('lxd-hv-0');
    for (const part of [
      "targets: ['192.0.2.20:8443']",
      "project: ['vms']",
      'cert_file: /etc/prometheus/clusters/hv-0.crt',
      'key_file: /etc/prometheus/clusters/hv-0.key',
      'ca_file: /etc/prometheus/clusters/hv-0.ca',
      'server_name: lxd-host',
      "hypervisor: 'hv-0'",
    ])
      expect(block, part).to.include(part);
    expect(conf).to.not.include('insecure_skip_verify');
    expect(conf).to.not.include("job_name: 'lxd-hv-1'");
  });

  it('keeps only the metrics that it names of the sources with thousands of series', () => {
    for (const [name, metrics] of [
      ['lxd-hv-0', UNDERPOST_MONITORING.lxd.metrics],
      ['k3s-lxd-a', UNDERPOST_MONITORING.k3s.metrics],
      ['kubelet-metrics-lxd-a', UNDERPOST_MONITORING.kubeletMetrics.metrics],
    ])
      expect(job(name), name).to.include(`regex: '${metrics.join('|')}'\n        action: keep`);
  });

  it('gives Prometheus there only the pods of the scraped namespaces and the metrics of the API', () => {
    const manifest = scrapeAccessManifestFactory({ namespace: 'obs-vm', scraped: ['obs-vm', 'apps', 'apps'] });
    const rolesOf = (account) =>
      docs(manifest)
        .filter((doc) => /\nkind: ClusterRole\n/.test(doc) && doc.includes(`app: ${account}\n`))
        .flatMap((doc) => doc.match(/(nonResourceURLs|resources|verbs): .*/g));
    expect(rolesOf('prometheus')).to.deep.equal([
      "resources: ['pods']",
      "verbs: ['get', 'list', 'watch']",
      "resources: ['pods/proxy']",
      "verbs: ['get']",
      "nonResourceURLs: ['/metrics']",
      "verbs: ['get']",
    ]);
    expect(rolesOf('kubelet-metrics')).to.deep.equal(["resources: ['nodes/metrics']", "verbs: ['get']"]);
    expect(manifest).to.not.include('nodes/proxy');
    expect(manifest.match(/^kind: RoleBinding$/gm)).to.have.lengthOf(2);
  });

  it('gives one path of the kubelet to Prometheus, and verifies the kubelet by the name of its node', () => {
    const site = kind(scrapeAccessManifestFactory({ namespace: 'obs-vm', scraped: ['obs-vm'] }), 'ConfigMap');
    expect(site.match(/location .*/g)).to.deep.equal(['location = /metrics/cadvisor {', 'location / { return 404; }']);
    expect(site).to.include('proxy_ssl_verify on;');
    expect(site).to.include('proxy_ssl_name ${NODE_NAME};');
  });

  it('mounts the tokens where the jobs read them', () => {
    const { clusterTokensSecretName, clusterTokensPath } = UNDERPOST_MONITORING.prometheus;
    const deployment = fs.readFileSync('packages/underpost-cli/manifests/prometheus/deployment.yaml', 'utf8');
    expect(deployment).to.include(`mountPath: ${clusterTokensPath}/\n`);
    expect(deployment).to.include(`secretName: ${clusterTokensSecretName}\n            optional: true`);
  });
});

describe('alertRulesFactory', () => {
  const events = [
    {
      id: 'wireguard-server-down',
      description: 'hub down',
      alert: { name: 'UnderpostWireguardServerDown', expr: 'probe_success == 0', for: '2m' },
    },
    {
      id: 'wireguard-spoke-down',
      description: 'spoke down',
      alert: {
        name: 'UnderpostWireguardSpokeDown',
        expr: 'probe_success == 0',
        for: '2m',
        summary: 'spoke {{ $labels.underpost_spoke }} unreachable',
      },
    },
    { id: 'no-rule', description: 'nothing to alert on' },
  ];

  it('emits a rule per event that defines one, always labelled with its event id', () => {
    const rules = alertRulesFactory(events);
    expect(rules).to.include('alert: UnderpostWireguardServerDown');
    expect(rules).to.include('alert: UnderpostWireguardSpokeDown');
    expect(rules).to.include("underpost_event: 'wireguard-server-down'");
    expect(rules).to.include("underpost_event: 'wireguard-spoke-down'");
    expect(rules).to.include('severity: critical');
    expect(rules).to.not.include('no-rule');
  });

  it('keeps the subject label template in the summary, so a spoke alert names the spoke', () => {
    expect(alertRulesFactory(events)).to.include('{{ $labels.underpost_spoke }}');
  });

  it('skips an event whose alert window the contract never declared', () => {
    const rules = alertRulesFactory([{ id: 'undeclared', alert: { name: 'UnderpostUndeclared', expr: 'up == 0' } }]);
    expect(rules).to.not.include('UnderpostUndeclared');
    expect(rules).to.not.include('for: 2m');
  });

  it('renders an empty rule list rather than invalid YAML', () => {
    expect(alertRulesFactory([])).to.include('rules:\n      []');
  });
});

describe('alertmanagerConfFactory', () => {
  const conf = alertmanagerConfFactory({ webhookUrl: 'http://10.0.0.5:9099/event' });

  it('groups by subject as well as by event, so one webhook covers one spoke', () => {
    expect(conf).to.include("group_by: ['alertname', 'underpost_event', 'underpost_spoke']");
  });

  it('routes only labelled alerts to the dispatcher and everything else nowhere', () => {
    expect(conf).to.include('underpost_event =~ ".+"');
    expect(conf).to.include("receiver: 'underpost-null'");
    expect(conf).to.include("url: 'http://10.0.0.5:9099/event'");
  });

  it('never delivers a resolution notice, which would re-run remediation', () => {
    expect(conf).to.include('send_resolved: false');
  });

  it('always presents the mounted bearer token', () => {
    expect(conf).to.include(`credentials_file: /etc/alertmanager/secret/${UNDERPOST_MONITORING.alertmanager.tokenKey}`);
  });

  it('renders no inhibition when no event declares one', () => {
    expect(conf).to.not.include('inhibit_rules');
  });

  it('silences the rendered dependants of a vantage alert, never the alert itself', () => {
    const inhibited = alertmanagerConfFactory({
      webhookUrl: 'http://10.0.0.5:9099/event',
      events: [
        { id: 'wireguard-spoke-down', inhibits: ['wireguard-spoke-down', 'public-ingress-down', 'not-rendered'] },
        { id: 'public-ingress-down' },
      ],
    });
    const { vantageLabel } = UNDERPOST_MONITORING;
    expect(inhibited).to.include('inhibit_rules:');
    expect(inhibited).to.include(`- underpost_event = "wireguard-spoke-down"\n      - ${vantageLabel} = "true"`);
    expect(inhibited).to.include(`- underpost_event =~ "wireguard-spoke-down|public-ingress-down"`);
    expect(inhibited).to.include(`- ${vantageLabel} != "true"`);
    expect(inhibited).to.not.include('not-rendered');
  });
});

describe('alertmanager repeat intervals', () => {
  it('gives an event with its own interval a route before the common one', () => {
    const conf = alertmanagerConfFactory({
      webhookUrl: 'http://10.0.0.5:9099/event',
      events: [
        { id: 'slow', schedule: { repeatInterval: '24h' } },
        { id: 'fast', schedule: { repeatInterval: '' } },
      ],
    });
    expect(conf).to.include('- underpost_event = "slow"\n      repeat_interval: 24h');
    expect(conf).to.not.include('"fast"');
    expect(conf.indexOf('"slow"')).to.be.lessThan(conf.indexOf('underpost_event =~ ".+"'));
  });
});

describe('dispatcherReportFactory', () => {
  const settled = { active: 'active', settled: true };

  it('says what the sync did to the unit and what the receiver answered', () => {
    expect(dispatcherReportFactory({ ...settled, changed: true }, { accepted: true, current: true })).to.equal(
      'restarted, on this revision',
    );
    expect(dispatcherReportFactory({ ...settled, changed: false }, { accepted: true, current: false })).to.equal(
      'unchanged, on another revision',
    );
  });

  it('reports a host that does not run the dispatcher, and a receiver that does not answer', () => {
    expect(dispatcherReportFactory(undefined, { accepted: false })).to.equal(
      'not reconciled from this host, not answering',
    );
    expect(dispatcherReportFactory({ active: 'failed', settled: false }, { accepted: true })).to.equal(
      'not running (failed), answering',
    );
  });
});

describe('observabilitySyncNoticeFactory', () => {
  it('names the stack, the source, the dispatcher and what was provisioned', () => {
    const { subject, text } = observabilitySyncNoticeFactory({
      namespace: 'underpost-observability',
      host: 'control-node',
      deployIds: ['dd-core', 'dd-test'],
      scrapeTargets: 15,
      clusters: { 'lxd-a': 'connected' },
      events: ['wireguard-spoke-down'],
      revision: 'abc123',
      dispatcher: 'restarted, on this revision',
      timestamp: '2026-12-04T00:00:00.000Z',
    });
    expect(subject).to.equal('[underpost] observability-sync — underpost-observability — synced');
    expect(text.split('\n')).to.deep.equal([
      'event:          observability-sync',
      'namespace:      underpost-observability',
      'synced from:    control-node',
      'revision:       abc123',
      'dispatcher:     restarted, on this revision',
      'deploys:        dd-core, dd-test',
      'scrape targets: 15',
      'cluster:        lxd-a, connected',
      'events:         wireguard-spoke-down',
      'timestamp:      2026-12-04T00:00:00.000Z',
    ]);
  });
});

describe('blackboxConfFactory', () => {
  it('defines exactly the modules the probes name', () => {
    const conf = blackboxConfFactory();
    for (const module of ['http_2xx', 'tcp_connect', 'icmp']) expect(conf).to.include(`${module}:`);
  });

  it('verifies the certificate of an HTTP probe', () => {
    expect(blackboxConfFactory()).to.include('insecure_skip_verify: false');
    expect(blackboxConfFactory()).to.not.include('insecure_skip_verify: true');
  });

  it('lets the icmp prober open its unprivileged socket, with the raw socket as fallback', () => {
    const deployment = fs.readFileSync('./packages/underpost-cli/manifests/blackbox-exporter/deployment.yaml', 'utf8');
    expect(deployment).to.include("- name: net.ipv4.ping_group_range\n            value: '0 2147483647'");
    expect(deployment).to.include('- NET_RAW');
  });
});

describe('monitoringConfigFactory', () => {
  const yaml = monitoringConfigFactory({
    namespace: 'obs',
    prometheusConf: 'global:\n  scrape_interval: 30s\n',
    alertRules: 'groups: []\n',
    alertmanagerConf: 'route:\n  receiver: x\n',
    blackboxConf: 'modules: {}\n',
  });

  it('binds the pod-discovery ClusterRoleBinding to the namespace it renders into', () => {
    const binding = kind(yaml, 'ClusterRoleBinding');
    expect(binding).to.include('namespace: obs');
    expect(binding).to.include(`name: ${UNDERPOST_MONITORING.prometheus.name}`);
  });

  it('emits every ConfigMap the four components mount', () => {
    for (const name of [
      UNDERPOST_MONITORING.prometheus.configMapName,
      UNDERPOST_MONITORING.prometheus.rulesConfigMapName,
      UNDERPOST_MONITORING.alertmanager.configMapName,
      UNDERPOST_MONITORING.blackbox.configMapName,
      UNDERPOST_MONITORING.grafana.datasourcesConfigMapName,
      UNDERPOST_MONITORING.grafana.dashboardProviderConfigMapName,
      UNDERPOST_MONITORING.grafana.dashboardsConfigMapName,
    ])
      expect(configMap(yaml, name), name).to.be.a('string');
  });

  it('indents each embedded file under its block scalar', () => {
    expect(configMap(yaml, UNDERPOST_MONITORING.prometheus.configMapName)).to.include(
      '  prometheus.yml: |\n    global:\n      scrape_interval: 30s',
    );
  });

  it('points the provisioned datasource at Prometheus in the same namespace', () => {
    expect(configMap(yaml, UNDERPOST_MONITORING.grafana.datasourcesConfigMapName)).to.include(
      serviceDnsFactory(UNDERPOST_MONITORING.prometheus.name, UNDERPOST_MONITORING.prometheus.port, 'obs'),
    );
  });

  it('never renders Grafana administrator credentials into a ConfigMap', () => {
    expect(yaml).to.not.include('GF_SECURITY_ADMIN_PASSWORD');
    expect(yaml).to.not.include('admin-password');
  });
});

describe('grafanaAdminSecretFactory', () => {
  it('renders credentials only as Secret data', () => {
    const secret = grafanaAdminSecretFactory({ username: 'operator', password: 'S3cret!', namespace: 'obs' });
    expect(secret).to.include('kind: Secret');
    expect(secret).to.include('name: grafana-admin');
    expect(secret).to.include(`admin-user: ${Buffer.from('operator').toString('base64')}`);
    expect(secret).to.include(`admin-password: ${Buffer.from('S3cret!').toString('base64')}`);
    expect(secret).to.not.include('S3cret!');
  });
});

describe('webhookSecretFactory', () => {
  it('base64-encodes the token under the key Alertmanager reads as a file', () => {
    const secret = webhookSecretFactory({ token: 'shhh', namespace: 'obs' });
    expect(secret).to.include(
      `${UNDERPOST_MONITORING.alertmanager.tokenKey}: ${Buffer.from('shhh').toString('base64')}`,
    );
    expect(secret).to.include('namespace: obs');
  });
});

describe('grafanaExposureFactory', () => {
  it('serves from the sub-path behind the edge, keeping the prefix in the root URL', () => {
    // With serve_from_sub_path Grafana expects to receive /grafana, so the route
    // must not rewrite it away.
    expect(grafanaExposureFactory({ host: 'www.example.com' })).to.deep.equal({
      rootUrl: 'https://www.example.com/grafana/',
      subPath: true,
      url: 'https://www.example.com/grafana',
    });
  });

  it('owns the whole origin on a NodePort, so it serves from the root', () => {
    expect(grafanaExposureFactory({ nodeIp: '192.168.1.85', nodePort: 32300 })).to.deep.equal({
      rootUrl: 'http://192.168.1.85:32300/',
      subPath: false,
      url: 'http://192.168.1.85:32300',
    });
  });

  it('prefers the edge host when both exposures are published', () => {
    const exposure = grafanaExposureFactory({ host: 'www.example.com', nodeIp: '192.168.1.85' });
    expect(exposure.subPath).to.equal(true);
    expect(exposure.url).to.equal('https://www.example.com/grafana');
  });

  it('falls back to the port-forward origin when nothing is published', () => {
    expect(grafanaExposureFactory({})).to.deep.equal({
      rootUrl: 'http://localhost:3000/',
      subPath: false,
      url: 'http://localhost:3000',
    });
  });
});

describe('grafana rollout constraints', () => {
  it('rolls Grafana with Recreate so one process owns its data directory', () => {
    const deployment = fs.readFileSync('./packages/underpost-cli/manifests/grafana/deployment.yaml', 'utf8');
    const pvc = fs.readFileSync('./packages/underpost-cli/manifests/grafana/pvc.yaml', 'utf8');
    expect(pvc).to.include('ReadWriteOnce');
    expect(deployment).to.include('strategy:');
    expect(deployment).to.include('type: Recreate');
  });

  it('keeps the URL model out of the manifest, so the exposure owns it', () => {
    const deployment = fs.readFileSync('./packages/underpost-cli/manifests/grafana/deployment.yaml', 'utf8');
    expect(deployment).to.not.include('GF_SERVER_ROOT_URL:');
    expect(deployment).to.not.include('GF_SERVER_SERVE_FROM_SUB_PATH:');
  });

  it('publishes browser access separately from the datasource Service', () => {
    expect(fs.readFileSync('./packages/underpost-cli/manifests/grafana/service.yaml', 'utf8')).to.include(
      'type: ClusterIP',
    );
  });

  it('resets the persisted admin through stdin against Grafana container paths', () => {
    const monitor = fs.readFileSync('./packages/underpost-cli/src/cli/monitor.js', 'utf8');
    expect(monitor).to.include('admin reset-admin-password --password-from-stdin');
    expect(monitor).to.include('GF_PATHS_CONFIG:-/etc/grafana/grafana.ini');
    expect(monitor).to.include('GF_PATHS_DATA:-/var/lib/grafana');
  });
});

describe('grafanaDeploymentFactory', () => {
  const deployment = {
    kind: 'Deployment',
    metadata: { name: 'grafana' },
    spec: {
      template: {
        spec: {
          containers: [{ name: 'grafana', env: [{ name: 'GF_SECURITY_ADMIN_USER', value: 'operator' }] }],
        },
      },
    },
  };
  const exposure = { rootUrl: 'http://192.168.1.85:32300/', subPath: false };

  it('places Grafana and configures its origin before the Deployment is applied', () => {
    const rendered = grafanaDeploymentFactory({
      deployment,
      exposure,
      namespace: 'obs',
      scheduling: podSchedulingFactory({ hostnames: ['node-a'] }),
      adminSecretVersion: '42',
    });
    expect(rendered.metadata.namespace).to.equal('obs');
    expect(rendered.spec.template.spec.affinity).to.deep.equal(
      podSchedulingFactory({ hostnames: ['node-a'] }).affinity,
    );
    expect(rendered.spec.template.spec).to.not.have.property('tolerations');
    expect(rendered.spec.template.spec.containers[0].env).to.deep.equal([
      {
        name: 'GF_SECURITY_ADMIN_USER',
        valueFrom: { secretKeyRef: { name: 'grafana-admin', key: 'admin-user' } },
      },
      {
        name: 'GF_SECURITY_ADMIN_PASSWORD',
        valueFrom: { secretKeyRef: { name: 'grafana-admin', key: 'admin-password' } },
      },
      { name: 'GF_SERVER_ROOT_URL', value: exposure.rootUrl },
      { name: 'GF_SERVER_SERVE_FROM_SUB_PATH', value: 'false' },
    ]);
    expect(rendered.spec.template.spec.containers[0].env.map(({ name }) => name)).to.not.include(
      'GF_SECURITY_ADMIN_EMAIL',
    );
    expect(rendered.spec.template.metadata.annotations).to.deep.equal({
      'underpost.net/grafana-admin-secret-version': '42',
    });
    expect(deployment.metadata).to.not.have.property('namespace');
  });

  it('uses the same runtime fields when republishing an existing Deployment, and keeps the live node', () => {
    const patch = grafanaDeploymentPatchFactory({ exposure });
    expect(patch.spec.template.spec).to.not.have.any.keys('affinity', 'nodeSelector', 'tolerations');
    expect(patch.spec.template.spec.containers[0].env).to.deep.equal([
      { name: 'GF_SERVER_ROOT_URL', value: exposure.rootUrl },
      { name: 'GF_SERVER_SERVE_FROM_SUB_PATH', value: 'false' },
    ]);
  });

  it('adds Secret references and its rollout version during credential convergence', () => {
    const patch = grafanaDeploymentPatchFactory({ exposure, adminSecretVersion: '43' });
    expect(patch.spec.template.metadata.annotations).to.deep.equal({
      'underpost.net/grafana-admin-secret-version': '43',
    });
    expect(patch.spec.template.spec.containers[0].env.slice(0, 2)).to.deep.equal(
      grafanaDeploymentFactory({ deployment, exposure }).spec.template.spec.containers[0].env.slice(0, 2),
    );
  });
});

describe('grafanaStorageResetRequiredFactory', () => {
  it('does not reset storage before the PVC is bound', () => {
    expect(grafanaStorageResetRequiredFactory({ nodeName: 'control', volumeNodes: [] })).to.equal(false);
  });

  it('does not reset storage without an explicit destination node', () => {
    expect(grafanaStorageResetRequiredFactory({ volumeNodes: ['worker'] })).to.equal(false);
  });

  it('resets storage when the requested node differs from its owner', () => {
    expect(grafanaStorageResetRequiredFactory({ nodeName: 'control', volumeNodes: ['worker'] })).to.equal(true);
  });

  it('preserves storage already bound to the requested node', () => {
    expect(grafanaStorageResetRequiredFactory({ nodeName: 'worker', volumeNodes: ['worker'] })).to.equal(false);
  });
});

describe('grafanaResetPlanFactory', () => {
  it('covers every workload, exposure, and storage resource owned by Grafana', () => {
    expect(grafanaResetPlanFactory('pvc-volume')).to.deep.equal({
      controllers: ['deployment/grafana', 'statefulset/grafana'],
      resources: ['service/grafana', 'service/grafana-nodeport', 'httproute/grafana-route'],
      claim: 'pvc/grafana-pvc',
      volumeName: 'pvc-volume',
    });
  });
});

describe('grafanaNodePortFactory', () => {
  it('publishes a second Service, leaving the ClusterIP the datasource resolves intact', () => {
    const yaml = grafanaNodePortFactory({ namespace: 'obs' });
    expect(yaml).to.include(`name: ${UNDERPOST_MONITORING.grafana.nodePortName}`);
    expect(yaml).to.include('type: NodePort');
    expect(yaml).to.include(`nodePort: ${UNDERPOST_MONITORING.grafana.nodePort}`);
    expect(yaml).to.include('namespace: obs');
    expect(yaml).to.include(`app: ${UNDERPOST_MONITORING.grafana.name}`);
  });
});

describe('grafana dashboards', () => {
  it('reads Envoy 5xx from the labelled response-class family Envoy actually exposes', () => {
    const dashboard = JSON.parse(envoyDashboardFactory());
    const expressions = dashboard.panels.flatMap((panel) => panel.targets.map((target) => target.expr));
    expect(expressions.some((expr) => expr.includes('envoy_response_code_class="5"'))).to.equal(true);
    for (const metric of [
      'envoy_http_downstream_rq_completed',
      'envoy_http_downstream_cx_active',
      'envoy_server_memory_allocated',
      'envoy_server_uptime',
      'envoy_http_downstream_cx_rx_bytes_total',
      'envoy_http_downstream_cx_tx_bytes_total',
    ])
      expect(
        expressions.some((expr) => expr.includes(metric)),
        metric,
      ).to.equal(true);
  });

  const DASHBOARDS = [
    envoyDashboardFactory(),
    eventsDashboardFactory(),
    expressDashboardFactory(),
    staticDashboardFactory(),
    k3sVmsDashboardFactory(),
    nodeMetricsDashboardFactory(),
  ];

  it('names each metric or its job, so no panel mixes the series of two jobs', () => {
    for (const { targets = [] } of DASHBOARDS.flatMap((dashboard) => JSON.parse(dashboard).panels))
      for (const { expr } of targets)
        if (expr.includes('__name__')) expect(expr).to.match(/\{__name__="\$\w+",job="[\w-]+"/);
  });

  it('covers traffic, errors, latency and requests in progress of the static sites, without the internal server', () => {
    const { panels } = JSON.parse(staticDashboardFactory());
    const expressions = panels.flatMap((panel) => panel.targets.map((target) => target.expr));
    for (const expr of expressions) expect(expr).to.include('job="underpost-static"');
    for (const expr of expressions.filter((entry) => entry.includes('caddy_')))
      expect(expr).to.include(`server!="${INTERNAL_PORT_NAME}"`);
    for (const part of [
      'caddy_http_requests_total',
      'code=~"5.."',
      'histogram_quantile(0.99',
      'caddy_http_requests_in_flight',
      'process_start_time_seconds',
    ])
      expect(
        expressions.some((expr) => expr.includes(part)),
        part,
      ).to.equal(true);
  });

  it('produces dashboards Grafana can provision', () => {
    for (const dashboard of DASHBOARDS) {
      const parsed = JSON.parse(dashboard);
      expect(parsed.uid).to.be.a('string');
      expect(parsed.panels.length).to.be.greaterThan(0);
      const drawn = parsed.panels.filter(({ type }) => type !== 'row');
      for (const panel of drawn) expect(panel.datasource.uid).to.equal('underpost-prometheus');
      const ids = parsed.panels.map(({ id }) => id);
      expect(new Set(ids).size, parsed.uid).to.equal(ids.length);
    }
  });
});

describe('expressDashboardFactory', () => {
  const { panels, templating } = JSON.parse(expressDashboardFactory());
  const expressions = panels.flatMap(({ targets = [] }) => targets.map(({ expr }) => expr));
  const variable = (name) => templating.list.find((entry) => entry.name === name);
  // The names a hidden variable lists: Prometheus anchors each expression at both ends.
  const listed = (name, metrics) => {
    const [, names, excluded] = /__name__=~"([^"]+)",__name__!~"([^"]+)"/.exec(variable(name).query.query);
    return metrics.filter(
      (metric) => new RegExp(`^(?:${names})$`).test(metric) && !new RegExp(`^(?:${excluded})$`).test(metric),
    );
  };

  it('reads only the Express job, for the selected deployments', () => {
    for (const expr of expressions) expect(expr).to.include('job="underpost-express",deploy_id=~"$deploy_id"');
  });

  it('draws each metric family of the platform', () => {
    for (const metric of [
      'underpost_http_requests_total',
      'underpost_cache_operations_total',
      'underpost_cache_load_seconds_bucket',
      'underpost_cache_write_seconds_bucket',
      'underpost_guest_sessions_total',
      'process_cpu_seconds_total',
      'process_resident_memory_bytes',
      'nodejs_eventloop_lag_p99_seconds',
      'nodejs_gc_duration_seconds_sum',
    ])
      expect(
        expressions.some((expr) => expr.includes(`${metric}{`)),
        metric,
      ).to.equal(true);
  });

  it('repeats one panel for each metric a product registers, and lists each metric one time', () => {
    const metrics = [
      'up',
      'scrape_duration_seconds',
      'process_open_fds',
      'nodejs_active_handles_total',
      'underpost_http_requests_total',
      'underpost_cache_load_seconds_bucket',
      'underpost_cache_load_seconds_sum',
      'shop_orders_total',
      'shop_order_seconds_bucket',
      'shop_order_seconds_sum',
      'shop_order_seconds_count',
      'shop_last_order_timestamp_seconds',
      'shop_open_carts',
    ];
    const kinds = {
      counter: ['shop_orders_total'],
      histogram: ['shop_order_seconds_bucket'],
      timestamp: ['shop_last_order_timestamp_seconds'],
      gauge: ['shop_open_carts'],
    };
    for (const [kind, expected] of Object.entries(kinds)) {
      expect(listed(kind, metrics), kind).to.deep.equal(expected);
      expect(variable(kind).hide, kind).to.equal(2);
      expect(
        panels.filter(({ repeat }) => repeat === kind),
        kind,
      ).to.have.length(1);
    }
  });

  it('names no product', () => {
    expect(expressDashboardFactory()).to.not.include('cyberia');
  });
});

describe('unscrapedDeploymentsFactory', () => {
  const pod = (deployId, ports) => ({
    metadata: { labels: { 'deploy-id': deployId } },
    spec: { containers: [{ ...(ports ? { ports } : {}) }] },
  });

  it('names one time each deployment whose pods declare no internal port', () => {
    const pods = [
      pod('dd-old-production', [{ containerPort: 4001 }]),
      pod('dd-old-production'),
      pod('dd-new-production', [{ containerPort: 4001 }, { name: INTERNAL_PORT_NAME, containerPort: 9500 }]),
    ];
    expect(unscrapedDeploymentsFactory(pods)).to.deep.equal(['dd-old-production']);
    expect(unscrapedDeploymentsFactory([])).to.deep.equal([]);
  });
});

describe('eventsDashboardFactory', () => {
  const dashboard = JSON.parse(eventsDashboardFactory());
  const panel = (title) => dashboard.panels.find((entry) => entry.title === title);
  const booleanPanels = dashboard.panels.filter((entry) =>
    entry.targets.some((target) => /\bprobe_success|\bup\{/.test(target.expr)),
  );
  const rollupTitles = new Set([
    'Probes failing now',
    'Probe availability · range',
    'Targets failing now',
    'Target availability · range',
  ]);
  const subjectPanels = booleanPanels.filter((entry) => !rollupTitles.has(entry.title));

  it('colours the certificate and backup cards at the thresholds of their events', () => {
    const steps = (events, title) =>
      JSON.parse(eventsDashboardFactory(events))
        .panels.find((entry) => entry.title === title)
        .fieldConfig.defaults.thresholds.steps.map(({ value }) => value);
    const events = [
      { id: 'certificate-expiring', schedule: { threshold: '14' } },
      { id: 'certificate-expiry-critical', schedule: { threshold: '3' } },
      { id: 'backup-stale', schedule: { threshold: '30' } },
    ];
    expect(steps(events, 'Certificate days remaining')).to.deep.equal([null, 3, 14]);
    expect(steps(events, 'Time since the last successful backup')).to.deep.equal([null, 108000]);
    expect(steps([], 'Certificate days remaining')).to.deep.equal([null]);
  });

  it('renders no boolean availability series on a numeric axis', () => {
    for (const entry of booleanPanels) expect(entry.type, entry.title).to.not.equal('timeseries');
  });

  it('tracks availability history as state timelines', () => {
    for (const title of ['Probe success by event', 'Target availability'])
      expect(panel(title).type, title).to.equal('state-timeline');
  });

  it('reduces each timeline step so a short outage survives a wide range', () => {
    for (const title of ['Probe success by event', 'Target availability'])
      for (const target of panel(title).targets)
        expect(target.expr, title).to.match(/^min_over_time\(.+\[\$__rate_interval\]\)$/);
  });

  it('maps 0 and 1 to words and colours on every availability panel', () => {
    for (const entry of subjectPanels) {
      const { mappings, thresholds } = entry.fieldConfig.defaults;
      const [mapping] = mappings;
      expect(mapping.options['0'], entry.title).to.include({ text: 'DOWN', color: 'red' });
      expect(mapping.options['1'], entry.title).to.include({ text: 'UP', color: 'green' });
      expect(thresholds.steps, entry.title).to.deep.equal([
        { color: 'red', value: null },
        { color: 'green', value: 1 },
      ]);
    }
  });

  it('reads current state from instant queries and background-coloured cards', () => {
    for (const title of ['Probe status by event', 'Target status']) {
      const entry = panel(title);
      expect(entry.type, title).to.equal('stat');
      expect(entry.options.colorMode, title).to.equal('background');
      expect(entry.options.textMode, title).to.equal('value_and_name');
      for (const target of entry.targets) expect(target.instant, title).to.equal(true);
    }
  });

  it('states uptime as a fraction of the selected range against an SLO', () => {
    for (const title of ['Probe availability · range', 'Target availability · range']) {
      const entry = panel(title);
      expect(entry.fieldConfig.defaults.unit, title).to.equal('percentunit');
      expect(
        entry.fieldConfig.defaults.thresholds.steps.map((step) => step.value),
        title,
      ).to.deep.equal([null, 0.99, 0.999]);
      for (const target of entry.targets) expect(target.expr, title).to.include('avg_over_time');
    }
  });

  it('counts nothing down as a word rather than a zero', () => {
    for (const title of ['Probes failing now', 'Targets failing now']) {
      const entry = panel(title);
      expect(entry.targets[0].expr, title).to.include('or vector(0)');
      expect(entry.fieldConfig.defaults.mappings[0].options['0'], title).to.include({ text: 'ALL UP' });
    }
  });

  it('narrows dozens of targets through dashboard variables', () => {
    expect(dashboard.templating.list.map((variable) => variable.name)).to.deep.equal(['event', 'job']);
    for (const variable of dashboard.templating.list) {
      expect(variable.multi, variable.name).to.equal(true);
      expect(variable.includeAll, variable.name).to.equal(true);
      expect(variable.allValue, variable.name).to.equal('.+');
    }
    for (const entry of booleanPanels)
      for (const target of entry.targets)
        expect(target.expr, entry.title).to.match(/underpost_event=~"\$event"|job=~"\$job"/);
  });

  it('labels every series by the subject an operator acts on', () => {
    for (const entry of subjectPanels)
      for (const target of entry.targets)
        expect(target.legendFormat, entry.title).to.match(/\{\{(underpost_event|job)\}\} · \{\{instance\}\}/);
  });
});

describe('hubTunnelAddressFactory', () => {
  it('reads the hub address straight from topology on the hub itself', () => {
    expect(hubTunnelAddressFactory({ role: 'hub', address: '10.0.0.1/24' })).to.equal('10.0.0.1');
  });

  it("derives the hub as the tunnel network's first host on a spoke", () => {
    expect(hubTunnelAddressFactory({ role: 'control', address: '10.8.0.5/24' })).to.equal('10.8.0.1');
    expect(hubTunnelAddressFactory({ role: 'worker', address: '10.0.0.7' })).to.equal('10.0.0.1');
  });

  it('yields nothing when the network holds no separate hub host', () => {
    expect(hubTunnelAddressFactory({ role: 'control', address: '10.0.0.9/32' })).to.equal('');
  });
});

describe('deployedEventIdsFactory', () => {
  it('reads event ids back out of a rendered scrape config', () => {
    expect(
      deployedEventIdsFactory("        labels:\n          underpost_event: 'public-ingress-down'\n"),
    ).to.deep.equal(['public-ingress-down']);
  });

  it('reads them out of a rendered rule expression too', () => {
    expect(deployedEventIdsFactory('expr: probe_success{underpost_event="wireguard-spoke-down"} == 0')).to.deep.equal([
      'wireguard-spoke-down',
    ]);
  });

  it('ignores the Alertmanager catch-all matcher', () => {
    expect(deployedEventIdsFactory('- underpost_event =~ ".+"')).to.deep.equal([]);
  });

  it('reports one distinct sorted set across documents', () => {
    expect(
      deployedEventIdsFactory("underpost_event: 'b-event'", "underpost_event: 'a-event'", "underpost_event: 'b-event'"),
    ).to.deep.equal(['a-event', 'b-event']);
  });

  it('reports nothing when the stack is absent', () => {
    expect(deployedEventIdsFactory('', undefined)).to.deep.equal([]);
  });
});

describe('event webhook host', () => {
  it('resolves the control plane, not whichever node the API server lists first', () => {
    const source = fs.readFileSync(
      new URL('../../../../packages/underpost-cli/src/cli/monitor.js', import.meta.url),
      'utf8',
    );
    const body = source.slice(source.indexOf('nodeInternalIp(nodeName = '));
    const method = body.slice(0, body.indexOf('\n    },'));
    expect(method).to.include('node-role.kubernetes.io/control-plane');
    expect(method).to.not.match(/kubectl get nodes -o jsonpath/);
  });
});

describe('envoy scrape hygiene', () => {
  const conf = prometheusConfFactory({});
  const job = conf.slice(conf.indexOf("job_name: 'envoy-gateway'"), conf.indexOf("job_name: 'underpost"));

  it('drops the family Envoy emits with colliding labels', () => {
    expect(job).to.include('metric_relabel_configs:');
    expect(job).to.include('regex: envoy_cluster_total_match_count');
    expect(job).to.include('action: drop');
  });

  it('keeps every series the dashboards actually read', () => {
    for (const metric of [
      'envoy_server_uptime',
      'envoy_http_downstream_cx_active',
      'envoy_http_downstream_rq_completed',
      'envoy_http_downstream_rq_xx',
    ])
      expect(job, metric).to.not.include(metric);
  });
});

describe('nodeMetricsDashboardFactory', () => {
  const dashboard = JSON.parse(nodeMetricsDashboardFactory());

  it('is published under its own identity', () => {
    expect(dashboard.uid).to.equal('underpost-node-metrics');
    expect(dashboard.title).to.equal('Underpost · Node Metrics');
    expect(dashboard.tags).to.deep.equal(['underpost', 'nodes', 'hardware']);
  });

  it('graphs cpu, memory, network, disk and the hub quota over time', () => {
    expect(dashboard.panels.map((panel) => panel.title)).to.deep.equal([
      'Node CPU Usage %',
      'Node Memory Usage %',
      'Network Throughput (RX/TX)',
      'Disk Usage % & I/O Rates',
      'Vultr Hub Monthly Bandwidth Usage',
    ]);
    expect(dashboard.panels.every((panel) => panel.type === 'timeseries')).to.equal(true);
  });

  it('reads the hub quota from the scraped metric, never from the Vultr API', () => {
    const quota = dashboard.panels.at(-1);
    expect(quota.targets[0].expr).to.equal('(vultr_bandwidth_used_bytes / vultr_bandwidth_limit_bytes) * 100');
    expect(quota.targets[0].legendFormat).to.equal('Hub Bandwidth Usage % (hub)');
  });

  it('never plots a byte rate under a percent axis', () => {
    for (const panel of dashboard.panels.filter((panel) => panel.fieldConfig.defaults.unit === 'percent')) {
      const byteRates = panel.targets.filter((target) => /rate\(\w*_bytes_total/.test(target.expr));
      const reunited = new Set(
        panel.fieldConfig.overrides
          .filter((override) => override.properties.some((property) => property.id === 'unit'))
          .map((override) => override.matcher.options),
      );
      for (const rate of byteRates) expect(reunited.has(rate.refId), `${panel.title} ${rate.refId}`).to.equal(true);
    }
  });

  it('moves a re-united series onto its own axis', () => {
    const disk = dashboard.panels.find((panel) => panel.title === 'Disk Usage % & I/O Rates');
    expect(disk.fieldConfig.overrides).to.have.lengthOf(2);
    for (const override of disk.fieldConfig.overrides)
      expect(override.properties).to.deep.equal([
        { id: 'unit', value: 'binBps' },
        { id: 'custom.axisPlacement', value: 'right' },
      ]);
  });

  it('names the machine and its role in every per-node legend', () => {
    const perNode = dashboard.panels.filter((panel) => panel.targets.some((target) => target.expr.includes('node_')));
    expect(perNode).to.have.lengthOf(4);
    for (const panel of perNode)
      for (const target of panel.targets)
        expect(target.legendFormat, panel.title).to.include('{{node}} ({{underpost_role}})');
  });

  it('measures whatever a host calls its interface, the hub included', () => {
    const network = dashboard.panels.find((panel) => panel.title === 'Network Throughput (RX/TX)');
    for (const target of network.targets) {
      expect(target.expr).to.include('device!~');
      expect(target.expr).to.not.include('enp.*');
    }
  });
});

describe('k3sVmsDashboardFactory', () => {
  const { panels, templating } = JSON.parse(k3sVmsDashboardFactory());
  const { lxd, k3s, kubeletMetrics, nodeExporter } = UNDERPOST_MONITORING;
  const queries = panels.flatMap(({ title, targets = [] }) => targets.map(({ expr }) => ({ title, expr })));

  it('has one row for each layer', () => {
    expect(panels.filter(({ type }) => type === 'row').map(({ title }) => title)).to.deep.equal([
      'Hypervisor and LXD VMs',
      'K3s workloads',
      'K3s API and control plane',
    ]);
    expect(templating.list.map(({ name }) => name)).to.deep.equal(['cluster', 'hypervisor', 'node', 'namespace']);
  });

  it('reads only metrics that a scrape job keeps', () => {
    for (const { name, metrics } of [lxd, k3s, kubeletMetrics]) {
      const kept = new RegExp(`^(${metrics.join('|')})$`);
      const read = queries
        .filter(({ expr }) => expr.includes(`job="${name}"`))
        .flatMap(({ expr }) => expr.match(/\b(lxd|container|apiserver|k3s|scheduler|workqueue)_\w+(?=\{)/g));
      expect(read, name).to.not.have.lengthOf(0);
      for (const metric of read) expect(metric, name).to.match(kept);
      for (const metric of metrics)
        expect(
          read.some((entry) => new RegExp(`^${metric}$`).test(entry)),
          `${metric} is kept and not shown`,
        ).to.equal(true);
    }
  });

  it('filters each layer with the variables that it has', () => {
    const jobs = {
      [lxd.name]: ['cluster', 'hypervisor', 'node'],
      [kubeletMetrics.name]: ['cluster', 'hypervisor', 'node', 'namespace'],
      [k3s.name]: ['cluster'],
      [`${nodeExporter.name}-hypervisor`]: ['hypervisor'],
    };
    for (const [job, variables] of Object.entries(jobs))
      for (const { title, expr } of queries.filter((query) => query.expr.includes(`job="${job}"`)))
        for (const variable of variables) expect(expr, title).to.include(`"$${variable}"`);
  });
});

describe('nodeExporterManifestFactory', () => {
  const manifest = nodeExporterManifestFactory({ namespace: 'default' });

  it('measures the host, not the pod', () => {
    expect(manifest).to.include('kind: DaemonSet');
    expect(manifest).to.include('hostNetwork: true');
    expect(manifest).to.include('hostPID: true');
    expect(manifest).to.include('--path.rootfs=/host/root');
  });

  it('never writes to what it measures', () => {
    const mounts = manifest.slice(manifest.indexOf('volumeMounts:'), manifest.indexOf('volumes:'));
    expect(mounts.match(/readOnly: true/g) || []).to.have.lengthOf(4);
  });

  it('reads the textfile directory the bandwidth guard writes', () => {
    expect(manifest).to.include(
      `--collector.textfile.directory=${UNDERPOST_MONITORING.nodeExporter.textfileDirectory}`,
    );
  });

  it('runs on every node, control plane included', () => {
    expect(manifest).to.include('tolerations:');
    expect(manifest).to.include('operator: Exists');
  });
});

describe('host metric scrape jobs', () => {
  it('discovers cluster nodes at the collector port', () => {
    const conf = prometheusConfFactory({});
    expect(conf).to.include("job_name: 'node-exporter'");
    expect(conf).to.include('role: node');
    expect(conf).to.include(`replacement: '$1:${UNDERPOST_MONITORING.nodeExporter.port}'`);
  });

  it('scrapes the hub statically, because discovery cannot see a VPS', () => {
    const conf = prometheusConfFactory({ hostTargets: [{ nodeName: 'edge', address: '10.0.0.1', role: 'hub' }] });
    expect(conf).to.include("job_name: 'node-exporter-hub'");
    expect(conf).to.include("targets: ['10.0.0.1:9100']");
    expect(conf).to.include("underpost_role: 'hub'");
  });

  it('scrapes a hypervisor statically too, and gives each machine its name', () => {
    const conf = prometheusConfFactory({
      hostTargets: [
        { nodeName: '', address: '10.0.0.1', role: 'hub' },
        { nodeName: 'hv-0', address: '10.0.0.7', role: 'hypervisor' },
        { nodeName: 'hv-1', address: '10.0.0.8', role: 'hypervisor' },
      ],
    });
    expect(conf.match(/job_name: 'node-exporter-\w+'/g)).to.deep.equal([
      "job_name: 'node-exporter-hub'",
      "job_name: 'node-exporter-hypervisor'",
    ]);
    for (const [address, node, role] of [
      ['10.0.0.1', '10.0.0.1', 'hub'],
      ['10.0.0.7', 'hv-0', 'hypervisor'],
      ['10.0.0.8', 'hv-1', 'hypervisor'],
    ])
      expect(conf).to.include(
        `- targets: ['${address}:9100']\n        labels:\n          node: '${node}'\n          underpost_role: '${role}'`,
      );
  });

  it('emits no hub job when no hub is registered', () => {
    expect(prometheusConfFactory({})).to.not.include('node-exporter-hub');
  });

  it('relabels the role a discovered node carries only in the deploy registry', () => {
    const conf = prometheusConfFactory({
      nodeRoles: [
        { nodeName: 'localhost.localdomain', role: 'control' },
        { nodeName: 'worker-a', role: 'worker' },
      ],
    });
    expect(conf).to.include("regex: 'localhost\\.localdomain'");
    expect(conf).to.include("replacement: 'control'");
    expect(conf).to.include("regex: 'worker-a'");
    expect(conf).to.include("replacement: 'worker'");
  });

  it('leaves a node with no document labelled, so no series loses its role', () => {
    expect(prometheusConfFactory({})).to.include("replacement: 'cluster'");
  });
});

describe('nodeExporterServiceFactory', () => {
  const { nodeExporter } = UNDERPOST_MONITORING;
  const unit = nodeExporterServiceFactory({ host: '10.0.0.1' });

  it('publishes the collector on the tunnel only, never on the public address', () => {
    expect(unit).to.include(`--web.listen-address=10.0.0.1:${nodeExporter.port}`);
    expect(unit).to.include('Requires=wg-quick@wg0.service');
    expect(unit).to.include('PartOf=wg-quick@wg0.service');
  });

  it('collects what the cluster DaemonSet collects', () => {
    expect(unit).to.include(`--collector.textfile.directory=${nodeExporter.textfileDirectory}`);
    expect(unit).to.include(`--collector.filesystem.mount-points-exclude=${nodeExporter.filesystemExclude}`);
    expect(nodeExporterManifestFactory({})).to.include(
      `--collector.filesystem.mount-points-exclude=${nodeExporter.filesystemExclude}`,
    );
  });
});

describe('nodeExporterServiceScriptFactory', () => {
  const command = nodeExporterServiceScriptFactory({ host: '10.0.0.1' });
  const script = Buffer.from(command.split(' ')[1], 'base64').toString('utf8');

  it('survives the remote runner, which interpolates into a double-quoted bash -lc', () => {
    expect(command).to.not.include('"');
    expect(command).to.not.include('$');
    expect(command.split('\n')).to.have.lengthOf(1);
  });

  it('installs the pinned collector only when the host does not already run it', () => {
    expect(script).to.include(`VERSION=${UNDERPOST_MONITORING.nodeExporter.version}`);
    expect(script).to.include('grep -q "version $VERSION"');
    expect(script).to.include('releases/download/v$VERSION/$RELEASE.tar.gz');
  });

  it('resolves the release for the architecture it lands on', () => {
    expect(script).to.include('ARCH=$(uname -m)');
    expect(script).to.include('x86_64) ARCH=amd64');
    expect(script).to.include('aarch64) ARCH=arm64');
  });

  it('opens its port to the tunnel only, on a host whose firewall does not trust the tunnel', () => {
    expect(script).to.include('--zone=trusted --query-interface=wg0');
    expect(script).to.include('source address="10.0.0.0/24" port port="9100" protocol="tcp" accept');
    expect(script).to.not.include('--add-port');
    expect(script.match(/--permanent/g)).to.have.lengthOf(1);
  });

  it('fails the run when the service did not come up', () => {
    expect(script.trim().split('\n').at(-1)).to.equal(
      `systemctl is-active --quiet ${UNDERPOST_MONITORING.nodeExporter.serviceName}`,
    );
  });
});

describe('cron job bandwidth publication', () => {
  const manifest = cronJobYamlFactory({
    name: 'dd-cron-vultr',
    expression: '*/30 * * * *',
    deployList: 'dd-cron',
    jobList: 'vultr',
    kubeadm: true,
  });

  it('mounts the host textfile directory the collector reads', () => {
    const { textfileDirectory } = UNDERPOST_MONITORING.nodeExporter;
    expect(manifest).to.include(`mountPath: ${textfileDirectory}`);
    expect(manifest).to.include(`path: ${textfileDirectory}`);
  });

  it('creates the directory, so a node that never ran the collector still publishes', () => {
    const volume = manifest.slice(manifest.indexOf(UNDERPOST_MONITORING.nodeExporter.textfileDirectory));
    expect(volume).to.include('type: DirectoryOrCreate');
  });
});

describe('staleSeriesMatchersFactory', () => {
  it('matches retired jobs whole and retired instances of the live jobs', () => {
    expect(
      staleSeriesMatchersFactory([
        { job: 'blackbox-icmp', instance: '10.0.0.1' },
        { job: 'blackbox-http_2xx-1', instance: 'https://www.example.com/' },
      ]),
    ).to.deep.equal([
      '{job=~".+",job!~"blackbox-http_2xx-1|blackbox-icmp"}',
      '{job="blackbox-http_2xx-1",instance=~".+",instance!~"https://www\\\\.example\\\\.com/"}',
      '{job="blackbox-icmp",instance=~".+",instance!~"10\\\\.0\\\\.0\\\\.1"}',
    ]);
  });

  it('selects nothing when no target is active, so an empty answer deletes nothing', () => {
    expect(staleSeriesMatchersFactory([])).to.deep.equal([]);
  });
});

describe('deployMetricsServer', () => {
  let harness;

  beforeEach(() => {
    harness = shellHarness([{ match: 'containers[0].args', stdout: '["--secure-port=10250"]' }]);
  });

  afterEach(() => harness.restore());

  it('installs one replica that a drain can move: no disruption budget stays', async () => {
    expect(await UnderpostMonitor.API.deployMetricsServer({ kubeadm: true })).to.equal(true);
    expect(harness.count(/kubectl apply -f \S+\/download\/v0\.8\.1\/components\.yaml$/)).to.equal(1);
    expect(harness.ran('kubectl delete poddisruptionbudget metrics-server -n kube-system --ignore-not-found')).to.equal(
      true,
    );
    expect(harness.ran('--kubelet-insecure-tls')).to.equal(true);
    expect(harness.ran('high-availability')).to.equal(false);
  });

  it('leaves the bundled metrics-server of K3s as it is', async () => {
    expect(await UnderpostMonitor.API.deployMetricsServer({ k3s: true })).to.equal(false);
    expect(harness.calls).to.deep.equal([]);
  });
});

describe('pruneStaleSeries', () => {
  const ACTIVE = { job: 'blackbox-icmp', instance: '10.0.0.1', underpost_event: 'wireguard-spoke-down' };
  let server;
  let requests;
  let harness;

  // Prometheus' HTTP API, reached through the port-forward the harness stands in for.
  beforeEach(async () => {
    requests = [];
    harness = shellHarness();
    server = http.createServer((req, res) => {
      requests.push(`${req.method} ${decodeURIComponent(req.url)}`);
      const json = (body) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      if (req.url.startsWith('/api/v1/targets')) return json({ data: { activeTargets: [{ labels: ACTIVE }] } });
      if (req.url.startsWith('/api/v1/series'))
        return json({ data: [{ __name__: 'probe_success', job: 'blackbox-icmp', instance: '10.0.0.9' }] });
      res.writeHead(204).end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    vi.spyOn(UnderpostMonitor.API, 'findFreePort').mockResolvedValue(server.address().port);
    vi.spyOn(Underpost.event, 'deployedEventState').mockReturnValue({
      readable: true,
      ids: ['wireguard-spoke-down'],
      reason: '',
    });
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    harness.restore();
    vi.restoreAllMocks();
  });

  const rendering = (targets) => vi.spyOn(Underpost.event, 'definitions').mockReturnValue([{ probes: [{ targets }] }]);

  it('deletes the series of retired targets and cleans the tombstones', async () => {
    rendering(['10.0.0.1']);
    const result = await UnderpostMonitor.API.pruneStaleSeries({ timeoutMs: 0 });
    expect(result.series).to.have.length(1);
    expect(requests.some((entry) => entry.startsWith('POST /api/v1/admin/tsdb/delete_series?match[]='))).to.equal(true);
    expect(requests).to.include('POST /api/v1/admin/tsdb/clean_tombstones');
  });

  it('lists the retired series without deleting them under a dry run', async () => {
    rendering(['10.0.0.1']);
    await UnderpostMonitor.API.pruneStaleSeries({ timeoutMs: 0, dryRun: true });
    expect(requests.some((entry) => entry.startsWith('POST'))).to.equal(false);
  });

  it('refuses while Prometheus does not probe what the private configuration renders', async () => {
    rendering(['10.0.0.1', '10.0.0.2']);
    await expect(UnderpostMonitor.API.pruneStaleSeries({ timeoutMs: 0 })).rejects.toThrow(
      'run node bin monitor --sync-prom',
    );
    expect(requests.some((entry) => entry.startsWith('POST'))).to.equal(false);
  });

  it('refuses while every event is withdrawn for maintenance', async () => {
    vi.spyOn(Underpost.event, 'deployedEventState').mockReturnValue({ readable: true, ids: [], reason: '' });
    await expect(UnderpostMonitor.API.pruneStaleSeries({ timeoutMs: 0 })).rejects.toThrow('no event is deployed');
  });
});
