/**
 * The maintenance steps every lifecycle stage shares, each run by the executor of the control plane with its admin
 * kubeconfig: a verified backup of the control plane, the drain of a Kubernetes node and its return to service. A
 * drain never forces: it keeps each PodDisruptionBudget, and a pod without a controller stops it. It deletes the
 * emptyDir data only of the workloads that the signed plan names.
 * @module packages/underpost-cli/src/server/cluster/lifecycle-maintenance.js
 * @namespace ClusterLifecycleMaintenance
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import nodePath from 'node:path';
import {
  ADMIN_CONF,
  kubectl,
  kubectlJson,
  logged,
  readyProblems,
  refusal,
  required,
  stepIdOf,
} from './lifecycle-step.js';

const DRAIN_TIMEOUT = '900s';
const ETCD_PKI = '/etc/kubernetes/pki/etcd';
/** What the backup of a control plane holds beside its etcd snapshot, relative to `/`. */
const CONTROL_FILES = Object.freeze([
  'etc/kubernetes',
  'var/lib/kubelet/config.yaml',
  'var/lib/kubelet/kubeadm-flags.env',
]);
const BACKUP_MANIFEST = 'manifest.json';
const CORDON_TAINT = 'node.kubernetes.io/unschedulable';

const sha256Of = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

const controllerOf = (pod) => (pod.metadata?.ownerReferences ?? []).find(({ controller }) => controller);

/** True when a pod tolerates a taint. */
const tolerates = (pod, taint) =>
  (pod.spec?.tolerations ?? []).some(
    ({ key, operator = 'Equal', value = '', effect }) =>
      (!effect || effect === taint.effect) &&
      (operator === 'Exists' ? !key || key === taint.key : key === taint.key && value === (taint.value ?? '')),
  );

/** The summary of a pod that the maintenance planners read. */
const podSummaryOf = (pod) => ({
  namespace: pod.metadata?.namespace ?? '',
  name: pod.metadata?.name ?? '',
  node: pod.spec?.nodeName ?? '',
  phase: pod.status?.phase ?? '',
  owner: controllerOf(pod)?.kind ?? '',
  ownerName: controllerOf(pod)?.name ?? '',
  mirror: Object.hasOwn(pod.metadata?.annotations ?? {}, 'kubernetes.io/config.mirror'),
  emptyDirs: (pod.spec?.volumes ?? []).filter(({ emptyDir }) => emptyDir).map(({ name }) => name),
  claims: (pod.spec?.volumes ?? []).flatMap(({ persistentVolumeClaim }) =>
    persistentVolumeClaim ? [persistentVolumeClaim.claimName] : [],
  ),
  labels: pod.metadata?.labels ?? {},
  toleratesCordon: tolerates(pod, { key: CORDON_TAINT, effect: 'NoSchedule' }),
});

/** The summary of a PodDisruptionBudget. */
const budgetSummaryOf = (budget) => ({
  namespace: budget.metadata?.namespace ?? '',
  name: budget.metadata?.name ?? '',
  selector: budget.spec?.selector ?? {},
  disruptionsAllowed: Number(budget.status?.disruptionsAllowed ?? 0),
});

/** The pods a drain moves: every pod but a DaemonSet pod, a static pod and a finished pod. */
const evictableOf = (pods) =>
  pods.filter(
    ({ phase, mirror, owner }) => phase !== 'Succeeded' && phase !== 'Failed' && !mirror && owner !== 'DaemonSet',
  );

/** True when a label selector selects a label set. */
const selects = (selector = {}, labels = {}) =>
  Object.entries(selector.matchLabels ?? {}).every(([key, value]) => labels[key] === value) &&
  (selector.matchExpressions ?? []).every(({ key, operator, values = [] }) => {
    const has = Object.hasOwn(labels, key);
    return {
      In: has && values.includes(labels[key]),
      NotIn: !has || !values.includes(labels[key]),
      Exists: has,
      DoesNotExist: !has,
    }[operator];
  });

