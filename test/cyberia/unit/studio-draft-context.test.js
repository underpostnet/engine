import { describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => []);
const record =
  (name) =>
  (...args) => {
    calls.push([name, ...args]);
    return { status: 'success', data: {} };
  };
vi.mock('../../../src/client/services/cyberia-procedural-population/CyberiaProceduralPopulationService.js', () => ({
  CyberiaProceduralPopulationService: {
    getDraft: record('population.getDraft'),
    saveDraft: record('population.saveDraft'),
  },
}));
vi.mock('../../../src/client/services/cyberia-saga-workflow/CyberiaSagaWorkflowService.js', () => ({
  CyberiaSagaWorkflowService: { getMapDraft: record('saga.getMapDraft'), saveMapDraft: record('saga.saveMapDraft') },
}));
vi.mock('../../../src/client/components/cyberia/ProceduralEngineCyberia.js', () => ({
  ProceduralEngineCyberia: { open: record('procedural.open') },
}));
vi.mock('../../../src/client/components/cyberia/StudioCyberia.js', () => ({
  StudioCyberia: { open: record('studio.open') },
}));
const { StudioDraftCyberia } = await import('../../../src/client/components/cyberia/StudioDraftCyberia.js');

// The draft contexts a Studio editor works in: a map opens, saves and returns through the context the
// address names, and an address with no context is the live editor.
describe('the draft contexts of the Studio editors', () => {
  it('opens the live editor with no context, and a context only from its own parameter', () => {
    expect(StudioDraftCyberia.fromQuery({ mapCode: 'sap-logic-array' })).toBe(null);
    expect(StudioDraftCyberia.fromQuery({ saga: 'wf-1', mapCode: 'sap-logic-array' })).toMatchObject({
      kind: 'saga',
      id: 'wf-1',
    });
    expect(StudioDraftCyberia.query('saga', 'wf-1')).toEqual({ population: null, saga: 'wf-1' });
  });

  it('reads and saves a map of a saga workflow through the workflow, names it, and returns to the procedural review', () => {
    calls.length = 0;
    const { map } = StudioDraftCyberia.fromQuery({ saga: 'wf-1' });
    map.read({ id: 'wf-1', code: 'sap-logic-array' });
    map.save({ id: 'wf-1', code: 'sap-logic-array', body: { revision: 5 } });
    map.back({ id: 'wf-1' });
    expect(calls).toEqual([
      ['saga.getMapDraft', { id: 'wf-1', code: 'sap-logic-array' }],
      ['saga.saveMapDraft', { id: 'wf-1', code: 'sap-logic-array', body: { revision: 5 } }],
      ['studio.open', 'cyberia-saga-engine', { workflow: 'wf-1', tab: 'procedural-review', saga: null }],
    ]);
    expect(map.title({ name: 'The Violet-Flora Strata', mapCode: 'sap-logic-array' })).toBe(
      'Saga Draft — The Violet-Flora Strata · map sap-logic-array',
    );
  });

  it('reads and saves a map of a population through the population', () => {
    calls.length = 0;
    const { map } = StudioDraftCyberia.fromQuery({ population: 'p1' });
    map.read({ id: 'p1', code: 'outpost' });
    map.save({ id: 'p1', code: 'outpost', body: { revision: 2 } });
    expect(calls).toEqual([
      ['population.getDraft', { id: 'p1' }],
      ['population.saveDraft', { id: 'p1', body: { revision: 2 } }],
    ]);
  });
});
