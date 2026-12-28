/**
 * The Rocky Linux baseline stage of a cluster lifecycle plan. Each package upgrade of a node is classified once, at
 * plan time, by its reboot policy: the packages `dnf needs-restarting` names, the packages the node adds to that list,
 * and the packages that own files of the boot chain (`/boot`, firmware, kernel modules, dracut). Mode `live`
 * installs the other upgrades and never reboots; mode `reboot` installs every upgrade, then drains, reboots and
 * returns each node to service, the workers one at a time and the control plane last. The target never leaves Rocky
 * Linux 9.
 * @module packages/underpost-cli/src/server/cluster/lifecycle-baseline.js
 * @namespace ClusterLifecycleBaseline
 */

import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import {
  backupStepOf,
  drainBlockersOf,
  drainStepsOf,
  emptyDirLossesOf,
  emptyDirWorkloadsOf,
  strandedOf,
} from './lifecycle-maintenance.js';
import { isActive, logged, quiet, refusal, required, same, settled, stepIdOf } from './lifecycle-step.js';

const BASELINE_MODES = Object.freeze(['live', 'reboot']);
/** The packages `dnf needs-restarting -r` reports a reboot for: the list of dnf-plugins-core. */
const NEEDS_RESTARTING = Object.freeze([
  'kernel',
  'kernel-rt',
  'glibc',
  'linux-firmware',
  'systemd',
  'dbus',
  'dbus-broker',
  'dbus-daemon',
  'microcode_ctl',
]);
/** The directory where a node adds packages to the reboot list of `dnf needs-restarting`. */
const NEEDS_RESTARTING_DIRECTORY = '/etc/dnf/plugins/needs-restarting.d';
/** The script that names each installed package with a file in the boot chain. */
const BOOT_OWNERS_SCRIPT =
  "rpm -qa --qf '[%{NAME}\\t%{FILENAMES}\\n]' | " +
  "awk -F '\\t' '$2 ~ /^\\/(boot|usr\\/lib\\/(firmware|modules|dracut))\\// { print $1 }' | sort -u";
/** The services a live baseline restarts when `dnf needs-restarting -s` names them; it restarts no other one. */
const LIVE_RESTARTS = Object.freeze([
  'chronyd.service',
  'crond.service',
  'rsyslog.service',
  'sshd.service',
  'irqbalance.service',
  'tuned.service',
  'crio.service',
  'kubelet.service',
]);
/** The query of one upgrade candidate: name, architecture, epoch:version-release, repository and source package. */
const UPGRADE_FORMAT = '%{name}|%{arch}|%{evr}|%{repoid}|%{source_name}\\n';
const INSTALLED_FORMAT = '%{NAME}|%{ARCH}|%|EPOCH?{%{EPOCH}:}:{}|%{VERSION}-%{RELEASE}\\n';
const BOOT_ID = '/proc/sys/kernel/random/boot_id';
const REBOOT_WAIT_SECONDS = 900;
const HANDSHAKE_SECONDS = 300;

const keyOf = ({ name, arch }) => `${name}.${arch}`;
const lines = (text) =>
  `${text ?? ''}`
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

/** The installed `epoch:version-release` list of each `name.arch` of a package list. */
const installedOf = (run, names) => {
  const installed = {};
  if (!names.length) return installed;
  for (const line of lines(run('rpm', ['-q', '--qf', INSTALLED_FORMAT, ...names], quiet).stdout)) {
    const [name, arch, evr] = line.split('|');
    if (!evr || !names.includes(name)) continue;
    // rpm prints an explicit epoch 0, dnf prints none.
    (installed[`${name}.${arch}`] ??= []).push(evr.replace(/^0:/, ''));
  }
  for (const evrs of Object.values(installed)) evrs.sort();
  return installed;
};

/** The reboot policy of this node: every package name whose upgrade takes effect at the next boot only. */
const rebootPolicyOf = (run) => {
  const added = fs.existsSync(NEEDS_RESTARTING_DIRECTORY)
    ? fs
        .readdirSync(NEEDS_RESTARTING_DIRECTORY)
        .filter((file) => file.endsWith('.conf'))
        .flatMap((file) => lines(fs.readFileSync(nodePath.join(NEEDS_RESTARTING_DIRECTORY, file), 'utf8')))
        .filter((line) => !line.startsWith('#'))
    : [];
  const owners = lines(run('sh', ['-c', BOOT_OWNERS_SCRIPT], quiet).stdout);
  return [...new Set([...NEEDS_RESTARTING, ...added, ...owners])].sort();
};

