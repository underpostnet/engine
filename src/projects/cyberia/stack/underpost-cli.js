/**
 * The Underpost CLI as Cyberia reaches it: an executable that serves the contract `underpost-cli`, major 1.
 *
 * Cyberia runs an infrastructure capability through `underpost contract run <capability>` with the process boundary of
 * `@underpostnet/runtime/process`: an argument vector with no shell, an environment allowlist, one request on stdin,
 * a timeout, an abort signal, bounded output, and exactly one JSON envelope on stdout. An asynchronous call runs in a
 * process group of its own: a stop ends the group, and SIGINT or SIGTERM of this process stops the call first. A
 * child ends when this process ends. The contract is read once per executable, so a CLI of another contract or
 * without the capability stops the call before it runs. A call is never retried. Pure functions, paths,
 * configuration and codecs do not come through here: they are `@underpostnet/runtime` imports.
 * @module src/projects/cyberia/stack/underpost-cli.js
 * @namespace UnderpostCli
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import nodePath from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { redactSensitiveText } from '@underpostnet/runtime/logging';
import { runCommand, runCommandSync } from '@underpostnet/runtime/process';

/**
 * The contract Cyberia speaks.
 * @constant {{name: string, major: number}}
 * @memberof UnderpostCli
 */
const UNDERPOST_CONTRACT = Object.freeze({ name: 'underpost-cli', major: 1 });

/** The environment a call carries: the executable search path, the user, the locale and the host configuration. */
const ENV_ALLOWLIST = Object.freeze([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SUDO_USER',
  'LANG',
  'LC_ALL',
  'TZ',
  'TMPDIR',
  'NODE_ENV',
  'KUBECONFIG',
  'XDG_CONFIG_HOME',
  'XDG_STATE_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
]);

/** The limits of one call. */
const CALL_DEFAULTS = Object.freeze({ timeout: 60000, maxBuffer: 1024 * 1024, graceMs: 2000 });

/** An error of a call, with a stable code. */
const callError = (code, message, details = {}) =>
  Object.assign(new Error(redactSensitiveText(message)), { code, ...details });

/** The environment of a call: the allowlist, every `UNDERPOST_` key but the executable, and the correlation id. */
const callEnvironment = (env, correlationId) => ({
  ...Object.fromEntries(
    Object.entries(env).filter(
      ([key, value]) =>
        value !== undefined &&
        (ENV_ALLOWLIST.includes(key) || (key.startsWith('UNDERPOST_') && key !== 'UNDERPOST_BIN')),
    ),
  ),
  UNDERPOST_CORRELATION_ID: correlationId,
});

/**
 * The `underpost` executable: `UNDERPOST_BIN` when it is set, else the `bin.underpost` of the `underpost` package the
 * module resolution of Cyberia finds. No other installation is tried.
 * @param {{env?: object, from?: string}} [options] - `from` is the module the resolution starts at.
 * @returns {string} The absolute path of the executable.
 * @throws {Error} `ERR_CYBERIA_UNDERPOST_NOT_FOUND` with what to do.
 * @memberof UnderpostCli
 */
const underpostExecutable = ({ env = process.env, from = import.meta.url } = {}) => {
  const remedy = 'install the underpost package beside cyberia (npm install underpost), or set UNDERPOST_BIN';
  if (env.UNDERPOST_BIN) {
    if (!nodePath.isAbsolute(env.UNDERPOST_BIN) || !fs.existsSync(env.UNDERPOST_BIN))
      throw callError('ERR_CYBERIA_UNDERPOST_NOT_FOUND', `UNDERPOST_BIN is not an absolute path to a file: ${remedy}`);
    return env.UNDERPOST_BIN;
  }
  for (const directory of createRequire(from).resolve.paths('underpost') ?? []) {
    const manifest = nodePath.join(directory, 'underpost', 'package.json');
    if (!fs.existsSync(manifest)) continue;
    const { name, bin } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    const entry = typeof bin === 'string' ? bin : bin?.underpost;
    if (name === 'underpost' && entry) return nodePath.join(nodePath.dirname(fs.realpathSync(manifest)), entry);
  }
  throw callError('ERR_CYBERIA_UNDERPOST_NOT_FOUND', `the underpost executable is not installed: ${remedy}`);
};

