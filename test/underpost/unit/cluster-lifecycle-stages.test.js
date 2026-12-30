// The stages of a cluster lifecycle plan in memory: the Rocky Linux baseline, the Calico upgrade, the Kubernetes
// upgrade path, the drain guards, the control-plane rename, the access audit, the step runner states and the plan options. No host, cluster
// or MAAS is real here.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import {
  BASELINE_STEPS,
  baselineStageOf,
} from '../../../packages/underpost-cli/src/server/cluster/lifecycle-baseline.js';
import { calicoFactsOf, calicoStageOf } from '../../../packages/underpost-cli/src/server/cluster/lifecycle-calico.js';
import {
  kubernetesPathOf,
  kubernetesStageOf,
} from '../../../packages/underpost-cli/src/server/cluster/lifecycle-kubernetes.js';
import {
  drainBlockersOf,
  emptyDirLossesOf,
  emptyDirWorkloadsOf,
  hostsOf,
  podSummaryOf,
  strandedOf,
} from '../../../packages/underpost-cli/src/server/cluster/lifecycle-maintenance.js';
import {
  renameControlFactsOf,
  renameStageOf,
  volumeReferencesOf,
  workloadReferencesOf,
} from '../../../packages/underpost-cli/src/server/cluster/lifecycle-rename.js';
import {
  lifecyclePlanOf,
  lifecyclePlanProblems,
} from '../../../packages/underpost-cli/src/server/cluster/lifecycle-plan.js';
import {
  nodeInventoryOf,
  runLifecycleStep,
  stepProgressOf,
} from '../../../packages/underpost-cli/src/server/cluster/lifecycle-node.js';
import {
  STEADY_CHECKS,
  differenceOf,
  logged,
} from '../../../packages/underpost-cli/src/server/cluster/lifecycle-step.js';
import { runCommandSync } from '../../../packages/underpost-runtime/src/process.js';
import {
  accessAuditOf,
  accessFactsOf,
  accountRowsOf,
} from '../../../packages/underpost-cli/src/server/auth/access-audit.js';
import { sshPublicKeyOf } from '../../../packages/underpost-cli/src/server/auth/policy.js';
import {
  capabilitiesOf,
  deletesEmptyDirOf,
  factsOf,
  settleStep,
} from '../../../packages/underpost-cli/src/cli/lifecycle.js';

const FINGERPRINT = '16e54db1-0000-4000-8000-000000000001';
const PLAN_ID = 'lp-20261219T000000000Z-a1b2c3';
const NOW = new Date('2026-12-19T00:00:00.000Z');
const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
const no = (stderr = 'no') => ({ code: 1, stdout: '', stderr });

const planOf = (kind, steps, nodes = ['control-a', 'worker-a']) =>
  lifecyclePlanOf({
    planId: PLAN_ID,
    cluster: { fingerprint: FINGERPRINT, environment: 'production' },
    source: { engine: 'a'.repeat(40), enginePrivate: 'b'.repeat(40) },
    config: 'c'.repeat(64),
    policy: { revision: 9, digest: 'd'.repeat(64) },
    capabilities: { [kind]: true },
    nodes: nodes.map((nodeId, index) => ({
      nodeId,
      kubernetesNodeName: nodeId,
      role: index === 0 ? 'control' : 'worker',
    })),
    stages: [{ id: kind, kind, steps }],
    now: NOW,
  });

describe('the options of a lifecycle plan', () => {
  it('selects each stage once, and a rename alone', () => {
    expect(capabilitiesOf({ normalizeEndpoint: true, upgradeBaseline: 'live', upgradeKubernetes: 'latest' })).toEqual({
      endpoint: true,
      baseline: 'live',
      kubernetes: 'latest',
    });
    expect(capabilitiesOf({ renameNode: 'localhost.localdomain=lenovo-thinksystem-st45v3' })).toEqual({
      rename: { from: 'localhost.localdomain', to: 'lenovo-thinksystem-st45v3' },
    });
    expect(capabilitiesOf({ upgradeCalico: '3.32.4' })).toEqual({ calico: '3.32.4' });
    expect(() => capabilitiesOf({})).toThrow(/select a stage/);
    expect(() => capabilitiesOf({ upgradeCalico: 'v3.32.4' })).toThrow(/latest or 3\.<minor>\.<patch>/);
    expect(() => capabilitiesOf({ upgradeBaseline: 'now' })).toThrow(/live or reboot/);
    expect(() => capabilitiesOf({ upgradeKubernetes: '1.35' })).toThrow(/latest or 1\.<minor>\.<patch>/);
    expect(() => capabilitiesOf({ renameNode: 'a=a' })).toThrow(/<kubernetes-node>=<new-name>/);
    expect(() => capabilitiesOf({ renameNode: 'Node_A' })).toThrow(/<kubernetes-node>=<new-name>/);
    expect(() => capabilitiesOf({ renameNode: 'a=b', normalizeEndpoint: true })).toThrow(/a plan of its own/);
  });

  it('accepts the loss of emptyDir data only for a plan that drains a node', () => {
    const accepted = (capabilities) => deletesEmptyDirOf({ deleteEmptydirData: true }, capabilities);
    expect(deletesEmptyDirOf({}, { baseline: 'reboot' })).toBe(false);
    expect(accepted({ baseline: 'reboot' })).toBe(true);
    expect(accepted({ endpoint: true, kubernetes: 'latest' })).toBe(true);
    expect(accepted({ rename: { from: 'a', to: 'b' } })).toBe(true);
    expect(() => accepted({ endpoint: true, baseline: 'live' })).toThrow(/goes with a stage that drains a node/);
  });

  it('reads only the fact sets its stages need', () => {
    expect(factsOf({ endpoint: true })).toEqual([]);
    expect(factsOf({ baseline: 'live' })).toEqual(['baseline']);
    expect(factsOf({ baseline: 'reboot' })).toEqual(['baseline', 'maintenance']);
    expect(factsOf({ calico: 'latest' })).toEqual(['kubernetes']);
    expect(factsOf({ kubernetes: 'latest' }, { access: true })).toEqual(['access', 'kubernetes', 'maintenance']);
    expect(factsOf({ rename: { from: 'a', to: 'b' } })).toEqual(['maintenance', 'rename']);
  });

  it('refuses a plan whose stage kind its capabilities do not select', () => {
    const plan = planOf('baseline', [
      { id: 'x', kind: 'package-upgrade', node: 'worker-a', args: {}, before: {}, after: {} },
    ]);
    expect(lifecyclePlanProblems(plan)).toEqual([]);
    expect(lifecyclePlanProblems({ ...plan, capabilities: { endpoint: true } })).toContain(
      'stage baseline is of kind baseline, which capabilities does not select',
    );
    expect(lifecyclePlanProblems({ ...plan, capabilities: {} })[0]).toMatch(/capabilities selects none/);
  });
});

const KERNEL = { running: '5.14.0-1.el9_9.x86_64', default: '5.14.0-1.el9_9.x86_64' };
const upgradeOf = (name, to, from, source = name) => ({
  name,
  arch: 'x86_64',
  to,
  repo: 'baseos',
  from: [from],
  source,
});
const upgrades = () => [
  upgradeOf('kernel-core', '5.14.0-2.el9_9', '5.14.0-1.el9_9', 'kernel'),
  upgradeOf('openssl', '1:3.5.1-2.el9_9', '1:3.5.1-1.el9_9'),
];
const baselineNode = ({ nodeId, control = false, ...overrides }) => ({
  nodeId,
  kubernetesNodeName: nodeId,
  role: control ? 'control' : 'worker',
  hostname: nodeId,
  managementHost: control ? '192.168.1.85' : '192.168.1.191',
  os: { id: 'rocky', versionId: '9.9' },
  controlPlane: control ? { nodes: [] } : null,
  baseline: {
    upgrades: upgrades(),
    security: [{ advisory: 'RLSA-2026:1', severity: 'Important/Sec.', nevra: 'kernel-core-5.14.0-2.el9_9.x86_64' }],
    rebootPolicy: ['glibc', 'kernel', 'kernel-core', 'systemd'],
    kernel: KERNEL,
  },
  ...overrides,
});
const fleet = () => [baselineNode({ nodeId: 'control-a', control: true }), baselineNode({ nodeId: 'worker-a' })];

describe('the Rocky Linux baseline stage', () => {
  it('installs only live packages in live mode, holds the reboot packages and never drains or reboots', () => {
    const { stage, blockers, warnings, nodes } = baselineStageOf({ mode: 'live', inventory: fleet(), planId: PLAN_ID });
    expect(blockers).toEqual([]);
    expect(stage.steps.map(({ id }) => id)).toEqual([
      'baseline-live-packages-worker-a',
      'baseline-live-packages-control-a',
    ]);
    expect(stage.steps.every(({ kind }) => kind === 'package-upgrade')).toBe(true);
    expect(stage.steps[0].args).toMatchObject({
      mode: 'live',
      packages: [{ name: 'openssl', arch: 'x86_64', to: '1:3.5.1-2.el9_9', repo: 'baseos' }],
      exclude: ['kernel-core'],
      held: { 'kernel-core.x86_64': ['5.14.0-1.el9_9'] },
    });
    expect(nodes[0]).toMatchObject({
      nodeId: 'worker-a',
      from: '9.9',
      to: '9.9',
      install: 1,
      deferred: ['kernel-core.x86_64'],
      deferredSecurity: ['RLSA-2026:1'],
      rebootRequired: true,
    });
    expect(warnings[0]).toMatch(/defers 1 reboot packages \(kernel-core\) with 1 security advisories/);
  });

  it('defers each package of a source with a reboot package: they require each other at one version', () => {
    const node = baselineNode({ nodeId: 'worker-a' });
    node.baseline.upgrades.push(
      upgradeOf('glibc', '2.34-2.el9_9', '2.34-1.el9_9'),
      upgradeOf('glibc-common', '2.34-2.el9_9', '2.34-1.el9_9', 'glibc'),
      upgradeOf('systemd-libs', '252-2.el9_9', '252-1.el9_9', 'systemd'),
    );
    const { stage } = baselineStageOf({ mode: 'live', inventory: [node], planId: PLAN_ID });
    expect(stage.steps[0].args.exclude).toEqual(['glibc', 'glibc-common', 'kernel-core']);
    expect(stage.steps[0].args.packages.map(({ name }) => name)).toEqual(['openssl', 'systemd-libs']);
    node.baseline.upgrades.push(upgradeOf('systemd', '252-2.el9_9', '252-1.el9_9'));
    const whole = baselineStageOf({ mode: 'live', inventory: [node], planId: PLAN_ID });
    expect(whole.stage.steps[0].args.packages.map(({ name }) => name)).toEqual(['openssl']);
  });

  it('drains, upgrades, reboots and uncordons each node in reboot mode, the workers first and the control last', () => {
    const { stage, blockers, interruptions } = baselineStageOf({
      mode: 'reboot',
      inventory: fleet(),
      planId: PLAN_ID,
      wireguardInterface: 'wg0',
    });
    expect(blockers).toEqual([]);
    expect(stage.steps.map(({ id, node }) => `${id}@${node}`)).toEqual([
      'baseline-download-worker-a@worker-a',
      'baseline-drain-worker-a@control-a',
      'baseline-reboot-packages-worker-a@worker-a',
      'baseline-reboot-worker-a@worker-a',
      'baseline-uncordon-worker-a@control-a',
      'baseline-download-control-a@control-a',
      'baseline-backup@control-a',
      'baseline-drain-control-a@control-a',
      'baseline-reboot-packages-control-a@control-a',
      'baseline-reboot-control-a@control-a',
      'baseline-uncordon-control-a@control-a',
    ]);
    expect(stage.steps[3].args).toMatchObject({ kernel: '5.14.0-2.el9_9.x86_64', waitSeconds: 900 });
    expect(stage.steps[0].args.packages).toEqual(stage.steps[2].args.packages);
    expect(stage.steps[2].args.packages.map(({ name }) => name)).toEqual(['openssl', 'kernel-core']);
    expect(interruptions.join('\n')).toMatch(/reboot of control-a stops the Kubernetes API/);
  });

  it('signs each drain with the workloads whose emptyDir data it may delete, and lists each pod', () => {
    const pods = [
      {
        namespace: 'monitoring',
        name: 'prometheus-1',
        node: 'worker-a',
        phase: 'Running',
        owner: 'ReplicaSet',
        ownerName: 'prometheus',
        emptyDirs: ['prometheus-data'],
        labels: {},
      },
    ];
    const stageOf = (deleteEmptyDir) =>
      baselineStageOf({
        mode: 'reboot',
        inventory: fleet(),
        pods,
        planId: PLAN_ID,
        wireguardInterface: 'wg0',
        deleteEmptyDir,
      });
    expect(stageOf(false).blockers.join()).toMatch(/monitoring\/prometheus-1 on worker-a keeps emptyDir data/);
    const { stage, blockers, interruptions } = stageOf(true);
    expect(blockers).toEqual([]);
    expect(stage.steps.filter(({ kind }) => kind === 'node-drain').map(({ args }) => args.emptyDir)).toEqual([
      ['monitoring/ReplicaSet/prometheus'],
      ['monitoring/ReplicaSet/prometheus'],
    ]);
    expect(interruptions).toContain(
      'the drain of worker-a deletes the emptyDir data of monitoring/prometheus-1 (prometheus-data)',
    );
  });

  it('blocks another OS, a package of another major release and a drain that would force a pod', () => {
    const other = baselineNode({ nodeId: 'worker-a', os: { id: 'almalinux', versionId: '9.4' } });
    const crossing = baselineNode({ nodeId: 'worker-b' });
    crossing.baseline.upgrades.push({
      name: 'rocky-release',
      arch: 'noarch',
      to: '10.0-1.el10',
      repo: 'baseos',
      from: [],
    });
    const { stage, blockers } = baselineStageOf({
      mode: 'reboot',
      inventory: [baselineNode({ nodeId: 'control-a', control: true }), other, crossing],
      pods: [{ namespace: 'default', name: 'bare', node: 'control-a', phase: 'Running', owner: '', labels: {} }],
      planId: PLAN_ID,
    });
    expect(blockers.join('\n')).toMatch(/worker-a runs almalinux 9\.4, not Rocky Linux 9/);
    expect(blockers.join('\n')).toMatch(/worker-b would leave Rocky Linux 9 \(rocky-release\.noarch\)/);
    expect(blockers.join('\n')).toMatch(/default\/bare on control-a has no controller/);
    expect(stage).not.toBeNull();
  });

  it('plans nothing for a node at its baseline', () => {
    const current = baselineNode({ nodeId: 'worker-a' });
    current.baseline.upgrades = [];
    expect(baselineStageOf({ mode: 'live', inventory: [current], planId: PLAN_ID }).stage).toBeNull();
    expect(baselineStageOf({ mode: 'reboot', inventory: [current], planId: PLAN_ID }).stage).toBeNull();
  });
});

