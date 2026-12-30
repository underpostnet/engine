/**
 * The endpoint stage of a cluster lifecycle plan. It moves the API server endpoint of a kubeadm cluster to the
 * management address of its control plane: the kubeadm configuration, the discovery kubeconfig of `cluster-info`, the
 * kubeconfig of kube-proxy and the kubelet kubeconfig of each other node. A loopback kubeconfig of a control-plane
 * component stays: it reaches its own API server. No certificate, credential or etcd member changes.
 * @module packages/underpost-cli/src/server/cluster/lifecycle-endpoint.js
 * @namespace ClusterLifecycleEndpoint
 */

import fs from 'node:fs';
import { isIP } from 'node:net';
import { load } from 'js-yaml';
import { LOOPBACK } from '../provisioning/cluster-membership.js';
import {
  ADMIN_CONF,
  KUBELET_CONF,
  backupOf,
  kubectl,
  quiet,
  refusal,
  required,
  same,
  settled,
  stepIdOf,
} from './lifecycle-step.js';

/** The annotation of the kube-proxy pod template that names the plan that rolled it. */
const PLAN_ANNOTATION = 'underpost.net/lifecycle-plan';
/** The days before expiry of the API server certificate that the plan warns about. */
const CERTIFICATE_WARNING_DAYS = 30;

/** The cluster objects that hold the endpoint, in the order the stage changes them, with the inventory fact of each. */
const ENDPOINT_OBJECTS = Object.freeze([
  {
    id: 'kubeadm-config',
    namespace: 'kube-system',
    name: 'kubeadm-config',
    key: 'ClusterConfiguration',
    form: 'endpoint',
    class: 'cluster-kubeadm',
    fact: 'controlPlaneEndpoint',
  },
  {
    id: 'cluster-info',
    namespace: 'kube-public',
    name: 'cluster-info',
    key: 'kubeconfig',
    form: 'kubeconfig',
    class: 'join-discovery',
    fact: 'endpoint',
  },
  {
    id: 'kube-proxy',
    namespace: 'kube-system',
    name: 'kube-proxy',
    key: 'kubeconfig.conf',
    form: 'kubeconfig',
    class: 'kube-proxy',
    fact: 'kubeProxyEndpoint',
  },
]);

/** The host of a `<host>:<port>` endpoint. */
const hostOf = (endpoint) => `${endpoint}`.slice(0, `${endpoint}`.lastIndexOf(':'));

/** A `server` URL as `<host>:<port>`, or empty. */
const endpointOfServer = (server) => {
  const match = /^https:\/\/([^\s/:]+|\[[^\]]+\])(?::([0-9]{1,5}))?\/?$/.exec(`${server ?? ''}`.trim());
  return match ? `${match[1]}:${match[2] || '443'}` : '';
};

/** The one cluster of a kubeconfig; a kubeconfig of several clusters is refused. */
const kubeconfigClusterOf = (text) => {
  const clusters = load(`${text ?? ''}`)?.clusters ?? [];
  if (clusters.length !== 1) throw refusal(`a kubeconfig of ${clusters.length} clusters has no one endpoint`);
  return clusters[0];
};

/**
 * The endpoint a text holds, by its form: `endpoint` is a ClusterConfiguration, `kubeconfig` a kubeconfig.
 * @param {string} text
 * @param {'endpoint'|'kubeconfig'} form
 * @returns {string} `<host>:<port>`, or empty.
 * @memberof ClusterLifecycleEndpoint
 */
const endpointOfText = (text, form) =>
  form === 'endpoint'
    ? `${load(`${text ?? ''}`)?.controlPlaneEndpoint ?? ''}`
    : endpointOfServer(kubeconfigClusterOf(text).cluster?.server);

/**
 * The text with its endpoint moved, and nothing else: one line changes, and the parsed result equals the parsed
 * source with the one field set.
 * @param {string} text
 * @param {'endpoint'|'kubeconfig'} form
 * @param {{from: string, to: string}} change - `<host>:<port>` endpoints.
 * @returns {string}
 * @memberof ClusterLifecycleEndpoint
 */
