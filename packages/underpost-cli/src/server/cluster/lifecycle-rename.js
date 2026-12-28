/**
 * The node rename stage of a cluster lifecycle plan: the control plane takes a new hostname and registers a new
 * Kubernetes node, with the same management address, WireGuard peer, cluster, CA and etcd member. Each reference to
 * the old node is classified by its owner: a workload template is patched; a local or hostPath volume pinned to the
 * node is re-created with the same data path, claim and Retain policy; anything else stops the plan. The old node
 * object is deleted only when no pod, claim or workload depends on it.
 * @module packages/underpost-cli/src/server/cluster/lifecycle-rename.js
 * @namespace ClusterLifecycleRename
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { load } from 'js-yaml';
import {
  backupStepOf,
  drainBlockersOf,
  drainStepsOf,
  emptyDirLossesOf,
  emptyDirWorkloadsOf,
} from './lifecycle-maintenance.js';
import {
  ADMIN_CONF,
  backupFileOf,
  backupOf,
  kubectl,
  kubectlJson,
  quiet,
  readyProblems,
  refusal,
  required,
  same,
  settled,
  steadyProblems,
  stepIdOf,
} from './lifecycle-step.js';

const HOSTNAME_LABEL = 'kubernetes.io/hostname';
/** The labels the kubelet of a node sets itself: a rename copies every other label. */
const KUBELET_LABELS = /^(kubernetes\.io\/(hostname|os|arch)|beta\.kubernetes\.io\/.+)$/;
/** The taint keys the node lifecycle controller owns: a rename copies every other taint. */
const CONTROLLER_TAINTS = /^node\.kubernetes\.io\//;
/** The node annotations kubeadm reads, such as its CRI socket: a rename copies them. */
const KUBEADM_ANNOTATIONS = /^kubeadm\.alpha\.kubernetes\.io\//;
/** The kinds whose pod template a reference lives in, with the path of that template. */
const TEMPLATES = Object.freeze({
  Deployment: '/spec/template/spec',
  StatefulSet: '/spec/template/spec',
  DaemonSet: '/spec/template/spec',
  ReplicaSet: '/spec/template/spec',
  CronJob: '/spec/jobTemplate/spec/template/spec',
  Job: '/spec/template/spec',
  Pod: '/spec',
});
const NODE_NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
const KUBELET_PKI = '/var/lib/kubelet/pki';
const KUBEADM_FLAGS = '/var/lib/kubelet/kubeadm-flags.env';
/** The node name that calico-node writes at its start. The Calico network plugin starts no pod without this file. */
const CALICO_NODE_NAME = '/var/lib/calico/nodename';
/** The node annotations with the addresses that calico-node registers. It stops when another node holds one of them. */
const CALICO_ADDRESSES = Object.freeze(['projectcalico.org/IPv4Address', 'projectcalico.org/IPv6Address']);
const KUBELET_CONF = '/etc/kubernetes/kubelet.conf';
/** The tries each workload gets to be ready on the new node: ten minutes. A StatefulSet starts one pod at a time. */
const RETIRE_TRIES = 120;

const escape = (key) => key.replaceAll('~', '~0').replaceAll('/', '~1');
const pointerOf = (object, pointer) =>
  pointer
    .split('/')
    .slice(1)
    .map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'))
    .reduce((value, part) => (value == null ? undefined : value[part]), object);

/** Each place a pod spec names a node: its JSON pointer under the spec. */
const specReferencesOf = (spec, from) => {
  const found = [];
  if (spec?.nodeName === from) found.push('/nodeName');
  if (spec?.nodeSelector?.[HOSTNAME_LABEL] === from) found.push(`/nodeSelector/${escape(HOSTNAME_LABEL)}`);
  const affinity = spec?.affinity?.nodeAffinity ?? {};
  const terms = [
    ...(affinity.requiredDuringSchedulingIgnoredDuringExecution?.nodeSelectorTerms ?? []).map((term, i) => [
      term,
      `/affinity/nodeAffinity/requiredDuringSchedulingIgnoredDuringExecution/nodeSelectorTerms/${i}`,
    ]),
    ...(affinity.preferredDuringSchedulingIgnoredDuringExecution ?? []).map((entry, i) => [
      entry.preference,
      `/affinity/nodeAffinity/preferredDuringSchedulingIgnoredDuringExecution/${i}/preference`,
    ]),
  ];
  for (const [term, base] of terms)
    for (const [field, key] of [
      ['matchExpressions', HOSTNAME_LABEL],
      ['matchFields', 'metadata.name'],
    ])
      (term?.[field] ?? []).forEach((expression, j) => {
        if (expression.key !== key) return;
        (expression.values ?? []).forEach((value, k) => {
          if (value === from) found.push(`${base}/${field}/${j}/values/${k}`);
        });
      });
  return found;
};

/**
 * Every reference of the workloads of a cluster to a node, classified: `patch` for a template a controller rolls
 * out, `keep` for a finished Job, `block` for a pod without a controller or a running Job, whose template is
 * immutable. A template a controller owns is left to its owner.
 * @param {{items: object[], from: string}} params - `items`: the workload objects of every namespace.
 * @returns {Array<{kind: string, namespace: string, name: string, path: string, value: string, action: string,
 *   reason?: string}>}
 * @memberof ClusterLifecycleRename
 */
