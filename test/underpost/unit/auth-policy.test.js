// The authorization policy and its decisions in memory: key parsing, one root-workstation authority, one binding and
// one login key per Unix account, grants with their own scope and no wildcard, the sudo state of each principal type,
// rollback and revocation, the freshness tier of each operation, the actor of a process and of a delegated request,
// the decision of each operation, signer purposes, request assertions and executor arguments, the use-case boundary
// and the OpenSSH and sudo plan of each binding.

import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import {
  bindingOf,
  hostAccountsOf,
  machineDigestOf,
  policyDigest,
  policyProblems,
  revokedOf,
  signatureKeyOf,
  sshPublicKeyOf,
} from '../../../packages/underpost-cli/src/server/auth/policy.js';
import {
  decide,
  hostFreshness,
  resolveActor,
  signerDecision,
} from '../../../packages/underpost-cli/src/server/auth/authorization.js';
import {
  OPERATIONS,
  catalogDigest,
  freshnessOf,
  operationsOf,
  operationsOfRole,
} from '../../../packages/underpost-cli/src/server/auth/operation-registry.js';
import { accessPlan, authorizedKeysScript } from '../../../packages/underpost-cli/src/server/auth/ssh-access.js';
import { jwksDigestOf, pinnedClusterOf } from '../../../packages/underpost-cli/src/server/auth/workload-identity.js';
import {
  argumentDigest,
  assertionReasons,
  requestAssertion,
} from '../../../packages/underpost-cli/src/server/auth/request-assertion.js';
import {
  EXECUTOR_ACTIONS,
  SOURCE_BUNDLE_LIMIT,
  argumentDigestOf,
  privateReleaseArgv,
  releaseDeployArgv,
} from '../../../packages/underpost-cli/src/server/auth/executor-actions.js';
import {
  enterAuthorization,
  guardedApi,
  requireAuthorization,
} from '../../../packages/underpost-cli/src/server/auth/use-case-guard.js';

const wire = (value) => {
  const data = Buffer.from(value);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  return Buffer.concat([length, data]);
};