const moveEndpoint = (text, form, { from, to }) => {
  const field = form === 'endpoint' ? 'controlPlaneEndpoint' : 'server';
  const lines = `${text}`.split('\n');
  const matches = lines
    .map((line, index) => ({ index, match: new RegExp(`^(\\s*${field}:\\s*)("?)([^"\\s]+)\\2\\s*$`).exec(line) }))
    .filter(({ match }) => match && (form === 'endpoint' ? match[3] : endpointOfServer(match[3])) === from);
  if (matches.length !== 1) throw refusal(`the text holds ${matches.length} ${field} lines of ${from}, not one`);
  const [{ index, match }] = matches;
  lines[index] = `${match[1]}${form === 'endpoint' ? to : `https://${to}`}`;
  const moved = lines.join('\n');
  const expected = load(text);
  if (form === 'endpoint') expected.controlPlaneEndpoint = to;
  else expected.clusters[0].cluster.server = `https://${to}`;
  if (!same(load(moved), expected)) throw refusal(`moving ${field} changes more than ${field}`);
  return moved;
};

/**
 * Each reference of the cluster to its API server endpoint, with its class and what the stage does with it:
 * `change` moves it, `keep` leaves it, `block` stops the plan.
 * @param {{nodes: object[], desired: string}} params - `nodes`: the inventory of each node of the plan, with its
 *   `managementHost`.
 * @returns {Array<{node: string, source: string, value: string, class: string, action: string, reason?: string}>}
 * @memberof ClusterLifecycleEndpoint
 */
const endpointReferencesOf = ({ nodes, desired }) => {
  const host = hostOf(desired);
  const references = [];
  const add = (reference) => references.push(reference);
  for (const node of nodes) {
    const control = node.controlPlane;
    if (control) {
      for (const object of ENDPOINT_OBJECTS)
        add({
          node: node.nodeId,
          source: object.id,
          value: control[object.fact] || '',
          class: object.class,
          action: control[object.fact] === desired ? 'keep' : 'change',
        });
      add({
        node: node.nodeId,
        source: 'kube-apiserver --advertise-address',
        value: control.advertiseAddress,
        class: 'advertise-address',
        action: control.advertiseAddress === host ? 'keep' : 'block',
        ...(control.advertiseAddress === host
          ? {}
          : { reason: `the API server advertises ${control.advertiseAddress || 'no address'}, not ${host}` }),
      });
      add({ node: node.nodeId, source: 'etcd', value: 'local', class: 'local-etcd', action: 'keep' });
    }
    const address = (node.addresses ?? []).find(({ address }) => address === node.managementHost);
    add({
      node: node.nodeId,
      source: 'management address',
      value: node.managementHost,
      class: 'management-address',
      action: address ? 'keep' : 'block',
      ...(address ? {} : { reason: `no interface of ${node.nodeId} holds ${node.managementHost}` }),
    });
    for (const { file, server } of node.kubeconfigs ?? []) {
      const serverHost = hostOf(server);
      const local = Boolean(control) && (LOOPBACK.test(serverHost) || serverHost === control.advertiseAddress);
      const kubelet = file === KUBELET_CONF;
      const reference = { node: node.nodeId, source: file, value: server };
      if (server === desired)
        add({ ...reference, class: kubelet ? 'remote-kubelet' : 'local-component', action: 'keep' });
      else if (local) add({ ...reference, class: 'local-component', action: 'keep' });
      else if (kubelet) add({ ...reference, class: 'remote-kubelet', action: 'change' });
      else add({ ...reference, class: 'unknown', action: 'block', reason: `${file} reaches ${server || 'no server'}` });
    }
  }
  return references;
};

/**
 * The endpoint stage of a plan: its steps, what stops it and what it warns about. Each node of the inventory reached
 * the desired endpoint with the CA of the cluster; the control plane runs the cluster steps, then each other node
 * moves its kubelet, one at a time. The desired host is an IPv4 management address, never a WireGuard tunnel address.
 * @param {{nodes: object[], desired: string, planId: string, tunnelAddresses?: string[], now?: Date}} params -
 *   `tunnelAddresses`: every address of the WireGuard overlay.
 * @returns {{stage: object|null, references: object[], blockers: string[], warnings: string[],
 *   interruptions: string[]}}
 * @memberof ClusterLifecycleEndpoint
 */
