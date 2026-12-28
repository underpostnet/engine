// The authorization policy on a host with real OpenSSH tools. One root-workstation authority is created once and is
// the only implicit administrator: admin on the workstation, root on another node and a copied node name get nothing.
// An account binding holds one login key, logs in with it and acts only inside the scope of its grant. `cron dd-cron
// vultr` is denied before its job starts. The master key rotates through a staged successor. The executor of a node
// runs a request only once, only signed by the key of the caller's binding, for that node, policy and catalog, before
// it expires, inside the grants and the freshness tier of each operation; the CLI processes it starts act as that
// binding inside the request scope. Reconcile writes the bindings of its node into a real sshd: a bound key logs in, a
// rotated, revoked or unbound key does not, and a service key reaches only the executor.
// The system files live in a temporary root; the provider test needs /usr/sbin/sshd and fails without it unless
// UNDERPOST_TEST_NO_SSHD=1 is set. When root runs the suite, the account of the test is the sudo caller (SUDO_UID),
// the files stay root's and the provider test does not run: an unprivileged sshd logs in only as its own account.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import childProcess from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'fs-extra';
import net from 'node:net';
import os from 'node:os';
import nodePath from 'node:path';
import { runCommandSync } from '@underpostnet/runtime/process';

const state = vi.hoisted(() => ({
  root: '',
  node: { nodeName: 'ws-01', role: 'workstation' },
  owner: process.getuid(),
  uid: process.getuid() || Number(process.env.SUDO_UID) || 0,
  host: { container: [], init: 'systemd', workload: { token: '', podUid: '' } },
}));

vi.mock('../../../../packages/underpost-cli/src/server/auth/auth-paths.js', async (importOriginal) =>
  (await import('../../../support/auth-sandbox.js')).sandboxAuthPaths(await importOriginal(), state),
);

vi.mock('../../../../packages/underpost-cli/src/cli/wireguard.js', async (importOriginal) => ({
  ...(await importOriginal()),
  readNodeIdentity: () => state.node,
}));

const { WORKER, WORKSTATION, createAuthSandbox, hostProcess } = await import('../../../support/auth-sandbox.js');
const { readAuthPolicy, readTrustAnchor, writeSignedPolicy } =
  await import('../../../../packages/underpost-cli/src/server/auth/auth-store.js');
const { authPaths, signedPolicyFiles } =
  await import('../../../../packages/underpost-cli/src/server/auth/auth-paths.js');
const { hostAccountsOf } = await import('../../../../packages/underpost-cli/src/server/auth/policy.js');
const { catalogDigest } = await import('../../../../packages/underpost-cli/src/server/auth/operation-registry.js');
const {
  authContext,
  connectionFor,
  guardInvocation,
  hostKeyOptions,
  invocationOperations,
  nodeConfirmation,
  nodeConnection,
} = await import('../../../../packages/underpost-cli/src/cli/auth.js');
const { authorizationOf } = await import('../../../../packages/underpost-cli/src/cli/private-release.js');
const { runExecutor } = await import('../../../../packages/underpost-cli/src/cli/executor.js');
const { CORE_INSTALL_SCRIPT, INSTALL_MARK } =
  await import('../../../../packages/underpost-cli/src/server/release/core-environment.js');
const { signAssertion } = await import('../../../../packages/underpost-cli/src/server/auth/request-client.js');
const { requestAssertion } = await import('../../../../packages/underpost-cli/src/server/auth/request-assertion.js');
const { EXECUTOR_ACTIONS, argumentDigestOf, releaseDeployArgv } =
  await import('../../../../packages/underpost-cli/src/server/auth/executor-actions.js');
const { readDelegation } = await import('../../../../packages/underpost-cli/src/server/auth/auth-store.js');
const { CONFIRMATION_ENV, confirmationReasons, confirmationRequestOf, signConfirmation } =
  await import('../../../../packages/underpost-cli/src/server/auth/confirmation.js');
const { default: Underpost } = await import('../../../../packages/underpost-cli/src/index.js');

const SSHD = '/usr/sbin/sshd';
const SELF = os.userInfo();
const RUNS_AS_ROOT = state.owner === 0;
/** The non-root account of the test: this account, or the sudo caller when root runs the suite. */
const USER = !RUNS_AS_ROOT
  ? SELF.username
  : state.uid
    ? childProcess.execFileSync('getent', ['passwd', `${state.uid}`], { encoding: 'utf8' }).split(':')[0]
    : '';