/**
 * The Kubernetes nodes a pod can run on: its node selector, its required node affinity, its volumes and its
 * tolerations accept them. A cordon does not count, because a plan ends it.
 * @param {object} pod - A pod object.
 * @param {object[]} nodes - Node objects.
 * @param {object[]} [volumes] - PersistentVolume objects.
 * @returns {string[]}
 * @memberof ClusterLifecycleMaintenance
 */
const hostsOf = (pod, nodes, volumes = []) => {
  const claims = (pod.spec?.volumes ?? []).map(({ persistentVolumeClaim }) => persistentVolumeClaim?.claimName);
  const required = [
    pod.spec?.affinity?.nodeAffinity?.requiredDuringSchedulingIgnoredDuringExecution,
    ...volumes
      .filter(
        ({ spec }) => spec?.claimRef?.namespace === pod.metadata?.namespace && claims.includes(spec.claimRef.name),
      )
      .map(({ spec }) => spec.nodeAffinity?.required),
  ].flatMap((selector) => (selector?.nodeSelectorTerms ? [selector.nodeSelectorTerms] : []));
  return nodes
    .filter(({ metadata = {}, spec = {} }) => {
      const labels = metadata.labels ?? {};
      return (
        selects({ matchLabels: pod.spec?.nodeSelector }, labels) &&
        required.every((terms) =>
          terms.some(
            ({ matchExpressions, matchFields }) =>
              selects({ matchExpressions }, labels) &&
              selects({ matchExpressions: matchFields }, { 'metadata.name': metadata.name }),
          ),
        ) &&
        (spec.taints ?? [])
          .filter(({ key, effect }) => key !== CORDON_TAINT && effect !== 'PreferNoSchedule')
          .every((taint) => tolerates(pod, taint))
      );
    })
    .map(({ metadata }) => metadata.name);
};

/**
 * The outage a drain of a node causes: the workloads that no other node accepts. A pod that waits for the node counts.
 * @param {{pods: object[], node: string}} params - `pods`: {@link podSummaryOf} summaries with their {@link hostsOf}.
 * @returns {string[]} One line, or none.
 * @memberof ClusterLifecycleMaintenance
 */
const strandedOf = ({ pods, node }) => {
  const names = evictableOf(pods)
    .filter((pod) => [node, ''].includes(pod.node) && pod.hosts?.length === 1 && pod.hosts[0] === node)
    .map(({ namespace, name, ownerName }) => `${namespace}/${ownerName || name}`);
  return names.length
    ? [
        `OUTAGE: no other node accepts ${[...new Set(names)].join(', ')}: down from the drain of ${node} until it is Ready`,
      ]
    : [];
};

/** The pods whose emptyDir data a drain deletes. A pod without a controller stops the drain instead. */
const emptyDirPodsOf = (pods) => evictableOf(pods).filter(({ owner, emptyDirs }) => owner && emptyDirs.length);

/**
 * The workloads with emptyDir data, as `<namespace>/<controller kind>/<controller name>`. A plan names workloads, not
 * pods: a drained pod comes back with another name, maybe on the next node of the plan.
 * @param {object[]} pods - {@link podSummaryOf} summaries.
 * @returns {string[]}
 * @memberof ClusterLifecycleMaintenance
 */
const emptyDirWorkloadsOf = (pods) =>
  [
    ...new Set(emptyDirPodsOf(pods).map(({ namespace, owner, ownerName }) => `${namespace}/${owner}/${ownerName}`)),
  ].sort();

/**
 * What a drain of a node deletes when the plan accepts the loss of emptyDir data: one line per pod and its volumes.
 * @param {{pods: object[], node: string}} params - `pods`: {@link podSummaryOf} summaries.
 * @returns {string[]}
 * @memberof ClusterLifecycleMaintenance
 */
const emptyDirLossesOf = ({ pods, node }) =>
  emptyDirPodsOf(pods.filter((pod) => pod.node === node)).map(
    ({ namespace, name, emptyDirs }) =>
      `the drain of ${node} deletes the emptyDir data of ${namespace}/${name} (${emptyDirs.join(', ')})`,
  );

