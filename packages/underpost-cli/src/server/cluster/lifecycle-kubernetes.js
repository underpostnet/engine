/**
 * The Kubernetes upgrade stage of a cluster lifecycle plan. The planner resolves the target once: the newest release
 * that every node can install from the pkgs.k8s.io and CRI-O repositories of its minor, and that the installed Calico
 * is tested with. The path takes one minor at a time. Each hop backs up the control plane, upgrades it with
 * `kubeadm upgrade apply`, then drains, upgrades and returns each node to service, the control plane first and each
 * worker after it, and ends with a health gate. No hop downgrades a component.
 * @module packages/underpost-cli/src/server/cluster/lifecycle-kubernetes.js
 * @namespace ClusterLifecycleKubernetes
 */

import fs from 'node:fs';
import nodePath from 'node:path';
import { kubernetesRepositoriesOf } from '../ops/host-tooling.js';
import { calicoFactsOf, calicoRangeProblem, calicoRangeText, componentProblemsOf } from './lifecycle-calico.js';
import {
  backupStepOf,
  drainBlockersOf,
  drainStepsOf,
  emptyDirLossesOf,
  emptyDirWorkloadsOf,
  strandedOf,
} from './lifecycle-maintenance.js';
import {
  backupFileOf,
  compareVersions,
  imageTagOf,
  isActive,
  kubectl,
  kubectlJson,
  logged,
  minorOf,
  nodeProblemsOf,
  packageVersionsOf,
  quiet,
  required,
  settled,
  steadyProblems,
  stepIdOf,
} from './lifecycle-step.js';

/** The most minor releases one plan moves. */
const MAX_HOPS = 5;
/** The polls of five seconds that the cluster gets to settle after a hop: ten minutes. */
const HEALTH_TRIES = 120;
const KUBERNETES_PACKAGES = Object.freeze(['kubeadm', 'kubelet', 'kubectl']);
const API_SERVER_MANIFEST = '/etc/kubernetes/manifests/kube-apiserver.yaml';
const REPOSITORY_DIRECTORY = '/etc/yum.repos.d';

const nextMinor = (minor) => {
  const [major, value] = minor.split('.').map(Number);
  return `${major}.${value + 1}`;
};
const newest = (versions) => [...versions].sort(compareVersions).at(-1);
const plainVersion = (value) => `${value ?? ''}`.split('-')[0];

/** The versions one repository serves of some packages, by package; null when it serves none. */
const repositoryVersionsOf = (run, { id, baseurl }, names) => {
  const repo = `underpost-${id}`;
  const result = run(
    'dnf',
    [
      '-q',
      'repoquery',
      `--repofrompath=${repo},${baseurl}`,
      `--repo=${repo}`,
      '--qf',
      '%{name} %{version}\\n',
      ...names,
    ],
    quiet,
  );
  if (result.code !== 0) return null;
  const versions = {};
  for (const line of `${result.stdout ?? ''}`.split('\n')) {
    const [name, version] = line.trim().split(' ');
    if (names.includes(name) && version) (versions[name] ??= new Set()).add(version);
  }
  return Object.keys(versions).length
    ? Object.fromEntries(Object.entries(versions).map(([name, set]) => [name, [...set].sort(compareVersions)]))
    : null;
};

/**
 * The Kubernetes facts of this node: the versions each minor release from its own one serves, up to
 * {@link MAX_HOPS} minors on. It reads package metadata only.
 * @param {{run: Function}} params
 * @returns {{packages: object, repositories: Object<string, object>}}
 * @memberof ClusterLifecycleKubernetes
 */
const kubernetesFactsOf = ({ run }) => {
  const packages = Object.fromEntries(
    Object.entries(packageVersionsOf(run, [...KUBERNETES_PACKAGES, 'cri-o'])).map(([name, value]) => [
      name,
      plainVersion(value),
    ]),
  );
  const repositories = {};
  if (!packages.kubelet) return { packages, repositories };
  let minor = minorOf(packages.kubelet);
  for (let hop = 0; hop <= MAX_HOPS; hop += 1, minor = nextMinor(minor)) {
    const sources = kubernetesRepositoriesOf(`v${minor}`);
    const kubernetes = repositoryVersionsOf(run, sources.kubernetes, KUBERNETES_PACKAGES);
    if (!kubernetes) break;
    repositories[minor] = { ...kubernetes, 'cri-o': repositoryVersionsOf(run, sources['cri-o'], ['cri-o'])?.['cri-o'] };
  }
  return { packages, repositories };
};