describe.skipIf(!state.uid)('the authorization policy on a host', () => {
  const cwd = process.cwd();
  let engine;
  let keys;
  let restore;
  let log;
  let errors;
  let getuid;
  let userInfo;

  /** Acts as root (uid 0) on a node, or as the account of the test. */
  const actAs = (node, root = false) => {
    state.node = node;
    getuid.mockReturnValue(root ? 0 : state.uid);
    if (RUNS_AS_ROOT) userInfo.mockReturnValue(root ? SELF : { ...SELF, username: USER });
  };

  const bootstrap = (options = {}) =>
    Underpost.auth.bootstrap({
      masterNode: 'ws-01',
      masterKey: keys.master.file,
      confirmFingerprint: keys.master.fingerprint,
      ...options,
    });

  const cron = (deployId = 'dd-cron') => guardInvocation({ path: 'cron', args: [deployId, 'vultr'], options: {} });

  beforeEach(() => {
    state.host = hostProcess();
    ({ engine, keys, restore } = createAuthSandbox({
      state,
      keyNames: ['master', 'successor', 'alice', 'aliceNew', 'approval', 'stranger', 'fleet'],
    }));
    process.chdir(engine);
    getuid = vi.spyOn(process, 'getuid');
    userInfo = vi.spyOn(os, 'userInfo');
    actAs(WORKSTATION, true);
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
    errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.chdir(cwd);
    restore();
  });

  it('bootstraps one authority as root on the root workstation, once, and refuses a second one', () => {
    actAs(WORKSTATION);
    expect(bootstrap({ dryRun: true }).refused).toContain(`uid ${state.uid} is 0`);
    expect(fs.existsSync(authPaths().policy)).toBe(false);
    actAs(WORKER, true);
    expect(() => bootstrap()).toThrow(/this machine is node ws-01/);
    actAs(WORKSTATION, true);
    state.host = { ...hostProcess(), container: ['/.dockerenv'], init: 'node' };
    expect(bootstrap({ dryRun: true }).refused).toEqual([
      'this process runs on the host, not in a container (evidence: /.dockerenv)',
      'PID 1 is systemd, the init of the host',
    ]);
    state.host = hostProcess();
    expect(() => bootstrap({ confirmFingerprint: '' })).toThrow(/confirm the master key out of band/);
    expect(bootstrap()).toMatchObject({ fingerprint: keys.master.fingerprint, revision: 1, unchanged: false });
    expect(readAuthPolicy()).toMatchObject({ state: 'verified', current: true });
    expect(readTrustAnchor(authPaths()).map(({ fingerprint }) => fingerprint)).toEqual([keys.master.fingerprint]);
    expect(bootstrap().unchanged).toBe(true);
    expect(() => bootstrap({ masterKey: keys.stranger.file, confirmFingerprint: keys.stranger.fingerprint })).toThrow(
      /another authority/,
    );
  });

  it('records in a release manifest who ran its build, who approved it and under which policy', () => {
    bootstrap();
    actAs(WORKSTATION);
    const signer = { principal: 'user:operator', credentialId: 'approval-1', fingerprint: 'SHA256:approval' };
    const builder = {
      credential: { id: 'manifest-1', principalId: 'service:release-builder' },
      fingerprint: 'SHA256:manifest',
    };
    const context = authContext();
    expect(authorizationOf({ context, signers: [{ document: 'plan', ...signer }] }, builder)).toEqual({
      actor: context.actor.principalId,
      executor: { account: USER, node: 'ws-01', role: 'workstation' },
      approval: signer,
      builder: { principal: 'service:release-builder', credentialId: 'manifest-1', fingerprint: 'SHA256:manifest' },
      policy: { revision: 1, digest: readAuthPolicy().digest },
    });
  });

  it('names the missing trust anchor, and each missing file of the signed policy pair', () => {
    expect(readAuthPolicy()).toMatchObject({
      state: 'absent',
      problems: [`no trust anchor at ${authPaths().trustAnchor}: every protected operation is denied`],
    });
    bootstrap();
    const [policy, signature] = signedPolicyFiles(authPaths());
    fs.moveSync(signature, `${signature}.moved`);
    expect(readAuthPolicy()).toMatchObject({ state: 'invalid', problems: [`no policy signature at ${signature}`] });
    fs.moveSync(policy, `${policy}.moved`);
    expect(readAuthPolicy().problems).toEqual([`no policy at ${policy}`, `no policy signature at ${signature}`]);
    expect(() => cron()).toThrow(`the policy of this host is invalid: no policy at ${policy}`);
  });

  it('names each private key engine-private tracks, and no ignored file', () => {
    bootstrap();
    const marker = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
    fs.outputFileSync('engine-private/ssl/example.com/key.pem', `${marker}\n`);
    fs.outputFileSync('engine-private/util-private/node_modules/dotenv/README.md', `${marker}\n`);
    fs.outputFileSync('engine-private/.gitignore', 'util-private\n');
    for (const args of [
      ['init', '-q'],
      ['add', '-A'],
    ])
      childProcess.execFileSync('git', args, { cwd: 'engine-private' });
    const keys = Underpost.auth.doctor().warnings.filter((warning) => warning.includes('private key'));
    expect(keys).toEqual([
      'engine-private/ssl/example.com/key.pem is a private key in a shared repository: treat it as exposed, rotate it and remove it',
    ]);
  });

  it('grants the authority only to uid 0 on its machine: admin, root elsewhere and a copied node get nothing', () => {
    expect(() => cron()).toThrow(/policy of this host is absent/);
    bootstrap();
    expect(cron().decisions).toMatchObject([{ operation: 'cron.execute.vultr', decision: 'allow' }]);
    actAs(WORKSTATION);
    expect(() => cron()).toThrow(/account .* on ws-01 has no binding/);
    const record = JSON.parse(errors.mock.calls.at(-1)[0]);
    expect(record).toMatchObject({
      authorization: 'denied',
      route: 'cron',
      denied: [{ operation: 'cron.execute.vultr' }],
    });
    actAs(WORKER, true);
    expect(() => cron()).toThrow(/is not the authority node ws-01/);
    actAs(WORKSTATION, true);
    fs.outputFileSync(nodePath.join(state.root, 'system/machine-id'), 'a-copied-node-name\n');
    expect(() => cron()).toThrow(/not the machine the authority recorded/);
    const journal = fs.readFileSync(authPaths().decisions, 'utf8').trim().split('\n').map(JSON.parse);
    expect(journal.filter(({ decision }) => decision === 'deny')).toHaveLength(4);
  });

  it('adds and retires a person account on one node or on each one, and the last declaration wins', () => {
    bootstrap();
    const bound = { node: 'worker-01', user: 'maas' };
    Underpost.auth.usersAdd('user:alice', { ...bound, sshKey: keys.alice.pub });
    Underpost.auth.usersAdd('user:alice', { ...bound, user: 'alice' });
    const { accountsAdd: add, accountsRetire: retire } = Underpost.auth;
    const declared = () => readAuthPolicy().policy.hostAccounts;
    const one = { node: 'worker-01' };

    expect(() => retire('maas', one)).toThrow(/maas@worker-01 is an account of user:alice: end it first with .*revoke/);
    expect(() => retire('maas')).toThrow(/maas@worker-01 is an account of user:alice/);
    for (const node of ['worker-10', 'ws-01'])
      expect(() => add('maas', { node })).toThrow(/is no node of the policy, or it is the authority/);
    expect(() => add('root')).toThrow(/host account root is no user name of a person/);

    Underpost.auth.usersRevoke('user:alice', { ...bound, reason: 'left' });
    expect(retire('maas', { ...one, dryRun: true })).toMatchObject({ dryRun: true, next: [] });
    expect(declared()).toBeUndefined();
    expect(retire('maas', one).next[1]).toMatch(/wireguard --sync --config-only --nodes worker-01 as the authority/);
    expect(declared()).toEqual({
      console: [],
      retired: [],
      nodes: { 'worker-01': { console: [], retired: ['maas'] } },
    });
    const { revision } = readAuthPolicy().policy;
    expect(retire('maas', one)).toMatchObject({ changed: null, revision });

    add('admin');
    retire('maas');
    expect(declared()).toEqual({ console: ['admin'], retired: ['maas'] });
    add('maas', one);
    expect(declared().nodes).toEqual({ 'worker-01': { console: ['maas'], retired: [] } });
    retire('maas', one);
    expect(declared()).toEqual({ console: ['admin'], retired: ['maas'] });

    Underpost.auth.usersAdd('user:alice', bound);
    expect(hostAccountsOf(readAuthPolicy().policy, 'worker-01').retired).toEqual([]);
    expect(hostAccountsOf(readAuthPolicy().policy, 'worker-02').retired).toEqual(['maas']);
  });

  it('enrolls an account with one key, logs it in, keeps it in its scope and ends it on rotation and revocation', () => {
    bootstrap();
    const add = (options = {}) =>
      Underpost.auth.usersAdd('user:alice', {
        node: 'worker-01',
        user: USER,
        sshKey: keys.alice.pub,
        grant: 'cron-operator',
        scope: ['deployIds=dd-cron'],
        ...options,
      });
    expect(add({ dryRun: true }).revision).toBe(2);
    expect(readAuthPolicy().policy.revision).toBe(1);
    expect(add().changed).toMatchObject({ created: true, binding: `${USER}@worker-01` });
    expect(() => add({ sshKey: keys.aliceNew.pub })).toThrow(/is bound already/);
    const other = { node: 'worker-02', sshKey: undefined, dryRun: true };
    expect(add(other).ssh.map(({ key }) => key)).toEqual(Array(2).fill(add(other).ssh[0].key));
    expect(() => Underpost.auth.usersAdd('user:bob', { node: 'worker-02', user: 'bob', dryRun: true })).toThrow(
      /user:bob holds 0 active login keys: name one with --ssh-key/,
    );
    expect(() =>
      Underpost.auth.usersGrant('user:alice', {
        node: 'worker-02',
        user: USER,
        grant: 'workload-operator',
        scope: ['deployIds=dd-cron'],
      }),
    ).toThrow(/has no active binding .*@worker-02: make it with users add, with no --dry-run/);

    actAs(WORKER);
    expect(() => cron()).toThrow(/no session for profile default/);
    expect(() =>
      Underpost.auth.usersGrant('user:alice', {
        node: 'worker-01',
        user: USER,
        grant: 'workload-operator',
        scope: ['deployIds=dd-cron'],
      }),
    ).toThrow(/only the root-workstation authority changes the policy/);
    expect(Underpost.auth.login('default', { key: keys.alice.file })).toMatchObject({
      actor: 'account',
      principal: 'user:alice',
      credential: { fingerprint: keys.alice.fingerprint },
      roles: ['cron-operator'],
    });
    expect(cron().decisions[0].decision).toBe('allow');
    expect(() => cron('dd-core')).toThrow(/deployIds dd-core is outside the cron-operator grant/);
    expect(() => guardInvocation({ path: 'deploy', args: ['dd-cron', 'production'], options: {} })).toThrow(
      /holds no grant of a role that grants deploy.apply/,
    );
    const session = nodePath.join(authPaths().profiles, 'default.json');
    const signed = fs.readFileSync(session, 'utf8');
    fs.writeFileSync(session, signed.replace(/"expiresAt": "[^"]+"/, '"expiresAt": "2999-01-01T00:00:00.000Z"'));
    expect(() => cron()).toThrow(/does not verify/);
    fs.writeFileSync(session, signed);

    actAs(WORKSTATION, true);
    Underpost.auth.usersRotateKey('user:alice', { node: 'worker-01', user: USER, sshKey: keys.aliceNew.pub });
    actAs(WORKER);
    expect(() => cron()).toThrow(/run auth login default/);
    expect(() => Underpost.auth.login('default', { key: keys.alice.file })).toThrow(/is .*SHA256/);
    Underpost.auth.login('default', { key: keys.aliceNew.file });
    expect(cron().decisions[0].decision).toBe('allow');

    actAs(WORKSTATION, true);
    Underpost.auth.usersRevoke('user:alice', { reason: 'left the team' });
    actAs(WORKER);
    expect(() => cron()).toThrow(/user:alice is revoked|binding of .* is revoked/);
    expect(() => Underpost.auth.login('default', { key: keys.aliceNew.file })).toThrow(/has no active binding/);
  });

  it('rotates the master key through a staged successor; the retired key signs nothing again', () => {
    bootstrap();
    const anchor = () =>
      readTrustAnchor(authPaths())
        .map(({ fingerprint }) => fingerprint)
        .sort();
    expect(() =>
      Underpost.auth.authorityStage({ successorKey: keys.successor.file, confirmFingerprint: 'SHA256:wrong' }),
    ).toThrow(/confirm the successor key/);
    Underpost.auth.authorityStage({
      successorKey: keys.successor.file,
      confirmFingerprint: keys.successor.fingerprint,
    });
    expect(anchor()).toEqual([keys.master.fingerprint, keys.successor.fingerprint].sort());
    Underpost.auth.authorityCommit({ successorKey: keys.successor.file });
    expect(anchor()).toEqual([keys.successor.fingerprint]);
    const verified = readAuthPolicy();
    expect(verified).toMatchObject({ state: 'verified', signer: keys.successor.fingerprint });
    expect(cron().decisions[0].decision).toBe('allow');
    const forged = { ...verified.policy, revision: verified.policy.revision + 1 };
    writeSignedPolicy({ path: authPaths().policy, policy: forged, key: keys.master.file });
    expect(readAuthPolicy().state).toBe('invalid');
  });

  it('replaces the signed policy only with a verified revision, and signs none for a change that changes nothing', () => {
    bootstrap();
    const grant = (options = {}) =>
      Underpost.auth.usersGrant('user:alice', {
        node: 'worker-01',
        user: USER,
        grant: 'cron-operator',
        scope: ['deployIds=dd-cron'],
        ...options,
      });
    Underpost.auth.usersAdd('user:alice', {
      node: 'worker-01',
      user: USER,
      sshKey: keys.alice.pub,
      grant: 'cron-operator',
      scope: ['deployIds=dd-cron'],
    });
    const { policy } = authPaths();
    const pair = () => [fs.readFileSync(policy, 'utf8'), fs.readFileSync(`${policy}.sig`, 'utf8')];
    const signed = pair();
    expect(grant()).toMatchObject({ revision: 2, changed: null });
    expect(pair()).toEqual(signed);
    expect(() => grant({ scope: ['deployIds=dd-core'], masterKey: nodePath.join(state.root, 'no-key') })).toThrow();
    expect(() => grant({ scope: ['deployIds=dd-core'], masterKey: keys.stranger.file })).toThrow(/does not verify/);
    expect(pair()).toEqual(signed);
    expect(fs.readdirSync(nodePath.dirname(policy)).filter((name) => name.includes('.tmp'))).toEqual([]);
    expect(grant({ scope: ['deployIds=dd-core'] })).toMatchObject({ revision: 3 });
    expect(readAuthPolicy()).toMatchObject({ state: 'verified', current: true });
  });

  it('removes a scope value from every grant and workload in one revision, and never widens a grant', () => {
    bootstrap();
    const bound = { node: 'worker-01', user: USER };
    Underpost.auth.usersAdd('user:alice', {
      ...bound,
      sshKey: keys.alice.pub,
      grant: 'cron-operator',
      scope: ['deployIds=dd-core,dd-old'],
    });
    Underpost.auth.usersGrant('user:alice', {
      ...bound,
      grant: 'workload-operator',
      scope: ['deployIds=dd-old', 'environments=production'],
    });
    const { policy: file } = authPaths();
    const policy = fs.readJsonSync(file);
    const { publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwks = nodePath.join(state.root, 'jwks.json');
    fs.writeJsonSync(jwks, { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }] });
    Underpost.auth.clustersPin('production', { issuer: 'https://kubernetes.default.svc.cluster.local', jwks });
    Underpost.auth.workloadsAdd('production/ops/backup', {
      operations: 'cron.execute.backup',
      scope: ['deployIds=dd-core,dd-old'],
    });
    const { revision } = fs.readJsonSync(file);
    expect(revision).toBe(policy.revision + 2);

    const preview = Underpost.auth.usersRevoke(undefined, { scope: ['deployIds=dd-old'], dryRun: true });
    expect(fs.readJsonSync(file).revision).toBe(revision);
    expect(Underpost.auth.usersRevoke(undefined, { scope: ['deployIds=dd-old'] })).toMatchObject({
      revision: revision + 1,
      changed: preview.changed,
    });
    expect(preview.changed.from).toEqual([
      `${USER}@worker-01 cron-operator`,
      `${USER}@worker-01 workload-operator (grant removed)`,
      'workload:production/ops/backup',
    ]);
    const next = fs.readJsonSync(file);
    expect(JSON.stringify(next)).not.toContain('dd-old');
    expect(next.principals.find(({ id }) => id === 'user:alice').accounts[0].grants).toEqual([
      { role: 'cron-operator', scope: { deployIds: ['dd-core'] } },
    ]);
    expect(Underpost.auth.usersRevoke(undefined, { scope: ['deployIds=dd-old'] }).changed).toBeNull();
    expect(() => Underpost.auth.usersRevoke(undefined, { scope: ['deployIds=dd-core'] })).toThrow(
      /workload:production\/ops\/backup keeps no scope: revoke it with auth workloads revoke/,
    );
    expect(() => Underpost.auth.usersRevoke(undefined, { reason: 'x' })).toThrow(/needs a principal id/);
    expect(() => Underpost.auth.usersRevoke('user:nobody', { scope: ['deployIds=dd-core'] })).toThrow(/is unknown/);
    Underpost.auth.usersRevoke('user:alice', { ...bound, grant: 'cron-operator', scope: ['deployIds=dd-core'] });
    expect(fs.readJsonSync(file).workloads[0].scope).toEqual({ deployIds: ['dd-core'] });
  });

  it('denies cron dd-cron vultr in the CLI hook before the job starts, and runs it for the authority', async () => {
    const { program } = await import('../../../../packages/underpost-cli/src/cli/index.js');
    const job = vi.spyOn(Underpost.vultr, 'callback').mockResolvedValue(undefined);
    vi.spyOn(Underpost.namespace, 'pin').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    const run = () => program.parseAsync(['node', 'underpost', 'cron', 'dd-cron', 'vultr', '--project-dir', engine]);
    bootstrap();
    actAs(WORKSTATION);
    await expect(run()).rejects.toThrow('exit 3');
    expect(job).not.toHaveBeenCalled();
    actAs(WORKSTATION, true);
    await run();
    expect(job).toHaveBeenCalledTimes(1);
  });

  it('runs MAAS on a workstation only when its node document assigns baremetal-provisioning', () => {
    bootstrap();
    const maas = () => guardInvocation({ path: 'baremetal', args: [], options: { controlServerDbInstall: true } });
    expect(() => maas()).toThrow(/baremetal.controller: node role workstation lacks baremetal-provisioning/);
    actAs({ ...WORKSTATION, capabilities: ['baremetal-provisioning'] }, true);
    expect(maas().decisions[0]).toMatchObject({ operation: 'baremetal.controller', decision: 'allow' });
    const journal = fs.readFileSync(authPaths().decisions, 'utf8').trim().split('\n').map(JSON.parse);
    expect(journal.at(-1).executor.capabilities).toEqual(['baremetal-provisioning']);
  });

  it('runs a destructive operation only with a confirmation of the authority for that command line, once', () => {
    bootstrap();
    const remove = (deployId = 'dd-core', options = {}) =>
      guardInvocation({ path: 'deploy', args: [deployId, 'production'], options: { remove: true, ...options } });
    const requestOf = () => {
      try {
        remove();
      } catch (error) {
        expect(error.message).toMatch(/deploy.remove is destructive: it runs with a confirmation the authority signed/);
        return /the request is (\S+): /.exec(error.message)[1];
      }
      throw new Error('deploy remove ran without a confirmation');
    };
    const request = requestOf();
    expect(fs.readJsonSync(request)).toMatchObject({
      principalId: 'authority',
      nodeId: 'ws-01',
      operations: [{ operation: 'deploy.remove', scope: { deployIds: ['dd-core'], environments: ['production'] } }],
    });
    const { file } = Underpost.auth.confirm(request, { masterKey: keys.master.file });
    process.env[CONFIRMATION_ENV] = file;
    try {
      expect(() => remove('dd-core', { yes: true })).toThrow(/the confirmation is for another command line/);
      expect(() => remove('dd-test')).toThrow(/the confirmation does not name deploy.remove for this target/);
      expect(remove().decisions[0].decision).toBe('allow');
      expect(() => remove()).toThrow(/was used already: a confirmation runs once/);

      const confirmation = fs.readJsonSync(file);
      const verified = readAuthPolicy({ paths: authPaths() });
      const expected = {
        principalId: 'authority',
        nodeId: 'ws-01',
        policy: { digest: verified.digest },
        catalog: confirmation.document.catalog,
        operations: confirmation.document.operations,
      };
      const reasonsOf = (fields, value = confirmation, now = new Date()) =>
        confirmationReasons({
          confirmation: value,
          expected: { ...expected, ...fields },
          trustAnchor: readTrustAnchor(authPaths()),
          now,
        });
      expect(reasonsOf({})).toEqual([]);
      expect(reasonsOf({ principalId: 'user:alice' })).toEqual(['the confirmation is for authority, not user:alice']);
      expect(reasonsOf({}, confirmation, new Date(Date.now() + 3600_000))).toEqual(['the confirmation expired']);
      const forged = { ...confirmation, document: { ...confirmation.document, nodeId: 'worker-01' } };
      expect(reasonsOf({ nodeId: 'worker-01' }, forged)).toEqual([
        'the confirmation is not signed by the master key of the trust anchor',
      ]);
      const stranger = signConfirmation({ request: confirmation.document, key: keys.stranger.file, ttlMs: 60_000 });
      expect(reasonsOf({}, stranger)).toEqual(['the confirmation is not signed by the master key of the trust anchor']);

      // A new revision of the policy makes every earlier confirmation stale.
      delete process.env[CONFIRMATION_ENV];
      const next = Underpost.auth.confirm(requestOf(), { masterKey: keys.master.file });
      Underpost.auth.usersAdd('user:alice', {
        node: 'worker-01',
        user: USER,
        sshKey: keys.alice.pub,
        grant: 'cron-operator',
        scope: ['deployIds=dd-cron'],
      });
      process.env[CONFIRMATION_ENV] = next.file;
      expect(() => remove()).toThrow(/the confirmation is of another policy: ask for a new one/);
    } finally {
      delete process.env[CONFIRMATION_ENV];
    }
  });

  describe('the executor of a node', () => {
    const output = { stdout: '', stderr: '' };
    const write = { stdout: (text) => (output.stdout += text), stderr: (text) => (output.stderr += text) };
    // The caller as sudo names it: the executor runs as root for this account.
    const env = () => ({ SUDO_UID: `${state.uid}` });
    const spawned = [];

    /** What the package install of the executor does in the staged root; nothing by default. */
    const installs = { run: null };
    /** The error of the next program the executor starts; none by default. */
    let programError;

    /** Records the program the executor starts for a request, and the delegation it runs under. */
    const start = async ({ command, args, cwd: directory, env: childEnv, input }) => {
      const requestId = childEnv.UNDERPOST_AUTH_REQUEST;
      const confirmation = childEnv[CONFIRMATION_ENV] ? fs.readJsonSync(childEnv[CONFIRMATION_ENV]) : null;
      spawned.push({
        command,
        args,
        requestId,
        confirmation,
        input,
        delegation: requestId ? readDelegation({ paths: authPaths(), requestId }) : null,
      });
      if (programError) throw programError;
      if (command === 'bash') await installs.run?.(directory);
    };

    let receiveBundles;
    const execute = async (input, body = []) => {
      output.stdout = '';
      output.stderr = '';
      return runExecutor({ input: `${input}\n`, body, engineRoot: engine, env: env(), write, start, receiveBundles });
    };

    const status = async () => {
      expect(await execute(JSON.stringify({ action: 'status', args: {} }))).toBe(0);
      return JSON.parse(output.stdout);
    };

    /** Signs and sends one request; `change` alters the assertion after it is built, before it is signed. */
    const send = async ({
      action,
      args,
      operations,
      body,
      change = (assertion) => assertion,
      key = keys.fleet.file,
    }) => {
      const current = await status();
      const assertion = change(
        requestAssertion({
          status: current,
          action,
          args,
          operations: operations ?? EXECUTOR_ACTIONS[action].operations(args, current),
        }),
      );
      const line = JSON.stringify({ action, args, assertion, signature: signAssertion({ assertion, keyPath: key }) });
      return { code: await execute(line, body), line, assertion };
    };

    const cronApply = { argv: ['cron', '--setup-start', '--apply'] };
    const cronOperations = [{ operation: 'cron.apply', scope: { deployIds: ['dd-cron'] } }];

    beforeEach(() => {
      spawned.length = 0;
      programError = undefined;
      receiveBundles = undefined;
      fs.outputFileSync('engine-private/deploy/dd.cron', 'dd-cron\n');
      bootstrap();
      Underpost.auth.usersAdd('service:fleet-sync', {
        node: 'worker-01',
        user: USER,
        sshKey: keys.fleet.pub,
        privilege: 'executor',
        executorActions: 'cli,confirm,deployment-set',
        grant: 'fleet-sync-operator',
        scope: ['nodeIds=worker-01', 'deployIds=dd-cron'],
      });
      actAs(WORKER, true);
    });

    it('refuses an executor action the binding does not name, before it decides an operation', async () => {
      const args = { deployId: 'dd-cron', operation: 'sync-deploy', deploymentId: '', environment: 'production' };
      expect((await send({ action: 'deploy-target', args })).code).toBe(3);
      expect(output.stderr).toMatch(/service:fleet-sync may not request deploy-target on worker-01/);
      expect(spawned).toHaveLength(0);
    });

    it('takes the pair of a deployment set from the bundles of its body only, and changes no checkout without them', async () => {
      const bundle = { size: 1024, sha256: 'e'.repeat(64), basis: null };
      const args = {
        engine: { repository: 'fixture/engine-control-private', branch: 'main', commit: 'a'.repeat(40), bundle },
        enginePrivate: { repository: 'fixture/engine-private', branch: 'main', commit: 'b'.repeat(40), bundle },
        policy: { revision: 2, digest: (await status()).policy.digest },
        catalog: 'c'.repeat(64),
      };
      const received = [];
      receiveBundles = async ({ args: declared, requestId }) => {
        received.push({ declared, requestId });
        throw Object.assign(new Error('[source-bundle] the bundle of fixture/engine-private is 0 bytes, not 1024'), {
          expected: true,
          code: 3,
        });
      };
      const { code, assertion } = await send({ action: 'deployment-set', args });
      expect(code).not.toBe(0);
      expect(output.stderr).toMatch(/is 0 bytes, not 1024/);
      expect(received).toEqual([{ declared: args, requestId: assertion.requestId }]);
      expect(spawned).toHaveLength(0);
      expect(fs.existsSync(authPaths().deploymentSet)).toBe(false);
    });

    describe('the Core environment of a deployment set', () => {
      const git = (cwd, ...args) => runCommandSync('git', args, { cwd, disableLog: true }).stdout.trim();
      const REPOSITORIES = { engine: '.', enginePrivate: 'engine-private' };
      let npm;
      let lockfile;

      /** Commits the fixture files of one repository, and returns its bundle entry and the bundle file. */
      const publish = (name, files, basis = '') => {
        const cwd = nodePath.join(state.root, 'upstream', name);
        if (basis)
          runCommandSync('git', ['clone', '-q', nodePath.join(engine, REPOSITORIES[name]), cwd], { disableLog: true });
        const root = basis ? cwd : nodePath.join(engine, REPOSITORIES[name]);
        if (!basis) git(root, 'init', '-q', '-b', 'main');
        git(root, 'config', 'user.name', 'fixture');
        git(root, 'config', 'user.email', 'fixture@example.com');
        for (const [path, content] of Object.entries(files)) fs.outputFileSync(nodePath.join(root, path), content);
        git(root, 'add', '-A');
        git(root, 'commit', '-q', '-m', 'fixture');
        const commit = git(root, 'rev-parse', 'HEAD');
        if (!basis) return { commit };
        const file = nodePath.join(state.root, `${name}.bundle`);
        git(root, 'bundle', 'create', '-q', file, 'main', `^${basis}`);
        return { commit, file };
      };

      /** The files of an engine tree whose executor reports one catalog and the policy of this host. */
      const engineFiles = ({ version, catalog, policy }) => ({
        '.gitignore': '/node_modules\n/engine-private\n',
        'package.json': JSON.stringify({ name: 'engine-test', private: true, version, workspaces: ['packages/core'] }),
        'package-lock.json': JSON.stringify({ lockfileVersion: 3, lock: lockfile }),
        'packages/core/package.json': '{"name":"core"}',
        'bin/index.js': `process.stdout.write('v${version}')`,
        'packages/underpost-cli/bin/exec.js': `console.log(${JSON.stringify(
          JSON.stringify({ catalog, policy: { state: 'verified', digest: policy } }),
        )})`,
      });

      /** One prepared node, and the request that brings it from its pair to the next one. */
      const pair = async ({ catalog = 'c'.repeat(64), next = {} } = {}) => {
        const policy = (await status()).policy.digest;
        const before = {
          engine: publish('engine', engineFiles({ version: '1.0.0', catalog, policy })).commit,
          enginePrivate: publish('enginePrivate', { 'deploy/revision': 'one' }).commit,
        };
        const files = { engine: engineFiles({ version: '1.0.1', catalog, policy, ...next }) };
        const target = {
          engine: publish('engine', files.engine, before.engine),
          enginePrivate: publish('enginePrivate', { 'deploy/revision': 'two' }, before.enginePrivate),
        };
        receiveBundles = async () => ({
          dir: fs.mkdtempSync(nodePath.join(state.root, 'received-')),
          files: { engine: target.engine.file, enginePrivate: target.enginePrivate.file },
        });
        const entry = (name, repository) => ({
          repository,
          branch: 'main',
          commit: target[name].commit,
          bundle: { size: 1024, sha256: 'e'.repeat(64), basis: null },
        });
        const args = {
          engine: entry('engine', 'fixture/engine-control-private'),
          enginePrivate: entry('enginePrivate', 'fixture/engine-private'),
          policy: { revision: 2, digest: policy },
          catalog: 'c'.repeat(64),
        };
        return { before, target, send: () => send({ action: 'deployment-set', args }) };
      };

      const heads = () => ({
        engine: git(engine, 'rev-parse', 'HEAD'),
        enginePrivate: git('engine-private', 'rev-parse', 'HEAD'),
      });
      const programs = () => spawned.map(({ command, args: argv }) => [nodePath.basename(command), ...argv].join(' '));

      beforeEach(() => {
        lockfile = 'one';
        npm = async (root) => fs.outputFileSync(nodePath.join(root, INSTALL_MARK), `core ${root}`);
        installs.run = (root) => npm(root);
        fs.outputFileSync(INSTALL_MARK, 'active');
        fs.outputFileSync('node_modules/product/index.js', 'left by a product install');
      });
      afterEach(() => {
        installs.run = null;
      });

      it('installs the Core lockfile beside the active environment, checks it there, then activates the pair', async () => {
        const { before, target, send: sync } = await pair();
        let staged;
        npm = async (root) => {
          staged = root;
          expect(heads()).toEqual(before);
          expect(fs.readFileSync(INSTALL_MARK, 'utf8')).toBe('active');
          expect(root).not.toBe(engine);
          fs.outputFileSync(nodePath.join(root, INSTALL_MARK), 'core');
        };
        const { code } = await sync();
        expect(code, output.stderr).toBe(0);
        expect(programs()).toEqual([
          `bash ${nodePath.join(engine, CORE_INSTALL_SCRIPT)} ${engine} ${staged}`,
          'node bin auth reconcile',
        ]);
        expect(heads()).toEqual({ engine: target.engine.commit, enginePrivate: target.enginePrivate.commit });
        expect(fs.readFileSync(INSTALL_MARK, 'utf8')).toBe('core');
        expect(fs.existsSync('node_modules/product')).toBe(false);
        expect(fs.existsSync('.git/underpost-core-environment')).toBe(false);
        const record = fs.readJsonSync(authPaths().deploymentSet);
        expect(record).toMatchObject({
          previous: before,
          environment: {
            engine: target.engine.commit,
            enginePrivate: target.enginePrivate.commit,
            node: process.version,
            catalog: 'c'.repeat(64),
            policy: { revision: 2 },
          },
        });
        expect((await status()).environment).toBe(record.environment.digest);
      });

      it('keeps the previous pair and its dependencies when the install or a check of the new pair fails', async () => {
        const { before, send: sync } = await pair({ next: { catalog: 'd'.repeat(64) } });
        const install = npm;
        npm = async () => {
          throw Object.assign(new Error('[executor] npm ci failed: no registry'), { expected: true, code: 1 });
        };
        for (const [change, reason] of [
          [() => {}, /no registry/],
          [() => (npm = install), /has catalog d{64}, not c{64}/],
        ]) {
          change();
          expect((await sync()).code).toBe(1);
          expect(output.stderr).toMatch(reason);
          expect(heads()).toEqual(before);
          expect(fs.readFileSync(INSTALL_MARK, 'utf8')).toBe('active');
          expect(fs.existsSync('node_modules/product/index.js')).toBe(true);
          expect(fs.existsSync('.git/underpost-core-environment')).toBe(false);
          expect(fs.existsSync(authPaths().deploymentSet)).toBe(false);
        }
        expect(programs()).not.toContain('node bin auth reconcile');
      });
    });

    it('answers status for the caller and its binding, with no signed request', async () => {
      expect(await status()).toMatchObject({
        nodeId: 'worker-01',
        account: USER,
        uid: state.uid,
        binding: { principalId: 'service:fleet-sync', fingerprint: keys.fleet.fingerprint, privilege: 'executor' },
        policy: { state: 'verified', revision: 2 },
      });
    });

    it('ends the text of a failed command with what the command wrote', async () => {
      const reason = 'Error: --project cannot be used with the query command';
      programError = Object.assign(new Error('shellExec failed (exit=1)'), { stderr: `${reason}\n` });
      const { code } = await send({ action: 'cli', args: cronApply, operations: cronOperations });
      expect(code).toBe(1);
      expect(output.stderr).toContain('[executor] Error: shellExec failed (exit=1)');
      expect(output.stderr.trimEnd().endsWith(reason)).toBe(true);
    });

    it('runs one CLI request once, as the binding, and ends its delegation with it', async () => {
      const { code, line, assertion } = await send({ action: 'cli', args: cronApply, operations: cronOperations });
      expect(code, output.stderr).toBe(0);
      expect(spawned).toHaveLength(1);
      expect(spawned[0].args).toEqual(['bin', 'cron', '--setup-start', '--apply']);
      expect(spawned[0].delegation).toMatchObject({
        requestId: assertion.requestId,
        principalId: 'service:fleet-sync',
        nodeId: 'worker-01',
        scope: { deployIds: ['dd-cron'] },
      });
      expect(readDelegation({ paths: authPaths(), requestId: assertion.requestId })).toBe(null);
      expect(await execute(line)).toBe(3);
      expect(output.stderr).toMatch(/received already: a request runs once/);
      const journal = fs.readFileSync(authPaths().decisions, 'utf8').trim().split('\n').map(JSON.parse);
      expect(journal.filter(({ requestId }) => requestId === assertion.requestId)).toEqual([
        expect.objectContaining({ operation: 'cron.apply', decision: 'allow' }),
        expect.objectContaining({ outcome: 'completed' }),
      ]);
      expect(JSON.stringify(journal)).not.toContain('--setup-start');
    });

    it('gives a CLI request its body on stdin, and refuses another body than the signed one', async () => {
      const text = 'admin:$6$salt$hash\n';
      const args = {
        argv: ['auth', 'accounts', 'password', '--console-account', '-'],
        stdinSha256: crypto.createHash('sha256').update(text).digest('hex'),
      };
      const operations = [{ operation: 'host.accounts.password', scope: { nodeIds: ['worker-01'] } }];
      const { code } = await send({ action: 'cli', args, operations, body: [Buffer.from(text)] });
      expect(code, output.stderr).toBe(0);
      expect(spawned).toHaveLength(1);
      expect(spawned[0]).toMatchObject({ args: ['bin', ...args.argv], input: text });
      expect(fs.readFileSync(authPaths().decisions, 'utf8')).not.toContain('$6$');
      expect((await send({ action: 'cli', args, operations, body: [Buffer.from('other')] })).code).not.toBe(0);
      expect(output.stderr).toMatch(/not the stdin of the request/);
      expect(spawned).toHaveLength(1);
    });

    it('gives the CLI processes of a request the binding, inside the request scope only', async () => {
      const { assertion } = await send({ action: 'cli', args: cronApply, operations: cronOperations });
      const delegated = (path, args, options = {}) => {
        process.env.UNDERPOST_AUTH_REQUEST = assertion.requestId;
        try {
          return guardInvocation({ path, args, options });
        } finally {
          delete process.env.UNDERPOST_AUTH_REQUEST;
        }
      };
      fs.outputJsonSync(nodePath.join(authPaths().delegations, `${assertion.requestId}.json`), spawned[0].delegation, {
        mode: 0o600,
      });
      expect(delegated('cron', [null, null], { setupStart: true, apply: true }).decisions[0]).toMatchObject({
        operation: 'cron.apply',
        decision: 'allow',
      });
      expect(() => delegated('deploy', ['dd-core', 'production'])).toThrow(/holds no grant of a role that grants/);
      expect(() => delegated('cron', ['dd-core', 'vultr'])).toThrow(/holds no grant|outside the request/);
    });

    it('runs one private release stage as a fixed command line, the approved plan checked by the stage', async () => {
      actAs(WORKSTATION, true);
      Underpost.auth.usersGrant('service:fleet-sync', {
        node: 'worker-01',
        user: USER,
        executorActions: 'private-release',
        grant: 'private-release-operator',
        scope: ['deployIds=dd-cyberia'],
      });
      actAs(WORKER, true);
      const fields = {
        stage: 'acquire',
        releaseId: 'rel-20261210T120000000Z-a1b2c3',
        deployId: 'dd-cyberia',
        environment: 'production',
        workloadNodes: [],
        branch: '',
        approvalDigest: 'a'.repeat(64),
        signature: '',
        buildNode: '',
      };
      const args = { ...fields, argumentDigest: argumentDigestOf(fields) };
      expect((await send({ action: 'private-release', args })).code).toBe(3);
      expect(output.stderr).toMatch(/node role worker lacks release-execution/);
      actAs({ ...WORKER, role: 'control' }, true);
      const deploy = { ...fields, stage: 'deploy' };
      expect(
        (await send({ action: 'private-release', args: { ...deploy, argumentDigest: argumentDigestOf(deploy) } })).code,
      ).toBe(3);
      expect(output.stderr).toMatch(
        /stage is not plan, show, approve, acquire, prepare-context, dependencies, build, transfer, verify/,
      );
      const { code } = await send({ action: 'private-release', args });
      expect(code, output.stderr).toBe(0);
      expect(spawned.map(({ command, args: argv }) => [command, ...argv])).toEqual([
        [
          process.execPath,
          'bin',
          'private-release',
          'acquire',
          'rel-20261210T120000000Z-a1b2c3',
          '--expect-plan',
          'a'.repeat(64),
        ],
      ]);
      expect((await send({ action: 'cli', args: cronApply, operations: cronOperations })).code).toBe(3);
      expect(output.stderr).toMatch(/service:fleet-sync may not request cli on worker-01/);
    });

    it('refuses a release build on a node its document assigns no build capability, and any free word', async () => {
      actAs(WORKSTATION, true);
      Underpost.auth.usersGrant('service:fleet-sync', {
        node: 'worker-01',
        user: USER,
        executorActions: 'release-build',
        grant: 'private-release-build-agent',
        scope: ['nodeIds=worker-01', 'deployIds=dd-cyberia'],
      });
      actAs(WORKER, true);
      expect((await send({ action: 'release-build', args: { stage: 'report' } })).code).toBe(3);
      expect(output.stderr).toMatch(/node role worker lacks private-release-build/);
      expect((await send({ action: 'release-build', args: { stage: 'report', argv: ['sh'] } })).code).toBe(3);
      expect(output.stderr).toMatch(/args has unknown fields: argv/);
      expect(spawned).toEqual([]);
    });

    it('runs the deploy of an approved release on the control node only, under a delegation of its own scope', async () => {
      actAs(WORKSTATION, true);
      Underpost.auth.usersGrant('service:fleet-sync', {
        node: 'worker-01',
        user: USER,
        executorActions: 'cli,confirm,release-deploy',
        grant: 'private-release-deployer',
        scope: ['deployIds=dd-cyberia', 'environments=production'],
      });
      const args = {
        releaseId: 'rel-20261210T120000000Z-a1b2c3',
        deployId: 'dd-cyberia',
        environment: 'production',
        approvalDigest: 'a'.repeat(64),
        start: 'init',
        replicas: '1',
        restorePoint: 'mongodb/backup-1',
        restorePointVerifiedBy: 'operator',
        discardLiveChanges: '',
        discardReason: '',
        skipContentRelease: false,
        debug: false,
      };
      actAs(WORKER, true);
      expect((await send({ action: 'release-deploy', args })).code).toBe(3);
      expect(output.stderr).toMatch(/node role worker lacks release-execution/);
      actAs({ ...WORKER, role: 'control' }, true);
      expect((await send({ action: 'release-deploy', args: { ...args, deployId: 'dd-core' } })).code).toBe(3);
      expect(spawned).toHaveLength(0);
      const { code, assertion } = await send({ action: 'release-deploy', args });
      expect(code, output.stderr).toBe(0);
      expect(spawned).toHaveLength(1);
      expect([spawned[0].command, ...spawned[0].args]).toEqual([process.execPath, 'bin', ...releaseDeployArgv(args)]);
      expect(spawned[0].delegation).toMatchObject({
        requestId: assertion.requestId,
        operations: ['private-release.deploy'],
        scope: { deployIds: ['dd-cyberia'], environments: ['production'] },
      });
    });

    it('runs a destructive CLI request only with a confirmation of the authority for this binding and node', async () => {
      actAs(WORKSTATION, true);
      Underpost.auth.usersGrant('service:fleet-sync', {
        node: 'worker-01',
        user: USER,
        grant: 'workload-operator',
        scope: ['deployIds=dd-cron', 'environments=production'],
      });
      actAs(WORKER, true);
      const operations = [
        { operation: 'deploy.remove', scope: { deployIds: ['dd-cron'], environments: ['production'] } },
      ];
      const argv = ['deploy', 'dd-cron', 'production', '--remove'];
      expect((await send({ action: 'cli', args: { argv }, operations })).code).toBe(3);
      expect(output.stderr).toMatch(/deploy.remove is destructive: it runs with a confirmation the authority signed/);
      const current = await status();
      const confirmationFor = (principalId) =>
        signConfirmation({
          request: confirmationRequestOf({
            principalId,
            nodeId: 'worker-01',
            invocation: { path: 'deploy', args: ['dd-cron', 'production'], options: { remove: true } },
            operations,
            policy: current.policy,
            catalog: catalogDigest(),
          }),
          key: keys.master.file,
          ttlMs: 60_000,
        });
      expect(
        (await send({ action: 'cli', args: { argv, confirmation: confirmationFor('user:alice') }, operations })).code,
      ).toBe(3);
      expect(output.stderr).toMatch(/the confirmation is for user:alice, not service:fleet-sync/);
      const confirmation = confirmationFor('service:fleet-sync');
      const { code } = await send({ action: 'cli', args: { argv, confirmation }, operations });
      expect(code, output.stderr).toBe(0);
      expect(spawned.map(({ args: words, confirmation: passed }) => [words, passed?.document.nonce])).toEqual([
        [['bin', ...argv], confirmation.document.nonce],
      ]);
    });

    it('sends with a CLI request the confirmation the authority signed for the request the workstation wrote', async () => {
      actAs(WORKSTATION, true);
      Underpost.auth.usersGrant('service:fleet-sync', {
        node: 'worker-01',
        user: USER,
        grant: 'workload-operator',
        scope: ['deployIds=dd-cron', 'environments=production'],
      });
      const argv = ['deploy', 'dd-cron', 'production', '--remove'];
      const invocation = { path: 'deploy', args: ['dd-cron', 'production'], options: { remove: true } };
      const target = { node: 'worker-01', principalId: 'service:fleet-sync' };
      expect(
        nodeConfirmation({ ...target, invocation: { path: 'cron', args: ['dd-cron', 'vultr'], options: {} } }),
      ).toEqual({});
      const { reason } = nodeConfirmation({ ...target, invocation });
      const request = /the request is (\S+): /.exec(reason)[1];
      expect(fs.readJsonSync(request)).toMatchObject({
        principalId: 'service:fleet-sync',
        nodeId: 'worker-01',
        operations: [{ operation: 'deploy.remove' }],
      });
      process.env[CONFIRMATION_ENV] = request;
      try {
        expect(nodeConfirmation({ ...target, invocation }).reason).toMatch(
          /which auth confirm did not sign: the request is /,
        );
        process.env[CONFIRMATION_ENV] = Underpost.auth.confirm(request, { masterKey: keys.master.file }).file;
        const other = { ...invocation, options: { remove: true, yes: true } };
        expect(nodeConfirmation({ ...target, invocation: other }).reason).toMatch(
          /which confirms another command line or node: the request is /,
        );
        const { confirmation } = nodeConfirmation({ ...target, invocation });
        actAs(WORKER, true);
        const operations = invocationOperations({ ...invocation, node: 'worker-01' }).map(({ operation, scope }) => ({
          operation,
          scope,
        }));
        const { code } = await send({ action: 'cli', args: { argv, confirmation }, operations });
        expect(code, output.stderr).toBe(0);
        expect(spawned.map(({ confirmation: passed }) => passed?.document.nonce)).toEqual([
          confirmation.document.nonce,
        ]);
      } finally {
        delete process.env[CONFIRMATION_ENV];
      }
    });

    it('refuses a request of another node, key, action or argument, an expired one and an unknown action', async () => {
      const refused = async (request, pattern) => {
        expect((await send(request)).code).toBe(3);
        expect(output.stderr).toMatch(pattern);
      };
      const cli = { action: 'cli', args: cronApply, operations: cronOperations };
      await refused({ ...cli, change: (a) => ({ ...a, nodeId: 'ws-01' }) }, /nodeId is not this node's nodeId/);
      await refused({ ...cli, key: keys.stranger.file }, /signature does not verify/);
      await refused(
        { ...cli, change: (a) => ({ ...a, argumentDigest: '0'.repeat(64) }) },
        /arguments are not the arguments the request signs/,
      );
      await refused(
        {
          ...cli,
          change: (a) => ({ ...a, issuedAt: '2020-01-01T00:00:00.000Z', expiresAt: '2020-01-01T00:04:00.000Z' }),
        },
        /the request expired/,
      );
      await refused(
        {
          action: 'confirm',
          args: { policy: { revision: 2, digest: 'a'.repeat(64) } },
          operations: [{ operation: 'cron.apply', scope: { deployIds: ['dd-cron'] } }],
        },
        /names operations the action confirm is not/,
      );
      await refused({ ...cli, operations: [{ operation: 'deploy.apply', scope: {} }] }, /authorization.*denied/);
      expect(await execute('{"action":"shell","args":{"command":"id"}}')).toBe(3);
      expect(output.stderr).toMatch(/action shell is not one of/);
      expect(await execute('not json')).toBe(3);
      expect(spawned).toHaveLength(0);
    });

    it('denies an operation whose freshness tier the confirmation of the node no longer meets, until it is confirmed', async () => {
      const applied = authPaths().applied;
      const old = new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString();
      fs.writeJsonSync(applied, { ...fs.readJsonSync(applied), confirmedAt: old });
      fs.chmodSync(applied, 0o644);
      expect((await send({ action: 'cli', args: cronApply, operations: cronOperations })).code).toBe(3);
      expect(output.stderr).toMatch(/cron.apply needs a policy the authority confirmed in the last 24h \(write\)/);
      const { policy, digest } = readAuthPolicy();
      expect((await send({ action: 'confirm', args: { policy: { revision: policy.revision, digest } } })).code).toBe(0);
      expect((await send({ action: 'cli', args: cronApply, operations: cronOperations })).code).toBe(0);
      expect(
        (await send({ action: 'confirm', args: { policy: { revision: policy.revision, digest: 'f'.repeat(64) } } }))
          .code,
      ).toBe(3);
    });
  });

  it.skipIf(RUNS_AS_ROOT || (!fs.existsSync(SSHD) && process.env.UNDERPOST_TEST_NO_SSHD === '1'))(
    'enforces login at OpenSSH: a bound key logs in; a rotated, unbound or other-purpose key does not',
    async () => {
      expect(fs.existsSync(SSHD), `${SSHD} is required: set UNDERPOST_TEST_NO_SSHD=1 to skip`).toBe(true);
      const port = await new Promise((resolve) => {
        const server = net.createServer().listen(0, '127.0.0.1', () => {
          const { port: free } = server.address();
          server.close(() => resolve(free));
        });
      });
      fs.outputJsonSync('engine-private/deploy/nodes/worker-01.json', {
        role: 'worker',
        hubHost: '203.0.113.10',
        peerId: 'worker-01',
        sshPort: port,
      });
      const sshd = nodePath.join(state.root, 'sshd');
      const authorizedKeys = nodePath.join(sshd, 'authorized_keys');
      // The authorized_keys of root on the node: the test account reads it too, so a root binding is reachable here.
      const rootKeys = nodePath.join(sshd, 'root_authorized_keys');
      fs.mkdirpSync(sshd);
      childProcess.execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', nodePath.join(sshd, 'host')]);
      fs.writeFileSync(
        authorizedKeys,
        `${keys.alice.key} added-by-hand\n${keys.stranger.key} unknown\n${keys.approval.key} copied-by-hand\n`,
        { mode: 0o600 },
      );
      fs.writeFileSync(
        nodePath.join(sshd, 'config'),
        [
          `Port ${port}`,
          'ListenAddress 127.0.0.1',
          `HostKey ${nodePath.join(sshd, 'host')}`,
          `AuthorizedKeysFile ${authorizedKeys} ${rootKeys}`,
          `PidFile ${nodePath.join(sshd, 'pid')}`,
          'StrictModes no',
          'PasswordAuthentication no',
          'KbdInteractiveAuthentication no',
          '',
        ].join('\n'),
      );
      const daemon = childProcess.spawn(SSHD, [
        '-D',
        '-f',
        nodePath.join(sshd, 'config'),
        '-E',
        nodePath.join(sshd, 'log'),
      ]);
      try {
        for (let attempt = 0; attempt < 50; attempt++) {
          const open = await new Promise((resolve) =>
            net
              .connect(port, '127.0.0.1')
              .on('connect', function () {
                this.destroy();
                resolve(true);
              })
              .on('error', () => resolve(false)),
          );
          if (open) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        const login = (key) =>
          childProcess.spawnSync(
            'ssh',
            [
              '-i',
              key.file,
              '-o',
              'IdentitiesOnly=yes',
              '-o',
              'BatchMode=yes',
              '-o',
              'StrictHostKeyChecking=no',
              '-o',
              'UserKnownHostsFile=/dev/null',
              '-o',
              'LogLevel=ERROR',
              '-p',
              `${port}`,
              `${USER}@127.0.0.1`,
              'true',
            ],
            { env: { ...process.env, SSH_AUTH_SOCK: '' } },
          ).status;
        // The account files stand in for ~/.ssh/authorized_keys of the test account and of root, and for the sshd
        // configuration the root login policy reads and writes.
        const sshdConfig = nodePath.join(sshd, 'sshd_config');
        fs.writeFileSync(sshdConfig, 'Include /etc/ssh/sshd_config.d/*.conf\n');
        const run = (command, args, options) =>
          runCommandSync(
            command,
            args,
            ['ssh', 'sh'].includes(command) && options.input
              ? {
                  ...options,
                  input: options.input
                    .replace(/^file=''$/m, `file='${/^user='root'$/m.test(options.input) ? rootKeys : authorizedKeys}'`)
                    .replace(
                      /^file='\/etc\/ssh\/sshd_config\.d\/[^']+'$/m,
                      `file='${nodePath.join(sshd, 'root.conf')}'`,
                    )
                    .replace(/^config='\/etc\/ssh\/sshd_config'$/m, `config='${sshdConfig}'`),
                }
              : options,
          );
        expect(login(keys.alice)).toBe(0);
        expect(login(keys.aliceNew)).not.toBe(0);

        bootstrap();
        Underpost.auth.usersAdd('user:alice', {
          node: 'worker-01',
          user: USER,
          sshKey: keys.alice.pub,
          approvalKey: keys.approval.pub,
          grant: 'cron-operator',
          scope: ['deployIds=dd-cron'],
        });

        // Root on the node applies the bindings of the node; an unknown key stays, so the node is not converged.
        actAs(WORKER, true);
        const first = Underpost.auth.reconcile({ run });
        expect(first).toMatchObject({ node: 'worker-01', converged: false });
        expect(first.accounts).toMatchObject([{ user: USER, ok: true, managed: 1, removed: 1 }]);
        expect(first.accounts[0].unmanaged).toEqual([keys.stranger.fingerprint]);
        expect(login(keys.alice)).toBe(0);
        expect(login(keys.approval)).not.toBe(0);
        expect(login(keys.stranger)).toBe(0);
        expect(Underpost.auth.reconcile({ run }).accounts[0]).toMatchObject({ ok: true, changed: false });
        actAs(WORKER);
        expect(() => Underpost.auth.reconcile({ run })).toThrow(/run it as root/);

        // The authority reaches the node through its pinned host key only: a changed pin fails before login.
        actAs(WORKSTATION, true);
        const [login1] = readAuthPolicy().policy.principals[0].credentials.filter((c) => c.purpose === 'ssh-login');
        Underpost.auth.link(login1.id, { key: keys.alice.file });
        expect(() => nodeConnection({ node: 'worker-01' })).toThrow(/pins no SSH host key/);
        const workerDocument = (sshHostKeys) =>
          fs.outputJsonSync('engine-private/deploy/nodes/worker-01.json', {
            role: 'worker',
            hubHost: '203.0.113.10',
            peerId: 'worker-01',
            sshPort: port,
            sshHostKeys,
          });
        const reach = () =>
          childProcess.spawnSync(
            'ssh',
            ['-i', keys.alice.file, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', ...hostKeyOptions()].concat([
              '-p',
              `${port}`,
              `${USER}@127.0.0.1`,
              'true',
            ]),
            { env: { ...process.env, SSH_AUTH_SOCK: '' } },
          ).status;
        workerDocument([fs.readFileSync(nodePath.join(sshd, 'host.pub'), 'utf8').trim()]);
        expect(nodeConnection({ node: 'worker-01' })).toMatchObject({ host: '127.0.0.1', port, user: USER });

        // The second document of a machine that a rename prepares never answers for its address.
        const renamed = 'engine-private/deploy/nodes/a-renamed-worker.json';
        fs.outputJsonSync(renamed, {
          ...fs.readJsonSync('engine-private/deploy/nodes/worker-01.json'),
          lifecycle: 'commissioning',
        });
        expect(connectionFor({ host: '127.0.0.1' })).toMatchObject({ node: 'worker-01' });
        fs.removeSync(renamed);
        expect(reach()).toBe(0);
        workerDocument([keys.stranger.key]);
        expect(reach()).not.toBe(0);
        workerDocument([fs.readFileSync(nodePath.join(sshd, 'host.pub'), 'utf8').trim()]);

        // A service key reaches only the executor: sshd runs it whatever the client asks, with no PTY or forwarding.
        Underpost.auth.usersAdd('service:fleet-sync', {
          node: 'worker-01',
          user: 'root',
          sshKey: keys.fleet.pub,
          executorActions: 'cli',
          grant: 'fleet-sync-operator',
          scope: ['nodeIds=worker-01'],
        });
        for (const name of ['packages', 'node_modules']) fs.symlinkSync(nodePath.resolve(cwd, name), name);
        actAs(WORKER, true);
        const withService = Underpost.auth.reconcile({ run });
        expect(withService.executor).toMatchObject({ ok: true, path: authPaths().executor });
        // The root login policy goes to the stand-in only, and only as root.
        expect(withService.rootPolicy).toBe('the root login policy needs root');
        expect(fs.existsSync(nodePath.join(sshd, 'root.conf'))).toBe(false);
        expect(fs.readFileSync(rootKeys, 'utf8')).toContain(
          `restrict,command="${authPaths().executor}" ${keys.fleet.key} underpost:`,
        );
        const fleet = (options, command = []) =>
          childProcess.spawnSync(
            'ssh',
            ['-i', keys.fleet.file, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', ...hostKeyOptions()].concat([
              '-p',
              `${port}`,
              ...options,
              `${USER}@127.0.0.1`,
              ...command,
            ]),
            { encoding: 'utf8', input: '', env: { ...process.env, SSH_AUTH_SOCK: '' }, timeout: 60_000 },
          );
        const shell = fleet([], ['id', '-u']);
        expect(shell.status, shell.stderr).toBe(3);
        expect(shell.stdout).not.toMatch(new RegExp(`^${state.uid}$`, 'm'));
        expect(shell.stderr).toMatch(/^\[executor\] the request is no line/m);
        expect(fleet(['-tt'], ['true']).stderr).toMatch(/PTY allocation request failed/);
        const forward = fleet(['-N', '-o', 'ExitOnForwardFailure=yes', '-R', `0:127.0.0.1:${port}`]);
        expect(forward.status).not.toBe(0);
        expect(forward.stderr).toMatch(/forwarding failed/i);

        actAs(WORKSTATION, true);
        Underpost.auth.usersRotateKey('user:alice', { node: 'worker-01', user: USER, sshKey: keys.aliceNew.pub });
        actAs(WORKER, true);
        expect(Underpost.auth.reconcile({ run }).accounts[0]).toMatchObject({ ok: true, managed: 1 });
        expect(login(keys.alice)).not.toBe(0);
        expect(login(keys.aliceNew)).toBe(0);
        expect(fs.readFileSync(authorizedKeys, 'utf8')).toContain(keys.stranger.key);
      } finally {
        daemon.kill();
      }
    },
  );
});
