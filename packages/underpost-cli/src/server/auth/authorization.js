/**
 * The authorization decision. An operation is allowed when every condition holds: the actor is known, its account
 * binding is active, its session (or the request the executor verified for it) is current, the authority confirmed the
 * policy of this node recently enough for the freshness tier of the operation, one grant of the binding has a role
 * that grants the operation and a scope that holds the target, and the executor node holds the capabilities of the
 * operation. The root-workstation authority is the only implicit administrator. Missing, ambiguous, expired or revoked
 * input denies. The provider still enforces its own policy.
 * @module packages/underpost-cli/src/server/auth/authorization.js
 * @namespace AuthAuthorization
 */

import { nodeCapabilitiesOf } from '@underpostnet/runtime/edge';
import { CLASSES, OPERATIONS, catalogDigest, freshnessOf } from './operation-registry.js';
import {
  AUTH_PROTOCOL,
  POLICY_FRESHNESS,
  bindingOf,
  credentialById,
  grantsOf,
  isActive,
  machineDigestOf,
  principalById,
  principalTypeOf,
  rolesOf,
} from './policy.js';
import { verifyWorkloadToken } from './workload-identity.js';
import { policyStateReason } from './auth-store.js';

/**
 * The identity of this process: its effective Unix account, the node document of this machine and its machine id.
 * `container` is true on any evidence of a container; `workload` holds the ServiceAccount token and the pod uid of a
 * workload pod, '' when absent.
 * @typedef {{uid: number, unixUsername: string, nodeId: string, nodeRole: string, nodeCapabilities: string[],
 *   machineId: string, container: boolean, workload: {token: string, podUid: string}}} ProcessIdentity
 * @memberof AuthAuthorization
 */

/**
 * Whether a process identity is the root-workstation authority of a verified policy: uid 0, on the node the authority
 * names, a workstation, on the machine the authority recorded.
 * @param {object} verified
 * @param {ProcessIdentity} identity
 * @returns {string[]} Why it is not; empty when it is.
 * @memberof AuthAuthorization
 */
const authorityReasons = (verified, identity) => {
  if (verified.state !== 'verified') return [policyStateReason(verified)];
  const { authority } = verified.policy;
  const reasons = [];
  if (identity.uid !== 0) reasons.push(`uid ${identity.uid} is not 0`);
  if (identity.nodeId !== authority.nodeId)
    reasons.push(`node ${identity.nodeId || '(none)'} is not the authority node ${authority.nodeId}`);
  if (identity.nodeRole !== 'workstation')
    reasons.push(`node role ${identity.nodeRole || '(unset)'} is not workstation`);
  if (
    !identity.machineId ||
    machineDigestOf({ machineId: identity.machineId, nodeId: identity.nodeId }) !== authority.machine
  )
    reasons.push('this machine is not the machine the authority recorded');
  return reasons;
};

/**
 * Why a session does not authenticate a binding now.
 * @param {object} session
 * @param {{verified: object, binding: object, identity: ProcessIdentity, now?: Date}} params
 * @returns {string[]}
 * @memberof AuthAuthorization
 */
const sessionReasons = (session, { verified, binding, identity, now = new Date() }) => {
  const credential = credentialById(verified.policy, binding.credentialId);
  const expected = {
    principalId: binding.principalId,
    nodeId: identity.nodeId,
    uid: identity.uid,
    unixUsername: identity.unixUsername,
    credentialId: binding.credentialId,
    fingerprint: credential?.fingerprint,
  };
  const reasons = Object.entries(expected)
    .filter(([field, value]) => session?.[field] !== value)
    .map(([field]) => `the session ${field} does not match the binding`);
  if (session?.protocol !== AUTH_PROTOCOL)
    reasons.push(`the session is not of protocol ${AUTH_PROTOCOL}: log in again`);
  if (session?.policy?.digest !== verified.digest)
    reasons.push(`the session is of policy revision ${session?.policy?.revision ?? '?'}: log in again`);
  if (session?.catalog !== catalogDigest()) reasons.push('the session is of another operation catalog: log in again');
  if (!(Date.parse(session?.expiresAt) > now.getTime())) reasons.push('the session expired: log in again');
  return reasons;
};

/**
 * Why a delegation does not carry a verified request into this process now: it is of another node, policy or catalog,
 * or it ended.
 * @param {object} delegation
 * @param {{verified: object, identity: ProcessIdentity, now?: Date}} params
 * @returns {string[]}
 * @memberof AuthAuthorization
 */
