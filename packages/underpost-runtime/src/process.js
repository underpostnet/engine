/**
 * The process of a runtime: signal handling and exit, and commands run as an argument vector, never through a shell
 * and never with more privileges than this process has.
 * @module @underpostnet/runtime/process
 */
import childProcess from 'node:child_process';
import fs from 'node:fs';
import dotenv from 'dotenv';
import { loggerFactory, redactSensitiveText } from './logging.js';
import { latchRuntimeError } from './status.js';

const logger = loggerFactory(import.meta);

/**
 * Controls and manages process-level events and signals.
 *
 * Subprocess registry: any child process tracked here will receive
 * SIGTERM (followed by SIGKILL after a short grace period) when the
 * parent receives SIGINT or SIGTERM. This prevents orphaned children
 * during Ctrl+C in dev and during pod-termination in K8S.
 */
class ProcessController {
  /**
   * List of signals to listen for for graceful shutdown/handling.
   * @memberof ProcessController
   * @type {string[]}
   */
  static SIG = [
    'SIGPIPE',
    'SIGHUP',
    'SIGTERM',
    'SIGINT',
    'SIGBREAK',
    'SIGWINCH',
    // 'SIGKILL',
    // 'SIGSTOP',
    'SIGBUS',
    'SIGFPE',
    'SIGSEGV',
    'SIGILL',
  ];

  /**
   * Registry of currently running tracked child processes.
   * Populated by {@link shellSpawn}. The set is exposed so signal handlers and
   * test harnesses can introspect / clean up the registry.
   */
  static children = new Set();

  /** Internal: forward terminating signals to all tracked children. */
  static _forwardToChildren(sig) {
    if (ProcessController.children.size === 0) return;
    for (const child of [...ProcessController.children]) {
      try {
        if (!child.killed) child.kill(sig);
      } catch (_) {
        // child may already have exited; ignore.
      }
    }
    // Hard SIGKILL after 5s grace if any child is still alive.
    setTimeout(() => {
      for (const child of [...ProcessController.children]) {
        try {
          if (!child.killed) child.kill('SIGKILL');
        } catch (_) {
          /* noop */
        }
      }
    }, 5000).unref();
  }

  /**
   * Sets up listeners for various process signals defined in {@link ProcessController.SIG}.
   * Handles graceful exit on 'SIGINT' (Ctrl+C) — but first forwards the
   * signal to every tracked child so they get a chance to clean up.
   * @memberof ProcessController
   * @returns {Array<process.Process>} An array of process listener handles.
   */
  static onSigListen() {
    return ProcessController.SIG.map((sig) =>
      process.on(sig, (...args) => {
        ProcessController.logger.info(`process on ${sig}`, args);
        switch (sig) {
          case 'SIGINT':
          case 'SIGTERM':
          case 'SIGHUP':
            ProcessController._forwardToChildren('SIGTERM');
            // Give children a moment to exit cleanly before our own exit.
            if (sig === 'SIGINT') {
              setTimeout(() => process.exit(130), 200).unref();
            }
            break;
          default:
            break;
        }
      }),
    );
  }
  /**
   * Initializes the ProcessController.
   * Sets up signal listeners, registers a listener for the 'exit' event, and cleans up temporary deployment environment variables.
   * @memberof ProcessController
   * @param {Object} logger - The logger instance to use for internal logging.
   * @returns {void}
   */
  static init(logger) {
    ProcessController.logger = logger;
    process.on('exit', (...args) => {
      ProcessController.logger.info(`process on exit`, args);
      // Last-chance reap: any tracked child still alive at exit time
      // gets a hard kill so the parent does not leak orphans into the
      // pod / shell session.
      ProcessController._forwardToChildren('SIGKILL');
    });
    ProcessController.onSigListen();
  }
}
/**
 * Quotes one value as a single shell argument.
 *
 * Single source of that quoting: a composed command reaches `sh -c`, so any
 * value carrying spaces, commas or quotes has to survive one more parse than
 * the caller wrote it for. Single quotes are literal in POSIX shells, and an
 * embedded single quote is closed, escaped and reopened.
 * @param {*} value - Value to pass as one argument.
 * @returns {string} The value, quoted.
 */