/**
 * The Kubernetes facts of the control plane: the API server, Calico, CoreDNS and the add-ons that the cluster upgrade
 * keeps, each admission webhook and CSI driver.
 * @param {{run: Function}} params
 * @returns {object}
 * @memberof ClusterLifecycleKubernetes
 */
const kubernetesControlFactsOf = ({ run }) => {
  const coredns = kubectlJson(run, ['-n', 'kube-system', 'get', 'deployment', 'coredns']);
  const names = (kind) => (kubectlJson(run, ['get', kind]).items ?? []).map(({ metadata }) => metadata.name).sort();
  return {
    apiServer: JSON.parse(kubectl(run, ['version', '-o', 'json'])).serverVersion?.gitVersion ?? '',
    calico: calicoFactsOf({ run }),
    coredns: imageTagOf(coredns.spec?.template?.spec?.containers?.[0]?.image),
    webhooks: [...names('validatingwebhookconfigurations'), ...names('mutatingwebhookconfigurations')],
    csiDrivers: names('csidrivers'),
  };
};

/** Why a minor release is out of reach of the cluster; empty when every node and Calico can take it. */
const hopProblemsOf = ({ minor, nodes, calico }) => {
  const problems = [];
  const range = calicoRangeProblem(calico, minor);
  if (range) problems.push(range);
  for (const node of nodes) {
    const served = node.kubernetes?.repositories?.[minor];
    if (!served) problems.push(`pkgs.k8s.io serves ${node.nodeId} no Kubernetes ${minor}`);
    else if (!served['cri-o']?.length) problems.push(`the CRI-O repository serves ${node.nodeId} no CRI-O ${minor}`);
  }
  return problems;
};

/** The newest patch of a minor that every node can install of every package, or empty. */
const sharedPatchOf = (minor, nodes, names) => {
  const lists = nodes.flatMap((node) => names.map((name) => node.kubernetes.repositories[minor]?.[name] ?? []));
  const shared = lists.reduce((all, list) => all.filter((version) => list.includes(version)));
  return newest(shared.filter((version) => minorOf(version) === minor)) ?? '';
};

/**
 * The upgrade path of a cluster: one hop per minor release, each with the exact Kubernetes and CRI-O versions every
 * node installs. `latest` takes the newest reachable release; a version takes that exact release.
 * @param {{target: string, apiServer: string, calico: string, nodes: object[]}} params - `nodes`: the Kubernetes
 *   nodes with their `kubernetes` facts.
 * @returns {{current: string, target: string, hops: Array<{minor: string, version: string, crio: string}>,
 *   blockers: string[], limits: string[]}} `limits`: why no newer release is reachable.
 * @memberof ClusterLifecycleKubernetes
 */
const kubernetesPathOf = ({ target, apiServer, calico, nodes }) => {
  const current = `${apiServer}`.replace(/^v/, '');
  const blockers = [];
  const limits = [];
  if (!/^1\.[0-9]+\.[0-9]+$/.test(current))
    return { current, target: '', hops: [], blockers: ['no API version'], limits: [] };
  if (target !== 'latest' && !/^1\.[0-9]+\.[0-9]+$/.test(`${target}`))
    return {
      current,
      target: '',
      hops: [],
      blockers: ['--upgrade-kubernetes is latest or 1.<minor>.<patch>'],
      limits: [],
    };
  if (target !== 'latest' && compareVersions(target, current) <= 0)
    return {
      current,
      target,
      hops: [],
      blockers: [`${target} is not newer than ${current}: no downgrade`],
      limits: [],
    };
  const hops = [];
  const goal = target === 'latest' ? '' : minorOf(target);
  for (let minor = minorOf(current), steps = 0; steps <= MAX_HOPS; minor = nextMinor(minor), steps += 1) {
    if (goal && compareVersions(minor, goal) > 0) break;
    const problems = hopProblemsOf({ minor, nodes, calico });
    const version = problems.length ? '' : sharedPatchOf(minor, nodes, KUBERNETES_PACKAGES);
    const crio = problems.length ? '' : sharedPatchOf(minor, nodes, ['cri-o']);
    if (!problems.length && !(version && crio))
      problems.push(`no Kubernetes and CRI-O ${minor} release is served to every node`);
    if (problems.length) {
      // The cluster runs its current minor already: only a patch hop of it needs it served.
      if (steps === 0 && goal !== minor) continue;
      (goal ? blockers : limits).push(...problems.map((problem) => `${minor}: ${problem}`));
      break;
    }
    const pinned = goal === minor ? target : version;
    const served = (node) =>
      KUBERNETES_PACKAGES.every((name) => node.kubernetes.repositories[minor][name]?.includes(target));
    if (goal === minor && !nodes.every(served)) {
      blockers.push(`${target} is not served to every node`);
      break;
    }
    if (compareVersions(pinned, current) > 0) hops.push({ minor, version: pinned, crio });
  }
  // kubeadm moves any patch of a minor to the next minor: a patch hop before a minor hop is no step of the path.
  if (hops.length > 1 && hops[0].minor === minorOf(current)) hops.shift();
  if (target === 'latest' && !hops.length && !blockers.length)
    return { current, target: current, hops, blockers, limits };
  return { current, target: hops.at(-1)?.version ?? '', hops, blockers, limits };
};

