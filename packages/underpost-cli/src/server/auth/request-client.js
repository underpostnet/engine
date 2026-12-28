/**
 * The sender of executor requests. Over SSH with a pinned host key it asks the node for its status, signs one request
 * assertion with the login key of the binding the node reports, and sends the request. The node runs only its
 * executor for that key, so nothing else reaches it. It imports no package: the root workstation, a CI runner and a
 * job image send requests with the same code, with `ssh` and `ssh-keygen` only.
 * @module packages/underpost-cli/src/server/auth/request-client.js
 * @namespace AuthRequestClient
 */

import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { EXECUTOR_ACTIONS } from './executor-actions.js';
import { REQUEST_NAMESPACE, assertionText, requestAssertion } from './request-assertion.js';

const refusal = (message) => Object.assign(new Error(`[auth] ${message}`), { expected: true });

/** The most output a request keeps for its result. */
const OUTPUT_LIMIT = 4 * 1024 * 1024;

/** The `ssh` options that end a connection whose node does not answer for two minutes. */
const SSH_KEEP_ALIVE = Object.freeze(['-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=8']);

/**
 * The `ssh` arguments of a connection: the key only, no prompt, the host key checked against `knownHosts`.
 * @param {{host: string, port: number, user: string, keyPath: string, knownHosts: string, keepAlive?: boolean}}
 *   connection - `knownHosts`: the value of `UserKnownHostsFile`; `keepAlive` ends a connection whose node does not
 *   answer for two minutes, for a request the operator watches.
 * @returns {string[]}
 * @memberof AuthRequestClient
 */
const requestSshArguments = ({ host, port, user, keyPath, knownHosts, keepAlive = false }) => [
  '-i',
  keyPath,
  '-o',
  'IdentitiesOnly=yes',
  '-o',
  'BatchMode=yes',
  '-o',
  'StrictHostKeyChecking=yes',
  '-o',
  `UserKnownHostsFile=${knownHosts}`,
  '-o',
  'LogLevel=ERROR',
  ...(keepAlive ? SSH_KEEP_ALIVE : []),
  '-T',
  '-p',
  `${port}`,
  `${user}@${host}`,
  'underpost-request',
];

/**
 * Sends one line to the executor of a node. `stream` receives its output as it arrives: `true` copies it here, a
 * function `(name, text)` writes it, and `(name, text, true)` ends it. `file` takes the bytes of stdout instead. `sent`
 * receives the count of each chunk of the body that leaves. `signal` ends the request.
 */
const exchange = ({
  connection,
  line,
  body = '',
  stream = false,
  file = '',
  sent,
  signal,
  spawn = childProcess.spawn,
}) =>
  new Promise((resolve, reject) => {
    const child = spawn('ssh', requestSshArguments(connection), { stdio: ['pipe', 'pipe', 'pipe'], signal });
    const output = { stdout: '', stderr: '' };
    const write = typeof stream === 'function' ? stream : stream ? (name, text) => process[name].write(text) : null;
    const saved = file ? fs.createWriteStream(file, { flags: 'wx', mode: 0o600 }) : null;
    saved?.on('error', reject);
    if (saved) child.stdout.pipe(saved);
    for (const name of saved ? ['stderr'] : ['stdout', 'stderr'])
      child[name].on('data', (chunk) => {
        write?.(name, `${chunk}`);
        if (output[name].length < OUTPUT_LIMIT) output[name] += chunk;
      });
    child.on('error', reject);
    child.on('close', (code) => {
      for (const name of ['stdout', 'stderr']) write?.(name, '', true);
      const done = () => resolve({ code: code ?? 1, ...output });
      if (saved) saved.end(done);
      else done();
    });
    // A refusal closes stdin before the body ends: the exit code reports it.
    child.stdin.on('error', () => {});
    const files = (Array.isArray(body) ? body : [body]).filter(Boolean);
    if (!files.length) return child.stdin.end(`${line}\n`);
    child.stdin.write(`${line}\n`);
    const next = (index) => {
      if (index === files.length) return child.stdin.end();
      fs.createReadStream(files[index])
        .on('error', reject)
        .on('data', (chunk) => sent?.(chunk.length))
        .on('end', () => next(index + 1))
        .pipe(child.stdin, { end: false });
    };
    next(0);
  });

/**
 * The status the executor of a node reports for the account of a connection: the node, the account, its binding, the
 * policy and the catalog the node holds.
 * @param {{connection: object, spawn?: Function}} params
 * @returns {Promise<object>}
 * @memberof AuthRequestClient
 */
