// `private-release <stage> --node --field`: stdout holds one value of the plan alone, so a shell variable takes it; the
// output of the control node goes to stderr.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs-extra';
import { privateReleasePlanFactory } from '../../../packages/underpost-cli/src/server/release/private-release-manifest.js';
import { dependencyPolicyOf } from '../../../packages/underpost-cli/src/server/release/dependency-policy.js';
import { RESOURCES, buildNodeOf } from '../support/release-plan.js';

const NODE = 'control-1';
const sent = vi.hoisted(() => ({ stages: [], answer: () => '' }));

vi.mock('../../../packages/underpost-cli/src/server/auth/request-client.js', async (importOriginal) => ({
  ...(await importOriginal()),
  sendRequest: async ({ args, stream }) => {
    sent.stages.push(args);
    const stdout = sent.answer(args);
    if (stream === true) process.stdout.write(stdout);
    else if (stream) stream('stdout', stdout);
    return { ok: true, code: 0, stdout, stderr: '' };
  },
}));
vi.mock('../../../packages/underpost-cli/src/cli/auth.js', async (importOriginal) => ({
  ...(await importOriginal()),
  authContext: () => ({ actor: { kind: 'authority' } }),
  nodeConnection: () => ({ host: NODE }),
  knownHostsFiles: () => [],
  checkSigner: () => {},
  signingKeyFor: () => ({
    key: '/dev/null',
    fingerprint: 'SHA256:x',
    credential: { id: 'approval-1', principalId: 'user:operator' },
  }),
}));
vi.mock('../../../packages/underpost-cli/src/server/release/private-release-manifest.js', async (importOriginal) => ({
  ...(await importOriginal()),
  signReleaseFile: ({ file }) => {
    fs.writeFileSync(`${file}.sig`, 'signature\n');
    return `${file}.sig`;
  },
}));

const { UnderpostPrivateRelease, verificationReport } =
  await import('../../../packages/underpost-cli/src/cli/private-release.js');
const { default: Underpost } = await import('../../../packages/underpost-cli/src/index.js');

const source = (repository, c) => ({ repository, commit: c.repeat(40), tree: c.repeat(40) });
const plan = privateReleasePlanFactory({
  releaseId: 'rel-20261210T120000000Z-a1b2c3',
  deployId: 'dd-cyberia',
  actor: 'operator',
  controlHost: NODE,
  sources: {
    controlPlane: { ...source('underpostnet/engine-control-private', 'a'), transport: 'git', lineage: null },
    shared: source('underpostnet/engine-private', 'b'),
    workload: source('underpostnet/engine-cyberia-private', 'c'),
    workloadConfig: source('underpostnet/engine-cyberia-config-private', 'd'),
    products: [],
  },
  dependencies: {
    profile: 'connected',
    policy: dependencyPolicyOf({
      capabilities: { build: { endpoints: [{ host: 'registry.npmjs.org', category: 'npm-registry' }] } },
    }),
    toolchain: {},
    lockfiles: [],
  },
  components: [
    { component: 'engine', repository: 'underpost/engine-cyberia', source: 'workload', resources: RESOURCES },
  ],
  target: { namespace: 'apps', workloadNodes: ['worker-1'], nodes: ['worker-1'] },
  previousGroup: '',
  visibility: [{ repository: 'underpostnet/engine-control-private', visibility: 'private' }],
  buildNode: buildNodeOf(NODE),
  executionContexts: [],
});
const document = `-----BEGIN UNDERPOST PLAN-----\n${JSON.stringify(plan, null, 2)}\n-----END UNDERPOST PLAN-----\n`;
const progress = 'progress of the node\n';

describe('the report of private-release verify', () => {
  const report = (contexts, problems = contexts.flatMap(({ problems: found }) => found)) =>
    verificationReport({ plan, runtime: 'express', adapter: 'cyberia', contexts, problems }).split('\n');

  it('names each context, its node, its packages and the result', () => {
    const context = { contextId: 'dd-cyberia-host', product: 'dd-cyberia', node: NODE, packages: 586 };
    const ready = report([{ context, problems: [] }]);
    expect(ready).toEqual([
      ...[`Release: ${plan.releaseId}`, 'Runtime: express', 'Project adapter: cyberia', ''],
      ...['Execution contexts:', `  dd-cyberia-host: verified on ${NODE}`, `  image-build: verified on ${NODE}`, ''],
      ...['Product dependencies:', '  dd-cyberia: 586 locked packages in dd-cyberia-host', ''],
      'Result: ready-to-deploy',
    ]);
    const refused = report([{ context, problems: ['its tree changed'] }]);
    expect(refused).toContain(`  dd-cyberia-host: refused on ${NODE}`);
    expect(refused.at(-1)).toBe('Result: refused');
  });

  it('says that a release without a host operation needs no host context', () => {
    expect(report([])).toEqual(expect.arrayContaining(['  host: not-required', '  dd-cyberia: none']));
  });
});

