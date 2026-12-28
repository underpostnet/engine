/**
 * Module for managing logger control and configuration
 * @module @underpostnet/runtime/logging
 */

'use strict';

import winston from 'winston';
import { colorize, color } from 'json-colorizer';
import colors from 'colors';
import v8 from 'v8';

// Colors reach a terminal only; NO_COLOR turns them off and FORCE_COLOR on.
/** A string without its terminal color codes. */
const clearTerminalStringColor = (text) => text.replace(/\x1b\[[0-9;]*m/g, '');

/** A byte count in binary units. */
const formatBytes = (bytes, decimals = 2) => {
  if (!+bytes) return '0 Bytes';
  const sizes = ['Bytes', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB', 'ZiB', 'YiB'];
  const index = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${parseFloat((bytes / Math.pow(1024, index)).toFixed(Math.max(decimals, 0)))} ${sizes[index]}`;
};

/** The directory of the log files: `UNDERPOST_LOG_DIR`, else `logs` under the working directory. */
const logDirectory = () => process.env.UNDERPOST_LOG_DIR || 'logs';

const terminalColors = process.env.NO_COLOR
  ? false
  : process.env.FORCE_COLOR
    ? process.env.FORCE_COLOR !== '0'
    : Boolean(process.stdout.isTTY);
if (terminalColors) colors.enable();
else colors.disable();

// Define your severity levels.
// With them, You can create log files,
// see or hide levels based on the running ENV.
const levels = {
  error: 0,
  warn: 1,
  info: 2,
  http: 3,
  debug: 4,
};

/** The levels every terminal transport writes to stderr: one object all of them share, empty until a JSON command runs. */
const stderrLevels = {};

/**
 * Writes every log line of this process to stderr, so stdout carries one machine document: a `--json` command calls it.
 * @memberof module:@underpostnet/runtime/logging
 */
const routeLogsToStderr = () => {
  for (const name of Object.keys(levels)) stderrLevels[name] = true;
};

/**
 * True after {@link routeLogsToStderr}: stdout carries one document of the command.
 * @returns {boolean}
 * @memberof module:@underpostnet/runtime/logging
 */
const logsOnStderr = () => Object.keys(stderrLevels).length > 0;

/** A terminal transport that follows {@link routeLogsToStderr}. */
const terminalTransportFactory = () => Object.assign(new winston.transports.Console(), { stderrLevels });

/**
 * The `level` function determines the logging level based on the provided `logLevel` parameter or defaults to 'info'.
 * @param {string} logLevel - The logging level to be used. If not provided, it defaults to 'info'.
 * @returns {string} The logging level to be used for the logger.
 */
const level = (logLevel = '') => logLevel || 'info';

const REDACTED = '[REDACTED]';
const CONFIG_NAME_SOURCE = '[A-Za-z_][A-Za-z0-9_.-]*';
// Single-quoted alternatives also match a word quoted again inside `sh -c '…'`.
const SENSITIVE_VALUE_SOURCE = String.raw`(?:'\\''(?:[^'\r\n]|'\\''\\'\\'''\\'')*'\\''|'(?:[^'\r\n]|'\\'')*'|"[^"\r\n]*"|[^\s;&|]+)`;
const SENSITIVE_WORDS = new Set([
  'authorization',
  'cookie',
  'credential',
  'pass',
  'passwd',
  'password',
  'secret',
  'token',
]);
const SENSITIVE_COMPOUNDS = ['apikey', 'privatekey', 'accesskey', 'sessionid', 'mysqlpwd', 'mariadbpwd'];
/** The credential formats a provider issues: each is a secret wherever it appears. */
const CREDENTIAL_TOKEN_SOURCE = [
  'gh[pousr]_[A-Za-z0-9]{20,}',
  'github_pat_[A-Za-z0-9_]{20,}',
  'glpat-[A-Za-z0-9_-]{20,}',
  'xox[baprs]-[A-Za-z0-9-]{10,}',
  'AKIA[0-9A-Z]{16}',
  'sk-ant-[A-Za-z0-9_-]{20,}',
  'sk-(?:proj-)?[A-Za-z0-9_-]{32,}',
  'AIza[0-9A-Za-z_-]{35}',
  'hf_[A-Za-z0-9]{30,}',
  'eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+',
].join('|');
const PRIVATE_KEY_HEADER_SOURCE = '-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----';
const PRIVATE_KEY_BLOCK = new RegExp(`${PRIVATE_KEY_HEADER_SOURCE}[\\s\\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----`, 'g');
/**
 * A value adjacent to a sensitive name, separated by nothing but whitespace, is only treated as
 * the secret when it is shaped like one: long enough, and carrying a digit, a capital, or a
 * separator. Prose reads the same way — `token verification failed` — and redacting the next
 * word of every sentence would cost more than it protects.
 */
const CREDENTIAL_SHAPED = /^(?=.{12,}$)(?=.*[0-9A-Z_-])[A-Za-z0-9_-]+$/;
// A long command-line option names a flag, never a credential.
const LONG_OPTION = /^--[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const sensitiveField = (key) => {
  const words = `${key || ''}`
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const compact = words.join('');
  return (
    words.some((word) => SENSITIVE_WORDS.has(word)) ||
    SENSITIVE_COMPOUNDS.some((compound) => compact.endsWith(compound))
  );
};

/**
 * Redacts a value that follows a sensitive name with nothing but whitespace between them.
 *
 * Service errors report credentials this way — `Invalid api_key 4778…` — so the pair reaches a
 * log through a message rather than through a command or a structured field, which is what every
 * other rule matches on. The candidate is looked ahead rather than consumed: a plain match would
 * take `Invalid api_key` as its own name/value pair and advance past the real one behind it.
 * @param {string} text - Text to scan.
 * @returns {string} The text with adjacent credentials redacted.
 */
const redactAdjacentCredentials = (text) => {
  const pairs = new RegExp(`(${CONFIG_NAME_SOURCE})([ \\t]+)(?=([A-Za-z0-9_-]+)(?![\\w-]))`, 'g');
  let out = '';
  let cursor = 0;
  for (const match of text.matchAll(pairs)) {
    const [, key, separator, candidate] = match;
    const valueStart = match.index + key.length + separator.length;
    if (valueStart < cursor) continue;
    if (!sensitiveField(key) || !CREDENTIAL_SHAPED.test(candidate) || LONG_OPTION.test(candidate)) continue;
    out += text.slice(cursor, valueStart) + REDACTED;
    cursor = valueStart + candidate.length;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
};

/**
 * Redacts the value of each sensitive `-name value` or `--name=value` flag.
 *
 * Only a redacted value is consumed. The scan reads every other value as text, so a credential
 * inside `sh -c '<command>'` is still found.
 * @param {string} text - Text to scan.
 * @returns {string} The text with sensitive flag values redacted.
 */
const redactSensitiveFlags = (text) => {
  const flags = new RegExp(`(\\s--?)(${CONFIG_NAME_SOURCE})(=|\\s+)(?=(${SENSITIVE_VALUE_SOURCE}))`, 'g');
  let out = '';
  let cursor = 0;
  for (const match of text.matchAll(flags)) {
    const [flag, , key, , secret] = match;
    if (match.index < cursor || !sensitiveField(key)) continue;
    const valueStart = match.index + flag.length;
    out += text.slice(cursor, valueStart) + REDACTED;
    cursor = valueStart + secret.length;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
};

const redactSensitiveText = (value = '') =>
  redactAdjacentCredentials(
    redactSensitiveFlags(
      `${value ?? ''}`
        .replace(PRIVATE_KEY_BLOCK, REDACTED)
        .replace(new RegExp(`\\b(?:${CREDENTIAL_TOKEN_SOURCE})\\b`, 'g'), REDACTED)
        .replace(/([a-z][a-z0-9+.-]*\\?:(?:\\?\/){2})(?:(?:\\.)|[^/\\\s@])+(\\?@)/gi, '$1***$2')
        .replace(/\b(x-access-token\\?:)[^\s"']+?(?=\\?@github\.com\b)/gi, '$1***')
        // OAuth 2.0 redirect parameters: the authorization code and the request state.
        .replace(/([?&](?:code|state)=)[^&#\s"']+/g, `$1${REDACTED}`)
        .replace(
          /((?:"|')?(?:authorization|proxy-authorization)(?:"|')?\s*:\s*)(?:"[^"]*"|'[^']*'|(?:bearer|basic)\s+\S+|\S+)/gi,
          `$1"${REDACTED}"`,
        )
        .replace(
          new RegExp(
            `(\\b(?:host|app|state|secret)\\s+set\\s+)(${CONFIG_NAME_SOURCE})(\\s+)(${SENSITIVE_VALUE_SOURCE})`,
            'gi',
          ),
          (match, prefix, key, separator) => (sensitiveField(key) ? `${prefix}${key}${separator}${REDACTED}` : match),
        ),
    )
      .replace(
        new RegExp(`(^|\\s)(-p)(\\s*)(${SENSITIVE_VALUE_SOURCE})`, 'gi'),
        (match, prefix, flag, separator, secret) =>
          secret.startsWith('-') ? match : `${prefix}${flag}${separator}${REDACTED}`,
      )
      .replace(
        new RegExp(`\\b(${CONFIG_NAME_SOURCE})(\\s*=\\s*)(${SENSITIVE_VALUE_SOURCE})`, 'gi'),
        (match, key, separator) => (sensitiveField(key) ? `${key}${separator}${REDACTED}` : match),
      )
      .replace(
        new RegExp(`((?:"|')?)(${CONFIG_NAME_SOURCE})((?:"|')?\\s*:\\s*)(${SENSITIVE_VALUE_SOURCE})`, 'gi'),
        (match, quote, key, separator) => (sensitiveField(key) ? `${quote}${key}${separator}"${REDACTED}"` : match),
      ),
  );

const serializeLogValue = (value) => {
  const seen = new WeakSet();
  const serialized = JSON.stringify(
    value,
    (key, current) => {
      if (key && sensitiveField(key)) return REDACTED;
      if (typeof current === 'string') return redactSensitiveText(current);
      if (typeof current === 'bigint') return `${current}`;
      if (typeof current === 'function') return `[Function: ${current.name || 'anonymous'}]`;
      if (current instanceof Error)
        return Object.fromEntries(Object.getOwnPropertyNames(current).map((name) => [name, current[name]]));
      if (typeof current === 'object' && current !== null) {
        if (seen.has(current)) return '[Circular]';
        seen.add(current);
      }
      return current;
    },
    4,
  );
  return serialized === undefined ? redactSensitiveText(`${value ?? ''}`) : serialized;
};

// Define different colors for each level.
// Colors make the log message more visible,
// adding the ability to focus or ignore messages.

// Tell winston that you want to link the colors
// defined above to the severity levels.
winston.addColors({
  error: 'red',
  warn: 'yellow',
  info: 'green',
  http: 'magenta',
  debug: 'white',
});

// Chose the aspect of your log customizing the log format.
const loggerFormatFactory = (meta) =>
  winston.format.combine(
    // winston.format.errors({ stack: true }),
    // The time of each line is UTC, in ISO 8601.
    winston.format.timestamp(),
    ...(terminalColors ? [winston.format.colorize({ all: true })] : []),
    // Define the format of the message showing the timestamp, the level and the message
    winston.format.printf((info) => {
      const splatKey = Symbol.for('splat');
      const splat = info[splatKey];
      const hasSplat = Array.isArray(splat) && splat.length > 0 && splat[0] !== undefined;
      const splatStr = hasSplat ? serializeLogValue(splat[0]) : '';
      const message = redactSensitiveText(
        info.message instanceof Error ? info.message.stack || info.message.message : info.message,
      );
      return `${`[${meta}]`.green} ${info.timestamp} ${info.level} ${
        hasSplat
          ? `${clearTerminalStringColor(message)}: ${
              terminalColors
                ? colorize(splatStr, {
                    colors: {
                      StringKey: color.green,
                      StringLiteral: color.magenta,
                      NumberLiteral: color.red,
                      BooleanLiteral: color.cyan,
                      NullLiteral: color.white,
                    },
                  })
                : splatStr
            }`
          : message
      }`;
    }),
  );

/**
 * Logs information about the current process environment to the console.
 *
 * This function is used to log details about
 * the execution context, such as command-line arguments,
 * environment variables, and the maximum available heap space size.
 *
 * @param {winston.Logger} logger - A pre-configured Winston logger object.
 */
const setUpInfo = async (logger = new winston.Logger()) => {
  logger.info('argv', process.argv);
  logger.info('cwd', process.cwd());
  logger.info('platform', process.platform);
  logger.info('env', process.env.NODE_ENV);
  logger.info('--max-old-space-size', {
    total_available_size: formatBytes(v8.getHeapStatistics().total_available_size),
  });
};

/**
 * The function `loggerFactory` creates a logger instance with specified transports for printing out
 * messages.
 * @param meta - The `meta` parameter in the `loggerFactory` function is used to extract the last part
 * of a URL and use it to create log files in a specific directory.
 * @param logLevel - Specify the logging level for the logger instance. e.g., 'error', 'warn', 'info', 'debug'.
 * @param enableFileLogs - Whether to write logs to files. Defaults to the value of the `ENABLE_FILE_LOGS` environment variable.
 * @returns {underpostLogger} The `loggerFactory` function returns a logger instance created using Winston logger
 * library. The logger instance is configured with various transports for printing out messages to
 * different destinations such as the terminal, error.log file, and all.log file. The logger instance
 * also has a method `setUpInfo` attached to it for setting up additional information.
 */
const loggerFactory = (
  meta = { url: '' },
  logLevel = '',
  enableFileLogs = process.env.ENABLE_FILE_LOGS === 'true' || process.env.ENABLE_FILE_LOGS === true,
) => {
  meta = meta.url.split('/').pop();
  // Define which transports the logger must use to print out messages.
  // In this example, we are using three different transports
  const transports = [
    // Allow the use the terminal to print the messages
    terminalTransportFactory(),
    // Optionally write log files when enableFileLogs is true
    ...(enableFileLogs
      ? [
          // Allow to print all the error level messages inside the error.log file
          new winston.transports.File({
            filename: `${logDirectory()}/${meta}/error.log`,
            level: 'error',
          }),
          // Allow to print all the error messages inside the all.log file
          // (also includes error logs that are also printed inside error.log)
          new winston.transports.File({ filename: `${logDirectory()}/${meta}/all.log` }),
        ]
      : []),
  ];

  // Create the logger instance that has to be exported
  // and used to log messages.
  const logger = winston.createLogger({
    defaultMeta: meta,
    level: level(logLevel),
    levels,
    format: loggerFormatFactory(meta),
    transports,
    // exceptionHandlers: [new winston.transports.File({ filename: 'exceptions.log' })],
    // rejectionHandlers: [new winston.transports.File({ filename: 'rejections.log' })],
    // exitOnError: false,
  });
  /**
   * The returned logger is a real Winston logger instance with an extra `setUpInfo` method.
   *
   * @typedef {winston.Logger & {
   *  setUpInfo: (logger?: winston.Logger) => Promise<void>
   * }} underpostLogger
   */
  logger.setUpInfo = () => setUpInfo(logger);
  // Winston writes its record into a lone Error: it gets a child of the error, so the caller's error stays as it was.
  for (const name of Object.keys(levels)) {
    const write = logger[name];
    logger[name] = (...args) =>
      write.apply(logger, args.length === 1 && args[0] instanceof Error ? [Object.create(args[0])] : args);
  }

  return logger;
};

/**
 * An HTTP request log middleware for Express and `node:http`: one line per finished request at the `http` level,
 * `<remote address> <method> <host><url> <status> <content length> - <response time> ms`.
 * @param {Object} meta - An object containing metadata, such as the URL, to be used in the logger.
 * @param {string} logLevel - The logging level to be used for the logger (e.g., 'error', 'warn', 'info', 'debug').
 * @param {Function} skip - `(req, res) => boolean`, read when the response finishes: true logs nothing.
 * @param {boolean} enableFileLogs - Whether to write logs to files.
 * @returns {Function} `(req, res, next)`.
 */
const loggerMiddleware = (
  meta = { url: '' },
  logLevel = 'info',
  skip = (req, res) => process.env.NODE_ENV === 'production',
  enableFileLogs = process.env.ENABLE_FILE_LOGS === 'true' || process.env.ENABLE_FILE_LOGS === true,
) => {
  const logger = loggerFactory(meta, logLevel, enableFileLogs);
  return (req, res, next) => {
    const started = process.hrtime.bigint();
    res.once('finish', () => {
      if (skip(req, res)) return;
      const milliseconds = (Number(process.hrtime.bigint() - started) / 1e6).toFixed(3);
      logger.http(
        `${req.ip ?? req.socket?.remoteAddress ?? '-'} ${req.method} ${req.headers.host ?? '-'}` +
          `${req.originalUrl ?? req.url} ${res.statusCode} ${res.getHeader('content-length') ?? '-'} - ${milliseconds} ms`,
      );
    });
    next();
  };
};

/**
 * Runs one operation and logs one record of it when it ends: an id, the context, what the operation
 * added to the record, its duration, and its outcome with the `reason` of a failure. The record goes
 * through the redaction of every log line, so it never holds a credential.
 * @param {object} logger - A logger of {@link loggerFactory}.
 * @param {string} operation - The operation name, e.g. `git push`.
 * @param {object} context - What the operation acts on.
 * @param {(record: object) => *} run - The operation; it may add fields to `record`. It may return a promise.
 * @returns {*} What `run` returns.
 */
const traceOperation = (logger, operation, context, run) => {
  const record = { operationId: crypto.randomUUID(), ...context };
  const started = Date.now();
  const done = (result) => {
    logger.info(operation, { ...record, status: 'ok', durationMs: Date.now() - started });
    return result;
  };
  const failed = (error) => {
    logger.error(operation, {
      ...record,
      status: 'failed',
      reason: error.reason || 'error',
      error: error.message,
      durationMs: Date.now() - started,
    });
    throw error;
  };
  let result;
  try {
    result = run(record);
  } catch (error) {
    return failed(error);
  }
  return typeof result?.then === 'function' ? result.then(done, failed) : done(result);
};

const underpostASCII = () => `

██╗░░░██╗███╗░░██╗██████╗░███████╗██████╗░██████╗░░█████╗░░██████╗████████╗
██║░░░██║████╗░██║██╔══██╗██╔════╝██╔══██╗██╔══██╗██╔══██╗██╔════╝╚══██╔══╝
██║░░░██║██╔██╗██║██║░░██║█████╗░░██████╔╝██████╔╝██║░░██║╚█████╗░░░░██║░░░
██║░░░██║██║╚████║██║░░██║██╔══╝░░██╔══██╗██╔═══╝░██║░░██║░╚═══██╗░░░██║░░░
╚██████╔╝██║░╚███║██████╔╝███████╗██║░░██║██║░░░░░╚█████╔╝██████╔╝░░░██║░░░
░╚═════╝░╚═╝░░╚══╝╚═════╝░╚══════╝╚═╝░░╚═╝╚═╝░░░░░░╚════╝░╚═════╝░░░░╚═╝░░░
                                                `;

const actionInitLog = () =>
  console.log(
    underpostASCII() +
      `
    https://www.nexodev.org/docs
`,
  );

export {
  CREDENTIAL_TOKEN_SOURCE,
  PRIVATE_KEY_HEADER_SOURCE,
  REDACTED,
  actionInitLog,
  loggerFactory,
  loggerFormatFactory,
  loggerMiddleware,
  logsOnStderr,
  redactSensitiveText,
  routeLogsToStderr,
  sensitiveField,
  serializeLogValue,
  setUpInfo,
  traceOperation,
  underpostASCII,
};
