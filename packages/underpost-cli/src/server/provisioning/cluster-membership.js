/**
 * The typed Kubernetes membership of a commissioned node, as the executor runs it. On a control-plane node: the proof
 * that it is the control plane of the cluster of the plan, a bootstrap token for one node with a 15-minute lifetime,
 * its revocation, the role of a worker, the removal of a worker that runs no workload, and the read of the membership
 * of a node with the endpoint, certificate and versions of the cluster. On the node: its preparation with no token, one
 * join from a root-only join file, and the reset of a worker that left. A token travels in the request body only; this
 * module writes it to no log and no record.
 * @module packages/underpost-cli/src/server/provisioning/cluster-membership.js
 * @namespace ClusterMembership
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { runCommandSync } from '@underpostnet/runtime/process';
import { readBody } from '../auth/request-body.js';
import { evictableOf, hostsOf, podSummaryOf } from '../cluster/lifecycle-maintenance.js';

/** The lifetime of a bootstrap token. */
const TOKEN_TTL_MS = 15 * 60 * 1000;

const ADMIN_CONF = '/etc/kubernetes/admin.conf';
const CA_CERT = '/etc/kubernetes/pki/ca.crt';
const API_SERVER_CERT = '/etc/kubernetes/pki/apiserver.crt';
const TOKEN = /^[a-z0-9]{6}\.[a-z0-9]{16}$/;
const CERTIFICATE_KEY = /^[0-9a-f]{64}$/;

/** The taint that keeps workloads off a worker from its join until the commissioning outcome is `ready`. */
const COMMISSIONING_TAINT = Object.freeze({ key: 'underpost.net/commissioning', effect: 'NoSchedule' });
const TAINT = `${COMMISSIONING_TAINT.key}:${COMMISSIONING_TAINT.effect}`;

const refusal = (message) => Object.assign(new Error(`[cluster-membership] ${message}`), { expected: true, code: 1 });

const quiet = { disableLog: true, silentOnError: true };

/** The output of a command that must succeed. */
const required = (run, command, args) => {
  const result = run(command, args, quiet);
  if (result.code !== 0)
    throw refusal(`${command} ${args[0]} exited ${result.code}: ${`${result.stderr}`.trim().slice(-300)}`);
  return `${result.stdout ?? ''}`.trim();
};

const kubectl = (run, args) => required(run, 'kubectl', ['--kubeconfig', ADMIN_CONF, ...args]);

/** The `server` of a kubeconfig text, as `<host>:<port>`, or empty. */
const serverOf = (kubeconfig) => {
  const server = /^\s*server:\s*https:\/\/([^\s/]+?)(?::([0-9]{1,5}))?\/?\s*$/m.exec(`${kubeconfig ?? ''}`);
  return server ? `${server[1]}:${server[2] || '443'}` : '';
};

/**
 * Refuses a control plane of another cluster: the UID of `kube-system` is the fingerprint of the cluster.
 * @param {{clusterFingerprint: string, run?: Function}} params
 * @memberof ClusterMembership
 */
const assertCluster = ({ clusterFingerprint, run = runCommandSync }) => {
  const uid = kubectl(run, ['get', 'namespace', 'kube-system', '-o', 'jsonpath={.metadata.uid}']);
  if (uid !== clusterFingerprint) throw refusal(`this control plane is of cluster ${uid}, not ${clusterFingerprint}`);
};

/**
 * The facts of the kubeadm cluster of this control-plane node that a join depends on: the `cluster-info` endpoint
 * kubeadm gives a joining node, the endpoint of `kube-proxy`, the names of the API server certificate, and the
 * versions of the API server, of the kubeadm configuration and of the packages of this node.
 * @param {{run?: Function, readFile?: Function}} [params]
 * @returns {object}
 * @memberof ClusterMembership
 */