/**
 * Why a drain of a node would stop: a pod without a controller, a pod with emptyDir data, or a disruption budget
 * that allows no eviction of a pod of the node.
 * @param {{pods: object[], budgets: object[], node: string, deleteEmptyDir?: boolean}} params - {@link podSummaryOf}
 *   and {@link budgetSummaryOf} summaries; `deleteEmptyDir`: the operator accepts the loss of emptyDir data.
 * @returns {string[]}
 * @memberof ClusterLifecycleMaintenance
 */
const drainBlockersOf = ({ pods, budgets, node, deleteEmptyDir = false }) => {
  const moved = evictableOf(pods.filter((pod) => pod.node === node));
  return [
    ...moved
      .filter(({ owner }) => !owner)
      .map(({ namespace, name }) => `${namespace}/${name} on ${node} has no controller: a drain does not force it`),
    ...(deleteEmptyDir ? [] : emptyDirPodsOf(moved)).map(
      ({ namespace, name, emptyDirs }) =>
        `${namespace}/${name} on ${node} keeps emptyDir data (${emptyDirs.join(', ')}): only --delete-emptydir-data ` +
        'lets a drain delete it',
    ),
    ...budgets
      .filter(({ disruptionsAllowed }) => disruptionsAllowed < 1)
      .flatMap((budget) =>
        moved
          .filter((pod) => pod.namespace === budget.namespace && selects(budget.selector, pod.labels))
          .map(
            (pod) =>
              `PodDisruptionBudget ${budget.namespace}/${budget.name} allows no eviction of ${pod.namespace}/` +
              `${pod.name} on ${node}`,
          ),
      ),
  ];
};

/**
 * The steps that drain a node and return it to service, both run by the control plane. `emptyDir` names the
 * workloads whose emptyDir data the drain may delete ({@link emptyDirWorkloadsOf}).
 */
const drainStepsOf = ({ prefix, control, name, emptyDir = [] }) => ({
  drain: {
    id: stepIdOf(`${prefix}-drain`, name),
    kind: 'node-drain',
    node: control,
    args: { kubernetesNodeName: name, ...(emptyDir.length ? { emptyDir } : {}) },
    before: { cordoned: false },
    after: { cordoned: true },
  },
  uncordon: {
    id: stepIdOf(`${prefix}-uncordon`, name),
    kind: 'node-uncordon',
    node: control,
    args: { kubernetesNodeName: name },
    before: { cordoned: true },
    after: { cordoned: false },
  },
});

/** The control-plane backup step of a stage. */
const backupStepOf = ({ prefix, control, kubernetesNodeName }) => ({
  id: `${prefix}-backup`,
  kind: 'control-backup',
  node: control,
  args: { etcdPod: `etcd-${kubernetesNodeName}` },
  before: { backup: 'none' },
  after: { backup: 'verified' },
});

/** True when a backup directory holds its manifest and every file of it reads back with its digest. */
const backupVerified = (target) => {
  const manifest = nodePath.join(target, BACKUP_MANIFEST);
  if (!fs.existsSync(manifest)) return false;
  try {
    return JSON.parse(fs.readFileSync(manifest, 'utf8')).files.every(
      ({ name, sha256 }) => sha256Of(nodePath.join(target, name)) === sha256,
    );
  } catch {
    return false;
  }
};

const cordonedOf = ({ args }, { run }) => ({
  cordoned: kubectlJson(run, ['get', 'node', args.kubernetesNodeName]).spec?.unschedulable === true,
});

const podsOn = (run, name) =>
  (kubectlJson(run, ['get', 'pods', '-A', '--field-selector', `spec.nodeName=${name}`]).items ?? []).map(podSummaryOf);

/**
 * The maintenance step kinds, as the executor of the control plane runs them.
 * @constant
 * @memberof ClusterLifecycleMaintenance
 */
