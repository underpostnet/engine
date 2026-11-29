import { describe, expect, it } from 'vitest';
import {
  METADATA_GATES,
  candidateReadiness,
  metadataReadiness,
  planFingerprint,
  planMetadata,
  gapText,
  outcome,
  planProcedural,
  planPublication,
  planTopology,
  proceduralReadiness,
  publicationReadiness,
  topologyReadiness,
  llmUsage,
  repairsOf,
  requestKey,
  requirementText,
} from '../../../src/projects/cyberia/saga/saga-auto-run-planner.js';
import { nextStep } from '../../../src/projects/cyberia/saga/saga-auto-run.js';

const requirements = (extra = {}) => ({ objectives: [], capabilities: [], obtain: [], ...extra });
const coverage = (extra) => ({ requirements: requirements(extra) });
const audit = (extra = {}) => ({ empty: false, migrates: false, ...extra });
const step = (id, status, extra = {}) => ({
  id,
  kind: id.split(':')[0],
  phase: id.split(':')[0],
  title: id,
  status,
  after: [],
  nextAttemptAt: null,
  findings: [],
  output: null,
  ...extra,
});
const now = new Date('2026-11-18T12:00:00Z');
const ids = (steps) => steps.map(({ id, after }) => [id, after]);

describe('the plans of the saga runs', () => {
  it('plans a metadata run that migrates, completes, checks and validates, and never a procedural step', () => {
    const steps = planMetadata({
      audit: audit({ migrates: true }),
      coverage: coverage({ objectives: ['kill'], capabilities: ['craft', 'storage'] }),
    });
    expect(ids(steps)).toEqual([
      ['audit', []],
      ['migrate', []],
      ['generate', ['migrate']],
      ['check', ['migrate', 'generate']],
      ['validate', ['check']],
    ]);
    expect(steps.find(({ id }) => id === 'generate').reason).toBe(
      'The LLM adds quests with kill objectives; actions that offer craft, storage',
    );
  });

  it('generates no gap of a covered saga, nor of a package that does not compile, and keeps the steps the run finished', () => {
    for (const covered of [coverage(), null])
      expect(planMetadata({ audit: audit(), coverage: covered }).map(({ id }) => id)).toEqual([
        'audit',
        'check',
        'validate',
      ]);
    expect(planMetadata({ audit: audit({ empty: true }), coverage: coverage() })[1].title).toBe('Generate the saga');
    expect(
      planMetadata({ audit: audit({ done: ['migrate', 'generate'] }), coverage: coverage() }).map(({ id }) => id),
    ).toEqual(['audit', 'migrate', 'generate', 'check', 'validate']);
  });

  it('plans a procedural run that draws each unplaced or shared render once, populates each map from the drafts, then places the providers, storing nothing', () => {
    const steps = planProcedural({
      maps: [
        { code: 'outpost', decision: 'populate', reason: 'lacks 2 placements', shares: true },
        { code: 'grove', decision: 'populate', reason: 'lacks its placements' },
        { code: 'camp', decision: 'reuse', reason: 'holds everything' },
      ],
      renders: ['violet-growth-knot'],
    });
    expect(ids(steps)).toEqual([
      ['preflight', []],
      ['renders', ['preflight']],
      ['visual:outpost', ['preflight', 'renders']],
      ['visual:grove', ['preflight']],
      ['visual:camp', ['preflight']],
      ['providers', ['visual:outpost', 'visual:grove', 'visual:camp']],
      ['validate', ['renders', 'providers']],
      ['readiness', ['validate']],
    ]);
    expect(steps.find(({ id }) => id === 'readiness').required).toBe(true);
    expect(steps.find(({ id }) => id === 'renders').reason).toBe(
      'violet-growth-knot: an item generation of the Procedural Engine draws each one once, else its fallback render, and every map that places it uses that render',
    );
    expect(ids(planProcedural({ maps: [], renders: [] }))).toEqual([
      ['preflight', []],
      ['providers', ['preflight']],
      ['validate', ['providers']],
      ['readiness', ['validate']],
    ]);
  });

  it('plans a publication that stores the saga first, binds the renders, publishes the maps, links the providers, writes the worlds, then the universes, verifies the content and ends with the stable saga: every database step is required', () => {
    const steps = planPublication({ renders: true, populations: [{ code: 'outpost', populationId: 'p1' }] });
    expect(ids(steps)).toEqual([
      ['preflight', []],
      ['saga', ['preflight']],
      ['renders', ['saga']],
      ['population:outpost', ['saga']],
      ['providers', ['renders', 'population:outpost']],
      ['instances', ['providers']],
      ['universes', ['instances']],
      ['verify', ['universes']],
      ['stable', ['verify']],
    ]);
    expect(ids(planPublication({ renders: false, populations: [] })).slice(-5)).toEqual([
      ['providers', ['saga']],
      ['instances', ['providers']],
      ['universes', ['instances']],
      ['verify', ['universes']],
      ['stable', ['verify']],
    ]);
    expect(steps.find(({ id }) => id === 'population:outpost').decision).toBe('p1');
    expect(steps.filter(({ required }) => !required).map(({ id }) => id)).toEqual(['preflight']);
  });

  it('asks the game servers to reload only on request, after the stable saga, and never requires it', () => {
    const steps = planPublication({ renders: false, populations: [], reload: true });
    expect(ids(steps).slice(-2)).toEqual([
      ['stable', ['verify']],
      ['reload', ['stable']],
    ]);
    expect(steps.find(({ id }) => id === 'reload').required).toBe(false);
  });

  it('lists the world the Final Review lists after the content is verified, and before the saga is stable', () => {
    const steps = planPublication({ renders: false, populations: [], listing: true });
    expect(ids(steps).slice(-3)).toEqual([
      ['verify', ['universes']],
      ['listing', ['verify']],
      ['stable', ['listing']],
    ]);
    expect(steps.find(({ id }) => id === 'listing').required).toBe(true);
  });

  it('plans a topology run: one proposal per world of the scope, the universes, then the candidate, each required', () => {
    const steps = planTopology({ instances: ['frontier', 'harbor'] });
    expect(ids(steps)).toEqual([
      ['preflight', []],
      ['instance:frontier', ['preflight']],
      ['instance:harbor', ['preflight']],
      ['universes', ['preflight']],
      ['validate', ['instance:frontier', 'instance:harbor', 'universes']],
    ]);
    expect(steps.map(({ kind }) => kind)).toEqual(['preflight', 'instance', 'instance', 'universe', 'validate']);
    expect(steps.filter(({ required }) => required).map(({ id }) => id)).toEqual([
      'instance:frontier',
      'instance:harbor',
      'universes',
      'validate',
    ]);
  });

  it('fingerprints the seed, the basis and each decision', () => {
    const steps = planProcedural({ maps: [{ code: 'camp', decision: 'reuse', reason: '' }], renders: [] });
    const basis = { revision: 3, digest: 'sha256:x', newest: 3 };
    const fingerprint = planFingerprint({ seed: 7, basis, steps });
    expect(planFingerprint({ seed: 7, basis: { ...basis, newest: 4 }, steps })).toBe(fingerprint);
    expect(planFingerprint({ seed: 8, basis, steps })).not.toBe(fingerprint);
    expect(
      planFingerprint({ seed: 7, basis, steps: steps.map((entry) => ({ ...entry, decision: 'populate' })) }),
    ).not.toBe(fingerprint);
  });

  it('says what a completion asks for', () => {
    expect(requirementText(requirements({ obtain: ['resource.sap'] }))).toBe('a source for resource.sap');
    expect(gapText(null, [{ target: 'action.stall', problem: 'x' }])).toBe('repairs of action.stall');
  });

  it('repairs each error Repair with AI takes, and plans a generation for it', () => {
    // Rows as the report marks them: only a definition of the saga package is in the repair scope.
    const row = (key, level, definition, repairableByMetadata) => ({
      key,
      gate: 'metadata',
      level,
      subject: key,
      message: 'm',
      findingId: `id-${key}`,
      repairableByMetadata,
      ...(definition && { definition }),
    });
    const report = {
      rows: [
        row('semantic:action.stall', 'error', 'action.stall', true),
        row('dialogue:default-merchant', 'error', 'skin.merchant', true),
        row('market:stall', 'error', 'action.stall', false),
        row('economy:shared', 'error', '', false),
        row('action:stall', 'warning', 'action.stall', true),
      ],
    };
    const repairs = repairsOf(report);
    expect(repairs).toEqual([
      { target: 'action.stall', problem: 'semantic:action.stall: m', findingId: 'id-semantic:action.stall' },
      { target: 'skin.merchant', problem: 'dialogue:default-merchant: m', findingId: 'id-dialogue:default-merchant' },
    ]);
    expect(repairsOf(report, { warnings: true }).map(({ findingId }) => findingId)).toContain('id-action:stall');
    const steps = planMetadata({ audit: audit(), coverage: null, repairs });
    expect(steps.map(({ id }) => id)).toEqual(['audit', 'generate', 'check', 'validate']);
    expect(steps[1]).toMatchObject({
      title: 'Complete and repair the saga',
      reason: 'The LLM adds repairs of action.stall, skin.merchant',
    });
  });

  it('keys a request by its revision, gap, world, content and runtime contract, and counts what each LLM call cost', () => {
    const request = {
      digest: 'sha256:a',
      requirements: null,
      repairs: [{ target: 'action.x', problem: 'p', findingId: 'f' }],
      world: { code: 'w' },
      basis: { contentDigest: 'sha256:f', contract: 'c1' },
    };
    expect(requestKey(request)).toBe(requestKey({ ...request }));
    expect(requestKey({ ...request, world: { code: 'v' } })).not.toBe(requestKey(request));
    expect(requestKey({ ...request, basis: { contentDigest: 'sha256:g', contract: 'c1' } })).not.toBe(
      requestKey(request),
    );
    expect(requestKey({ ...request, basis: { contentDigest: 'sha256:f', contract: 'c2' } })).not.toBe(
      requestKey(request),
    );
    const call = (usd, attempts = 1) => ({
      attempts,
      usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 0 },
      cost: { usd, pricing: 'p1' },
    });
    const usage = llmUsage(
      [
        {
          attempt: 1,
          steps: [
            { id: 'quests', call: call(0.25) },
            { id: 'theme', call: null },
          ],
        },
        { attempt: 2, steps: [{ id: 'repair', call: call(0.5, 2) }] },
      ],
      ({ attempt }) => attempt === 1,
    );
    expect(usage).toEqual({
      calls: 2,
      requests: 3,
      inputTokens: 200,
      outputTokens: 20,
      cacheReadTokens: 10,
      cacheWriteTokens: 0,
      costUsd: 0.75,
      unproductiveUsd: 0.5,
      pricing: 'p1',
      unmeasured: 0,
      unpriced: 0,
      stages: { quests: { requests: 1, costUsd: 0.25 }, repair: { requests: 2, costUsd: 0.5 } },
    });
    const retried = llmUsage([
      {
        attempt: 3,
        steps: [
          { id: 'repair', calls: [call(0.5)], call: { attempts: 1, usage: null, cost: null } },
          { id: 'package', call: { ...call(0), cost: null } },
        ],
      },
    ]);
    expect(retried).toMatchObject({
      calls: 3,
      requests: 3,
      inputTokens: 200,
      costUsd: 0.5,
      unmeasured: 1,
      unpriced: 2,
      stages: { repair: { requests: 2, costUsd: 0.5 }, package: { requests: 1, costUsd: 0 } },
    });
  });

  it('holds a step for a human with the category of its refusal, a human decision by default', () => {
    expect(outcome.blocked({ output: 1 }, 'Decide the item')).toMatchObject({
      status: 'blocked',
      step: {
        output: 1,
        findings: [{ level: 'blocker', message: 'Decide the item' }],
        error: { message: 'Decide the item', retryable: false, category: 'decision' },
      },
    });
    expect(outcome.blocked({}, 'World w is at revision 3', [], 'precondition').step.error).toMatchObject({
      category: 'precondition',
    });
    const cause = { message: 'timeout', retryable: true };
    expect(outcome.blocked({ error: cause }, 'Failed 3 times').step.error).toBe(cause);
  });

  it('fails a step for good with the error a run records', () => {
    expect(outcome.failed({ output: 1 }, 'The LLM answered 401')).toMatchObject({
      status: 'failed',
      step: { output: 1, error: { message: 'The LLM answered 401', retryable: true } },
    });
  });
});