/**
 * The Kubernetes stage of a plan: each hop of the path with its health gate, and what the plan reports of each
 * component it does not upgrade.
 * @param {{path: object, inventory: object[], control: object, calico: string, pods?: object[], budgets?: object[],
 *   planId: string, deleteEmptyDir?: boolean}} params - `control`: the {@link kubernetesControlFactsOf} facts;
 *   `calico`: the Calico version the path runs with;
 *   `pods`, `budgets`: the maintenance facts of the control plane; `deleteEmptyDir`: each drain may delete the
 *   emptyDir data of the workloads of `pods`.
 * @returns {{stage: object|null, blockers: string[], warnings: string[], interruptions: string[],
 *   components: object[]}}
 * @memberof ClusterLifecycleKubernetes
 */
const kubernetesStageOf = ({
  path,
  inventory,
  control,
  calico,
  pods = [],
  budgets = [],
  planId,
  deleteEmptyDir = false,
}) => {
  const controlNode = inventory.find(({ controlPlane }) => controlPlane);
  const workers = inventory.filter((node) => node !== controlNode);
  const warnings = [];
  for (const node of inventory)
    if (compareVersions(node.kubernetes?.packages?.kubelet ?? '0', path.current) > 0)
      warnings.push(
        `the kubelet ${node.kubernetes.packages.kubelet} of ${node.nodeId} is newer than the API server ` +
          `${path.current}: the first hop upgrades the API server first`,
      );
  for (const name of [...control.webhooks, ...control.csiDrivers.map((driver) => `csi:${driver}`)])
    warnings.push(`${name} has no recorded compatibility: check that it supports ${path.target} before apply`);
  const components = [
    { name: 'kubeadm, kubelet, kubectl', from: path.current, to: path.target, reason: 'pkgs.k8s.io of each minor' },
    {
      name: 'kube-apiserver, controller-manager, scheduler, kube-proxy, CoreDNS, etcd',
      from: path.current,
      to: path.target,
      reason: `kubeadm upgrade apply sets the versions of kubeadm ${path.target}`,
    },
    {
      name: 'cri-o',
      from: controlNode?.kubernetes?.packages?.['cri-o'] ?? '',
      to: path.hops.at(-1)?.crio ?? '',
      reason: 'the CRI-O release of the same minor',
    },
    {
      name: 'calico',
      from: calico,
      to: calico,
      reason: calicoRangeText(calico),
    },
  ];
  if (!path.hops.length || !controlNode) return { stage: null, blockers: [], warnings, interruptions: [], components };
  const steps = [];
  let previous = {
    apiServer: `v${path.current}`,
    nodes: Object.fromEntries(inventory.map((node) => [node.nodeId, { ...node.kubernetes.packages }])),
  };
  for (const hop of path.hops) {
    const prefix = `k8s-${hop.minor.replace('.', '-')}`;
    const nodeStep = (node, worker) => {
      const packages = previous.nodes[node.nodeId];
      const pick = (versions) => ({
        ...(worker ? { kubeadm: versions.kubeadm } : {}),
        kubelet: versions.kubelet,
        kubectl: versions.kubectl,
        'cri-o': versions['cri-o'],
      });
      const target = { kubeadm: hop.version, kubelet: hop.version, kubectl: hop.version, 'cri-o': hop.crio };
      previous.nodes[node.nodeId] = target;
      return {
        id: stepIdOf(`${prefix}-node`, node.nodeId),
        kind: 'kubernetes-node-upgrade',
        node: node.nodeId,
        args: {
          minor: hop.minor,
          version: hop.version,
          crio: hop.crio,
          worker,
          kubernetesNodeName: node.kubernetesNodeName,
        },
        before: pick(packages),
        after: pick(target),
      };
    };
    const around = (node, worker) => {
      const { drain, uncordon } = drainStepsOf({
        prefix,
        control: controlNode.nodeId,
        name: node.kubernetesNodeName,
        emptyDir: deleteEmptyDir ? emptyDirWorkloadsOf(pods) : [],
      });
      return [drain, nodeStep(node, worker), uncordon];
    };
    steps.push(
      backupStepOf({ prefix, control: controlNode.nodeId, kubernetesNodeName: controlNode.kubernetesNodeName }),
      {
        id: `${prefix}-control`,
        kind: 'kubernetes-control-upgrade',
        node: controlNode.nodeId,
        args: { minor: hop.minor, version: hop.version },
        before: { apiServer: previous.apiServer, kubeadm: previous.nodes[controlNode.nodeId].kubeadm },
        after: { apiServer: `v${hop.version}`, kubeadm: hop.version },
      },
    );
    previous.nodes[controlNode.nodeId] = { ...previous.nodes[controlNode.nodeId], kubeadm: hop.version };
    steps.push(...around(controlNode, false));
    for (const worker of workers) steps.push(...around(worker, true));
    steps.push({
      id: `${prefix}-health`,
      kind: 'cluster-health',
      node: controlNode.nodeId,
      args: { version: hop.version, nodes: inventory.map(({ kubernetesNodeName }) => kubernetesNodeName) },
      before: {},
      after: {},
    });
    previous = { ...previous, apiServer: `v${hop.version}` };
  }
  return {
    stage: { id: 'kubernetes', kind: 'kubernetes', from: path.current, to: path.target, planId, steps },
    blockers: inventory.flatMap(({ kubernetesNodeName }) =>
      drainBlockersOf({ pods, budgets, node: kubernetesNodeName, deleteEmptyDir }),
    ),
    warnings,
    interruptions: [
      `kubeadm upgrade apply and then the new kubelet restart the static pods of ${controlNode.nodeId}: the ` +
        'Kubernetes API pauses twice at each hop',
      ...inventory.map(({ nodeId }) => `${nodeId} runs no pods from its drain until it is Ready again at each hop`),
      ...inventory.flatMap(({ kubernetesNodeName }) => strandedOf({ pods, node: kubernetesNodeName })),
      ...(deleteEmptyDir
        ? inventory.flatMap(({ kubernetesNodeName }) => emptyDirLossesOf({ pods, node: kubernetesNodeName }))
        : []),
    ],
    components,
  };
};