const MAINTENANCE_STEPS = Object.freeze({
  'control-backup': Object.freeze({
    control: true,
    observe: ({ id }, { directory }) => ({
      backup: backupVerified(nodePath.join(directory, id)) ? 'verified' : 'none',
    }),
    apply: ({ id, args }, { run, directory }) => {
      const target = nodePath.join(directory, id);
      fs.rmSync(target, { recursive: true, force: true });
      fs.mkdirSync(target, { mode: 0o700 });
      const pod = JSON.parse(kubectl(run, ['-n', 'kube-system', 'get', 'pod', args.etcdPod, '-o', 'json']));
      const command = pod.spec.containers[0].command ?? [];
      const dataDir = command.find((flag) => flag.startsWith('--data-dir='))?.slice(11) ?? '/var/lib/etcd';
      const name = `underpost-${id}.db`;
      const exec = (...argv) => kubectl(run, ['-n', 'kube-system', 'exec', args.etcdPod, '--', ...argv]);
      exec(
        'etcdctl',
        '--endpoints=https://127.0.0.1:2379',
        `--cacert=${ETCD_PKI}/ca.crt`,
        `--cert=${ETCD_PKI}/healthcheck-client.crt`,
        `--key=${ETCD_PKI}/healthcheck-client.key`,
        'snapshot',
        'save',
        `${dataDir}/${name}`,
      );
      const status = JSON.parse(exec('etcdutl', 'snapshot', 'status', `${dataDir}/${name}`, '--write-out=json'));
      if (!(status.totalKey > 0)) throw refusal(`the etcd snapshot ${name} holds no key`);
      fs.copyFileSync(nodePath.join(dataDir, name), nodePath.join(target, 'etcd.db'));
      fs.rmSync(nodePath.join(dataDir, name), { force: true });
      const files = CONTROL_FILES.filter((file) => fs.existsSync(`/${file}`));
      required(run, 'tar', ['-C', '/', '-czf', nodePath.join(target, 'control-plane.tgz'), ...files]);
      required(run, 'tar', ['-tzf', nodePath.join(target, 'control-plane.tgz')]);
      const manifest = {
        etcd: { revision: status.revision, totalKey: status.totalKey },
        files: ['etcd.db', 'control-plane.tgz'].map((file) => ({
          name: file,
          sha256: sha256Of(nodePath.join(target, file)),
        })),
      };
      fs.writeFileSync(nodePath.join(target, BACKUP_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, {
        mode: 0o600,
      });
    },
    verify: () => [],
  }),
  'node-drain': Object.freeze({
    control: true,
    reapply: true,
    observe: cordonedOf,
    apply: ({ args: { kubernetesNodeName: name, emptyDir = [] } }, context) => {
      const { run } = context;
      if (emptyDir.length) {
        // A cordoned node takes no new pod between the check and the drain.
        kubectl(run, ['cordon', name]);
        const unsigned = emptyDirWorkloadsOf(podsOn(run, name)).filter((workload) => !emptyDir.includes(workload));
        if (unsigned.length)
          throw refusal(
            `the signed plan does not name the emptyDir data of ${unsigned.join(', ')} on ${name}: no pod moved, ` +
              `${name} stays cordoned: plan again`,
          );
      }
      const consent = emptyDir.length ? ['--delete-emptydir-data'] : [];
      logged(context, 'kubectl', [
        '--kubeconfig',
        ADMIN_CONF,
        'drain',
        name,
        '--ignore-daemonsets',
        ...consent,
        `--timeout=${DRAIN_TIMEOUT}`,
      ]);
    },
    verify: ({ args }, { run }) => {
      // The drain evicts a pod that tolerates the cordon, and its controller can place the next one here again.
      const left = evictableOf(podsOn(run, args.kubernetesNodeName)).filter((pod) => !pod.toleratesCordon);
      return left.length
        ? [`${left.length} pods stay on ${args.kubernetesNodeName}: ${left.map((p) => p.name).join(', ')}`]
        : [];
    },
  }),
  'node-uncordon': Object.freeze({
    control: true,
    observe: cordonedOf,
    apply: ({ args }, { run }) => kubectl(run, ['uncordon', args.kubernetesNodeName]),
    verify: ({ args }, { run }) => readyProblems(run, args.kubernetesNodeName, 60),
  }),
});

export {
  BACKUP_MANIFEST,
  MAINTENANCE_STEPS,
  backupStepOf,
  backupVerified,
  budgetSummaryOf,
  drainBlockersOf,
  drainStepsOf,
  emptyDirLossesOf,
  emptyDirWorkloadsOf,
  evictableOf,
  hostsOf,
  podSummaryOf,
  selects,
  strandedOf,
};