const clusterFactsOf = ({ run = runCommandSync, readFile = fs.readFileSync } = {}) => {
  const configuration = kubectl(run, [
    '-n',
    'kube-system',
    'get',
    'configmap',
    'kubeadm-config',
    '-o',
    'jsonpath={.data.ClusterConfiguration}',
  ]);
  if (!configuration) throw refusal('kube-system holds no kubeadm-config: this is no kubeadm control plane');
  const field = (name) => new RegExp(`^${name}:\\s*"?([^"\\s]+)"?\\s*$`, 'm').exec(configuration)?.[1] ?? '';
  const configMap = (namespace, name, key) =>
    kubectl(run, ['-n', namespace, 'get', 'configmap', name, '-o', `jsonpath={.data.${key}}`]);
  const version = JSON.parse(kubectl(run, ['version', '-o', 'json'])).serverVersion?.gitVersion ?? '';
  const packages = required(run, 'rpm', ['-q', '--qf', '%{NAME} %{VERSION}\\n', 'kubeadm', 'kubelet', 'cri-o'])
    .split('\n')
    .map((line) => line.trim().split(' '))
    .filter(([, value]) => value);
  const alternativeNames = new crypto.X509Certificate(readFile(API_SERVER_CERT)).subjectAltName ?? '';
  return {
    endpoint: serverOf(configMap('kube-public', 'cluster-info', 'kubeconfig')),
    kubeProxyEndpoint: serverOf(configMap('kube-system', 'kube-proxy', 'kubeconfig\\.conf')),
    controlPlaneEndpoint: field('controlPlaneEndpoint'),
    certificateNames: alternativeNames
      .split(',')
      .map((name) => name.trim().replace(/^(DNS|IP Address):/, ''))
      .filter(Boolean),
    versions: {
      apiServer: version,
      clusterConfiguration: field('kubernetesVersion'),
      packages: Object.fromEntries(packages),
    },
  };
};

/** The SHA-256 pin of the CA of this cluster, as `kubeadm join` takes it. */
const caHashOf = ({ readFile = fs.readFileSync } = {}) => {
  const spki = new crypto.X509Certificate(readFile(CA_CERT)).publicKey.export({ type: 'spki', format: 'der' });
  return `sha256:${crypto.createHash('sha256').update(spki).digest('hex')}`;
};

/**
 * Issues a bootstrap token for one node of the cluster of the plan, and the certificate key of a control-plane join.
 * A worker the cluster has already, which joins with a new root, gets the {@link COMMISSIONING_TAINT} again.
 * @param {{nodeName: string, clusterFingerprint: string, controlPlane: boolean, run?: Function, readFile?: Function,
 *   now?: Date}} params
 * @returns {{tokenId: string, token: string, expiresAt: string, caHash: string, certificateKey: string}}
 * @memberof ClusterMembership
 */
const issueJoinToken = ({
  nodeName,
  clusterFingerprint,
  controlPlane,
  run = runCommandSync,
  readFile,
  now = new Date(),
}) => {
  assertCluster({ clusterFingerprint, run });
  if (!controlPlane && nodeOf(run, nodeName)) kubectl(run, ['taint', 'node', nodeName, '--overwrite', TAINT]);
  const token = required(run, 'kubeadm', [
    'token',
    'create',
    '--ttl',
    '15m0s',
    '--description',
    `underpost commissioning of ${nodeName}`,
    '--usages',
    'signing,authentication',
    '--groups',
    'system:bootstrappers:kubeadm:default-node-token',
  ])
    .split('\n')
    .at(-1);
  if (!TOKEN.test(token)) throw refusal('kubeadm printed no bootstrap token');
  const certificateKey = controlPlane
    ? required(run, 'kubeadm', ['init', 'phase', 'upload-certs', '--upload-certs']).split('\n').at(-1)
    : '';
  if (controlPlane && !CERTIFICATE_KEY.test(certificateKey)) throw refusal('kubeadm printed no certificate key');
  return {
    tokenId: token.split('.')[0],
    token,
    expiresAt: new Date(now.getTime() + TOKEN_TTL_MS).toISOString(),
    caHash: caHashOf({ readFile }),
    certificateKey,
  };
};

const LOOPBACK = /^(localhost|localhost\.localdomain|.+\.localhost|127\.[0-9.]+|::1)$/i;

/**
 * Why a node of the management network cannot join the cluster at its configured endpoint; an empty list when it
 * can. kubeadm hands a joining node the `cluster-info` endpoint, and kube-proxy uses its own: both must be one
 * name the API server certificate holds, and no loopback name. A management IPv4 endpoint must be the management
 * address of the control-plane node. No node maps a name to hide a wrong endpoint.
 * @param {{endpoint: string, kubeProxyEndpoint: string, certificateNames: string[]}} facts
 * @param {{managementHost: string}} expected - The management address of the control-plane node.
 * @returns {string[]}
 * @memberof ClusterMembership
 */
