import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DataBaseProviderService } from '../../../src/db/database-provider.js';
import { bindingProblems } from '../../../src/projects/cyberia/catalog/catalog-consistency.js';
import { POLICY_VERSION } from '../../../src/projects/cyberia/procedural/population/auto-run-planner.js';
import { populationModels } from '../../../src/projects/cyberia/procedural/population/map-context.js';
import { PLANNER_VERSION } from '../../../src/projects/cyberia/procedural/population/placement-planner.js';
import { renderCandidates, renderState } from '../../../src/projects/cyberia/saga/saga-render-readiness.js';
import { mongodBinary } from '../../support/mongod.js';
import { host, publishItem, startEngine, stopEngine, storeItem } from '../support/procedural-engine.js';

// The eleven items the Visual gate of amethyst-strata-expansion revision 3 blocked on, while its
// procedural run had ended Ready: the items each map population renders, by map, and the three
// primitive fallbacks of the renders step. Each was bound to a definition with no render.
const MAP_ITEMS = Object.freeze({
  'sap-logic-array': [
    ['array-plating', 'floor'],
    ['array-plating-mossed', 'floor'],
    ['array-plating-overgrown', 'floor'],
    ['array-wall', 'obstacle'],
    ['array-wall-crown', 'obstacle'],
    ['array-wall-worn', 'obstacle'],
  ],
  'athel-ferrum-outpost': [
    ['goldcrown', 'resource'],
    ['rustbark', 'resource'],
  ],
});
const FALLBACK_ITEMS = Object.freeze([
  ['composite-bark-plating', 'breastplate'],
  ['hatchet', 'weapon'],
  ['rustbark-log', 'resource'],
]);
const ITEMS = [...Object.values(MAP_ITEMS).flat(), ...FALLBACK_ITEMS];
const REVISION = 3;