const delegationReasons = (delegation, { verified, identity, now = new Date() }) => {
  const reasons = [];
  if (delegation.protocol !== AUTH_PROTOCOL) reasons.push(`the request is not of protocol ${AUTH_PROTOCOL}`);
  if (delegation.nodeId !== identity.nodeId) reasons.push(`the request is for node ${delegation.nodeId}`);
  if (delegation.policy?.digest !== verified.digest) reasons.push('the request is of another policy revision');
  if (delegation.catalog !== catalogDigest()) reasons.push('the request is of another operation catalog');
  if (!(Date.parse(delegation.expiresAt) > now.getTime())) reasons.push('the request ended');
  return reasons;
};

/** Why a binding authenticates no actor: it, its principal or its credential is not active. */
const bindingReasons = (verified, binding, now) => {
  const principal = principalById(verified.policy, binding.principalId);
  const credential = credentialById(verified.policy, binding.credentialId);
  if (binding.status === 'revoked') return [`the binding of ${binding.unixUsername} is revoked`];
  if (principal.status !== 'active') return [`principal ${principal.id} is ${principal.status}`];
  if (!credential || !isActive(verified.policy, credential, now))
    return [`credential ${binding.credentialId} is not active`];
  return [];
};

/**
 * The freshness of the policy of this node for the decisions: whether it applied the policy of its checkout, and when
 * the authority confirmed it last.
 * @param {object} verified
 * @returns {{current: boolean, revision: number|null, confirmedAt: string|null}}
 * @memberof AuthAuthorization
 */
const hostFreshness = (verified) => ({
  current: Boolean(verified.current),
  revision: verified.policy?.revision ?? null,
  confirmedAt: verified.applied?.confirmedAt ?? null,
});

const duration = (ms) => (ms >= 2 * 86_400_000 ? `${ms / 86_400_000}d` : `${ms / 3_600_000}h`);

/** Why the policy of this node is too old for an operation of an account actor. */
const freshnessReasons = (operation, freshness, now) => {
  const tier = freshnessOf(operation);
  if (tier === 'none') return [];
  if (!freshness?.current)
    return [`this node applied no policy of revision ${freshness?.revision ?? '?'}: run auth reconcile as root`];
  const confirmed = Date.parse(freshness.confirmedAt ?? '');
  if (confirmed > now.getTime() - POLICY_FRESHNESS[tier]) return [];
  return [
    `${operation} needs a policy the authority confirmed in the last ${duration(POLICY_FRESHNESS[tier])} (${tier}); ` +
      `this node was confirmed ${freshness.confirmedAt ? `last at ${freshness.confirmedAt}` : 'never'}: ` +
      'run node bin wireguard --sync --confirm as root on the root workstation',
  ];
};

/**
 * The actor of this process.
 * - `authority`: the root-workstation authority.
 * - `workload`: a process in a pod whose ServiceAccount token verifies against a cluster the signed policy pins, for
 *   a registered workload; it runs only the operations of that registration. Any other container is `unknown`.
 * - `account`: one binding of the policy: the binding of this Unix account on this node, authenticated by a session of
 *   `auth login`; or, under a `delegation` of the executor, the binding that signed the request it verified, inside
 *   the scope of that request.
 * - `unknown`: none of these; `reasons` says why.
 * @param {{verified: object, identity: ProcessIdentity, session?: object|null, sessionError?: string,
 *   delegation?: object|null, now?: Date}} params
 * @returns {{kind: string, principalId: string|null, binding?: object, delegation?: object, reasons: string[]}}
 * @memberof AuthAuthorization
 */
const resolveActor = ({
  verified,
  identity,
  session = null,
  sessionError = '',
  delegation = null,
  now = new Date(),
}) => {
  if (identity.container) {
    const unknown = (reasons) => ({ kind: 'unknown', principalId: null, reasons });
    if (!identity.workload?.token)
      return unknown(['a container without a workload identity runs local operations only']);
    if (verified.state !== 'verified') return unknown([policyStateReason(verified, 'pod')]);
    const { workload, reasons } = verifyWorkloadToken({ ...identity.workload, policy: verified.policy, now });
    return workload ? { kind: 'workload', principalId: workload.id, workload, reasons: [] } : unknown(reasons);
  }
  if (delegation) {
    if (verified.state !== 'verified')
      return { kind: 'unknown', principalId: null, reasons: [policyStateReason(verified)] };
    const binding = bindingOf(verified.policy, { nodeId: delegation.nodeId, unixUsername: delegation.unixUsername });
    const reasons = binding
      ? [...bindingReasons(verified, binding, now), ...delegationReasons(delegation, { verified, identity, now })]
      : [`the request names ${delegation.unixUsername} on ${delegation.nodeId}, which has no binding`];
    if (!reasons.length && binding.principalId !== delegation.principalId)
      reasons.push(`the request is of ${delegation.principalId}, not of ${binding.principalId}`);
    return reasons.length
      ? { kind: 'unknown', principalId: null, reasons: reasons.map((reason) => `delegated request: ${reason}`) }
      : { kind: 'account', principalId: binding.principalId, binding, delegation, reasons: [] };
  }
  const notAuthority = authorityReasons(verified, identity);
  if (!notAuthority.length) return { kind: 'authority', principalId: 'authority', reasons: [] };
  if (verified.state !== 'verified') return { kind: 'unknown', principalId: null, reasons: notAuthority };
  const binding = bindingOf(verified.policy, { nodeId: identity.nodeId, unixUsername: identity.unixUsername });
  if (!binding)
    return {
      kind: 'unknown',
      principalId: null,
      reasons: [
        `account ${identity.unixUsername} on ${identity.nodeId || '(no node)'} has no binding in the policy`,
        ...(identity.uid === 0 ? notAuthority.map((reason) => `not the authority: ${reason}`) : []),
      ],
    };
  const inactive = bindingReasons(verified, binding, now);
  if (inactive.length) return { kind: 'unknown', principalId: null, reasons: inactive };
  const reasons = session
    ? sessionReasons(session, { verified, binding, identity, now })
    : [sessionError || 'no session'];
  if (reasons.length) return { kind: 'unknown', principalId: null, binding, reasons };
  return { kind: 'account', principalId: binding.principalId, binding, reasons: [] };
};