/** The argument vector of a call: a JavaScript entry runs with this Node, any other file runs as it is. */
const commandOf = (executable, args) =>
  /\.[cm]?js$/.test(fs.realpathSync(executable)) ? [process.execPath, [executable, ...args]] : [executable, args];

/**
 * The one JSON document of a stdout: anything else (empty, malformed, a log line, two documents) is a protocol error.
 * @param {string} stdout
 * @returns {object}
 * @memberof UnderpostCli
 */
const singleDocument = (stdout) => {
  const text = `${stdout ?? ''}`.trim();
  if (!text) throw callError('ERR_CYBERIA_UNDERPOST_PROTOCOL', 'underpost printed no JSON document');
  try {
    const document = JSON.parse(text);
    if (!document || typeof document !== 'object' || Array.isArray(document)) throw new Error('not an object');
    return document;
  } catch {
    throw callError('ERR_CYBERIA_UNDERPOST_PROTOCOL', 'underpost printed something other than one JSON document');
  }
};

/** The last lines of a stderr, without credentials, for an error. */
const stderrTail = (stderr) => redactSensitiveText(`${stderr ?? ''}`.trim().split('\n').slice(-5).join('\n'));

/**
 * The data of a finished call, or its error: the envelope must answer the capability that was asked, and its exit
 * code must agree with it.
 * @memberof UnderpostCli
 */
const settle = ({ capability, stdout, stderr, status, correlationId }) => {
  const details = { capability, correlationId, exitCode: status, stderr: stderrTail(stderr) };
  const envelope = singleDocument(stdout);
  if (
    envelope.schemaVersion !== 1 ||
    typeof envelope.ok !== 'boolean' ||
    envelope.capability !== capability ||
    envelope.requestId !== correlationId
  )
    throw callError('ERR_CYBERIA_UNDERPOST_PROTOCOL', `underpost answered no envelope of this request`, details);
  if (!envelope.ok)
    throw callError(
      envelope.error?.code || 'ERR_CYBERIA_UNDERPOST_FAILED',
      `underpost ${capability}: ${envelope.error?.message ?? 'failed'}`,
      details,
    );
  if (status !== 0)
    throw callError('ERR_CYBERIA_UNDERPOST_PROTOCOL', `underpost ${capability} exited ${status} on success`, details);
  return envelope.data;
};

/** The contract document of each executable already read, and the reads in progress. */
const contracts = new Map();
const pendingContracts = new Map();

/** The contract document of a finished `contract --json`. */
const contractOf = (executable, { stdout, code }) => {
  if (code !== 0) throw callError('ERR_CYBERIA_UNDERPOST_CONTRACT', `${executable} printed no contract (exit ${code})`);
  const contract = singleDocument(stdout);
  contracts.set(executable, contract);
  return contract;
};

/** The check of a contract document: the name, the major and the capability. */
const assertContract = (contract, capability, executable) => {
  if (contract?.contract?.name !== UNDERPOST_CONTRACT.name || contract?.contract?.major !== UNDERPOST_CONTRACT.major)
    throw callError(
      'ERR_CYBERIA_UNDERPOST_CONTRACT',
      `${executable} serves ${contract?.contract?.name ?? 'no contract'} major ${contract?.contract?.major ?? '?'}, ` +
        `not ${UNDERPOST_CONTRACT.name} major ${UNDERPOST_CONTRACT.major}: install an underpost of that contract`,
    );
  if (!Object.hasOwn(contract.capabilities ?? {}, capability))
    throw callError(
      'ERR_CYBERIA_UNDERPOST_CAPABILITY',
      `underpost ${contract.cli?.version ?? ''} has no capability ${capability}: update underpost`,
    );
};