/**
 * The baseline facts of this node: its upgrade candidates with their repository, the security advisories they fix,
 * its reboot policy and its kernels. It reads only.
 * @param {{run: Function}} params
 * @returns {object}
 * @memberof ClusterLifecycleBaseline
 */
const baselineFactsOf = ({ run }) => {
  const query = run('dnf', ['-q', 'repoquery', '--upgrades', '--latest-limit', '1', '--qf', UPGRADE_FORMAT], quiet);
  if (query.code !== 0) return { problem: `dnf repoquery failed: ${`${query.stderr}`.trim().slice(-300)}` };
  const candidates = lines(query.stdout).map((line) => {
    const [name, arch, to, repo, source] = line.split('|');
    return { name, arch, to, repo, source };
  });
  const installed = installedOf(run, [...new Set(candidates.map(({ name }) => name))]);
  const security = lines(run('dnf', ['-q', 'updateinfo', 'list', '--updates', '--security'], quiet).stdout)
    .map((line) => line.split(/\s+/))
    .filter((fields) => fields.length === 3)
    .map(([advisory, severity, nevra]) => ({ advisory, severity, nevra }));
  const defaultKernel = `${run('grubby', ['--default-kernel'], quiet).stdout ?? ''}`.trim();
  return {
    upgrades: candidates.map((upgrade) => ({ ...upgrade, from: installed[keyOf(upgrade)] ?? [] })),
    security,
    rebootPolicy: rebootPolicyOf(run),
    kernel: { running: os.release(), default: defaultKernel.replace(/^\/boot\/vmlinuz-/, '') },
  };
};

/**
 * The upgrades of a node in two classes: `live`, which take effect without a reboot, and `reboot`, which the reboot
 * policy of the node names. The packages of one source require each other at one version, so a source moves whole: one
 * reboot package puts each upgrade of its source in `reboot`.
 * @param {{upgrades: object[], rebootPolicy: string[]}} facts - {@link baselineFactsOf}.
 * @returns {{live: object[], reboot: object[]}}
 * @memberof ClusterLifecycleBaseline
 */
const baselineClassesOf = ({ upgrades, rebootPolicy }) => {
  const policy = new Set(rebootPolicy);
  const sources = new Set(upgrades.filter(({ name }) => policy.has(name)).map(({ name, source }) => source || name));
  const needsReboot = ({ name, source }) => policy.has(name) || sources.has(source);
  return { live: upgrades.filter((upgrade) => !needsReboot(upgrade)), reboot: upgrades.filter(needsReboot) };
};

/** The `<major>.<minor>` Rocky release an upgrade of `rocky-release` targets, or the current one. */
const releaseOf = (upgrades, current) => {
  const target = upgrades.find(({ name }) => name === 'rocky-release')?.to;
  return target ? target.replace(/^[0-9]+:/, '').split('-')[0] : current;
};

/** The `uname -r` of the kernel a set of upgrades boots: the newest kernel-core, else the default boot entry. */
const kernelOf = (upgrades, kernel) => {
  const core = upgrades.find(({ name }) => name === 'kernel-core');
  return core ? `${core.to.replace(/^[0-9]+:/, '')}.${core.arch}` : kernel.default || kernel.running;
};

const packageArgsOf = (upgrades) => upgrades.map(({ name, arch, to, repo }) => ({ name, arch, to, repo }));

/**
 * The baseline stage of a plan and what it reports per node. Each node holds Rocky Linux 9 and stays on it.
 * @param {{mode: string, inventory: object[], pods: object[], budgets: object[], planId: string,
 *   wireguardInterface: string, deleteEmptyDir?: boolean}} params - `inventory`: the nodes with their `baseline`
 *   facts, the control plane first; `pods`, `budgets`: the maintenance facts of the control plane; `deleteEmptyDir`:
 *   each drain may delete the emptyDir data of the workloads of `pods`.
 * @returns {{stage: object|null, blockers: string[], warnings: string[], interruptions: string[], nodes: object[]}}
 * @memberof ClusterLifecycleBaseline
 */