/** The values of a target that lie outside the scope of a delegated request, by dimension. */
const delegationScopeReasons = (delegation, scope) =>
  Object.entries(delegation.scope ?? {}).flatMap(([dimension, allowed]) => {
    const outside = (scope[dimension] ?? []).filter((value) => !allowed.includes(value));
    return outside.length ? [`${dimension} ${outside.join(', ')} is outside the request ${delegation.requestId}`] : [];
  });

/** Why one grant does not hold the target of an operation; empty when it does. */
const grantReasons = (grant, contract, scope) =>
  contract.scopes.flatMap((dimension) => {
    const values = scope[dimension];
    if (!Array.isArray(values) || !values.length)
      return [`the invocation names no ${dimension}: a missing target grants nothing`];
    const outside = values.filter((value) => !(grant.scope?.[dimension] ?? []).includes(value));
    return outside.length ? [`${dimension} ${outside.join(', ')} is outside the ${grant.role} grant`] : [];
  });

/**
 * Why no grant of a binding holds the target of an operation; empty when one does.
 * @param {{binding: object|null, operation: string, scope: object}} params
 * @returns {string[]}
 * @memberof AuthAuthorization
 */
const bindingGrantReasons = ({ binding, operation, scope }) => {
  const reasons = grantsOf(binding, operation).map((grant) => grantReasons(grant, OPERATIONS[operation], scope));
  if (!reasons.length) return [`no grant of a role that grants ${operation}`];
  return reasons.some((list) => !list.length) ? [] : [...new Set(reasons.flat())];
};

/**
 * Why a node cannot run an operation: the capabilities that the operation needs and the node lacks.
 * @param {{operation: string, node: {role?: string, capabilities?: string[]}}} params
 * @returns {string[]}
 * @memberof AuthAuthorization
 */
const nodeCapabilityReasons = ({ operation, node }) => {
  const held = nodeCapabilitiesOf(node);
  const missing = (OPERATIONS[operation].capabilities ?? []).filter((capability) => !held.includes(capability));
  return missing.length ? [`node role ${node.role || '(unset)'} lacks ${missing.join(', ')}`] : [];
};