describe('private-release --node --field', () => {
  let stdout;
  let stderr;
  const run = (operation, subject, options) =>
    UnderpostPrivateRelease.API.callback(operation, subject, { node: NODE, workloadNode: 'worker-1', ...options });
  const release = { deployId: 'dd-cyberia' };

  beforeEach(() => {
    stdout = '';
    stderr = '';
    sent.stages = [];
    sent.answer = ({ stage }) => ({ plan: `${progress}${plan.releaseId}\n`, show: document })[stage] ?? progress;
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => Boolean((stdout += chunk)));
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => Boolean((stderr += chunk)));
    vi.spyOn(console, 'log').mockImplementation((line) => (stdout += `${line}\n`));
    vi.spyOn(Underpost.wireguard, 'withConfirmation').mockImplementation((node, work) => work());
    vi.spyOn(Underpost.namespace, 'schedule').mockImplementation(({ resource }) => ({
      nodes: resource === 'workloads' ? ['worker-1', 'worker-2'] : ['worker-1'],
      skipped: [],
    }));
  });
  afterEach(() => vi.restoreAllMocks());

  it('prints the release id of a new plan alone, and the progress on stderr', async () => {
    await run('plan', 'dd-cyberia', { branch: 'release/x', buildNode: 'auto', field: 'releaseId' });
    expect(stdout).toBe(`${plan.releaseId}\n`);
    expect(stderr).toContain(progress);
    expect(sent.stages.map(({ stage }) => stage)).toEqual(['plan', 'show']);
    expect(sent.stages[0]).toMatchObject({ buildNode: 'auto', workloadNodes: ['worker-1'] });
    expect(sent.stages[1]).toMatchObject({ workloadNodes: [] });
  });

  it('refuses a plan with other workload nodes than the requested ones, and one outside the placement', async () => {
    const options = { branch: 'release/x', buildNode: 'auto', field: 'releaseId' };
    await expect(run('plan', 'dd-cyberia', { ...options, workloadNode: 'worker-2' })).rejects.toThrow(
      'has workloadNodes worker-1, not worker-2',
    );
    Underpost.namespace.schedule.mockReturnValue({ nodes: ['worker-2'], skipped: [] });
    await expect(run('approve', plan.releaseId, release)).rejects.toThrow(
      'worker-1 is no workload node of dd-cyberia: worker-2',
    );
    expect(sent.stages.map(({ stage }) => stage)).toEqual(['plan', 'show', 'show']);
  });

  it('refuses a plan that names no build node, before it sends a request', async () => {
    await expect(run('plan', 'dd-cyberia', { branch: 'release/x' })).rejects.toThrow(
      'plan needs --build-node auto or --build-node <node id>',
    );
    expect(sent.stages).toEqual([]);
  });

  it('prints the digest it approved alone', async () => {
    await run('approve', plan.releaseId, { ...release, field: 'digest' });
    expect(stdout).toBe(`${plan.digest}\n`);
    expect(stderr).toContain(progress);
    expect(sent.stages.at(-1)).toMatchObject({ stage: 'approve', approvalDigest: plan.digest });
  });

  it('prints one value of the plan for show, and refuses a path that holds none', async () => {
    await run('show', plan.releaseId, { ...release, field: 'sources.shared.commit' });
    expect(stdout).toBe(`${'b'.repeat(40)}\n`);
    await expect(run('show', plan.releaseId, { ...release, field: 'sources' })).rejects.toThrow('no value at sources');
  });

  it('refuses --field where no value is printed, before it sends a request', async () => {
    await expect(run('acquire', plan.releaseId, { ...release, field: 'digest' })).rejects.toThrow('--field prints');
    await expect(UnderpostPrivateRelease.API.callback('approve', plan.releaseId, { field: 'digest' })).rejects.toThrow(
      '--field prints',
    );
    expect(sent.stages).toEqual([]);
  });

  it('keeps the output of the node on stdout without --field', async () => {
    await run('plan', 'dd-cyberia', { branch: 'release/x', buildNode: 'auto' });
    expect(stdout).toBe(`${progress}${plan.releaseId}\n`);
  });
});
