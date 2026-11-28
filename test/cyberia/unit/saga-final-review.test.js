import { describe, expect, it } from 'vitest';
import { draftLink, draftedMaps } from '../../../src/projects/cyberia/saga/saga-editor-context.js';
import { impactDigest } from '../../../src/projects/cyberia/saga/saga-final-review.js';
import { publicationConvergence, worldConvergence } from '../../../src/projects/cyberia/saga/saga-runtime.js';
import {
  contentStatus,
  finalReviewApproved,
  phasesOf,
  publicationState,
} from '../../../src/projects/cyberia/saga/saga-workflow.js';

// Stages 6 and 7 of a saga workflow: the Final Review approval and what it binds, the database publication
// state apart from the runtime state, and the links a review opens in the saga draft context.
const run = (fields) => ({ status: 'ready_for_review', steps: [], ...fields });
const done = (kind, output = null) => ({ kind, status: 'done', output });

const BASELINE = 'sha256:baseline';

/** A workflow whose revision 2, procedural run and topology candidate are approved on one baseline. */
const approvedWorkflow = (fields = {}) => ({
  candidates: [
    { revision: 1, digest: 'd1' },
    { revision: 2, digest: 'd2' },
  ],
  generations: [],
  validation: { digest: 'd2', ok: true },
  approval: { revision: 2, digest: 'd2' },
  dependencies: { revision: 2, scope: {}, entries: [], digest: BASELINE },
  proceduralRun: run({
    id: 'run-1',
    basis: { revision: 2, digest: 'd2' },
    summary: { outcome: 'ready' },
    steps: [done('readiness', { readiness: { snapshot: 'snap' } })],
  }),
  proceduralApproval: { runId: 'run-1', snapshot: 'snap', dependencies: BASELINE },
  topologyRun: run({ id: 'top-1', basis: { revision: 2, procedural: 'run-1' }, summary: { outcome: 'ready' } }),
  topology: { revision: 1, digest: 't1', source: { revision: 2, digest: 'd2', procedural: 'run-1' } },
  topologyApproval: { revision: 1, digest: 't1', dependencies: BASELINE },
  reviewApproval: null,
  publicationRun: null,
  ...fields,
});
const REVIEWED = Object.freeze({
  revision: 2,
  digest: 'd2',
  proceduralRun: 'run-1',
  snapshot: 'snap',
  topologyRevision: 1,
  topologyDigest: 't1',
  dependencies: BASELINE,
});
const statusOf = (workflow, id) => phasesOf(workflow).phases.find((phase) => phase.id === id).status;

describe('saga Final Review approval', () => {
  it('binds the approved revision, the procedural run and snapshot, the topology candidate and the baseline: a change of any leaves it behind', () => {
    expect(finalReviewApproved(approvedWorkflow())).toBe(false);
    expect(finalReviewApproved(approvedWorkflow({ reviewApproval: REVIEWED }))).toBe(true);
    for (const change of [
      { topology: { ...approvedWorkflow().topology, revision: 2, digest: 't2' } },
      { proceduralApproval: null },
      { reviewApproval: { ...REVIEWED, snapshot: 'older' } },
      { reviewApproval: { ...REVIEWED, topologyDigest: 't0' } },
      { reviewApproval: { ...REVIEWED, dependencies: 'sha256:other' } },
      { candidates: [...approvedWorkflow().candidates, { revision: 3, digest: 'd3' }] },
    ])
      expect(finalReviewApproved(approvedWorkflow({ reviewApproval: REVIEWED, ...change }))).toBe(false);
  });

  it('waits for the Final Review once the topology is approved, then opens the publication', () => {
    const waiting = approvedWorkflow();
    expect(statusOf(waiting, 'review')).toBe('approval');
    expect(statusOf(waiting, 'publication')).toBe('todo');
    expect(phasesOf(waiting).next).toBe('Approve the Final Review of revision 2');
    expect(contentStatus(waiting)).toBe('review');
    const reviewed = approvedWorkflow({ reviewApproval: REVIEWED });
    expect(statusOf(reviewed, 'review')).toBe('approved');
    expect(statusOf(reviewed, 'publication')).toBe('ready');
    expect(phasesOf(reviewed).next).toBe('Publish revision 2 to the live database');
    expect(contentStatus(reviewed)).toBe('approved');
  });

  it('is done once the database publication made the saga stable, whatever the optional reload does', () => {
    const publication = run({
      status: 'running',
      basis: { revision: 2 },
      steps: [done('preflight'), done('saga'), done('verify'), done('stable'), { kind: 'reload', status: 'running' }],
    });
    const workflow = approvedWorkflow({ reviewApproval: REVIEWED, publicationRun: publication });
    expect(statusOf(workflow, 'publication')).toBe('published');
    expect(contentStatus(workflow)).toBe('published');
    expect(phasesOf(workflow).next).toBe(
      'Revision 2 is in the live database. Publication shows the game server runtime',
    );
  });
});

