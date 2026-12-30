'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import Underpost from '../../../packages/underpost-cli/src/index.js';

const STORED = 'fixture-plaintext-secret-value';

describe('the cluster Secret audit', () => {
  let root;
  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'cluster-audit-'));
  });
  afterEach(() => fs.removeSync(root));

  const apiserver = (args) => {
    const path = nodePath.join(root, 'kube-apiserver.yaml');
    fs.writeFileSync(
      path,
      ['spec:', '  containers:', '  - command:', '    - kube-apiserver', ...args.map((arg) => `    - ${arg}`)].join(
        '\n',
      ),
    );
    return path;
  };
  const runner =
    ({ values = {}, can = {}, workloads = null, rbac = null } = {}) =>
    (command, args) => {
      const line = args.join(' ');
      if (line.startsWith('get deployments,statefulsets,daemonsets,replicasets,replicationcontrollers,jobs,cronjobs'))
        return workloads ? { code: 0, stdout: JSON.stringify({ items: workloads }) } : { code: 1, stdout: '' };
      if (line.startsWith('get roles,clusterroles,rolebindings,clusterrolebindings'))
        return rbac ? { code: 0, stdout: JSON.stringify({ items: rbac }) } : { code: 1, stdout: '' };
      if (line.includes('component=etcd')) return { code: 0, stdout: 'etcd-control' };
      if (line.includes('--keys-only')) return { code: 0, stdout: Object.keys(values).join('\n') };
      if (line.includes('--print-value-only'))
        return { code: 0, stdout: values[args[args.indexOf('--print-value-only') - 1]] };
      if (line.startsWith('get serviceaccounts')) return { code: 0, stdout: 'default deployer' };
      if (line.startsWith('auth can-i')) {
        const account = line.split(':').pop();
        return { code: 0, stdout: can[account]?.includes(args[2]) ? 'yes' : 'no' };
      }
      return { code: 1, stdout: '' };
    };

  it('reports Secrets stored unencrypted when the kube-apiserver names no encryption provider', () => {
    const report = Underpost.secret.clusterAudit({
      namespace: 'apps',
      manifest: apiserver(['--etcd-servers=https://127.0.0.1:2379']),
      run: runner({
        values: { '/registry/secrets/apps/a': `${STORED}`, '/registry/secrets/apps/b': 'k8s:enc:aescbc:v1:key1:xyz' },
      }),
    });
    expect(report.apiserver.encryptionProviderConfig).to.equal('');
    expect(report.etcd).to.deep.equal([
      { pod: 'etcd-control', secrets: 2, sampled: 2, providers: { identity: 1, aescbc: 1 } },
    ]);
    expect(report.verdicts).to.include(
      'no --encryption-provider-config: the identity provider stores Secrets unencrypted',
    );
    expect(report.verdicts).to.include('1 sampled Secrets of apps are stored unencrypted in etcd-control');
    expect(JSON.stringify(report)).to.not.include(STORED);
  });

  it('reads the provider order for Secrets as types only, and names the accounts that may read Secrets', () => {
    const config = nodePath.join(root, 'encryption.yaml');
    fs.writeFileSync(
      config,
      [
        'apiVersion: apiserver.config.k8s.io/v1',
        'kind: EncryptionConfiguration',
        'resources:',
        '  - resources: [secrets]',
        '    providers:',
        '      - aescbc:',
        '          keys:',
        '            - name: key1',
        `              secret: ${Buffer.from(STORED).toString('base64')}`,
        '      - identity: {}',
      ].join('\n'),
    );
    const report = Underpost.secret.clusterAudit({
      namespace: 'apps',
      manifest: apiserver([`--encryption-provider-config=${config}`, '--audit-log-path=/var/log/audit.log']),
      run: runner({ can: { deployer: ['get', 'list'] } }),
    });
    expect(report.encryption).to.deep.equal({
      kind: 'EncryptionConfiguration',
      providers: ['aescbc', 'identity'],
      first: 'aescbc',
    });
    expect(report.rbac).to.deep.equal([
      { serviceAccount: 'default', get: false, list: false, create: false },
      { serviceAccount: 'deployer', get: true, list: true, create: false },
    ]);
    expect(report.verdicts).to.include('apps/deployer may get, list Secrets');
    expect(report.verdicts.some((verdict) => verdict.includes('encryption-provider-config'))).to.equal(false);
    expect(JSON.stringify(report)).to.not.include(Buffer.from(STORED).toString('base64'));
  });

  it('names every workload that still reads underpost-config, by container, variable or volume', () => {
    const pod = (spec) => ({ spec: { template: { spec } } });
    const workloads = [
      {
        kind: 'Deployment',
        metadata: { namespace: 'apps', name: 'dd-old-production-blue' },
        ...pod({ containers: [{ name: 'app', envFrom: [{ secretRef: { name: 'underpost-config' } }] }] }),
      },
      {
        kind: 'CronJob',
        metadata: { namespace: 'ops', name: 'backup' },
        spec: {
          jobTemplate: {
            spec: {
              template: {
                spec: {
                  initContainers: [
                    {
                      name: 'init',
                      env: [{ name: 'TOKEN', valueFrom: { secretKeyRef: { name: 'underpost-config' } } }],
                    },
                  ],
                  containers: [{ name: 'job' }],
                  volumes: [{ name: 'conf', projected: { sources: [{ secret: { name: 'underpost-config' } }] } }],
                },
              },
            },
          },
        },
      },
      {
        kind: 'Deployment',
        metadata: { namespace: 'apps', name: 'dd-new-production-green' },
        ...pod({ containers: [{ name: 'app' }], volumes: [{ name: 'configuration', projected: { sources: [] } }] }),
      },
    ];
    const report = Underpost.secret.clusterAudit({
      namespace: 'apps',
      manifest: apiserver(['--etcd-servers=https://127.0.0.1:2379']),
      run: runner({ workloads }),
    });
    expect(report.consumers).to.deep.equal([
      { kind: 'Deployment', namespace: 'apps', name: 'dd-old-production-blue', via: ['app:envFrom'] },
      { kind: 'CronJob', namespace: 'ops', name: 'backup', via: ['init:env:TOKEN', 'volume:conf'] },
    ]);
    expect(report.verdicts).to.include('2 workloads read underpost-config: it stays until none does');
    expect(
      Underpost.secret.clusterAudit({ namespace: 'apps', manifest: apiserver([]), run: runner() }).verdicts,
    ).to.include('the workloads were not readable: no consumer inventory');
  });

  it('counts rollback revisions, live pods and ephemeral containers, and names cluster-wide Secret readers', () => {
    const workloads = [
      {
        kind: 'ControllerRevision',
        metadata: { namespace: 'apps', name: 'mongodb-7d9' },
        data: {
          spec: {
            template: {
              spec: { containers: [{ name: 'db', envFrom: [{ secretRef: { name: 'underpost-config' } }] }] },
            },
          },
        },
      },
      {
        kind: 'Pod',
        metadata: { namespace: 'apps', name: 'debug-1' },
        spec: {
          containers: [{ name: 'app' }],
          ephemeralContainers: [{ name: 'shell', envFrom: [{ secretRef: { name: 'underpost-config' } }] }],
        },
      },
    ];
    const rbac = [
      {
        kind: 'ClusterRole',
        metadata: { name: 'reader' },
        rules: [{ apiGroups: [''], resources: ['secrets'], verbs: ['get', 'list'] }],
      },
      {
        kind: 'ClusterRole',
        metadata: { name: 'pods' },
        rules: [{ apiGroups: [''], resources: ['pods'], verbs: ['*'] }],
      },
      {
        kind: 'Role',
        metadata: { namespace: 'apps', name: 'all' },
        rules: [{ apiGroups: ['*'], resources: ['*'], verbs: ['*'] }],
      },
      {
        kind: 'ClusterRoleBinding',
        metadata: { name: 'ci-reader' },
        roleRef: { kind: 'ClusterRole', name: 'reader' },
        subjects: [{ kind: 'ServiceAccount', namespace: 'ops', name: 'ci' }],
      },
      {
        kind: 'ClusterRoleBinding',
        metadata: { name: 'pod-viewer' },
        roleRef: { kind: 'ClusterRole', name: 'pods' },
        subjects: [{ kind: 'User', name: 'viewer' }],
      },
      {
        kind: 'RoleBinding',
        metadata: { namespace: 'apps', name: 'deployer-all' },
        roleRef: { kind: 'Role', name: 'all' },
        subjects: [{ kind: 'ServiceAccount', namespace: 'apps', name: 'deployer' }],
      },
    ];
    const report = Underpost.secret.clusterAudit({
      namespace: 'apps',
      manifest: apiserver(['--etcd-servers=https://127.0.0.1:2379']),
      run: runner({ workloads, rbac }),
    });
    expect(report.consumers).to.deep.equal([
      { kind: 'ControllerRevision', namespace: 'apps', name: 'mongodb-7d9', via: ['db:envFrom'] },
      { kind: 'Pod', namespace: 'apps', name: 'debug-1', via: ['shell:envFrom'] },
    ]);
    expect(report.secretReaders).to.deep.equal([
      {
        subject: 'ServiceAccount/ops/ci',
        binding: 'ClusterRoleBinding/ci-reader',
        scope: 'cluster',
        verbs: ['get', 'list'],
      },
      {
        subject: 'ServiceAccount/apps/deployer',
        binding: 'RoleBinding/apps/deployer-all',
        scope: 'apps',
        verbs: ['get', 'list', 'watch'],
      },
    ]);
    expect(report.verdicts).to.include(
      'ServiceAccount/ops/ci may read Secrets in every namespace through ClusterRoleBinding/ci-reader (cluster)',
    );
  });

  it('runs only where the kube-apiserver manifest exists', () => {
    const report = Underpost.secret.clusterAudit({
      namespace: 'apps',
      manifest: nodePath.join(root, 'absent.yaml'),
      run: runner(),
    });
    expect(report.verdicts).to.deep.equal([
      `no kube-apiserver manifest at ${nodePath.join(root, 'absent.yaml')}: run the audit as root on each control-plane node`,
    ]);
  });
});
