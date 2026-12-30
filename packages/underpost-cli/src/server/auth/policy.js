/**
 * The authorization policy (`engine-private/deploy/conf.identity.json`). It holds one root-workstation authority and
 * the human (`user:`) and service (`service:`) principals. Each account binding of a principal is one Unix account on
 * one node, with exactly one active `ssh-login` key and its grants: each grant is one role with its own explicit scope.
 * The policy holds public keys only. A policy is trusted only after its signature verifies against the trust anchor of
 * the host (`auth-store.js`).
 * @module packages/underpost-cli/src/server/auth/policy.js
 * @namespace AuthPolicy
 */

import crypto from 'node:crypto';
import { canonicalJson } from '../runtime/canonical-json.js';
import { SIGNATURE_NAMESPACE } from '../release/private-release-manifest.js';
import { OPERATIONS, ROLES, SCOPE_DIMENSIONS } from './operation-registry.js';
import { EXECUTOR_ACTIONS } from './executor-actions.js';
import { CLUSTER_ID, DNS_LABEL, DNS_SUBDOMAIN, clusterProblems, workloadIdOf } from './workload-identity.js';

/** The format of the policy. */
const POLICY_SCHEMA = 4;

/** The namespace of policy signatures: a release signature never verifies a policy. */
const POLICY_NAMESPACE = 'underpost-identity-policy';

/** The namespace of session signatures (`auth login`). */
const SESSION_NAMESPACE = 'underpost-auth-session';

/**
 * The version of the authorization protocol: the session and request fields and their checks. A session or a request
 * of another version is refused.
 * @constant
 * @memberof AuthPolicy
 */
const AUTH_PROTOCOL = 2;

/** A principal id: its type prefix and a stable name. */
const PRINCIPAL_ID = /^(user|service):[a-z0-9][a-z0-9_.-]{0,62}$/;

const NAME = /^[a-z0-9][a-z0-9_.-]{0,62}$/;
const UNIX_ACCOUNT = /^[a-z_][a-z0-9_-]{0,31}$/;
const NODE_ID = /^[a-z0-9][a-z0-9.-]{0,252}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/;
const MACHINE_DIGEST = /^sha256:[0-9a-f]{64}$/;

const PRINCIPAL_STATUSES = Object.freeze(['active', 'suspended', 'revoked']);
const CREDENTIAL_STATUSES = Object.freeze(['active', 'revoked']);
const BINDING_STATUSES = Object.freeze(['active', 'revoked']);

/**
 * The sudo states an account binding projects into sudoers: `none` has no sudo rule; `executor` (a non-root service
 * account) may run only the root-owned executor, which checks each signed request; `break-glass` (a human) is a host
 * administrator with a password-checked unrestricted rule, outside every restriction this policy claims.
 * @constant
 * @memberof AuthPolicy
 */
const PRIVILEGES = Object.freeze(['none', 'executor', 'break-glass']);

/**
 * How old the confirmation of the policy of a node can be, by freshness tier of an operation. The authority confirms
 * a node when it applies the policy there or when a fleet-sync request carries the digest the node applied. An
 * offline node keeps a revoked grant until the tier of the operation expires.
 * @constant
 * @memberof AuthPolicy
 */
const POLICY_FRESHNESS = Object.freeze({
  read: 7 * 24 * 3600 * 1000,
  write: 24 * 3600 * 1000,
  sensitive: 3600 * 1000,
});

/**
 * The credential purposes: the signature namespace of each, and the principal types that may hold it.
 * @constant
 * @memberof AuthPolicy
 */
const CREDENTIAL_PURPOSES = Object.freeze({
  'ssh-login': Object.freeze({ namespace: SESSION_NAMESPACE, principalTypes: Object.freeze(['human', 'service']) }),
  'release-approval': Object.freeze({ namespace: SIGNATURE_NAMESPACE, principalTypes: Object.freeze(['human']) }),
  'release-manifest-signing': Object.freeze({
    namespace: SIGNATURE_NAMESPACE,
    principalTypes: Object.freeze(['service']),
  }),
});

/** The roles a service principal cannot hold: they exist for a human decision. */
const HUMAN_ONLY_ROLES = Object.freeze(['private-release-approver']);