/** A node in memory for the package and reboot steps: its packages, units, kernel entry and WireGuard. */
const fakeHost = ({
  installed = {},
  epochZero = [],
  restart = ['sshd.service', 'nginx.service'],
  schedule = ok(),
} = {}) => {
  const calls = [];
  const run = (command, args = []) => {
    calls.push([command, ...args].join(' '));
    if (command === 'rpm') {
      const names = args.slice(3);
      return ok(
        Object.entries(installed)
          .filter(([key]) => names.includes(key.split('.')[0]))
          .map(([key, evr]) => `${key.split('.')[0]}|${key.split('.')[1]}|${epochZero.includes(key) ? '0:' : ''}${evr}`)
          .join('\n'),
      );
    }
    if (command === 'dnf' && args[1] === 'upgrade' && !args.includes('--downloadonly')) {
      for (const spec of args.slice(2).filter((arg) => !arg.startsWith('--'))) {
        const match = /^(.+?)-((?:[0-9]+:)?[^-]+-[^-]+)\.([a-z0-9_]+)$/.exec(spec);
        installed[`${match[1]}.${match[3]}`] = match[2];
      }
      return ok();
    }
    if (command === 'dnf' && args.includes('-s')) return ok(restart.join('\n'));
    if (command === 'dnf' && args.includes('-r')) return no('reboot is required');
    if (command === 'sh') return ok('kernel-core\n');
    if (command === 'ip') return ok(JSON.stringify([{ addr_info: [{ local: '192.168.1.191' }] }]));
    if (command === 'grubby') return ok(`/boot/vmlinuz-${os.release()}\n`);
    if (command === 'wg' && args.includes('latest-handshakes'))
      return ok(`peer\t${Math.floor(Date.now() / 1000) - 10}\n`);
    if (command === 'systemd-run') return schedule;
    return ok();
  };
  return { run, calls, installed };
};

describe('the package and reboot steps on their node', () => {
  let root;
  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-baseline-test-'));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const worker = { nodeName: 'worker-a' };

  it('installs the live packages, restarts only the allowed units, keeps the held ones and never reboots', () => {
    const host = fakeHost({
      installed: { 'openssl.x86_64': '1:3.5.1-1.el9_9', 'kernel-core.x86_64': '5.14.0-1.el9_9' },
    });
    const step = baselineStageOf({ mode: 'live', inventory: fleet(), planId: PLAN_ID }).stage.steps[0];
    const plan = planOf('baseline', [step]);
    const result = runLifecycleStep({ plan, stepId: step.id, identity: worker, run: host.run, root });
    expect(result).toMatchObject({
      state: 'completed',
      after: { installed: ['openssl.x86_64'] },
      applied: { restarted: ['sshd.service'] },
      report: { rebootRequired: true, mode: 'live' },
    });
    expect(host.calls).toContain('dnf -y upgrade --exclude=kernel-core openssl-1:3.5.1-2.el9_9.x86_64');
    expect(host.calls).toContain('systemctl restart sshd.service');
    expect(host.calls.some((call) => /reboot|nginx/.test(call) && !call.startsWith('dnf -q needs'))).toBe(false);
    expect(host.installed['kernel-core.x86_64']).toBe('5.14.0-1.el9_9');
    const again = runLifecycleStep({ plan, stepId: step.id, identity: worker, run: host.run, root });
    expect(again).toMatchObject({ state: 'completed', unchanged: true });
    expect(host.calls.filter((call) => call.startsWith('dnf -y upgrade'))).toHaveLength(1);
  });

  it('reads an explicit epoch 0 of rpm as the version that dnf names without an epoch', () => {
    const node = baselineNode({ nodeId: 'worker-a' });
    node.baseline.upgrades = [upgradeOf('perl-File-stat', '1.09-483.el9', '1.09-481.el9', 'perl')];
    const step = baselineStageOf({ mode: 'live', inventory: [node], planId: PLAN_ID }).stage.steps[0];
    const host = fakeHost({
      installed: { 'perl-File-stat.x86_64': '1.09-481.el9' },
      epochZero: ['perl-File-stat.x86_64'],
    });
    const plan = planOf('baseline', [step]);
    expect(runLifecycleStep({ plan, stepId: step.id, identity: worker, run: host.run, root })).toMatchObject({
      state: 'completed',
      after: { installed: ['perl-File-stat.x86_64'] },
    });
  });

  it('continues an installation that stopped midway, and only on the node that began it', () => {
    const inventory = [baselineNode({ nodeId: 'control-a', control: true }), baselineNode({ nodeId: 'worker-a' })];
    const { steps } = baselineStageOf({ mode: 'reboot', inventory, planId: PLAN_ID }).stage;
    const step = steps.find(({ id }) => id === 'baseline-reboot-packages-worker-a');
    const plan = planOf('baseline', [step]);
    const host = fakeHost({ installed: { 'openssl.x86_64': '1:3.5.1-2.el9_9' } });
    const apply = (run) => runLifecycleStep({ plan, stepId: step.id, identity: worker, run, root });
    const foreign = apply(host.run);
    expect(foreign.state).toBe('recovery-required');
    expect(foreign.problems[0]).toMatch(
      /not in the state after it \(installed has 1 of 2: lacks 1 \(kernel-core\.x86_64\)\)/,
    );
    delete host.installed['openssl.x86_64'];
    const stopped = apply((command, args, options) => {
      if (command !== 'dnf' || args[1] !== 'upgrade') return host.run(command, args);
      host.installed['openssl.x86_64'] = '1:3.5.1-2.el9_9';
      fs.appendFileSync(options.outputFile, 'Connection timed out\n');
      return no();
    });
    expect(stopped).toMatchObject({ state: 'failed', problems: [expect.stringMatching(/dnf -y upgrade .*timed out/)] });
    expect(apply(host.run)).toMatchObject({
      state: 'completed',
      after: { installed: ['kernel-core.x86_64', 'openssl.x86_64'] },
    });
  });

  it('downloads the packages of the plan once, and installs none of them', () => {
    const { steps } = baselineStageOf({
      mode: 'reboot',
      inventory: fleet(),
      planId: PLAN_ID,
      wireguardInterface: 'wg0',
    }).stage;
    const host = fakeHost();
    const plan = planOf('baseline', [steps[0]]);
    const download = () => runLifecycleStep({ plan, stepId: steps[0].id, identity: worker, run: host.run, root });
    expect(download()).toMatchObject({ state: 'completed', after: { downloaded: true } });
    expect(download()).toMatchObject({ state: 'completed', unchanged: true });
    expect(host.calls).toEqual([
      'dnf -y upgrade --downloadonly openssl-1:3.5.1-2.el9_9.x86_64 kernel-core-5.14.0-2.el9_9.x86_64',
    ]);
    expect(host.installed).toEqual({});
  });

  it('refuses a live install of a package that the reboot policy of the node names', () => {
    const host = fakeHost();
    const step = {
      args: { mode: 'live', packages: [{ name: 'kernel', arch: 'x86_64', to: '5.14.0-2.el9_9' }], exclude: [] },
    };
    expect(() => BASELINE_STEPS['package-upgrade'].apply(step, { run: host.run })).toThrow(
      /a live baseline installs no reboot package: kernel\.x86_64/,
    );
    expect(host.calls.some((call) => call.startsWith('dnf -y upgrade'))).toBe(false);
  });

  const rebootStep = () => ({
    id: 'baseline-reboot-worker-a',
    kind: 'node-reboot',
    node: 'worker-a',
    args: {
      kernel: os.release(),
      hostname: os.hostname(),
      managementHost: '192.168.1.191',
      wireguardInterface: 'wg0',
      waitSeconds: 900,
    },
    before: { rebooted: false },
    after: { rebooted: true },
  });

  it('schedules one reboot, waits while the boot is the same and completes after a new boot', () => {
    const host = fakeHost();
    const plan = planOf('baseline', [rebootStep()]);
    let boot = 'boot-1';
    const step = () =>
      runLifecycleStep({
        plan,
        stepId: 'baseline-reboot-worker-a',
        identity: worker,
        run: host.run,
        root,
        bootId: () => boot,
      });
    expect(step()).toMatchObject({ state: 'waiting' });
    expect(step()).toMatchObject({ state: 'waiting' });
    expect(host.calls.filter((call) => call.startsWith('systemd-run'))).toEqual([
      'systemd-run --on-active=10 --unit=underpost-baseline-reboot-worker-a systemctl reboot',
    ]);
    boot = 'boot-2';
    expect(step()).toMatchObject({ state: 'completed', unchanged: true, problems: [] });
    expect(step()).toMatchObject({ state: 'completed' });
    expect(host.calls.filter((call) => call.startsWith('systemd-run'))).toHaveLength(1);
  });

  it('keeps no reboot marker when the reboot does not schedule, and reboots no node that is not ready', () => {
    const host = fakeHost({ schedule: no('Failed to start transient timer unit') });
    const plan = planOf('baseline', [rebootStep()]);
    const result = runLifecycleStep({
      plan,
      stepId: 'baseline-reboot-worker-a',
      identity: worker,
      run: host.run,
      root,
      bootId: () => 'boot-1',
    });
    expect(result.state).toBe('failed');
    expect(fs.readdirSync(nodePath.join(root, PLAN_ID, 'backups'))).toEqual([]);
    const unready = planOf('baseline', [{ ...rebootStep(), args: { ...rebootStep().args, kernel: '6.0.0' } }]);
    const refused = runLifecycleStep({
      plan: unready,
      stepId: 'baseline-reboot-worker-a',
      identity: worker,
      run: fakeHost().run,
      root,
      bootId: () => 'boot-1',
    });
    expect(refused.problems.join()).toMatch(/does not reboot: the default boot entry is .*, not 6\.0\.0/);
  });
});

/** The Kubernetes facts of a node: its packages and what each minor repository serves it. */
const kubernetesNode = (nodeId, { control = false, served = {} } = {}) => ({
  nodeId,
  kubernetesNodeName: nodeId,
  role: control ? 'control' : 'worker',
  controlPlane: control ? { nodes: [] } : null,
  kubernetes: {
    packages: { kubeadm: '1.33.12', kubelet: '1.33.12', kubectl: '1.33.12', 'cri-o': '1.33.5' },
    repositories: {
      1.33: { kubeadm: ['1.33.12'], kubelet: ['1.33.12'], kubectl: ['1.33.12'], 'cri-o': ['1.33.5'] },
      1.34: { kubeadm: ['1.34.11', '1.34.12'], kubelet: ['1.34.12'], kubectl: ['1.34.12'], 'cri-o': ['1.34.3'] },
      1.35: { kubeadm: ['1.35.9'], kubelet: ['1.35.9'], kubectl: ['1.35.9'], 'cri-o': ['1.35.1'] },
      1.36: { kubeadm: ['1.36.2'], kubelet: ['1.36.2'], kubectl: ['1.36.2'], 'cri-o': ['1.36.0'] },
      ...served,
    },
  },
});