/** A new ed25519 public key line and its fingerprint. */
const sshKey = () => {
  const raw = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const blob = Buffer.concat([wire('ssh-ed25519'), wire(raw)]);
  const fingerprint = `SHA256:${crypto.createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
  return { line: `ssh-ed25519 ${blob.toString('base64')}`, fingerprint };
};

const MACHINE = 'b7f3c2a1d4e5f60718293a4b5c6d7e8f';
const keys = { master: sshKey(), alice: sshKey(), aliceNew: sshKey(), approval: sshKey(), cron: sshKey() };

/** A cluster whose ServiceAccount tokens the policy pins, and the dns CronJob registered as its workload. */
const clusterKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const strangerKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const CLUSTER = pinnedClusterOf({
  id: 'prod',
  issuer: 'https://kubernetes.default.svc.cluster.local',
  jwks: { keys: [{ ...clusterKey.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }] },
});
const POD_UID = '6f1c2a3b-4d5e-4f60-8a9b-0c1d2e3f4a5b';
const DNS_WORKLOAD = {
  id: 'workload:prod/cron/dd-cron-dns',
  cluster: 'prod',
  namespace: 'cron',
  serviceAccount: 'dd-cron-dns',
  operations: ['cron.execute.dns'],
  scope: { deployIds: ['dd-cron'] },
  status: 'active',
};
const segment = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
/** A token of the dns workload pod, with claims or a header changed; signed by `key`. */
const tokenOf = (claims = {}, { key = clusterKey.privateKey, header = {} } = {}) => {
  const now = Math.floor(Date.now() / 1000);
  const data = `${segment({ alg: 'RS256', kid: 'k1', ...header })}.${segment({
    iss: CLUSTER.issuer,
    aud: ['underpost'],
    sub: 'system:serviceaccount:cron:dd-cron-dns',
    iat: now,
    nbf: now,
    exp: now + 600,
    'kubernetes.io': {
      namespace: 'cron',
      serviceaccount: { name: 'dd-cron-dns', uid: 'sa-uid' },
      pod: { name: 'dd-cron-dns-1', uid: POD_UID },
    },
    ...claims,
  })}`;
  return `${data}.${crypto.sign('sha256', Buffer.from(data), key).toString('base64url')}`;
};
const withWorkloads = (policy, workloads = [DNS_WORKLOAD]) => ({ ...policy, clusters: [CLUSTER], workloads });

const policyOf = (principals = [], revision = 1) => ({
  schemaVersion: 4,
  revision,
  authority: {
    nodeId: 'ws-01',
    unixUsername: 'root',
    uid: 0,
    machine: machineDigestOf({ machineId: MACHINE, nodeId: 'ws-01' }),
    credential: { id: 'master-root-1', publicKey: keys.master.line },
  },
  principals,
});

const alice = (account = {}) => ({
  id: 'user:alice',
  status: 'active',
  credentials: [
    { id: 'alice-login', purpose: 'ssh-login', publicKey: keys.alice.line, status: 'active' },
    { id: 'alice-approval', purpose: 'release-approval', publicKey: keys.approval.line, status: 'active' },
  ],
  accounts: [
    {
      nodeId: 'worker-01',
      unixUsername: 'alice',
      credentialId: 'alice-login',
      grants: [
        { role: 'cron-operator', scope: { deployIds: ['dd-cron'] } },
        { role: 'private-release-approver', scope: { deployIds: ['dd-cron'] } },
        { role: 'network-operator', scope: { nodeIds: ['worker-01'] } },
      ],
      privilege: 'none',
      ...account,
    },
  ],
});

const verifiedOf = (policy, confirmedAt = new Date().toISOString()) => {
  const digest = policyDigest(policy);
  return {
    state: 'verified',
    policy,
    digest,
    problems: [],
    applied: { digest, checkedAt: confirmedAt, confirmedAt },
    current: true,
  };
};

const identityOf = (fields = {}) => ({
  uid: 1000,
  unixUsername: 'alice',
  nodeId: 'worker-01',
  nodeRole: 'worker',
  machineId: 'another-machine',
  container: false,
  ...fields,
});

const sessionOf = (verified, fields = {}) => ({
  protocol: 2,
  sessionId: crypto.randomUUID(),
  principalId: 'user:alice',
  nodeId: 'worker-01',
  uid: 1000,
  unixUsername: 'alice',
  credentialId: 'alice-login',
  fingerprint: keys.alice.fingerprint,
  policy: { revision: verified.policy.revision, digest: verified.digest },
  catalog: catalogDigest(),
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  ...fields,
});

describe('the authorization policy', () => {
  it('parses keys and signatures by their data', () => {
    expect(sshPublicKeyOf(`${keys.alice.line} comment`).fingerprint).toBe(keys.alice.fingerprint);
    expect(() => sshPublicKeyOf('ssh-ed25519 bm90LWEta2V5')).toThrow(/truncated/);
    expect(() => sshPublicKeyOf(`ssh-rsa ${keys.alice.line.split(' ')[1]}`)).toThrow(/not a ssh-rsa key/);
    expect(() => signatureKeyOf('nope')).toThrow(/not an SSH signature/);
  });

  it('holds one authority on root, uid 0 and one machine, whose key no principal holds', () => {
    expect(policyProblems(policyOf([alice()]))).toEqual([]);
    const broken = policyOf();
    broken.authority.unixUsername = 'admin';
    expect(policyProblems(broken)).toContain('authority: the account is root, uid 0');
    expect(policyProblems({ ...policyOf(), authority: undefined })).toContain('the policy names no authority');
    const shared = alice();
    shared.credentials[0].publicKey = keys.master.line;
    expect(policyProblems(policyOf([shared])).join()).toMatch(/is the authority key: no principal holds it/);
    const rootBinding = alice({ nodeId: 'ws-01', unixUsername: 'root' });
    expect(policyProblems(policyOf([rootBinding])).join()).toMatch(/root@ws-01 is the authority/);
  });

  it('binds one Unix account on one node once, to one active ssh-login key', () => {
    const twice = {
      ...alice(),
      id: 'user:other',
      credentials: [{ id: 'other', purpose: 'ssh-login', publicKey: keys.cron.line, status: 'active' }],
    };
    twice.accounts[0].credentialId = 'other';
    expect(policyProblems(policyOf([alice(), twice])).join()).toMatch(/alice@worker-01 is bound twice/);
    expect(policyProblems(policyOf([alice({ credentialId: 'alice-approval' })])).join()).toMatch(
      /a release-approval key, not ssh-login/,
    );
    const revoked = alice();
    Object.assign(revoked.credentials[0], { status: 'revoked', revokedAt: '2026-12-09T00:00:00Z', reason: 'lost' });
    expect(policyProblems(policyOf([revoked])).join()).toMatch(/is revoked: rotate the key first/);
    revoked.accounts[0].status = 'revoked';
    expect(policyProblems(policyOf([revoked]))).toEqual([]);
  });

  it('keeps approval with a human and manifest signing apart from the principal that runs release stages', () => {
    const runner = (credentials) => ({
      id: 'service:private-release-runner',
      status: 'active',
      credentials: [
        { id: 'runner-login', purpose: 'ssh-login', publicKey: keys.alice.line, status: 'active' },
        ...credentials,
      ],
      accounts: [
        {
          nodeId: 'worker-01',
          unixUsername: 'private-release-runner',
          credentialId: 'runner-login',
          grants: [{ role: 'private-release-operator', scope: { deployIds: ['dd-cron'] } }],
          privilege: 'executor',
          actions: ['private-release'],
        },
      ],
    });
    expect(policyProblems(policyOf([runner([])]))).toEqual([]);
    const signing = { id: 'runner-builder', purpose: 'release-manifest-signing', publicKey: keys.approval.line };
    expect(policyProblems(policyOf([runner([{ ...signing, status: 'active' }])])).join()).toMatch(
      /runs release stages and holds a release-manifest-signing key/,
    );
    const approval = { id: 'runner-approval', purpose: 'release-approval', publicKey: keys.approval.line };
    expect(policyProblems(policyOf([runner([{ ...approval, status: 'active' }])])).join()).toMatch(
      /a service principal holds no release-approval key/,
    );
  });

  it('refuses an unknown role, a service approver, a wildcard, an empty scope and a role granted twice', () => {
    const granted = (grants) => policyProblems(policyOf([alice({ grants })])).join();
    expect(granted([{ role: 'cluster-admin', scope: { nodeIds: ['worker-01'] } }])).toMatch(
      /grant cluster-admin: the role is unknown/,
    );
    const service = { ...alice(), id: 'service:bot', credentials: [alice().credentials[0]] };
    expect(policyProblems(policyOf([service])).join()).toMatch(
      /grant private-release-approver: a service principal cannot hold it/,
    );
    expect(granted([{ role: 'cron-operator', scope: { deployIds: ['all'] } }])).toMatch(/never has a wildcard/);
    expect(granted([{ role: 'cron-operator', scope: { teams: ['x'] } }])).toMatch(/dimension teams is unknown/);
    expect(granted([{ role: 'cron-operator', scope: {} }])).toMatch(/an empty scope grants nothing/);
    expect(granted([{ role: 'cron-operator', scope: { deployIds: [] } }])).toMatch(/deployIds is no list of values/);
    const twice = { role: 'cron-operator', scope: { deployIds: ['dd-core'] } };
    expect(granted([...alice().accounts[0].grants, twice])).toMatch(/role cron-operator is granted twice/);
    expect(policyProblems(policyOf([alice({ privilege: 'interactive' })])).join()).toMatch(
      /privilege interactive is not one of none, executor, break-glass/,
    );
  });

  it('refuses a rollback and a revoked key that returns', () => {
    const revoked = alice();
    Object.assign(revoked.credentials[1], { status: 'revoked', revokedAt: '2026-12-09T00:00:00Z', reason: 'lost' });
    const applied = policyOf([revoked], 4);
    const previous = { revision: 4, digest: policyDigest(applied), revoked: revokedOf(applied) };
    expect(policyProblems(policyOf([alice()], 3), { previous }).join()).toMatch(/older than the applied revision 4/);
    expect(policyProblems(policyOf([alice()], 5), { previous }).join()).toMatch(/stays revoked/);
  });
});

describe('the person accounts the policy declares for its nodes', () => {
  const problemsOf = (hostAccounts) => policyProblems({ ...policyOf([alice()]), hostAccounts }).join();

  it('takes the console and the retired accounts of every node, and the ones of a node', () => {
    expect(problemsOf(undefined)).toBe('');
    expect(problemsOf({ console: ['admin'], retired: ['maas'] })).toBe('');
    expect(problemsOf({ console: [], retired: [], nodes: { 'node-a': { console: ['maas'], retired: [] } } })).toBe('');
  });

  it('lets the section of a node win over the fleet, and an active binding over both', () => {
    const { nodeId, unixUsername } = alice().accounts[0];
    const accounts = { console: ['admin', unixUsername], retired: ['maas'] };
    const policy = {
      ...policyOf([alice()]),
      hostAccounts: { ...accounts, nodes: { [nodeId]: { console: ['maas'], retired: ['admin'] } } },
    };
    expect(hostAccountsOf(policy, nodeId)).toEqual({ console: ['maas'], retired: ['admin'] });
    expect(hostAccountsOf(policy, 'another-node')).toEqual({ console: ['admin', unixUsername], retired: ['maas'] });
    expect(hostAccountsOf(policy, policy.authority.nodeId)).toEqual({ console: [], retired: [] });
    policy.principals[0].accounts[0].status = 'revoked';
    expect(hostAccountsOf(policy, nodeId).console).toEqual([unixUsername, 'maas'].sort());
  });

  it('refuses root, a user in two places, the authority node and any other field', () => {
    const none = { console: [], retired: [] };
    expect(problemsOf({ console: ['root'], retired: [] })).toMatch(/host account root is no user name of a person/);
    expect(problemsOf({ console: ['Admin;'], retired: [] })).toMatch(/is no user name of a person/);
    expect(problemsOf({ console: ['admin'], retired: ['admin'] })).toMatch(/admin is named twice/);
    const { nodeId } = policyOf([alice()]).authority;
    expect(problemsOf({ ...none, nodes: { [nodeId]: none } })).toMatch(/is the authority node/);
    const other = { console: 'admin', retired: [] };
    for (const section of [
      null,
      {},
      { console: [] },
      other,
      { ...none, password: 'x' },
      { ...none, nodes: { a: other } },
      { ...none, nodes: null },
    ])
      expect(problemsOf(section)).toMatch(/hostAccounts holds the console and the retired users of every node/);
  });
});

describe('the actor of a process', () => {
  const verified = verifiedOf(policyOf([alice()]));

  it('is the authority only as uid 0 on the authority node, a workstation, on its machine', () => {
    const root = { uid: 0, unixUsername: 'root', nodeId: 'ws-01', nodeRole: 'workstation', machineId: MACHINE };
    expect(resolveActor({ verified, identity: identityOf(root) }).kind).toBe('authority');
    expect(resolveActor({ verified, identity: identityOf({ ...root, uid: 1000, unixUsername: 'admin' }) }).kind).toBe(
      'unknown',
    );
    expect(
      resolveActor({ verified, identity: identityOf({ ...root, nodeId: 'worker-01', nodeRole: 'worker' }) }).kind,
    ).toBe('unknown');
    expect(
      resolveActor({ verified, identity: identityOf({ ...root, machineId: 'copied-node-name' }) }).reasons,
    ).toContain('not the authority: this machine is not the machine the authority recorded');
    expect(resolveActor({ verified: { state: 'absent' }, identity: identityOf(root) }).kind).toBe('unknown');
  });

  it('is the one binding of the account, with a session that matches it', () => {
    expect(resolveActor({ verified, identity: identityOf(), session: sessionOf(verified) })).toMatchObject({
      kind: 'account',
      principalId: 'user:alice',
    });
    expect(resolveActor({ verified, identity: identityOf() }).reasons).toEqual(['no session']);
    const stale = sessionOf(verified, { policy: { revision: 0, digest: 'old' } });
    expect(resolveActor({ verified, identity: identityOf(), session: stale }).reasons.join()).toMatch(/log in again/);
    const expired = sessionOf(verified, { expiresAt: '2020-01-01T00:00:00Z' });
    expect(resolveActor({ verified, identity: identityOf(), session: expired }).reasons).toContain(
      'the session expired: log in again',
    );
    const other = identityOf({ unixUsername: 'bob' });
    expect(resolveActor({ verified, identity: other }).reasons.join()).toMatch(/bob on worker-01 has no binding/);
    expect(resolveActor({ verified, identity: identityOf({ container: true }) })).toMatchObject({
      kind: 'unknown',
      reasons: ['a container without a workload identity runs local operations only'],
    });
    const pods = verifiedOf(withWorkloads(policyOf([alice()])));
    const pod = identityOf({ container: true, workload: { token: tokenOf(), podUid: POD_UID } });
    expect(resolveActor({ verified: pods, identity: pod })).toEqual({
      kind: 'workload',
      principalId: 'workload:prod/cron/dd-cron-dns',
      workload: DNS_WORKLOAD,
      reasons: [],
    });
    expect(resolveActor({ verified, identity: pod }).reasons).toEqual([
      `the workload token issuer ${CLUSTER.issuer} is no cluster of the policy`,
    ]);
  });

  it('needs a session of this protocol and operation catalog, whatever the package version', () => {
    const otherCatalog = sessionOf(verified, { catalog: 'another-catalog' });
    expect(resolveActor({ verified, identity: identityOf(), session: otherCatalog }).reasons).toContain(
      'the session is of another operation catalog: log in again',
    );
    const otherProtocol = sessionOf(verified, { protocol: 1 });
    expect(resolveActor({ verified, identity: identityOf(), session: otherProtocol }).reasons).toContain(
      'the session is not of protocol 2: log in again',
    );
  });

  it('is the binding of a delegated request, never the account of the process, while the request lasts', () => {
    const delegation = {
      protocol: 2,
      requestId: crypto.randomUUID(),
      principalId: 'user:alice',
      nodeId: 'worker-01',
      unixUsername: 'alice',
      policy: { revision: 1, digest: verified.digest },
      catalog: catalogDigest(),
      scope: { deployIds: ['dd-cron'] },
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const root = identityOf({ uid: 0, unixUsername: 'root' });
    expect(resolveActor({ verified, identity: root, delegation })).toMatchObject({
      kind: 'account',
      principalId: 'user:alice',
      delegation,
    });
    for (const [field, value, reason] of [
      ['expiresAt', '2020-01-01T00:00:00Z', 'the request ended'],
      ['nodeId', 'hub-01', 'the request names alice on hub-01, which has no binding'],
      ['catalog', 'another', 'the request is of another operation catalog'],
      ['principalId', 'user:bob', 'the request is of user:bob, not of user:alice'],
    ])
      expect(
        resolveActor({ verified, identity: root, delegation: { ...delegation, [field]: value } }).reasons.join(),
        field,
      ).toContain(reason);
  });
});

describe('the freshness of the policy of a node', () => {
  const policy = policyOf([alice()]);
  const account = (verified) => resolveActor({ verified, identity: identityOf(), session: sessionOf(verified) });
  const cron = (verified, now = new Date()) =>
    decide({
      operation: 'cron.execute.vultr',
      scope: { deployIds: ['dd-cron'] },
      actor: account(verified),
      executor: { nodeRole: 'worker' },
      freshness: hostFreshness(verified),
      now,
    });

  it('tiers each operation: none for local, provider and renewal, else read, write or sensitive', () => {
    expect(
      ['client.build', 'github.dispatch', 'auth.reconcile', 'fleet.deployment-set', 'fleet.confirm'].map(freshnessOf),
    ).toEqual(['none', 'none', 'none', 'none', 'none']);
    expect(freshnessOf('cluster.info')).toBe('read');
    expect(freshnessOf('run.deploy')).toBe('write');
    expect(['secret.apply', 'deploy.remove', 'wireguard.key', 'auth.users.change'].map(freshnessOf)).toEqual([
      'sensitive',
      'sensitive',
      'sensitive',
      'sensitive',
    ]);
  });

  it('denies an account an operation the confirmation of the node is too old for, by the tier of the operation', () => {
    const hours = (count) => new Date(Date.now() - count * 3600_000).toISOString();
    expect(cron(verifiedOf(policy, hours(23))).decision).toBe('allow');
    expect(cron(verifiedOf(policy, hours(25))).reasons.join()).toMatch(
      /cron.execute.vultr needs a policy the authority confirmed in the last 24h \(write\)/,
    );
    const never = { ...verifiedOf(policy), applied: { digest: policyDigest(policy), confirmedAt: null } };
    expect(cron(never).reasons.join()).toMatch(/was confirmed never/);
    const unapplied = { ...verifiedOf(policy), current: false };
    expect(cron(unapplied).reasons.join()).toMatch(/applied no policy of revision 1: run auth reconcile as root/);
    const authority = { kind: 'authority', principalId: 'authority', reasons: [] };
    expect(
      decide({
        operation: 'cron.execute.vultr',
        scope: { deployIds: ['dd-cron'] },
        actor: authority,
        executor: { nodeRole: 'worker' },
        freshness: hostFreshness(never),
      }).decision,
    ).toBe('allow');
  });
});

describe('the freshness of a scheduled backup', () => {
  const decisions = (options, hours) =>
    operationsOf({
      path: 'db',
      args: ['dd-a'],
      options,
      node: 'control-1',
      resolve: { selectDeployIds: ({ deployList }) => [deployList] },
    }).map(({ operation, scope }) => {
      const { decision } = decide({
        operation,
        scope,
        actor: {
          kind: 'account',
          principalId: 'service:backup',
          binding: { grants: [{ role: 'data-operator', scope: { deployIds: ['dd-a'] } }] },
          reasons: [],
        },
        executor: { nodeRole: 'control' },
        freshness: { current: true, revision: 1, confirmedAt: new Date(Date.now() - hours * 3600_000).toISOString() },
      });
      return `${operation} ${decision}`;
    });

  it('exports and applies the retention rule of the host for a day after the confirmation', () => {
    const job = { export: true, prune: true };
    expect(decisions(job, 8)).toEqual(['db.export allow', 'db.retain allow']);
    expect(decisions(job, 25)).toEqual(['db.export deny', 'db.retain deny']);
  });

  it('keeps a prune with another number of backups destructive', () => {
    for (const keep of [0, 7, NaN]) {
      expect(decisions({ prune: true, keep }, 0.5), keep).toEqual(['db.prune allow']);
      expect(decisions({ prune: true, keep }, 8), keep).toEqual(['db.prune deny']);
    }
  });
});

describe('the freshness of a delegated request', () => {
  const hours = (count) => new Date(Date.now() - count * 3600_000).toISOString();
  const verified = verifiedOf(policyOf([alice()]), hours(25));
  const decideUnder = ({ issuedAt, expiresAt = new Date(Date.now() + 1800_000).toISOString() }) =>
    decide({
      operation: 'cron.execute.vultr',
      scope: { deployIds: ['dd-cron'] },
      actor: resolveActor({
        verified,
        identity: identityOf({ uid: 0, unixUsername: 'root' }),
        delegation: {
          protocol: 2,
          requestId: crypto.randomUUID(),
          principalId: 'user:alice',
          nodeId: 'worker-01',
          unixUsername: 'alice',
          policy: { revision: 1, digest: verified.digest },
          catalog: catalogDigest(),
          scope: { deployIds: ['dd-cron'] },
          issuedAt,
          expiresAt,
        },
      }),
      executor: { nodeRole: 'worker' },
      freshness: hostFreshness(verified),
    });

  it('holds for its whole delegation when the policy was fresh as the executor accepted it', () => {
    // Confirmed 25 h ago, accepted 23.5 h after it: the write tier of 24 h held at acceptance.
    expect(decideUnder({ issuedAt: hours(1.5) }).decision).toBe('allow');
    expect(decideUnder({ issuedAt: hours(0.5) }).reasons.join()).toMatch(
      /cron.execute.vultr needs a policy the authority confirmed in the last 24h \(write\)/,
    );
  });

  it('ends with its delegation: an ended request starts no privileged step', () => {
    expect(decideUnder({ issuedAt: hours(1.5), expiresAt: hours(0.01) }).reasons.join()).toContain('the request ended');
  });
});

describe('the decision of an operation', () => {
  const verified = verifiedOf(policyOf([alice()]));
  const account = resolveActor({ verified, identity: identityOf(), session: sessionOf(verified) });
  const worker = { nodeRole: 'worker' };
  const freshness = hostFreshness(verified);

  it('allows the authority every operation and denies an unknown actor every protected one', () => {
    const authority = { kind: 'authority', principalId: 'authority', reasons: [] };
    expect(
      decide({ operation: 'cron.execute.vultr', scope: {}, actor: authority, executor: worker, freshness }).decision,
    ).toBe('allow');
    const unknown = { kind: 'unknown', principalId: null, reasons: ['no session'] };
    expect(
      decide({
        operation: 'cron.execute.vultr',
        scope: { deployIds: ['dd-cron'] },
        actor: unknown,
        executor: worker,
        freshness,
      }),
    ).toMatchObject({
      decision: 'deny',
      reasons: ['no session'],
    });
    expect(decide({ operation: 'client.build', scope: {}, actor: unknown, executor: worker, freshness }).decision).toBe(
      'allow',
    );
    expect(
      decide({ operation: 'github.dispatch', scope: {}, actor: unknown, executor: worker, freshness }),
    ).toMatchObject({
      decision: 'allow',
      class: 'provider-managed',
    });
  });

  it('allows a granted operation only inside the scope, and never on a missing target', () => {
    const cron = (deployIds) =>
      decide({ operation: 'cron.execute.vultr', scope: { deployIds }, actor: account, executor: worker, freshness });
    expect(cron(['dd-cron']).decision).toBe('allow');
    expect(cron(['dd-cron', 'dd-core']).reasons).toEqual(['deployIds dd-core is outside the cron-operator grant']);
    expect(cron([]).reasons).toEqual(['the invocation names no deployIds: a missing target grants nothing']);
    expect(
      decide({
        operation: 'deploy.apply',
        scope: { deployIds: ['dd-cron'] },
        actor: account,
        executor: worker,
        freshness,
      }).reasons.join(),
    ).toMatch(/holds no grant of a role that grants deploy.apply/);
    expect(
      decide({ operation: 'auth.users.change', scope: {}, actor: account, executor: worker, freshness }).reasons,
    ).toEqual(['auth.users.change belongs to the root-workstation authority']);
    expect(
      decide({
        operation: 'gone',
        unclassified: 'route gone is not in the catalog',
        actor: account,
        executor: worker,
        freshness,
      }).decision,
    ).toBe('deny');
  });

  it('scopes each grant on its own: the scope of one role never extends another', () => {
    const wireguard = (scope) =>
      decide({ operation: 'wireguard.host', scope, actor: account, executor: worker, freshness });
    expect(wireguard({ nodeIds: ['worker-01'] }).decision).toBe('allow');
    expect(wireguard({ nodeIds: ['hub-01'] }).reasons).toEqual([
      'nodeIds hub-01 is outside the network-operator grant',
    ]);
    const cronOnNode = decide({
      operation: 'cron.execute.vultr',
      scope: { deployIds: ['dd-core'], nodeIds: ['worker-01'] },
      actor: account,
      executor: worker,
      freshness,
    });
    expect(cronOnNode.reasons).toEqual(['deployIds dd-core is outside the cron-operator grant']);
  });

  it('keeps the control-plane publication, the private repositories and the configuration to the authority', () => {
    for (const operation of [
      'control-plane.publish',
      'repository.push-private',
      'repository.create',
      'config.sync-private',
      'config.purge',
    ])
      expect(decide({ operation, scope: {}, actor: account, executor: worker, freshness }).reasons, operation).toEqual([
        `${operation} belongs to the root-workstation authority`,
      ]);
    const workstation = { nodeRole: 'workstation', uid: 0 };
    const publish = (actor) => decide({ operation: 'control-plane.publish', scope: {}, actor, executor: workstation });
    // Before the bootstrap no policy verifies: the actor is unknown.
    expect(publish({ kind: 'unknown', principalId: null, reasons: ['no verified policy'] })).toMatchObject({
      decision: 'deny',
      reasons: ['no verified policy'],
    });
    const workload = { kind: 'workload', principalId: DNS_WORKLOAD.id, workload: DNS_WORKLOAD, reasons: [] };
    expect(publish(workload).reasons).toEqual([
      'control-plane.publish is no workload operation: a container never runs it',
    ]);
    expect(publish({ kind: 'authority', principalId: 'authority', reasons: [] }).decision).toBe('allow');
  });

  // PRD pass 5 §4: the rows of the pre- and post-bootstrap truth tables, one column per actor.
  describe('truth table', () => {
    const scopes = {
      'auth.bootstrap': {},
      'control-plane.publish': {},
      'repository.push-private': {},
      'auth.users.change': {},
      'host.permissions.change': { nodeIds: ['asus-a15'] },
      'deploy.apply': { deployIds: ['dd-core'], environments: ['production'], nodeIds: ['asus-a15'] },
      'cron.execute.dns': { deployIds: ['dd-cron'] },
      'client.build': {},
    };
    const unknownOf = (reason) => ({ kind: 'unknown', principalId: null, reasons: [reason] });
    const noPolicy = { state: 'absent', policy: null, problems: ['no policy'], current: false };
    const cdPolicy = verifiedOf(
      withWorkloads(
        policyOf([
          alice({
            grants: [
              {
                role: 'workload-operator',
                scope: { deployIds: ['dd-cyberia'], instanceIds: ['mmo-client'], environments: ['production'] },
              },
            ],
          }),
        ]),
      ),
    );
    const workstation = { kind: 'authority', principalId: 'authority', reasons: [] };
    const host = (uid, container = false) => ({ nodeRole: 'workstation', uid, container });
    const row = (operation, columns) =>
      columns.map(([actor, executor]) => decide({ operation, scope: scopes[operation], actor, executor }).decision);

    it('denies every protected operation before the bootstrap; only host root runs the bootstrap', () => {
      expect(noPolicy.state).not.toBe('verified');
      const admin = resolveActor({ verified: noPolicy, identity: identityOf({ uid: 1000, nodeId: 'asus-a15' }) });
      const root = resolveActor({ verified: noPolicy, identity: identityOf({ uid: 0, nodeId: 'asus-a15' }) });
      const containerRoot = resolveActor({ verified: noPolicy, identity: identityOf({ uid: 0, container: true }) });
      const remoteRoot = unknownOf('no binding');
      for (const actor of [admin, root, containerRoot]) expect(actor.kind).toBe('unknown');
      const columns = [
        [admin, host(1000)],
        [root, host(0)],
        [containerRoot, host(0, true)],
        [remoteRoot, { nodeRole: 'worker', uid: 0 }],
      ];
      expect(row('auth.bootstrap', columns)).toEqual(['deny', 'allow', 'deny', 'allow']);
      for (const operation of [
        'control-plane.publish',
        'repository.push-private',
        'host.permissions.change',
        'deploy.apply',
        'cron.execute.dns',
      ])
        expect(row(operation, columns), operation).toEqual(['deny', 'deny', 'deny', 'deny']);
      expect(row('client.build', columns)).toEqual(['allow', 'allow', 'allow', 'allow']);
    });

    it('keeps the authority operations to the authority after the bootstrap', () => {
      const fleetRoot = unknownOf('account root on worker-01 has no binding in the policy');
      const verified = cdPolicy;
      const cd = resolveActor({ verified, identity: identityOf(), session: sessionOf(verified) });
      const unbound = resolveActor({ verified, identity: identityOf({ unixUsername: 'bob' }) });
      const bare = resolveActor({ verified, identity: identityOf({ uid: 0, container: true }) });
      const pod = resolveActor({
        verified,
        identity: identityOf({ container: true, workload: { token: tokenOf(), podUid: POD_UID } }),
      });
      expect([cd.kind, unbound.kind, bare.kind, pod.kind]).toEqual(['account', 'unknown', 'unknown', 'workload']);
      const columns = [
        [workstation, host(0)],
        [fleetRoot, { nodeRole: 'worker', uid: 0 }],
        [cd, { nodeRole: 'worker' }],
        [unbound, { nodeRole: 'worker' }],
        [bare, { nodeRole: 'worker', uid: 0, container: true }],
        [pod, { nodeRole: 'worker', uid: 0, container: true }],
      ];
      for (const operation of ['control-plane.publish', 'repository.push-private', 'auth.users.change'])
        expect(row(operation, columns), operation).toEqual(['allow', 'deny', 'deny', 'deny', 'deny', 'deny']);
      expect(row('host.permissions.change', columns)).toEqual(['allow', 'deny', 'deny', 'deny', 'deny', 'deny']);
      expect(row('cron.execute.dns', columns)).toEqual(['allow', 'deny', 'deny', 'deny', 'deny', 'allow']);
      expect(row('client.build', columns)).toEqual(['allow', 'allow', 'allow', 'allow', 'allow', 'allow']);
    });

    it('lets a container without a workload identity read and stamp its own state, and nothing of the cluster', () => {
      const verified = cdPolicy;
      const bare = resolveActor({ verified, identity: identityOf({ container: true }) });
      const decisionOf = (path, ...args) =>
        operationsOf({ path, args }).map(
          (entry) => decide({ ...entry, actor: bare, executor: { nodeRole: 'worker', container: true } }).decision,
        );
      for (const verb of ['get', 'set', 'delete', 'list'])
        expect(decisionOf('state', verb, 'container-status'), verb).toEqual(['allow']);
      for (const verb of ['status', 'publish', 'apply']) expect(decisionOf('state', verb), verb).toEqual(['deny']);
    });
  });

  describe('a workload', () => {
    const verified = verifiedOf(withWorkloads(policyOf([alice()])));
    const pod = (token = tokenOf(), podUid = POD_UID) =>
      resolveActor({ verified, identity: identityOf({ container: true, workload: { token, podUid } }) });
    const reasonOf = (token, podUid) => pod(token, podUid).reasons;
    const executor = { nodeRole: 'worker', uid: 0, container: true };
    const run = (operation, scope = { deployIds: ['dd-cron'] }, actor = pod()) =>
      decide({ operation, scope, actor, executor });

    it('is the registered ServiceAccount of a token that verifies for its pod, and runs its operations only', () => {
      expect(pod()).toMatchObject({ kind: 'workload', principalId: 'workload:prod/cron/dd-cron-dns' });
      expect(run('cron.execute.dns').decision).toBe('allow');
      expect(run('cron.execute.backup').reasons).toEqual([
        'workload:prod/cron/dd-cron-dns is not registered for cron.execute.backup',
      ]);
      expect(run('cron.execute.dns', { deployIds: ['dd-core'] }).reasons).toEqual([
        'deployIds dd-core is outside the workload:prod/cron/dd-cron-dns registration grant',
      ]);
      expect(run('deploy.apply', { deployIds: ['dd-cron'], environments: ['production'] }).reasons).toEqual([
        'deploy.apply is no workload operation: a container never runs it',
      ]);
    });

    it('is no identity from a pod label, a copied token, or a token of another issuer, key, audience or account', () => {
      // A pod that declares a name and namespace but holds no token, or a token of another pod.
      expect(reasonOf('', POD_UID)).toEqual(['a container without a workload identity runs local operations only']);
      expect(reasonOf(tokenOf(), 'another-pod-uid')).toEqual(['the workload token belongs to another pod']);
      expect(
        reasonOf(tokenOf({ 'kubernetes.io': { namespace: 'cron', serviceaccount: { name: 'dd-cron-dns' } } })),
      ).toEqual(['the workload token is bound to no pod']);
      expect(reasonOf('a.b')).toEqual(['the workload token is no signed JWT']);
      expect(reasonOf(tokenOf({ iss: 'https://another.cluster' }))).toEqual([
        'the workload token issuer https://another.cluster is no cluster of the policy',
      ]);
      expect(reasonOf(tokenOf({}, { header: { kid: 'k2' } }))).toEqual([
        'the workload token key k2 is no pinned key of cluster prod',
      ]);
      expect(reasonOf(tokenOf({}, { header: { alg: 'none' } }))).toEqual([
        'the workload token algorithm none is refused',
      ]);
      expect(reasonOf(tokenOf({}, { key: strangerKey.privateKey }))).toEqual([
        'the workload token signature does not verify for cluster prod',
      ]);
      expect(reasonOf(tokenOf({ aud: ['https://kubernetes.default.svc'] }))).toEqual([
        'the workload token is not for the underpost audience',
      ]);
      const other = (namespace, name) => ({
        sub: `system:serviceaccount:${namespace}:${name}`,
        'kubernetes.io': { namespace, serviceaccount: { name }, pod: { uid: POD_UID } },
      });
      expect(reasonOf(tokenOf(other('default', 'dd-cron-dns')))).toEqual([
        'workload:prod/default/dd-cron-dns is no registered workload of the policy',
      ]);
      expect(reasonOf(tokenOf(other('cron', 'dd-cron-backup')))).toEqual([
        'workload:prod/cron/dd-cron-backup is no registered workload of the policy',
      ]);
      expect(reasonOf(tokenOf({ sub: 'system:serviceaccount:cron:admin' }))).toEqual([
        'the workload token subject is not its ServiceAccount',
      ]);
    });

    it('is no identity after the token expires, before it starts, or with a lifetime above the pinned one', () => {
      const now = Math.floor(Date.now() / 1000);
      expect(reasonOf(tokenOf({ iat: now - 1200, nbf: now - 1200, exp: now - 600 }))).toEqual([
        'the workload token expired',
      ]);
      expect(reasonOf(tokenOf({ iat: now + 600, nbf: now + 600, exp: now + 1200 }))).toEqual([
        'the workload token is not valid yet',
      ]);
      expect(reasonOf(tokenOf({ exp: now + 601 }))).toEqual(['the workload token lives longer than 600s']);
      expect(reasonOf(tokenOf({ nbf: undefined }))).toEqual(['the workload token has no exp, iat and nbf times']);
      expect(reasonOf(tokenOf({ nbf: now - 10 }))).toEqual([
        'the workload token times are not in order: iat, nbf, exp',
      ]);
    });

    it('takes the one algorithm each pinned key names, and a retiring key only until its last token expires', () => {
      const ecKey = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const ecToken = tokenOf(
        {},
        { key: { key: ecKey.privateKey, dsaEncoding: 'ieee-p1363' }, header: { alg: 'ES256' } },
      );
      expect(reasonOf(ecToken)).toEqual(['the workload token algorithm ES256 is not the RS256 of key k1']);
      expect(reasonOf(tokenOf({}, { header: { alg: 'HS256' } }))).toEqual([
        'the workload token algorithm HS256 is refused',
      ]);
      expect(reasonOf(tokenOf({}, { header: { kid: undefined } }))).toEqual([
        'the workload token key undefined is no pinned key of cluster prod',
      ]);
      // A rotation: the new key k2 replaces k1, and k1 verifies until the longest token it signed expires.
      const next = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
      const at = new Date();
      const rotated = pinnedClusterOf({
        id: 'prod',
        issuer: CLUSTER.issuer,
        previous: CLUSTER,
        now: at,
        jwks: { keys: [{ ...next.publicKey.export({ format: 'jwk' }), kid: 'k2', alg: 'RS256', use: 'sig' }] },
      });
      expect(rotated.keys.map(({ kid, notAfter }) => [kid, notAfter])).toEqual([
        ['k2', undefined],
        ['k1', new Date(at.getTime() + 660_000).toISOString()],
      ]);
      const policy = verifiedOf({ ...withWorkloads(policyOf([alice()])), clusters: [rotated] });
      const actorAt = (token, now) =>
        resolveActor({
          verified: policy,
          now,
          identity: identityOf({ container: true, workload: { token, podUid: POD_UID } }),
        });
      expect(actorAt(tokenOf(), at).kind).toBe('workload');
      expect(actorAt(tokenOf({}, { key: next.privateKey, header: { kid: 'k2' } }), at).kind).toBe('workload');
      expect(actorAt(tokenOf(), new Date(at.getTime() + 661_000)).reasons).toEqual([
        'the key k1 of cluster prod is retired',
      ]);
      // A later pin drops the retired key.
      const later = pinnedClusterOf({
        id: 'prod',
        issuer: CLUSTER.issuer,
        previous: rotated,
        now: new Date(at.getTime() + 700_000),
        jwks: { keys: [rotated.keys[0]] },
      });
      expect(later.keys.map(({ kid }) => kid)).toEqual(['k2']);
      // A pin older than its maximum age verifies no token: the cluster is pinned again.
      const stale = new Date(Date.parse(rotated.jwks.capturedAt) + rotated.jwks.maxAgeSeconds * 1000 + 1000);
      expect(actorAt(tokenOf({}, { key: next.privateKey, header: { kid: 'k2' } }), stale).reasons).toEqual([
        'the JWKS pin of cluster prod is stale: pin it again',
      ]);
    });

    it('pins a JWKS of public keys only, with its digest and capture time, and the issuer, never the JWKS URL', () => {
      const jwk = CLUSTER.keys[0];
      expect(CLUSTER).toMatchObject({ audience: 'underpost', maxTokenSeconds: 600 });
      expect(CLUSTER.jwks.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(CLUSTER.jwks.digest).toBe(jwksDigestOf([jwk]));
      const pin = (fields) => () => pinnedClusterOf({ id: 'prod', issuer: CLUSTER.issuer, ...fields });
      expect(pin({ jwks: { keys: [{ ...jwk, d: 'x' }] } })).toThrow(/k1 has fields that are no public key: d/);
      expect(pin({ jwks: { keys: [] } })).toThrow('the JWKS has no keys');
      const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'jwk' });
      expect(pin({ previous: CLUSTER, jwks: { keys: [{ ...other, kid: 'k1', alg: 'RS256' }] } })).toThrow(
        'the JWKS key k1 changed its key: a kid names one key',
      );
      const problemsOf = (fields) =>
        policyProblems({ ...withWorkloads(policyOf([])), clusters: [{ ...CLUSTER, ...fields }] });
      expect(problemsOf({ issuer: 'https://192.168.1.85:6443/openid/v1/jwks' })).toEqual([
        'cluster prod: issuer is the JWKS URL, not the issuer',
      ]);
      expect(problemsOf({ maxTokenSeconds: 86400 })).toEqual([
        'cluster prod: maxTokenSeconds is no integer from 600 to 3600',
      ]);
      expect(problemsOf({ jwks: undefined })).toEqual([
        'cluster prod: jwks is no record of a digest and a capture time',
        'cluster prod: jwks.maxAgeSeconds is no integer from 3600 to 7776000',
      ]);
      expect(CLUSTER.jwks.maxAgeSeconds).toBe(30 * 24 * 3600);
      expect(problemsOf({ jwks: { ...CLUSTER.jwks, maxAgeSeconds: 365 * 24 * 3600 } })).toEqual([
        'cluster prod: jwks.maxAgeSeconds is no integer from 3600 to 7776000',
      ]);
      expect(problemsOf({ keys: [{ ...jwk, alg: 'none' }] })).toEqual([
        'cluster prod: key k1 is no public RSA or EC key with a kid and its algorithm',
      ]);
      expect(problemsOf({ keys: [{ ...jwk, notAfter: new Date().toISOString() }] })).toEqual([
        'cluster prod: every key is retiring',
      ]);
    });

    it('is no identity when the workload is revoked or the policy of the pod does not verify', () => {
      const revoked = verifiedOf(withWorkloads(policyOf([alice()]), [{ ...DNS_WORKLOAD, status: 'revoked' }]));
      const identity = identityOf({ container: true, workload: { token: tokenOf(), podUid: POD_UID } });
      expect(resolveActor({ verified: revoked, identity }).reasons).toEqual([
        'workload:prod/cron/dd-cron-dns is revoked',
      ]);
      const unsigned = {
        state: 'invalid',
        policy: null,
        problems: ['no policy signature at /home/dd/engine/engine-private/deploy/conf.identity.json.sig'],
      };
      expect(resolveActor({ verified: unsigned, identity }).reasons).toEqual([
        'the policy of this pod is invalid: no policy signature at /home/dd/engine/engine-private/deploy/conf.identity.json.sig',
      ]);
    });

    it('is registered in a valid policy only: a pinned cluster of public keys, and workload operations', () => {
      const problemsOf = (fields) => policyProblems(withWorkloads(policyOf([]), [{ ...DNS_WORKLOAD, ...fields }]));
      expect(problemsOf({})).toEqual([]);
      expect(problemsOf({ operations: ['deploy.apply'] })).toEqual([
        'workload workload:prod/cron/dd-cron-dns: deploy.apply is no workload operation',
      ]);
      expect(problemsOf({ cluster: 'staging', id: 'workload:staging/cron/dd-cron-dns' })).toEqual([
        'workload workload:staging/cron/dd-cron-dns: cluster staging is not pinned',
      ]);
      expect(problemsOf({ id: 'workload:prod/cron/admin' })).toEqual([
        'workload workload:prod/cron/admin: the id is not workload:prod/cron/dd-cron-dns',
      ]);
      const secret = {
        ...withWorkloads(policyOf([])),
        clusters: [{ ...CLUSTER, keys: [{ ...CLUSTER.keys[0], d: 'x' }] }],
      };
      expect(policyProblems(secret)).toEqual([
        'cluster prod: key k1 is no public RSA or EC key with a kid and its algorithm',
      ]);
    });
  });

  it('lets the forward proxy unit start its listener with no grant: the unit it runs is the guarded change', () => {
    const unknown = { kind: 'unknown', principalId: null, reasons: ['no session'] };
    const [entry] = operationsOf({ path: 'wireguard', options: { forwardProxyListen: true }, node: 'hub-a' });
    expect(entry.operation).toBe('forward-proxy.serve');
    expect(
      decide({ operation: entry.operation, scope: entry.scope, actor: unknown, executor: { nodeRole: 'hub', uid: 0 } }),
    ).toMatchObject({ decision: 'allow', class: 'provider-managed', provider: 'systemd' });
    const [change] = operationsOf({ path: 'wireguard', options: { forwardProxyServer: true }, node: 'hub-a' });
    expect(
      decide({
        operation: change.operation,
        scope: change.scope,
        actor: unknown,
        executor: { nodeRole: 'hub', uid: 0 },
      }),
    ).toMatchObject({ operation: 'forward-proxy.change', decision: 'deny' });
  });

  it('lets only root change the trust root of a host: the bootstrap is the one step before a policy', () => {
    const unknown = { kind: 'unknown', principalId: null, reasons: ['no verified policy'] };
    const bootstrap = (uid) =>
      decide({ operation: 'auth.bootstrap', scope: {}, actor: unknown, executor: { nodeRole: 'workstation', uid } });
    expect(bootstrap(0)).toMatchObject({ decision: 'allow', class: 'provider-managed', provider: 'unix-root' });
    expect(bootstrap(1000).reasons).toEqual(['auth.bootstrap changes the trust root of this host: only root runs it']);
    expect(bootstrap(undefined).decision).toBe('deny');
    expect(
      decide({
        operation: 'auth.bootstrap',
        scope: {},
        actor: unknown,
        executor: { nodeRole: 'workstation', uid: 0, container: true },
      }).reasons,
    ).toEqual(['auth.bootstrap changes the trust root of a host: never in a container']);
    expect(
      decide({ operation: 'repository.push', scope: {}, actor: unknown, executor: { nodeRole: 'worker', uid: 1000 } })
        .decision,
    ).toBe('allow');
  });

  it('scopes an instance deployment to the instance families of the grant', () => {
    const scoped = verifiedOf(
      policyOf([
        alice({
          grants: [
            {
              role: 'workload-operator',
              scope: { deployIds: ['dd-cyberia'], instanceIds: ['mmo-client'], environments: ['production'] },
            },
          ],
        }),
      ]),
    );
    const cd = resolveActor({ verified: scoped, identity: identityOf(), session: sessionOf(scoped) });
    expect(cd.kind).toBe('account');
    const request = (instanceId) =>
      EXECUTOR_ACTIONS['deploy-instance'].operations({ deployId: 'dd-cyberia', instanceId, environment: 'production' });
    const decisions = (instanceId) =>
      request(instanceId).map(({ operation, scope }) =>
        decide({ operation, scope, actor: cd, executor: { nodeRole: 'control' }, freshness: hostFreshness(scoped) }),
      );
    expect(decisions('mmo-client').map(({ decision }) => decision)).toEqual(['allow', 'allow']);
    expect(decisions('mmo-server').map(({ reasons }) => reasons)).toEqual([
      ['instanceIds mmo-server is outside the workload-operator grant'],
      ['instanceIds mmo-server is outside the workload-operator grant'],
    ]);
    const unscoped = decide({
      operation: 'run.instance',
      scope: { deployIds: ['dd-cyberia'], environments: ['production'] },
      actor: cd,
      executor: { nodeRole: 'control' },
      freshness: hostFreshness(scoped),
    });
    expect(unscoped.reasons).toEqual(['the invocation names no instanceIds: a missing target grants nothing']);
  });

  it('denies an operation on a node without its capability, to the authority too', () => {
    const authority = { kind: 'authority', principalId: 'authority', reasons: [] };
    expect(
      decide({
        operation: 'private-release.build',
        scope: {},
        actor: authority,
        executor: { nodeRole: 'workstation' },
      }).reasons,
    ).toEqual(['node role workstation lacks release-execution']);
  });

  it('builds a release only on a control or worker node its document assigns the build capability', () => {
    const authority = { kind: 'authority', principalId: 'authority', reasons: [] };
    expect(operationsOfRole('private-release-build-agent')).toEqual([
      'private-release.build-execute',
      'private-release.build-report',
    ]);
    const reasons = (executor) =>
      decide({ operation: 'private-release.build-execute', scope: {}, actor: authority, executor }).reasons;
    expect(reasons({ nodeRole: 'worker' })).toEqual(['node role worker lacks private-release-build']);
    expect(reasons({ nodeRole: 'workstation', capabilities: ['private-release-build'] })).toEqual([
      'node role workstation lacks private-release-build',
    ]);
    expect(reasons({ nodeRole: 'worker', capabilities: ['private-release-build'] })).toEqual([]);
    expect(operationsOfRole('private-release-build-agent')).not.toContain('private-release.build');
    expect(operationsOf({ path: 'private-release', args: ['builders', 'dd-cyberia'], options: {} })[0]).toMatchObject({
      operation: 'private-release.builders',
      scope: { deployIds: ['dd-cyberia'] },
    });
    expect(operationsOfRole('private-release-deployer')).toContain('private-release.builders');
    expect(
      operationsOf({ path: 'private-release', args: ['prune', 'dd-cyberia'], options: {}, node: 'control-1' })[0],
    ).toMatchObject({
      operation: 'private-release.prune',
      scope: { deployIds: ['dd-cyberia'], nodeIds: ['control-1'] },
    });
    expect(operationsOfRole('private-release-deployer')).toContain('private-release.prune');
  });

  it('stores an NFS root only on a worker its document assigns the storage, for its own role', () => {
    const authority = { kind: 'authority', principalId: 'authority', reasons: [] };
    expect(operationsOfRole('nfs-root-operator')).toEqual([
      'nfs-root.publish',
      'nfs-root.read',
      'nfs-root.service',
      'nfs-root.storage',
      'nfs-root.storage-format',
    ]);
    expect(OPERATIONS['nfs-root.storage-format']).toMatchObject({ risk: 'destructive', confirmation: true });
    expect(operationsOfRole('fleet-sync-operator')).not.toContain('nfs-root.storage-format');
    expect(operationsOfRole('baremetal-operator')).not.toContain('nfs-root.publish');
    expect(operationsOfRole('fleet-sync-operator')).toContain('nfs-root.service');
    expect(operationsOfRole('fleet-sync-operator')).not.toContain('nfs-root.publish');
    const reasons = (executor) =>
      decide({ operation: 'nfs-root.publish', scope: {}, actor: authority, executor }).reasons;
    expect(reasons({ nodeRole: 'worker' })).toEqual(['node role worker lacks nfs-root-storage']);
    expect(reasons({ nodeRole: 'control', capabilities: ['nfs-root-storage'] })).toHaveLength(1);
    expect(reasons({ nodeRole: 'worker', capabilities: ['nfs-root-storage'] })).toEqual([]);
  });

  it('confirms a sandbox reset one time, for the cluster and for the MongoDB data it names', () => {
    const ids = (path, args, options = {}) =>
      operationsOf({ path, args, options, node: 'laptop' }).map(({ operation }) => operation);
    for (const operation of ['up', 'dev', 'status', 'down'])
      expect(ids('sandbox', [operation, 'kind']), operation).toEqual(['sandbox.run']);
    expect(ids('sandbox', ['reset', 'kind'])).toEqual(['cluster.reset']);
    expect(ids('sandbox', ['reset', 'kind'], { resetMongodb: true })).toEqual([
      'cluster.reset',
      'cluster.datastore-reset',
    ]);
    expect(ids('cluster', [], { dev: true, kind: true, reset: true })).toEqual(['cluster.reset']);
    expect(ids('cluster', [], { dev: true, kind: true })).toEqual(ids('cluster', [], { dev: true }));
    for (const id of ['cluster.reset', 'cluster.datastore-reset'])
      expect(OPERATIONS[id]).toMatchObject({ risk: 'destructive', confirmation: true });
  });

  it('gives each --apply of baremetal the operation of what it changes', () => {
    const ids = (options, args = []) =>
      operationsOf({ path: 'baremetal', args, options, node: 'node-1' }).map(({ operation }) => operation);
    expect(ids({ configure: true, workflow: 'p', nfsTarget: 'n' })).toEqual(['baremetal.read']);
    expect(ids({ configure: true, apply: true })).toContain('baremetal.policy');
    expect(ids({ infraReconcile: true })).toEqual(['baremetal.read']);
    expect(ids({ infraReconcile: true, apply: true })).toContain('baremetal.enroll');
    expect(ids({ storagePrepare: true, apply: true })).toContain('baremetal.enroll');
    expect(ids({ storageInspect: true }, ['node-1'])).toEqual(['baremetal.read']);
    expect(ids({ storageInspect: true })).toEqual(['nfs-root.read']);
    expect(ids({ storageFormat: 'S1' })).toEqual(['baremetal.enroll']);
    expect(ids({ eepromConfig: true })).toEqual(['baremetal.boot']);
    expect(ids({ networkNormalize: true, apply: true })).toEqual(['baremetal.read', 'baremetal.network']);
    expect(ids({ maasReconcile: true, apply: true }, ['node-2'])).toEqual(['baremetal.read', 'baremetal.commission']);
    expect(ids({ configSet: { 'maas/controller': 'node-2' } })).toEqual(['baremetal.policy']);
    expect(ids({ configSet: { 'maas/controller': 'node-2' }, apply: true })).toEqual(['baremetal.policy']);
    for (const role of ['baremetal-commissioner', 'baremetal-operator', 'nfs-root-operator'])
      expect(operationsOfRole(role), role).not.toContain('baremetal.policy');
  });

  it('scopes a run to each environment it names: a cluster-viewer reads traffic, a workload-operator stops', () => {
    const scopeOf = (args, options) => operationsOf({ path: 'run', args, options, node: 'control-1' })[0].scope;
    expect(scopeOf(['get-traffic'], { env: 'development,production' }).environments).toEqual([
      'development',
      'production',
    ]);
    expect(scopeOf(['get-traffic'], {}).environments).toEqual([]);
    expect(scopeOf(['stop'], { deployId: 'dd-cyberia', env: 'production' })).toMatchObject({
      deployIds: ['dd-cyberia'],
      environments: ['production'],
    });
    expect(operationsOfRole('cluster-viewer')).toContain('run.get-traffic');
    expect(operationsOfRole('workload-operator')).toContain('run.stop');
  });

  it('reads the container log of a deploy id for the roles that change its workloads', () => {
    expect(
      operationsOf({
        path: 'deploy',
        args: ['dd-cyberia', 'production'],
        options: { logs: 'dd-cyberia-production-blue', tail: '50', follow: true },
        resolve: { selectDeployIds: ({ deployList }) => deployList.split(',') },
      })[0],
    ).toMatchObject({ operation: 'deploy.logs', scope: { deployIds: ['dd-cyberia'], environments: ['production'] } });
    expect(operationsOfRole('workload-operator')).toContain('deploy.logs');
    expect(operationsOfRole('private-release-deployer')).toContain('deploy.logs');
    expect(operationsOfRole('deployment-viewer')).not.toContain('deploy.logs');
  });

  it('keeps the deploy of a private release apart from its stages, and refuses its recover to every actor', () => {
    const authority = { kind: 'authority', principalId: 'authority', reasons: [] };
    expect(operationsOfRole('private-release-operator')).toContain('private-release.transfer');
    expect(operationsOfRole('private-release-importer')).toEqual(['private-release.import']);
    const importReasons = (nodeRole) =>
      decide({ operation: 'private-release.import', scope: {}, actor: authority, executor: { nodeRole } }).reasons;
    expect(['control', 'worker', 'hypervisor'].flatMap(importReasons)).toEqual([]);
    expect(importReasons('workstation')).toEqual(['node role workstation lacks release-import']);
    const { decision, reasons } = decide({
      operation: 'private-release.recover',
      scope: {},
      actor: authority,
      executor: { nodeRole: 'control' },
    });
    expect(decision).toBe('deny');
    expect(reasons[0]).toMatch(/ADR 0035/);
    const deployPath = ['run.deploy', 'deployment.configure', 'deployment.recover', 'deployment.prune'];
    expect(operationsOfRole('private-release-operator').filter((id) => deployPath.includes(id))).toEqual([]);
    expect(operationsOfRole('private-release-operator')).not.toContain('private-release.deploy');
    // The deployer runs an approved release: it makes, approves and builds none, and removes no record.
    const deployer = operationsOfRole('private-release-deployer');
    expect(deployer).toEqual(expect.arrayContaining(['private-release.deploy', 'deployment.configure', 'run.sync']));
    for (const stage of ['plan', 'approve', 'acquire', 'dependencies', 'build', 'transfer'])
      expect(deployer, stage).not.toContain(`private-release.${stage}`);
    for (const id of ['run.deploy', 'deployment.prune', 'secret.change', 'db.change'])
      expect(deployer, id).not.toContain(id);
  });

  it('accepts a release signer of the purpose, type, role and deploy id the document needs', () => {
    const { policy } = verified;
    const plan = { purpose: 'release-approval', principalType: 'human', role: 'private-release-approver' };
    const credential = { ...alice().credentials[1], principalId: 'user:alice' };
    const signer = (scope) =>
      signerDecision({
        policy,
        document: plan,
        principal: 'user:alice',
        credential,
        fingerprint: keys.approval.fingerprint,
        scope,
      });
    expect(signer({ deployId: 'dd-cron' }).decision).toBe('allow');
    expect(signer({ deployId: 'dd-core' }).reasons).toEqual([
      'user:alice holds no private-release-approver binding for dd-core',
    ]);
  });
});

describe('the sudo state of a binding', () => {
  const service = (account) => ({
    id: 'service:cd',
    status: 'active',
    credentials: [{ id: 'cd-login', purpose: 'ssh-login', publicKey: keys.cron.line, status: 'active' }],
    accounts: [
      {
        nodeId: 'control',
        unixUsername: 'underpost-cd',
        credentialId: 'cd-login',
        grants: [{ role: 'workload-operator', scope: { deployIds: ['dd-core'], environments: ['production'] } }],
        privilege: 'executor',
        actions: ['deploy-target'],
        ...account,
      },
    ],
  });

  it('gives a human none or break-glass, a service account the executor, and root of a service none', () => {
    expect(policyProblems(policyOf([service()]))).toEqual([]);
    expect(policyProblems(policyOf([service({ privilege: 'none' })])).join()).toMatch(
      /reaches root only through the executor/,
    );
    expect(policyProblems(policyOf([service({ privilege: 'break-glass' })])).join()).toMatch(
      /a service account holds no break-glass rule/,
    );
    expect(policyProblems(policyOf([service({ unixUsername: 'root', privilege: 'executor' })])).join()).toMatch(
      /root runs the executor directly/,
    );
    expect(policyProblems(policyOf([alice({ privilege: 'executor' })])).join()).toMatch(/a human account holds no/);
  });

  it('names the executor actions of a service binding, and none of a human binding', () => {
    const problems = (principal) => policyProblems(policyOf([principal])).join();
    expect(problems(service({ actions: undefined }))).toMatch(/a service account names its executor actions/);
    expect(problems(service({ actions: [] }))).toMatch(/a service account names its executor actions/);
    expect(problems(service({ actions: ['deploy-target', 'status'] }))).toMatch(/executor actions status are unknown/);
    expect(problems(service({ actions: ['shell'] }))).toMatch(/executor actions shell are unknown/);
    expect(problems(service({ actions: ['cli', 'cli'] }))).toMatch(/executor action cli is named twice/);
    expect(problems(alice({ actions: ['cli'] }))).toMatch(/a human account requests no executor action/);
    expect(policyProblems(policyOf([service({ actions: ['deploy-instance', 'confirm'] })]))).toEqual([]);
  });

  it('forces each service key to the executor, with its one sudo rule and no shell, PTY or forwarding', () => {
    const [cd] = accessPlan(policyOf([service()]), { executor: '/x/exec' });
    expect(cd.keys[0].options).toBe('restrict,command="sudo -n /x/exec"');
    expect(cd.sudoRule).toBe('underpost-cd ALL=(root) NOPASSWD: /x/exec ""');
    const [root] = accessPlan(policyOf([service({ unixUsername: 'root', privilege: 'none' })]), {
      executor: '/x/exec',
    });
    expect(root.keys[0].options).toBe('restrict,command="/x/exec"');
    expect(root.sudoRule).toBe('');
    const script = authorizedKeysScript(cd);
    expect(script).toContain(
      `restrict,command="sudo -n /x/exec" ${sshPublicKeyOf(keys.cron.line).key} underpost:cd-login`,
    );
    expect(script).toContain(`rule='underpost-cd ALL=(root) NOPASSWD: /x/exec ""'`);
    const [human] = accessPlan(policyOf([alice()]));
    expect(human.keys[0].options).toBe('');
  });
});

describe('a request assertion', () => {
  const status = {
    protocol: 2,
    nodeId: 'control',
    account: 'underpost-cd',
    uid: 1100,
    binding: { principalId: 'service:cd', credentialId: 'cd-login', fingerprint: keys.cron.fingerprint },
    policy: { revision: 3, digest: 'd'.repeat(64) },
    catalog: catalogDigest(),
  };
  const expected = {
    protocol: 2,
    nodeId: 'control',
    unixUsername: 'underpost-cd',
    uid: 1100,
    principalId: 'service:cd',
    credentialId: 'cd-login',
    fingerprint: keys.cron.fingerprint,
    policy: { digest: 'd'.repeat(64) },
    catalog: catalogDigest(),
  };
  const args = { deployId: 'dd-core', operation: 'sync-deploy', deploymentId: '', environment: 'production' };
  const contract = EXECUTOR_ACTIONS['deploy-target'];
  const operations = contract.operations(args, status);
  const reasonsOf = (assertion, fields = {}) =>
    assertionReasons(assertion, { expected, action: 'deploy-target', args, operations, ...fields });

  it('binds the node, account, key, policy, catalog, operations and argument digest, for five minutes', () => {
    const assertion = requestAssertion({ status, action: 'deploy-target', args, operations });
    expect(reasonsOf(assertion)).toEqual([]);
    expect(assertion.operations).toEqual([
      { operation: 'run.sync', scope: { deployIds: ['dd-core'], environments: ['production'] } },
    ]);
    expect(Date.parse(assertion.expiresAt) - Date.parse(assertion.issuedAt)).toBe(5 * 60_000);
    expect(assertion.argumentDigest).toBe(argumentDigest({ action: 'deploy-target', args }));
    expect(JSON.stringify(assertion)).not.toContain('sync-deploy');
  });

  it('refuses another node, policy or catalog, other arguments or operations, a future or expired request', () => {
    const assertion = requestAssertion({ status, action: 'deploy-target', args, operations });
    expect(reasonsOf({ ...assertion, nodeId: 'hub' })).toContain("the request nodeId is not this node's nodeId");
    expect(reasonsOf({ ...assertion, policy: { revision: 2, digest: 'old' } })).toContain(
      'the request is of policy revision 2, not the one this node holds',
    );
    expect(reasonsOf({ ...assertion, catalog: 'other' })).toContain('the request is of another operation catalog');
    expect(reasonsOf(assertion, { args: { ...args, deployId: 'dd-cyberia' } })).toContain(
      'the arguments are not the arguments the request signs',
    );
    expect(reasonsOf({ ...assertion, operations: [{ operation: 'run.deploy', scope: {} }] })).toContain(
      'the request names operations the action deploy-target is not',
    );
    const future = new Date(Date.now() + 10 * 60_000);
    expect(reasonsOf(requestAssertion({ status, action: 'deploy-target', args, operations, now: future }))).toContain(
      'the request is issued in the future: check the clocks',
    );
    const past = new Date(Date.now() - 10 * 60_000);
    expect(reasonsOf(requestAssertion({ status, action: 'deploy-target', args, operations, now: past }))).toContain(
      'the request expired',
    );
    expect(reasonsOf({ ...assertion, expiresAt: new Date(Date.now() + 3600_000).toISOString() })).toContain(
      'the request lives longer than five minutes',
    );
  });

  it('takes only the arguments each executor action declares', () => {
    expect(EXECUTOR_ACTIONS['deploy-target'].args({ ...args, operation: 'deploy' })).toEqual([
      'deploymentId is a dep-<time>-<hex> for deploy and empty otherwise',
    ]);
    expect(EXECUTOR_ACTIONS['deploy-target'].args({ ...args, script: 'x' })).toEqual([
      'args has unknown fields: script',
    ]);
    expect(EXECUTOR_ACTIONS.cli.args({ argv: ['cron', ''] })).toEqual([
      'argv holds a word that is empty, too long or not text',
    ]);
    expect(EXECUTOR_ACTIONS.diagnose.args({ name: 'rm -rf /' })).toEqual([
      'name is not cpu, memory, disk, network, access, hardware',
    ]);
    expect(EXECUTOR_ACTIONS.diagnose.operations({ name: 'access' }, { nodeId: 'n' })[0].operation).toBe(
      'host.access.read',
    );
    expect(EXECUTOR_ACTIONS.diagnose.operations({ name: 'cpu' }, { nodeId: 'n' })[0].operation).toBe('host.diagnose');
    expect(EXECUTOR_ACTIONS.egress.args({ state: 'blocked' })).toEqual([]);
    expect(EXECUTOR_ACTIONS.egress.args({ state: 'open' })).toEqual([]);
    expect(EXECUTOR_ACTIONS.egress.args({ state: '--flush' })).toEqual(['state is not blocked, open']);
    expect(EXECUTOR_ACTIONS.egress.args({ state: 'open', argv: ['ip'] })).toEqual(['args has unknown fields: argv']);
    expect(EXECUTOR_ACTIONS.egress.operations({ state: 'blocked' }, { nodeId: 'vultr' })).toEqual([
      { operation: 'network.firewall', scope: { nodeIds: ['vultr'] } },
    ]);
    const bundle = { size: 2048, sha256: 'e'.repeat(64), basis: null };
    const set = (branch, engineBundle = bundle) => ({
      engine: { repository: 'o/engine', branch, commit: 'a'.repeat(40), bundle: engineBundle },
      enginePrivate: {
        repository: 'o/engine-private',
        branch: 'main',
        commit: 'b'.repeat(40),
        bundle: { ...bundle, basis: 'f'.repeat(40) },
      },
      policy: { revision: 1, digest: 'd'.repeat(64) },
      catalog: 'c'.repeat(64),
    });
    expect(EXECUTOR_ACTIONS['deployment-set'].args(set('release/x'))).toEqual([]);
    for (const branch of ['a..b', '-x', 'a b', '--upload-pack=x'])
      expect(EXECUTOR_ACTIONS['deployment-set'].args(set(branch)), branch).toEqual(['engine.branch is invalid']);
    expect(
      EXECUTOR_ACTIONS['deployment-set'].args({ ...set('main'), engine: { ...set('main').engine, bundle: null } }),
    ).toEqual(['engine.bundle is no object']);
    expect(
      EXECUTOR_ACTIONS['deployment-set'].args(
        set('main', { size: SOURCE_BUNDLE_LIMIT + 1, sha256: 'x', basis: 'HEAD' }),
      ),
    ).toEqual([
      `engine.bundle.size is no size of 1 to ${SOURCE_BUNDLE_LIMIT} bytes`,
      'engine.bundle.sha256 is no sha256 digest',
      'engine.bundle.basis is no full commit id or null',
    ]);
    expect(EXECUTOR_ACTIONS['deployment-set'].args(set('main', { ...bundle, token: 'x' }))).toEqual([
      'engine.bundle has unknown fields: token',
    ]);
    expect(
      EXECUTOR_ACTIONS.probe.args({ namespace: 'm', service: 'b', port: 9115, module: 'icmp', target: 'a;b' }),
    ).toEqual(['target is no host, address or URL']);
    const instance = {
      deployId: 'dd-cyberia',
      instanceId: 'mmo-client',
      environment: 'production',
      releaseId: 'rel-20261210T120000000Z-a1b2c3',
      sourceChannel: 'private',
      replicas: '',
    };
    expect(EXECUTOR_ACTIONS['deploy-instance'].args(instance)).toEqual([]);
    expect(EXECUTOR_ACTIONS['deploy-instance'].args({ ...instance, releaseId: '' })).toEqual([
      'releaseId is no rel-<time>-<hex>',
    ]);
    expect(
      EXECUTOR_ACTIONS['deploy-instance'].args({ ...instance, instanceId: '../x', environment: 'staging' }),
    ).toEqual(['instanceId is no instance id', 'environment is not production']);
    expect(EXECUTOR_ACTIONS['deploy-instance'].args({ ...instance, script: 'x' })).toEqual([
      'args has unknown fields: script',
    ]);
  });
});

describe('the private release stages a runner takes', () => {
  const contract = EXECUTOR_ACTIONS['private-release'];
  const releaseId = 'rel-20261210T120000000Z-a1b2c3';
  const signature = '-----BEGIN SSH SIGNATURE-----\nU1NIU0lH\n-----END SSH SIGNATURE-----\n';
  const request = (fields) => {
    const args = {
      stage: 'acquire',
      releaseId,
      deployId: 'dd-cyberia',
      environment: 'production',
      workloadNodes: [],
      branch: '',
      approvalDigest: 'a'.repeat(64),
      signature: '',
      buildNode: '',
      ...fields,
    };
    return { ...args, argumentDigest: argumentDigestOf(args) };
  };

  it('takes one named stage of one release, its deployment and approved plan, as a digest it checks', () => {
    expect(contract.args(request({}))).toEqual([]);
    const plan = { stage: 'plan', releaseId: '', approvalDigest: '', branch: 'release/x' };
    expect(contract.args(request({ ...plan, buildNode: 'auto' }))).toEqual([]);
    expect(contract.args(request({ ...plan, buildNode: 'build-1', workloadNodes: ['worker-1'] }))).toEqual([]);
    for (const buildNode of ['', 'a;b'])
      expect(contract.args(request({ ...plan, buildNode })), buildNode).toEqual([
        'buildNode is auto or a node name for plan and empty otherwise',
      ]);
    expect(contract.args(request({ buildNode: 'auto' }))).toEqual([
      'buildNode is auto or a node name for plan and empty otherwise',
    ]);
    expect(contract.args(request({ stage: 'show', approvalDigest: '' }))).toEqual([]);
    expect(contract.args(request({ stage: 'approve', signature }))).toEqual([]);
    expect(contract.operations(request({ stage: 'build' }))).toEqual([
      { operation: 'private-release.build', scope: { deployIds: ['dd-cyberia'] } },
    ]);
  });

  it('lets the operator of a runner run every stage: it records a signed approval and gives none', () => {
    const operator = operationsOfRole('private-release-operator');
    const stages = ['plan', 'approve', 'acquire', 'dependencies', 'build', 'transfer', 'verify'];
    const operations = stages.map((stage) => contract.operations(request({ stage, signature }))[0].operation);
    expect(operations.filter((id) => !operator.includes(id))).toEqual([]);
    expect(operations).toContain('private-release.record-approval');
    expect(operator).not.toContain('private-release.approve');
    const approval = (options) =>
      operationsOf({
        path: 'private-release',
        args: ['approve', 'rel-1'],
        options,
        resolve: { releaseDeployId: () => 'dd-cyberia' },
      }).map(({ operation }) => operation);
    expect(approval({ signature: '/tmp/plan.json.sig' })).toEqual(['private-release.record-approval']);
    expect(approval({})).toEqual(['private-release.approve']);
    expect(approval({ node: 'control', signature: 'x' })).toEqual(['private-release.dispatch']);
  });

  it('refuses a free stage, a cluster stage, a shell word, an unapproved later stage and a changed argument', () => {
    for (const stage of ['shell', 'deploy', 'recover'])
      expect(contract.args(request({ stage }))).toEqual([
        'stage is not plan, show, approve, acquire, prepare-context, dependencies, build, transfer, verify',
      ]);
    expect(contract.operations(request({ stage: 'transfer' }))).toEqual([
      { operation: 'private-release.transfer', scope: { deployIds: ['dd-cyberia'] } },
    ]);
    expect(contract.args({ ...request({}), argv: ['sh'] })).toEqual(['args has unknown fields: argv']);
    expect(contract.args(request({ approvalDigest: '' }))).toEqual([
      'approvalDigest is the approved plan digest after show and empty before',
    ]);
    const plan = { stage: 'plan', releaseId: '', approvalDigest: '', branch: 'main', buildNode: 'auto' };
    for (const fields of [{ ...plan, workloadNodes: ['a;b'] }, { workloadNodes: ['worker-1'] }])
      expect(contract.args(request(fields))).toEqual([
        'workloadNodes is at most 16 distinct node names for plan and empty otherwise',
      ]);
    expect(
      contract.args(request({ stage: 'plan', releaseId: '', approvalDigest: '', branch: 'a..b', buildNode: 'auto' })),
    ).toEqual(['branch is the release channel for plan and empty otherwise']);
    expect(contract.args(request({ stage: 'approve', signature: 'x' }))).toEqual([
      'signature is the armored approval of the plan for approve and empty otherwise',
    ]);
    expect(contract.args({ ...request({}), deployId: 'dd-core' })).toEqual([
      'argumentDigest is not the digest of the arguments',
    ]);
  });

  it('runs a fixed command line of validated ids: the approved plan is checked before each later stage', () => {
    expect(
      privateReleaseArgv(request({ stage: 'plan', releaseId: '', branch: 'release/x', buildNode: 'auto' })),
    ).toEqual(['private-release', 'plan', 'dd-cyberia', '--branch', 'release/x', '--build-node', 'auto']);
    expect(
      privateReleaseArgv(
        request({ stage: 'plan', releaseId: '', branch: 'main', buildNode: 'auto', workloadNodes: ['w-1', 'w-2'] }),
      ).slice(3, 5),
    ).toEqual(['--workload-node', 'w-1,w-2']);
    expect(privateReleaseArgv(request({ stage: 'show' }))).toEqual([
      'private-release',
      'show',
      releaseId,
      '--plan-document',
    ]);
    expect(privateReleaseArgv(request({ stage: 'approve', signature }), '/tmp/s/plan.json.sig')).toEqual([
      'private-release',
      'approve',
      releaseId,
      '--signature',
      '/tmp/s/plan.json.sig',
      '--expect-plan',
      'a'.repeat(64),
    ]);
    expect(privateReleaseArgv(request({ stage: 'verify' }))).toEqual([
      'private-release',
      'verify',
      releaseId,
      '--expect-plan',
      'a'.repeat(64),
    ]);
  });
});

describe('the deploy of one approved private release', () => {
  const contract = EXECUTOR_ACTIONS['release-deploy'];
  const request = {
    releaseId: 'rel-20261210T120000000Z-a1b2c3',
    deployId: 'dd-cyberia',
    environment: 'production',
    approvalDigest: 'a'.repeat(64),
    start: 'sync',
    replicas: '',
    restorePoint: 'mongodb/backup-1',
    restorePointVerifiedBy: 'operator@example.com',
    discardLiveChanges: '',
    discardReason: '',
    skipContentRelease: false,
    debug: false,
  };

  it('takes one approved release with its restore point and its expected start, and decides one operation', () => {
    expect(contract.args(request)).toEqual([]);
    expect(contract.args({ ...request, start: 'init', replicas: '1' })).toEqual([]);
    expect(contract.operations(request)).toEqual([
      { operation: 'private-release.deploy', scope: { deployIds: ['dd-cyberia'], environments: ['production'] } },
    ]);
  });

  it('refuses a missing or unknown field, an option word, an unknown start and a start without a count', () => {
    const { restorePoint, ...missing } = request;
    expect(contract.args(missing)).toEqual(['args has no restorePoint']);
    expect(contract.args({ ...request, argv: ['sh'] })).toEqual(['args has unknown fields: argv']);
    expect(contract.args({ ...request, restorePoint: '--init' })).toEqual(['restorePoint is no restore point name']);
    expect(contract.args({ ...request, restorePoint: '' })).toEqual(['restorePoint is no restore point name']);
    expect(contract.args({ ...request, restorePoint: '', restorePointVerifiedBy: '' })).toEqual([]);
    expect(contract.args({ ...request, restorePoint: 'a b' })).toEqual(['restorePoint is no restore point name']);
    expect(contract.args({ ...request, approvalDigest: '' })).toEqual(['approvalDigest is no approved plan digest']);
    expect(contract.args({ ...request, environment: 'staging' })).toEqual(['environment is not production']);
    expect(contract.args({ ...request, start: 'force' })[0]).toBe('start is not sync, init, recover');
    expect(contract.args({ ...request, start: 'recover' })).toEqual(['replicas is a count for a recover start']);
    expect(contract.args({ ...request, replicas: '0' })).toHaveLength(1);
    const discard = { ...request, discardLiveChanges: 'active', discardReason: 'the next release holds it' };
    expect(contract.args(discard)).toEqual([]);
    expect(contract.args({ ...request, discardReason: 'x' })).toHaveLength(1);
    for (const discardReason of ['', 'a "b"', 'a $(b)', 'a (b)', 'a;b', 'a\nb', '--init'])
      expect(contract.args({ ...discard, discardReason }), discardReason).toHaveLength(1);
    expect(contract.args({ ...request, debug: 'yes' })).toEqual(['debug is not true or false']);
    expect(contract.args({ ...discard, discardLiveChanges: 'a b' })).toEqual([
      'discardLiveChanges is no content release id',
    ]);
  });

  it('keeps the content release that serves only when asked, and then discards no live change', () => {
    expect(contract.args({ ...request, skipContentRelease: true })).toEqual([]);
    expect(contract.args({ ...request, skipContentRelease: 'yes' })).toEqual([
      'skipContentRelease is not true or false',
    ]);
    const { skipContentRelease, ...older } = request;
    expect(contract.args(older)).toEqual(['args has no skipContentRelease']);
    expect(
      contract.args({
        ...request,
        skipContentRelease: true,
        discardLiveChanges: 'active',
        discardReason: 'the next release holds it',
      }),
    ).toEqual(['discardLiveChanges needs the content release: skipContentRelease keeps the one that serves']);
  });

  it('runs a fixed command line of validated values', () => {
    const fixed = [
      'private-release',
      'deploy',
      request.releaseId,
      '--expect-plan',
      'a'.repeat(64),
      '--restore-point',
      'mongodb/backup-1',
      '--restore-point-verified-by',
      'operator@example.com',
    ];
    expect(releaseDeployArgv(request)).toEqual(fixed);
    expect(releaseDeployArgv({ ...request, restorePoint: '', restorePointVerifiedBy: '' })).toEqual(fixed.slice(0, 5));
    expect(releaseDeployArgv({ ...request, start: 'init', replicas: '1' })).toEqual([
      ...fixed,
      '--replicas',
      '1',
      '--init',
    ]);
    expect(releaseDeployArgv({ ...request, debug: true })).toEqual([...fixed, '--debug']);
    expect(releaseDeployArgv({ ...request, skipContentRelease: true, debug: true })).toEqual([
      ...fixed,
      '--skip-content-release',
      '--debug',
    ]);
    expect(releaseDeployArgv({ ...request, discardLiveChanges: 'active', discardReason: 'a reason' })).toEqual([
      ...fixed,
      '--discard-live-changes',
      'active',
      '--discard-reason',
      'a reason',
    ]);
  });
});

describe('the use-case boundary of the public API', () => {
  it('refuses a protected use case until a decided invocation enters its context, and shares that context', () => {
    const api = { callback: (value) => `ran ${value}`, factory: () => 'pure' };
    const guarded = guardedApi('deploy', api);
    expect(guarded.factory()).toBe('pure');
    expect(() => guarded.callback(1)).toThrow(/deploy.callback is a protected use case/);
    expect(() => requireAuthorization('deploy.callback')).toThrow(/Underpost.auth.authorizeProcess/);
    const context = enterAuthorization({ path: 'deploy', actor: null, decisions: [{ operation: 'deploy.apply' }] });
    expect(Object.isFrozen(context)).toBe(true);
    expect(guarded.callback(2)).toBe('ran 2');
    expect(guardedApi('deploy', api)).toBe(guarded);
  });
});

describe('the OpenSSH and sudo plan', () => {
  it('writes one key per binding, removes every other known key and projects the privilege', () => {
    const policy = policyOf([alice({ privilege: 'break-glass' })]);
    const [plan] = accessPlan(policy);
    expect(plan).toMatchObject({ node: 'worker-01', user: 'alice', privilege: 'break-glass' });
    expect(plan.keys.map(({ credentialId }) => credentialId)).toEqual(['alice-login']);
    expect(plan.removed).toEqual([sshPublicKeyOf(keys.approval.line).data]);
    expect(authorizedKeysScript(plan)).toContain("rule='alice ALL=(ALL) ALL'");
    expect(authorizedKeysScript(plan)).not.toContain('NOPASSWD');
    const revoked = alice();
    revoked.accounts[0].status = 'revoked';
    expect(accessPlan(policyOf([revoked]))[0]).toMatchObject({ keys: [], privilege: 'none' });
    expect(bindingOf(policy, { nodeId: 'worker-01', unixUsername: 'alice' }).principalId).toBe('user:alice');
  });
});