const joinEndpointProblems = ({ endpoint, kubeProxyEndpoint, certificateNames = [] }, { managementHost }) => {
  if (!endpoint) return ['cluster-info of kube-public names no https API server'];
  const host = endpoint.slice(0, endpoint.lastIndexOf(':'));
  const problems = [];
  if (LOOPBACK.test(host))
    problems.push(
      `the cluster endpoint ${endpoint} is a loopback name: a joining node reaches itself there. ` +
        'Set a controlPlaneEndpoint that the management network resolves (an operator change of the control plane)',
    );
  if (!certificateNames.includes(host)) problems.push(`the API server certificate holds no name ${host}`);
  if (kubeProxyEndpoint !== endpoint)
    problems.push(`kube-proxy reaches ${kubeProxyEndpoint || 'no endpoint'}, not the cluster endpoint ${endpoint}`);
  if (/^[0-9.]+$/.test(host) && host !== managementHost)
    problems.push(`the cluster endpoint ${host} is not the management address ${managementHost} of the control plane`);
  return problems;
};

/**
 * The package versions a node pins to join the cluster: the API server version for kubeadm and the kubelet, and the
 * CRI-O version of the control-plane node, in the same minor release.
 * @param {{versions: {apiServer: string, packages: Object<string, string>}}} facts
 * @returns {{kubernetesVersion: string, crioVersion: string, problems: string[]}}
 * @memberof ClusterMembership
 */
const joinVersionsOf = ({ versions }) => {
  const kubernetesVersion = `${versions?.apiServer ?? ''}`.replace(/^v/, '').split(/[-+]/)[0];
  const crioVersion = `${versions?.packages?.['cri-o'] ?? ''}`;
  const minor = (version) => version.split('.').slice(0, 2).join('.');
  const problems = [];
  if (!/^1\.[0-9]{1,2}\.[0-9]{1,3}$/.test(kubernetesVersion))
    problems.push(`the API server reports no version (${versions?.apiServer || 'none'})`);
  if (!/^1\.[0-9]{1,2}\.[0-9]{1,3}$/.test(crioVersion))
    problems.push('the control-plane node reports no cri-o version');
  else if (minor(crioVersion) !== minor(kubernetesVersion))
    problems.push(`cri-o ${crioVersion} is not of the minor release of Kubernetes ${kubernetesVersion}`);
  return { kubernetesVersion, crioVersion, problems };
};

/**
 * Revokes a bootstrap token, and the uploaded control-plane certificates of a control-plane join. The cluster removes
 * an expired token itself: a token it does not have is revoked.
 * @param {{tokenId: string, clusterFingerprint: string, controlPlane: boolean, run?: Function}} params
 * @returns {{tokenId: string, revoked: true}}
 * @memberof ClusterMembership
 */
const revokeJoinToken = ({ tokenId, clusterFingerprint, controlPlane, run = runCommandSync }) => {
  assertCluster({ clusterFingerprint, run });
  const deleted = run('kubeadm', ['token', 'delete', tokenId], quiet);
  if (deleted.code !== 0 && !/not found/i.test(`${deleted.stderr}`))
    throw refusal(`kubeadm token exited ${deleted.code}: ${`${deleted.stderr}`.trim().slice(-300)}`);
  if (controlPlane)
    required(run, 'kubectl', [
      '--kubeconfig',
      ADMIN_CONF,
      '-n',
      'kube-system',
      'delete',
      'secret',
      'kubeadm-certs',
      '--ignore-not-found',
    ]);
  return { tokenId, revoked: true };
};

/**
 * Gives a member of the cluster of the plan the role `worker` and removes its {@link COMMISSIONING_TAINT}: the API
 * server lets no kubelet do either one.
 * @param {{nodeName: string, clusterFingerprint: string, run?: Function}} params
 * @returns {{nodeName: string, role: 'worker'}}
 * @memberof ClusterMembership
 */
const assignWorkerRole = ({ nodeName, clusterFingerprint, run = runCommandSync }) => {
  assertCluster({ clusterFingerprint, run });
  kubectl(run, ['label', 'node', nodeName, '--overwrite', 'node-role.kubernetes.io/worker=worker']);
  if (taintedNode(nodeOf(run, nodeName))) kubectl(run, ['taint', 'node', nodeName, `${TAINT}-`]);
  return { nodeName, role: 'worker' };
};

/** Whether a node object holds the {@link COMMISSIONING_TAINT}. */
const taintedNode = (node) =>
  (node?.spec?.taints ?? []).some(
    ({ key, effect }) => key === COMMISSIONING_TAINT.key && effect === COMMISSIONING_TAINT.effect,
  );