describe('the Kubernetes upgrade path', () => {
  const nodes = [kubernetesNode('control-a', { control: true }), kubernetesNode('worker-a')];
  const pathOf = (target, calico = '3.30.3', list = nodes) =>
    kubernetesPathOf({ target, apiServer: 'v1.33.12', calico, nodes: list });

  it('moves one minor at a time to the newest release that Calico and every node can take', () => {
    const path = pathOf('latest');
    expect(path.hops).toEqual([
      { minor: '1.34', version: '1.34.12', crio: '1.34.3' },
      { minor: '1.35', version: '1.35.9', crio: '1.35.1' },
    ]);
    expect(path).toMatchObject({ current: '1.33.12', target: '1.35.9', blockers: [] });
    expect(path.limits).toEqual(['1.36: Calico 3.30.3 is tested with Kubernetes 1.31 to 1.35, not 1.36']);
    expect(pathOf('latest', '3.32.0')).toMatchObject({ target: '1.36.2', blockers: [] });
  });

  it('never downgrades, and blocks an explicit target that a node or Calico cannot take', () => {
    expect(pathOf('1.32.0').blockers).toEqual(['1.32.0 is not newer than 1.33.12: no downgrade']);
    expect(pathOf('1.36.2').blockers).toEqual(['1.36: Calico 3.30.3 is tested with Kubernetes 1.31 to 1.35, not 1.36']);
    expect(pathOf('1.34.11').blockers).toEqual(['1.34.11 is not served to every node']);
    const gap = [nodes[0], kubernetesNode('worker-a', { served: { 1.34: undefined } })];
    expect(pathOf('1.35.9', '3.30.3', gap).blockers).toEqual(['1.34: pkgs.k8s.io serves worker-a no Kubernetes 1.34']);
    expect(pathOf('latest', '3.30.3', gap)).toMatchObject({ hops: [], target: '1.33.12', blockers: [] });
    expect(pathOf('latest', '')).toMatchObject({ hops: [], blockers: [] });
    expect(pathOf('latest', '').limits[0]).toMatch(/^1\.34: Calico is not found/);
    expect(pathOf('1.34.12', '').blockers[0]).toMatch(/^1\.34: Calico is not found/);
  });

  it('upgrades the control plane first at each hop, then each worker, then checks the cluster', () => {
    const path = pathOf('1.34.12');
    const control = {
      apiServer: 'v1.33.12',
      coredns: 'v1.12.0',
      webhooks: ['cert-manager'],
      csiDrivers: [],
    };
    const { stage, warnings } = kubernetesStageOf({
      path,
      inventory: nodes,
      control,
      calico: '3.30.3',
      planId: PLAN_ID,
    });
    expect(stage.steps.map(({ kind, node }) => `${kind}@${node}`)).toEqual([
      'control-backup@control-a',
      'kubernetes-control-upgrade@control-a',
      'node-drain@control-a',
      'kubernetes-node-upgrade@control-a',
      'node-uncordon@control-a',
      'node-drain@control-a',
      'kubernetes-node-upgrade@worker-a',
      'node-uncordon@control-a',
      'cluster-health@control-a',
    ]);
    expect(warnings).toEqual([
      'cert-manager has no recorded compatibility: check that it supports 1.34.12 before apply',
    ]);
    const bare = { namespace: 'apps', name: 'bare', node: 'worker-a', phase: 'Running', owner: '', labels: {} };
    expect(
      kubernetesStageOf({
        path,
        inventory: nodes,
        control,
        calico: '3.30.3',
        pods: [bare],
        planId: PLAN_ID,
      }).blockers.join(),
    ).toMatch(/apps\/bare on worker-a has no controller/);
    expect(
      kubernetesStageOf({ path: { ...path, hops: [] }, inventory: nodes, control, calico: '3.30.3', planId: PLAN_ID })
        .stage,
    ).toBeNull();
  });
});

const calicoFacts = (change = {}) => ({
  version: '3.29.3',
  operator: 'v1.36.7',
  nativeDefinitions: false,
  fips: false,
  adminPolicies: [],
  pools: ['10.244.0.0/16'],
  problems: [],
  ...change,
});

describe('the Calico upgrade stage', () => {
  const control = {
    nodeId: 'control-a',
    kubernetesNodeName: 'control-a',
    managementHost: '192.168.1.85',
    controlPlane: { nodes: [{ name: 'control-a' }, { name: 'worker-a' }] },
  };
  const stageOf = (target, { apiServer = 'v1.33.12', ...facts } = {}) =>
    calicoStageOf({ target, facts: calicoFacts(facts), apiServer, control, inventory: [control] });

  it('takes the newest pinned release tested with the running Kubernetes, and names what limits it', () => {
    const { stage, blockers, warnings } = stageOf('latest');
    expect(blockers).toEqual([]);
    expect(stage).toMatchObject({ id: 'calico', kind: 'calico', from: '3.29.3', to: '3.31.7' });
    expect(stage.steps.map(({ id, node }) => `${id}@${node}`)).toEqual([
      'calico-backup@control-a',
      'calico-upgrade@control-a',
    ]);
    expect(stage.steps[1]).toMatchObject({
      args: { version: '3.31.7', typhaHeld: false, nodes: ['control-a', 'worker-a'] },
      before: { operator: 'v1.36.7' },
      after: { operator: 'v1.40.15' },
    });
    expect(stage.steps[1].args.manifests.map(({ url }) => url)).toEqual([
      'https://raw.githubusercontent.com/projectcalico/calico/v3.31.7/manifests/operator-crds.yaml',
      'https://raw.githubusercontent.com/projectcalico/calico/v3.31.7/manifests/tigera-operator.yaml',
    ]);
    expect(warnings).toEqual(['no newer Calico: Calico 3.32.4 is tested with Kubernetes 1.34 to 1.36, not 1.33']);
    expect(lifecyclePlanProblems(planOf('calico', stage.steps))).toEqual([]);
    expect(stageOf('latest', { version: '3.33.1', apiServer: 'v1.36.2' })).toMatchObject({ stage: null, blockers: [] });
  });

  it('holds Typha only across 3.32, whose Typha refuses an older calico-node', () => {
    const ids = (facts) => stageOf('latest', { apiServer: 'v1.35.9', ...facts }).stage.steps.map(({ id }) => id);
    const held = ['calico-backup', 'calico-typha-hold', 'calico-upgrade', 'calico-typha-release'];
    expect(ids({ version: '3.31.7', operator: 'v1.40.15' })).toEqual(held);
    expect(ids({ version: '3.32.4', operator: 'v1.42.8' })).toEqual(['calico-backup', 'calico-upgrade']);
    // Calico 3.33 takes 3.31 or newer: an older one moves to 3.32 first.
    expect(stageOf('latest', { apiServer: 'v1.35.9' }).stage.to).toBe('3.32.4');
    expect(stageOf('3.33.1', { apiServer: 'v1.35.9' }).blockers).toEqual([
      'Calico 3.33.1 upgrades Calico 3.31 or newer, not 3.29.3',
    ]);
  });

  it('refuses a downgrade, an unpinned or untested release, and a cluster the release does not support', () => {
    const blockersOf = (target, facts) => stageOf(target, facts).blockers.join();
    expect(blockersOf('3.31.7', { version: '3.32.4' })).toMatch(/not newer than 3\.32\.4: no downgrade/);
    expect(blockersOf('3.30.7')).toMatch(/no pinned manifests: 3\.31\.7, 3\.32\.4, 3\.33\.1/);
    expect(blockersOf('3.32.4')).toMatch(/tested with Kubernetes 1\.34 to 1\.36, not 1\.33/);
    expect(blockersOf('latest', { operator: '' })).toMatch(/calico-node 3\.29\.3, tigera-operator not found/);
    expect(blockersOf('latest', { problems: ['Calico component calico is degraded'] })).toMatch(/must be settled/);
    expect(blockersOf('latest', { nativeDefinitions: true })).toMatch(/native projectcalico\.org\/v3/);
    const strict = { apiServer: 'v1.34.12', adminPolicies: ['deny-all'] };
    expect(blockersOf('3.32.4', strict)).toMatch(/does not enforce AdminNetworkPolicy deny-all/);
    expect(blockersOf('3.31.7', { ...strict, apiServer: 'v1.33.12' })).toBe('');
  });

  it('finds calico-node of the operator, whose DaemonSet carries no label', () => {
    const daemonSet = (namespace, name, image) => ({
      metadata: { namespace, name },
      spec: { selector: { matchLabels: { 'k8s-app': name } }, template: { spec: { containers: [{ image }] } } },
    });
    const items = [
      daemonSet('calico-system', 'csi-node-driver', 'docker.io/calico/csi:v3.29.3'),
      daemonSet('calico-system', 'calico-node', 'docker.io/calico/node:v3.29.3'),
    ];
    const run = (command, args) => {
      const call = args.slice(2).join(' ');
      if (call.startsWith('get daemonsets'))
        return { code: 0, stdout: JSON.stringify({ items: args.includes('-l') ? [] : items }), stderr: '' };
      if (call.includes('get deployment tigera-operator'))
        return {
          code: 0,
          stdout: JSON.stringify(daemonSet('tigera-operator', 'tigera-operator', 'quay.io/tigera/operator:v1.36.7')),
          stderr: '',
        };
      return { code: 1, stdout: '', stderr: 'not found' };
    };
    expect(calicoFactsOf({ run })).toMatchObject({ version: '3.29.3', operator: 'v1.36.7' });
  });

  it('warns when a pool holds the management address of a node', () => {
    expect(stageOf('latest', { pools: ['192.168.0.0/16'] }).warnings.join()).toMatch(
      /pool 192\.168\.0\.0\/16 contains 192\.168\.1\.85 of control-a/,
    );
  });
});

describe('the drain guards', () => {
  const pod = (fields) => ({
    namespace: 'apps',
    node: 'worker-a',
    phase: 'Running',
    owner: 'ReplicaSet',
    ownerName: 'rs-1',
    emptyDirs: [],
    labels: {},
    ...fields,
  });

  it('stops for a pod without a controller, a pod with local data and a budget that allows no eviction', () => {
    const blockers = drainBlockersOf({
      node: 'worker-a',
      pods: [
        pod({ name: 'bare', owner: '' }),
        pod({ name: 'cache', emptyDirs: ['data', 'tmp'] }),
        pod({ name: 'api', labels: { app: 'api' } }),
        pod({ name: 'agent', owner: 'DaemonSet' }),
        pod({ name: 'etcd', owner: '', mirror: true }),
        pod({ name: 'done', owner: '', phase: 'Succeeded' }),
        pod({ name: 'elsewhere', owner: '', node: 'worker-b' }),
      ],
      budgets: [
        { namespace: 'apps', name: 'api', selector: { matchLabels: { app: 'api' } }, disruptionsAllowed: 0 },
        { namespace: 'apps', name: 'web', selector: { matchLabels: { app: 'web' } }, disruptionsAllowed: 0 },
      ],
    });
    expect(blockers).toEqual([
      'apps/bare on worker-a has no controller: a drain does not force it',
      'apps/cache on worker-a keeps emptyDir data (data, tmp): only --delete-emptydir-data lets a drain delete it',
      'PodDisruptionBudget apps/api allows no eviction of apps/api on worker-a',
    ]);
  });

  it('accepts emptyDir data only: it names each workload once and each pod a drain of the node empties', () => {
    const pods = [
      pod({ name: 'bare', owner: '', ownerName: '', emptyDirs: ['data'] }),
      pod({ name: 'cache-1', ownerName: 'cache', emptyDirs: ['data', 'tmp'] }),
      pod({ name: 'cache-2', ownerName: 'cache', emptyDirs: ['data'], node: 'worker-b' }),
      pod({ name: 'agent', owner: 'DaemonSet', ownerName: 'agent', emptyDirs: ['run'] }),
      pod({ name: 'api' }),
    ];
    expect(drainBlockersOf({ pods, budgets: [], node: 'worker-a', deleteEmptyDir: true })).toEqual([
      'apps/bare on worker-a has no controller: a drain does not force it',
    ]);
    expect(emptyDirWorkloadsOf(pods)).toEqual(['apps/ReplicaSet/cache']);
    expect(emptyDirLossesOf({ pods, node: 'worker-a' })).toEqual([
      'the drain of worker-a deletes the emptyDir data of apps/cache-1 (data, tmp)',
    ]);
  });
});

/** A control plane in memory for the drain and label steps. */
const fakeKubernetes = ({ unschedulable = true, pods = [[]], node = {} } = {}) => {
  const calls = [];
  let read = 0;
  const run = (command, args = []) => {
    calls.push([command, ...args].join(' '));
    const rest = args[0] === '--kubeconfig' ? args.slice(2) : args;
    if (rest.join(' ').startsWith('get namespace kube-system')) return ok(FINGERPRINT);
    if (rest[0] === 'get' && rest[1] === 'node')
      return ok(JSON.stringify({ metadata: { labels: {}, annotations: {}, ...node }, spec: { unschedulable } }));
    if (rest[0] === 'get' && rest[1] === 'pods') {
      const items = pods[Math.min(read, pods.length - 1)];
      read += 1;
      return ok(JSON.stringify({ items }));
    }
    return ok();
  };
  return { run, calls };
};