/**
 * The options of a call through the process boundary: its own launch (an execution profile of this process never
 * elides it), the exit code of a failure, and a stable code for a stop.
 * @memberof UnderpostCli
 */
const callOptions = (executable, args, { env, cwd, input, timeout, maxBuffer, signal, group }) => {
  const [program, argv] = commandOf(executable, args);
  const started = Date.now();
  const label = `underpost ${args.join(' ')}`;
  return {
    launch: { line: [program, ...argv].join(' '), program, argv },
    env,
    cwd,
    input,
    timeoutMs: timeout,
    maxOutputBytes: maxBuffer,
    signal,
    silentOnError: true,
    ...(group ? { processGroup: true, graceMs: CALL_DEFAULTS.graceMs } : {}),
    failure: (line, { code, stderr, reason = '' }) => {
      const details = { exitCode: code, stderr: stderrTail(stderr) };
      if (reason.startsWith('aborted'))
        return callError('ERR_CYBERIA_UNDERPOST_ABORTED', `${label} was ${reason}`, details);
      if (/passed \d+ bytes/.test(reason))
        return callError('ERR_CYBERIA_UNDERPOST_OUTPUT', `${label} printed more than ${maxBuffer} bytes`, details);
      const stopped = /^stopped by (\w+)/.exec(reason);
      if (reason.startsWith('timeout') || (stopped?.[1] === 'SIGTERM' && Date.now() - started >= timeout))
        return callError('ERR_CYBERIA_UNDERPOST_TIMEOUT', `${label} ran past ${timeout} ms`, details);
      if (stopped) return callError('ERR_CYBERIA_UNDERPOST_SIGNAL', `${label} ended on ${stopped[1]}`, details);
      return callError('ERR_CYBERIA_UNDERPOST_NOT_FOUND', `${label} did not start: ${reason}`, details);
    },
  };
};

/**
 * Reads the contract of an executable once, without blocking.
 * @memberof UnderpostCli
 */
const readContract = (executable, call) => {
  if (contracts.has(executable)) return contracts.get(executable);
  if (!pendingContracts.has(executable))
    pendingContracts.set(
      executable,
      runCommand(...launchArgs(executable, ['contract', '--json'], { ...call, input: '' }))
        .then((result) => contractOf(executable, result))
        .finally(() => pendingContracts.delete(executable)),
    );
  return pendingContracts.get(executable);
};

/** The request of a call: what `contract run` reads on stdin. */
const requestOf = (capability, input, correlationId) =>
  JSON.stringify({ schemaVersion: 1, requestId: correlationId, capability, input });

/**
 * Stops a call on SIGINT or SIGTERM of this process; once the call ends, the signal ends this process as it would
 * have without the call.
 */
const signalScope = () => {
  const controller = new AbortController();
  let received = '';
  const listeners = ['SIGINT', 'SIGTERM'].map((name) => {
    const listener = () => {
      received ||= name;
      controller.abort(name);
    };
    process.once(name, listener);
    return [name, listener];
  });
  return {
    signal: controller.signal,
    end: () => {
      for (const [name, listener] of listeners) process.removeListener(name, listener);
      if (received) process.kill(process.pid, received);
    },
  };
};

/** The arguments of `runCommand` for one call: the program and argument vector are in its launch. */
const launchArgs = (executable, args, call) => {
  const options = callOptions(executable, args, call);
  return [options.launch.program, options.launch.argv, options];
};

/**
 * Runs one capability of the contract and resolves with its data.
 * @param {string} capability - A capability name of `underpost contract`.
 * @param {object} [input] - Its JSON input.
 * @param {{env?: object, cwd?: string, signal?: AbortSignal, timeout?: number, maxBuffer?: number,
 *   correlationId?: string}} [options] - `cwd` is the directory the CLI reads its configuration from.
 * @returns {Promise<object>}
 * @throws {Error} With a code: `ERR_CYBERIA_UNDERPOST_*`, or the code of the envelope of a failed capability.
 * @memberof UnderpostCli
 */
