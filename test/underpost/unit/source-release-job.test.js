import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const calls = [];

/** The sources of an approved private release: one product source has a locked artifact, one has none. */
const PLAN = {
  deployId: 'dd-widget',
  channel: 'private',
  sources: {
    controlPlane: { repository: 'o/engine-control-private', commit: 'a'.repeat(40) },
    products: [
      {
        name: 'widget-content',
        repository: 'o/widget-content-private',
        commit: 'b'.repeat(40),
        artifact: { digest: 'c'.repeat(64) },
      },
      { name: 'widget-client', repository: 'o/widget-client-private', commit: 'd'.repeat(40) },
    ],
  },
};

vi.mock('../../../packages/underpost-cli/src/server/security/container-storage.js', () => ({
  default: {},
  ensureContainerStorage: (paths) => calls.push(`label ${paths}`),
}));
vi.mock('../../../packages/underpost-cli/src/server/release/private-release.js', async (importOriginal) => ({
  ...(await importOriginal()),
  allowedSignersOf: () => '/allowed_signers',
  readPlan: () => ({ plan: PLAN, directory: '/releases/rel' }),
}));
vi.mock('../../../packages/underpost-cli/src/server/release/release-workspace.js', async (importOriginal) => ({
  ...(await importOriginal()),
  ReleaseWorkspace: {
    materialize: (request) => {
      calls.push(request);
      return { dir: `${request.root}/${request.releaseId}` };
    },
  },
  stageReleaseEngine: ({ root }) => {
    calls.push(`stage ${root}`);
    return { revision: 'f'.repeat(40), dir: `${root}/.engine` };
  },
}));
vi.mock('../../../packages/underpost-cli/src/server/auth/workload-pod.js', async (importOriginal) => ({
  ...(await importOriginal()),
  syncWorkloadTrust: () => calls.push('trust'),
}));
// The catalog of the deployment names the one product command a Release Job runs.
vi.mock('@underpostnet/runtime/catalog', async (importOriginal) => ({
  ...(await importOriginal()),
  loadDeployCatalog: async () => ({
    packageBin: { widget: 'bin/index.js' },
    releaseRepositories: [{ name: 'widget-content', repository: 'o/widget-content' }],
    capabilities: { commands: { 'data sync': 'db.change' } },
  }),
}));
vi.mock('../../../packages/underpost-cli/src/server/release/release-job.js', async (importOriginal) => ({
  ...(await importOriginal()),
  runReleaseJob: async ({ name }) => {
    calls.push(`run ${name.replace(/-[a-z0-9]+$/, '')}`);
    return true;
  },
}));

const { default: UnderpostSourceRelease } = await import('../../../packages/underpost-cli/src/cli/source-release.js');
const { default: Underpost } = await import('../../../packages/underpost-cli/src/index.js');
const { planDeployment, transitionDeployment } =
  await import('../../../packages/underpost-cli/src/server/release/deployment-descriptor.js');
const { appendRestorePoint, beginStep, endStep, planGroup, readGroup } =
  await import('../../../packages/underpost-cli/src/server/release/release-group.js');
const fs = (await import('fs-extra')).default;
const os = (await import('node:os')).default;
const nodePath = (await import('node:path')).default;

const IMAGE = `localhost/engine@sha256:${'a'.repeat(64)}`;
const job = (options = {}, command = ['data', 'sync']) =>
  UnderpostSourceRelease.API.job('r1', command, {
    deployId: 'dd-widget',
    env: 'development',
    image: 'engine:1',
    scope: 'data-release',
    store: '/srv/release-store',
    ...options,
  });

/** An engine deployment walked to a state, with its data-release Secret. */
const deployment = (state) =>
  ['resolved', 'built', 'distributed', 'configured', 'applied', 'ready', 'promoted', 'verified']
    .slice(
      0,
      ['resolved', 'built', 'distributed', 'configured', 'applied', 'ready', 'promoted', 'verified'].indexOf(state) + 1,
    )
    .reduce(
      (descriptor, next) =>
        transitionDeployment(
          descriptor,
          next,
          next === 'configured'
            ? {
                configuration: {
                  release: {
                    namespace: 'releases',
                    secret: { name: 'dd-widget-production-data-release-0123456789abcdef', revision: 'j'.repeat(40) },
                  },
                },
              }
            : {},
        ),
      planDeployment({ deployId: 'dd-widget', env: 'production', channel: 'private' }),
    );