/** Writes the Kubernetes and CRI-O repositories of a minor release, each through a staged copy. */
const writeRepositories = (minor, directory) => {
  for (const repository of Object.values(kubernetesRepositoriesOf(`v${minor}`))) {
    const file = nodePath.join(directory, nodePath.basename(repository.path));
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === repository.content) continue;
    fs.writeFileSync(`${file}.underpost.tmp`, repository.content, { mode: 0o644 });
    fs.renameSync(`${file}.underpost.tmp`, file);
  }
};

/** The repository files a hop rewrites, as backups. */
const repositoryBackupsOf = ({ id }, { directory, paths }) =>
  ['kubernetes.repo', 'cri-o.repo']
    .map((name) => nodePath.join(paths.repositoryDirectory, name))
    .filter((file) => fs.existsSync(file))
    .map((file) =>
      backupFileOf({
        directory,
        name: `${id}.${nodePath.basename(file)}`,
        write: (staged) => fs.copyFileSync(file, staged),
      }),
    );

/** True when each observed version is the source or the target of its step: the install of a hop stopped midway. */
const betweenVersions = ({ before, after }, observed) =>
  Object.entries(observed).every(([name, version]) => version === before[name] || version === after[name]);

const versionsOf = (run, names) =>
  Object.fromEntries(Object.entries(packageVersionsOf(run, names)).map(([name, value]) => [name, plainVersion(value)]));

/**
 * The Kubernetes step kinds, as the executor of their node runs them.
 * @constant
 * @memberof ClusterLifecycleKubernetes
 */