const requestStatus = async ({ connection, spawn }) => {
  const { code, stdout, stderr } = await exchange({
    connection,
    line: JSON.stringify({ action: 'status', args: {} }),
    spawn,
  });
  if (code !== 0) throw refusal(`the executor of ${connection.host} refused status: ${`${stderr}`.trim().slice(-500)}`);
  try {
    return JSON.parse(stdout);
  } catch {
    throw refusal(`the executor of ${connection.host} answered no status`);
  }
};

/** The SHA-256 fingerprint of a key file, as `ssh-keygen -l` prints it. */
const keyFingerprint = (keyPath) => {
  const result = childProcess.spawnSync('ssh-keygen', ['-l', '-E', 'sha256', '-f', keyPath], { encoding: 'utf8' });
  const fingerprint = /SHA256:[A-Za-z0-9+/]+/.exec(`${result.stdout}`)?.[0];
  if (!fingerprint) throw refusal(`${keyPath} holds no SSH key`);
  return fingerprint;
};

/**
 * Signs an assertion with a key file (a private key, or a `.pub` of a key the SSH agent holds).
 * @param {{assertion: object, keyPath: string}} params
 * @returns {string} The armored signature.
 * @memberof AuthRequestClient
 */
const signAssertion = ({ assertion, keyPath }) => {
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-request-'));
  try {
    const file = nodePath.join(scratch, 'request.json');
    fs.writeFileSync(file, assertionText(assertion), { mode: 0o600 });
    const result = childProcess.spawnSync(
      'ssh-keygen',
      ['-q', '-Y', 'sign', '-n', REQUEST_NAMESPACE, '-f', keyPath, file],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    if (result.status !== 0) throw refusal(`ssh-keygen did not sign the request: ${`${result.stderr}`.trim()}`);
    return fs.readFileSync(`${file}.sig`, 'utf8');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
};

/**
 * Sends one signed request to the executor of a node and waits for its end.
 * @param {{connection: object, action: string, args?: object, body?: string|string[],
 *   operations?: (status: object) => Promise<Array<{operation: string, scope: object}>>, stream?: boolean|Function,
 *   output?: string, sent?: (bytes: number) => void, signal?: AbortSignal, expect?: (status: object) => void,
 *   spawn?: Function, now?: Date}} params - `body`: the files
 *   streamed after the request line, in order (`image-import`, `release-build`, `deployment-set`); `operations`: the
 *   operations of a `cli` request, which the sender resolves for the node the status names; `output`: a new file that
 *   takes the bytes of stdout (`release-build` fetch); `sent` counts the bytes of the body that leave; `signal` ends the
 *   request; `expect` refuses a status before anything is signed.
 * @returns {Promise<{ok: boolean, code: number, stdout: string, stderr: string, status: object, requestId: string}>}
 * @memberof AuthRequestClient
 */
const sendRequest = async ({
  connection,
  action,
  args = {},
  body = '',
  operations,
  stream = false,
  output = '',
  sent,
  signal,
  expect,
  spawn,
  now,
}) => {
  const contract = EXECUTOR_ACTIONS[action];
  if (!contract?.signed) throw refusal(`${action} is no signed executor action`);
  const problems = contract.args(args);
  if (problems.length) throw refusal(`the ${action} request is invalid: ${problems.join('; ')}`);
  const status = await requestStatus({ connection, spawn });
  if (!status?.binding) throw refusal(`${connection.user}@${connection.host} has no binding on node ${status?.nodeId}`);
  expect?.(status);
  const fingerprint = keyFingerprint(connection.keyPath);
  if (fingerprint !== status.binding.fingerprint)
    throw refusal(`${connection.keyPath} is ${fingerprint}; the binding there holds ${status.binding.fingerprint}`);
  const assertion = requestAssertion({
    status,
    action,
    args,
    operations: operations ? await operations(status) : contract.operations(args, status),
    now,
  });
  const signature = signAssertion({ assertion, keyPath: connection.keyPath });
  const result = await exchange({
    connection,
    line: JSON.stringify({ action, args, assertion, signature }),
    body,
    stream,
    file: output,
    sent,
    signal,
    spawn,
  });
  return { ok: result.code === 0, ...result, status, requestId: assertion.requestId };
};

export { SSH_KEEP_ALIVE, keyFingerprint, requestSshArguments, requestStatus, sendRequest, signAssertion };