const baselineStageOf = ({
  mode,
  inventory,
  pods = [],
  budgets = [],
  planId,
  wireguardInterface,
  deleteEmptyDir = false,
}) => {
  const blockers = [];
  const warnings = [];
  const interruptions = [];
  if (!BASELINE_MODES.includes(mode)) return { stage: null, blockers: [`--upgrade-baseline is live or reboot`] };
  const control = inventory.find(({ controlPlane }) => controlPlane);
  const nodes = [];
  const steps = [];
  const ordered = [...inventory.filter((node) => node !== control), ...(control ? [control] : [])];
  for (const node of ordered) {
    const facts = node.baseline;
    if (!facts || facts.problem) {
      blockers.push(`${node.nodeId} reports no baseline facts: ${facts?.problem ?? 'none'}`);
      continue;
    }
    if (node.os?.id !== 'rocky' || !`${node.os?.versionId}`.startsWith('9'))
      blockers.push(`${node.nodeId} runs ${node.os?.id} ${node.os?.versionId}, not Rocky Linux 9`);
    const target = releaseOf(facts.upgrades, node.os?.versionId);
    const crossing = facts.upgrades.filter(({ to }) => /\.el(?!9)[0-9]+/.test(to));
    if (!`${target}`.startsWith('9.') || crossing.length)
      blockers.push(
        `${node.nodeId} would leave Rocky Linux 9 (${crossing.map(keyOf).join(', ') || `rocky-release ${target}`}):` +
          ' a major upgrade is out of scope',
      );
    const { live, reboot } = baselineClassesOf(facts);
    const selected = mode === 'live' ? live : [...live, ...reboot];
    const deferred = mode === 'live' ? reboot : [];
    const nevras = new Set(deferred.map((upgrade) => `${upgrade.name}-${upgrade.to}.${upgrade.arch}`));
    const deferredSecurity = facts.security.filter(({ nevra }) => nevras.has(nevra));
    nodes.push({
      nodeId: node.nodeId,
      from: node.os?.versionId,
      to: target,
      install: selected.length,
      deferred: deferred.map(keyOf),
      securityAdvisories: facts.security.length,
      deferredSecurity: deferredSecurity.map(({ advisory }) => advisory),
      rebootRequired: mode === 'live' ? reboot.length > 0 || facts.kernel.default !== facts.kernel.running : false,
    });
    if (deferred.length)
      warnings.push(
        `${node.nodeId} defers ${deferred.length} reboot packages (${deferred.map(({ name }) => name).join(', ')})` +
          `${deferredSecurity.length ? ` with ${deferredSecurity.length} security advisories` : ''}: ` +
          'plan --upgrade-baseline reboot',
      );
    if (!selected.length && (mode === 'live' || facts.kernel.default === facts.kernel.running)) continue;
    const held = mode === 'live' ? reboot : [];
    const upgrade = {
      id: stepIdOf(`baseline-${mode}-packages`, node.nodeId),
      kind: 'package-upgrade',
      node: node.nodeId,
      args: {
        mode,
        packages: packageArgsOf(selected),
        exclude: [...new Set(held.map(({ name }) => name))].sort(),
        held: Object.fromEntries(held.map((upgrade) => [keyOf(upgrade), upgrade.from])),
      },
      before: { installed: [] },
      after: { installed: selected.map(keyOf).sort() },
    };
    if (mode === 'live') {
      if (selected.length) steps.push(upgrade);
      continue;
    }
    if (!control) {
      blockers.push('the reboot baseline drains each node through the control plane: the plan reaches none');
      continue;
    }
    blockers.push(...drainBlockersOf({ pods, budgets, node: node.kubernetesNodeName, deleteEmptyDir }));
    const { drain, uncordon } = drainStepsOf({
      prefix: 'baseline',
      control: control.nodeId,
      name: node.kubernetesNodeName,
      emptyDir: deleteEmptyDir ? emptyDirWorkloadsOf(pods) : [],
    });
    if (selected.length)
      steps.push({
        id: stepIdOf('baseline-download', node.nodeId),
        kind: 'package-download',
        node: node.nodeId,
        args: { packages: upgrade.args.packages, exclude: upgrade.args.exclude },
        before: { downloaded: false },
        after: { downloaded: true },
      });
    if (node === control)
      steps.push(
        backupStepOf({ prefix: 'baseline', control: control.nodeId, kubernetesNodeName: node.kubernetesNodeName }),
      );
    steps.push(drain, ...(selected.length ? [upgrade] : []), {
      id: stepIdOf('baseline-reboot', node.nodeId),
      kind: 'node-reboot',
      node: node.nodeId,
      args: {
        kernel: kernelOf(reboot, facts.kernel),
        hostname: node.hostname,
        managementHost: node.managementHost,
        wireguardInterface,
        waitSeconds: REBOOT_WAIT_SECONDS,
      },
      before: { rebooted: false },
      after: { rebooted: true },
    });
    steps.push(uncordon);
    interruptions.push(
      node === control
        ? `the reboot of ${node.nodeId} stops the Kubernetes API: the cluster has one control plane`
        : `${node.nodeId} runs no pods from its drain until it is Ready again`,
      ...strandedOf({ pods, node: node.kubernetesNodeName }),
      ...(deleteEmptyDir ? emptyDirLossesOf({ pods, node: node.kubernetesNodeName }) : []),
    );
  }
  return {
    stage: steps.length ? { id: `baseline-${mode}`, kind: 'baseline', mode, planId, steps } : null,
    blockers,
    warnings,
    interruptions,
    nodes,
  };
};