const workloadReferencesOf = ({ items, from }) => {
  const references = [];
  for (const item of items) {
    const { kind } = item;
    if (!TEMPLATES[kind]) continue;
    const owned = (item.metadata?.ownerReferences ?? []).some(({ controller }) => controller);
    if (owned) continue;
    const spec = pointerOf(item, TEMPLATES[kind]);
    for (const found of specReferencesOf(spec, from)) {
      const reference = {
        kind,
        namespace: item.metadata?.namespace ?? '',
        name: item.metadata?.name ?? '',
        path: `${TEMPLATES[kind]}${found}`,
        value: from,
        action: 'patch',
      };
      if (kind === 'Pod')
        Object.assign(reference, { action: 'block', reason: `pod ${reference.name} has no controller to move it` });
      else if (kind === 'Job')
        Object.assign(
          reference,
          (item.status?.active ?? 0) > 0 || !(item.status?.succeeded > 0 || item.status?.failed > 0)
            ? { action: 'block', reason: `job ${reference.name} runs: the template of a Job is immutable` }
            : { action: 'keep', reason: 'a finished Job' },
        );
      references.push(reference);
    }
  }
  return references;
};

/** The storage type of a persistent volume. */
const volumeTypeOf = (spec = {}) =>
  spec.local ? 'local' : spec.hostPath ? 'hostPath' : spec.csi ? 'csi' : spec.nfs ? 'nfs' : 'other';

/** The data identity of a persistent volume: what the re-created object must still name. */
const volumeSourceOf = (spec = {}) =>
  spec.local?.path ?? spec.hostPath?.path ?? spec.csi?.volumeHandle ?? spec.nfs?.path ?? '';

/** The node names of the hostname terms of a volume. */
const volumeNodesOf = (pv) =>
  (pv.spec?.nodeAffinity?.required?.nodeSelectorTerms ?? []).flatMap((term) =>
    (term.matchExpressions ?? []).filter(({ key }) => key === HOSTNAME_LABEL).flatMap(({ values = [] }) => values),
  );

const claimOf = (pv) =>
  pv.spec?.claimRef
    ? { namespace: pv.spec.claimRef.namespace, name: pv.spec.claimRef.name, uid: pv.spec.claimRef.uid }
    : null;

/** The SHA-256 of a volume spec without its node affinity, its claim and its reclaim policy. */
const specDigestOf = (spec) => {
  const { nodeAffinity, claimRef, persistentVolumeReclaimPolicy, ...rest } = spec ?? {};
  return crypto.createHash('sha256').update(JSON.stringify(rest)).digest('hex');
};

/**
 * Each persistent volume pinned to a node, classified by its storage adapter: a local or hostPath volume that is
 * Available, or Bound to a claim that names it back and that no pod of another node mounts, is re-created; any other
 * pinned volume stops the plan with its reason.
 * @param {{pvs: object[], pvcs: object[], pods: object[], from: string}} params - `pods`: {@link podSummaryOf}.
 * @returns {Array<object>}
 * @memberof ClusterLifecycleRename
 */
const volumeReferencesOf = ({ pvs, pvcs, pods, from }) =>
  pvs
    .filter((pv) => volumeNodesOf(pv).includes(from))
    .map((pv) => {
      const type = volumeTypeOf(pv.spec);
      const claim = claimOf(pv);
      const entry = {
        name: pv.metadata.name,
        type,
        source: volumeSourceOf(pv.spec),
        phase: pv.status?.phase ?? '',
        reclaimPolicy: pv.spec.persistentVolumeReclaimPolicy ?? '',
        storageClassName: pv.spec.storageClassName ?? '',
        accessModes: pv.spec.accessModes ?? [],
        claim,
        nodes: volumeNodesOf(pv),
        specDigest: specDigestOf(pv.spec),
        action: 'recreate',
      };
      const block = (reason) => Object.assign(entry, { action: 'block', reason });
      if (!['local', 'hostPath'].includes(type))
        return block(`a ${type} volume pinned to ${from} has no rename adapter`);
      if (!entry.source) return block('the volume names no data path');
      if (entry.phase === 'Available') return claim ? block('an Available volume with a claim reference') : entry;
      if (entry.phase !== 'Bound') return block(`the volume is ${entry.phase}: only Available or Bound moves`);
      const pvc = pvcs.find(({ metadata }) => metadata.namespace === claim?.namespace && metadata.name === claim?.name);
      if (!pvc || pvc.metadata.uid !== claim.uid || pvc.spec?.volumeName !== entry.name)
        return block(`the claim ${claim?.namespace}/${claim?.name} does not name ${entry.name} back`);
      const elsewhere = pods.filter(
        (pod) => pod.namespace === claim.namespace && pod.claims.includes(claim.name) && pod.node && pod.node !== from,
      );
      if (elsewhere.length) return block(`${elsewhere[0].namespace}/${elsewhere[0].name} mounts it off ${from}`);
      return entry;
    });