describe('the outage a drain causes', () => {
  const nodeOf = (name, labels = {}, taints = []) => ({ metadata: { name, labels }, spec: { taints } });
  const nodes = [
    nodeOf('control-a', { group: 'control' }),
    nodeOf('worker-a', { group: 'workers' }, [{ key: 'node.kubernetes.io/unschedulable', effect: 'NoSchedule' }]),
    nodeOf('worker-b', { group: 'workers' }, [{ key: 'gpu', value: 'yes', effect: 'NoSchedule' }]),
  ];
  const podOf = (name, spec, nodeName = 'worker-a') => ({
    metadata: { namespace: 'apps', name, ownerReferences: [{ controller: true, kind: 'ReplicaSet', name }] },
    spec: { nodeName, ...spec },
    status: { phase: nodeName ? 'Running' : 'Pending' },
  });
  const workers = { nodeSelector: { group: 'workers' } };

  it('finds the nodes of a pod from its selector, affinity, volumes and tolerations, and ignores a cordon', () => {
    expect(hostsOf(podOf('free', {}), nodes)).toEqual(['control-a', 'worker-a']);
    expect(hostsOf(podOf('web', workers), nodes)).toEqual(['worker-a']);
    expect(hostsOf(podOf('gpu', { ...workers, tolerations: [{ key: 'gpu', value: 'yes' }] }), nodes)).toEqual([
      'worker-a',
      'worker-b',
    ]);
    const required = (key, values) => ({
      nodeSelectorTerms: [{ matchExpressions: [{ key, operator: 'In', values }] }],
    });
    const affinity = {
      nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: required('group', ['control']) },
    };
    expect(hostsOf(podOf('pinned', { affinity }), nodes)).toEqual(['control-a']);
    const claimed = podOf('db', { volumes: [{ persistentVolumeClaim: { claimName: 'data' } }] });
    const volume = {
      spec: {
        claimRef: { namespace: 'apps', name: 'data' },
        nodeAffinity: { required: required('group', ['control']) },
      },
    };
    expect(hostsOf(claimed, nodes, [volume])).toEqual(['control-a']);
  });

  it('names each workload that no other node accepts, also one that waits for the node', () => {
    const summaryOf = (pod) => ({ ...podSummaryOf(pod), hosts: hostsOf(pod, nodes) });
    const pods = [podOf('web', workers), podOf('api', workers, ''), podOf('free', {})].map(summaryOf);
    expect(strandedOf({ pods, node: 'worker-a' })).toEqual([
      'OUTAGE: no other node accepts apps/web, apps/api: down from the drain of worker-a until it is Ready',
    ]);
    expect(strandedOf({ pods, node: 'control-a' })).toEqual([]);
    const { interruptions } = baselineStageOf({ mode: 'reboot', inventory: fleet(), pods, planId: PLAN_ID });
    expect(interruptions.filter((line) => line.startsWith('OUTAGE'))).toHaveLength(1);
  });
});

describe('the log of a step', () => {
  let root;
  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-step-log-test-'));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const drainPlan = () =>
    planOf('baseline', [
      {
        id: 'baseline-drain-worker-a',
        kind: 'node-drain',
        node: 'control-a',
        args: { kubernetesNodeName: 'worker-a' },
        before: { cordoned: false },
        after: { cordoned: true },
      },
    ]);
  const progress = () => stepProgressOf({ planId: PLAN_ID, stepId: 'baseline-drain-worker-a', root });
  it('shows the native output of a command while its change runs, and its end after it', () => {
    expect(progress()).toMatchObject({ running: false, loggedAt: '', lines: [] });
    let during;
    const cluster = fakeKubernetes({ unschedulable: false });
    runLifecycleStep({
      plan: drainPlan(),
      stepId: 'baseline-drain-worker-a',
      identity: { nodeName: 'control-a' },
      root,
      run: (command, args, options) => {
        if (!args.includes('drain')) return cluster.run(command, args);
        fs.appendFileSync(options.outputFile, 'evicting pod apps/api-1\n');
        during = progress();
        return ok();
      },
    });
    expect(during.running).toBe(true);
    expect(during.lines.at(-1)).toBe('evicting pod apps/api-1');
    expect(Date.parse(during.loggedAt)).toBeGreaterThan(0);
    expect(progress()).toMatchObject({ running: false });
    expect(progress().lines.at(-1)).toMatch(/baseline-drain-worker-a ended$/);
  });

  it('starts no second change while the first one still runs on the node', () => {
    const cluster = fakeKubernetes({ unschedulable: false });
    const drains = [];
    const step = () =>
      runLifecycleStep({
        plan: drainPlan(),
        stepId: 'baseline-drain-worker-a',
        identity: { nodeName: 'control-a' },
        root,
        run: (command, args) => {
          if (!args.includes('drain')) return cluster.run(command, args);
          drains.push(drains.length ? null : step());
          return ok();
        },
      });
    step();
    expect(drains).toEqual([{ state: 'failed', problems: [expect.stringMatching(/still runs on control-a/)] }]);
  });

  it('writes both streams of a real command to the log, and names the last lines of a failure', () => {
    const log = nodePath.join(root, 'step.log');
    logged({ run: runCommandSync, log }, 'sh', ['-c', 'echo out; echo err >&2']);
    expect(fs.readFileSync(log, 'utf8')).toBe('out\nerr\n');
    expect(() =>
      logged({ run: runCommandSync, log }, 'sh', ['-c', 'echo "Error: no space left on device"; exit 1']),
    ).toThrow(/sh -c .* exited 1: .*no space left on device/);
  });

  it('names only the entries two states differ by', () => {
    const names = Array.from({ length: 30 }, (_, index) => `package-${index}`);
    expect(differenceOf({ installed: names.slice(2) }, { installed: names })).toBe(
      'installed has 28 of 30: lacks 2 (package-0, package-1)',
    );
    expect(differenceOf({ installed: [] }, { installed: names })).toMatch(/lacks 30 \(.*package-9, …\)$/);
    expect(differenceOf({ a: 1, b: 2 }, { a: 1, b: 3 })).toBe('b is 2, not 3');
  });
});

describe('the step runner states', () => {
  let root;
  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-runner-test-'));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const control = { nodeName: 'control-a' };

  it('drains a cordoned node again when its pods stayed, without forcing it', () => {
    const left = {
      metadata: { namespace: 'apps', name: 'api-1', ownerReferences: [{ controller: true, kind: 'ReplicaSet' }] },
      spec: { nodeName: 'worker-a' },
      status: { phase: 'Running' },
    };
    const cluster = fakeKubernetes({ pods: [[left], []] });
    const plan = planOf('baseline', [
      {
        id: 'baseline-drain-worker-a',
        kind: 'node-drain',
        node: 'control-a',
        args: { kubernetesNodeName: 'worker-a' },
        before: { cordoned: false },
        after: { cordoned: true },
      },
    ]);
    const result = runLifecycleStep({
      plan,
      stepId: 'baseline-drain-worker-a',
      identity: control,
      run: cluster.run,
      root,
    });
    expect(result).toMatchObject({ state: 'completed', unchanged: true, problems: [] });
    const drains = cluster.calls.filter((call) => call.includes(' drain '));
    expect(drains).toEqual([
      'kubectl --kubeconfig /etc/kubernetes/admin.conf drain worker-a --ignore-daemonsets --timeout=900s',
    ]);
  });

  it('completes a drain when only a pod that tolerates the cordon comes back to the node', () => {
    const podOf = (name, tolerations) => ({
      metadata: { namespace: 'apps', name, ownerReferences: [{ controller: true, kind: 'ReplicaSet' }] },
      spec: { nodeName: 'worker-a', tolerations },
      status: { phase: 'Running' },
    });
    const step = {
      id: 'baseline-drain-worker-a',
      kind: 'node-drain',
      node: 'control-a',
      args: { kubernetesNodeName: 'worker-a' },
      before: { cordoned: false },
      after: { cordoned: true },
    };
    const drained = (pod) =>
      runLifecycleStep({
        plan: planOf('baseline', [step]),
        stepId: step.id,
        identity: control,
        run: fakeKubernetes({ pods: [[pod]] }).run,
        root,
      });
    const key = 'node.kubernetes.io/unschedulable';
    for (const toleration of [
      { effect: 'NoSchedule', operator: 'Exists' },
      { operator: 'Exists' },
      { key, operator: 'Exists', effect: 'NoSchedule' },
    ])
      expect(drained(podOf('operator-2', [toleration]))).toMatchObject({ state: 'completed', problems: [] });
    for (const toleration of [
      { effect: 'NoExecute', operator: 'Exists' },
      { key: 'node-role.kubernetes.io/control-plane', operator: 'Exists', effect: 'NoSchedule' },
    ])
      expect(drained(podOf('api-1', [toleration]))).toMatchObject({
        state: 'failed',
        problems: ['1 pods stay on worker-a: api-1'],
      });
  });

  it('deletes the emptyDir data of the workloads the plan names, and stops before the drain for another one', () => {
    const podOf = (name, workload) => ({
      metadata: {
        namespace: 'apps',
        name,
        ownerReferences: [{ controller: true, kind: 'ReplicaSet', name: workload }],
      },
      spec: { nodeName: 'worker-a', volumes: [{ name: 'data', emptyDir: {} }] },
      status: { phase: 'Running' },
    });
    const drain = (pods) => {
      const cluster = fakeKubernetes({ pods });
      const step = {
        id: 'baseline-drain-worker-a',
        kind: 'node-drain',
        node: 'control-a',
        args: { kubernetesNodeName: 'worker-a', emptyDir: ['apps/ReplicaSet/cache'] },
        before: { cordoned: false },
        after: { cordoned: true },
      };
      const result = runLifecycleStep({
        plan: planOf('baseline', [step]),
        stepId: step.id,
        identity: control,
        run: cluster.run,
        root,
      });
      return { result, drains: cluster.calls.filter((call) => call.includes(' drain ')) };
    };
    const named = drain([[podOf('cache-9', 'cache')], [podOf('cache-9', 'cache')], []]);
    expect(named.result).toMatchObject({ state: 'completed', problems: [] });
    expect(named.drains).toEqual([
      'kubectl --kubeconfig /etc/kubernetes/admin.conf drain worker-a --ignore-daemonsets --delete-emptydir-data ' +
        '--timeout=900s',
    ]);
    const other = drain([[podOf('cache-9', 'cache'), podOf('db-1', 'db')]]);
    expect(other.result.state).toBe('failed');
    expect(other.result.problems.join()).toMatch(/does not name the emptyDir data of apps\/ReplicaSet\/db on worker-a/);
    expect(other.drains).toEqual([]);
  });

  describe('the Calico steps', () => {
    const manifests = ['operator-crds.yaml', 'tigera-operator.yaml'].map((name) => ({
      name,
      url: `https://example.test/${name}`,
      sha256: crypto.createHash('sha256').update(name).digest('hex'),
    }));
    const steps = [
      {
        id: 'calico-typha-hold',
        kind: 'calico-typha',
        args: { hold: true, version: '3.32.4', nodes: ['control-a'] },
        before: { held: false },
        after: { held: true },
      },
      {
        id: 'calico-upgrade',
        kind: 'calico-upgrade',
        args: { version: '3.32.4', manifests, typhaHeld: true, nodes: ['control-a'] },
        before: { operator: 'v1.40.15' },
        after: { operator: 'v1.42.8' },
      },
      {
        id: 'calico-typha-release',
        kind: 'calico-typha',
        args: { hold: false, version: '3.32.4', nodes: ['control-a'] },
        before: { held: true },
        after: { held: false },
      },
    ].map((step) => ({ ...step, node: 'control-a' }));

    /** A cluster whose operator rolls calico-node out after `polls` reads; `served`: the manifest text by name. */
    const fakeCalico = ({ polls = 0, served = (name) => name } = {}) => {
      const state = { operator: 'v1.40.15', node: '3.31.7', held: false, polls };
      const calls = [];
      const run = (command, args) => {
        calls.push([command, ...args].join(' '));
        if (command === 'curl') {
          fs.writeFileSync(args[args.indexOf('-o') + 1], served(nodePath.basename(args.at(-1))));
          return ok();
        }
        if (command !== 'kubectl') return ok();
        const call = args.slice(2).join(' ');
        const json = (value) => ok(JSON.stringify(value));
        if (call.startsWith('get namespace kube-system')) return ok(FINGERPRINT);
        if (call.startsWith('apply') && call.endsWith('tigera-operator.yaml')) state.operator = 'v1.42.8';
        if (call.includes('annotate')) state.held = call.includes('ignore=true');
        if (call.includes('get deployment calico-typha'))
          return json({
            metadata: { annotations: state.held ? { 'unsupported.operator.tigera.io/ignore': 'true' } : {} },
          });
        if (call.includes('get deployment tigera-operator'))
          return json({
            spec: { template: { spec: { containers: [{ image: `quay.io/tigera/operator:${state.operator}` }] } } },
          });
        if (call.startsWith('get daemonsets')) {
          if (state.operator === 'v1.42.8' && state.polls-- <= 0) state.node = '3.32.4';
          return json({
            items: [
              {
                metadata: { namespace: 'calico-system', name: 'calico-node' },
                spec: { template: { spec: { containers: [{ image: `quay.io/calico/node:v${state.node}` }] } } },
                status: { desiredNumberScheduled: 1, updatedNumberScheduled: 1, numberReady: 1 },
              },
            ],
          });
        }
        if (call.startsWith('get tigerastatuses'))
          return json({
            items: [
              {
                metadata: { name: 'calico' },
                status: { conditions: [{ type: state.held ? 'Progressing' : 'Available', status: 'True' }] },
              },
            ],
          });
        if (call.startsWith('get nodes'))
          return json({
            items: [{ metadata: { name: 'control-a' }, status: { conditions: [{ type: 'Ready', status: 'True' }] } }],
          });
        return ok('{}');
      };
      return { run, calls, state };
    };
    const runStep = (stepId, cluster) =>
      runLifecycleStep({ plan: planOf('calico', steps), stepId, identity: control, run: cluster.run, root });

    it('applies each pinned manifest, waits for calico-node, and releases Typha last', () => {
      const cluster = fakeCalico({ polls: 2 });
      expect(runStep('calico-typha-hold', cluster)).toMatchObject({ state: 'completed', after: { held: true } });
      expect(runStep('calico-upgrade', cluster)).toMatchObject({ state: 'completed', problems: [] });
      expect(cluster.calls.filter((call) => call.startsWith('sleep'))).toHaveLength(2);
      const applied = cluster.calls.filter((call) => call.includes(' apply '));
      expect(applied.map((call) => nodePath.basename(call))).toEqual([
        'calico-upgrade.operator-crds.yaml',
        'calico-upgrade.tigera-operator.yaml',
      ]);
      expect(applied.every((call) => call.includes('apply --server-side --force-conflicts -f'))).toBe(true);
      expect(fs.readdirSync(nodePath.join(root, PLAN_ID, 'backups')).sort()).toEqual([
        'calico-upgrade.installation.json',
        'calico-upgrade.operator-crds.yaml',
        'calico-upgrade.operator.json',
        'calico-upgrade.tigera-operator.yaml',
      ]);
      expect(runStep('calico-typha-release', cluster)).toMatchObject({ state: 'completed', after: { held: false } });
    });

    it('applies nothing when a manifest has another digest', () => {
      const cluster = fakeCalico({ served: (name) => (name === 'tigera-operator.yaml' ? 'changed' : name) });
      const result = runStep('calico-upgrade', cluster);
      expect(result.state).toBe('failed');
      expect(result.problems.join()).toMatch(/has SHA-256 .*, not the pinned .*: nothing is applied/);
      expect(cluster.calls.some((call) => call.includes(' apply '))).toBe(false);
      expect(cluster.state.operator).toBe('v1.40.15');
    });
  });

  it('copies labels, taints and kubeadm annotations onto a node from any state', () => {
    const cluster = fakeKubernetes({ node: { labels: { zone: 'old' } } });
    const plan = planOf('rename', [
      {
        id: 'rename-labels',
        kind: 'node-labels',
        node: 'control-a',
        args: {
          name: 'node-b',
          labels: { zone: 'lab' },
          taints: [],
          annotations: { 'kubeadm.alpha.kubernetes.io/cri-socket': 'unix:///var/run/crio/crio.sock' },
        },
        before: { missing: ['annotation:kubeadm.alpha.kubernetes.io/cri-socket', 'zone'] },
        after: { missing: [] },
      },
    ]);
    const result = runLifecycleStep({ plan, stepId: 'rename-labels', identity: control, run: cluster.run, root });
    expect(result.state).toBe('failed');
    expect(cluster.calls).toContain(
      'kubectl --kubeconfig /etc/kubernetes/admin.conf label node node-b --overwrite zone=lab',
    );
    expect(cluster.calls).toContain(
      'kubectl --kubeconfig /etc/kubernetes/admin.conf annotate node node-b --overwrite ' +
        'kubeadm.alpha.kubernetes.io/cri-socket=unix:///var/run/crio/crio.sock',
    );
  });

  it('asks a waiting step again until it completes, and fails it once its time is out', async () => {
    const step = { id: 'baseline-reboot-worker-a', args: { waitSeconds: 60 } };
    const answers = [{ state: 'waiting' }, 'down', { state: 'waiting' }, { state: 'completed', problems: [] }];
    let clock = 0;
    const ask = async () => {
      const answer = answers.shift();
      if (answer === 'down') throw new Error('connection refused');
      return answer;
    };
    const pause = async (ms) => {
      clock += ms;
    };
    expect(await settleStep({ step, ask, pause, now: () => clock, pollMs: 10_000 })).toMatchObject({
      state: 'completed',
    });
    expect(clock).toBe(30_000);
    const late = await settleStep({
      step,
      ask: async () => ({ state: 'waiting' }),
      pause,
      now: () => clock,
      pollMs: 30_000,
    });
    expect(late.problems[0]).toMatch(/waits longer than 60 seconds: resume once its node is back/);
    const down = await settleStep({
      step,
      ask: async () => Promise.reject(new Error('refused')),
      pause,
      now: () => clock,
    });
    expect(down).toMatchObject({ state: 'failed', problems: ['refused'] });
  });
});

