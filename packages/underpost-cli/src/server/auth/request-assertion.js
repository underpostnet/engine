/**
 * The request assertion: one request to the executor of one node, signed by the login key of the account binding that
 * sends it. It names the node, the account, the key, the policy and catalog the node holds, the protocol, the action,
 * its operations with their scope and the digest of its arguments. It is valid for five minutes and only once: the
 * executor records each request id. The arguments travel beside it; the digest binds them, so a secret argument never
 * enters a journal. It imports no package, so a CI runner or a job image signs with the same code.
 * @module packages/underpost-cli/src/server/auth/request-assertion.js
 * @namespace AuthRequestAssertion
 */

import crypto from 'node:crypto';
import { canonicalJson } from '../runtime/canonical-json.js';

/** The namespace of request signatures: a session or release signature never verifies a request. */
const REQUEST_NAMESPACE = 'underpost-auth-request';

/** The longest life of a request. */
const REQUEST_TTL_MS = 5 * 60 * 1000;

/** The clock difference between the sender and the node that a request tolerates. */
const CLOCK_SKEW_MS = 2 * 60 * 1000;

const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * The digest of the arguments of an action.
 * @param {{action: string, args: object}} request
 * @returns {string}
 * @memberof AuthRequestAssertion
 */
const argumentDigest = ({ action, args }) =>
  crypto.createHash('sha256').update(canonicalJson({ action, args })).digest('hex');

/**
 * The assertion of one request, from the status the node reported for the sending account.
 * @param {{status: object, action: string, args: object, operations: Array<{operation: string, scope: object}>,
 *   now?: Date}} params - `status`: the `status` answer of the executor (node, account, binding, policy, catalog).
 * @returns {object}
 * @memberof AuthRequestAssertion
 */
const requestAssertion = ({ status, action, args, operations, now = new Date() }) => ({
  protocol: status.protocol,
  requestId: crypto.randomUUID(),
  principalId: status.binding.principalId,
  nodeId: status.nodeId,
  unixUsername: status.account,
  uid: status.uid,
  credentialId: status.binding.credentialId,
  fingerprint: status.binding.fingerprint,
  policy: { revision: status.policy.revision, digest: status.policy.digest },
  catalog: status.catalog,
  action,
  operations,
  argumentDigest: argumentDigest({ action, args }),
  issuedAt: now.toISOString(),
  expiresAt: new Date(now.getTime() + REQUEST_TTL_MS).toISOString(),
});

/**
 * The text a signature covers: the canonical JSON of the assertion and a newline.
 * @param {object} assertion
 * @returns {string}
 * @memberof AuthRequestAssertion
 */
const assertionText = (assertion) => `${canonicalJson(assertion)}\n`;

/**
 * Why an assertion does not authorize one request on this node now; empty when it does. The signature and the replay
 * record are checked by the caller.
 * @param {object} assertion
 * @param {{expected: {protocol: number, nodeId: string, unixUsername: string, uid: number, principalId: string,
 *   credentialId: string, fingerprint: string, policy: {digest: string}, catalog: string}, action: string,
 *   args: object, operations: Array<{operation: string}>|null, now?: Date}} params - `operations`: the operations the
 *   action is, or null when the action takes them from the assertion.
 * @returns {string[]}
 * @memberof AuthRequestAssertion
 */
const assertionReasons = (assertion, { expected, action, args, operations, now = new Date() }) => {
  if (!assertion || typeof assertion !== 'object') return ['the request carries no assertion'];
  const reasons = [];
  if (!REQUEST_ID.test(`${assertion.requestId}`)) reasons.push('the request id is no UUID');
  for (const field of ['protocol', 'nodeId', 'unixUsername', 'uid', 'principalId', 'credentialId', 'fingerprint'])
    if (assertion[field] !== expected[field]) reasons.push(`the request ${field} is not this node's ${field}`);
  if (assertion.policy?.digest !== expected.policy.digest)
    reasons.push(`the request is of policy revision ${assertion.policy?.revision ?? '?'}, not the one this node holds`);
  if (assertion.catalog !== expected.catalog) reasons.push('the request is of another operation catalog');
  if (assertion.action !== action) reasons.push(`the request is for action ${assertion.action}, not ${action}`);
  if (assertion.argumentDigest !== argumentDigest({ action, args }))
    reasons.push('the arguments are not the arguments the request signs');
  const listed = Array.isArray(assertion.operations) ? assertion.operations : [];
  if (!listed.length || listed.some((entry) => typeof entry?.operation !== 'string'))
    reasons.push('the request names no operation');
  else if (operations && canonicalJson(listed) !== canonicalJson(operations))
    reasons.push(`the request names operations the action ${action} is not`);
  const issued = Date.parse(assertion.issuedAt);
  const expires = Date.parse(assertion.expiresAt);
  if (!(issued <= now.getTime() + CLOCK_SKEW_MS)) reasons.push('the request is issued in the future: check the clocks');
  if (!(expires > now.getTime())) reasons.push('the request expired');
  if (!(expires - issued <= REQUEST_TTL_MS)) reasons.push('the request lives longer than five minutes');
  return reasons;
};

export {
  CLOCK_SKEW_MS,
  REQUEST_NAMESPACE,
  REQUEST_TTL_MS,
  argumentDigest,
  assertionReasons,
  assertionText,
  requestAssertion,
};
