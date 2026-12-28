/**
 * The toolkit of the typed steps of a cluster lifecycle plan: the commands a step runs, its backups, its polls and
 * the facts of a Kubernetes node it reads. Every step kind of every stage uses it.
 * @module packages/underpost-cli/src/server/cluster/lifecycle-step.js
 * @namespace ClusterLifecycleStep
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import nodePath from 'node:path';
import { redactSensitiveText } from '@underpostnet/runtime/logging';
import { canonicalJson } from '../runtime/canonical-json.js';

const ADMIN_CONF = '/etc/kubernetes/admin.conf';
const KUBELET_CONF = '/etc/kubernetes/kubelet.conf';

const refusal = (message) => Object.assign(new Error(`[cluster-lifecycle] ${message}`), { expected: true, code: 1 });

const quiet = { disableLog: true, silentOnError: true };

const same = (a, b) => canonicalJson(a) === canonicalJson(b);

/** A step id of a prefix and a node name: lowercase, with each other character a hyphen. */
const stepIdOf = (prefix, name) => `${prefix}-${`${name}`.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;

/** The numbers of a `<major>.<minor>.<patch>` version. */
const partsOf = (version) => `${version}`.replace(/^v/, '').split('-')[0].split('.').map(Number);

/** Orders two versions by their numbers: negative when the first is older. */
const compareVersions = (a, b) => {
  const [x, y] = [partsOf(a), partsOf(b)];
  for (let i = 0; i < 3; i += 1) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
};

/** The `<major>.<minor>` of a version. */
const minorOf = (version) => partsOf(version).slice(0, 2).join('.');

/** The image tag of a container image reference. */
const imageTagOf = (image) => `${image ?? ''}`.split('@')[0].split(':').at(-1);

/** The output of a command that must succeed. */
const required = (run, command, args, options = {}) => {
  const result = run(command, args, { ...quiet, ...options });
  if (result.code !== 0)
    throw refusal(
      `${command} ${args.slice(0, 3).join(' ')} exited ${result.code}: ${`${result.stderr}`.trim().slice(-300)}`,
    );
  return `${result.stdout ?? ''}`;
};

/** The bytes a reader takes from the end of a step log. */
const LOG_TAIL_BYTES = 64 * 1024;
const LOG_LINE_LENGTH = 200;

/** The last lines of a step log after byte `from`, without empty ones and secrets; none for an absent log. */
const logTailOf = (file, count, from = 0) => {
  if (!file || !fs.existsSync(file)) return [];
  const { size } = fs.statSync(file);
  const buffer = Buffer.alloc(Math.max(0, Math.min(size - from, LOG_TAIL_BYTES)));
  const descriptor = fs.openSync(file, 'r');
  try {
    fs.readSync(descriptor, buffer, 0, buffer.length, size - buffer.length);
  } finally {
    fs.closeSync(descriptor);
  }
  return redactSensitiveText(`${buffer}`)
    .split(/[\r\n]+/)
    .map((line) => line.trim().replace(/\s+/g, ' ').slice(0, LOG_LINE_LENGTH))
    .filter(Boolean)
    .slice(-count);
};

/**
 * A long command that must succeed. It writes its output to the log of the step, which a reader follows while the
 * command runs. The log is a file of the node: a lost connection does not stop the command.
 * @param {{run: Function, log?: string}} context - The context of the step.
 * @param {string} command
 * @param {string[]} args
 * @memberof ClusterLifecycleStep
 */
const logged = ({ run, log }, command, args) => {
  const from = log && fs.existsSync(log) ? fs.statSync(log).size : 0;
  const result = run(command, args, {
    ...quiet,
    env: { ...process.env, PYTHONUNBUFFERED: '1' },
    ...(log ? { outputFile: log } : {}),
  });
  if (result.code !== 0)
    throw refusal(
      `${command} ${args.slice(0, 3).join(' ')} exited ${result.code}: ` +
        (logTailOf(log, 5, from).join(' | ') || `${result.stderr}`.trim()).slice(-600),
    );
};

/** The entries two facts of a step differ by, as a short text: a list names only what it lacks and adds. */
const differenceOf = (found, expected) =>
  [...new Set([...Object.keys(expected), ...Object.keys(found)])]
    .filter((key) => !same(found[key] ?? null, expected[key] ?? null))
    .map((key) => {
      const [is, wanted] = [found[key], expected[key]];
      if (!Array.isArray(is) || !Array.isArray(wanted))
        return `${key} is ${canonicalJson(is ?? null)}, not ${canonicalJson(wanted ?? null)}`;
      const part = (label, names) =>
        names.length
          ? [`${label} ${names.length} (${names.slice(0, 10).join(', ')}${names.length > 10 ? ', …' : ''})`]
          : [];
      return (
        `${key} has ${is.length} of ${wanted.length}: ` +
        [
          ...part(
            'lacks',
            wanted.filter((name) => !is.includes(name)),
          ),
          ...part(
            'adds',
            is.filter((name) => !wanted.includes(name)),
          ),
        ].join(', ')
      );
    })
    .join('; ');

/** kubectl with the admin kubeconfig of this control plane. */
const kubectl = (run, args, options) => required(run, 'kubectl', ['--kubeconfig', ADMIN_CONF, ...args], options);

/** The JSON of a kubectl read. */
const kubectlJson = (run, args) => JSON.parse(kubectl(run, [...args, '-o', 'json']));

/**
 * The backup file of a step. The first one stays: a resumed step never replaces the state it recorded before its
 * first change. `write` makes the staged file that becomes the backup once it is complete.
 * @param {{directory: string, name: string, write: Function}} params
 * @returns {{file: string, sha256: string}}
 * @memberof ClusterLifecycleStep
 */
const backupFileOf = ({ directory, name, write }) => {
  const file = nodePath.join(directory, name);
  if (!fs.existsSync(file)) {
    const staged = `${file}.tmp`;
    fs.rmSync(staged, { force: true });
    write(staged);
    fs.chmodSync(staged, 0o600);
    fs.renameSync(staged, file);
  }
  return { file, sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') };
};

/** The backup of a text a step changes, read back before it counts. */
const backupOf = ({ directory, name, data }) =>
  backupFileOf({
    directory,
    name,
    write: (staged) => {
      fs.writeFileSync(staged, data, { mode: 0o600 });
      if (fs.readFileSync(staged, 'utf8') !== data) throw refusal(`the backup ${name} does not read back`);
    },
  });

/** Polls a check until it holds: each try waits five seconds after a failed one. A command that fails is a problem. */
const settled = (run, check, tries = 24) => {
  const attempt = () => {
    try {
      return check();
    } catch (error) {
      if (!error.expected) throw error;
      return [error.message];
    }
  };
  let problems = attempt();
  for (let count = 1; count < tries && problems.length; count += 1) {
    run('sleep', ['5'], quiet);
    problems = attempt();
  }
  return problems;
};

/** True when a Kubernetes node object reports Ready. */
const isReady = (node) =>
  (node?.status?.conditions ?? []).some(({ type, status }) => type === 'Ready' && status === 'True');

/** Why a node object is not Ready, or runs another kubelet than `version`; empty when it is as expected. */
const nodeProblemsOf = (node, name, version = '') => {
  if (!isReady(node)) return [`node ${name} is not Ready`];
  const { kubeletVersion } = node.status.nodeInfo ?? {};
  return !version || kubeletVersion === `v${version}`
    ? []
    : [`node ${name} runs kubelet ${kubeletVersion}, not v${version}`];
};

/** The {@link nodeProblemsOf} a node that the API server answers now. */
const registeredProblems = (run, name, version) => {
  const result = run('kubectl', ['--kubeconfig', ADMIN_CONF, 'get', 'node', name, '-o', 'json'], quiet);
  return result.code === 0
    ? nodeProblemsOf(JSON.parse(`${result.stdout}`), name, version)
    : [`node ${name} is not registered`];
};

/** Why a Kubernetes node is not Ready, polled for up to two minutes; empty when it is Ready. */
const readyProblems = (run, name, tries = 24) => settled(run, () => registeredProblems(run, name), tries);

/**
 * Why the API server of this control plane does not serve the admin kubeconfig; empty when it is ready. An API server
 * that starts answers `Forbidden` until it holds its RBAC rules.
 */
const apiServerProblems = (run) => {
  const result = run('kubectl', ['--kubeconfig', ADMIN_CONF, 'get', '--raw', '/readyz'], quiet);
  return result.code === 0 ? [] : [`the API server is not ready: ${`${result.stderr}`.trim().slice(-300)}`];
};

/** The good checks in a row of a steady control plane: 30 seconds, five seconds apart. */
const STEADY_CHECKS = 7;

/**
 * Why this control plane is not steady after its kubelet restarted, polled for up to six minutes; empty when it is. A
 * kubelet of another minor release or node name restarts each static pod. The old API server still answers before it
 * stops, and the new one can stop again until etcd answers: one good answer proves nothing.
 * @param {Function} run
 * @param {string} name - The Kubernetes node name.
 * @param {string} [version] - The kubelet version the node must run.
 * @returns {string[]}
 * @memberof ClusterLifecycleStep
 */
const steadyProblems = (run, name, version) => {
  let good = 0;
  return settled(
    run,
    () => {
      const problems = [...apiServerProblems(run), ...registeredProblems(run, name, version)];
      good = problems.length ? 0 : good + 1;
      return problems.length || good >= STEADY_CHECKS
        ? problems
        : [`the control plane is ready for ${good} of ${STEADY_CHECKS} checks in a row`];
    },
    72,
  );
};

/** True when a systemd unit is active. */
const isActive = (run, unit) => run('systemctl', ['is-active', '--quiet', unit], quiet).code === 0;

/** The installed `<version>-<release>` of each named package; an absent package is left out. */
const packageVersionsOf = (run, names) =>
  Object.fromEntries(
    `${run('rpm', ['-q', '--qf', '%{NAME} %{VERSION}-%{RELEASE}\\n', ...names], quiet).stdout ?? ''}`
      .split('\n')
      .map((line) => line.trim().split(' '))
      .filter(([name, version]) => names.includes(name) && version),
  );

export {
  ADMIN_CONF,
  KUBELET_CONF,
  STEADY_CHECKS,
  apiServerProblems,
  backupFileOf,
  backupOf,
  compareVersions,
  differenceOf,
  imageTagOf,
  isActive,
  isReady,
  kubectl,
  kubectlJson,
  logTailOf,
  logged,
  minorOf,
  nodeProblemsOf,
  packageVersionsOf,
  quiet,
  readyProblems,
  refusal,
  required,
  same,
  settled,
  steadyProblems,
  stepIdOf,
};
