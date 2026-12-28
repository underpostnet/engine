// A cluster lifecycle plan across its signature boundary: ssh-keygen signs the plan and the report with an authority
// key, a node reads the plan from a request body and verifies it, and a changed, expired or foreign plan is refused.
// Boundary: the ssh-keygen of this host. No cluster or node is reached.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import childProcess from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import {
  LIFECYCLE_FILES,
  lifecycleDirectoryOf,
  lifecyclePlanIdOf,
  lifecyclePlanOf,
  lifecycleReportOf,
  readLifecyclePlan,
  writeLifecyclePlan,
  writeLifecycleReport,
} from '../../../../packages/underpost-cli/src/server/cluster/lifecycle-plan.js';
import {
  receiveLifecyclePlan,
  runLifecycleStep,
} from '../../../../packages/underpost-cli/src/server/cluster/lifecycle-node.js';
import { EXECUTOR_ACTIONS } from '../../../../packages/underpost-cli/src/server/auth/executor-actions.js';
import {
  assertCurrent,
  clusterOf,
  lifecycleRequestsOf,
  planNodeOf,
  runSteps,
} from '../../../../packages/underpost-cli/src/cli/lifecycle.js';

const NOW = new Date('2026-12-19T00:00:00.000Z');

let scratch;

const keyPair = (name) => {
  const file = nodePath.join(scratch, name);
  childProcess.execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'fixture', '-f', file]);
  return { key: file, publicKey: fs.readFileSync(`${file}.pub`, 'utf8').trim() };
};

const planOf = () =>
  lifecyclePlanOf({
    planId: lifecyclePlanIdOf(NOW, crypto.randomBytes(3)),
    cluster: { fingerprint: '16e54db1-0000-4000-8000-000000000001', environment: 'production' },
    source: { engine: 'a'.repeat(40), enginePrivate: 'b'.repeat(40) },
    config: 'c'.repeat(64),
    policy: { revision: 9, digest: 'd'.repeat(64) },
    capabilities: { endpoint: true },
    nodes: [{ nodeId: 'node-c', kubernetesNodeName: 'node-c', role: 'control' }],
    stages: [
      {
        id: 'endpoint',
        kind: 'endpoint',
        steps: [
          {
            id: 'endpoint-kubeadm-config',
            node: 'node-c',
            kind: 'configmap-endpoint',
            args: { namespace: 'kube-system', name: 'kubeadm-config', key: 'ClusterConfiguration', form: 'endpoint' },
            before: { value: 'localhost.localdomain:6443' },
            after: { value: '192.168.1.85:6443' },
          },
        ],
      },
    ],
    now: NOW,
  });

/** The body of a step request for a signed plan directory, and its digest. */
const bodyOf = (directory, mutate = (value) => value) => {
  const data = Buffer.from(
    JSON.stringify(
      mutate({
        plan: fs.readFileSync(nodePath.join(directory, LIFECYCLE_FILES.plan), 'utf8'),
        signature: fs.readFileSync(nodePath.join(directory, LIFECYCLE_FILES.signature), 'utf8'),
      }),
    ),
  );
  return { body: [data], sha256: crypto.createHash('sha256').update(data).digest('hex') };
};

beforeEach(() => {
  scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-lifecycle-sign-'));
});
afterEach(() => fs.rmSync(scratch, { recursive: true, force: true }));