/** A node object, or null when the cluster has none of that name. */
const nodeOf = (run, nodeName) => {
  const result = run('kubectl', ['--kubeconfig', ADMIN_CONF, 'get', 'node', nodeName, '-o', 'json'], quiet);
  if (result.code === 0) return JSON.parse(`${result.stdout}`);
  if (/NotFound/.test(`${result.stderr}`)) return null;
  throw refusal(`kubectl get node exited ${result.code}: ${`${result.stderr}`.trim().slice(-300)}`);
};

const isControlPlane = (node) => Object.hasOwn(node.metadata?.labels ?? {}, 'node-role.kubernetes.io/control-plane');

/**
 * The workloads of a node: each pod a drain moves, and each claimed volume that only this node can mount. A pod the
 * cluster itself runs (`systemNamespaces`) through a controller is none: its controller places it on another node.
 * @param {{nodeName: string, systemNamespaces: string[], run: Function}} params
 * @returns {string[]}
 * @memberof ClusterMembership
 */
const workloadsOf = ({ nodeName, systemNamespaces, run }) => {
  const read = (...args) => JSON.parse(kubectl(run, ['get', ...args, '-o', 'json'])).items ?? [];
  const nodes = read('nodes');
  const mountOf = ({ namespace, name }) => ({
    metadata: { namespace },
    spec: { tolerations: [{ operator: 'Exists' }], volumes: [{ persistentVolumeClaim: { claimName: name } }] },
  });
  return [
    ...evictableOf(read('pods', '-A', '--field-selector', `spec.nodeName=${nodeName}`).map(podSummaryOf))
      .filter(({ namespace, owner }) => !owner || !systemNamespaces.includes(namespace))
      .map(({ namespace, name }) => `pod ${namespace}/${name}`),
    ...read('pv')
      .filter(({ spec }) => spec?.claimRef)
      .filter((volume) => `${hostsOf(mountOf(volume.spec.claimRef), nodes, [volume])}` === nodeName)
      .map(({ metadata }) => `volume ${metadata.name}`),
  ].sort();
};

/**
 * Removes a worker from the cluster of the plan, only when it runs no workload ({@link workloadsOf}): a refusal leaves
 * the node as it was. A node the cluster does not have is removed already.
 * @param {{nodeName: string, clusterFingerprint: string, systemNamespaces: string[], run?: Function}} params
 * @returns {{nodeName: string, removed: boolean}}
 * @memberof ClusterMembership
 */
const removeMember = ({ nodeName, clusterFingerprint, systemNamespaces, run = runCommandSync }) => {
  assertCluster({ clusterFingerprint, run });
  const node = nodeOf(run, nodeName);
  if (!node) return { nodeName, removed: false };
  if (isControlPlane(node)) throw refusal(`${nodeName} is a control plane: only a worker is removed`);
  // A cordoned node takes no new pod between the check and the removal.
  kubectl(run, ['cordon', nodeName]);
  try {
    const workloads = workloadsOf({ nodeName, systemNamespaces, run });
    if (workloads.length)
      throw refusal(
        `${nodeName} stays in the cluster, it has ${workloads.length} workloads: ${workloads.slice(0, 5).join(', ')}`,
      );
    kubectl(run, ['drain', nodeName, '--ignore-daemonsets', '--delete-emptydir-data', '--timeout=300s']);
  } catch (error) {
    if (!node.spec?.unschedulable) kubectl(run, ['uncordon', nodeName]);
    throw error;
  }
  kubectl(run, ['delete', 'node', nodeName]);
  return { nodeName, removed: true };
};

/**
 * Resets the kubeadm state of this node after it left its cluster. A control plane refuses.
 * @param {{reset: () => Promise<void>, exists?: Function}} params - `reset`: the kubeadm reset of the host.
 * @returns {Promise<void>}
 * @memberof ClusterMembership
 */
const leaveCluster = async ({ reset, exists = fs.existsSync }) => {
  if (exists(ADMIN_CONF)) throw refusal('this node is a control plane: only a worker leaves its cluster');
  await reset();
};

/**
 * The membership of a node as the API server of the cluster of the plan holds it, with the facts of the cluster.
 * @param {{nodeName: string, clusterFingerprint: string, run?: Function, readFile?: Function}} params
 * @returns {{present: boolean, ready: boolean, readySince: string, message: string, controlPlane: boolean,
 *   kubeletVersion: string, containerRuntimeVersion: string, internalIp: string, architecture: string,
 *   cluster: object}} `message`: why the node is not ready, as its kubelet reports it.
 * @memberof ClusterMembership
 */
