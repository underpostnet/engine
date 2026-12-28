/**
 * The node side of a cluster lifecycle plan, as the root executor runs it: the read-only inventory of the node, and
 * one step of a signed plan that names this node. A step runs only from the state the plan recorded; a step that
 * finds its target state verifies it and changes nothing. A step in progress, such as a reboot, answers `waiting`
 * until its node reaches the target state.
 * @module packages/underpost-cli/src/server/cluster/lifecycle-node.js
 * @namespace ClusterLifecycleNode
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { UNDERPOST_EDGE } from '@underpostnet/runtime/edge';
import { runCommandSync } from '@underpostnet/runtime/process';
import { accessFactsOf } from '../auth/access-audit.js';
import { chunksWithin, ownedDirectory } from '../auth/request-body.js';
import { clusterFactsOf } from '../provisioning/cluster-membership.js';
import { BASELINE_STEPS, baselineFactsOf, bootIdOf } from './lifecycle-baseline.js';
import { CALICO_STEPS } from './lifecycle-calico.js';
import { ENDPOINT_STEPS, PLAN_ANNOTATION, endpointOfText } from './lifecycle-endpoint.js';
import {
  KUBERNETES_PATHS,
  KUBERNETES_STEPS,
  kubernetesControlFactsOf,
  kubernetesFactsOf,
} from './lifecycle-kubernetes.js';
import { MAINTENANCE_STEPS, budgetSummaryOf, hostsOf, podSummaryOf } from './lifecycle-maintenance.js';
import { LIFECYCLE_FILES, lifecycleDirectoryOf, lifecycleRoot, readLifecyclePlan, stepsOf } from './lifecycle-plan.js';
import { RENAME_PATHS, RENAME_STEPS, renameControlFactsOf, renameNodeFactsOf } from './lifecycle-rename.js';
import {
  ADMIN_CONF,
  KUBELET_CONF,
  apiServerProblems,
  differenceOf,
  kubectl,
  kubectlJson,
  logTailOf,
  quiet,
  refusal,
  same,
  settled,
} from './lifecycle-step.js';

/** Every typed step kind, by kind. */
const LIFECYCLE_STEPS = Object.freeze({
  ...ENDPOINT_STEPS,
  ...MAINTENANCE_STEPS,
  ...BASELINE_STEPS,
  ...CALICO_STEPS,
  ...KUBERNETES_STEPS,
  ...RENAME_STEPS,
});

/** The paths the step kinds read and write. */
const LIFECYCLE_PATHS = Object.freeze({ kubeletConf: KUBELET_CONF, ...KUBERNETES_PATHS, ...RENAME_PATHS });

const KUBECONFIGS = Object.freeze(
  ['admin', 'super-admin', 'controller-manager', 'scheduler', 'kubelet'].map((name) => `/etc/kubernetes/${name}.conf`),
);
const CLUSTER_CA = '/etc/kubernetes/pki/ca.crt';
const API_SERVER_CERT = '/etc/kubernetes/pki/apiserver.crt';
const API_SERVER_MANIFEST = '/etc/kubernetes/manifests/kube-apiserver.yaml';
const PACKAGES = Object.freeze(['kubeadm', 'kubelet', 'kubectl', 'cri-o', 'cri-tools', 'kubernetes-cni']);
/** The largest plan body a step request carries: a baseline plan names every package upgrade of every node. */
const PLAN_BODY_MAX_BYTES = 4 * 1024 * 1024;

/** Refuses a control plane of another cluster: the UID of `kube-system` is the fingerprint of the cluster. */
const assertFingerprint = (run, clusterFingerprint) => {
  const uid = kubectl(run, ['get', 'namespace', 'kube-system', '-o', 'jsonpath={.metadata.uid}']).trim();
  if (uid !== clusterFingerprint) throw refusal(`this control plane is of cluster ${uid}, not ${clusterFingerprint}`);
};

