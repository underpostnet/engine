/**
 * The process of a runtime: signal handling and exit, and commands run as an argument vector, never through a shell
 * and never with more privileges than this process has.
 * @module @underpost/runtime/process
 */
import childProcess from 'node:child_process';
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
 * @param {boolean} [options.silentOnError] - Resolve on a non-zero exit instead of rejecting.
 * @param {boolean} [options.disableLog] - Suppress the command log line.
 * @returns {Promise<{code:number, stdout:string, stderr:string, elided?:boolean}>}
 */
const runCommand = (command, args = [], options = {}) => {
  let launch;
  try {
    launch = launchOf(command, args, options);
  } catch (error) {
    return Promise.reject(error);
  }
  if (launch.elided) return Promise.resolve({ code: 0, stdout: '', stderr: '', elided: true });
  const { line, program, argv } = launch;
  const failure = failureOf(options);
  return new Promise((resolve, reject) => {
    const child = childProcess.spawn(program, argv, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: options.timeoutMs,
      signal: options.signal,
    });
    ProcessController.children.add(child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const fail = (code, reason) => reject(failure(line, { code, stdout, stderr, reason }));
    child.on('error', (error) => {
      ProcessController.children.delete(child);
      fail(-1, error.name === 'AbortError' ? 'aborted' : error.message);
    });
    child.on('close', (code, signal) => {
      ProcessController.children.delete(child);
      if (code === 0 || (options.silentOnError && code !== null)) return resolve({ code, stdout, stderr });
      if (code === null) return fail(-1, stoppedReason(signal, options));
      fail(code);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(options.input ?? '');
  });
};

/**
 * {@link runCommand} for a caller that cannot await: the same options but `signal`, while the child blocks this
 * thread. `timeoutMs` bounds it.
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
  const result = childProcess.spawnSync(program, argv, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    input: options.input ?? '',
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: options.timeoutMs,
  });
  const { status: code, stdout = '', stderr = '' } = result;
  if (result.error && code === null)
    throw failure(line, {
      code: -1,
      stdout,
      stderr,
      reason: result.error.code === 'ETIMEDOUT' ? stoppedReason('SIGTERM', options) : result.error.message,
    });
  if (code === 0 || (options.silentOnError && code !== null)) return { code, stdout, stderr };
  throw failure(line, {
    code: code ?? -1,
    stdout,
    stderr,
    reason: code === null ? stoppedReason(result.signal, options) : '',
  });
};

export {
  ProcessController,
  ShellExecError,
  runCommand,
  runCommandSync,
  setCommandPolicy,
  shellArgumentFactory,
  sleepSync,
};