const membershipOf = ({ nodeName, clusterFingerprint, run = runCommandSync, readFile }) => {
  assertCluster({ clusterFingerprint, run });
  const cluster = clusterFactsOf({ run, readFile });
  const node = nodeOf(run, nodeName);
  const { conditions = [], addresses = [], nodeInfo = {} } = node?.status ?? {};
  const condition = conditions.find(({ type }) => type === 'Ready') ?? {};
  const ready = condition.status === 'True';
  return {
    present: Boolean(node),
    ready,
    readySince: ready ? (condition.lastTransitionTime ?? '') : '',
    message: ready ? '' : `${condition.message ?? ''}`.slice(0, 200),
    controlPlane: Boolean(node) && isControlPlane(node),
    kubeletVersion: nodeInfo.kubeletVersion ?? '',
    containerRuntimeVersion: nodeInfo.containerRuntimeVersion ?? '',
    internalIp: addresses.find(({ type }) => type === 'InternalIP')?.address ?? '',
    architecture: nodeInfo.architecture ?? '',
    cluster,
  };
};

/**
 * Reads the secret body of a join: one JSON line of at most 1 KiB whose SHA-256 the signed arguments name.
 * @param {{body: AsyncIterable<Buffer>, sha256: string, deadlineMs?: number}} params
 * @returns {Promise<{token: string, certificateKey: string}>}
 * @memberof ClusterMembership
 */
const readJoinSecret = async ({ body, sha256, deadlineMs }) => {
  const data = await readBody({ body, sha256, limit: 1024, label: 'the join secret', deadlineMs });
  const { token = '', certificateKey = '' } = JSON.parse(`${data}`);
  if (!TOKEN.test(token)) throw refusal('the join secret holds no bootstrap token');
  if (certificateKey && !CERTIFICATE_KEY.test(certificateKey)) throw refusal('the certificate key is malformed');
  return { token, certificateKey };
};

/**
 * The text of the join file of `kubeadm-node-setup.sh`, from valid arguments and the secret. A preparation names the
 * package versions only.
 * @param {object} args - Valid arguments of a `cluster-join` request.
 * @param {{token: string, certificateKey: string}|null} secret - Null for `prepare-member`.
 * @returns {string}
 * @memberof ClusterMembership
 */
const joinFileText = (args, secret) =>
  [
    ...(secret
      ? [`ENDPOINT=${args.endpoint}`, `TOKEN=${secret.token}`, `CA_HASH=${args.caHash}`, `NODE_NAME=${args.nodeName}`]
      : []),
    `KUBERNETES_VERSION=${args.kubernetesVersion}`,
    `CRIO_VERSION=${args.crioVersion}`,
    ...(args.operation === 'join-control-plane'
      ? [`CERTIFICATE_KEY=${secret.certificateKey}`, `ADVERTISE_ADDRESS=${args.advertiseAddress}`]
      : []),
    ...(args.operation === 'join-worker' ? [`TAINT=${TAINT}`] : []),
    '',
  ].join('\n');

/** The setup mode of each membership operation. */
const SETUP_MODES = Object.freeze({
  'prepare-member': '--prepare',
  'join-worker': '--worker',
  'join-control-plane': '--control-plane-join',
});

/**
 * Runs one membership operation of this node from a root-only join file, which lives for the run only.
 * @param {{args: object, body: AsyncIterable<Buffer>, engineRoot: string, start: Function, env: object}} params
 * @returns {Promise<void>}
 * @memberof ClusterMembership
 */
const runMembershipOperation = async ({ args, body, engineRoot, start, env }) => {
  const script = nodePath.join(engineRoot, 'packages/underpost-cli/scripts/kubeadm-node-setup.sh');
  const secret = args.operation === 'prepare-member' ? null : await readJoinSecret({ body, sha256: args.secretSha256 });
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-join-'));
  try {
    const file = nodePath.join(scratch, 'join.env');
    fs.writeFileSync(file, joinFileText(args, secret), { mode: 0o600, flag: 'wx' });
    await start({
      command: 'bash',
      args: [script, SETUP_MODES[args.operation], `--join-file=${file}`],
      cwd: engineRoot,
      env,
    });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
};

export {
  COMMISSIONING_TAINT,
  LOOPBACK,
  TOKEN_TTL_MS,
  assignWorkerRole,
  clusterFactsOf,
  issueJoinToken,
  joinEndpointProblems,
  joinFileText,
  joinVersionsOf,
  leaveCluster,
  membershipOf,
  readJoinSecret,
  removeMember,
  revokeJoinToken,
  runMembershipOperation,
};
