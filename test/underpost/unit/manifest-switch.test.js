'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import nodePath from 'node:path';
import os from 'node:os';
import { dump, load } from 'js-yaml';
import coreJobCatalog from '../../../src/runtime/core-job/catalog-core-job.js';
import {
  currentWorkloadImages,
  manifestSwitchPlan,
} from '../../../packages/underpost-cli/src/server/release/manifest-switch.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;

const deploymentFixture = () => ({
  apiVersion: 'apps/v1',
  kind: 'Deployment',
  metadata: { name: 'dd-x-production-blue', namespace: 'workloads', labels: { app: 'dd-x-production-blue' } },
  spec: {
    selector: { matchLabels: { app: 'dd-x-production-blue' } },
    template: {
      metadata: { labels: { app: 'dd-x-production-blue' } },
      spec: {
        affinity: { nodeAffinity: { zone: 'a' } },
        containers: [
          {
            name: 'dd-x-production-blue',
            image: 'underpost/underpost-engine:v4.5.0',
            envFrom: [{ secretRef: { name: 'dd-x-env' } }],
            env: [{ name: 'UNDERPOST_INTERNAL_PORT', value: '3100' }],
            command: ['/bin/sh', '-c', 'underpost start --build --run dd-x production\n'],
            readinessProbe: { httpGet: { path: '/_internal/ready', port: 3100 } },
          },
        ],
      },
    },
  },
});

const cronJobFixture = (job = 'backup') => ({
  apiVersion: 'batch/v1',
  kind: 'CronJob',
  metadata: { name: `dd-cron-${job}`, namespace: 'operations' },
  spec: {
    schedule: '0 1 * * *',
    concurrencyPolicy: 'Forbid',
    jobTemplate: {
      spec: {
        template: {
          spec: {
            containers: [
              {
                name: `dd-cron-${job}`,
                image: 'underpost/underpost-engine:v4.5.0',
                command: ['/bin/sh', '-c', `cd /home/dd/engine && node bin cron dd-a,dd-b ${job} --kubeadm \n`],
                env: [{ name: 'NODE_ENV', value: 'production' }],
                volumeMounts: [
                  { mountPath: '/home/dd/engine', name: 'mirror' },
                  { mountPath: '/var/lib/node_exporter/textfile', name: 'textfile' },
                  { mountPath: '/etc/underpost/secrets/ssh', name: 'ssh', readOnly: true },
                ],
              },
            ],
            volumes: [
              { name: 'mirror', hostPath: { path: '/opt/engine', type: 'Directory' } },
              { name: 'textfile', hostPath: { path: '/var/lib/node_exporter/textfile' } },
              { name: 'ssh', secret: { secretName: 'underpost-ssh-key', defaultMode: 256 } },
            ],
            restartPolicy: 'OnFailure',
          },
        },
      },
    },
  },
});

const stateOf = (checks, id) => checks.find((check) => check.id === id)?.state;