/** The address annotations that Calico holds on a node object; none for an absent node. */
const calicoAddressesOf = (node) => CALICO_ADDRESSES.filter((key) => node?.metadata?.annotations?.[key]);

/**
 * The rename facts of the control plane: the node object, the workload references, the pinned volumes and the
 * endpoint of kubeadm-config. It reads only.
 * @param {{run: Function, from: string}} params
 * @returns {object}
 * @memberof ClusterLifecycleRename
 */
const renameControlFactsOf = ({ run, from }) => {
  const nodeAnswer = run('kubectl', ['--kubeconfig', ADMIN_CONF, 'get', 'node', from, '-o', 'json'], quiet);
  const node = nodeAnswer.code === 0 ? JSON.parse(`${nodeAnswer.stdout}`) : null;
  const items = Object.keys(TEMPLATES).flatMap((kind) =>
    (kubectlJson(run, ['get', kind, '-A']).items ?? []).map((item) => ({ ...item, kind })),
  );
  const pods = items.filter(({ kind }) => kind === 'Pod');
  return {
    kubernetesNode: node
      ? {
          labels: node.metadata.labels ?? {},
          taints: node.spec?.taints ?? [],
          annotations: Object.fromEntries(
            Object.entries(node.metadata.annotations ?? {}).filter(([key]) => KUBEADM_ANNOTATIONS.test(key)),
          ),
          addresses: calicoAddressesOf(node),
        }
      : null,
    references: workloadReferencesOf({ items, from }),
    volumes: volumeReferencesOf({
      pvs: kubectlJson(run, ['get', 'pv']).items ?? [],
      pvcs: kubectlJson(run, ['get', 'pvc', '-A']).items ?? [],
      pods: pods.map((pod) => ({
        namespace: pod.metadata.namespace,
        name: pod.metadata.name,
        node: pod.spec?.nodeName ?? '',
        claims: (pod.spec?.volumes ?? []).flatMap(({ persistentVolumeClaim: c }) => (c ? [c.claimName] : [])),
      })),
      from,
    }),
    kubeadmEndpoint:
      load(
        kubectlJson(run, ['-n', 'kube-system', 'get', 'configmap', 'kubeadm-config']).data?.ClusterConfiguration ?? '',
      )?.controlPlaneEndpoint ?? '',
  };
};

/** The node name of the client certificate of a kubelet, from its certificate store or its kubeconfig. */
const kubeletIdentityOf = ({ kubeletConf, kubeletPki }) => {
  const current = nodePath.join(kubeletPki, 'kubelet-client-current.pem');
  let pem = fs.existsSync(current) ? fs.readFileSync(current, 'utf8') : '';
  if (!pem && fs.existsSync(kubeletConf)) {
    const data = load(fs.readFileSync(kubeletConf, 'utf8'))?.users?.[0]?.user?.['client-certificate-data'];
    pem = data ? Buffer.from(data, 'base64').toString('utf8') : '';
  }
  if (!pem) return '';
  const subject = new crypto.X509Certificate(pem).subject;
  return /CN=system:node:([^\n,]+)/.exec(subject)?.[1] ?? '';
};

/**
 * The rename facts of the node itself: its hostname, its WireGuard public key, the node name of its kubelet, a
 * hostname override of kubeadm and each line of `/etc/hosts` that names the hostname.
 * @param {{run: Function, wireguardInterface: string, paths: object}} params
 * @returns {object}
 * @memberof ClusterLifecycleRename
 */