const KEY_TYPES = Object.freeze([
  'ssh-ed25519',
  'sk-ssh-ed25519@openssh.com',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'sk-ecdsa-sha2-nistp256@openssh.com',
  'ssh-rsa',
]);

/** The principal type of an id: `human` for `user:`, `service` for `service:`. */
const principalTypeOf = (id) => (`${id}`.startsWith('user:') ? 'human' : 'service');

/** The SSH fingerprint of a public key blob, as `ssh-keygen -l -E sha256` prints it. */
const fingerprintOf = (blob) =>
  `SHA256:${crypto.createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;

const wireString = (blob, offset = 0) => {
  if (blob.length < offset + 4) throw new Error('the key data is truncated');
  const length = blob.readUInt32BE(offset);
  if (blob.length < offset + 4 + length) throw new Error('the key data is truncated');
  return { value: blob.subarray(offset + 4, offset + 4 + length), next: offset + 4 + length };
};

/**
 * Parses an OpenSSH public key line and computes its fingerprint from the key data.
 * @param {string} text - `<type> <base64> [comment]`.
 * @returns {{type: string, data: string, key: string, fingerprint: string}} `key`: the line without its comment.
 * @throws {Error} When the type is unknown or the data is not a key of that type.
 * @memberof AuthPolicy
 */
const sshPublicKeyOf = (text) => {
  const [type = '', data = ''] = `${text ?? ''}`.trim().split(/\s+/);
  if (!KEY_TYPES.includes(type)) throw new Error(`key type '${type}' is not one of ${KEY_TYPES.join(', ')}`);
  const blob = Buffer.from(data, 'base64');
  if (!data || blob.toString('base64') !== data) throw new Error(`the ${type} key data is not base64`);
  if (wireString(blob).value.toString() !== type) throw new Error(`the key data is not a ${type} key`);
  return { type, data, key: `${type} ${data}`, fingerprint: fingerprintOf(blob) };
};

/**
 * The public key and namespace an armored SSH signature (`SSHSIG`) names: the key that made it.
 * @param {string} armored - The content of a `.sig` file.
 * @returns {{fingerprint: string, namespace: string}}
 * @memberof AuthPolicy
 */
const signatureKeyOf = (armored) => {
  const body = /-----BEGIN SSH SIGNATURE-----([\s\S]+?)-----END SSH SIGNATURE-----/.exec(`${armored}`)?.[1];
  if (!body) throw new Error('not an SSH signature');
  const blob = Buffer.from(body.replace(/\s/g, ''), 'base64');
  if (blob.subarray(0, 6).toString() !== 'SSHSIG') throw new Error('not an SSH signature');
  const key = wireString(blob, 10);
  return { fingerprint: fingerprintOf(key.value), namespace: wireString(blob, key.next).value.toString() };
};

/**
 * The machine digest of a node: it binds the authority to one machine, not to a host name.
 * @param {{machineId: string, nodeId: string}} params - `machineId`: the content of `/etc/machine-id`.
 * @returns {string}
 * @memberof AuthPolicy
 */
const machineDigestOf = ({ machineId, nodeId }) =>
  `sha256:${crypto
    .createHash('sha256')
    .update(`underpost-authority\n${`${machineId}`.trim()}\n${nodeId}`)
    .digest('hex')}`;

/**
 * The digest of a policy: the SHA-256 of its canonical JSON.
 * @param {object} policy
 * @returns {string}
 * @memberof AuthPolicy
 */
const policyDigest = (policy) => crypto.createHash('sha256').update(canonicalJson(policy)).digest('hex');

const principalById = (policy, id) => policy?.principals?.find((principal) => principal.id === id) ?? null;

/** The fingerprint of a credential, or '' when its key does not parse. */
const credentialFingerprint = ({ publicKey }) => {
  try {
    return sshPublicKeyOf(publicKey).fingerprint;
  } catch {
    return '';
  }
};

/**
 * Every credential of the principals, with its principal id and the fingerprint of its key.
 * @param {object|null} policy
 * @returns {Array<object>}
 * @memberof AuthPolicy
 */
const credentialsOf = (policy) =>
  (policy?.principals ?? []).flatMap((principal) =>
    (principal.credentials ?? []).map((credential) => ({
      ...credential,
      principalId: principal.id,
      fingerprint: credentialFingerprint(credential),
    })),
  );

const credentialById = (policy, id) => credentialsOf(policy).find((credential) => credential.id === id) ?? null;

/** Whether a credential is active and not expired at a time, and its principal is active. */
const isActive = (policy, credential, now = new Date()) =>
  credential.status === 'active' &&
  (!credential.expiresAt || Date.parse(credential.expiresAt) > now.getTime()) &&
  principalById(policy, credential.principalId)?.status === 'active';

/**
 * The active credential of a key, or null.
 * @param {object} policy
 * @param {string} fingerprint
 * @param {Date} [now]
 * @returns {object|null}
 * @memberof AuthPolicy
 */
const activeCredentialOf = (policy, fingerprint, now = new Date()) => {
  const credential = credentialsOf(policy).find((entry) => entry.fingerprint === fingerprint);
  return credential && isActive(policy, credential, now) ? credential : null;
};

/**
 * Every account binding, with its principal id.
 * @param {object|null} policy
 * @returns {Array<object>}
 * @memberof AuthPolicy
 */
const bindingsOf = (policy) =>
  (policy?.principals ?? []).flatMap((principal) =>
    (principal.accounts ?? []).map((account) => ({ ...account, principalId: principal.id })),
  );

/**
 * The one binding of a Unix account on a node, or null.
 * @param {object|null} policy
 * @param {{nodeId: string, unixUsername: string}} account
 * @returns {object|null}
 * @memberof AuthPolicy
 */
const bindingOf = (policy, { nodeId, unixUsername }) =>
  bindingsOf(policy).find((binding) => binding.nodeId === nodeId && binding.unixUsername === unixUsername) ?? null;

/** The revoked credentials and retired authority keys of a policy: they never return. */
const revokedOf = (policy) => [
  ...credentialsOf(policy)
    .filter(({ status }) => status === 'revoked')
    .map(({ id, fingerprint }) => ({ id, fingerprint })),
  ...(policy?.authority?.retired ?? []).map(({ id, fingerprint }) => ({ id, fingerprint })),
];

/** The fingerprint of the authority key of a policy, or ''. */
const authorityFingerprint = (policy) => credentialFingerprint(policy?.authority?.credential ?? {});

const duplicates = (values) => [...new Set(values.filter((value, index) => values.indexOf(value) !== index))];

const authorityProblems = (authority) => {
  if (!authority || typeof authority !== 'object') return ['the policy names no authority'];
  const problems = [];
  if (!NODE_ID.test(`${authority.nodeId}`)) problems.push('authority: the node id is invalid');
  if (authority.unixUsername !== 'root' || authority.uid !== 0) problems.push('authority: the account is root, uid 0');
  if (!MACHINE_DIGEST.test(`${authority.machine}`)) problems.push('authority: machine is no sha256:<hex> digest');
  for (const field of ['credential', ...(authority.successor ? ['successor'] : [])]) {
    const credential = authority[field];
    if (!NAME.test(`${credential?.id}`)) problems.push(`authority: the ${field} id is no name`);
    try {
      sshPublicKeyOf(credential?.publicKey);
    } catch (error) {
      problems.push(`authority: ${field}: ${error.message}`);
    }
  }
  for (const entry of authority.retired ?? [])
    if (!NAME.test(`${entry.id}`) || !/^SHA256:/.test(`${entry.fingerprint}`) || !ISO_TIME.test(`${entry.retiredAt}`))
      problems.push(`authority: retired key ${entry.id} records id, fingerprint and retiredAt`);
  return problems;
};

const credentialProblems = (principal) =>
  (principal.credentials ?? []).flatMap((credential) => {
    const label = `credential ${credential.id}`;
    const problems = [];
    if (!NAME.test(`${credential.id}`)) problems.push(`${label}: the id is no name`);
    const purpose = CREDENTIAL_PURPOSES[credential.purpose];
    if (!purpose) problems.push(`${label}: purpose ${credential.purpose} is unknown`);
    else if (!purpose.principalTypes.includes(principalTypeOf(principal.id)))
      problems.push(`${label}: a ${principalTypeOf(principal.id)} principal holds no ${credential.purpose} key`);
    try {
      sshPublicKeyOf(credential.publicKey);
    } catch (error) {
      problems.push(`${label}: ${error.message}`);
    }
    if (!CREDENTIAL_STATUSES.includes(credential.status))
      problems.push(`${label}: status ${credential.status} is unknown`);
    if (credential.status === 'revoked' && (!credential.revokedAt || !credential.reason))
      problems.push(`${label}: a revoked credential records revokedAt and reason`);
    for (const field of ['expiresAt', 'revokedAt'])
      if (credential[field] !== undefined && !ISO_TIME.test(`${credential[field]}`))
        problems.push(`${label}: ${field} is no UTC ISO time`);
    return problems;
  });

const scopeProblems = (label, scope) => {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return [`${label}: scope is no object`];
  if (!Object.keys(scope).length) return [`${label}: the scope names no target: an empty scope grants nothing`];
  const problems = [];
  for (const [dimension, values] of Object.entries(scope)) {
    if (!SCOPE_DIMENSIONS.includes(dimension)) problems.push(`${label}: scope dimension ${dimension} is unknown`);
    else if (!Array.isArray(values) || !values.length)
      problems.push(`${label}: scope ${dimension} is no list of values`);
    else
      for (const value of values)
        if (!NAME.test(`${value}`) || ['all', 'any'].includes(value))
          problems.push(`${label}: scope ${dimension} value ${value} is invalid; a scope never has a wildcard`);
  }
  return problems;
};

const grantProblems = (principal, label, grants) => {
  if (!Array.isArray(grants)) return [`${label}: grants is no list`];
  const problems = [];
  for (const role of duplicates(grants.map((grant) => grant?.role)))
    problems.push(`${label}: role ${role} is granted twice: one grant holds every scope value of a role`);
  for (const grant of grants) {
    const where = `${label}: grant ${grant?.role}`;
    if (!ROLES[grant?.role]) problems.push(`${where}: the role is unknown`);
    else if (HUMAN_ONLY_ROLES.includes(grant.role) && principalTypeOf(principal.id) !== 'human')
      problems.push(`${where}: a service principal cannot hold it`);
    problems.push(...scopeProblems(where, grant?.scope));
  }
  return problems;
};

const accountProblems = (principal) =>
  (principal.accounts ?? []).flatMap((account) => {
    const label = `account ${account.unixUsername}@${account.nodeId}`;
    const problems = [];
    if (!NODE_ID.test(`${account.nodeId}`) || !UNIX_ACCOUNT.test(`${account.unixUsername}`))
      return [`${label}: the node or the Unix account is invalid`];
    const credential = (principal.credentials ?? []).find(({ id }) => id === account.credentialId);
    if (!BINDING_STATUSES.includes(account.status ?? 'active'))
      problems.push(`${label}: status ${account.status} is unknown`);
    if (!credential) problems.push(`${label}: credential ${account.credentialId} is no credential of the principal`);
    else if (credential.purpose !== 'ssh-login')
      problems.push(`${label}: credential ${account.credentialId} is a ${credential.purpose} key, not ssh-login`);
    else if (credential.status !== 'active' && account.status !== 'revoked')
      problems.push(`${label}: credential ${account.credentialId} is ${credential.status}: rotate the key first`);
    problems.push(...grantProblems(principal, label, account.grants));
    problems.push(...privilegeProblems(principal, account).map((problem) => `${label}: ${problem}`));
    problems.push(...actionProblems(principal, account).map((problem) => `${label}: ${problem}`));
    return problems;
  });

/**
 * The executor actions a binding may request, besides `status`: a service binding names each one; a human binding
 * names none, because its key is never forced to the executor.
 */
const actionProblems = (principal, { actions }) => {
  if (principalTypeOf(principal.id) === 'human')
    return actions === undefined ? [] : ['a human account requests no executor action'];
  if (!Array.isArray(actions) || !actions.length) return ['a service account names its executor actions'];
  const unknown = actions.filter((action) => !Object.hasOwn(EXECUTOR_ACTIONS, action) || action === 'status');
  return [
    ...(unknown.length ? [`executor actions ${unknown.join(', ')} are unknown`] : []),
    ...duplicates(actions).map((action) => `executor action ${action} is named twice`),
  ];
};

/**
 * The sudo state a binding can hold: a human holds `none` or `break-glass`; a service holds `executor` on a non-root
 * account and `none` on root, which runs the executor directly.
 */
const privilegeProblems = (principal, { privilege, unixUsername }) => {
  if (!PRIVILEGES.includes(privilege)) return [`privilege ${privilege} is not one of ${PRIVILEGES.join(', ')}`];
  if (principalTypeOf(principal.id) === 'human')
    return privilege === 'executor' ? ['a human account holds no executor rule: it logs in with a shell'] : [];
  if (privilege === 'break-glass') return ['a service account holds no break-glass rule'];
  if (unixUsername === 'root') return privilege === 'none' ? [] : ['root runs the executor directly: privilege none'];
  return privilege === 'executor'
    ? []
    : ['a service account reaches root only through the executor: privilege executor'];
};

const WORKLOAD_STATUSES = Object.freeze(['active', 'revoked']);

/**
 * Why the clusters or the workloads of a policy are invalid. A workload names a pinned cluster, a namespace and a
 * ServiceAccount, and the exact operations it runs: each one a workload operation of the catalog, inside its scope.
 */
const workloadSectionProblems = (policy) => {
  const clusters = policy.clusters ?? [];
  const workloads = policy.workloads ?? [];
  if (!Array.isArray(clusters) || !Array.isArray(workloads)) return ['clusters and workloads are lists'];
  const problems = clusters.flatMap(clusterProblems);
  for (const id of duplicates(clusters.map(({ id }) => id))) problems.push(`cluster ${id} is listed twice`);
  for (const issuer of duplicates(clusters.map(({ issuer }) => issuer)))
    problems.push(`issuer ${issuer} is pinned twice: one issuer is one cluster`);
  for (const workload of workloads) {
    const label = `workload ${workload?.id}`;
    const { cluster, namespace, serviceAccount, operations, scope, status } = workload ?? {};
    if (!CLUSTER_ID.test(`${cluster}`) || !DNS_LABEL.test(`${namespace}`) || !DNS_SUBDOMAIN.test(`${serviceAccount}`))
      problems.push(`${label}: cluster, namespace and serviceAccount are names`);
    else if (workload.id !== workloadIdOf({ cluster, namespace, serviceAccount }))
      problems.push(`${label}: the id is not ${workloadIdOf({ cluster, namespace, serviceAccount })}`);
    if (!clusters.some(({ id }) => id === cluster)) problems.push(`${label}: cluster ${cluster} is not pinned`);
    if (!WORKLOAD_STATUSES.includes(status)) problems.push(`${label}: status ${status} is unknown`);
    if (!Array.isArray(operations) || !operations.length)
      problems.push(`${label}: operations is no list of operations`);
    else
      for (const operation of operations)
        if (!OPERATIONS[operation]?.workload) problems.push(`${label}: ${operation} is no workload operation`);
    problems.push(...scopeProblems(label, scope));
  }
  for (const id of duplicates(workloads.map((workload) => workload?.id)))
    problems.push(`workload ${id} is listed twice`);
  return problems;
};

/** The principal that runs release stages signs no manifest: the release builder is another principal. */
const dutyProblems = (principal) => {
  const signs = (principal.credentials ?? []).some(({ purpose }) => purpose === 'release-manifest-signing');
  const runs = (principal.accounts ?? []).some(({ grants }) =>
    (grants ?? []).some(({ role }) => role === 'private-release-operator'),
  );
  return signs && runs
    ? ['it runs release stages and holds a release-manifest-signing key: one principal does one']
    : [];
};

const principalProblems = (principal) => {
  const label = `principal ${principal.id}`;
  if (!PRINCIPAL_ID.test(`${principal.id}`)) return [`${label}: the id is not user:<name> or service:<name>`];
  if (!PRINCIPAL_STATUSES.includes(principal.status)) return [`${label}: status ${principal.status} is unknown`];
  const lists = ['credentials', 'accounts'].filter((field) => !Array.isArray(principal[field] ?? []));
  if (lists.length) return lists.map((field) => `${label}: ${field} is no list`);
  return [...credentialProblems(principal), ...accountProblems(principal), ...dutyProblems(principal)].map(
    (problem) => `${label}: ${problem}`,
  );
};

const UNIX_USER = /^[a-z_][a-z0-9_-]{0,31}$/;

/** Whether a value is one section of `hostAccounts`: the console and the retired users of every node, or of one node. */
const isHostAccountSection = (section) =>
  Object.keys(section ?? {})
    .sort()
    .join() === 'console,retired' && Object.values(section).every(Array.isArray);

/** Why the `hostAccounts` section is invalid. */
const hostAccountProblems = (policy) => {
  if (policy.hostAccounts === undefined) return [];
  const { nodes = {}, ...fleet } = policy.hostAccounts ?? {};
  const sections = [fleet, ...(nodes ? Object.values(nodes) : [nodes])];
  if (!sections.every(isHostAccountSection))
    return ['hostAccounts holds the console and the retired users of every node, and the ones of a node in nodes'];
  return [
    ...Object.keys(nodes)
      .filter((nodeId) => !NODE_ID.test(nodeId) || nodeId === policy.authority?.nodeId)
      .map((nodeId) => `hostAccounts names ${nodeId}, which is the authority node or no node id`),
    ...sections.flatMap(({ console: people, retired }) => {
      const users = [...people, ...retired];
      return [
        ...users
          .filter((user) => !UNIX_USER.test(user) || user === 'root')
          .map((user) => `host account ${user} is no user name of a person`),
        ...duplicates(users).map((user) => `host account ${user} is named twice`),
      ];
    }),
  ];
};

/**
 * The person accounts the policy declares for a node. The section of the node wins over the one of every node, and an
 * active binding wins over both. The authority node has none: it is the workstation of a person.
 * @param {object} policy
 * @param {string} nodeId
 * @returns {{console: string[], retired: string[]}}
 * @memberof AuthPolicy
 */
const hostAccountsOf = (policy, nodeId) => {
  if (nodeId === policy.authority?.nodeId) return { console: [], retired: [] };
  const { nodes = {}, console: people = [], retired = [] } = policy.hostAccounts ?? {};
  const own = nodes[nodeId] ?? { console: [], retired: [] };
  const named = [...own.console, ...own.retired];
  const bound = bindingsOf(policy)
    .filter((binding) => binding.nodeId === nodeId && binding.status !== 'revoked')
    .map(({ unixUsername }) => unixUsername);
  const effective = (fleet, held) =>
    [...fleet.filter((user) => !named.includes(user)), ...held].filter((user) => !bound.includes(user)).sort();
  return { console: effective(people, own.console), retired: effective(retired, own.retired) };
};

/**
 * What makes a policy invalid: its schema, the authority, a principal, credential or binding, and against the policy
 * this host applied last (`previous`), a rollback or a revoked key that returns.
 * @param {object} policy
 * @param {{previous?: {revision: number, digest: string, revoked: Array<{id: string, fingerprint: string}>}}} [context]
 * @returns {string[]} Empty when the policy is valid.
 * @memberof AuthPolicy
 */
const policyProblems = (policy, { previous } = {}) => {
  if (!policy || typeof policy !== 'object') return ['the policy is no object'];
  if (policy.schemaVersion !== POLICY_SCHEMA)
    return [`schema ${policy.schemaVersion} is unknown: use ${POLICY_SCHEMA}`];
  if (!Array.isArray(policy.principals)) return ['principals is no list'];
  const problems = [];
  if (!Number.isInteger(policy.revision) || policy.revision < 1) problems.push('revision is no positive integer');
  problems.push(...authorityProblems(policy.authority));
  problems.push(...policy.principals.flatMap(principalProblems));
  for (const id of duplicates(policy.principals.map(({ id }) => id))) problems.push(`principal ${id} is listed twice`);
  const credentials = credentialsOf(policy);
  for (const id of duplicates(credentials.map(({ id }) => id))) problems.push(`credential ${id} is listed twice`);
  const authorityKeys = [authorityFingerprint(policy), credentialFingerprint(policy.authority?.successor ?? {})];
  const fingerprints = credentials.map(({ fingerprint }) => fingerprint).filter(Boolean);
  for (const fingerprint of duplicates(fingerprints))
    problems.push(`key ${fingerprint} belongs to two credentials: one key has one purpose and one principal`);
  for (const fingerprint of fingerprints.filter((value) => authorityKeys.includes(value)))
    problems.push(`key ${fingerprint} is the authority key: no principal holds it`);
  const accounts = bindingsOf(policy).map(({ nodeId, unixUsername }) => `${unixUsername}@${nodeId}`);
  for (const account of duplicates(accounts))
    problems.push(`account ${account} is bound twice: one Unix account on one node has one binding`);
  if (policy.authority && accounts.includes(`root@${policy.authority.nodeId}`))
    problems.push(`account root@${policy.authority.nodeId} is the authority: no principal binds it`);
  problems.push(...workloadSectionProblems(policy));
  problems.push(...hostAccountProblems(policy));
  if (previous) {
    if (policy.revision < previous.revision)
      problems.push(`revision ${policy.revision} is older than the applied revision ${previous.revision}`);
    if (policy.revision === previous.revision && policyDigest(policy) !== previous.digest)
      problems.push(`revision ${policy.revision} differs from the applied policy of the same revision`);
    const current = revokedOf(policy);
    for (const { id, fingerprint } of previous.revoked ?? [])
      if (!current.some((entry) => entry.fingerprint === fingerprint))
        problems.push(`key ${id} (${fingerprint}) is revoked: it stays revoked in every later revision`);
  }
  return problems;
};

/**
 * The grants of a binding whose role grants an operation.
 * @param {{grants?: Array<{role: string, scope: object}>}} binding
 * @param {string} operation
 * @returns {Array<{role: string, scope: object}>}
 * @memberof AuthPolicy
 */
const grantsOf = (binding, operation) =>
  (binding?.grants ?? []).filter((grant) => OPERATIONS[operation]?.roles.includes(grant.role));

/**
 * The roles of a binding, sorted.
 * @param {{grants?: Array<{role: string}>}} binding
 * @returns {string[]}
 * @memberof AuthPolicy
 */
const rolesOf = (binding) => [...new Set((binding?.grants ?? []).map(({ role }) => role))].sort();

/**
 * The `allowed_signers` text of the release signature namespace: one line per active release credential, sorted.
 * @param {object} policy
 * @param {{now?: Date}} [options]
 * @returns {string}
 * @memberof AuthPolicy
 */
const releaseSignersOf = (policy, { now = new Date() } = {}) =>
  credentialsOf(policy)
    .filter(({ purpose }) => CREDENTIAL_PURPOSES[purpose]?.namespace === SIGNATURE_NAMESPACE)
    .filter((credential) => isActive(policy, credential, now))
    .sort((a, b) => a.principalId.localeCompare(b.principalId) || a.id.localeCompare(b.id))
    .map(
      ({ principalId, publicKey }) =>
        `${principalId} namespaces="${SIGNATURE_NAMESPACE}" ${sshPublicKeyOf(publicKey).key}\n`,
    )
    .join('');

export {
  AUTH_PROTOCOL,
  CREDENTIAL_PURPOSES,
  POLICY_FRESHNESS,
  POLICY_NAMESPACE,
  POLICY_SCHEMA,
  PRINCIPAL_ID,
  PRIVILEGES,
  SESSION_NAMESPACE,
  activeCredentialOf,
  authorityFingerprint,
  bindingOf,
  bindingsOf,
  credentialById,
  credentialsOf,
  grantsOf,
  hostAccountsOf,
  isActive,
  machineDigestOf,
  policyDigest,
  policyProblems,
  principalById,
  principalTypeOf,
  releaseSignersOf,
  rolesOf,
  revokedOf,
  signatureKeyOf,
  sshPublicKeyOf,
};