describe('the control-plane rename', () => {
  const FROM = 'localhost.localdomain';
  const TO = 'lenovo-thinksystem-st45v3';

  it('patches the templates a controller rolls out and blocks a bare pod or a running Job', () => {
    const pinned = { nodeSelector: { 'kubernetes.io/hostname': FROM } };
    const references = workloadReferencesOf({
      from: FROM,
      items: [
        { kind: 'Deployment', metadata: { namespace: 'apps', name: 'db' }, spec: { template: { spec: pinned } } },
        {
          kind: 'StatefulSet',
          metadata: { namespace: 'apps', name: 'mongo' },
          spec: {
            template: {
              spec: {
                affinity: {
                  nodeAffinity: {
                    requiredDuringSchedulingIgnoredDuringExecution: {
                      nodeSelectorTerms: [
                        { matchExpressions: [{ key: 'kubernetes.io/hostname', values: ['x', FROM] }] },
                      ],
                    },
                  },
                },
              },
            },
          },
        },
        { kind: 'Pod', metadata: { namespace: 'apps', name: 'bare' }, spec: { nodeName: FROM } },
        {
          kind: 'Pod',
          metadata: { namespace: 'apps', name: 'db-1', ownerReferences: [{ controller: true }] },
          spec: { nodeName: FROM },
        },
        {
          kind: 'Job',
          metadata: { namespace: 'apps', name: 'run' },
          spec: { template: { spec: pinned } },
          status: { active: 1 },
        },
        {
          kind: 'Job',
          metadata: { namespace: 'apps', name: 'old' },
          spec: { template: { spec: pinned } },
          status: { succeeded: 1 },
        },
      ],
    });
    expect(references.map(({ kind, name, path, action }) => `${action} ${kind} ${name} ${path}`)).toEqual([
      'patch Deployment db /spec/template/spec/nodeSelector/kubernetes.io~1hostname',
      'patch StatefulSet mongo /spec/template/spec/affinity/nodeAffinity/requiredDuringSchedulingIgnoredDuringExecution/nodeSelectorTerms/0/matchExpressions/0/values/1',
      'block Pod bare /spec/nodeName',
      'block Job run /spec/template/spec/nodeSelector/kubernetes.io~1hostname',
      'keep Job old /spec/template/spec/nodeSelector/kubernetes.io~1hostname',
    ]);
  });

  const pv = (
    name,
    { spec = {}, phase = 'Bound', claim = { namespace: 'apps', name: `${name}-claim`, uid: `uid-${name}` } } = {},
  ) => ({
    metadata: { name },
    spec: {
      local: { path: `/data/${name}` },
      persistentVolumeReclaimPolicy: 'Delete',
      storageClassName: 'local',
      accessModes: ['ReadWriteOnce'],
      nodeAffinity: {
        required: {
          nodeSelectorTerms: [
            { matchExpressions: [{ key: 'kubernetes.io/hostname', operator: 'In', values: [FROM] }] },
          ],
        },
      },
      ...(claim ? { claimRef: claim } : {}),
      ...spec,
    },
    status: { phase },
  });
  const pvc = (name, fields = {}) => ({
    metadata: { namespace: 'apps', name: `${name}-claim`, uid: `uid-${name}` },
    spec: { volumeName: name },
    ...fields,
  });

  it('re-creates a local volume bound to a claim that names it back, and stops for any other pinned volume', () => {
    const volumes = volumeReferencesOf({
      from: FROM,
      pvs: [
        pv('data'),
        pv('free', { phase: 'Available', claim: null }),
        pv('ceph', { spec: { local: undefined, csi: { driver: 'rbd', volumeHandle: 'h1' } } }),
        pv('stray'),
        pv('shared'),
        pv('gone', { phase: 'Released' }),
        {
          ...pv('other'),
          spec: {
            ...pv('other').spec,
            nodeAffinity: {
              required: {
                nodeSelectorTerms: [{ matchExpressions: [{ key: 'kubernetes.io/hostname', values: ['worker-a'] }] }],
              },
            },
          },
        },
      ],
      pvcs: [pvc('data'), { ...pvc('stray'), metadata: { ...pvc('stray').metadata, uid: 'uid-new' } }, pvc('shared')],
      pods: [{ namespace: 'apps', name: 'reader', node: 'worker-a', claims: ['shared-claim'] }],
    });
    expect(volumes.map(({ name, action, reason }) => `${name} ${action}${reason ? `: ${reason}` : ''}`)).toEqual([
      'data recreate',
      'free recreate',
      `ceph block: a csi volume pinned to ${FROM} has no rename adapter`,
      'stray block: the claim apps/stray-claim does not name stray back',
      `shared block: apps/reader mounts it off ${FROM}`,
      'gone block: the volume is Released: only Available or Bound moves',
    ]);
  });

  const control = (rename) => ({
    nodeId: FROM,
    kubernetesNodeName: FROM,
    role: 'control',
    managementHost: '192.168.1.85',
    hostKeys: ['ssh-ed25519 AAAA'],
    controlPlane: { nodes: [], rename },
  });
  const facts = (fields = {}) => ({
    kubernetesNode: {
      labels: { 'kubernetes.io/hostname': FROM, 'node-role.kubernetes.io/control-plane': '' },
      taints: [{ key: 'node-role.kubernetes.io/control-plane', effect: 'NoSchedule' }],
      annotations: { 'kubeadm.alpha.kubernetes.io/cri-socket': 'unix:///var/run/crio/crio.sock' },
      addresses: ['projectcalico.org/IPv4Address'],
    },
    references: workloadReferencesOf({
      from: FROM,
      items: [
        {
          kind: 'Deployment',
          metadata: { namespace: 'apps', name: 'db' },
          spec: { template: { spec: { nodeName: FROM } } },
        },
      ],
    }),
    volumes: volumeReferencesOf({ from: FROM, pvs: [pv('data')], pvcs: [pvc('data')], pods: [] }),
    kubeadmEndpoint: '192.168.1.85:6443',
    host: { hostname: FROM, wireguardKey: 'key=', kubeletNode: FROM, hostnameOverride: '', hostsLines: 1 },
    ...fields,
  });
  const alias = {
    nodeId: TO,
    kubernetesNodeName: TO,
    role: 'control',
    lifecycle: 'commissioning',
    managementHost: '192.168.1.85',
    hostKeys: ['ssh-ed25519 AAAA'],
  };
  const stageOf = (fields = {}) =>
    renameStageOf({
      from: FROM,
      to: TO,
      control: control(facts()),
      alias,
      endpointSteps: 0,
      desired: '192.168.1.85:6443',
      pods: [],
      budgets: [],
      wireguardInterface: 'wg0',
      nodes: [FROM, 'worker-a'],
      planId: PLAN_ID,
      ...fields,
    });

  it('renames in order: backup, drain, re-pin, hostname, kubelet identity, network, labels, the old node, health', () => {
    const { stage, blockers, warnings } = stageOf();
    expect(blockers).toEqual([]);
    expect(stage.steps.map(({ id, kind, node }) => `${id} ${kind}@${node}`)).toEqual([
      `rename-backup control-backup@${FROM}`,
      `rename-drain-localhost-localdomain node-drain@${FROM}`,
      `rename-reference-1 workload-node-reference@${FROM}`,
      `rename-retain-data volume-reclaim-policy@${FROM}`,
      `rename-volume-data volume-node-affinity@${FROM}`,
      `rename-hostname node-hostname@${FROM}`,
      `rename-kubelet kubelet-identity@${TO}`,
      `rename-network node-network-release@${TO}`,
      `rename-labels node-labels@${TO}`,
      `rename-retire node-retire@${TO}`,
      `rename-health cluster-health@${TO}`,
    ]);
    const volume = stage.steps[4];
    expect(volume.before).toEqual({
      nodes: [FROM],
      claim: { namespace: 'apps', name: 'data-claim', uid: 'uid-data' },
      source: '/data/data',
    });
    expect(volume.after).toEqual({ nodes: [TO], claim: volume.before.claim, source: '/data/data' });
    expect(stage.steps[8].args).toMatchObject({
      labels: { 'node-role.kubernetes.io/control-plane': '' },
      taints: [{ key: 'node-role.kubernetes.io/control-plane', effect: 'NoSchedule' }],
      annotations: { 'kubeadm.alpha.kubernetes.io/cri-socket': 'unix:///var/run/crio/crio.sock' },
    });
    expect(stage.steps[10].args.nodes).toEqual([TO, 'worker-a']);
    expect(stage.steps[9].args.claims).toEqual([
      { namespace: 'apps', name: 'data-claim', uid: 'uid-data', volume: 'data' },
    ]);
    expect(warnings[0]).toMatch(/\/etc\/hosts .* maps localhost\.localdomain/);
  });

  it('plans from the inventory that the control plane itself reports', () => {
    const [from, to] = ['old-a', 'new-a'];
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-rename-test-'));
    const certificate = nodeCertificate(from);
    fs.writeFileSync(nodePath.join(root, 'kubelet-client-current.pem'), certificate);
    const node = {
      metadata: {
        name: from,
        labels: { 'node-role.kubernetes.io/control-plane': '' },
        annotations: { 'projectcalico.org/IPv4Address': '192.168.1.85/24' },
      },
    };
    const configuration = 'kubernetesVersion: v1.37.4\ncontrolPlaneEndpoint: 192.168.1.85:6443\n';
    const answers = [
      [/^kubectl get namespace kube-system /, FINGERPRINT],
      [/configmap kubeadm-config -o json$/, JSON.stringify({ data: { ClusterConfiguration: configuration } })],
      [/configmap kubeadm-config -o jsonpath/, configuration],
      [/configmap (cluster-info|kube-proxy) /, 'server: https://192.168.1.85:6443\n'],
      [/^kubectl version /, JSON.stringify({ serverVersion: { gitVersion: 'v1.37.4' } })],
      [/^kubectl get node old-a /, JSON.stringify(node)],
      [/^kubectl get nodes /, JSON.stringify({ items: [node] })],
      [/^kubectl /, JSON.stringify({ items: [] })],
      [/^rpm /, 'kubelet 1.37.4\n'],
      [/^wg /, 'key=\n'],
      [/^ip /, '[]'],
    ];
    const run = (command, args) => {
      const text = [command, ...(args[0] === '--kubeconfig' ? args.slice(2) : args)].join(' ');
      return ok(answers.find(([pattern]) => pattern.test(text))?.[1] ?? '');
    };
    const { existsSync, readFileSync } = fs;
    const spies = [
      vi.spyOn(os, 'hostname').mockReturnValue(from),
      vi
        .spyOn(fs, 'existsSync')
        .mockImplementation((file) => file === '/etc/kubernetes/admin.conf' || existsSync(file)),
      vi
        .spyOn(fs, 'readFileSync')
        .mockImplementation((file, ...rest) =>
          file === '/etc/kubernetes/pki/apiserver.crt' ? certificate : readFileSync(file, ...rest),
        ),
    ];
    try {
      const inventory = nodeInventoryOf({
        identity: { nodeName: from, kubernetesNodeName: from },
        clusterFingerprint: FINGERPRINT,
        endpoint: '',
        facts: factsOf({ rename: { from, to } }),
        run,
        paths: { kubeletConf: nodePath.join(root, 'conf'), kubeletPki: root, kubeadmFlags: nodePath.join(root, 'env') },
      });
      const { blockers, stage } = stageOf({
        from,
        to,
        control: { ...control(), ...inventory },
        alias: { ...alias, nodeId: to, kubernetesNodeName: to },
        nodes: inventory.controlPlane.nodes.map(({ name }) => name),
      });
      expect(blockers).toEqual([]);
      expect(stage.steps.find(({ id }) => id === 'rename-hostname').args.wireguardKey).toBe('key=');
      expect(stage.steps.at(-1)).toMatchObject({ id: 'rename-health', args: { nodes: [to] } });
    } finally {
      spies.forEach((spy) => spy.mockRestore());
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('stops without its node document, before the endpoint stage, on another endpoint or another identity', () => {
    expect(stageOf({ alias: null }).blockers.join()).toMatch(/holds no lenovo-thinksystem-st45v3\.json/);
    expect(stageOf({ alias: { ...alias, managementHost: '192.168.1.99' } }).blockers.join()).toMatch(
      /one peer, one host/,
    );
    expect(stageOf({ alias: { ...alias, lifecycle: '' } }).blockers.join()).toMatch(/is in service before the rename/);
    expect(stageOf({ endpointSteps: 2 }).blockers).toContain(
      'the endpoint stage has steps left: apply it before the rename',
    );
    const other = control(
      facts({
        kubeadmEndpoint: 'localhost.localdomain:6443',
        host: { ...facts().host, kubeletNode: 'x', wireguardKey: '' },
      }),
    );
    const blockers = stageOf({ control: other }).blockers.join('\n');
    expect(blockers).toMatch(/kubeadm-config names the endpoint localhost\.localdomain:6443/);
    expect(blockers).toMatch(/the kubelet of localhost\.localdomain is x/);
    expect(blockers).toMatch(/wg0 of localhost\.localdomain reports no public key/);
    const { addresses, ...unregistered } = facts().kubernetesNode;
    expect(stageOf({ control: control(facts({ kubernetesNode: unregistered })) }).blockers).toEqual([
      `Calico registers no address of ${FROM}: calico-node must run there before the rename`,
    ]);
    expect(stageOf({ nodes: [FROM, TO] }).blockers).toContain(`Kubernetes node ${TO} exists already`);
    expect(stageOf({ from: 'worker-a' }).blockers[0]).toMatch(/is not the Kubernetes node of the control plane/);
    expect(stageOf({ alias: null }).stage).toBeNull();
  });
});

/** Public kubelet client certificates of two fixture nodes, by node name. */
const NODE_CERTIFICATES = {
  'old-a':
    'MIIBezCCAS2gAwIBAgIUcmZx6ZzAWdcuCNpn6aOyplxAbbcwBQYDK2VwMDMxFTATBgNVBAoMDHN5c3RlbTpub2RlczEaMBgGA1UE' +
    'AwwRc3lzdGVtOm5vZGU6b2xkLWEwHhcNMjYxMjE5MTM1MDQwWhcNMjYxMjIwMTM1MDQwWjAzMRUwEwYDVQQKDAxzeXN0ZW06bm9k' +
    'ZXMxGjAYBgNVBAMMEXN5c3RlbTpub2RlOm9sZC1hMCowBQYDK2VwAyEAG6v09+JpivYM80t0K1dciM3CJdDfyJLHQ/TPRzvnieij' +
    'UzBRMB0GA1UdDgQWBBQSI4Om1Y9SeUgaty/ND7i8AcupSTAfBgNVHSMEGDAWgBQSI4Om1Y9SeUgaty/ND7i8AcupSTAPBgNVHRMB' +
    'Af8EBTADAQH/MAUGAytlcANBAFykqhRPST4tbej5O+QUJP06+W2zZ26VFKBzL7syq+fOUBGvhI+Kl/ny6b5OS66YdgU4ge8XWML2' +
    'gqfbzZF+vQc=',
  'new-a':
    'MIIBezCCAS2gAwIBAgIUPqnxiNMzZD3KJGL+5ViXIY+6z1YwBQYDK2VwMDMxFTATBgNVBAoMDHN5c3RlbTpub2RlczEaMBgGA1UE' +
    'AwwRc3lzdGVtOm5vZGU6bmV3LWEwHhcNMjYxMjE5MTM1MDQwWhcNMjYxMjIwMTM1MDQwWjAzMRUwEwYDVQQKDAxzeXN0ZW06bm9k' +
    'ZXMxGjAYBgNVBAMMEXN5c3RlbTpub2RlOm5ldy1hMCowBQYDK2VwAyEAl2mfx7WRhyeRdI6vqWnmxn3p/zFrP7HAEQ0OHCEAaxuj' +
    'UzBRMB0GA1UdDgQWBBQZQiJDjNxMZFIFWeynvfKPOUUMcDAfBgNVHSMEGDAWgBQZQiJDjNxMZFIFWeynvfKPOUUMcDAPBgNVHRMB' +
    'Af8EBTADAQH/MAUGAytlcANBAE18EhK9QAGmDlmdTpLw5jzpIBpjCJAii99SG3OGP3T6MH5ni++VEeH2ko31LI8uR+jepa6HjKL4' +
    'XpzXHs6yHAc=',
};
const nodeCertificate = (name) =>
  ['-----BEGIN CERTIFICATE-----', NODE_CERTIFICATES[name], '-----END CERTIFICATE-----', ''].join('\n');

describe('the resume of an interrupted step', () => {
  const FROM = 'old-a';
  const TO = 'new-a';
  let root;
  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-resume-test-'));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const backupsOf = () => nodePath.join(root, PLAN_ID, 'backups');
  const argsOf = (args) => (args[0] === '--kubeconfig' ? args.slice(2) : args);
  /** Runs a step against a handler of its commands; `sleep` and the cluster proof always answer. */
  const stepper = ({ step, handle, paths = {}, nodeName = step.node }) => {
    const calls = [];
    const run = (command, args = [], options = {}) => {
      const text = [command, ...argsOf(args)].join(' ');
      calls.push(text);
      if (text.startsWith('kubectl get namespace kube-system')) return ok(FINGERPRINT);
      return handle(text, options) ?? ok();
    };
    const plan = planOf('rename', [step], [FROM, TO]);
    const ask = () => runLifecycleStep({ plan, stepId: step.id, identity: { nodeName }, run, root, paths });
    return { ask, calls };
  };

  it('retires the old node on a resume, after its first try found a workload that was not ready', () => {
    let ready = 0;
    let exists = true;
    const { ask } = stepper({
      step: {
        id: 'rename-retire',
        kind: 'node-retire',
        node: TO,
        args: { from: FROM, to: TO, workloads: [{ kind: 'StatefulSet', namespace: 'apps', name: 'db' }], claims: [] },
        before: { exists: true },
        after: { exists: false },
      },
      handle: (text) => {
        if (text.startsWith(`kubectl get node ${FROM}`)) return exists ? ok('{"kind":"Node"}') : no();
        if (text.startsWith('kubectl get pods')) return ok('{"items":[]}');
        // An ordered StatefulSet creates its next pod after the last one is ready.
        if (text.includes('get StatefulSet db'))
          return ok(JSON.stringify({ spec: { replicas: 3 }, status: { replicas: ready, readyReplicas: ready } }));
        if (text.startsWith(`kubectl delete node ${FROM}`)) exists = false;
        if (text.startsWith(`kubectl get node ${TO}`))
          return ok(JSON.stringify({ status: { conditions: [{ type: 'Ready', status: 'True' }] } }));
        return undefined;
      },
    });
    expect(ask()).toMatchObject({
      state: 'failed',
      problems: [expect.stringMatching(/StatefulSet apps\/db is not ready on new-a/)],
    });
    ready = 1;
    expect(ask()).toMatchObject({ state: 'failed' });
    ready = 3;
    expect(ask()).toMatchObject({ state: 'completed', problems: [] });
  });

  it('replaces the pod of a StatefulSet that waits for the old node, also on a resume after the patch', () => {
    const specOf = (node, nodeName) => ({ nodeSelector: { 'kubernetes.io/hostname': node }, nodeName });
    const podOf = (name, owner, spec) => ({
      metadata: { name, ownerReferences: [{ kind: 'StatefulSet', name: owner }] },
      spec,
    });
    const cluster = ({ template, lost = false }) => {
      const state = { template, lost };
      state.pods = [
        podOf('db-0', 'db', specOf(FROM)),
        podOf('db-1', 'db', specOf(FROM, 'worker-a')),
        podOf('other-0', 'other', specOf(FROM)),
      ];
      const handle = (text) => {
        if (text.includes('get StatefulSet db'))
          return ok(JSON.stringify({ spec: { template: { spec: specOf(state.template) } } }));
        if (text.includes('patch StatefulSet db')) state.template = TO;
        if (text.includes('get pods')) return ok(JSON.stringify({ items: state.pods }));
        if (text.includes('delete pod db-0')) {
          if (state.lost) return no('connection refused');
          state.pods = [podOf('db-0', 'db', specOf(state.template)), ...state.pods.slice(1)];
        }
        return undefined;
      };
      const step = {
        id: 'rename-reference-1',
        kind: 'workload-node-reference',
        node: FROM,
        args: {
          kind: 'StatefulSet',
          namespace: 'apps',
          name: 'db',
          path: '/spec/template/spec/nodeSelector/kubernetes.io~1hostname',
        },
        before: { value: FROM },
        after: { value: TO },
      };
      const deleted = () => calls.filter((call) => call.includes('delete pod')).map((call) => call.split(' ')[5]);
      const patches = () => calls.filter((call) => call.includes('patch StatefulSet')).length;
      const { ask, calls } = stepper({ step, handle });
      return { ask, state, deleted, patches };
    };
    const whole = cluster({ template: FROM });
    expect(whole.ask()).toMatchObject({ state: 'completed', problems: [] });
    expect(whole.deleted()).toEqual(['db-0']);
    expect(whole.state.pods[0].spec.nodeSelector).toEqual({ 'kubernetes.io/hostname': TO });

    const cut = cluster({ template: FROM, lost: true });
    expect(cut.ask()).toMatchObject({ state: 'failed', problems: ['db-0 still waits for old-a'] });
    cut.state.lost = false;
    expect(cut.ask()).toMatchObject({ state: 'completed', problems: [] });
    expect(cut.patches()).toBe(1);
  });

  it('verifies a new hostname under the new node id, and refuses any other node', () => {
    const step = {
      id: 'rename-hostname',
      kind: 'node-hostname',
      node: FROM,
      args: { managementHost: '192.168.1.85', wireguardInterface: 'wg0', wireguardKey: 'key=' },
      before: { hostname: FROM },
      after: { hostname: os.hostname() },
    };
    const handle = (text) => {
      if (text.startsWith('ip ')) return ok(JSON.stringify([{ addr_info: [{ local: '192.168.1.85' }] }]));
      return text.startsWith('wg ') ? ok('key=\n') : undefined;
    };
    const { ask, calls } = stepper({ step, handle, nodeName: os.hostname() });
    expect(ask()).toMatchObject({ state: 'completed', unchanged: true, problems: [] });
    expect(calls.filter((call) => call.startsWith('hostnamectl'))).toEqual([]);
    expect(stepper({ step, handle, nodeName: 'worker-a' }).ask).toThrow(/runs on old-a, not worker-a/);
  });

  const claim = { namespace: 'apps', name: 'data-claim', uid: 'uid-data' };
  const volume = (node) => ({
    metadata: { name: 'data' },
    spec: {
      local: { path: '/data/data' },
      persistentVolumeReclaimPolicy: 'Retain',
      claimRef: claim,
      nodeAffinity: {
        required: { nodeSelectorTerms: [{ matchExpressions: [{ key: 'kubernetes.io/hostname', values: [node] }] }] },
      },
    },
    status: { phase: 'Bound' },
  });
  const volumeStep = () => {
    const [{ specDigest, source }] = volumeReferencesOf({
      from: FROM,
      pvs: [volume(FROM)],
      pvcs: [{ metadata: claim, spec: { volumeName: 'data' } }],
      pods: [],
    });
    return {
      id: 'rename-volume-data',
      kind: 'volume-node-affinity',
      node: FROM,
      args: { name: 'data', from: FROM, to: TO, specDigest, planId: PLAN_ID },
      before: { nodes: [FROM], claim, source },
      after: { nodes: [TO], claim, source },
    };
  };
  /** A cluster with one volume; `fails` names the command that fails once. */
  const volumeCluster = ({ pv = volume(FROM), fails = '' } = {}) => {
    const state = { pv, fails };
    const handle = (text, { input }) => {
      if (state.fails && text.startsWith(state.fails)) {
        state.fails = '';
        return no('timeout');
      }
      if (text.startsWith('kubectl get pv')) return state.pv ? ok(JSON.stringify(state.pv)) : no('not found');
      if (text.startsWith('kubectl -n apps get pods')) return ok('{"items":[]}');
      if (text.startsWith('kubectl patch pv')) {
        const uid = JSON.parse(text.slice(text.indexOf('[')))[1].value;
        state.pv = {
          ...state.pv,
          spec: { ...state.pv.spec, claimRef: { ...claim, uid } },
          status: { phase: 'Released' },
        };
      }
      if (text.startsWith('kubectl delete pv')) state.pv = null;
      if (text.startsWith('kubectl create')) state.pv = { ...JSON.parse(input), status: { phase: 'Bound' } };
      if (text.startsWith('kubectl -n apps get pvc'))
        return ok(JSON.stringify({ status: { phase: state.pv ? 'Bound' : 'Lost' }, spec: { volumeName: 'data' } }));
      return undefined;
    };
    return { state, handle };
  };

  it.each(['kubectl delete pv', 'kubectl create'])(
    'creates a volume again with its path and claim after `%s` failed once',
    (fails) => {
      const cluster = volumeCluster({ fails });
      const { ask, calls } = stepper({ step: volumeStep(), handle: cluster.handle });
      expect(ask().state).toBe('failed');
      expect(ask()).toMatchObject({ state: 'completed', problems: [] });
      expect(cluster.state.pv.spec).toMatchObject({
        local: { path: '/data/data' },
        persistentVolumeReclaimPolicy: 'Retain',
        claimRef: claim,
        nodeAffinity: volume(TO).spec.nodeAffinity,
      });
      const backup = JSON.parse(fs.readFileSync(nodePath.join(backupsOf(), 'rename-volume-data.json'), 'utf8'));
      expect(backup).toEqual(volume(FROM));
      expect(calls.filter((call) => / delete (pvc|persistentvolumeclaim)/.test(call))).toEqual([]);
    },
  );

  it('needs recovery for an absent volume that this plan did not remove', () => {
    const { handle } = volumeCluster({ pv: null });
    const { ask } = stepper({ step: volumeStep(), handle });
    expect(ask().state).toBe('recovery-required');
  });

  it('runs kubeadm again when the first run installed kubeadm only, and keeps the first repository backup', () => {
    const repositories = nodePath.join(root, 'yum');
    fs.mkdirSync(repositories);
    fs.writeFileSync(nodePath.join(repositories, 'kubernetes.repo'), 'old repository\n');
    const manifest = nodePath.join(root, 'kube-apiserver.yaml');
    const versions = { api: 'v1.33.12', kubeadm: '1.33.12', proxy: 'v1.33.12' };
    const writeManifest = () => fs.writeFileSync(manifest, `image: registry.k8s.io/kube-apiserver:${versions.api}\n`);
    writeManifest();
    let applies = 0;
    const { ask } = stepper({
      step: {
        id: 'k8s-1-34-control',
        kind: 'kubernetes-control-upgrade',
        node: FROM,
        args: { minor: '1.34', version: '1.34.12' },
        before: { apiServer: 'v1.33.12', kubeadm: '1.33.12' },
        after: { apiServer: 'v1.34.12', kubeadm: '1.34.12' },
      },
      paths: { repositoryDirectory: repositories, apiServerManifest: manifest },
      handle: (text) => {
        if (text.startsWith('rpm')) return ok(`kubeadm ${versions.kubeadm}-150500.1.1\n`);
        if (text.startsWith('dnf')) versions.kubeadm = '1.34.12';
        if (text.startsWith('kubeadm upgrade apply')) {
          applies += 1;
          if (applies === 1) return no('preflight');
          versions.api = 'v1.34.12';
          writeManifest();
          // The second run stops before its add-on phase.
          if (applies === 3) versions.proxy = 'v1.34.12';
        }
        if (text.startsWith('kubectl version'))
          return ok(JSON.stringify({ serverVersion: { gitVersion: versions.api } }));
        if (text.includes('get daemonset kube-proxy')) {
          const containers = [{ image: `registry.k8s.io/kube-proxy:${versions.proxy}` }];
          return ok(JSON.stringify({ spec: { template: { spec: { containers } } } }));
        }
        return undefined;
      },
    });
    expect(ask()).toMatchObject({ state: 'failed', problems: [expect.stringMatching(/preflight/)] });
    expect(ask()).toMatchObject({ state: 'failed', problems: [expect.stringMatching(/kube-proxy is v1\.33\.12/)] });
    expect(ask()).toMatchObject({ state: 'completed', problems: [] });
    expect(fs.readFileSync(nodePath.join(backupsOf(), 'k8s-1-34-control.kubernetes.repo'), 'utf8')).toBe(
      'old repository\n',
    );
  });

  it('frees the Calico address of the old node, and waits until calico-node registers the new one', () => {
    const address = { 'projectcalico.org/IPv4Address': '192.168.1.85/24' };
    const annotations = { [FROM]: { ...address, other: 'kept' }, [TO]: {} };
    let polls = 0;
    const handle = (text) => {
      if (text.startsWith(`kubectl annotate node ${FROM}`)) delete annotations[FROM]['projectcalico.org/IPv4Address'];
      // calico-node stops while the old node holds the address of the host.
      if (text.startsWith('sleep') && !annotations[FROM]['projectcalico.org/IPv4Address'] && (polls += 1) === 2)
        annotations[TO] = address;
      const name = /^kubectl get node (\S+)/.exec(text)?.[1];
      return name ? ok(JSON.stringify({ metadata: { name, annotations: annotations[name] } })) : undefined;
    };
    const { ask, calls } = stepper({
      step: {
        id: 'rename-network',
        kind: 'node-network-release',
        node: TO,
        args: { from: FROM, to: TO },
        before: { addresses: ['projectcalico.org/IPv4Address'] },
        after: { addresses: [] },
      },
      handle,
    });
    expect(ask()).toMatchObject({ state: 'completed', after: { addresses: [] }, problems: [] });
    expect(polls).toBe(2);
    expect(annotations[FROM]).toEqual({ other: 'kept' });
    expect(ask()).toMatchObject({ state: 'completed', unchanged: true });
    expect(calls.filter((call) => call.startsWith('kubectl annotate'))).toHaveLength(1);
    const run = (command, args) =>
      args.includes('node')
        ? ok(JSON.stringify({ metadata: { annotations: address } }))
        : ok(JSON.stringify({ items: [], data: { ClusterConfiguration: 'kind: ClusterConfiguration\n' } }));
    expect(renameControlFactsOf({ run, from: FROM }).kubernetesNode.addresses).toEqual([
      'projectcalico.org/IPv4Address',
    ]);
  });

  it('gives the kubelet its new identity once, and only restarts it on a resume', () => {
    const pki = nodePath.join(root, 'pki');
    const calicoNodeName = nodePath.join(root, 'nodename');
    fs.writeFileSync(calicoNodeName, FROM);
    const conf = nodePath.join(root, 'kubelet.conf');
    fs.mkdirSync(pki);
    const certificates = { [FROM]: nodeCertificate(FROM), [TO]: nodeCertificate(TO) };
    const kubeconfigOf = (name) =>
      JSON.stringify({
        users: [{ user: { 'client-certificate-data': Buffer.from(certificates[name]).toString('base64') } }],
      });
    fs.writeFileSync(conf, kubeconfigOf(FROM));
    fs.writeFileSync(nodePath.join(pki, 'kubelet-client-current.pem'), certificates[FROM]);
    let restarts = 0;
    const { ask, calls } = stepper({
      step: {
        id: 'rename-kubelet',
        kind: 'kubelet-identity',
        node: TO,
        args: { from: FROM, to: TO, override: false },
        before: { nodeName: FROM },
        after: { nodeName: TO },
      },
      paths: { kubeletConf: conf, kubeletPki: pki, kubeadmFlags: nodePath.join(root, 'flags.env'), calicoNodeName },
      handle: (text) => {
        if (text.startsWith('tar')) fs.writeFileSync(text.split(' ')[2], 'archive');
        if (text.includes('get configmap kubeadm-config'))
          return ok(JSON.stringify({ data: { ClusterConfiguration: 'kind: ClusterConfiguration\n' } }));
        if (text.startsWith('kubeadm kubeconfig user')) return ok(kubeconfigOf(TO));
        if (text.startsWith('systemctl restart kubelet')) {
          restarts += 1;
          if (restarts === 1) return no('start limit');
        }
        if (text.startsWith(`kubectl get node ${TO}`))
          return restarts > 1
            ? ok(JSON.stringify({ status: { conditions: [{ type: 'Ready', status: 'True' }] } }))
            : no('not found');
        return undefined;
      },
    });
    expect(ask()).toMatchObject({ state: 'failed', problems: [expect.stringMatching(/start limit/)] });
    expect(fs.existsSync(calicoNodeName)).toBe(false);
    fs.writeFileSync(calicoNodeName, TO);
    expect(ask()).toMatchObject({ state: 'completed', problems: [] });
    expect(fs.readFileSync(calicoNodeName, 'utf8')).toBe(TO);
    expect(calls.filter((call) => call.startsWith('kubeadm kubeconfig user'))).toHaveLength(1);
    expect(fs.readdirSync(nodePath.join(backupsOf(), 'rename-kubelet.pki'))).toEqual(['kubelet-client-current.pem']);
  });
});

describe('a step while the API server restarts', () => {
  let root;
  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-restart-test-'));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const FORBIDDEN = 'Error from server (Forbidden): namespaces "kube-system" is forbidden: User "kubernetes-admin"';

  /**
   * A control plane whose API server answers by `phases`: one entry for each `sleep`, the last one stays. `restart`
   * starts the phases at the restart of the kubelet, and the API server answers before it.
   */
  const restarting = ({ phases, restart = false, components = [{ type: 'Available', status: 'True' }] }) => {
    const versions = { kubelet: '1.33.12', 'cri-o': '1.33.13', registered: '1.33.12' };
    const calls = [];
    let at = restart ? -1 : 0;
    let unschedulable = true;
    const json = (value) => ok(JSON.stringify(value));
    const run = (command, args = []) => {
      const text = [command, ...(args[0] === '--kubeconfig' ? args.slice(2) : args)].join(' ');
      calls.push(text);
      if (command === 'sleep' && at >= 0) at += 1;
      if (text === 'systemctl restart kubelet') [at, versions.registered] = [0, versions.kubelet];
      if (command === 'dnf') Object.assign(versions, { kubelet: '1.34.13', 'cri-o': '1.34.15' });
      if (command === 'rpm')
        return ok(
          [
            `kubelet ${versions.kubelet}-150500.1.1`,
            `kubectl ${versions.kubelet}-150500.1.1`,
            `cri-o ${versions['cri-o']}-1`,
          ].join('\n'),
        );
      if (command !== 'kubectl') return ok();
      if (at >= 0 && phases[Math.min(at, phases.length - 1)] === 'down') return no(FORBIDDEN);
      if (text.startsWith('kubectl get namespace kube-system')) return ok(FINGERPRINT);
      if (text.startsWith('kubectl uncordon')) unschedulable = false;
      const status = {
        conditions: [{ type: 'Ready', status: 'True' }],
        nodeInfo: { kubeletVersion: `v${versions.registered}` },
      };
      if (text.startsWith('kubectl get nodes')) return json({ items: [{ metadata: { name: 'control-a' }, status }] });
      if (text.startsWith('kubectl get node ')) return json({ spec: { unschedulable }, status });
      if (text.startsWith('kubectl get daemonsets')) return json({ items: [] });
      if (text.startsWith('kubectl get tigerastatuses')) {
        const condition = components[Math.min(at, components.length - 1)];
        return json({ items: [{ metadata: { name: 'calico' }, status: { conditions: [condition] } }] });
      }
      if (text.includes('get deployment coredns')) return json({ status: { replicas: 2, readyReplicas: 2 } });
      return ok('ok');
    };
    const ask = (step) =>
      runLifecycleStep({
        plan: planOf('kubernetes', [step]),
        stepId: step.id,
        identity: { nodeName: 'control-a' },
        run,
        root,
        paths: { repositoryDirectory: root },
      });
    return { ask, run, calls, sleeps: () => calls.filter((call) => call.startsWith('sleep')).length };
  };

  const uncordon = {
    id: 'k8s-1-34-uncordon-control-a',
    kind: 'node-uncordon',
    node: 'control-a',
    args: { kubernetesNodeName: 'control-a' },
    before: { cordoned: true },
    after: { cordoned: false },
  };

  it('starts a control step once the API server holds its RBAC rules', () => {
    const cluster = restarting({ phases: ['down', 'down', 'up'] });
    expect(cluster.ask(uncordon)).toMatchObject({ state: 'completed', after: { cordoned: false }, problems: [] });
    expect(cluster.sleeps()).toBe(2);
  });

  it('fails a control step and changes nothing when the API server stays away', () => {
    const cluster = restarting({ phases: ['down'] });
    expect(cluster.ask(uncordon)).toMatchObject({
      state: 'failed',
      problems: [expect.stringMatching(/^the API server is not ready: .*Forbidden/)],
    });
    expect(cluster.calls.some((call) => call.includes('uncordon'))).toBe(false);
  });

  it('ends the upgrade of the control-plane node after the restart of its static pods, not before it', () => {
    const phases = ['up', 'up', 'down', 'up', 'down', 'up'];
    const cluster = restarting({ phases, restart: true });
    const packages = (version, crio) => ({ kubelet: version, kubectl: version, 'cri-o': crio });
    const result = cluster.ask({
      id: 'k8s-1-34-node-control-a',
      kind: 'kubernetes-node-upgrade',
      node: 'control-a',
      args: { minor: '1.34', version: '1.34.13', crio: '1.34.15', worker: false, kubernetesNodeName: 'control-a' },
      before: packages('1.33.12', '1.33.13'),
      after: packages('1.34.13', '1.34.15'),
    });
    expect(result).toMatchObject({ state: 'completed', problems: [] });
    expect(cluster.sleeps()).toBe(phases.length - 1 + STEADY_CHECKS - 1);
  });

  const health = {
    id: 'k8s-1-34-health',
    kind: 'cluster-health',
    node: 'control-a',
    args: { version: '1.33.12', nodes: ['control-a'] },
    before: {},
    after: {},
  };

  it('ends a hop once each Calico component is available, and names the reason of one that is not', () => {
    const degraded = { type: 'Degraded', status: 'True', message: 'calico-node\n is not ready' };
    const available = { type: 'Available', status: 'True' };
    const settles = restarting({ phases: ['up'], components: [degraded, degraded, available] });
    expect(settles.ask(health)).toMatchObject({ state: 'completed', problems: [] });
    expect(settles.sleeps()).toBe(2);
    expect(restarting({ phases: ['up'], components: [degraded] }).ask(health)).toMatchObject({
      state: 'failed',
      problems: ['Calico component calico is degraded: calico-node is not ready'],
    });
  });

  it('counts a read that the API server refuses as a problem of one check, not as the end of the step', () => {
    const cluster = restarting({ phases: ['up'] });
    let refused = 0;
    const run = (command, args) =>
      args.includes('daemonsets') && (refused += 1) < 3 ? no(FORBIDDEN) : cluster.run(command, args);
    expect(
      runLifecycleStep({
        plan: planOf('kubernetes', [health]),
        stepId: health.id,
        identity: { nodeName: 'control-a' },
        run,
        root,
      }),
    ).toMatchObject({ state: 'completed', problems: [] });
    expect(cluster.sleeps()).toBe(2);
  });
});

/** A new ed25519 public key line. */
const sshKey = () => {
  const wire = (value) => {
    const data = Buffer.from(value);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    return Buffer.concat([length, data]);
  };
  const raw = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return `ssh-ed25519 ${Buffer.concat([wire('ssh-ed25519'), wire(raw)]).toString('base64')}`;
};

describe('the access audit of a node', () => {
  const keys = { alice: sshKey(), fleet: sshKey(), master: sshKey() };
  const policy = {
    schemaVersion: 4,
    revision: 1,
    authority: { nodeId: 'ws-01', unixUsername: 'root', uid: 0, credential: { id: 'master', publicKey: keys.master } },
    principals: [
      {
        id: 'user:alice',
        status: 'active',
        credentials: [{ id: 'alice-login', purpose: 'ssh-login', publicKey: keys.alice, status: 'active' }],
        accounts: [
          {
            nodeId: 'node-a',
            unixUsername: 'alice',
            credentialId: 'alice-login',
            privilege: 'break-glass',
            grants: [],
          },
        ],
      },
      {
        id: 'service:fleet-sync',
        status: 'active',
        credentials: [{ id: 'fleet-login', purpose: 'ssh-login', publicKey: keys.fleet, status: 'active' }],
        accounts: [
          { nodeId: 'node-a', unixUsername: 'root', credentialId: 'fleet-login', privilege: 'none', grants: [] },
        ],
      },
    ],
  };
  const factsOfNode = (fields = {}) => ({
    accounts: [
      {
        user: 'root',
        uid: 0,
        gid: 0,
        shell: '/bin/bash',
        groups: ['root'],
        home: { path: '/root', uid: 0, mode: 0o550 },
        keys: [sshPublicKeyOf(keys.fleet).fingerprint],
      },
      {
        user: 'alice',
        uid: 1001,
        gid: 1001,
        shell: '/bin/bash',
        groups: ['alice'],
        home: { path: '/home/alice', uid: 1001, mode: 0o700 },
        keys: [sshPublicKeyOf(keys.alice).fingerprint],
      },
      {
        user: 'maas',
        uid: 1002,
        gid: 1002,
        shell: '/bin/bash',
        groups: ['maas'],
        home: { path: '/home/maas', uid: 1002, mode: 0o700 },
        keys: [],
      },
    ],
    sshd: { permitrootlogin: 'forced-commands-only', passwordauthentication: 'no' },
    sudoers: [{ file: '/etc/sudoers.d/90-underpost-alice', uid: 0, mode: 0o440 }],
    sudoersValid: true,
    ...fields,
  });

  it('converges with each binding in place, and keeps an account the policy does not bind', () => {
    const audit = accessAuditOf({ policy, nodeId: 'node-a', facts: factsOfNode(), now: NOW });
    expect(audit).toMatchObject({ nodeId: 'node-a', converged: true, problems: [], unmanaged: ['maas'] });
    expect(audit.warnings).toEqual(['accounts the policy does not bind stay as they are: maas']);
    expect(audit.bindings).toEqual([
      { user: 'alice', principalId: 'user:alice', type: 'human', privilege: 'break-glass' },
      { user: 'root', principalId: 'service:fleet-sync', type: 'service', privilege: 'none' },
    ]);
  });

  it('reads a service account, which is a system account, and keeps system accounts out of the warning', () => {
    const passwd = [
      'root:x:0:0::/nonexistent/root:/bin/bash',
      'underpost-event:x:987:985::/nonexistent/event:/bin/bash',
      'maas:x:1002:1002::/nonexistent/maas:/bin/bash',
      'nobody:x:65534:65534::/:/sbin/nologin',
    ].join('\n');
    const run = (command) => (command === 'getent' ? ok(passwd) : ok());
    const facts = accessFactsOf({ run, sudoersDirectory: '/nonexistent/sudoers.d' });
    expect(facts.accounts.map(({ user }) => user)).toEqual(['root', 'underpost-event', 'maas']);
    const service = {
      id: 'service:event-dispatcher',
      status: 'active',
      credentials: [{ id: 'event-login', purpose: 'ssh-login', publicKey: keys.fleet, status: 'active' }],
      accounts: [
        {
          nodeId: 'node-a',
          unixUsername: 'underpost-event',
          credentialId: 'event-login',
          privilege: 'none',
          grants: [],
        },
      ],
    };
    const audit = accessAuditOf({ policy: { ...policy, principals: [service] }, nodeId: 'node-a', facts, now: NOW });
    expect(audit.problems.join()).not.toMatch(/has no account/);
    expect(audit.unmanaged).toEqual(['maas']);
  });

  it('lists each Unix account of a node against the policy, and reports the console and the retired ones', () => {
    const declared = { ...policy, hostAccounts: { console: ['admin'], retired: ['maas'] } };
    const facts = factsOfNode();
    const [root, alice, maas] = facts.accounts;
    const rowsOf = (accounts) =>
      accountRowsOf({ policy: declared, nodeId: 'node-a', facts: { ...facts, accounts }, now: NOW });
    const before = [root, { ...alice, sudo: 'full', password: 'locked' }, { ...maas, sudo: 'none', password: 'set' }];
    expect(rowsOf(before).map(({ node, user, kind, state }) => [node, user, kind, state])).toEqual([
      ['node-a', 'root', 'service', 'ok'],
      ['node-a', 'alice', 'operator', 'no password'],
      ['node-a', 'maas', 'retired', 'retired, and still present'],
      ['node-a', 'admin', 'console', 'missing'],
    ]);
    const audit = accessAuditOf({
      policy: declared,
      nodeId: 'node-a',
      facts: { ...facts, accounts: before },
      now: NOW,
    });
    expect(audit.problems).toEqual(['maas: retired, and still present', 'admin: missing']);
    expect(audit.warnings).toEqual(['alice has no password for its console login']);
    expect(audit.unmanaged).toEqual([]);

    const admin = { ...maas, user: 'admin', uid: 1003, sudo: 'none', password: 'set' };
    const normal = [root, { ...alice, sudo: 'full', password: 'set' }, admin];
    expect(rowsOf(normal).map(({ state }) => state)).toEqual(['ok', 'ok', 'ok']);
    const drift = [
      root,
      { ...alice, sudo: 'none' },
      { ...admin, sudo: 'full' },
      { ...maas, user: 'guest', sudo: 'full' },
    ];
    expect(rowsOf(drift).map(({ user, state }) => [user, state])).toEqual([
      ['root', 'ok'],
      ['alice', 'sudo: none, not full'],
      ['guest', 'sudo: full, not none'],
      ['admin', 'sudo: full, not none'],
    ]);
  });

  it('reads what sudo lets an account do and the state of its password, and no hash', () => {
    const passwd = ['ops', 'svc', 'person'].map((user, i) => `${user}:x:${1000 + i}:100::/nonexistent/${user}:/bin/sh`);
    const answers = {
      'sudo ops': 'User ops may run the following commands on host:\n    (ALL) ALL\n',
      'sudo svc':
        'User svc may run the following commands on host:\n    (root) NOPASSWD: /usr/local/libexec/underpost/exec ""\n',
      'sudo person': 'User person is not allowed to run sudo on host.\n',
      'getent ops': 'ops:$6$salt$hash:20000::::::',
      'getent svc': 'svc:!:20000::::::',
      'getent person': 'person::20000::::::',
    };
    const run = (command, args) =>
      command === 'getent' && args[0] === 'passwd' ? ok(passwd.join('\n')) : ok(answers[`${command} ${args.at(-1)}`]);
    const facts = accessFactsOf({ run, sudoersDirectory: '/nonexistent/sudoers.d' });
    expect(facts.accounts.map(({ user, sudo, password }) => [user, sudo, password])).toEqual([
      ['ops', 'full', 'set'],
      ['svc', 'executor', 'locked'],
      ['person', 'none', 'empty'],
    ]);
    expect(JSON.stringify(facts)).not.toContain('$6$');
  });

  it('reports each drift: a missing key, a shell, a home, a sudoers rule and the root login policy', () => {
    const facts = factsOfNode({
      sshd: { permitrootlogin: 'yes', passwordauthentication: 'yes', allowusers: 'root', allowgroups: 'root wheel' },
      sudoers: [{ file: '/etc/sudoers.d/stray', uid: 1001, mode: 0o666 }],
      sudoersValid: false,
    });
    facts.accounts[1] = {
      ...facts.accounts[1],
      shell: '/sbin/nologin',
      keys: [],
      home: { path: '/home/alice', uid: 0, mode: 0o777 },
    };
    const { converged, problems, warnings } = accessAuditOf({ policy, nodeId: 'node-a', facts, now: NOW });
    expect(converged).toBe(false);
    expect(problems).toEqual([
      'alice does not hold the key alice-login',
      'alice is a person with no login shell (/sbin/nologin)',
      '/home/alice is not owned by alice',
      '/home/alice is writable by its group or others',
      '/etc/sudoers.d/90-underpost-alice is missing for privilege break-glass',
      'AllowUsers of sshd refuses alice',
      'AllowGroups of sshd refuses alice',
      'PermitRootLogin is yes, not forced-commands-only',
      'visudo -c refuses the sudoers of the node',
      '/etc/sudoers.d/stray is not a root file that only root writes',
    ]);
    expect(warnings[0]).toMatch(/sshd takes passwords/);
    expect(
      accessAuditOf({ policy, nodeId: 'node-a', facts: factsOfNode({ accounts: [] }), now: NOW }).problems[0],
    ).toMatch(/alice of user:alice has no account: run ssh --user-add/);
  });
});
