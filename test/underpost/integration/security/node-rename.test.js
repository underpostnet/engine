// The configuration of a control-plane rename across its signature boundary, in a temporary engine checkout: prepare
// gives the new name the bindings, scopes and node document of the control plane in one signed revision, finish
// retires the old name after a complete plan. A second run of each signs and writes nothing.
// Boundary: the ssh-keygen of this host. No cluster or node is reached.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'fs-extra';
import nodePath from 'node:path';

const state = vi.hoisted(() => ({
  root: '',
  node: { nodeName: 'ws-01', role: 'workstation' },
  owner: process.getuid(),
  uid: process.getuid(),
  host: { container: [], init: 'systemd', workload: { token: '', podUid: '' } },
}));

vi.mock('../../../../packages/underpost-cli/src/server/auth/auth-paths.js', async (importOriginal) =>
  (await import('../../../support/auth-sandbox.js')).sandboxAuthPaths(await importOriginal(), state),
);

vi.mock('../../../../packages/underpost-cli/src/cli/wireguard.js', async (importOriginal) => ({
  ...(await importOriginal()),
  readNodeIdentity: () => state.node,
}));

const { createAuthSandbox, hostProcess } = await import('../../../support/auth-sandbox.js');
const { readAuthPolicy } = await import('../../../../packages/underpost-cli/src/server/auth/auth-store.js');
const { bindingOf, hostAccountsOf } = await import('../../../../packages/underpost-cli/src/server/auth/policy.js');
const {
  lifecycleDirectoryOf,
  lifecyclePlanIdOf,
  lifecyclePlanOf,
  recordStep,
  writeLifecyclePlan,
  writeLifecycleRecord,
} = await import('../../../../packages/underpost-cli/src/server/cluster/lifecycle-plan.js');
const { default: Underpost } = await import('../../../../packages/underpost-cli/src/index.js');

const FROM = 'localhost.localdomain';
const TO = 'control-01';
const HUB = '203.0.113.10';
const FINGERPRINT = '16e54db1-0000-4000-8000-000000000001';
const DEPLOY = 'engine-private/deploy';
const documentOf = (node) => `${DEPLOY}/nodes/${node}.json`;