describe('the next step of a saga run', () => {
  it('runs a step once the steps it comes after are done or skipped', () => {
    const steps = [
      step('generate', 'running', { nextAttemptAt: new Date(now.getTime() + 5000) }),
      step('check', 'pending', { after: ['generate'] }),
    ];
    expect(nextStep(steps, now)).toEqual({ index: -1 });
    expect(nextStep([{ ...steps[0], status: 'skipped' }, steps[1]], now)).toEqual({ index: 1 });
  });

  it('runs the independent branches while a step waits for a human, then holds the run on it', () => {
    const steps = [
      step('renders', 'blocked'),
      step('visual:camp', 'pending'),
      step('validate', 'pending', { after: ['renders', 'visual:camp'] }),
    ];
    expect(nextStep(steps, now)).toEqual({ index: 1 });
    steps[1].status = 'done';
    expect(nextStep(steps, now)).toEqual({ index: -1, hold: 0 });
  });

  it('advances the delegated step that waited longest, and ends when every step is settled', () => {
    const steps = [
      step('visual:outpost', 'running', { nextAttemptAt: new Date(now.getTime() - 1000) }),
      step('visual:camp', 'running', { nextAttemptAt: new Date(now.getTime() - 9000) }),
    ];
    expect(nextStep(steps, now)).toEqual({ index: 1 });
    expect(
      nextStep(
        steps.map((entry) => ({ ...entry, status: 'done' })),
        now,
      ),
    ).toEqual({ index: null });
  });
});