const runUnderpostCapability = async (capability, input = {}, options = {}) => {
  const {
    env = process.env,
    cwd,
    signal,
    timeout = CALL_DEFAULTS.timeout,
    maxBuffer = CALL_DEFAULTS.maxBuffer,
  } = options;
  const correlationId = options.correlationId ?? crypto.randomUUID();
  const executable = underpostExecutable({ env });
  const scope = signalScope();
  const call = {
    env: callEnvironment(env, correlationId),
    cwd,
    timeout,
    maxBuffer,
    signal: signal ? AbortSignal.any([signal, scope.signal]) : scope.signal,
    group: true,
  };
  try {
    assertContract(await readContract(executable, call), capability, executable);
    const args = ['contract', 'run', capability, '--major', `${UNDERPOST_CONTRACT.major}`];
    const { code, stdout, stderr } = await runCommand(
      ...launchArgs(executable, args, { ...call, input: requestOf(capability, input, correlationId) }),
    ).catch((error) => {
      throw Object.assign(error, { capability, correlationId });
    });
    return settle({ capability, correlationId, stdout, stderr, status: code });
  } finally {
    scope.end();
  }
};

/**
 * Runs one capability and returns its data, blocking: for a read a synchronous caller needs. It has no abort signal.
 * @param {string} capability
 * @param {object} [input]
 * @param {{env?: object, cwd?: string, timeout?: number, maxBuffer?: number, correlationId?: string}} [options]
 * @returns {object}
 * @memberof UnderpostCli
 */
const runUnderpostCapabilitySync = (capability, input = {}, options = {}) => {
  const { env = process.env, cwd, timeout = CALL_DEFAULTS.timeout, maxBuffer = CALL_DEFAULTS.maxBuffer } = options;
  const correlationId = options.correlationId ?? crypto.randomUUID();
  const executable = underpostExecutable({ env });
  const call = { env: callEnvironment(env, correlationId), cwd, timeout, maxBuffer };
  const run = (args, stdin) => {
    try {
      return runCommandSync(...launchArgs(executable, args, { ...call, input: stdin }));
    } catch (error) {
      throw Object.assign(error, { capability, correlationId });
    }
  };
  if (!contracts.has(executable)) contractOf(executable, run(['contract', '--json'], ''));
  assertContract(contracts.get(executable), capability, executable);
  const args = ['contract', 'run', capability, '--major', `${UNDERPOST_CONTRACT.major}`];
  const { code, stdout, stderr } = run(args, requestOf(capability, input, correlationId));
  return settle({ capability, correlationId, stdout, stderr, status: code });
};

/**
 * The namespace options of parsed command options: `--namespace` and each `--namespace-<resource>`.
 * @param {object} options - Parsed command options.
 * @returns {Object<string, string>}
 * @memberof UnderpostCli
 */
const namespaceOverrides = (options = {}) =>
  Object.fromEntries(
    Object.entries(options).filter(([key, value]) => /^namespace(?:[A-Z]\w*)?$/.test(key) && typeof value === 'string'),
  );

/** The input of one placement, for the options of a Cyberia command. */
const placementInput = ({ resource, member, service, options = {} }) => ({
  resource,
  ...(member ? { member } : {}),
  ...(service ? { service } : {}),
  ...(typeof options.env === 'string' && options.env ? { env: options.env } : {}),
  ...(options.dev ? { dev: true } : {}),
  ...(typeof options.deployId === 'string' && options.deployId ? { deployId: options.deployId } : {}),
  overrides: namespaceOverrides(options),
});

/**
 * The placements of several resources in one call, in the order of the requests: the capability `cluster.placements`.
 * @param {Array<{resource: string, member?: string, service?: string, options?: object}>} requests
 * @returns {Array<object>}
 * @memberof UnderpostCli
 */