describe('manifest switch plan', () => {
  let root;
  let out;
  beforeEach(() => {
    const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-switch-'));
    root = nodePath.join(scratch, 'workspace');
    out = nodePath.join(scratch, 'out');
    fs.outputFileSync(
      nodePath.join(root, 'engine-private/conf/dd-x/build/production/deployment.yaml'),
      dump(deploymentFixture()),
    );
    fs.outputFileSync(nodePath.join(root, 'manifests/cronjobs/dd-cron/dd-cron-backup.yaml'), dump(cronJobFixture()));
  });
  afterEach(() => fs.removeSync(nodePath.dirname(root)));

  const nodeCatalog = { runtime: 'express', entryPoints: ['src/runtime/express/server.js'] };

  it('starts the product image with no shell and keeps the secrets, probes, selectors and placement', () => {
    expect(currentWorkloadImages({ root, deployId: 'dd-x', runtime: 'express' }).images).to.deep.equal([
      'underpost/underpost-engine:v4.5.0',
    ]);
    const before = fs.readFileSync(
      nodePath.join(root, 'engine-private/conf/dd-x/build/production/deployment.yaml'),
      'utf8',
    );
    const plan = manifestSwitchPlan({
      root,
      deployId: 'dd-x',
      catalog: nodeCatalog,
      image: { name: 'dd-x' },
      registry: 'registry.example.test',
      out,
    });
    expect(plan).to.deep.include({ state: 'pending', image: 'registry.example.test/dd-x:digest-pending' });
    const [{ checks, directory }] = plan.workloads;
    expect(checks.filter(({ state }) => state === 'fail')).to.deep.equal([]);
    for (const id of [
      'no-shell',
      'secrets',
      'environment',
      'probes',
      'selectors',
      'placement',
      'namespace',
      'rollback',
    ])
      expect(stateOf(checks, id), id).to.equal('pass');
    const [container] = load(fs.readFileSync(nodePath.join(directory, 'next.yaml'), 'utf8')).spec.template.spec
      .containers;
    expect(container.command).to.deep.equal(['node', 'src/runtime/express/server.js']);
    expect(container.env).to.deep.equal([
      { name: 'UNDERPOST_INTERNAL_PORT', value: '3100' },
      { name: 'DEPLOY_ID', value: 'dd-x' },
      { name: 'NODE_ENV', value: 'production' },
    ]);
    expect(fs.readFileSync(nodePath.join(directory, 'switch.diff'), 'utf8')).to.include('-            - /bin/sh');
    // The source manifest stays as it was; the plan writes only into its own directory.
    expect(
      fs.readFileSync(nodePath.join(root, 'engine-private/conf/dd-x/build/production/deployment.yaml'), 'utf8'),
    ).to.equal(before);
    const digested = manifestSwitchPlan({
      root,
      deployId: 'dd-x',
      catalog: nodeCatalog,
      image: { name: 'dd-x' },
      registry: 'registry.example.test',
      digest: DIGEST,
      out: `${out}-digest`,
    });
    expect(stateOf(digested.workloads[0].checks, 'image-digest')).to.equal('pass');
  });

  it('runs a cron job on the Core Job image: allowlisted arguments, no engine mirror, no cluster token', () => {
    const plan = manifestSwitchPlan({
      root,
      deployId: 'dd-cron',
      catalog: coreJobCatalog,
      image: { name: 'underpost-core-job' },
      registry: 'localhost',
      out,
    });
    const [{ checks, directory }] = plan.workloads;
    for (const id of [
      'no-shell',
      'job-allowlist',
      'no-engine-mirror',
      'service-account',
      'inputs-read-only',
      'schedule',
    ])
      expect(stateOf(checks, id), id).to.equal('pass');
    expect(stateOf(checks, 'host-paths-writable')).to.equal('pending');
    expect(stateOf(checks, 'secret-reads')).to.equal('warn');
    const pod = load(fs.readFileSync(nodePath.join(directory, 'next.yaml'), 'utf8')).spec.jobTemplate.spec.template
      .spec;
    expect(pod.containers[0]).to.deep.include({ args: ['backup', 'dd-a,dd-b', '--cluster', 'kubeadm'] });
    expect(pod.containers[0].command).to.equal(undefined);
    expect(pod.automountServiceAccountToken).to.equal(false);
    expect(pod.volumes.some(({ hostPath }) => hostPath?.path === '/opt/engine')).to.equal(false);
    expect(plan.state).to.equal('pending');
  });

  it('blocks a cron job whose job is not in the allowlist', () => {
    fs.outputFileSync(
      nodePath.join(root, 'manifests/cronjobs/dd-cron/dd-cron-backup.yaml'),
      dump(cronJobFixture('deploy')),
    );
    const plan = manifestSwitchPlan({
      root,
      deployId: 'dd-cron',
      catalog: coreJobCatalog,
      image: { name: 'underpost-core-job' },
      registry: 'localhost',
      out,
    });
    expect(stateOf(plan.workloads[0].checks, 'job-allowlist')).to.equal('fail');
    expect(plan.state).to.equal('blocked');
  });

  it('blocks a deploy with no workload manifest', () => {
    expect(
      manifestSwitchPlan({
        root,
        deployId: 'dd-none',
        catalog: nodeCatalog,
        image: { name: 'dd-none' },
        registry: 'localhost',
        out,
      }).state,
    ).to.equal('blocked');
  });
});