describe('a signed cluster lifecycle plan', () => {
  it('verifies against the authority key and refuses another key, a change and an expired plan', () => {
    const authority = keyPair('authority');
    const plan = planOf();
    const directory = lifecycleDirectoryOf(plan.planId, nodePath.join(scratch, 'root'));
    const { digest } = writeLifecyclePlan({ directory, plan, key: authority.key });
    expect(readLifecyclePlan({ directory, authorityKey: authority.publicKey, now: NOW })).toEqual({ plan, digest });
    expect(() => readLifecyclePlan({ directory, authorityKey: keyPair('other').publicKey, now: NOW })).toThrow(
      /No allowed signer/,
    );
    const later = new Date(Date.parse(plan.expiresAt) + 1);
    expect(() => readLifecyclePlan({ directory, authorityKey: authority.publicKey, now: later })).toThrow(/expired/);
    expect(readLifecyclePlan({ directory, authorityKey: authority.publicKey, now: null }).plan.planId).toBe(
      plan.planId,
    );
    const file = nodePath.join(directory, LIFECYCLE_FILES.plan);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('192.168.1.85', '192.168.1.86'));
    expect(() => readLifecyclePlan({ directory, authorityKey: authority.publicKey, now: NOW })).toThrow(
      /does not verify/,
    );
  });

  it('does not take a commissioning signature as a lifecycle signature', () => {
    const authority = keyPair('authority');
    const plan = planOf();
    const directory = lifecycleDirectoryOf(plan.planId, nodePath.join(scratch, 'root'));
    fs.mkdirSync(directory, { recursive: true });
    const file = nodePath.join(directory, LIFECYCLE_FILES.plan);
    fs.writeFileSync(file, JSON.stringify(plan));
    childProcess.execFileSync('ssh-keygen', [
      '-q',
      '-Y',
      'sign',
      '-n',
      'underpost-commissioning',
      '-f',
      authority.key,
      file,
    ]);
    expect(() => readLifecyclePlan({ directory, authorityKey: authority.publicKey, now: NOW })).toThrow(
      /No allowed signer|does not verify/,
    );
  });

  it('reaches a node in a request body only with the digest the request signed', async () => {
    const authority = keyPair('authority');
    const plan = planOf();
    const directory = lifecycleDirectoryOf(plan.planId, nodePath.join(scratch, 'root'));
    writeLifecyclePlan({ directory, plan, key: authority.key });
    const { body, sha256 } = bodyOf(directory);
    await expect(receiveLifecyclePlan({ body, sha256, authorityKey: authority.publicKey, now: NOW })).resolves.toEqual(
      plan,
    );
    await expect(
      receiveLifecyclePlan({ body, sha256: 'f'.repeat(64), authorityKey: authority.publicKey, now: NOW }),
    ).rejects.toThrow(/not the lifecycle plan of the request/);
    const changed = bodyOf(directory, (value) => ({ ...value, plan: value.plan.replace('node-c', 'node-d') }));
    await expect(receiveLifecyclePlan({ ...changed, authorityKey: authority.publicKey, now: NOW })).rejects.toThrow(
      /does not verify/,
    );
  });

  describe('applied from its directory', () => {
    const OLD = 'localhost.localdomain:6443';
    const NEW = '192.168.1.85:6443';
    const FINGERPRINT = '16e54db1-0000-4000-8000-000000000001';
    const source = { engine: 'a'.repeat(40), enginePrivate: 'b'.repeat(40) };
    const verified = { policy: { revision: 9 }, digest: 'd'.repeat(64) };
    const kubeconfig = (endpoint) => `clusters:\n- cluster:\n    server: https://${endpoint}\n`;
    const clusterFixture = () =>
      clusterOf('production', {
        sections: {
          production: { cluster: { fingerprint: FINGERPRINT }, groups: { control: ['node-c'], workers: ['node-w'] } },
        },
        records: [
          { nodeName: 'node-c', role: 'control', kubernetesNodeName: 'node-c', sshHostKeys: ['ssh-ed25519 AAAAc'] },
          { nodeName: 'node-w', role: 'worker', kubernetesNodeName: 'node-w', sshHostKeys: ['ssh-ed25519 AAAAw'] },
        ],
        fleet: [
          { nodeName: 'node-c', host: '192.168.1.85', capabilities: [] },
          { nodeName: 'node-w', host: '192.168.1.191', capabilities: [] },
        ],
        topology: {},
      });
    /** A plan signed with the records of the cluster, then read back from its directory. */
    const signedPlan = ({ authority, cluster, nodes = cluster.nodes.map(planNodeOf) }) => {
      const base = planOf();
      const plan = {
        ...base,
        config: cluster.config,
        nodes,
        stages: [
          {
            ...base.stages[0],
            steps: [
              ...base.stages[0].steps,
              {
                id: 'endpoint-kubelet-node-w',
                node: 'node-w',
                kind: 'kubelet-endpoint',
                args: { kubernetesNodeName: 'node-w' },
                before: { value: OLD },
                after: { value: NEW },
              },
            ],
          },
        ],
      };
      const directory = lifecycleDirectoryOf(plan.planId, nodePath.join(scratch, 'root'));
      writeLifecyclePlan({ directory, plan, key: authority.key });
      return { directory, ...readLifecyclePlan({ directory, authorityKey: authority.publicKey, now: NOW }) };
    };

    it('is current for the records it was signed with, and refuses another record, source pair or policy', () => {
      const authority = keyPair('authority');
      const cluster = clusterFixture();
      const { plan } = signedPlan({ authority, cluster });
      expect(() => assertCurrent(plan, verified, { cluster, source })).not.toThrow();
      const moved = cluster.nodes.map(planNodeOf).map((node) => ({ ...node, managementHost: '192.168.1.9' }));
      const other = signedPlan({ authority, cluster, nodes: moved });
      expect(() => assertCurrent(other.plan, verified, { cluster, source })).toThrow(/node record of node-c changed/);
      expect(() => assertCurrent(plan, verified, { cluster, source: { ...source, engine: 'c'.repeat(40) } })).toThrow(
        /the fleet runs/,
      );
      expect(() => assertCurrent(plan, { ...verified, digest: 'e'.repeat(64) }, { cluster, source })).toThrow(
        /the policy is revision 9/,
      );
    });

    it('runs each step on its node through a signed request body, and records the run', async () => {
      const authority = keyPair('authority');
      const { plan, digest, directory } = signedPlan({ authority, cluster: clusterFixture() });
      const kubeletConf = nodePath.join(scratch, 'kubelet.conf');
      fs.writeFileSync(kubeletConf, kubeconfig(OLD), { mode: 0o600 });
      let configMap = {
        metadata: { namespace: 'kube-system', name: 'kubeadm-config', resourceVersion: '7' },
        data: { ClusterConfiguration: `controlPlaneEndpoint: ${OLD}\n` },
      };
      const run = (command, args, options = {}) => {
        const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
        if (command === 'ssh-keygen') {
          const result = childProcess.spawnSync(command, args, { encoding: 'utf8', input: options.input ?? '' });
          return { code: result.status, stdout: result.stdout, stderr: result.stderr };
        }
        if (args.includes('replace')) configMap = JSON.parse(options.input);
        if (args.includes('configmap')) return ok(JSON.stringify(configMap));
        if (args.includes('namespace')) return ok(FINGERPRINT);
        return ok(args.includes('node') ? 'True' : '');
      };
      const sent = [];
      const requests = lifecycleRequestsOf({
        scratch,
        connect: ({ nodeId }) => ({ nodeId }),
        send: async ({ connection, action, args, body }) => {
          expect(EXECUTOR_ACTIONS[action].args(args)).toEqual([]);
          sent.push(`${args.step}@${connection.nodeId}`);
          const received = await receiveLifecyclePlan({
            body: fs.createReadStream(body),
            sha256: args.planSha256,
            authorityKey: authority.publicKey,
            now: NOW,
          });
          const answer = runLifecycleStep({
            plan: received,
            stepId: args.step,
            identity: { nodeName: connection.nodeId },
            run,
            root: nodePath.join(scratch, connection.nodeId),
            kubeletConf,
          });
          return { ok: true, stdout: `${JSON.stringify(answer)}\n`, stderr: '' };
        },
      });
      const record = await runSteps({
        plan,
        digest,
        directory,
        requests,
        verify: async () => [],
        actor: 'user:operator',
      });
      expect(sent).toEqual(['endpoint-kubeadm-config@node-c', 'endpoint-kubelet-node-w@node-w']);
      expect(Object.values(record.steps).map(({ state }) => state)).toEqual(['completed', 'completed']);
      expect(record).toMatchObject({ actor: 'user:operator', verification: { problems: [] } });
      expect(configMap.data.ClusterConfiguration).toBe(`controlPlaneEndpoint: ${NEW}\n`);
      expect(fs.readFileSync(kubeletConf, 'utf8')).toBe(kubeconfig(NEW));
    });
  });

  it('signs one report, and only for a complete plan', () => {
    const authority = keyPair('authority');
    const plan = planOf();
    const directory = lifecycleDirectoryOf(plan.planId, nodePath.join(scratch, 'root'));
    const { digest } = writeLifecyclePlan({ directory, plan, key: authority.key });
    const record = { planId: plan.planId, digest, steps: {}, verification: null };
    expect(() =>
      writeLifecycleReport({ directory, report: lifecycleReportOf(plan, record, NOW), key: authority.key }),
    ).toThrow(/is not complete/);
    record.steps['endpoint-kubeadm-config'] = { state: 'completed' };
    record.verification = { at: NOW.toISOString(), problems: [] };
    const report = lifecycleReportOf(plan, record, NOW);
    const file = writeLifecycleReport({ directory, report, key: authority.key });
    expect(fs.existsSync(`${file}.sig`)).toBe(true);
    expect(() => writeLifecycleReport({ directory, report, key: authority.key })).toThrow(/signed report already/);
  });
});