describe('the readiness of the saga runs', () => {
  const gate = (id, status, errors = 0, warnings = 0) => ({
    id,
    label: id[0].toUpperCase() + id.slice(1),
    status,
    errors,
    warnings,
  });
  const report = (gates, rows = []) => ({
    source: { revision: 4, digest: 'sha256:d' },
    gates,
    rows,
    coverage: {
      objectives: { covered: ['talk'], missing: [] },
      capabilities: { covered: ['craft'], missing: [] },
      quests: { total: 1, roots: ['ask'], unreachable: [] },
      items: { unobtainable: ['violet-growth-knot'] },
      providers: [],
      requirements: requirements({ obtain: ['vegetation.violet-growth-knot'] }),
    },
  });
  const passing = METADATA_GATES.map((id) => gate(id, 'pass'));

  it('is ready only when every metadata gate holds, and counts what the publication writes apart', () => {
    const summary = metadataReadiness({
      report: report(
        [...passing, gate('items', 'blocked', 3), gate('visual', 'pending')],
        [
          {
            key: 'quest:ask',
            gate: 'gameplay',
            level: 'pending',
            subject: 'ask',
            message: 'The publication writes it',
          },
        ],
      ),
      steps: [step('check', 'done')],
    });
    expect(summary).toMatchObject({
      outcome: 'ready',
      label: 'Ready for approval · revision 4',
      revision: 4,
      pending: 1,
    });
    expect(summary.dimensions.map(({ id }) => id)).toEqual([
      'metadata',
      'composition',
      'narrative',
      'gameplay',
      'economy',
      'input',
    ]);
    expect(summary.blockers).toEqual([]);
  });

  it('blocks on an unresolved dependency, and names no progress when a generation closed no gap', () => {
    const rows = [
      {
        key: 'coverage:ingredient:stall:0:violet-growth-knot',
        gate: 'gameplay',
        level: 'error',
        subject: 'violet-growth-knot',
        message: 'Only an entity or a terminal no map places gives the target',
      },
    ];
    const gates = [
      gate('metadata', 'pass'),
      gate('composition', 'pass'),
      gate('narrative', 'pass'),
      gate('gameplay', 'blocked', 1),
      gate('economy', 'pass'),
    ];
    const blocked = metadataReadiness({ report: report(gates, rows), steps: [step('check', 'done')] });
    expect(blocked).toMatchObject({
      outcome: 'blocked',
      label: 'Blocked · Gameplay: violet-growth-knot: Only an entity or a terminal no map places gives the target',
    });
    expect(blocked.blockers.map(({ message }) => message)).toEqual([
      'violet-growth-knot: Only an entity or a terminal no map places gives the target',
    ]);
    const stalled = metadataReadiness({
      report: report(gates, rows),
      steps: [
        step('generate', 'done', {
          output: { stalled: true },
          findings: [{ level: 'decision', message: 'Generation 2 closed no gap', ref: '' }],
        }),
      ],
    });
    expect(stalled).toMatchObject({
      outcome: 'no_progress',
      label: 'No progress · the saga still needs a source for vegetation.violet-growth-knot',
    });
    expect(stalled.decisions.map(({ message }) => message)).toEqual(['Generation 2 closed no gap']);
  });

  it('blocks on the composition of a map with its own blocker, lists each map with its repairs, and names a decision', () => {
    const floor = {
      key: 'composition:knot-junction-thicket:role:floor',
      gate: 'composition',
      level: 'error',
      subject: 'knot-junction-thicket',
      message: 'The composition names no valid floor entity',
    };
    const compositions = [
      { mapCode: 'knot-junction-thicket', own: true, status: 'blocked', roles: { portal: 1 }, problems: [floor] },
      { mapCode: 'frontier-camp', own: true, status: 'passes', roles: { floor: 1, portal: 1 }, problems: [] },
    ];
    const gates = passing.map((entry) => (entry.id === 'composition' ? gate('composition', 'blocked', 1) : entry));
    const summary = metadataReadiness({
      report: { ...report(gates, [floor]), compositions },
      steps: [
        step('compose', 'done', {
          output: { repaired: [{ mapCode: 'frontier-camp', role: 'floor', entity: 'floor.frontier-grass' }] },
        }),
      ],
    });
    expect(summary).toMatchObject({
      outcome: 'blocked',
      label: 'Blocked · Composition: knot-junction-thicket: The composition names no valid floor entity',
    });
    expect(
      summary.compositions.map(({ mapCode, repaired }) => [mapCode, repaired.map(({ entity }) => entity)]),
    ).toEqual([
      ['knot-junction-thicket', []],
      ['frontier-camp', ['floor.frontier-grass']],
    ]);
    const decided = metadataReadiness({
      report: report(passing),
      steps: [step('check', 'done', { findings: [{ level: 'decision', message: 'Choose a floor', ref: '' }] })],
    });
    expect(decided).toMatchObject({ outcome: 'blocked', label: 'Needs human decision · Choose a floor' });
  });

  it('plans the composition repair before the generation, only when a safe repair waits or it is done', () => {
    const ids = (audit) => planMetadata({ audit, coverage: null }).map(({ id }) => id);
    const audit = { empty: false, migrates: false, compositions: 0 };
    expect(ids(audit)).toEqual(['audit', 'check', 'validate']);
    expect(ids({ ...audit, compositions: 1 })).toEqual(['audit', 'compose', 'check', 'validate']);
    expect(ids({ ...audit, done: ['compose'] })).toEqual(['audit', 'compose', 'check', 'validate']);
  });

  it('is ready only without a blocking row, and binds its snapshot to the run, each map result and each render', () => {
    const row = (key, level, extra = {}) => ({
      key,
      level,
      subject: key,
      message: `${key} message`,
      gate: 'visual',
      ...extra,
    });
    const run = {
      id: 'r1',
      basis: { revision: 3, digest: 'sha256:c' },
      steps: [
        step('visual:outpost', 'done', {
          subject: 'outpost',
          output: { state: 'draft', target: { kind: 'draft', populationId: 'p1', draftRevision: 2 } },
        }),
      ],
    };
    const usage = (cid) => ({ items: [{ itemId: 'knot', render: { state: 'candidate', cid } }] });
    const ready = candidateReadiness(
      {
        rows: [row('item:knot', 'warning'), row('quest:a', 'pending'), row('map:outpost', 'ok')],
        usage: usage('cid-1'),
      },
      run,
    );
    expect(ready).toMatchObject({
      status: 'ready',
      label: 'Ready · 1 warning · 1 pending publication',
      revision: 3,
      counts: { error: 0, warning: 1, pending: 1 },
      blockers: [],
    });
    const approved = candidateReadiness({ rows: [row('item:knot', 'pending')], usage: usage('cid-1') }, run);
    expect(approved.snapshot).toBe(ready.snapshot);
    expect(candidateReadiness({ rows: [], usage: usage('cid-2') }, run).snapshot).not.toBe(ready.snapshot);
    expect(candidateReadiness({ rows: [], usage: usage('cid-1') }, { ...run, id: 'r2' }).snapshot).not.toBe(
      ready.snapshot,
    );
    const blocked = candidateReadiness(
      {
        rows: [row('item:array-wall', 'error', { link: { view: 'procedural' } }), row('usage:relic', 'error')],
        usage: usage('cid-1'),
      },
      run,
    );
    expect(blocked).toMatchObject({
      status: 'blocked',
      label: 'Blocked · 2 blocking findings, first: item:array-wall: item:array-wall message',
      counts: { error: 2, warning: 0, pending: 0 },
    });
    expect(blocked.blockers[0]).toEqual({
      ref: 'item:array-wall',
      key: 'item:array-wall',
      gate: 'visual',
      message: 'item:array-wall: item:array-wall message',
      link: { view: 'procedural' },
    });
  });

  it('is procedurally ready only when every population ended ready, every render has a candidate and every link a provider', () => {
    const basis = { revision: 4, digest: 'sha256:d' };
    const visual = (code, status, output) => step(`visual:${code}`, status, { subject: code, output });
    const links = [
      { kind: 'quest', code: 'q', outcome: 'assigned', chosen: { mapCode: 'outpost', cellX: 1, cellY: 2 } },
    ];
    const ready = proceduralReadiness({
      basis,
      steps: [
        visual('outpost', 'done', { populationId: 'p1', outcome: 'ready', label: 'Ready' }),
        visual('camp', 'done', { outcome: 'ready', label: 'Every placement and render is there' }),
        step('renders', 'done', {
          output: {
            items: [
              { itemId: 'knot', state: 'approved' },
              { itemId: 'sap', state: 'rendered' },
              { itemId: 'hatchet', state: 'fallback' },
            ],
          },
        }),
        step('providers', 'done', { output: { links, dialogues: [] } }),
      ],
    });
    expect(ready).toMatchObject({
      outcome: 'blocked',
      label: 'Blocked · the candidate readiness has not run',
      procedural: { outcome: 'ready', label: 'Ready · every map, render and provider of revision 4' },
      readiness: null,
      providers: { links },
    });
    const checked = (readiness) =>
      proceduralReadiness({
        basis,
        steps: [
          visual('outpost', 'done', { populationId: 'p1', outcome: 'ready', label: 'Ready' }),
          step('providers', 'done', { output: { links, dialogues: [] } }),
          step('readiness', readiness.status === 'ready' ? 'done' : 'blocked', { output: { readiness } }),
        ],
      });
    expect(checked({ status: 'ready', label: 'Ready · 0 warnings · 3 pending publication' })).toMatchObject({
      outcome: 'ready',
      label: 'Ready · review revision 4, then publish it',
    });
    expect(checked({ status: 'blocked', label: 'Blocked · 11 blocking findings, first: hatchet: x' })).toMatchObject({
      outcome: 'blocked',
      label: 'Blocked · candidate readiness: Blocked · 11 blocking findings, first: hatchet: x',
      procedural: { outcome: 'ready' },
    });
    const unlinked = proceduralReadiness({
      basis,
      steps: [
        visual('outpost', 'done', { populationId: 'p1', outcome: 'ready', label: 'Ready' }),
        { ...step('providers', 'skipped'), title: 'Quest and action providers' },
      ],
    });
    expect(unlinked).toMatchObject({
      outcome: 'blocked',
      label: 'Blocked · Quest and action providers: a moderator skipped it',
    });
    const incomplete = proceduralReadiness({
      basis,
      steps: [
        visual('outpost', 'blocked', {
          populationId: 'p1',
          outcome: 'blocked',
          label: 'Blocked · Composition incomplete',
        }),
        visual('camp', 'skipped', null),
        step('renders', 'done', { output: { items: [{ itemId: 'knot', state: 'generating' }] } }),
      ],
    });
    expect(incomplete.outcome).toBe('blocked');
    expect(incomplete.maps.map(({ outcome }) => outcome)).toEqual(['blocked', 'blocked']);
    expect(incomplete.blockers.map(({ message }) => message)).toEqual([
      'Map outpost: Blocked · Composition incomplete',
      'Map camp: Skipped',
      'knot: render generating',
    ]);
  });

  it('is published once the saga is stable, with no game server: its runtime waits for a boot', () => {
    const basis = { revision: 4, digest: 'sha256:d', world: 'frontier' };
    const reload = {
      worlds: ['frontier'],
      versions: { frontier: 'v1' },
      unplanned: [],
      requested: [],
      status: 'awaiting-boot',
      states: [{ code: 'frontier', status: 'awaiting-boot' }],
    };
    expect(
      publicationReadiness({
        basis,
        steps: [
          step('preflight', 'done'),
          step('saga', 'done'),
          step('verify', 'done'),
          step('stable', 'done', { output: { stable: { revision: 4, digest: 'sha256:p' } } }),
          step('reload', 'done', { output: reload }),
        ],
      }),
    ).toMatchObject({
      outcome: 'published',
      label: 'Published to the live database · revision 4 · world frontier unlisted',
      listed: false,
      stable: { revision: 4, digest: 'sha256:p' },
      runtime: { status: 'awaiting-boot', worlds: reload.states, requested: 0 },
    });
  });

  it('names the world listed when the impact found it listed, or the listing step listed it', () => {
    const basis = { revision: 4, digest: 'sha256:d', world: 'frontier' };
    const summary = (steps) => publicationReadiness({ basis, steps });
    const preflight = (listed) => step('preflight', 'done', { output: { impact: { saga: { listed } } } });
    expect(summary([preflight(true)])).toMatchObject({ listed: true, runtime: null });
    expect(summary([preflight(false)])).toMatchObject({ listed: false });
    expect(
      summary([preflight(false), step('listing', 'done', { output: { listed: ['frontier'], kept: [] } })]),
    ).toMatchObject({ listed: true });
  });

  it('ends a topology run with the status of its candidate, and lists what the proposal chose on its own', () => {
    const basis = { revision: 4, digest: 'sha256:d' };
    const blocker = {
      level: 'error',
      key: 'frontier:map:outpost:unreachable',
      subject: 'instance:frontier',
      message: 'No player reaches map outpost from the entry on gate',
    };
    const output = {
      revision: 2,
      digest: 'sha256:t',
      checks: {
        status: 'blocked',
        label: `Blocked · 1 error, first: ${blocker.message}`,
        errors: [blocker],
        warnings: [],
      },
      automatic: [{ key: 'frontier:spawn', message: 'Spawns on outpost' }],
    };
    const summary = topologyReadiness({ basis, steps: [step('validate', 'done', { output })] });
    expect(summary).toMatchObject({
      outcome: 'blocked',
      label: `Blocked · 1 error, first: ${blocker.message}`,
      candidate: { revision: 2, digest: 'sha256:t' },
      errors: [blocker],
      automatic: [{ key: 'frontier:spawn' }],
    });
    expect(summary).not.toHaveProperty('decisions');
    expect(topologyReadiness({ basis, steps: [step('validate', 'pending')] })).toMatchObject({
      outcome: 'blocked',
      candidate: null,
    });
  });
});