const renameNodeFactsOf = ({ run, wireguardInterface, paths }) => {
  const hostname = os.hostname();
  const flags = fs.existsSync(paths.kubeadmFlags) ? fs.readFileSync(paths.kubeadmFlags, 'utf8') : '';
  return {
    hostname,
    wireguardKey: `${run('wg', ['show', wireguardInterface, 'public-key'], quiet).stdout ?? ''}`.trim(),
    kubeletNode: kubeletIdentityOf(paths),
    hostnameOverride: /--hostname-override=([^\s"]+)/.exec(flags)?.[1] ?? '',
    hostsLines: (fs.existsSync('/etc/hosts') ? fs.readFileSync('/etc/hosts', 'utf8') : '')
      .split('\n')
      .filter((line) => !line.trim().startsWith('#') && line.split(/\s+/).includes(hostname)).length,
  };
};

/**
 * The rename stage of a plan. It renames one control-plane node: its node document under the new name must exist
 * with the same peer, role and host keys, and the endpoint stage must have no step left.
 * @param {{from: string, to: string, control: object, alias: object|null, endpointSteps: number, desired: string,
 *   pods: object[], budgets: object[], wireguardInterface: string, nodes: string[], planId: string,
 *   deleteEmptyDir?: boolean}} params - `control`: the inventory of the control plane; `alias`: the cluster node
 *   record of the new node document; `deleteEmptyDir`: the drain may delete the emptyDir data of the workloads of
 *   `pods`.
 * @returns {{stage: object|null, blockers: string[], warnings: string[], interruptions: string[],
 *   references: object[], volumes: object[]}}
 * @memberof ClusterLifecycleRename
 */
const renameStageOf = ({
  from,
  to,
  control,
  alias,
  endpointSteps,
  desired,
  pods,
  budgets,
  wireguardInterface,
  nodes,
  planId,
  deleteEmptyDir = false,
}) => {
  const blockers = [];
  const warnings = [];
  const facts = control?.controlPlane?.rename;
  const empty = { stage: null, warnings, interruptions: [], references: [], volumes: [] };
  if (!control || control.kubernetesNodeName !== from)
    return { ...empty, blockers: [`${from} is not the Kubernetes node of the control plane: a rename moves it only`] };
  if (!NODE_NAME.test(to) || to === from) blockers.push(`${to} is no new Kubernetes node name`);
  if (nodes.includes(to)) blockers.push(`Kubernetes node ${to} exists already`);
  if (!alias)
    blockers.push(
      `engine-private/deploy/nodes holds no ${to}.json: run node bin cluster lifecycle prepare ` +
        `--rename-node ${from}=${to}, then send the configuration to the fleet`,
    );
  else {
    if (alias.kubernetesNodeName !== to) blockers.push(`${to}.json names Kubernetes node ${alias.kubernetesNodeName}`);
    if (alias.lifecycle !== 'commissioning')
      blockers.push(`${to}.json is in service before the rename: give it lifecycle commissioning`);
    if (alias.role !== control.role) blockers.push(`${to}.json has role ${alias.role}, not ${control.role}`);
    if (alias.managementHost !== control.managementHost)
      blockers.push(`${to}.json reaches ${alias.managementHost}, not ${control.managementHost}: one peer, one host`);
    if (JSON.stringify(alias.hostKeys) !== JSON.stringify(control.hostKeys))
      blockers.push(`${to}.json pins other SSH host keys than ${control.nodeId}.json`);
  }
  if (endpointSteps) blockers.push('the endpoint stage has steps left: apply it before the rename');
  if (!facts) return { ...empty, blockers: [...blockers, 'the control plane reports no rename facts'] };
  if (facts.kubeadmEndpoint !== desired)
    blockers.push(`kubeadm-config names the endpoint ${facts.kubeadmEndpoint || 'none'}, not ${desired}`);
  const host = facts.host ?? {};
  if (!facts.kubernetesNode) blockers.push(`Kubernetes node ${from} is not registered`);
  else if (!facts.kubernetesNode.addresses?.length)
    blockers.push(`Calico registers no address of ${from}: calico-node must run there before the rename`);
  if (host.hostname !== from) blockers.push(`the hostname of ${control.nodeId} is ${host.hostname}, not ${from}`);
  if (host.kubeletNode !== from) blockers.push(`the kubelet of ${control.nodeId} is ${host.kubeletNode}, not ${from}`);
  if (!host.wireguardKey) blockers.push(`${wireguardInterface} of ${control.nodeId} reports no public key`);
  if (host.hostsLines)
    warnings.push(`/etc/hosts of ${control.nodeId} maps ${from}: the rename leaves /etc/hosts as it is`);
  blockers.push(...drainBlockersOf({ pods, budgets, node: from, deleteEmptyDir }));
  for (const reference of facts.references.filter(({ action }) => action === 'block'))
    blockers.push(`${reference.kind} ${reference.namespace}/${reference.name}: ${reference.reason}`);
  for (const volume of facts.volumes.filter(({ action }) => action === 'block'))
    blockers.push(
      `PersistentVolume ${volume.name} (${volume.type}, ${volume.source || 'no path'}, claim ` +
        `${volume.claim ? `${volume.claim.namespace}/${volume.claim.name}` : 'none'}): ${volume.reason}`,
    );
  const old = control.nodeId;
  const steps = [];
  const { drain } = drainStepsOf({
    prefix: 'rename',
    control: old,
    name: from,
    emptyDir: deleteEmptyDir ? emptyDirWorkloadsOf(pods) : [],
  });
  steps.push(backupStepOf({ prefix: 'rename', control: old, kubernetesNodeName: from }), drain);
  facts.references
    .filter(({ action }) => action === 'patch')
    .forEach((reference, index) =>
      steps.push({
        id: `rename-reference-${index + 1}`,
        kind: 'workload-node-reference',
        node: old,
        args: { kind: reference.kind, namespace: reference.namespace, name: reference.name, path: reference.path },
        before: { value: from },
        after: { value: to },
      }),
    );
  for (const volume of facts.volumes.filter(({ action }) => action === 'recreate')) {
    if (volume.reclaimPolicy !== 'Retain')
      steps.push({
        id: stepIdOf('rename-retain', volume.name),
        kind: 'volume-reclaim-policy',
        node: old,
        args: { name: volume.name },
        before: { policy: volume.reclaimPolicy },
        after: { policy: 'Retain' },
      });
    const pinned = (name) => volume.nodes.map((value) => (value === from ? name : value));
    steps.push({
      id: stepIdOf('rename-volume', volume.name),
      kind: 'volume-node-affinity',
      node: old,
      args: { name: volume.name, from, to, specDigest: volume.specDigest, planId },
      before: { nodes: pinned(from), claim: volume.claim, source: volume.source },
      after: { nodes: pinned(to), claim: volume.claim, source: volume.source },
    });
  }
  steps.push(
    {
      id: 'rename-hostname',
      kind: 'node-hostname',
      node: old,
      args: {
        managementHost: control.managementHost,
        wireguardInterface,
        wireguardKey: host.wireguardKey ?? '',
      },
      before: { hostname: from },
      after: { hostname: to },
    },
    {
      id: 'rename-kubelet',
      kind: 'kubelet-identity',
      node: to,
      args: { from, to, override: host.hostnameOverride === from },
      before: { nodeName: from },
      after: { nodeName: to },
    },
    {
      id: 'rename-network',
      kind: 'node-network-release',
      node: to,
      args: { from, to },
      before: { addresses: facts.kubernetesNode?.addresses ?? [] },
      after: { addresses: [] },
    },
  );
  const labels = Object.fromEntries(
    Object.entries(facts.kubernetesNode?.labels ?? {}).filter(([key]) => !KUBELET_LABELS.test(key)),
  );
  const taints = (facts.kubernetesNode?.taints ?? []).filter(({ key }) => !CONTROLLER_TAINTS.test(key));
  const annotations = facts.kubernetesNode?.annotations ?? {};
  if (Object.keys(labels).length || taints.length || Object.keys(annotations).length)
    steps.push({
      id: 'rename-labels',
      kind: 'node-labels',
      node: to,
      args: { name: to, labels, taints, annotations },
      before: {
        missing: [
          ...Object.keys(labels),
          ...taints.map(({ key, effect }) => `${key}:${effect}`),
          ...Object.keys(annotations).map((key) => `annotation:${key}`),
        ].sort(),
      },
      after: { missing: [] },
    });
  steps.push({
    id: 'rename-retire',
    kind: 'node-retire',
    node: to,
    args: {
      from,
      to,
      workloads: facts.references
        .filter(({ action }) => action === 'patch')
        .map(({ kind, namespace, name }) => ({ kind, namespace, name })),
      claims: facts.volumes.filter(({ claim }) => claim).map(({ claim, name }) => ({ ...claim, volume: name })),
    },
    before: { exists: true },
    after: { exists: false },
  });
  steps.push({
    id: 'rename-health',
    kind: 'cluster-health',
    node: to,
    // A rename changes no version: the health step checks none.
    args: { version: '', nodes: nodes.map((name) => (name === from ? to : name)) },
    before: {},
    after: {},
  });
  return {
    stage: blockers.length ? null : { id: 'rename', kind: 'rename', from, to, planId, steps },
    blockers,
    warnings: [
      ...warnings,
      `Calico keeps its node object and address blocks of ${from} until its controller removes them after the node`,
    ],
    interruptions: [
      ...(deleteEmptyDir ? emptyDirLossesOf({ pods, node: from }) : []),
      `the pods of ${from} stop at the drain; a workload pinned to it runs again when ${to} is Ready`,
      `the kubelet of the control plane restarts as ${to} and restarts its static pods: the API pauses`,
    ],
    references: facts.references,
    volumes: facts.volumes,
  };
};

const volumeOf = (run, name) => {
  const answer = run('kubectl', ['--kubeconfig', ADMIN_CONF, 'get', 'pv', name, '-o', 'json'], quiet);
  return answer.code === 0 ? JSON.parse(`${answer.stdout}`) : null;
};

/** A node object, or null when it does not exist. */
const nodeOf = (run, name) => {
  const text = kubectl(run, ['get', 'node', name, '--ignore-not-found', '-o', 'json']).trim();
  return text ? JSON.parse(text) : null;
};

/** The value of a workload reference, as its step observes it. */
const referenceOf = (run, { kind, namespace, name, path }) => ({
  value: pointerOf(kubectlJson(run, ['-n', namespace, 'get', kind, name]), path) ?? null,
});

/** Why a claim may not move now: a pod of the cluster runs with it. */
const claimInUse = (run, { namespace, name }) =>
  (kubectlJson(run, ['-n', namespace, 'get', 'pods']).items ?? []).filter(
    (pod) =>
      pod.spec?.nodeName &&
      !['Succeeded', 'Failed'].includes(pod.status?.phase) &&
      (pod.spec.volumes ?? []).some(({ persistentVolumeClaim: c }) => c?.claimName === name),
  );

/**
 * The unscheduled pods of a StatefulSet that still name the old node. An ordered StatefulSet waits for such a pod and
 * never updates it.
 */
const waitingPodsOf = (run, { kind, namespace, name, path }, from) =>
  kind === 'StatefulSet'
    ? (kubectlJson(run, ['-n', namespace, 'get', 'pods']).items ?? []).filter(
        (pod) =>
          !pod.spec?.nodeName &&
          (pod.metadata.ownerReferences ?? []).some((owner) => owner.kind === kind && owner.name === name) &&
          pointerOf(pod, path.replace('/spec/template', '')) === from,
      )
    : [];

/** Why a StatefulSet still waits for the old node. */
const waitingProblems = (pods, from) => pods.map(({ metadata }) => `${metadata.name} still waits for ${from}`);

/** The claim UID that releases a volume for the plan that re-creates it. */
const releasedUidOf = (planId) => `released-${planId}`;

/**
 * Writes a kubeconfig of the cluster CA for the new node name, and moves the old kubelet credentials to the backups. It
 * removes the node name that Calico keeps on the host: no new pod gets an address under the old name.
 */
const issueKubeletIdentity = ({ id, args }, { run, directory, paths }) => {
  const configuration = nodePath.join(directory, `${id}.cluster-configuration.yaml`);
  fs.writeFileSync(
    configuration,
    kubectlJson(run, ['-n', 'kube-system', 'get', 'configmap', 'kubeadm-config']).data.ClusterConfiguration,
    { mode: 0o600 },
  );
  const kubeconfig = required(run, 'kubeadm', [
    'kubeconfig',
    'user',
    `--config=${configuration}`,
    `--client-name=system:node:${args.to}`,
    '--org=system:nodes',
  ]);
  if (!load(kubeconfig)?.users?.[0]?.user?.['client-certificate-data'])
    throw refusal('kubeadm kubeconfig user wrote no client certificate');
  required(run, 'systemctl', ['stop', 'kubelet']);
  const held = nodePath.join(directory, `${id}.pki`);
  fs.mkdirSync(held, { recursive: true, mode: 0o700 });
  for (const file of fs.readdirSync(paths.kubeletPki))
    if (/^kubelet(-client-.+)?\.(pem|crt|key)$/.test(file))
      fs.renameSync(nodePath.join(paths.kubeletPki, file), nodePath.join(held, file));
  fs.rmSync(paths.calicoNodeName, { force: true });
  fs.writeFileSync(`${paths.kubeletConf}.underpost.tmp`, kubeconfig, { mode: 0o600 });
  fs.renameSync(`${paths.kubeletConf}.underpost.tmp`, paths.kubeletConf);
};

/**
 * The rename step kinds, as the executor of the control plane runs them.
 * @constant
 * @memberof ClusterLifecycleRename
 */
const RENAME_STEPS = Object.freeze({
  'workload-node-reference': Object.freeze({
    control: true,
    reapply: true,
    observe: ({ args }, { run }) => referenceOf(run, args),
    backup: ({ id, args }, { run, directory }) => [
      backupOf({
        directory,
        name: `${id}.json`,
        data: kubectl(run, ['-n', args.namespace, 'get', args.kind, args.name, '-o', 'json']),
      }),
    ],
    apply: ({ args, before, after }, { run }) => {
      const patch = [
        { op: 'test', path: args.path, value: before.value },
        { op: 'replace', path: args.path, value: after.value },
      ];
      if (!same(referenceOf(run, args), after))
        kubectl(run, ['-n', args.namespace, 'patch', args.kind, args.name, '--type=json', '-p', JSON.stringify(patch)]);
      settled(run, () => {
        const pods = waitingPodsOf(run, args, before.value);
        for (const { metadata } of pods)
          kubectl(run, ['-n', args.namespace, 'delete', 'pod', metadata.name, '--ignore-not-found', '--timeout=60s']);
        return waitingProblems(pods, before.value);
      });
    },
    verify: ({ args, before }, { run }) => waitingProblems(waitingPodsOf(run, args, before.value), before.value),
  }),
  'volume-reclaim-policy': Object.freeze({
    control: true,
    observe: ({ args }, { run }) => ({ policy: volumeOf(run, args.name)?.spec?.persistentVolumeReclaimPolicy ?? '' }),
    apply: ({ args, before, after }, { run }) => {
      const path = '/spec/persistentVolumeReclaimPolicy';
      const patch = [
        { op: 'test', path, value: before.policy },
        { op: 'replace', path, value: after.policy },
      ];
      kubectl(run, ['patch', 'pv', args.name, '--type=json', '-p', JSON.stringify(patch)]);
    },
    verify: () => [],
  }),
  'volume-node-affinity': Object.freeze({
    control: true,
    observe: ({ args }, { run }) => {
      const pv = volumeOf(run, args.name);
      return pv ? { nodes: volumeNodesOf(pv), claim: claimOf(pv), source: volumeSourceOf(pv.spec) } : { absent: true };
    },
    // The change releases the volume, deletes its object and creates it again: each state between is its own.
    partial: ({ args, before }, observed) =>
      observed.absent === true ||
      (observed.claim?.uid === releasedUidOf(args.planId) &&
        same({ ...observed, claim: { ...observed.claim, uid: before.claim?.uid } }, before)),
    backup: ({ id, args }, { run, directory }) => [
      backupOf({ directory, name: `${id}.json`, data: JSON.stringify(volumeOf(run, args.name), null, 2) }),
    ],
    apply: ({ id, args, before }, { run, directory }) => {
      const pv = JSON.parse(fs.readFileSync(nodePath.join(directory, `${id}.json`), 'utf8'));
      if (specDigestOf(pv.spec) !== args.specDigest) throw refusal(`${args.name} changed since the plan`);
      if (pv.spec.persistentVolumeReclaimPolicy !== 'Retain') throw refusal(`${args.name} is not Retain`);
      const live = volumeOf(run, args.name);
      if (live && before.claim) {
        const users = claimInUse(run, before.claim);
        if (users.length) throw refusal(`${users[0].metadata.name} still runs with ${before.claim.name}`);
        // A claim reference of another UID releases the volume: Retain keeps its data and pv-protection lets it go.
        const path = '/spec/claimRef/uid';
        const patch = [
          { op: 'test', path, value: before.claim.uid },
          { op: 'replace', path, value: releasedUidOf(args.planId) },
        ];
        if (live.spec.claimRef?.uid === before.claim.uid)
          kubectl(run, ['patch', 'pv', args.name, '--type=json', '-p', JSON.stringify(patch)]);
        const released = settled(run, () =>
          volumeOf(run, args.name)?.status?.phase === 'Released' ? [] : [`${args.name} is not Released`],
        );
        if (released.length) throw refusal(released[0]);
      }
      if (live) kubectl(run, ['delete', 'pv', args.name, '--wait=true', '--timeout=120s']);
      const { metadata, spec } = pv;
      const terms = spec.nodeAffinity.required.nodeSelectorTerms.map((term) => ({
        ...term,
        matchExpressions: (term.matchExpressions ?? []).map((expression) =>
          expression.key === HOSTNAME_LABEL
            ? { ...expression, values: expression.values.map((value) => (value === args.from ? args.to : value)) }
            : expression,
        ),
      }));
      const created = {
        apiVersion: 'v1',
        kind: 'PersistentVolume',
        metadata: { name: metadata.name, labels: metadata.labels ?? {}, annotations: metadata.annotations ?? {} },
        spec: {
          ...spec,
          persistentVolumeReclaimPolicy: 'Retain',
          nodeAffinity: { required: { nodeSelectorTerms: terms } },
          ...(before.claim
            ? {
                claimRef: {
                  apiVersion: 'v1',
                  kind: 'PersistentVolumeClaim',
                  namespace: before.claim.namespace,
                  name: before.claim.name,
                  uid: before.claim.uid,
                },
              }
            : {}),
        },
      };
      if (!before.claim) delete created.spec.claimRef;
      kubectl(run, ['create', '-f', '-'], { input: JSON.stringify(created) });
    },
    verify: ({ args, after }, { run }) =>
      after.claim
        ? settled(run, () => {
            const pvc = kubectlJson(run, ['-n', after.claim.namespace, 'get', 'pvc', after.claim.name]);
            return pvc.status?.phase === 'Bound' && pvc.spec?.volumeName === args.name
              ? []
              : [`${after.claim.namespace}/${after.claim.name} is not Bound to ${args.name}`];
          })
        : [],
  }),
  'node-hostname': Object.freeze({
    control: false,
    // A node takes its id from its hostname: a resume after the change finds the new id.
    successor: ({ after }) => after.hostname,
    observe: () => ({ hostname: os.hostname() }),
    apply: ({ after }, { run }) => required(run, 'hostnamectl', ['set-hostname', after.hostname]),
    verify: ({ args }, { run }) => {
      const problems = [];
      const addresses = JSON.parse(`${run('ip', ['-j', '-4', 'addr', 'show'], quiet).stdout || '[]'}`).flatMap(
        ({ addr_info: info = [] }) => info.map(({ local }) => local),
      );
      if (!addresses.includes(args.managementHost)) problems.push(`no interface holds ${args.managementHost}`);
      const key = `${run('wg', ['show', args.wireguardInterface, 'public-key'], quiet).stdout ?? ''}`.trim();
      if (key !== args.wireguardKey) problems.push(`the WireGuard key of ${args.wireguardInterface} changed`);
      return problems;
    },
  }),
  'kubelet-identity': Object.freeze({
    control: true,
    reapply: true,
    partial: (step, observed) => observed.nodeName === '',
    observe: (step, { paths }) => ({ nodeName: kubeletIdentityOf(paths) }),
    backup: ({ id }, { run, directory, paths }) => [
      backupFileOf({
        directory,
        name: `${id}.tgz`,
        write: (staged) => {
          const files = [paths.kubeletConf, paths.kubeletPki, paths.kubeadmFlags].filter((file) => fs.existsSync(file));
          required(run, 'tar', ['-czf', staged, ...files]);
        },
      }),
    ],
    apply: (step, context) => {
      const { args } = step;
      const { run, paths } = context;
      if (kubeletIdentityOf(paths) !== args.to) issueKubeletIdentity(step, context);
      if (args.override && fs.existsSync(paths.kubeadmFlags))
        fs.writeFileSync(
          paths.kubeadmFlags,
          fs
            .readFileSync(paths.kubeadmFlags, 'utf8')
            .replace(`--hostname-override=${args.from}`, `--hostname-override=${args.to}`),
        );
      required(run, 'systemctl', ['restart', 'kubelet']);
    },
    verify: ({ args }, { run }) => steadyProblems(run, args.to),
  }),
  // The old calico-node stops with the old kubelet identity, but its node object keeps the address of this host.
  'node-network-release': Object.freeze({
    control: true,
    idempotent: true,
    observe: ({ args }, { run }) => ({ addresses: calicoAddressesOf(nodeOf(run, args.from)) }),
    backup: ({ id, args }, { run, directory }) => [
      backupOf({ directory, name: `${id}.json`, data: JSON.stringify(nodeOf(run, args.from), null, 2) }),
    ],
    apply: ({ args }, { run }) =>
      kubectl(run, ['annotate', 'node', args.from, ...CALICO_ADDRESSES.map((key) => `${key}-`)]),
    verify: ({ args }, { run }) =>
      settled(
        run,
        () => [
          ...(calicoAddressesOf(nodeOf(run, args.from)).length ? [`${args.from} holds a Calico address again`] : []),
          ...(calicoAddressesOf(nodeOf(run, args.to)).length ? [] : [`calico-node does not run on ${args.to}`]),
        ],
        60,
      ),
  }),
  'node-labels': Object.freeze({
    control: true,
    idempotent: true,
    observe: ({ args }, { run }) => {
      const node = kubectlJson(run, ['get', 'node', args.name]);
      const labels = node.metadata.labels ?? {};
      const taints = node.spec?.taints ?? [];
      const annotations = node.metadata.annotations ?? {};
      return {
        missing: [
          ...Object.entries(args.labels)
            .filter(([key, value]) => labels[key] !== value)
            .map(([key]) => key),
          ...args.taints
            .filter((taint) => !taints.some(({ key, effect }) => key === taint.key && effect === taint.effect))
            .map(({ key, effect }) => `${key}:${effect}`),
          ...Object.entries(args.annotations ?? {})
            .filter(([key, value]) => annotations[key] !== value)
            .map(([key]) => `annotation:${key}`),
        ].sort(),
      };
    },
    apply: ({ args }, { run }) => {
      const labels = Object.entries(args.labels).map(([key, value]) => `${key}=${value}`);
      if (labels.length) kubectl(run, ['label', 'node', args.name, '--overwrite', ...labels]);
      const annotations = Object.entries(args.annotations ?? {}).map(([key, value]) => `${key}=${value}`);
      if (annotations.length) kubectl(run, ['annotate', 'node', args.name, '--overwrite', ...annotations]);
      for (const { key, value, effect } of args.taints)
        run(
          'kubectl',
          ['--kubeconfig', ADMIN_CONF, 'taint', 'node', args.name, `${key}${value ? `=${value}` : ''}:${effect}`],
          quiet,
        );
    },
    verify: () => [],
  }),
  'node-retire': Object.freeze({
    control: true,
    observe: ({ args }, { run }) => ({
      exists: run('kubectl', ['--kubeconfig', ADMIN_CONF, 'get', 'node', args.from], quiet).code === 0,
    }),
    backup: ({ id, args }, { run, directory }) => [
      backupOf({ directory, name: `${id}.json`, data: kubectl(run, ['get', 'node', args.from, '-o', 'json']) }),
    ],
    apply: ({ args }, { run }) => {
      const problems = settled(
        run,
        () => {
          const left = (
            kubectlJson(run, ['get', 'pods', '-A', '--field-selector', `spec.nodeName=${args.from}`]).items ?? []
          ).filter(
            (pod) =>
              !['Succeeded', 'Failed'].includes(pod.status?.phase) &&
              !Object.hasOwn(pod.metadata.annotations ?? {}, 'kubernetes.io/config.mirror') &&
              !(pod.metadata.ownerReferences ?? []).some(({ kind }) => kind === 'DaemonSet'),
          );
          const waiting = args.workloads.filter(({ kind, namespace, name }) => {
            const { spec, status = {} } = kubectlJson(run, ['-n', namespace, 'get', kind, name]);
            return kind === 'DaemonSet'
              ? (status.numberReady ?? 0) < (status.desiredNumberScheduled ?? 0)
              : kind === 'CronJob'
                ? false
                : (status.readyReplicas ?? 0) < spec.replicas;
          });
          const unbound = args.claims.filter(({ namespace, name, volume }) => {
            const pvc = kubectlJson(run, ['-n', namespace, 'get', 'pvc', name]);
            return pvc.status?.phase !== 'Bound' || pvc.spec?.volumeName !== volume;
          });
          return [
            ...left.map((pod) => `${pod.metadata.namespace}/${pod.metadata.name} is still on ${args.from}`),
            ...waiting.map(({ kind, namespace, name }) => `${kind} ${namespace}/${name} is not ready on ${args.to}`),
            ...unbound.map(({ namespace, name }) => `${namespace}/${name} is not Bound`),
          ];
        },
        RETIRE_TRIES,
      );
      if (problems.length) throw refusal(`${args.from} stays: ${problems.join('; ')}`);
      kubectl(run, ['delete', 'node', args.from]);
    },
    verify: ({ args }, { run }) => readyProblems(run, args.to),
  }),
});

/** The paths a rename step reads and writes. */
const RENAME_PATHS = Object.freeze({
  kubeletConf: KUBELET_CONF,
  kubeletPki: KUBELET_PKI,
  kubeadmFlags: KUBEADM_FLAGS,
  calicoNodeName: CALICO_NODE_NAME,
});

export {
  RENAME_PATHS,
  RENAME_STEPS,
  kubeletIdentityOf,
  renameControlFactsOf,
  renameNodeFactsOf,
  renameStageOf,
  specReferencesOf,
  volumeReferencesOf,
  workloadReferencesOf,
};
