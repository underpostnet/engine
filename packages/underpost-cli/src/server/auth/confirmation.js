/**
 * The confirmation of a destructive operation. The root-workstation authority signs, with its master key, one
 * invocation of one actor on one node: its operations and their scope, the digest of the invocation, the policy and
 * catalog digests, a nonce and an expiry. The node verifies it against its trust anchor and runs it once. No flag
 * confirms an operation.
 * @module packages/underpost-cli/src/server/auth/confirmation.js
 * @namespace AuthConfirmation
 */

import crypto from 'node:crypto';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import { canonicalJson } from '../runtime/canonical-json.js';
import { runCommandSync } from '../runtime/process.js';
import { signReleaseFile, verifyReleaseFile } from '../release/private-release-manifest.js';

const CONFIRMATION_PROTOCOL = 1;
const CONFIRMATION_NAMESPACE = 'underpost-confirmation';

/** The environment variable that names the signed confirmation file of an invocation. */
const CONFIRMATION_ENV = 'UNDERPOST_CONFIRMATION';

/** The longest a confirmation lives, and the clock skew its issue time may have. */
const MAX_CONFIRMATION_MS = 30 * 60 * 1000;
const CLOCK_SKEW_MS = 60 * 1000;

/**
 * The sha256 of one invocation: its command path, arguments and options.
 * @param {{path: string, args?: Array<*>, options?: object}} invocation
 * @returns {string}
 * @memberof AuthConfirmation
 */
const invocationDigestOf = ({ path, args = [], options = {} }) =>
  crypto
    .createHash('sha256')
    .update(canonicalJson({ path, args, options: JSON.parse(JSON.stringify(options)) }))
    .digest('hex');

/**
 * The request of a confirmation: the invocation and what the authority reads before it signs.
 * @param {{principalId: string, nodeId: string, invocation: object, operations: Array<{operation: string,
 *   scope: object}>, policy: {revision: number, digest: string}, catalog: string}} params
 * @returns {object}
 * @memberof AuthConfirmation
 */
const confirmationRequestOf = ({ principalId, nodeId, invocation, operations, policy, catalog }) => ({
  protocol: CONFIRMATION_PROTOCOL,
  principalId,
  nodeId,
  invocation: {
    path: invocation.path,
    args: invocation.args ?? [],
    options: JSON.parse(JSON.stringify(invocation.options ?? {})),
    digest: invocationDigestOf(invocation),
  },
  operations: operations.map(({ operation, scope }) => ({ operation, scope })),
  policy: { revision: policy.revision, digest: policy.digest },
  catalog,
});

/** Writes a document and its signature to a scratch directory, runs `use` and removes the directory. */
const withScratch = (document, signature, use) => {
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-confirmation-'));
  try {
    const file = nodePath.join(scratch, 'confirmation.json');
    fs.writeFileSync(file, canonicalJson(document), { mode: 0o600 });
    if (signature !== undefined) fs.writeFileSync(`${file}.sig`, `${signature}`, { mode: 0o600 });
    return use(file, scratch);
  } finally {
    fs.removeSync(scratch);
  }
};

/**
 * Signs a request with the master key of the authority: a confirmation that expires and runs once.
 * @param {{request: object, key: string, ttlMs: number, now?: Date, run?: Function}} params
 * @returns {{document: object, signature: string}}
 * @memberof AuthConfirmation
 */
const signConfirmation = ({ request, key, ttlMs, now = new Date(), run = runCommandSync }) => {
  if (!(ttlMs > 0 && ttlMs <= MAX_CONFIRMATION_MS))
    throw new Error(`a confirmation lives at most ${MAX_CONFIRMATION_MS / 60_000}m`);
  const document = {
    ...request,
    nonce: crypto.randomUUID(),
    issuedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
  };
  const signature = withScratch(document, undefined, (file) =>
    fs.readFileSync(signReleaseFile({ file, key, namespace: CONFIRMATION_NAMESPACE, run }), 'utf8'),
  );
  return { document, signature };
};

const sameScope = (left, right) => canonicalJson(left ?? {}) === canonicalJson(right ?? {});