describe('a Release Job run', () => {
  let stateRoot;
  const previous = process.env.XDG_STATE_HOME;
  beforeEach(() => {
    calls.length = 0;
    stateRoot = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'release-job-'));
    process.env.XDG_STATE_HOME = stateRoot;
    // A unit test reaches no cluster: the namespace check stays in memory.
    vi.spyOn(Underpost.namespace, 'ensure').mockImplementation(async ({ resource }) =>
      calls.push(`ensure ${resource}`),
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
    fs.removeSync(stateRoot);
  });

  it('in production, reads the immutable data-release Secret of the newest verified deployment, or of --deployment', async () => {
    await expect(job({ env: 'production', dryRun: true })).rejects.toThrow('has no verified deployment');
    const printed = [];
    vi.spyOn(console, 'log').mockImplementation((line) => printed.push(`${line}`));
    const verified = deployment('verified');
    expect(await job({ env: 'production', dryRun: true })).toBe(true);
    expect(printed.join('\n')).toMatch(
      /namespace: releases[\s\S]*name: dd-widget-production-data-release-0123456789abcdef/,
    );
    expect(printed.join('\n')).toMatch(/serviceAccountName: dd-widget-release\n\s+automountServiceAccountToken: false/);
    expect(await job({ env: 'production', deployment: verified.deploymentId, dryRun: true })).toBe(true);
    const other = planDeployment({ deployId: 'dd-other', env: 'production', channel: 'private' });
    await expect(job({ env: 'production', deployment: other.deploymentId, dryRun: true })).rejects.toThrow(
      'holds no data-release Secret of dd-widget',
    );
  });

  it('records the intent and the result of its release group step around the Job', async () => {
    let group = planGroup({ deployId: 'dd-widget', env: 'production' });
    for (const step of ['engine.resolved', 'engine.built', 'engine.distributed', 'engine.configured'])
      group = endStep(beginStep(group, step), step);
    appendRestorePoint(group, { reference: 'mongodb/backup-1', verifiedBy: 'operator', at: '' });
    const configured = deployment('configured');
    expect(
      await job({
        env: 'production',
        image: IMAGE,
        deployment: configured.deploymentId,
        group: group.groupId,
        step: 'data.runtime-indexes',
      }),
    ).toBe(true);
    const events = readGroup(group.groupId).events.slice(-2);
    expect(events.map(({ type, step }) => [type, step])).toEqual([
      ['begin', 'data.runtime-indexes'],
      ['done', 'data.runtime-indexes'],
    ]);
    expect(events[1].result).toMatchObject({
      status: 'succeeded',
      image: `sha256:${'a'.repeat(64)}`,
      secret: 'dd-widget-production-data-release-0123456789abcdef',
      secretRevision: 'j'.repeat(40),
      idempotencyKey: `${group.groupId}:data.runtime-indexes`,
      irreversible: 'true',
    });
    await expect(job({ group: group.groupId })).rejects.toThrow('takes --group and --step together');
    await expect(job({ group: group.groupId, step: 'engine.built' })).rejects.toThrow('no data or content step');
  });

  it('ensures the release namespace, stages the deployed engine, labels the store, then runs the Job', async () => {
    expect(await job()).toBe(true);
    expect(calls).toEqual([
      'ensure releases',
      'stage /srv/release-store',
      'trust',
      'label /srv/release-store,/opt/underpost-workload-trust',
      'run dd-widget-release-r1',
    ]);
  });

  it('touches nothing on the host for a dry run', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await job({ dryRun: true })).toBe(true);
    expect(calls).toEqual([]);
  });
});

describe('a source release workspace', () => {
  const workspace = (options) => UnderpostSourceRelease.API.workspace('r1', { store: '/store', ...options });
  beforeEach(() => {
    calls.length = 0;
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it('of a private release takes its record from the plan and its source from the acquired checkout', async () => {
    expect(await workspace({ privateRelease: 'rel', source: 'widget-content' })).toBe('/store/r1');
    expect(calls).toEqual([
      {
        root: '/store',
        releaseId: 'r1',
        repository: '/releases/rel/checkouts/widget-content',
        record: {
          repository: 'o/widget-content',
          sourceRevision: 'b'.repeat(40),
          digest: 'c'.repeat(64),
          channel: 'private',
          sourceRepository: 'o/widget-content-private',
          sources: [
            { name: 'engine', repository: 'o/engine-control-private', sourceRevision: 'a'.repeat(40) },
            { name: 'widget-content', repository: 'o/widget-content-private', sourceRevision: 'b'.repeat(40) },
            { name: 'widget-client', repository: 'o/widget-client-private', sourceRevision: 'd'.repeat(40) },
          ],
        },
      },
    ]);
  });

  it('refuses a source with no locked artifact, and a request that names no single record', async () => {
    await expect(workspace({ privateRelease: 'rel', source: 'widget-client' })).rejects.toThrow(/pins no artifact/);
    for (const options of [{}, { privateRelease: 'rel' }, { record: '{}', privateRelease: 'rel', source: 'x' }])
      await expect(workspace(options)).rejects.toThrow(/needs --record, or --private-release and --source/);
    expect(calls).toEqual([]);
  });
});