const KUBERNETES_STEPS = Object.freeze({
  'kubernetes-control-upgrade': Object.freeze({
    control: true,
    reapply: true,
    partial: betweenVersions,
    observe: (step, { run, paths }) => {
      const manifest = fs.readFileSync(paths.apiServerManifest, 'utf8');
      return {
        apiServer: /image:\s*\S+:(v[0-9.]+)/.exec(manifest)?.[1] ?? '',
        kubeadm: versionsOf(run, ['kubeadm']).kubeadm ?? '',
      };
    },
    backup: repositoryBackupsOf,
    apply: ({ args }, context) => {
      writeRepositories(args.minor, context.paths.repositoryDirectory);
      logged(context, 'dnf', ['-y', 'install', '--disableexcludes=kubernetes', `kubeadm-${args.version}`]);
      logged(context, 'kubeadm', ['upgrade', 'plan', `v${args.version}`]);
      logged(context, 'kubeadm', ['upgrade', 'apply', `v${args.version}`, '--yes']);
    },
    verify: ({ args }, { run }) =>
      settled(run, () => {
        const answer = run('kubectl', ['--kubeconfig', '/etc/kubernetes/admin.conf', 'version', '-o', 'json'], quiet);
        const version = answer.code === 0 ? JSON.parse(`${answer.stdout}`).serverVersion?.gitVersion : '';
        if (version !== `v${args.version}`) return [`the API server answers ${version || 'nothing'}`];
        // kubeadm upgrades kube-proxy last: its image shows that the whole upgrade ran.
        const proxy = kubectlJson(run, ['-n', 'kube-system', 'get', 'daemonset', 'kube-proxy']);
        const tag = imageTagOf(proxy.spec?.template?.spec?.containers?.[0]?.image);
        return tag === `v${args.version}` ? [] : [`kube-proxy is ${tag || 'absent'}: kubeadm upgrade did not end`];
      }),
  }),
  'kubernetes-node-upgrade': Object.freeze({
    control: false,
    reapply: true,
    partial: betweenVersions,
    observe: ({ args }, { run }) => {
      const names = [...(args.worker ? ['kubeadm'] : []), 'kubelet', 'kubectl', 'cri-o'];
      const versions = versionsOf(run, names);
      return Object.fromEntries(names.map((name) => [name, versions[name] ?? '']));
    },
    backup: repositoryBackupsOf,
    apply: ({ args }, context) => {
      const { run } = context;
      writeRepositories(args.minor, context.paths.repositoryDirectory);
      const install = (packages) =>
        logged(context, 'dnf', [
          '-y',
          'install',
          '--disableexcludes=kubernetes',
          '--disableexcludes=cri-o',
          ...packages,
        ]);
      if (args.worker) {
        install([`kubeadm-${args.version}`]);
        logged(context, 'kubeadm', ['upgrade', 'node']);
      }
      install([`kubelet-${args.version}`, `kubectl-${args.version}`, `cri-o-${args.crio}`]);
      required(run, 'systemctl', ['daemon-reload']);
      required(run, 'systemctl', ['restart', 'crio']);
      required(run, 'systemctl', ['restart', 'kubelet']);
    },
    verify: ({ args }, { run }) => {
      const stopped = settled(run, () =>
        ['crio', 'kubelet'].filter((unit) => !isActive(run, unit)).map((unit) => `${unit} is not active`),
      );
      // A worker holds no admin kubeconfig: its uncordon step waits for the Ready node.
      return stopped.length || args.worker ? stopped : steadyProblems(run, args.kubernetesNodeName, args.version);
    },
  }),
  'cluster-health': Object.freeze({
    control: true,
    observe: () => ({}),
    apply: () => {},
    verify: ({ args }, { run }) =>
      settled(
        run,
        () => {
          const problems = [];
          const nodes = kubectlJson(run, ['get', 'nodes']).items ?? [];
          for (const name of args.nodes)
            problems.push(
              ...nodeProblemsOf(
                nodes.find(({ metadata }) => metadata.name === name),
                name,
                args.version,
              ),
            );
          for (const set of kubectlJson(run, ['get', 'daemonsets', '-A']).items ?? []) {
            const { desiredNumberScheduled: desired = 0, numberReady: ready = 0 } = set.status ?? {};
            if (set.metadata.namespace.match(/^(kube-system|calico-system)$/) && ready < desired)
              problems.push(`${set.metadata.namespace}/${set.metadata.name} has ${ready} of ${desired} pods ready`);
          }
          const dns = kubectlJson(run, ['-n', 'kube-system', 'get', 'deployment', 'coredns']).status ?? {};
          if (!dns.replicas || dns.readyReplicas !== dns.replicas) problems.push('CoreDNS is not ready');
          return [...problems, ...componentProblemsOf(run)];
        },
        HEALTH_TRIES,
      ),
  }),
});

/** The paths a Kubernetes step reads and writes. */
const KUBERNETES_PATHS = Object.freeze({
  apiServerManifest: API_SERVER_MANIFEST,
  repositoryDirectory: REPOSITORY_DIRECTORY,
});

export {
  KUBERNETES_PATHS,
  KUBERNETES_STEPS,
  MAX_HOPS,
  kubernetesControlFactsOf,
  kubernetesFactsOf,
  kubernetesPathOf,
  kubernetesStageOf,
};