/**
 * Why a confirmation does not confirm the operations an invocation needs: its signature against the keys of the trust
 * anchor, its actor, node, invocation, policy, catalog, operations and time window. `expected.invocation` is checked
 * when given: the executor checks it in the CLI process it starts.
 * @param {{confirmation: {document: object, signature: string}, expected: {principalId: string, nodeId: string,
 *   invocation?: string, policy: {digest: string}, catalog: string, operations: Array<{operation: string,
 *   scope: object}>}, trustAnchor: Array<{key: string}>, now?: Date, run?: Function}} params
 * @returns {string[]} Empty when it confirms them.
 * @memberof AuthConfirmation
 */
const confirmationReasons = ({ confirmation, expected, trustAnchor, now = new Date(), run = runCommandSync }) => {
  const { document, signature } = confirmation ?? {};
  if (!document || typeof document !== 'object' || typeof signature !== 'string')
    return ['the confirmation is no signed document'];
  if (!trustAnchor.length) return ['this host has no trust anchor to verify a confirmation'];
  const verifies = withScratch(document, signature, (file, scratch) => {
    const signers = nodePath.join(scratch, 'allowed_signers');
    fs.writeFileSync(
      signers,
      trustAnchor.map(({ key }) => `authority namespaces="${CONFIRMATION_NAMESPACE}" ${key}\n`).join(''),
    );
    try {
      verifyReleaseFile({ file, allowedSigners: signers, namespace: CONFIRMATION_NAMESPACE, run });
      return true;
    } catch {
      return false;
    }
  });
  if (!verifies) return ['the confirmation is not signed by the master key of the trust anchor'];
  const reasons = [];
  if (document.protocol !== CONFIRMATION_PROTOCOL)
    reasons.push(`the confirmation is not of protocol ${CONFIRMATION_PROTOCOL}`);
  if (document.principalId !== expected.principalId)
    reasons.push(`the confirmation is for ${document.principalId}, not ${expected.principalId}`);
  if (document.nodeId !== expected.nodeId) reasons.push(`the confirmation is for node ${document.nodeId}`);
  if (expected.invocation !== undefined && document.invocation?.digest !== expected.invocation)
    reasons.push('the confirmation is for another command line');
  if (document.policy?.digest !== expected.policy.digest)
    reasons.push('the confirmation is of another policy: ask for a new one');
  if (document.catalog !== expected.catalog) reasons.push('the confirmation is of another operation catalog');
  for (const { operation, scope } of expected.operations)
    if (!(document.operations ?? []).some((entry) => entry.operation === operation && sameScope(entry.scope, scope)))
      reasons.push(`the confirmation does not name ${operation} for this target`);
  const [issued, expires] = [Date.parse(document.issuedAt), Date.parse(document.expiresAt)];
  if (!Number.isFinite(issued) || !Number.isFinite(expires) || expires - issued > MAX_CONFIRMATION_MS)
    reasons.push('the confirmation has no valid time window');
  else if (expires <= now.getTime()) reasons.push('the confirmation expired');
  else if (issued > now.getTime() + CLOCK_SKEW_MS) reasons.push('the confirmation is not valid yet');
  if (!/^[0-9a-f-]{36}$/.test(`${document.nonce}`)) reasons.push('the confirmation has no nonce');
  return reasons;
};

/**
 * Records the nonce of a confirmation in a journal directory: a second use is refused.
 * @param {{directory: string, nonce: string}} params
 * @memberof AuthConfirmation
 */
const consumeConfirmation = ({ directory, nonce }) => {
  fs.mkdirpSync(directory, { mode: 0o700 });
  try {
    fs.closeSync(fs.openSync(nodePath.join(directory, `confirmation-${nonce}`), 'wx', 0o600));
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error(`confirmation ${nonce} was used already: a confirmation runs once`);
    throw error;
  }
};

export {
  CONFIRMATION_ENV,
  CONFIRMATION_NAMESPACE,
  MAX_CONFIRMATION_MS,
  confirmationReasons,
  confirmationRequestOf,
  consumeConfirmation,
  invocationDigestOf,
  signConfirmation,
};
