/**
 * The cyberia-content commands the Saga Engine runs: the options of a generation, one step of a
 * semantic generation with its model call, the migration of a saga package to the current schema, and
 * its check. Each call runs `bin/cyberia-content.js` of the content sources in a child process, so the
 * engine holds no generator, prompt, option or content rule. A host without content sources runs none
 * of them.
 *
 * @module src/projects/cyberia/saga/content-cli.js
 * @namespace CyberiaSagaContentCli
 */
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { contentRoot, hasContentSources } from '../content/content-artifact.js';
import { contentContract } from '../stats/stat-contract-generator.js';

/** The exit code of a content command whose request cannot run. */
const REFUSED_EXIT = 2;
/** The longest one generation step runs: every LLM attempt at its timeout, and the backoff. */
export const STEP_TIMEOUT_MS = 20 * 60 * 1000;
const CHECK_TIMEOUT_MS = 2 * 60 * 1000;

const httpError = (status, message) => Object.assign(new Error(message), { status, expected: true });

/**
 * Refuses an operation on a host without a content source checkout.
 * @throws {Error} 409 without one.
 * @memberof CyberiaSagaContentCli
 */
export function assertContentSources() {
  if (!hasContentSources())
    throw httpError(409, `${contentRoot()} is not a cyberia-content source checkout: this host cannot author sagas`);
}

/** Runs one content command; resolves its exit code and output. */
const runContent = (args, { signal, timeout, onLine }) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(contentRoot(), 'bin', 'cyberia-content.js'), ...args], {
      cwd: contentRoot(),
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      signal,
      timeout,
      killSignal: 'SIGKILL',
    });
    let out = '';
    let err = '';
    let partial = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (!onLine) return;
      const lines = (partial + chunk).split('\n');
      partial = lines.pop();
      for (const line of lines.filter(Boolean)) onLine(line);
    });
    child.stderr.on('data', (chunk) => (err += chunk));
    child.on('error', reject);
    child.on('close', (code, killed) => resolve({ code, killed, out, err }));
  });

/** A scratch file for one command; the caller removes it. */
const scratchFile = (prefix, value) => {
  const file = path.join(os.tmpdir(), `${prefix}-${randomUUID()}.json`);
  fs.writeFileSync(file, JSON.stringify(value));
  return file;
};

const failureOf = ({ code, killed, out, err }, command) =>
  err.trim() ||
  out.trim().split('\n').pop() ||
  (killed ? `${command} stopped by ${killed}` : `${command} exited with ${code}`);

/**
 * The SHA-256 of the runtime contract this engine generates for cyberia-content: a content source
 * that validates against another one is incompatible.
 * @returns {string}
 * @memberof CyberiaSagaContentCli
 */
export const runtimeContractDigest = () => createHash('sha256').update(contentContract()).digest('hex');

/**
 * The options of a generation: the defaults, the bounds and the accepted values of each option, the
 * models with their thinking levels, and the lore documents. With a request, also its problems and
 * the request with the default of each option it leaves empty: the configuration a generation freezes.
 * @param {Object} [request] - A generation request to check.
 * @returns {Promise<{defaults:Object, limits:Object, models:Object[], problems:string[], effective?:Object}>}
 *   With the value lists of each option: `spaceContexts`, `tones`, `culturalExposures`,
 *   `characterPools`, `factions` and `lore`.
 * @throws {Error} 409 when the content source runs another runtime contract than this engine.
 * @memberof CyberiaSagaContentCli
 */
export async function generatorOptions(request) {
  assertContentSources();
  const file = request ? scratchFile('cyberia-saga-request', request) : null;
  try {
    const result = await runContent(['saga', 'options', ...(file ? ['--request', file] : [])], {
      timeout: CHECK_TIMEOUT_MS,
    });
    if (result.code !== 0) throw new Error(failureOf(result, 'The generation options'));
    const options = JSON.parse(result.out);
    if (options.contract !== runtimeContractDigest())
      throw httpError(
        409,
        'The content source validates against another runtime contract than this engine: run node bin/cyberia stat-contract, then commit and rebuild cyberia-content',
      );
    return options;
  } finally {
    if (file) fs.rmSync(file, { force: true });
  }
}

/**
 * A package in the current schema and canonical form, as cyberia-content normalizes it: a package in
 * canonical form comes back as it is, and `{ saga }` alone becomes the empty package of that saga.
 * @param {Object} pkg - A saga package, or `{ saga: { code, name, description } }`.
 * @returns {Promise<Object>} The package.
 * @memberof CyberiaSagaContentCli
 */
export async function migrateSagaPackage(pkg) {
  assertContentSources();
  const file = scratchFile('cyberia-saga-migrate', pkg);
  try {
    const result = await runContent(['saga', 'migrate', '--file', file], { timeout: CHECK_TIMEOUT_MS });
    if (result.code !== 0) throw new Error(failureOf(result, 'The saga migration'));
    return JSON.parse(result.out).package;
  } finally {
    fs.rmSync(file, { force: true });
  }
}

/** The prefix of the line `saga step` prints before each model call, the call as JSON after it. */
const CALL_LINE = 'saga-call ';

/**
 * Runs the next step of a generation state.
 * @param {Object} state - A generation state of cyberia-content.
 * @param {Object} [params]
 * @param {AbortSignal} [params.signal] - Stops the step.
 * @param {(line:string)=>void} [params.onLine] - Receives each line the step logs.
 * @param {(call:Object)=>void} [params.onCall] - Receives each model call of the step before it is sent.
 * @returns {Promise<Object>} The state after the step: `call` holds its model call, or null.
 * @throws {RangeError} When the request cannot run: a retry meets the same refusal.
 * @memberof CyberiaSagaContentCli
 */
export async function runGenerationStep(state, { signal, onLine = () => {}, onCall = () => {} } = {}) {
  assertContentSources();
  const file = scratchFile('cyberia-saga-step', state);
  const line = (text) => (text.startsWith(CALL_LINE) ? onCall(JSON.parse(text.slice(CALL_LINE.length))) : onLine(text));
  try {
    const result = await runContent(['saga', 'step', '--state', file], {
      signal,
      timeout: STEP_TIMEOUT_MS,
      onLine: line,
    });
    if (result.code === 0) return JSON.parse(fs.readFileSync(file, 'utf8'));
    const message = failureOf(result, 'The generation step');
    throw result.code === REFUSED_EXIT ? new RangeError(message) : new Error(message);
  } finally {
    fs.rmSync(file, { force: true });
    fs.rmSync(`${file}.next`, { force: true });
  }
}

/**
 * Checks a saga package against the content source, as `validate` would after it is written.
 * @param {Object} pkg - A saga package.
 * @returns {Promise<{findings:Array<{id:string,message:string}>, compiled?:Object, context?:Object}>}
 * @memberof CyberiaSagaContentCli
 */
export async function checkSagaPackage(pkg) {
  assertContentSources();
  const file = scratchFile('cyberia-saga-check', pkg);
  try {
    const result = await runContent(['saga', 'check', '--file', file], { timeout: CHECK_TIMEOUT_MS });
    if (result.code !== 0) throw new Error(failureOf(result, 'The saga check'));
    return JSON.parse(result.out);
  } finally {
    fs.rmSync(file, { force: true });
  }
}
