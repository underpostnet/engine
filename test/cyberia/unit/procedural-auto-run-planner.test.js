import { describe, it, expect } from 'vitest';
import {
  MAX_GENERATIONS,
  itemDecision,
  planFingerprint,
  planSteps,
} from '../../../src/projects/cyberia/procedural/population/auto-run-planner.js';

const available = (id) => ({ id, available: true, reason: '' });
const unavailable = (id, reason) => ({ id, available: false, reason });
const moderator = { by: 'moderator-1', at: new Date('2026-11-17T10:00:00Z') };
const target = (state, overrides = {}) => ({
  itemId: 'moss',
  stage: 'floor',
  sources: ['foundation'],
  state,
  resolution: 'template',
  templateId: 'floor.terrain',
  chosen: null,
  artwork: { cid: 'bafkreimoss', source: 'kept' },
  resolutions: [available('keep'), available('template'), available('author')],
  ...overrides,
});
const result = (state, overrides = {}) => ({
  jobId: `job-${state}`,
  entryId: `entry-${state}`,
  cid: `bafkrei${state}`,
  source: 'template',
  state,
  error: '',
  retryable: false,
  actions: [available('use'), available('edit'), available('delete')],
  ...overrides,
});
/** veinwood: a static item that runs a definition with no render, which no generator or template draws. */
const veinwood = (overrides = {}) =>
  target('kept', {
    itemId: 'veinwood',
    stage: 'other',
    resolution: 'keep',
    artwork: { cid: '', source: 'unrendered' },
    resolutions: [available('keep'), available('author')],
    ...overrides,
  });

describe('the item policy of an automatic run', () => {
  it('reuses every item that is ready with a render, and never replaces its artwork', () => {
    for (const state of ['kept', 'authored', 'selected', 'published'])
      for (const chosen of [null, moderator])
        expect(itemDecision(target(state, { chosen }))).toMatchObject({ action: 'reuse', phase: 'resolve' });
  });

  it('gives renderless veinwood the primitive fallback, never a human, when nothing else draws it', () => {
    for (const chosen of [null, moderator])
      expect(itemDecision(veinwood({ chosen }))).toEqual({
        action: 'fallback',
        phase: 'generate',
        reason: 'Its definition has no render: the primitive fallback gives it a valid render',
      });
  });

  it('mutates a live definition of its item type before the primitive fallback, when their frames add up to more than one', () => {
    const references = [{ itemId: 'amethyst-tree-alpha', cid: 'bafkreitree', frames: 2 }];
    for (const chosen of [null, moderator])
      expect(itemDecision(veinwood({ itemType: 'static', chosen }), { references })).toEqual({
        action: 'mutate',
        phase: 'generate',
        reason:
          'Its definition has no render: a mutation of a live static definition gives it a valid render (1 reference)',
      });
    const fallbackOf = (pool) => itemDecision(veinwood({ itemType: 'static' }), { references: pool }).action;
    expect(fallbackOf([{ ...references[0], frames: 1 }])).toBe('fallback');
    expect(fallbackOf([{ itemId: 'veinwood', cid: 'bafkreiveinwood', frames: 6 }])).toBe('fallback');
    expect(fallbackOf([])).toBe('fallback');
  });

  it('rebuilds a renderless item from a Genesis Template before the fallback, a kept one a moderator chose too', () => {
    const withTemplate = veinwood({ resolutions: [available('keep'), available('template'), available('author')] });
    for (const chosen of [null, moderator])
      expect(itemDecision({ ...withTemplate, chosen })).toMatchObject({ action: 'generate', resolution: 'template' });
  });

  it('gives an item a moderator chose to author by hand its fallback, never a template', () => {
    const author = { resolution: 'author', artwork: { cid: '', source: 'missing' } };
    expect(itemDecision(target('author', { ...author, chosen: moderator }))).toMatchObject({
      action: 'fallback',
      reason: expect.stringContaining('hand authoring'),
    });
    expect(itemDecision(target('author', author))).toMatchObject({ action: 'generate', resolution: 'template' });
    const untemplated = { ...author, resolutions: [available('keep'), available('author')] };
    expect(itemDecision(target('author', untemplated))).toMatchObject({ action: 'fallback' });
  });

  it('asks a human only for a binding that moved', () => {
    expect(itemDecision(target('conflict'))).toMatchObject({
      action: 'human',
      reason: expect.stringContaining('bound again'),
    });
  });

  it('waits for a generation that runs', () => {
    expect(itemDecision(target('generating'))).toMatchObject({ action: 'await', phase: 'generate' });
  });

  it('uses the newest valid result of its own resolution, with its exact revision', () => {
    const results = [
      result('ready', { source: 'render', jobId: 'job-render', entryId: 'entry-render' }),
      result('ready', { actions: [unavailable('use', 'It fails validation')] }),
      result('ready', { jobId: 'job-2', entryId: 'entry-2', cid: 'bafkreitwo' }),
    ];
    expect(itemDecision(target('choose'), { results })).toEqual({
      action: 'select',
      phase: 'resolve',
      reason: 'It uses its newest valid result',
      resolution: 'template',
      entryId: 'entry-2',
      jobId: 'job-2',
      cid: 'bafkreitwo',
    });
  });

  it('retries a failure a second run can pass, else generates a new result', () => {
    const retryable = result('failed', { actions: [available('delete'), available('retry')] });
    expect(itemDecision(target('failed'), { results: [retryable] })).toMatchObject({
      action: 'retry',
      entryId: 'entry-failed',
      jobId: 'job-failed',
    });
    const refused = result('failed', { actions: [available('delete'), unavailable('retry', 'same seed')] });
    expect(itemDecision(target('failed'), { results: [refused] })).toMatchObject({ action: 'generate' });
  });

  it('takes the fallback once the run started its last generation, across every plan', () => {
    const retryable = result('failed', { actions: [available('delete'), available('retry')] });
    expect(itemDecision(target('failed'), { results: [retryable], generations: MAX_GENERATIONS })).toMatchObject({
      action: 'fallback',
      reason: expect.stringContaining(`failed ${MAX_GENERATIONS} generations`),
    });
  });

  it('generates under the resolution the item has, and takes the fallback when it cannot generate', () => {
    expect(itemDecision(target('new'))).toMatchObject({
      action: 'generate',
      resolution: 'template',
      reason: expect.stringContaining('Genesis Template'),
    });
    expect(
      itemDecision(target('new', { resolution: 'render', resolutions: [available('render'), available('template')] })),
    ).toMatchObject({ action: 'generate', resolution: 'render', reason: expect.stringContaining('variation') });
    expect(
      itemDecision(
        target('new', { resolutions: [unavailable('template', 'No floor Genesis Template serves its generator')] }),
      ),
    ).toMatchObject({ action: 'fallback', reason: expect.stringContaining('No floor Genesis Template') });
  });
});