const clusterPlacements = (requests) =>
  runUnderpostCapabilitySync('cluster.placements', { requests: requests.map(placementInput) }).placements;

/**
 * Whether an `underpost` of this contract has a top-level command of this name: what a person meant when `cyberia`
 * does not know the command. False when no such executable is installed.
 * @param {string} name
 * @param {{env?: object}} [options]
 * @returns {boolean}
 * @memberof UnderpostCli
 */
const isUnderpostCommand = (name, { env = process.env } = {}) => {
  try {
    const executable = underpostExecutable({ env });
    if (!contracts.has(executable))
      contractOf(
        executable,
        runCommandSync(...launchArgs(executable, ['contract', '--json'], { env: callEnvironment(env, ''), input: '' })),
      );
    return contracts.get(executable).commands?.includes(name) === true;
  } catch {
    return false;
  }
};

/**
 * Runs an `underpost` command as the operator runs it: with the environment of this process, and its output on the
 * streams of this process. It is no contract call: the command and its options are the public CLI of Underpost.
 * @param {string[]} args
 * @param {{env?: object, cwd?: string}} [options]
 * @returns {{code: number}}
 * @throws {Error} When the executable is not installed, or the command fails.
 * @memberof UnderpostCli
 */
const runUnderpostCommand = (args, { env = process.env, cwd } = {}) =>
  runCommandSync(...commandOf(underpostExecutable({ env }), args), { env, cwd, inherit: true });

/**
 * Asks the engine to decide one command line of the cyberia CLI before its action runs (`underpost auth guard`), for
 * the deployment and the environment of this process. It writes nothing on the streams of this process.
 * @param {string[]} argv - The command line after the CLI name.
 * @param {{env?: object}} [options]
 * @throws {Error} When the engine denies the command line: the error holds its decision record.
 * @memberof UnderpostCli
 */
const guardCommandLine = (argv, { env = process.env } = {}) => {
  const target = [
    ...(env.DEFAULT_DEPLOY_ID ? ['--deploy-id', env.DEFAULT_DEPLOY_ID] : []),
    ...(env.NODE_ENV ? ['--env', env.NODE_ENV] : []),
  ];
  const args = ['auth', 'guard', 'cyberia', ...target, '--', ...argv];
  runCommandSync(...commandOf(underpostExecutable({ env }), args), { env, disableLog: true });
};

/**
 * Runs an `underpost` command whose stdout is a documented machine output, and returns that output. Its log lines
 * stay off the result.
 * @param {string[]} args
 * @param {{env?: object, cwd?: string}} [options]
 * @returns {string}
 * @throws {Error} When the executable is not installed, or the command fails.
 * @memberof UnderpostCli
 */
const underpostCommandOutput = (args, { env = process.env, cwd } = {}) =>
  runCommandSync(...commandOf(underpostExecutable({ env }), args), { env, cwd }).stdout;

/**
 * Holds `underpost db <deploy-id> --forward-primary` while the caller needs the MongoDB primary of a deployment from a
 * host outside the cluster. The command resolves the credentials; this process never reads them.
 * @param {{deployId: string, host: string, path: string, args?: string[], env?: object, timeout?: number}} params -
 *   `host` and `path` select the database; `args` carries namespace options.
 * @returns {Promise<{host: string, close: () => void, ended: Promise<void>}>} `host` is `127.0.0.1:<port>`; `ended`
 *   resolves when the forward stops.
 * @throws {Error} When the command fails or does not listen within `timeout` milliseconds.
 * @memberof UnderpostCli
 */