const endpointStageOf = ({ nodes, desired, planId, tunnelAddresses = [], now = new Date() }) => {
  const host = hostOf(desired);
  const blockers = [];
  const warnings = [];
  if (isIP(host) !== 4)
    blockers.push(`the endpoint host ${host} is no IPv4 address: the endpoint is the management address`);
  if (tunnelAddresses.includes(host))
    blockers.push(`the endpoint host ${host} is a WireGuard tunnel address, not a management address`);
  const controls = nodes.filter(({ controlPlane }) => controlPlane);
  if (controls.length !== 1)
    return {
      stage: null,
      references: [],
      blockers: [`the plan reaches ${controls.length} control-plane nodes with an admin kubeconfig, not one`],
      warnings,
      interruptions: [],
    };
  const [control] = controls;
  const { certificateNames = [], certificate = {} } = control.controlPlane;
  if (!certificateNames.includes(host)) blockers.push(`the API server certificate holds no name ${host}`);
  const remainingDays = (Date.parse(certificate.notAfter) - now.getTime()) / 86400000;
  if (!(remainingDays > 0)) blockers.push(`the API server certificate is not valid (notAfter ${certificate.notAfter})`);
  else if (remainingDays < CERTIFICATE_WARNING_DAYS)
    warnings.push(`the API server certificate expires at ${certificate.notAfter}: renew it first`);
  for (const node of nodes) {
    if (!node.probe?.ok)
      blockers.push(
        `${node.nodeId} does not reach ${desired} with the CA of the cluster: ${node.probe?.problem ?? ''}`,
      );
    if ((node.addresses ?? []).some(({ address, dynamic }) => address === node.managementHost && dynamic))
      warnings.push(
        `${node.managementHost} of ${node.nodeId} is a DHCP lease: pin it (node bin ip --static-ipv4) and reserve it`,
      );
  }
  const references = endpointReferencesOf({ nodes, desired });
  for (const { reason } of references.filter(({ action }) => action === 'block')) blockers.push(reason);
  const change = (source, node) =>
    references.find(
      (reference) => reference.source === source && reference.node === node && reference.action === 'change',
    );
  const steps = [];
  for (const object of ENDPOINT_OBJECTS) {
    const reference = change(object.id, control.nodeId);
    if (!reference) continue;
    const { namespace, name, key, form } = object;
    steps.push({
      id: `endpoint-${object.id}`,
      node: control.nodeId,
      kind: 'configmap-endpoint',
      args: { namespace, name, key, form },
      before: { value: reference.value },
      after: { value: desired },
    });
  }
  const interruptions = [];
  if (change('kube-proxy', control.nodeId)) {
    steps.push({
      id: 'endpoint-kube-proxy-rollout',
      node: control.nodeId,
      kind: 'kube-proxy-rollout',
      args: { namespace: 'kube-system', name: 'kube-proxy' },
      before: { plan: control.controlPlane.kubeProxyPlan ?? '' },
      after: { plan: planId },
    });
    interruptions.push('kube-proxy restarts on each node: the Service traffic of a node waits while its pod restarts');
  }
  for (const node of nodes) {
    const reference = change(KUBELET_CONF, node.nodeId);
    if (!reference) continue;
    steps.push({
      id: stepIdOf('endpoint-kubelet', node.nodeId),
      node: node.nodeId,
      kind: 'kubelet-endpoint',
      args: { kubernetesNodeName: node.kubernetesNodeName },
      before: { value: reference.value },
      after: { value: desired },
    });
    interruptions.push(`the kubelet of ${node.nodeId} restarts: its pods keep running`);
  }
  return {
    stage: steps.length
      ? {
          id: 'endpoint',
          kind: 'endpoint',
          current: control.controlPlane.controlPlaneEndpoint || control.controlPlane.endpoint,
          desired,
          steps,
        }
      : null,
    references,
    blockers,
    warnings,
    interruptions,
  };
};

const configMapOf = (run, { namespace, name }) =>
  JSON.parse(kubectl(run, ['-n', namespace, 'get', 'configmap', name, '-o', 'json']));