/** The `name.arch` keys of a package list whose target version is installed. */
const installedTargetsOf = (run, packages) => {
  const installed = installedOf(run, [...new Set(packages.map(({ name }) => name))]);
  return packages
    .filter((upgrade) => (installed[keyOf(upgrade)] ?? []).includes(upgrade.to))
    .map(keyOf)
    .sort();
};

/** The dnf arguments that select the packages of a step at their exact versions. */
const packageSpecsOf = ({ packages, exclude }) => [
  ...exclude.map((name) => `--exclude=${name}`),
  ...packages.map(({ name, arch, to }) => `${name}-${to}.${arch}`),
];

/** The marker of a complete download. */
const downloadedOf = ({ id }, { directory }) => nodePath.join(directory, `${id}.downloaded`);

/** The units `dnf needs-restarting -s` names. */
const restartUnitsOf = (run) =>
  lines(run('dnf', ['-q', 'needs-restarting', '-s'], quiet).stdout).filter((unit) => unit.endsWith('.service'));

/** Why this node is not ready to reboot into a kernel; empty when it is. */
const rebootReadinessOf = ({ args }, { run }) => {
  const problems = [];
  if (run('sshd', ['-t'], quiet).code !== 0) problems.push('sshd -t refuses the SSH configuration');
  const addresses = JSON.parse(`${run('ip', ['-j', '-4', 'addr', 'show'], quiet).stdout || '[]'}`).flatMap(
    ({ addr_info: info = [] }) => info.map(({ local }) => local),
  );
  if (!addresses.includes(args.managementHost)) problems.push(`no interface holds ${args.managementHost}`);
  if (run('wg', ['show', args.wireguardInterface], quiet).code !== 0)
    problems.push(`the WireGuard interface ${args.wireguardInterface} is down`);
  for (const unit of ['crio', 'kubelet']) if (!isActive(run, unit)) problems.push(`${unit} is not active`);
  const next = `${run('grubby', ['--default-kernel'], quiet).stdout ?? ''}`.trim();
  if (next !== `/boot/vmlinuz-${args.kernel}`) problems.push(`the default boot entry is ${next}, not ${args.kernel}`);
  return problems;
};

/** The marker a reboot step writes before it reboots: the boot it leaves. */
const markerOf = ({ id }, { directory }) => nodePath.join(directory, `${id}.reboot.json`);
const markedBootOf = (step, context) => {
  const file = markerOf(step, context);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).bootId : '';
};

/**
 * The baseline step kinds, as the executor of their node runs them.
 * @constant
 * @memberof ClusterLifecycleBaseline
 */