const shellArgumentFactory = (value) => `'${`${value ?? ''}`.replaceAll("'", `'\\''`)}'`;

/**
 * Error thrown by `shellExec` on a non-zero exit, with structured process output.
 */
class ShellExecError extends Error {
  constructor(cmd, code, stdout, stderr) {
    super(`shellExec failed (exit=${code}): ${redactSensitiveText(cmd)}`);
    this.name = 'ShellExecError';
    this.cmd = redactSensitiveText(cmd);
    this.code = code;
    this.stdout = stdout;
    this.stderr = stderr;
  }
}
/**
 * Blocks the calling thread for `ms` milliseconds.
 *
 * Retry backoff around the synchronous `shellExec` chains (kubectl exec, pod
 * readiness polling) has no async boundary to await on, so the wait has to
 * block. `Atomics.wait` keeps the CPU idle instead of spinning.
 *
 * @param {number} ms - Milliseconds to block for. Non-positive values are a no-op.
 * @returns {void}
 */
const sleepSync = (ms) => {
  if (!(typeof ms === 'number') || !(ms > 0)) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};
/**
 * Ends this process when its parent ends, so a child does not run on as an orphan of a caller that died. The watch
 * holds no reference: it never keeps the process alive.
 * @param {{intervalMs?: number, code?: number}} [options]
 * @returns {() => void} Stops the watch.
 */
const exitWithParent = ({ intervalMs = 500, code = 129 } = {}) => {
  const parent = process.ppid;
  const timer = setInterval(() => {
    if (process.ppid !== parent) process.exit(code);
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
};

/** The time a stopped process group gets between SIGTERM and SIGKILL, in milliseconds. */
const PROCESS_GROUP_GRACE_MS = 5000;

/**
 * Whether a process group has a member that is not a zombie. Where PID 1 does not reap orphans, as in a container,
 * an ended member stays a zombie and still counts as a member of its group. Linux only: it reads `/proc`.
 * @param {number} pgid
 * @returns {boolean|null} Null where `/proc` shows no member of the group.
 */
const processGroupRuns = (pgid) => {
  let entries = [];
  try {
    entries = fs.readdirSync('/proc');
  } catch {}
  const states = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let stat = '';
    try {
      stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
    } catch {
      continue;
    }
    // The fields after the command name: state, ppid, pgrp and on.
    const [state, , group] = stat.split(') ').pop().split(' ');
    if (group === `${pgid}`) states.push(state);
  }
  return states.length ? states.some((state) => state !== 'Z') : null;
};

/**
 * Stops a process group: SIGTERM to every member, then SIGKILL to the members left after the grace time.
 * @param {number} pgid
 * @param {number} graceMs
 * @returns {Promise<'ended'|'killed'|'remaining'>} `ended`: no member ran after SIGTERM; `killed`: SIGKILL ended
 *   them; `remaining`: a member still runs.
 */
const stopProcessGroup = (pgid, graceMs) =>
  new Promise((resolve) => {
    const send = (signal) => {
      try {
        process.kill(-pgid, signal);
      } catch {}
    };
    send('SIGTERM');
    const deadline = Date.now() + graceMs;
    const poll = () => {
      if (processGroupRuns(pgid) !== true) return resolve('ended');
      if (Date.now() < deadline) return setTimeout(poll, 50);
      send('SIGKILL');
      setTimeout(() => resolve(processGroupRuns(pgid) === true ? 'remaining' : 'killed'), 200);
    };
    poll();
  });

/** The default bound of the standard output and the standard error of one command, in bytes, each. */
const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;

/** The keys the env files set in this process, the shell value each one replaced, and the files read. */
const fileEnv = { keys: new Set(), shell: {}, files: new Set() };

/**
 * Loads an env file into `process.env` once and records each key it sets. Without `override` a shell key stays.
 * @param {string} path
 * @param {{override?: boolean}} [options]
 */
const loadEnvFile = (path, { override = false } = {}) => {
  if (fileEnv.files.has(path)) return;
  fileEnv.files.add(path);
  const shell = { ...process.env };
  const { parsed = {} } = dotenv.config({ path, override, quiet: true });
  for (const key of Object.keys(parsed)) {
    if (!override && key in shell) continue;
    fileEnv.keys.add(key);
    if (key in shell) fileEnv.shell[key] = shell[key];
  }
};

/**
 * An environment without what the env files set: the values the shell gave.
 * @param {Object<string, string>} [env=process.env]
 * @returns {Object<string, string>}
 */
const shellEnvFactory = (env = process.env) => ({
  ...Object.fromEntries(Object.entries(env).filter(([key]) => !fileEnv.keys.has(key))),
  ...fileEnv.shell,
});

/** The standard streams of a child: `inherit` writes its output to the streams of this process. */
const stdioOf = (options) => (options.inherit ? ['pipe', 'inherit', 'inherit'] : ['pipe', 'pipe', 'pipe']);

const stoppedReason = (signal, options) =>
  `stopped by ${signal}${options.timeoutMs ? ` (timeout ${options.timeoutMs}ms)` : ''}`;

/** The error of a failed command: the runtime latches its error status. */
const commandFailure = (line, { code, stdout, stderr, reason }) => {
  latchRuntimeError();
  return new ShellExecError(line, code, stdout, redactSensitiveText(reason || stderr));
};

/**
 * The command policy of a host process, or null: `launch(command, args, options)` returns the launch to run, or
 * `{line, elided: true}` to skip the command; `failure(options)` returns the failure mapping. A product runtime sets none.
 */
let commandPolicy = null;

/**
 * Installs the command policy of a host process. The Underpost CLI installs its execution profiles and its privilege
 * boundary here; every command of this package then goes through them.
 * @param {{launch: Function, failure: Function}|null} policy
 */
const setCommandPolicy = (policy) => {
  commandPolicy = policy;
};

/** The program and arguments of a command as given, and its log line. */
const plainLaunch = (command, args, options) => {
  const line = [command, ...args].map(shellArgumentFactory).join(' ');
  if (!options.disableLog) logger.info('run', redactSensitiveText(line));
  return { line, program: command, argv: args };
};

const launchOf = (command, args, options) =>
  options.launch ?? commandPolicy?.launch(command, args, options) ?? plainLaunch(command, args, options);

const failureOf = (options) => options.failure ?? commandPolicy?.failure(options) ?? commandFailure;

/**
 * Runs a program with its arguments, without a shell.
 * @param {string} command - The program, resolved on PATH.
 * @param {string[]} [args] - Its arguments, passed as they are.
 * @param {Object} [options]
 * @param {string} [options.cwd]
 * @param {Object} [options.env] - The child environment; this process's otherwise.
 * @param {string} [options.input] - Text written to the standard input of the child.
 * @param {number} [options.timeoutMs] - Stops the child with SIGTERM after this time.
 * @param {AbortSignal} [options.signal] - Stops the child with SIGTERM when it aborts.
 * @param {number} [options.maxOutputBytes] - Stops the child with SIGTERM when its standard output or error passes
 *   this size; {@link MAX_OUTPUT_BYTES} otherwise.
 * @param {boolean} [options.silentOnError] - Resolve on a non-zero exit instead of rejecting.
 * @param {boolean} [options.disableLog] - Suppress the command log line.
 * @param {boolean} [options.inherit] - Writes the output of the child to the streams of this process; the result then
 *   holds no output.
 * @param {(name: 'stdout'|'stderr', text: string) => void} [options.onOutput] - Takes each part of the output as it
 *   arrives; the result holds the output too.
 * @param {string} [options.outputFile] - Appends the output of the child to this file; the result then holds no output.
 * @param {boolean} [options.processGroup] - Runs the child in a process group of its own. A stop (`signal`,
 *   `timeoutMs`) then stops every process of the group, and the group ends with the child: SIGTERM, and SIGKILL after
 *   `graceMs`. The error of a stop carries `termination`: why, and whether the group ended.
 * @param {number} [options.graceMs] - With `processGroup`: {@link PROCESS_GROUP_GRACE_MS} otherwise.
 * @returns {Promise<{code:number, stdout:string, stderr:string, elided?:boolean}>}
 */
const runCommand = (command, args = [], options = {}) => {
  if (options.processGroup) return runCommandGroup(command, args, options);
  let launch;
  try {
    launch = launchOf(command, args, options);
  } catch (error) {
    return Promise.reject(error);
  }
  if (launch.elided) return Promise.resolve({ code: 0, stdout: '', stderr: '', elided: true });
  const { line, program, argv } = launch;
  const failure = failureOf(options);
  const file = options.outputFile ? fs.openSync(options.outputFile, 'a', 0o600) : null;
  return new Promise((resolve, reject) => {
    const child = childProcess.spawn(program, argv, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: file !== null ? ['pipe', file, file] : stdioOf(options),
      timeout: options.timeoutMs,
      signal: options.signal,
    });
    // The child holds its own copy of the descriptor.
    if (file !== null) fs.closeSync(file);
    ProcessController.children.add(child);
    const limit = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
    const output = { stdout: '', stderr: '' };
    const bytes = { stdout: 0, stderr: 0 };
    let overflow = '';
    for (const stream of ['stdout', 'stderr'])
      child[stream]?.on('data', (chunk) => {
        if (overflow) return;
        bytes[stream] += chunk.length;
        if (bytes[stream] > limit) {
          overflow = `${stream} passed ${limit} bytes`;
          return child.kill('SIGTERM');
        }
        output[stream] += chunk;
        options.onOutput?.(stream, `${chunk}`);
      });
    const fail = (code, reason) =>
      reject(failure(line, { code, stdout: output.stdout, stderr: output.stderr, reason: overflow || reason }));
    child.on('error', (error) => {
      ProcessController.children.delete(child);
      fail(-1, error.name === 'AbortError' ? 'aborted' : error.message);
    });
    child.on('close', (code, signal) => {
      ProcessController.children.delete(child);
      const { stdout, stderr } = output;
      if (!overflow && (code === 0 || (options.silentOnError && code !== null)))
        return resolve({ code, stdout, stderr });
      if (code === null || overflow) return fail(-1, stoppedReason(signal, options));
      fail(code);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(options.input ?? '');
  });
};

/** {@link runCommand} with `processGroup`: the child leads a process group, and a stop ends the whole group. */
const runCommandGroup = (command, args, options) => {
  let launch;
  try {
    launch = launchOf(command, args, options);
  } catch (error) {
    return Promise.reject(error);
  }
  if (launch.elided) return Promise.resolve({ code: 0, stdout: '', stderr: '', elided: true });
  const { line, program, argv } = launch;
  const failure = failureOf(options);
  if (options.signal?.aborted)
    return Promise.reject(Object.assign(failure(line, { code: -1, reason: 'aborted' }), { termination: null }));
  return new Promise((resolve, reject) => {
    const child = childProcess.spawn(program, argv, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: stdioOf(options),
      detached: true,
    });
    ProcessController.children.add(child);
    const limit = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
    const output = { stdout: '', stderr: '' };
    const bytes = { stdout: 0, stderr: 0 };
    let requested = '';
    let group = null;
    const stop = (reason) => {
      if (requested || !child.pid) return;
      requested = reason;
      group = stopProcessGroup(child.pid, options.graceMs ?? PROCESS_GROUP_GRACE_MS);
    };
    const onAbort = () =>
      stop(`aborted${typeof options.signal.reason === 'string' ? ` by ${options.signal.reason}` : ''}`);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = options.timeoutMs
      ? setTimeout(() => stop(`timeout ${options.timeoutMs}ms`), options.timeoutMs)
      : null;
    for (const stream of ['stdout', 'stderr'])
      child[stream]?.on('data', (chunk) => {
        if (requested) return;
        bytes[stream] += chunk.length;
        if (bytes[stream] > limit) return stop(`${stream} passed ${limit} bytes`);
        output[stream] += chunk;
        options.onOutput?.(stream, `${chunk}`);
      });
    // A process the child leaves behind ends with it.
    child.on('exit', () => {
      if (!requested && processGroupRuns(child.pid) === true) group = stopProcessGroup(child.pid, 0);
    });
    let settled = false;
    const settle = async (code, reason) => {
      if (settled) return;
      settled = true;
      ProcessController.children.delete(child);
      options.signal?.removeEventListener('abort', onAbort);
      if (timer) clearTimeout(timer);
      const ended = group ? await group : 'ended';
      const { stdout, stderr } = output;
      if (!requested && code === 0) return resolve({ code, stdout, stderr });
      if (!requested && options.silentOnError && code !== null) return resolve({ code, stdout, stderr });
      const error = failure(line, { code: requested ? -1 : (code ?? -1), stdout, stderr, reason: requested || reason });
      error.termination = requested ? { reason: requested, group: ended } : null;
      reject(error);
    };
    child.on('error', (error) => settle(-1, error.message));
    child.on('close', (code, signal) => settle(code, code === null ? `stopped by ${signal}` : ''));
    child.stdin.on('error', () => {});
    child.stdin.end(options.input ?? '');
  });
};

/**
 * {@link runCommand} for a caller that cannot await: the same options but `signal`, while the child blocks this
 * thread. `timeoutMs` bounds it. `terminal` gives the child the terminal of this process, for an interactive program.
 * `inputFile` is the standard input in the place of `input`.
 * `outputFile` appends both output streams to a file as the child writes them; the result then holds no output.
 * @param {string} command
 * @param {string[]} [args]
 * @param {Object} [options]
 * @returns {{code:number, stdout:string, stderr:string, elided?:boolean}}
 * @throws {ShellExecError} On a non-zero exit or a timeout, unless `silentOnError` returns the result.
 */
const runCommandSync = (command, args = [], options = {}) => {
  const launch = launchOf(command, args, options);
  if (launch.elided) return { code: 0, stdout: '', stderr: '', elided: true };
  const { line, program, argv } = launch;
  const failure = failureOf(options);
  const file = options.outputFile ? fs.openSync(options.outputFile, 'a', 0o600) : null;
  const source = options.inputFile ? fs.openSync(options.inputFile, 'r') : null;
  let result;
  try {
    result = childProcess.spawnSync(program, argv, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      input: options.input ?? '',
      encoding: 'utf8',
      maxBuffer: options.maxOutputBytes ?? MAX_OUTPUT_BYTES,
      stdio: options.terminal
        ? 'inherit'
        : [source ?? 'pipe', ...(file !== null ? [file, file] : stdioOf(options).slice(1))],
      timeout: options.timeoutMs,
    });
  } finally {
    for (const held of [file, source]) if (held !== null) fs.closeSync(held);
  }
  const { status: code } = result;
  const stdout = result.stdout ?? '';
  const stderr = result.stderr ?? '';
  if (result.error && code === null)
    throw failure(line, {
      code: -1,
      stdout,
      stderr,
      reason:
        result.error.code === 'ETIMEDOUT'
          ? stoppedReason('SIGTERM', options)
          : result.error.code === 'ENOBUFS'
            ? `output passed ${options.maxOutputBytes ?? MAX_OUTPUT_BYTES} bytes`
            : result.error.message,
    });
  if (code === 0 || (options.silentOnError && code !== null)) return { code, stdout, stderr };
  throw failure(line, {
    code: code ?? -1,
    stdout,
    stderr,
    reason: code === null ? stoppedReason(result.signal, options) : '',
  });
};

let globalRoot;

/**
 * The global npm module directory of the user, read once per process.
 * @returns {string} The directory, or an empty string when npm does not answer.
 */
const npmGlobalRoot = () => {
  if (globalRoot !== undefined) return globalRoot;
  try {
    globalRoot = childProcess
      .execFileSync('npm', ['root', '-g'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .trim();
  } catch {
    globalRoot = '';
  }
  return globalRoot;
};

export {
  MAX_OUTPUT_BYTES,
  exitWithParent,
  PROCESS_GROUP_GRACE_MS,
  ProcessController,
  ShellExecError,
  loadEnvFile,
  npmGlobalRoot,
  runCommand,
  processGroupRuns,
  runCommandSync,
  setCommandPolicy,
  shellArgumentFactory,
  shellEnvFactory,
  sleepSync,
};