/**
 * The typed steps of the endpoint stage, as the executor of their node runs them. Each step observes its state,
 * backs up what it changes, applies the change and verifies it.
 * @constant
 * @memberof ClusterLifecycleEndpoint
 */
const ENDPOINT_STEPS = Object.freeze({
  'configmap-endpoint': Object.freeze({
    control: true,
    observe: ({ args }, { run }) => ({ value: endpointOfText(configMapOf(run, args).data?.[args.key], args.form) }),
    backup: ({ id, args }, { run, directory }) => [
      backupOf({ directory, name: `${id}.json`, data: JSON.stringify(configMapOf(run, args), null, 2) }),
    ],
    apply: ({ args, before, after }, { run }) => {
      const object = configMapOf(run, args);
      const text = moveEndpoint(object.data[args.key], args.form, { from: before.value, to: after.value });
      // The resourceVersion of the read makes the replace fail when the object changed since.
      kubectl(run, ['replace', '-f', '-'], {
        input: JSON.stringify({ ...object, data: { ...object.data, [args.key]: text } }),
      });
    },
    verify: () => [],
  }),
  'kube-proxy-rollout': Object.freeze({
    control: true,
    observe: ({ args }, { run }) => ({
      plan:
        JSON.parse(kubectl(run, ['-n', args.namespace, 'get', 'daemonset', args.name, '-o', 'json'])).spec?.template
          ?.metadata?.annotations?.[PLAN_ANNOTATION] ?? '',
    }),
    apply: ({ args, after }, { run }) => {
      const patch = { spec: { template: { metadata: { annotations: { [PLAN_ANNOTATION]: after.plan } } } } };
      kubectl(run, [
        '-n',
        args.namespace,
        'patch',
        'daemonset',
        args.name,
        '--type',
        'merge',
        '-p',
        JSON.stringify(patch),
      ]);
    },
    verify: ({ args }, { run }) => {
      const result = run(
        'kubectl',
        [
          '--kubeconfig',
          ADMIN_CONF,
          '-n',
          args.namespace,
          'rollout',
          'status',
          `daemonset/${args.name}`,
          '--timeout=300s',
        ],
        quiet,
      );
      return result.code === 0
        ? []
        : [`the rollout of ${args.name} did not finish: ${`${result.stderr}`.trim().slice(-300)}`];
    },
  }),
  'kubelet-endpoint': Object.freeze({
    control: false,
    observe: (step, { kubeletConf }) => ({ value: endpointOfText(fs.readFileSync(kubeletConf, 'utf8'), 'kubeconfig') }),
    backup: ({ id }, { directory, kubeletConf }) => [
      backupOf({ directory, name: `${id}.conf`, data: fs.readFileSync(kubeletConf, 'utf8') }),
    ],
    apply: ({ before, after }, { run, kubeletConf }) => {
      const text = moveEndpoint(fs.readFileSync(kubeletConf, 'utf8'), 'kubeconfig', {
        from: before.value,
        to: after.value,
      });
      const staged = `${kubeletConf}.lifecycle.tmp`;
      fs.rmSync(staged, { force: true });
      fs.writeFileSync(staged, text, { flag: 'wx', mode: 0o600 });
      fs.renameSync(staged, kubeletConf);
      required(run, 'systemctl', ['restart', 'kubelet']);
    },
    verify: ({ args }, { run, kubeletConf }) =>
      settled(run, () => {
        const ready = run(
          'kubectl',
          [
            '--kubeconfig',
            kubeletConf,
            'get',
            'node',
            args.kubernetesNodeName,
            '-o',
            'jsonpath={.status.conditions[?(@.type=="Ready")].status}',
          ],
          quiet,
        );
        return ready.code === 0 && `${ready.stdout}`.trim() === 'True'
          ? []
          : [`the kubelet of ${args.kubernetesNodeName} does not reach a Ready node through ${kubeletConf}`];
      }),
  }),
});

export {
  ADMIN_CONF,
  ENDPOINT_OBJECTS,
  ENDPOINT_STEPS,
  PLAN_ANNOTATION,
  endpointOfServer,
  endpointOfText,
  endpointReferencesOf,
  endpointStageOf,
  KUBELET_CONF,
  hostOf,
  moveEndpoint,
};