const forwardDeployPrimary = async ({ deployId, host, path, args = [], env = process.env, timeout = 120000 }) => {
  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-forward-'));
  const file = nodePath.join(dir, 'endpoint.json');
  const controller = new AbortController();
  const argv = [
    'db',
    deployId,
    '--forward-primary',
    '--endpoint-file',
    file,
    '--hosts',
    host,
    '--paths',
    path,
    ...args,
  ];
  let exit = null;
  const ended = runCommand(...commandOf(underpostExecutable({ env }), argv), {
    env,
    inherit: true,
    signal: controller.signal,
    processGroup: true,
  })
    .then(
      () => (exit = { failure: null }),
      (error) => (exit = { failure: controller.signal.aborted ? null : error }),
    )
    .then(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const started = Date.now(); !fs.existsSync(file); await delay(200)) {
    if (exit)
      throw (
        exit.failure ??
        callError('ERR_CYBERIA_UNDERPOST_PROTOCOL', 'underpost db --forward-primary ended before it listened')
      );
    if (Date.now() - started > timeout) {
      controller.abort();
      throw callError('ERR_CYBERIA_UNDERPOST_TIMEOUT', `underpost db --forward-primary did not listen in ${timeout}ms`);
    }
  }
  return { host: JSON.parse(fs.readFileSync(file, 'utf8')).host, close: () => controller.abort(), ended };
};

/**
 * Runs an `underpost` command with `--json` and returns the one JSON document of its stdout.
 * @param {string[]} args - The command and its options, without `--json`.
 * @param {{env?: object, cwd?: string}} [options]
 * @returns {object}
 * @throws {Error} When the command fails or prints something other than one JSON document.
 * @memberof UnderpostCli
 */
const underpostCommandJson = (args, options) => singleDocument(underpostCommandOutput([...args, '--json'], options));

/**
 * Where a resource runs, for the options of a Cyberia command: the capability `cluster.placement`.
 * @param {{resource: string, member?: string, service?: string, options?: object}} params
 * @returns {{resource: string, environment: string, namespace: string, serviceHost: string, clusterDomain: string,
 *   context: string}}
 * @memberof UnderpostCli
 */
const clusterPlacement = (request) => runUnderpostCapabilitySync('cluster.placement', placementInput(request));

/**
 * The WireGuard edge as this host sees it: the capability `edge.state`.
 * @param {{health?: boolean}} [input] - `health` also samples the link.
 * @returns {{identity: Object, nodes: Object[], context: ?Object, contextError: string, health: ?Object}}
 * @memberof UnderpostCli
 */
const edgeState = (input = {}) => runUnderpostCapabilitySync('edge.state', input);

/**
 * The Development Sandbox sessions of this host: the capability `sandbox.state`.
 * @param {{probe?: boolean, endpoint?: string, serving?: {host: string, port: string}}} [input] - `probe` checks each
 *   forward; `endpoint` resolves one service of the live session and fails without one; `serving` finds the session
 *   that serves an address.
 * @returns {{sessions: Object[], endpoint: ?{host: string, port: number}, serving: ?{sandboxId: string,
 *   forward: string}}}
 * @memberof UnderpostCli
 */
const sandboxState = (input = {}) => runUnderpostCapabilitySync('sandbox.state', input);

/**
 * The tunnel context of this host.
 * @returns {{nodeName: string, role: string, hubHost: string, peerId: string, interfaceName: string, address: string,
 *   peers: Array<{id: string, address: string}>}}
 * @throws {Error} When this host is not on the WireGuard network.
 * @memberof UnderpostCli
 */
const edgeContext = () => {
  const { context, contextError } = edgeState();
  if (!context) throw new Error(contextError);
  return context;
};

export {
  UNDERPOST_CONTRACT,
  clusterPlacement,
  clusterPlacements,
  edgeContext,
  edgeState,
  forwardDeployPrimary,
  guardCommandLine,
  isUnderpostCommand,
  namespaceOverrides,
  runUnderpostCapability,
  runUnderpostCapabilitySync,
  runUnderpostCommand,
  sandboxState,
  singleDocument,
  underpostCommandJson,
  underpostCommandOutput,
  underpostExecutable,
};