describe('the plan of an automatic run', () => {
  const decided = (itemId, stage, action, phase) => ({
    itemId,
    stage,
    sources: ['foundation', 'placement'],
    decision: { action, reason: action, phase },
  });

  it('runs the analysis, the items by stage, the defaults, the reconciliation, the fill, each pass, then the audits', () => {
    const steps = planSteps({
      targets: [
        decided('sword', 'other', 'fallback', 'generate'),
        decided('warden', 'npc-skin', 'generate', 'generate'),
        decided('moss', 'floor', 'reuse', 'resolve'),
      ],
      missing: { bot: 2, portal: 0 },
    });
    expect(steps.map(({ id }) => id)).toEqual([
      'analyze',
      'artwork:moss',
      'artwork:warden',
      'artwork:sword',
      'defaults',
      'reconcile',
      'fill',
      'place:portals',
      'place:interactive',
      'place:obstacles',
      'place:decoration',
      'validate',
      'audit',
    ]);
    expect(steps.find(({ id }) => id === 'artwork:moss')).toMatchObject({
      phase: 'resolve',
      kind: 'artwork',
      itemId: 'moss',
      decision: { action: 'reuse' },
      reason: expect.stringContaining('the foundation composition names it, the map places it'),
    });
    expect(steps.find(({ id }) => id === 'place:interactive').reason).toContain('still asks for 2');
    expect(steps.find(({ id }) => id === 'place:portals').reason).toBe(
      'Every map holds at least 2 portals: an instance connects them later. The run checks that the composition asks for no more of these entities',
    );
  });

  it('fingerprints the versions, the seed, the revisions and each decision', () => {
    const steps = planSteps({ targets: [decided('moss', 'floor', 'reuse', 'resolve')], missing: {} });
    const basis = { populationRevision: 3, draftRevision: 1, mapRevision: 2 };
    const fingerprint = planFingerprint({ seed: 5, basis, steps });
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(planFingerprint({ seed: 5, basis, steps })).toBe(fingerprint);
    expect(planFingerprint({ seed: 5, basis: { ...basis, draftRevision: 2 }, steps })).not.toBe(fingerprint);
    expect(planFingerprint({ seed: 6, basis, steps })).not.toBe(fingerprint);
  });
});