describe('the configuration of a control-plane rename', () => {
  const cwd = process.cwd();
  let keys;
  let restore;

  const policyOf = () => readAuthPolicy().policy;
  const groupsOf = () => fs.readJsonSync(`${DEPLOY}/conf.cluster.json`).environments.production.nodes.groups;
  const prepare = (options = {}) =>
    Underpost.lifecycle.prepare({ options: { renameNode: `${FROM}=${TO}`, ...options } });

  beforeEach(() => {
    state.host = hostProcess();
    let engine;
    ({ engine, keys, restore } = createAuthSandbox({ state, keyNames: ['master', 'fleet', 'operator', 'events'] }));
    process.chdir(engine);
    vi.spyOn(process, 'getuid').mockReturnValue(0);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    fs.outputJsonSync(documentOf(FROM), {
      role: 'control',
      hubHost: HUB,
      peerId: 'homelab-a',
      kubernetesNodeName: FROM,
      sshHostKeys: [keys.operator.key],
    });
    const topology = fs.readJsonSync(`${DEPLOY}/conf.wireguard.json`);
    topology[HUB].peers.push({ id: 'homelab-a', address: '10.13.0.3', managementHost: '192.0.2.85' });
    fs.writeJsonSync(`${DEPLOY}/conf.wireguard.json`, topology);
    fs.writeJsonSync(`${DEPLOY}/conf.cluster.json`, {
      environments: {
        production: {
          profile: 'legacy',
          cluster: { fingerprint: FINGERPRINT },
          nodes: { groups: { control: [FROM], workers: ['worker-01', FROM] } },
        },
      },
    });
    Underpost.auth.bootstrap({
      masterNode: 'ws-01',
      masterKey: keys.master.file,
      confirmFingerprint: keys.master.fingerprint,
    });
    const fleet = (node, options = {}) => ({
      node,
      user: 'root',
      sshKey: keys.fleet.pub,
      executorActions: 'cli,cluster-lifecycle',
      ...options,
    });
    Underpost.auth.usersAdd(
      'service:fleet-sync',
      fleet(FROM, { grant: 'cluster-lifecycle-operator', scope: [`nodeIds=${FROM}`] }),
    );
    Underpost.auth.usersAdd(
      'service:fleet-sync',
      fleet('worker-01', { grant: 'cluster-lifecycle-operator', scope: [`nodeIds=worker-01,${FROM}`] }),
    );
    Underpost.auth.usersAdd('user:operator', {
      node: FROM,
      user: 'operator',
      sshKey: keys.operator.pub,
      privilege: 'break-glass',
    });
    Underpost.auth.usersAdd('service:event-dispatcher', {
      node: FROM,
      user: 'underpost-event',
      sshKey: keys.events.pub,
      privilege: 'executor',
      executorActions: 'cli',
      grant: 'cron-operator',
      scope: ['deployIds=dd-cron'],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.chdir(cwd);
    restore();
  });

  /** A signed rename plan of one step, with the record of its run. */
  const renamePlan = (verification) => {
    const planId = lifecyclePlanIdOf();
    const nodeOf = (nodeId) => ({ nodeId, kubernetesNodeName: nodeId, role: 'control' });
    const plan = lifecyclePlanOf({
      planId,
      cluster: { fingerprint: FINGERPRINT, environment: 'production' },
      source: { engine: 'a'.repeat(40), enginePrivate: 'b'.repeat(40) },
      config: 'c'.repeat(64),
      policy: { revision: 9, digest: 'd'.repeat(64) },
      capabilities: { rename: { from: FROM, to: TO } },
      nodes: [nodeOf(FROM), nodeOf(TO)],
      stages: [
        {
          id: 'rename',
          kind: 'rename',
          from: FROM,
          to: TO,
          steps: [
            {
              id: 'rename-hostname',
              kind: 'node-hostname',
              node: FROM,
              args: {},
              before: { hostname: FROM },
              after: { hostname: TO },
            },
          ],
        },
      ],
    });
    const directory = lifecycleDirectoryOf(planId);
    writeLifecyclePlan({ directory, plan, key: keys.master.file });
    const digest = crypto
      .createHash('sha256')
      .update(fs.readFileSync(nodePath.join(directory, 'plan.json')))
      .digest('hex');
    const record = { planId, digest, steps: {}, verification };
    writeLifecycleRecord(directory, recordStep(record, 'rename-hostname', 'completed'));
    return planId;
  };

  it('gives the new name each binding, scope and the node document in one revision, and then changes nothing', () => {
    Underpost.auth.accountsRetire('maas', { node: FROM });
    const { revision } = policyOf();
    expect(prepare({ dryRun: true })).toMatchObject({
      policy: { revision: revision + 1 },
      document: { changed: true },
    });
    expect(policyOf().revision).toBe(revision);
    expect(fs.existsSync(documentOf(TO))).toBe(false);

    const result = prepare();
    expect(result.policy).toEqual({
      revision: revision + 1,
      changed: { bound: [`root@${TO}`, `operator@${TO}`, `underpost-event@${TO}`] },
    });
    const policy = policyOf();
    const root = bindingOf(policy, { nodeId: FROM, unixUsername: 'root' });
    expect(bindingOf(policy, { nodeId: TO, unixUsername: 'root' })).toEqual({
      ...root,
      nodeId: TO,
      grants: [{ role: 'cluster-lifecycle-operator', scope: { nodeIds: [TO] } }],
    });
    expect(bindingOf(policy, { nodeId: TO, unixUsername: 'operator' })).toMatchObject({
      principalId: 'user:operator',
      privilege: 'break-glass',
      grants: [],
    });
    expect(bindingOf(policy, { nodeId: TO, unixUsername: 'underpost-event' })).toEqual({
      ...bindingOf(policy, { nodeId: FROM, unixUsername: 'underpost-event' }),
      nodeId: TO,
    });
    expect(bindingOf(policy, { nodeId: 'worker-01', unixUsername: 'root' }).grants[0].scope.nodeIds).toEqual(
      [TO, FROM, 'worker-01'].sort(),
    );
    expect(Object.keys(policy.hostAccounts.nodes)).toEqual([FROM, TO]);
    expect(hostAccountsOf(policy, TO).retired).toEqual(['maas']);
    expect(fs.readJsonSync(documentOf(TO))).toEqual({
      ...fs.readJsonSync(documentOf(FROM)),
      kubernetesNodeName: TO,
      lifecycle: 'commissioning',
    });
    expect(groupsOf().control).toEqual([FROM]);
    expect(prepare()).toMatchObject({
      policy: { revision: revision + 1, changed: null },
      document: { changed: false },
    });
  });

  it('refuses a node that is not the control plane, and a name another peer holds, before it signs', () => {
    const { revision } = policyOf();
    expect(() => prepare({ renameNode: undefined })).toThrow(/needs --rename-node/);
    expect(() => prepare({ renameNode: `worker-01=${TO}` })).toThrow(/worker-01 is not the control plane/);
    expect(() => prepare({ renameNode: `${FROM}=worker-01` })).toThrow(/is another peer: choose another name/);
    expect(policyOf().revision).toBe(revision);
  });

  it('finishes only a complete plan: the old name leaves the policy, the groups and the node documents', () => {
    Underpost.auth.accountsRetire('maas', { node: FROM });
    prepare();
    const { revision } = policyOf();
    const finish = (planId, options = {}) => Underpost.lifecycle.finish(planId, { options });
    expect(() => finish(renamePlan(null))).toThrow(/is not complete: node bin cluster lifecycle resume/);
    const planId = renamePlan({ at: new Date().toISOString(), problems: [] });
    expect(finish(planId, { dryRun: true }).groups).toEqual(['production.control', 'production.workers']);
    expect(policyOf().revision).toBe(revision);
    expect(fs.existsSync(documentOf(FROM))).toBe(true);

    const result = finish(planId);
    expect(result).toMatchObject({
      policy: {
        revision: revision + 1,
        changed: { revoked: [`root@${FROM}`, `operator@${FROM}`, `underpost-event@${FROM}`] },
      },
      removed: expect.stringContaining(`${FROM}.json`),
    });
    expect(fs.existsSync(documentOf(FROM))).toBe(false);
    expect(fs.readJsonSync(documentOf(TO))).not.toHaveProperty('lifecycle');
    expect(groupsOf()).toEqual({ control: [TO], workers: ['worker-01', TO] });
    const policy = policyOf();
    expect(bindingOf(policy, { nodeId: FROM, unixUsername: 'root' }).status).toBe('revoked');
    expect(Object.keys(policy.hostAccounts.nodes)).toEqual([TO]);
    expect(bindingOf(policy, { nodeId: TO, unixUsername: 'root' }).status).toBeUndefined();
    expect(bindingOf(policy, { nodeId: 'worker-01', unixUsername: 'root' }).grants[0].scope.nodeIds).toEqual(
      [TO, 'worker-01'].sort(),
    );
    expect(Underpost.auth.doctor().problems).toEqual([]);
    expect(finish(planId)).toMatchObject({
      policy: { revision: revision + 1, changed: null },
      groups: [],
      removed: '',
      document: { changed: false },
    });
  });
});