describe('saga database publication state', () => {
  const steps = (...statuses) =>
    ['preflight', 'saga', 'providers', 'verify', 'stable'].map((kind, index) => ({
      kind,
      status: statuses[index] ?? 'pending',
    }));

  it('follows the run from its preflight to the stable saga, apart from any game server', () => {
    expect(publicationState(null)).toBe('not-started');
    expect(publicationState(run({ status: 'queued', steps: [] }))).toBe('preparing');
    expect(publicationState(run({ status: 'running', steps: steps('running') }))).toBe('preparing');
    expect(publicationState(run({ status: 'running', steps: steps('done', 'running') }))).toBe('writing');
    expect(publicationState(run({ status: 'running', steps: steps('done', 'done', 'done', 'running') }))).toBe(
      'verifying',
    );
    expect(publicationState(run({ status: 'running', steps: steps('done', 'done', 'done', 'done', 'done') }))).toBe(
      'published',
    );
  });

  it('fails when nothing was written, and needs recovery when a step holds after a write', () => {
    expect(publicationState(run({ status: 'failed', steps: steps('pending') }))).toBe('failed');
    expect(publicationState(run({ status: 'waiting_for_human', steps: steps('done', 'done', 'blocked') }))).toBe(
      'recovering',
    );
    expect(publicationState(run({ status: 'cancelled', steps: steps('done', 'done') }))).toBe('recovering');
  });
});

describe('saga publication impact digest', () => {
  it('covers what the publication writes and reaches, never the live game servers', () => {
    const impact = { review: 'r', maps: [{ code: 'grove', publishes: true }], servers: [{ serverId: 'a' }] };
    expect(impactDigest(impact)).toBe(impactDigest({ ...impact, servers: [] }));
    expect(impactDigest(impact)).not.toBe(impactDigest({ ...impact, maps: [{ code: 'grove', publishes: false }] }));
  });
});

describe('saga draft context links', () => {
  const drafted = draftedMaps(
    run({
      steps: [
        { kind: 'visual', subject: 'sap-logic-array', output: { state: 'draft', populationId: 'p1' } },
        { kind: 'visual', subject: 'old-grove', output: { state: 'reused', populationId: '' } },
      ],
    }),
  );

  it('opens the staged draft of a resource: its package definition, the topology or its map draft', () => {
    expect([...drafted]).toEqual([['sap-logic-array', 'p1']]);
    expect(draftLink({ link: { view: 'action-engine', questCode: 'q' }, definition: 'quest.q' }, drafted)).toEqual({
      view: 'package',
      definition: 'quest.q',
    });
    expect(draftLink({ link: { view: 'instance-engine', mapCode: 'm' } }, drafted)).toEqual({
      view: 'topology-review',
    });
    expect(draftLink({ link: { view: 'map-engine', mapCode: 'sap-logic-array' } }, drafted)).toEqual({
      view: 'map-engine',
      mapCode: 'sap-logic-array',
      draft: true,
    });
  });

  it('marks a live document the saga does not change, and keeps every other link', () => {
    expect(draftLink({ link: { view: 'map-engine', mapCode: 'old-grove' } }, drafted)).toMatchObject({
      view: 'map-engine',
      live: expect.stringContaining('outside the saga'),
    });
    expect(draftLink({ link: { view: 'entity-engine', itemId: 'goldcrown' } }, drafted).live).toBeTruthy();
    expect(
      draftLink({ link: { view: 'economy-engine', economyCode: 'e' }, definition: 'action.stall' }, drafted),
    ).toMatchObject({ view: 'economy-engine', live: expect.stringContaining('world draft') });
    const procedural = { view: 'procedural', populationId: 'p1' };
    expect(draftLink({ link: procedural }, drafted)).toBe(procedural);
    expect(draftLink({}, drafted)).toBeUndefined();
  });
});

describe('saga runtime convergence', () => {
  const process = (serverId, status, url = 'https://server/test') => ({ serverId, status, url });

  it('waits for a boot with no serving process, and never counts a draining one as reloaded', () => {
    expect(worldConvergence([])).toBe('awaiting-boot');
    expect(worldConvergence([process('a', 'draining')])).toBe('awaiting-boot');
    expect(worldConvergence([process('a', 'stale'), process('b', 'stale')])).toBe('stale');
  });

  it('is reloaded only when each serving process, by its own report, runs the published version', () => {
    expect(worldConvergence([process('a', 'ready'), process('b', 'ready')])).toBe('reloaded');
    expect(worldConvergence([process('a', 'ready'), process('b', 'draining'), process('c', 'stale')])).toBe('reloaded');
    expect(worldConvergence([process('a', 'ready'), process('b', 'reload-requested')])).toBe('reload-requested');
    expect(worldConvergence([process('a', 'ready'), process('b', 'reload-pending')])).toBe('reload-requested');
    expect(worldConvergence([process('a', 'outdated'), process('b', 'outdated')])).toBe('not-requested');
    expect(worldConvergence([process('a', 'unverifiable')])).toBe('not-requested');
    expect(worldConvergence([process('a', 'ready'), process('b', 'reload-failed')])).toBe('reload-failed');
  });

  it('gives a publication the most urgent state of its worlds', () => {
    expect(publicationConvergence([])).toBe('not-required');
    expect(publicationConvergence(['reloaded', 'awaiting-boot'])).toBe('awaiting-boot');
    expect(publicationConvergence(['reloaded', 'reload-failed', 'awaiting-boot'])).toBe('reload-failed');
  });
});