/** The `KEY=value` pairs of an os-release text. */
const osReleaseOf = (text) =>
  Object.fromEntries(
    `${text}`
      .split('\n')
      .map((line) => /^([A-Z_]+)=("?)(.*)\2$/.exec(line.trim()))
      .filter(Boolean)
      .map(([, key, , value]) => [key, value]),
  );

/** The facts of the control plane of this node: the endpoint objects, the API server and the Kubernetes nodes. */
const controlPlaneFactsOf = ({ run, clusterFingerprint, facts, renameFrom }) => {
  assertFingerprint(run, clusterFingerprint);
  const manifest = fs.existsSync(API_SERVER_MANIFEST) ? fs.readFileSync(API_SERVER_MANIFEST, 'utf8') : '';
  const kubeProxy = kubectlJson(run, ['-n', 'kube-system', 'get', 'daemonset', 'kube-proxy']);
  const nodes = kubectlJson(run, ['get', 'nodes']).items ?? [];
  const volumes = facts.includes('maintenance') ? (kubectlJson(run, ['get', 'pv']).items ?? []) : [];
  return {
    ...(facts.includes('maintenance')
      ? {
          pods: (kubectlJson(run, ['get', 'pods', '-A']).items ?? []).map((pod) => ({
            ...podSummaryOf(pod),
            hosts: hostsOf(pod, nodes, volumes),
          })),
          budgets: (kubectlJson(run, ['get', 'poddisruptionbudgets', '-A']).items ?? []).map(budgetSummaryOf),
        }
      : {}),
    ...(facts.includes('kubernetes') ? { kubernetes: kubernetesControlFactsOf({ run }) } : {}),
    ...(facts.includes('rename') && renameFrom ? { rename: renameControlFactsOf({ run, from: renameFrom }) } : {}),
    ...clusterFactsOf({ run }),
    advertiseAddress: /--advertise-address=([0-9a-fA-F.:]+)/.exec(manifest)?.[1] ?? '',
    certificate: {
      notAfter: new Date(new crypto.X509Certificate(fs.readFileSync(API_SERVER_CERT)).validTo).toISOString(),
    },
    kubeProxyPlan: kubeProxy.spec?.template?.metadata?.annotations?.[PLAN_ANNOTATION] ?? '',
    nodes: nodes.map((node) => ({
      name: node.metadata?.name ?? '',
      ready: (node.status?.conditions ?? []).some(({ type, status }) => type === 'Ready' && status === 'True'),
      kubeletVersion: node.status?.nodeInfo?.kubeletVersion ?? '',
      internalIp: (node.status?.addresses ?? []).find(({ type }) => type === 'InternalIP')?.address ?? '',
      controlPlane: Object.hasOwn(node.metadata?.labels ?? {}, 'node-role.kubernetes.io/control-plane'),
    })),
  };
};

/**
 * The read-only inventory of this node: its OS, kernel, Kubernetes packages, kubeconfig endpoints and addresses, a
 * probe of an endpoint with the CA of the cluster, on a control-plane node the facts of its cluster, and each fact
 * set a stage needs.
 * @param {{identity: object, clusterFingerprint: string, endpoint: string, facts?: string[], run?: Function,
 *   wireguardInterface?: string, paths?: object}} params - `identity`: the node document of this node; `endpoint`:
 *   the `<host>:<port>` to probe, or empty; `facts`: the fact sets of {@link LIFECYCLE_FACTS}.
 * @returns {object}
 * @memberof ClusterLifecycleNode
 */
const nodeInventoryOf = ({
  identity,
  clusterFingerprint,
  endpoint,
  facts = [],
  run = runCommandSync,
  wireguardInterface = UNDERPOST_EDGE.interfaceName,
  paths = LIFECYCLE_PATHS,
}) => {
  const release = osReleaseOf(fs.existsSync('/etc/os-release') ? fs.readFileSync('/etc/os-release', 'utf8') : '');
  const packages = Object.fromEntries(
    `${run('rpm', ['-q', '--qf', '%{NAME} %{VERSION}-%{RELEASE}\\n', ...PACKAGES], quiet).stdout ?? ''}`
      .split('\n')
      .map((line) => line.trim().split(' '))
      .filter(([name, version]) => PACKAGES.includes(name) && version),
  );
  const kubeconfigs = KUBECONFIGS.filter((file) => fs.existsSync(file)).map((file) => {
    try {
      return { file, server: endpointOfText(fs.readFileSync(file, 'utf8'), 'kubeconfig') };
    } catch {
      return { file, server: '' };
    }
  });
  const links = JSON.parse(`${run('ip', ['-j', '-4', 'addr', 'show'], quiet).stdout || '[]'}`);
  const addresses = links.flatMap(({ ifname, addr_info: info = [] }) =>
    info.map(({ local, dynamic }) => ({ name: ifname, address: local, dynamic: Boolean(dynamic) })),
  );
  let probe = null;
  if (endpoint) {
    const result = run(
      'curl',
      ['-sS', '--max-time', '5', '--cacert', CLUSTER_CA, `https://${endpoint}/version`],
      quiet,
    );
    let version = '';
    try {
      version = JSON.parse(`${result.stdout}`).gitVersion ?? '';
    } catch {
      version = '';
    }
    probe =
      result.code === 0 && version
        ? { endpoint, ok: true, version }
        : { endpoint, ok: false, problem: `${result.stderr}`.trim().slice(-300) || 'no version answer' };
  }
  const controlPlane = fs.existsSync(ADMIN_CONF)
    ? controlPlaneFactsOf({ run, clusterFingerprint, facts, renameFrom: identity.kubernetesNodeName })
    : null;
  if (controlPlane?.rename) controlPlane.rename.host = renameNodeFactsOf({ run, wireguardInterface, paths });
  return {
    nodeId: identity.nodeName,
    kubernetesNodeName: identity.kubernetesNodeName,
    hostname: os.hostname(),
    os: { id: release.ID ?? '', versionId: release.VERSION_ID ?? '' },
    kernel: { running: os.release(), bootedAt: new Date(Date.now() - os.uptime() * 1000).toISOString() },
    packages,
    kubeconfigs,
    addresses,
    probe,
    controlPlane,
    ...(facts.includes('baseline') ? { baseline: baselineFactsOf({ run }) } : {}),
    ...(facts.includes('kubernetes') ? { kubernetes: kubernetesFactsOf({ run }) } : {}),
    ...(facts.includes('access') ? { access: accessFactsOf({ run }) } : {}),
  };
};

/**
 * Reads the plan of a step request: one JSON body of the plan text and its signature, whose SHA-256 the signed
 * arguments name. The plan verifies against the authority key and is not expired.
 * @param {{body: AsyncIterable<Buffer>, sha256: string, authorityKey: string, run?: Function, now?: Date,
 *   deadlineMs?: number}} params
 * @returns {Promise<object>} The plan.
 * @memberof ClusterLifecycleNode
 */
const receiveLifecyclePlan = async ({ body, sha256, authorityKey, run, now = new Date(), deadlineMs = 30 * 1000 }) => {
  const chunks = [];
  let size = 0;
  for await (const chunk of chunksWithin(body, deadlineMs, 'the lifecycle plan')) {
    size += chunk.length;
    if (size > PLAN_BODY_MAX_BYTES) throw refusal(`the lifecycle plan is longer than ${PLAN_BODY_MAX_BYTES} bytes`);
    chunks.push(chunk);
  }
  const data = Buffer.concat(chunks);
  if (crypto.createHash('sha256').update(data).digest('hex') !== sha256)
    throw refusal('the body is not the plan of the request');
  const { plan, signature } = JSON.parse(`${data}`);
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-lifecycle-'));
  try {
    fs.writeFileSync(nodePath.join(scratch, LIFECYCLE_FILES.plan), `${plan}`, { mode: 0o600 });
    fs.writeFileSync(nodePath.join(scratch, LIFECYCLE_FILES.signature), `${signature}`, { mode: 0o600 });
    return readLifecyclePlan({ directory: scratch, authorityKey, now, ...(run ? { run } : {}) }).plan;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
};

/** The tries a control step gives the API server to answer: five minutes. */
const API_SERVER_TRIES = 60;

/** The lines of a step log that a progress answer carries. */
const PROGRESS_LINES = 20;

/** The files of a step that a reader follows: its log, and the process that runs its change. */
const stepFilesOf = ({ planId, stepId, root }) => {
  const directory = nodePath.join(lifecycleDirectoryOf(planId, root), 'logs');
  return {
    log: nodePath.join(directory, `${stepId}.log`),
    running: nodePath.join(directory, `${stepId}.running.json`),
  };
};

/** The kernel start time of a process, or empty: with its id and the boot, it names one process. */
const processStartOf = (pid) => {
  try {
    return (
      fs
        .readFileSync(`/proc/${Number(pid)}/stat`, 'utf8')
        .split(') ')
        .at(-1)
        .split(' ')[19] ?? ''
    );
  } catch {
    return '';
  }
};

/** Whether the process that runs the change of a step is alive. */
const changeRuns = (running, bootId) => {
  if (!fs.existsSync(running)) return false;
  const { pid, started, boot } = JSON.parse(fs.readFileSync(running, 'utf8'));
  return boot === bootId() && Boolean(started) && started === processStartOf(pid);
};

/** Runs the change of a step, with its start and its end in the log of the step. */
const changeOf = (kind, step, context) => {
  const { log, running, bootId } = context;
  const note = (text) => fs.appendFileSync(log, `${new Date().toISOString()} ${step.id} ${text}\n`, { mode: 0o600 });
  ownedDirectory(nodePath.dirname(log), process.getuid());
  const staged = `${running}.${process.pid}.tmp`;
  fs.writeFileSync(
    staged,
    `${JSON.stringify({ pid: process.pid, started: processStartOf(process.pid), boot: bootId() })}\n`,
    { mode: 0o600 },
  );
  fs.renameSync(staged, running);
  note('started');
  try {
    const applied = kind.apply(step, context);
    note('ended');
    return applied;
  } catch (error) {
    note(`failed: ${error.message}`);
    throw error;
  } finally {
    fs.rmSync(running, { force: true });
  }
};

/**
 * The progress of a step on this node, from its log. It reads only, and a step that runs does not wait for it.
 * @param {{planId: string, stepId: string, root?: string, bootId?: Function, now?: Date}} params
 * @returns {{step: string, running: boolean, loggedAt: string, now: string, lines: string[]}} `running`: the process
 *   of the change is alive; `loggedAt`: the time of the last output, or empty.
 * @memberof ClusterLifecycleNode
 */
const stepProgressOf = ({ planId, stepId, root = lifecycleRoot(), bootId = bootIdOf, now = new Date() }) => {
  const { log, running } = stepFilesOf({ planId, stepId, root });
  return {
    step: stepId,
    running: changeRuns(running, bootId),
    loggedAt: fs.existsSync(log) ? fs.statSync(log).mtime.toISOString() : '',
    now: now.toISOString(),
    lines: logTailOf(log, PROGRESS_LINES),
  };
};

/**
 * Runs one step of a plan on this node. A control step starts once the API server is ready. It observes the state of
 * the step first: a change in progress answers `waiting`; the target state is verified and left as it is; the recorded
 * source state is backed up, changed and verified; any other state needs recovery. A step that began its change on this
 * node continues from a state its kind names `partial`. A step kind marked `reapply` runs its change again when its
 * target state does not verify, and one marked `idempotent` changes any state that is not its target. `successor` names
 * the id the node has after the change.
 * @param {{plan: object, stepId: string, identity: object, run?: Function, root?: string, kubeletConf?: string,
 *   paths?: object, bootId?: Function}} params - `root`: the lifecycle root of the backups.
 * @returns {{state: string, before?: object, after?: object, backups?: object[], applied?: object, report?: object,
 *   problems: string[]}}
 * @memberof ClusterLifecycleNode
 */
const runLifecycleStep = ({
  plan,
  stepId,
  identity,
  run = runCommandSync,
  root = lifecycleRoot(),
  kubeletConf = KUBELET_CONF,
  paths = {},
  bootId = bootIdOf,
}) => {
  const step = stepsOf(plan).find(({ id }) => id === stepId);
  if (!step) throw refusal(`plan ${plan.planId} has no step ${stepId}`);
  const kind = LIFECYCLE_STEPS[step.kind];
  if (!kind) throw refusal(`step ${stepId} is of kind ${step.kind}, which this node does not run`);
  if (![step.node, kind.successor?.(step)].includes(identity.nodeName))
    throw refusal(`step ${stepId} runs on ${step.node}, not ${identity.nodeName}`);
  if (kind.control) {
    const problems = settled(run, () => apiServerProblems(run), API_SERVER_TRIES);
    if (problems.length) return { state: 'failed', problems };
    assertFingerprint(run, plan.cluster.fingerprint);
  }
  const directory = nodePath.join(lifecycleDirectoryOf(plan.planId, root), 'backups');
  const context = {
    run,
    kubeletConf,
    directory,
    paths: { ...LIFECYCLE_PATHS, kubeletConf, ...paths },
    bootId,
    ...stepFilesOf({ planId: plan.planId, stepId, root }),
  };
  if (changeRuns(context.running, bootId))
    return {
      state: 'failed',
      problems: [`the change still runs on ${step.node} after its connection was lost: follow it until it ends`],
    };
  const reported = (result) => (kind.report ? { ...result, report: kind.report(step, context) } : result);
  if (kind.progress?.(step, context) === 'waiting') return { state: 'waiting', problems: [] };
  const observed = kind.observe(step, context);
  if (same(observed, step.after)) {
    let problems = kind.verify(step, context);
    if (problems.length && kind.reapply) {
      try {
        changeOf(kind, step, context);
        problems = kind.verify(step, context);
      } catch (error) {
        problems = [error.message];
      }
    }
    return reported({
      state: problems.length ? 'failed' : 'completed',
      before: observed,
      after: observed,
      unchanged: true,
      problems,
    });
  }
  const begun = nodePath.join(directory, `${stepId}.begun`);
  const continues = fs.existsSync(begun) && Boolean(kind.partial?.(step, observed));
  if (!kind.idempotent && !continues && !same(observed, step.before))
    return {
      state: 'recovery-required',
      before: observed,
      problems: [
        `the node is not in the state before the change (${differenceOf(observed, step.before)}) ` +
          `and not in the state after it (${differenceOf(observed, step.after)})`,
      ],
    };
  ownedDirectory(directory, process.getuid());
  let backups = [];
  let applied;
  try {
    backups = kind.backup?.(step, context) ?? [];
    if (kind.partial) fs.writeFileSync(begun, `${new Date().toISOString()}\n`, { mode: 0o600 });
    applied = changeOf(kind, step, context);
  } catch (error) {
    return { state: 'failed', before: observed, backups, problems: [error.message] };
  }
  const extra = applied && typeof applied === 'object' ? { applied } : {};
  if (kind.progress?.(step, context) === 'waiting')
    return { state: 'waiting', before: observed, backups, ...extra, problems: [] };
  const after = kind.observe(step, context);
  const problems = same(after, step.after)
    ? kind.verify(step, context)
    : [`after the change, ${differenceOf(after, step.after)}`];
  return reported({
    state: problems.length ? 'failed' : 'completed',
    before: observed,
    after,
    backups,
    ...extra,
    problems,
  });
};

/**
 * The `cluster-lifecycle` action of the executor: the inventory of this node, the progress of a step, or one step of
 * the signed plan in the body of the request.
 * @param {{args: object, body: AsyncIterable<Buffer>, identity: object, authorityKey: string, run?: Function,
 *   root?: string}} params
 * @returns {Promise<object>}
 * @memberof ClusterLifecycleNode
 */
const lifecycleAction = async ({ args, body, identity, authorityKey, run = runCommandSync, root }) => {
  if (args.stage === 'inventory')
    return nodeInventoryOf({
      identity,
      clusterFingerprint: args.clusterFingerprint,
      endpoint: args.endpoint,
      facts: args.facts,
      run,
    });
  if (args.stage === 'progress')
    return stepProgressOf({ planId: args.planId, stepId: args.step, ...(root ? { root } : {}) });
  const plan = await receiveLifecyclePlan({ body, sha256: args.planSha256, authorityKey, run });
  if (plan.planId !== args.planId) throw refusal(`the body holds plan ${plan.planId}, not ${args.planId}`);
  if (plan.cluster.fingerprint !== args.clusterFingerprint)
    throw refusal(`plan ${plan.planId} is of cluster ${plan.cluster.fingerprint}, not ${args.clusterFingerprint}`);
  return runLifecycleStep({ plan, stepId: args.step, identity, run, ...(root ? { root } : {}) });
};

export {
  LIFECYCLE_PATHS,
  LIFECYCLE_STEPS,
  lifecycleAction,
  nodeInventoryOf,
  osReleaseOf,
  receiveLifecyclePlan,
  runLifecycleStep,
  stepProgressOf,
};
