import { describe, it, expect } from 'vitest';
import { readinessOf } from '../../../src/projects/cyberia/procedural/population/auto-run.js';

const step = (kind, output, status = 'done', title = kind) => ({ kind, status, output, title, findings: [] });
const entry = (name, count, placed, critical) => ({ key: name, name, count, placed, critical });
const steps = ({
  placementBlockers = 0,
  portals = 2,
  entries = [entry('Moss', 1, 1, true)],
  unmatched = [],
  problems = 0,
  instances = ['moss-world'],
} = {}) => [
  step('defaults', { unmatched }),
  step('validate', { placementBlockers, portals: { placed: portals, minimum: 2 }, entries }),
  step('audit', { problems, instances }),
];
const target = (itemId, cid = `bafkrei${itemId}`, source = 'authored') => ({ itemId, artwork: { cid, source } });
const readiness = (overrides = {}) =>
  readinessOf({ targets: [target('moss')], missing: [], steps: steps(overrides.steps), ...overrides.params });
const byId = ({ levels }) => Object.fromEntries(levels.map(({ id, ...level }) => [id, level]));

describe('the readiness of a map at the end of an automatic run', () => {
  it('is ready for review when every check passes, and leaves production to a human', () => {
    const result = readiness();
    expect(result.label).toBe('Ready');
    expect(result.levels.map(({ id, met, warnings }) => [id, met, warnings])).toEqual([
      ['content', true, 0],
      ['renderable', true, 0],
      ['placement', true, 0],
      ['composition', true, 0],
      ['runtime', true, 0],
      ['checks', true, 0],
      ['review', true, 0],
      ['production', false, 0],
    ]);
    expect(byId(result).placement.detail).toBe('2 portals, at least 2 · floor, bounds and routes hold');
  });

  it('counts a fallback render as ready artwork, with no approval to give', () => {
    const result = readinessOf({
      targets: [target('moss'), target('veinwood', 'bafkreifallback', 'fallback')],
      missing: [],
      steps: steps(),
    });
    expect(result.label).toBe('Ready');
    expect(byId(result).content).toEqual({
      met: true,
      warnings: 0,
      detail: '2 of 2 items ready · 1 fallback render',
    });
  });

  it('completes a composition with warnings when only obstacles or decoration fall short', () => {
    const entries = [entry('Moss', 1, 1, true), entry('Rock', 8, 6, false), entry('Lantern', 2, 1, false)];
    const result = readiness({ steps: { entries } });
    expect(result.label).toBe('Ready · With warnings');
    expect(byId(result).composition).toEqual({
      met: true,
      warnings: 2,
      detail: 'Rock 6 of 8 placed, Lantern 1 of 2 placed · completed with warnings',
    });
  });

  it('names a map no instance runs yet as runtime unassigned: a warning, never a blocker', () => {
    const result = readiness({ steps: { instances: [] } });
    expect(result.label).toBe('Ready · With warnings');
    expect(byId(result).runtime).toEqual({
      met: true,
      warnings: 1,
      detail: 'The checks pass · runtime unassigned: an instance adds the map and connects its portals',
    });
  });

  it('stops at the first level an item, a placement, a portal or the composition misses', () => {
    expect(readinessOf({ targets: [target('lantern', '')], missing: [], steps: steps() }).label).toBe(
      'Blocked · Artwork incomplete',
    );
    expect(readiness({ params: { missing: [{ itemId: 'lantern' }] } }).label).toBe('Blocked · Not renderable');
    expect(readiness({ steps: { placementBlockers: 1 } }).label).toBe('Blocked · Placement invalid');
    expect(readiness({ steps: { portals: 1 } }).label).toBe('Blocked · Placement invalid');
    expect(readiness({ steps: { entries: [entry('Warden', 3, 2, true)] } }).label).toBe(
      'Blocked · Composition incomplete',
    );
    expect(readiness({ steps: { unmatched: ['bot|warden'] } }).label).toBe('Blocked · Runtime checks fail');
  });

  it('is not ready for review while a criterion is unmet, though every machine check ended', () => {
    const result = byId(readiness({ steps: { entries: [entry('Dense undergrowth', 1, 0, true)] } }));
    expect(result.checks).toEqual({ met: true, warnings: 0, detail: 'Every machine check ended' });
    expect(result.composition.met).toBe(false);
    expect(result.review).toEqual({ met: false, warnings: 0, detail: 'Not yet: composition incomplete' });
  });

  it('names the steps a moderator skipped, and a check that did not end', () => {
    const skipped = [
      step('defaults', null, 'skipped', 'Entity-type defaults'),
      step('validate', { placementBlockers: 0, portals: { placed: 2, minimum: 2 }, entries: [] }),
      step('audit', null, 'skipped', 'Audit runtime readiness'),
    ];
    const result = byId(readinessOf({ targets: [target('moss')], missing: [], steps: skipped }));
    expect(result.checks).toEqual({
      met: true,
      warnings: 2,
      detail: 'Every machine check ended; a moderator skipped Entity-type defaults, Audit runtime readiness',
    });
    expect(result.review).toEqual({ met: false, warnings: 0, detail: 'Not yet: runtime checks fail' });
    expect(result.runtime.detail).toBe('The defaults check did not end; The runtime audit did not end');
  });
});