describe.skipIf(!mongodBinary)(
  'the render readiness of the eleven items revision 3 of amethyst-strata-expansion blocked on',
  () => {
    let models;
    /** The candidate each item the procedural run made: a stored definition with its render. */
    const candidates = {};
    const populations = {};

    /** A population whose current draft authors each item of its map with its candidate. */
    const population = (mapCode, { draftRevision = 1, cids = candidates } = {}) => ({
      mapCode,
      fingerprint: `render-readiness-${mapCode}`,
      revision: 1,
      cancelledAt: null,
      publication: null,
      targets: MAP_ITEMS[mapCode].map(([itemId]) => ({ itemId, resolution: 'author', definitionCid: cids[itemId] })),
      draft: { revision: 1, baseRevision: 1, entities: [] },
      autoRun: {
        id: `run-${mapCode}`,
        status: 'ready_for_review',
        plannerVersion: PLANNER_VERSION,
        policyVersion: POLICY_VERSION,
        basis: { populationRevision: 1, draftRevision },
        summary: { outcome: 'ready' },
      },
    });
    /** The procedural run of a revision: its renders step and the map step of each population. */
    const runOf = ({ revision = REVISION, fallbacks = candidates } = {}) => ({
      id: 'procedural-run',
      basis: { revision },
      steps: [
        {
          kind: 'renders',
          output: {
            items: FALLBACK_ITEMS.map(([itemId]) => ({ itemId, state: 'fallback', cid: fallbacks[itemId], jobId: '' })),
          },
        },
        ...Object.keys(MAP_ITEMS).map((mapCode) => ({
          kind: 'visual',
          subject: mapCode,
          output: { state: 'draft', populationId: String(populations[mapCode]), target: { draftRevision: 1 } },
        })),
      ],
    });
    /** The render state of each item against a run. */
    const states = async (run, required = true) => {
      const problems = await bindingProblems(
        models,
        ITEMS.map(([itemId]) => itemId),
      );
      const given = await renderCandidates(models, run, REVISION);
      return Object.fromEntries(
        await Promise.all(
          ITEMS.map(async ([itemId]) => [
            itemId,
            await renderState(models, {
              itemId,
              problem: problems.get(itemId)?.problem ?? '',
              bound: '',
              candidate: given.get(itemId),
              required,
            }),
          ]),
        ),
      );
    };

    beforeAll(async () => {
      await startEngine();
      models = {
        ...populationModels(host),
        AtlasSpriteSheet: DataBaseProviderService.getModel('AtlasSpriteSheet', host),
      };
      for (const [itemId, type] of ITEMS) {
        await publishItem(itemId, { type, render: false });
        candidates[itemId] = await storeItem(itemId, { type });
      }
      for (const mapCode of Object.keys(MAP_ITEMS))
        populations[mapCode] = (
          await models.CyberiaProceduralPopulation.collection.insertOne(population(mapCode))
        ).insertedId;
    }, 120000);

    afterAll(async () => {
      await stopEngine();
    });

    it('starts from what the live catalog holds: each item bound to a definition with no render', async () => {
      const problems = await bindingProblems(
        models,
        ITEMS.map(([itemId]) => itemId),
      );
      expect(ITEMS.map(([itemId]) => problems.get(itemId)?.problem)).toEqual(ITEMS.map(() => 'unrendered'));
    });

    it('takes the three primitive fallbacks as candidates a moderator approves, never as missing renders', async () => {
      const result = await states(runOf());
      for (const [itemId] of FALLBACK_ITEMS)
        expect(result[itemId], itemId).toEqual({
          state: 'fallback',
          reason: 'Valid fallback render — a quality warning: the publication binds it',
          cid: candidates[itemId],
          approval: true,
          from: { jobId: '' },
        });
    });

    it('takes each map item from the current draft of its map population, with its persisted cid', async () => {
      const result = await states(runOf());
      for (const [mapCode, items] of Object.entries(MAP_ITEMS))
        for (const [itemId] of items)
          expect(result[itemId], itemId).toEqual({
            state: 'candidate',
            reason: 'Valid candidate — pending publication',
            cid: candidates[itemId],
            approval: false,
            from: { populationId: String(populations[mapCode]), mapCode, draftRevision: 1 },
          });
    });

    it('calls a candidate of another revision, or of a draft its run no longer holds, stale', async () => {
      const other = await states(runOf({ revision: 2 }));
      for (const [itemId] of ITEMS) expect(other[itemId], itemId).toMatchObject({ state: 'stale' });
      await models.CyberiaProceduralPopulation.updateOne(
        { _id: populations['athel-ferrum-outpost'] },
        { $set: { 'autoRun.basis.draftRevision': 0 } },
      );
      const outdated = await states(runOf());
      expect(outdated.goldcrown).toMatchObject({
        state: 'stale',
        reason: 'Render candidate belongs to an outdated source revision',
      });
      expect(outdated['array-wall']).toMatchObject({ state: 'candidate' });
      await models.CyberiaProceduralPopulation.updateOne(
        { _id: populations['athel-ferrum-outpost'] },
        { $set: { 'autoRun.basis.draftRevision': 1 } },
      );
    });

    it('refuses a candidate bound to another item', async () => {
      const swapped = { ...candidates, hatchet: candidates['rustbark-log'] };
      expect((await states(runOf({ fallbacks: swapped }))).hatchet).toMatchObject({
        state: 'invalid',
        reason: 'Render candidate exists but is not bound to this item/revision',
        cid: candidates['rustbark-log'],
      });
    });

    it('refuses a render candidate a current map population places with another definition: the catalog binds one per item', async () => {
      const other = await storeItem('array-wall', { type: 'floor' });
      const run = runOf();
      run.steps[0].output.items.push({ itemId: 'array-wall', state: 'fallback', cid: other, jobId: '' });
      const result = await states(run);
      expect(result['array-wall']).toMatchObject({
        state: 'invalid',
        reason: `Map sap-logic-array places revision ${candidates['array-wall']}, not the render candidate ${other}: the catalog binds one definition per item. Run the Procedural Auto Run again`,
        cid: other,
      });
      expect(result['array-plating']).toMatchObject({ state: 'candidate' });
    });

    it('keeps every item missing when no candidate gives it a render, whatever a population ran', async () => {
      const result = await states(null);
      for (const [itemId] of ITEMS)
        expect(result[itemId], itemId).toMatchObject({
          state: 'missing',
          reason: 'Missing required world render — no active or valid candidate render',
        });
    });

    it('needs no render for an item no gameplay path uses', async () => {
      const result = await states(runOf(), false);
      for (const [itemId] of ITEMS) expect(result[itemId], itemId).toMatchObject({ state: 'not-required' });
    });
  },
);