/** The decision of one operation for one actor, before its confirmation. */
const decideGrant = ({ operation, scope = {}, unclassified, actor, executor, freshness, now = new Date() }) => {
  const contract = OPERATIONS[operation];
  const result = (decision, reasons, fields = {}) => ({
    operation,
    decision,
    class: contract?.class ?? 'unclassified',
    provider: contract?.provider ?? '',
    reasons,
    ...fields,
  });
  if (contract?.refused) return result('deny', [contract.refused]);
  if (!contract)
    return actor.kind === 'authority'
      ? result('allow', [`${unclassified}: allowed to the authority only`])
      : result('deny', [unclassified || `operation ${operation} is not in the catalog`]);
  if (contract.class === CLASSES.LOCAL) return result('allow', []);
  if (contract.class === CLASSES.PROVIDER) {
    if (contract.provider !== 'unix-root') return result('allow', [`${contract.provider} decides`]);
    if (executor.container)
      return result('deny', [`${operation} changes the trust root of a host: never in a container`]);
    return executor.uid === 0
      ? result('allow', ['unix-root decides'])
      : result('deny', [`${operation} changes the trust root of this host: only root runs it`]);
  }
  const node = { role: executor.nodeRole, capabilities: executor.capabilities };
  const lacks = actor.kind === 'workload' ? [] : nodeCapabilityReasons({ operation, node });
  if (lacks.length) return result('deny', lacks);
  if (actor.kind === 'authority') return result('allow', []);
  if (actor.kind === 'workload') {
    if (!contract.workload) return result('deny', [`${operation} is no workload operation: a container never runs it`]);
    if (!actor.workload.operations.includes(operation))
      return result('deny', [`${actor.principalId} is not registered for ${operation}`]);
    if (scope.problem) return result('deny', [`the target does not resolve: ${scope.problem}`]);
    const outside = grantReasons(
      { role: `${actor.principalId} registration`, scope: actor.workload.scope },
      contract,
      scope,
    );
    return outside.length
      ? result('deny', outside)
      : result('allow', [`a registered operation of ${actor.principalId}`]);
  }
  if (actor.kind !== 'account') return result('deny', actor.reasons);
  if (contract.assignable === false) return result('deny', [`${operation} belongs to the root-workstation authority`]);
  if (!grantsOf(actor.binding, operation).length)
    return result('deny', [
      `${actor.principalId} holds no grant of a role that grants ${operation} (roles: ${rolesOf(actor.binding).join(', ') || 'none'})`,
    ]);
  if (scope.problem) return result('deny', [`the target does not resolve: ${scope.problem}`]);
  const outside = actor.delegation ? delegationScopeReasons(actor.delegation, scope) : [];
  if (outside.length) return result('deny', outside);
  // A delegated request is checked when the executor accepted it; its delegation lifetime bounds the rest.
  const issued = actor.delegation?.issuedAt;
  const stale = freshnessReasons(operation, freshness, issued ? new Date(issued) : now);
  if (stale.length) return result('deny', stale);
  const reasons = bindingGrantReasons({ binding: actor.binding, operation, scope });
  return result(reasons.length ? 'deny' : 'allow', reasons);
};

/**
 * The decision of one operation for one actor. An operation that needs a confirmation runs only when `confirmed` names
 * it: a confirmation the authority signed for this invocation was verified.
 * @param {{operation: string, scope: object, unclassified?: string, actor: object,
 *   executor: {nodeRole: string, capabilities?: string[], uid?: number, container?: boolean}, - `capabilities`: the
 *   capabilities the node document assigns.
 *   freshness?: ReturnType<typeof hostFreshness>, now?: Date, confirmed?: string[]}} params
 * @returns {{operation: string, decision: 'allow'|'deny', class: string, reasons: string[], provider: string,
 *   confirmation?: boolean}}
 * @memberof AuthAuthorization
 */
const decide = (params) => {
  const decision = decideGrant(params);
  if (decision.decision !== 'allow' || !OPERATIONS[params.operation]?.confirmation) return decision;
  if ((params.confirmed ?? []).includes(params.operation)) return decision;
  return {
    ...decision,
    decision: 'deny',
    confirmation: true,
    reasons: [`${params.operation} is destructive: it runs with a confirmation the authority signed (auth confirm)`],
  };
};

/**
 * The decision on the key that signed a release document: an active credential of the purpose of the document, held
 * by a principal of its type, which the signature verified for, with a binding whose role and scope allow it.
 * @param {{policy: object|null, document: {purpose: string, principalType: string, role: string|null},
 *   principal: string, fingerprint: string, credential: object|null, scope: {deployId: string}}} params
 * @returns {{decision: 'allow'|'deny', reasons: string[], credentialId: string|null}}
 * @memberof AuthAuthorization
 */
const signerDecision = ({ policy, document, principal, credential, fingerprint, scope }) => {
  if (!policy) return { decision: 'deny', reasons: ['no verified policy'], credentialId: null };
  const reasons = [];
  if (!credential) reasons.push(`key ${fingerprint || '(none)'} is no active credential`);
  else {
    if (credential.principalId !== principal)
      reasons.push(`key ${fingerprint} belongs to ${credential.principalId}, not ${principal || '(none)'}`);
    if (credential.purpose !== document.purpose)
      reasons.push(
        `credential ${credential.id} is a ${credential.purpose} key; the document needs ${document.purpose}`,
      );
    if (principalTypeOf(credential.principalId) !== document.principalType)
      reasons.push(`the document is signed by a ${document.principalType} principal`);
    if (document.role) {
      const holder = principalById(policy, credential.principalId);
      const granted = (holder?.accounts ?? []).some((account) =>
        (account.grants ?? []).some(
          (grant) => grant.role === document.role && grant.scope?.deployIds?.includes(scope.deployId),
        ),
      );
      if (!granted) reasons.push(`${credential.principalId} holds no ${document.role} binding for ${scope.deployId}`);
    }
  }
  return { decision: reasons.length ? 'deny' : 'allow', reasons, credentialId: credential?.id ?? null };
};

export {
  authorityReasons,
  bindingGrantReasons,
  bindingReasons,
  decide,
  hostFreshness,
  nodeCapabilityReasons,
  resolveActor,
  signerDecision,
};