const BASELINE_STEPS = Object.freeze({
  // The download runs before the drain, so the node is out of service for the installation only.
  'package-download': Object.freeze({
    control: false,
    observe: (step, context) => ({ downloaded: fs.existsSync(downloadedOf(step, context)) }),
    apply: (step, context) => {
      logged(context, 'dnf', ['-y', 'upgrade', '--downloadonly', ...packageSpecsOf(step.args)]);
      fs.writeFileSync(downloadedOf(step, context), `${new Date().toISOString()}\n`, { mode: 0o600 });
    },
    verify: () => [],
  }),
  'package-upgrade': Object.freeze({
    control: false,
    // dnf skips a package that is at its target: an installation that stopped midway continues.
    partial: ({ after }, { installed }) => installed.every((key) => after.installed.includes(key)),
    observe: ({ args }, { run }) => ({ installed: installedTargetsOf(run, args.packages) }),
    apply: ({ args }, context) => {
      const { run } = context;
      if (args.mode === 'live') {
        const policy = new Set(rebootPolicyOf(run));
        const reboot = args.packages.filter(({ name }) => policy.has(name));
        if (reboot.length) throw refusal(`a live baseline installs no reboot package: ${reboot.map(keyOf).join(', ')}`);
      }
      logged(context, 'dnf', ['-y', 'upgrade', ...packageSpecsOf(args)]);
      if (args.mode !== 'live') return {};
      const restarted = restartUnitsOf(run).filter((unit) => LIVE_RESTARTS.includes(unit));
      for (const unit of restarted) required(run, 'systemctl', ['restart', unit]);
      return { restarted };
    },
    verify: ({ args }, { run }) => {
      const installed = installedOf(run, args.exclude);
      return Object.entries(args.held)
        .filter(([key, evrs]) => !same(installed[key] ?? [], evrs))
        .map(([key]) => `${key} changed in a ${args.mode} baseline that holds it`);
    },
    report: ({ args }, { run }) => ({
      restartPending: restartUnitsOf(run),
      rebootRequired: run('dnf', ['-q', 'needs-restarting', '-r'], quiet).code === 1,
      mode: args.mode,
    }),
  }),
  'node-reboot': Object.freeze({
    control: false,
    progress: (step, context) => (markedBootOf(step, context) === context.bootId() ? 'waiting' : ''),
    observe: (step, context) => {
      const marked = markedBootOf(step, context);
      return { rebooted: Boolean(marked) && marked !== context.bootId() };
    },
    apply: (step, context) => {
      const problems = rebootReadinessOf(step, context);
      if (problems.length) throw refusal(`${step.node} does not reboot: ${problems.join('; ')}`);
      const marker = markerOf(step, context);
      fs.writeFileSync(marker, `${JSON.stringify({ bootId: context.bootId(), at: new Date().toISOString() })}\n`, {
        flag: 'wx',
        mode: 0o600,
      });
      try {
        required(context.run, 'systemd-run', ['--on-active=10', `--unit=underpost-${step.id}`, 'systemctl', 'reboot']);
      } catch (error) {
        fs.rmSync(marker, { force: true });
        throw error;
      }
    },
    verify: ({ args }, { run }) => {
      const problems = [];
      if (os.hostname() !== args.hostname) problems.push(`the hostname is ${os.hostname()}, not ${args.hostname}`);
      if (os.release() !== args.kernel) problems.push(`the running kernel is ${os.release()}, not ${args.kernel}`);
      return [
        ...problems,
        ...settled(run, () => {
          const late = [];
          const handshakes = lines(run('wg', ['show', args.wireguardInterface, 'latest-handshakes'], quiet).stdout);
          const now = Date.now() / 1000;
          if (!handshakes.some((line) => now - Number(line.split(/\s+/)[1]) < HANDSHAKE_SECONDS))
            late.push(`${args.wireguardInterface} holds no handshake of the last ${HANDSHAKE_SECONDS} seconds`);
          for (const unit of ['crio', 'kubelet']) if (!isActive(run, unit)) late.push(`${unit} is not active`);
          return late;
        }),
      ];
    },
  }),
});

/** The boot id of this boot. */
const bootIdOf = () => fs.readFileSync(BOOT_ID, 'utf8').trim();

export {
  BASELINE_MODES,
  BASELINE_STEPS,
  LIVE_RESTARTS,
  NEEDS_RESTARTING,
  baselineClassesOf,
  baselineFactsOf,
  baselineStageOf,
  bootIdOf,
  rebootPolicyOf,
};
