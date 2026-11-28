import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { populationModels } from '../../../src/projects/cyberia/procedural/population/map-context.js';
import {
  createPopulation,
  getDraft,
  getPopulation,
  removeTarget,
  saveDraft,
  updateTarget,
} from '../../../src/projects/cyberia/procedural/population/population.js';
import {
  fallbackTarget,
  generateTarget,
  targetResults,
} from '../../../src/projects/cyberia/procedural/population/results.js';
import {
  requestPublication,
  validatePublication,
} from '../../../src/projects/cyberia/procedural/population/publication.js';
import {
  advanceAutoRun,
  autoRunEvents,
  claimAutoRun,
  getAutoRun,
  isRunCurrent,
  pauseAutoRun,
  reconciliationOf,
  resumeAutoRun,
  startAutoRun,
  stopAutoRun,
} from '../../../src/projects/cyberia/procedural/population/auto-run.js';
import { floorCoverage } from '../../../src/projects/cyberia/procedural/population/placement-planner.js';
import {
  framesByDirection,
  minimumRenderProblems,
} from '../../../src/client/components/objectlayer-studio/RenderSource.js';
import { AtlasSpriteSheetService } from '../../../src/api/atlas-sprite-sheet/atlas-sprite-sheet.service.js';
import { AUTO_RUN_ACTOR } from '../../../src/api/cyberia-procedural-audit/cyberia-procedural-audit.model.js';
import { mongodBinary } from '../../support/mongod.js';
import { VIOLET_STRATA } from '../support/procedural-content.js';
import {
  cids,
  definitionOf,
  drain,
  host,
  MODERATOR,
  publishItem,
  rejection,
  startEngine,
  stopEngine,
} from '../support/procedural-engine.js';

const GRID = { gridX: 24, gridY: 16, cellWidth: 16, cellHeight: 16 };
const PORTAL_CELL = { x: 10, y: 3 };
/** The maps of the control tests: each with its own new floor item, since one population holds a new item id. */
const FIELDS = Object.freeze([
  'pause',
  'lease',
  'retry',
  'budget',
  'stop',
  'neighbor',
  'fallback',
  'vein',
  'rocky',
  'crowd',
  'gates',
  'giant',
]);
/** What each control map asks for besides its floor; any other asks for one warden and one portal. */
const COMPOSITIONS = Object.freeze({
  vein: [
    { entity: 'tree.veinwood', count: 1 },
    { entity: 'portal.vein-gate', count: 1 },
  ],
  rocky: [
    { entity: 'portal.field-gate', count: 1 },
    { entity: 'rock.crowd-rock', count: 40 },
  ],
  crowd: [
    { entity: 'portal.field-gate', count: 1 },
    { entity: 'character.violet-warden', count: 40 },
  ],
  gates: [
    { entity: 'portal.field-gate', count: 2 },
    { entity: 'character.violet-warden', count: 1 },
  ],
});
/** The two portals a moderator placed on the gates map, with an item its composition does not name. */
const OLD_GATES = Object.freeze([
  { entityType: 'portal', objectLayerItemIds: ['old-gate'], initCellX: 2, initCellY: 2, dimX: 3, dimY: 3 },
  { entityType: 'portal', objectLayerItemIds: ['old-gate'], initCellX: 18, initCellY: 10, dimX: 3, dimY: 3 },
]);
/** The worker clock moves on this much at each operation: past the wait of a step that awaits a generation. */
const STEP_MS = 5000;
const REFUSE = Object.freeze({
  persist: async () => {
    throw new RangeError('the generator refuses this input');
  },
});

const WORLD = {
  maps: {
    'moss-hollow': {
      biome: VIOLET_STRATA.id,
      composition: [
        { entity: 'floor.violet-moss', count: 1 },
        { entity: 'character.violet-warden', count: 2 },
        { entity: 'portal.violet-door', count: 1 },
        { entity: 'rock.violet-rock', count: 2 },
        { entity: 'prop.lantern', count: 1 },
      ],
    },
    'quiet-field': {
      biome: VIOLET_STRATA.id,
      composition: [
        { entity: 'floor.violet-moss', count: 1 },
        { entity: 'character.violet-warden', count: 1 },
      ],
    },
    'saga-field': {
      biome: VIOLET_STRATA.id,
      composition: [
        { entity: 'floor.saga-grass', count: 1 },
        { entity: 'character.violet-warden', count: 1 },
        { entity: 'portal.field-gate', count: 1 },
      ],
    },
    ...Object.fromEntries(
      FIELDS.map((name) => [
        `${name}-field`,
        {
          biome: VIOLET_STRATA.id,
          composition: [
            { entity: `floor.${name}-grass`, count: 1 },
            ...(COMPOSITIONS[name] ?? [
              { entity: 'character.violet-warden', count: 1 },
              { entity: 'portal.field-gate', count: 1 },
            ]),
          ],
        },
      ]),
    ),
  },
  entities: [
    { id: 'floor.violet-moss', entityType: 'floor', objectLayerItemIds: ['violet-moss'], itemType: 'floor' },
    { id: 'character.violet-warden', entityType: 'bot', objectLayerItemIds: ['violet-skin'] },
    { id: 'portal.violet-door', entityType: 'portal', objectLayerItemIds: ['violet-door'], itemType: 'portal' },
    { id: 'rock.violet-rock', entityType: 'obstacle', objectLayerItemIds: ['violet-rock'], itemType: 'obstacle' },
    { id: 'prop.lantern', entityType: 'static', objectLayerItemIds: ['lantern'] },
    { id: 'tree.veinwood', entityType: 'static', objectLayerItemIds: ['veinwood'], itemType: 'static' },
    { id: 'portal.vein-gate', entityType: 'portal', objectLayerItemIds: ['vein-gate'], itemType: 'portal' },
    { id: 'portal.field-gate', entityType: 'portal', objectLayerItemIds: ['field-gate'], itemType: 'portal' },
    { id: 'rock.crowd-rock', entityType: 'obstacle', objectLayerItemIds: ['crowd-rock'], itemType: 'obstacle' },
    { id: 'floor.saga-grass', entityType: 'floor', objectLayerItemIds: ['saga-grass'], itemType: 'floor' },
    ...FIELDS.map((name) => ({
      id: `floor.${name}-grass`,
      entityType: 'floor',
      objectLayerItemIds: [`${name}-grass`],
      itemType: 'floor',
    })),
  ],
};

const all = () => populationModels(host);
const create = (mapCode, seed = { mode: 'fixed', value: 41 }) =>
  createPopulation({ models: all(), request: { mapCode, seed }, actor: MODERATOR });
const revisionOf = async (id) =>
  (await all().CyberiaProceduralPopulation.findById(id, { revision: 1 }).lean()).revision;
const start = async (id) =>
  startAutoRun({ models: all(), id, actor: MODERATOR, body: { revision: await revisionOf(id) } });
const runOf = (id) => getAutoRun(all(), id);
/** The clock of the worker: each operation runs later than the one before. */
let clock = Date.now();
const later = (ms) => new Date((clock += ms));
/** Leases the run of one population, as a worker claims it. */
const claimFor = async (id, holder = 'worker-a', now = later(STEP_MS)) =>
  await claimAutoRun({
    models: all(),
    holder,
    now,
    exclude: await all().CyberiaProceduralPopulation.distinct('_id', { _id: { $ne: id } }),
  });
/** One operation of the run of one population, without the generation queue, `step` after the last one. */
const advance = async (id, { holder = 'worker-a', step = STEP_MS } = {}) => {
  const now = later(step);
  const population = await claimFor(id, holder, now);
  return population ? await advanceAutoRun({ models: all(), population, holder, options: host, now }) : null;
};
/** One tick of the worker for one population: the generation queue, then one operation of its run. */
const tick = async (id, { step = STEP_MS, queue = {} } = {}) => {
  await drain(queue);
  return await advance(id, { step });
};
const eventsOf = async (id) => (await autoRunEvents(all(), id, { afterSequence: 0 })).events;
/** Ticks until the run of a population reaches one of some statuses. */
const until = async (id, statuses, { ticks = 160, ...options } = {}) => {
  for (let at = 0; at < ticks; at++) {
    const run = await runOf(id);
    if (statuses.includes(run.status)) return run;
    await tick(id, options);
  }
  throw new Error(
    `The run stayed ${(await runOf(id)).status}: ${(await eventsOf(id)).map(({ action, reason, detail }) => `${action} ${reason} ${JSON.stringify(detail)}`).join('\n')}`,
  );
};
const actionsOf = async (id) => (await eventsOf(id)).map(({ action }) => action);
const stepOf = (run, stepId) => run.steps.find(({ id }) => id === stepId);
const targetIn = async (id, itemId) =>
  (await getPopulation(all(), id)).targets.find((target) => target.itemId === itemId);
const problemsOf = async (id) => (await validatePublication({ models: all(), id, options: host })).problems;
const stop = async (id) => {
  await stopAutoRun({ models: all(), id, actor: MODERATOR });
  await advance(id);
};

describe.skipIf(!mongodBinary)('the automatic run of a map population on a real MongoDB', () => {
  let wardenRow;
  let population;

  beforeAll(async () => {
    await startEngine(WORLD);
    cids['small-skin'] = await publishItem('small-skin');
    cids.veinwood = await publishItem('veinwood', { render: false, type: 'static' });
    await publishItem('field-gate', { type: 'portal' });
    await publishItem('crowd-rock', { type: 'obstacle' });
    await publishItem('old-gate', { type: 'portal' });
    const { CyberiaMap, CyberiaInstance, CyberiaInstanceConf, CyberiaEntityTypeDefault } = all();
    await CyberiaMap.create([
      { code: 'moss-hollow', name: 'Moss Hollow', ...GRID },
      { code: 'quiet-field', name: 'Quiet Field', ...GRID },
      ...FIELDS.map((name) => ({
        code: `${name}-field`,
        name,
        ...GRID,
        entities: name === 'gates' ? OLD_GATES : [],
      })),
    ]);
    wardenRow = await CyberiaEntityTypeDefault.create({
      entityType: 'bot',
      liveItemIds: ['violet-skin'],
      behavior: 'passive',
    });
    await CyberiaEntityTypeDefault.create({
      entityType: 'obstacle',
      liveItemIds: ['crowd-rock'],
      behavior: 'destructible',
    });
    await CyberiaInstance.create({
      code: 'moss-world',
      name: 'Moss World',
      cyberiaMapCodes: ['moss-hollow', 'quiet-field'],
      portals: [
        {
          sourceMapCode: 'moss-hollow',
          sourceCellX: PORTAL_CELL.x,
          sourceCellY: PORTAL_CELL.y,
          targetMapCode: 'quiet-field',
          targetCellX: 2,
          targetCellY: 2,
          portalMode: 'inter-portal',
        },
      ],
      playerSpawn: { sourceMapCode: 'moss-hollow', sourceCellX: 4, sourceCellY: 12, random: false },
    });
    await CyberiaInstanceConf.create({ instanceCode: 'moss-world', entityDefaults: [] });
    population = await create('moss-hollow');
  }, 120000);
  afterAll(stopEngine);

  describe('a complete run', () => {
    it('starts once at the revision the moderator read, and refuses a stale one', async () => {
      const stale = await rejection(
        startAutoRun({ models: all(), id: population._id, actor: MODERATOR, body: { revision: 999 } }),
      );
      expect(stale.status).toBe(409);
      const run = await start(population._id);
      expect(run).toMatchObject({ status: 'queued', requested: '', steps: [] });
      expect(run.lease).toBeUndefined();
      expect((await start(population._id)).id).toBe(run.id);
      expect(await actionsOf(population._id)).toEqual(['run.started']);
    });

    it('refuses a publication while the run holds the population', async () => {
      const refused = await rejection(
        requestPublication({
          models: all(),
          id: population._id,
          actor: MODERATOR,
          revision: await revisionOf(population._id),
        }),
      );
      expect(refused).toMatchObject({ status: 409, message: expect.stringContaining('automatic run') });
    });

    it('plans every step with its decision, its reason and the analysis of the map', async () => {
      await tick(population._id);
      const run = await runOf(population._id);
      expect(run.status).toBe('running');
      expect(run.fingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(run.steps.map(({ id }) => id)).toEqual([
        'analyze',
        'artwork:violet-moss',
        'artwork:violet-skin',
        'artwork:violet-door',
        'artwork:violet-rock',
        'artwork:lantern',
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
      expect(stepOf(run, 'artwork:violet-moss').decision.action).toBe('generate');
      expect(stepOf(run, 'artwork:violet-skin')).toMatchObject({ phase: 'resolve', decision: { action: 'reuse' } });
      expect(stepOf(run, 'artwork:lantern').decision.action).toBe('fallback');
      const { output } = stepOf(run, 'analyze');
      expect(output.anchors).toEqual(
        expect.arrayContaining([
          { kind: 'portal', cellX: PORTAL_CELL.x, cellY: PORTAL_CELL.y, ref: 'moss-world: portal to quiet-field' },
          { kind: 'spawn', cellX: 4, cellY: 12, ref: 'moss-world: player spawn' },
        ]),
      );
      expect(output.composition).toHaveLength(5);
      expect(output.contract).toEqual([]);
      expect(await actionsOf(population._id)).toEqual(['run.started', 'plan.completed']);
    });

    it('generates the missing artwork, selects it, and asks a human for an item no source defines', async () => {
      const run = await until(population._id, ['waiting_for_human']);
      expect(run.waiting).toEqual({
        stepId: 'artwork:lantern',
        reason: expect.stringContaining('gives lantern its semantics'),
      });
      const view = await getPopulation(all(), population._id);
      for (const itemId of ['violet-moss', 'violet-door', 'violet-rock'])
        expect(view.targets.find((target) => target.itemId === itemId).state).toBe('selected');
      expect(view.targets.find(({ itemId }) => itemId === 'violet-skin').state).toBe('kept');
      const actions = await actionsOf(population._id);
      expect(actions.filter((action) => action === 'item.generation.started')).toHaveLength(3);
      expect(actions.filter((action) => action === 'item.generation.completed')).toHaveLength(3);
      expect(actions.at(-1)).toBe('run.waiting_for_human');
      const events = await eventsOf(population._id);
      expect(events.map(({ sequence }) => sequence)).toEqual(events.map((_, at) => at + 1));
      const paged = [];
      for (let after = 0, more = true; more;) {
        const page = await autoRunEvents(all(), population._id, { afterSequence: after, limit: 4 });
        expect(page.events.length).toBeLessThanOrEqual(4);
        paged.push(...page.events);
        ({ last: after, more } = page);
      }
      expect(paged.map(({ sequence }) => sequence)).toEqual(events.map(({ sequence }) => sequence));
      expect(await rejection(autoRunEvents(all(), population._id, { afterSequence: -1 }))).toMatchObject({
        status: 400,
      });
    });

    it('continues without the step a moderator skips, then drafts a default for a placed entity no default matches', async () => {
      await rejection(resumeAutoRun({ models: all(), id: population._id, actor: MODERATOR, body: { skip: 'yes' } }));
      const before = await all().CyberiaEntityTypeDefault.findById(wardenRow._id).lean();
      const resumed = await resumeAutoRun({
        models: all(),
        id: population._id,
        actor: MODERATOR,
        body: { skip: true },
      });
      expect(stepOf(resumed, 'artwork:lantern')).toMatchObject({ status: 'skipped', skippedBy: MODERATOR });
      const run = await until(population._id, ['ready_for_review']);
      const defaults = stepOf(run, 'defaults');
      expect(defaults).toMatchObject({
        status: 'done',
        output: { matched: 1, unmatched: [], drafted: [{ key: 'obstacle|violet-rock', from: '' }] },
      });
      expect(defaults.findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            level: 'info',
            message: expect.stringContaining('bot|violet-skin runs the passive default of every world'),
          }),
          expect.objectContaining({
            level: 'info',
            message:
              'obstacle|violet-rock runs a draft default in moss-world, made from no baseline default of its type',
          }),
        ]),
      );
      expect(await actionsOf(population._id)).toContain('defaults.drafted');
      const stored = await all().CyberiaProceduralPopulation.findById(population._id).lean();
      expect(stored.defaultDrafts).toEqual([
        expect.objectContaining({
          rowId: null,
          global: false,
          savedBy: AUTO_RUN_ACTOR,
          row: expect.objectContaining({
            entityType: 'obstacle',
            liveItemIds: ['violet-rock'],
            deadItemIds: [],
            dropItemIds: [],
            behavior: '',
          }),
        }),
      ]);
      expect(stored.instanceDrafts.map(({ code, conf }) => [code, conf.entityDefaults])).toEqual([
        ['moss-world', [`draft:${stored.defaultDrafts[0].key}`]],
      ]);
      expect(await all().CyberiaEntityTypeDefault.findById(wardenRow._id).lean()).toEqual(before);
      expect(await all().CyberiaEntityTypeDefault.countDocuments({ liveItemIds: 'violet-rock' })).toBe(0);
      expect((await all().CyberiaInstanceConf.findOne({ instanceCode: 'moss-world' }).lean()).entityDefaults).toEqual(
        [],
      );
    });

    it('fills the floor first, places the composition and two portals, audits and ends ready for review', async () => {
      const run = await until(population._id, ['ready_for_review']);
      const draft = await getDraft(all(), population._id);
      const firstOther = draft.entities.findIndex(({ entityType }) => entityType !== 'floor');
      expect(draft.entities.slice(firstOther).some(({ entityType }) => entityType === 'floor')).toBe(false);
      expect(floorCoverage(draft.grid, draft.entities).every(Boolean)).toBe(true);
      expect(draft.entities.filter(({ entityType }) => entityType === 'floor')).toHaveLength(24);
      const placed = (type) => draft.entities.filter(({ entityType }) => entityType === type);
      expect(placed('portal')).toHaveLength(2);
      expect(placed('portal').map(({ initCellX, initCellY }) => [initCellX, initCellY])).toContainEqual([
        PORTAL_CELL.x,
        PORTAL_CELL.y,
      ]);
      expect(stepOf(run, 'place:portals').output).toMatchObject({ portals: { placed: 2, minimum: 2 } });
      expect(placed('bot')).toHaveLength(2);
      expect(placed('obstacle')).toHaveLength(2);
      expect(placed('static')).toHaveLength(1);
      for (const entity of draft.entities.filter(
        ({ entityType }) => entityType !== 'floor' && entityType !== 'portal',
      )) {
        expect(entity.initCellX + entity.dimX).toBeLessThanOrEqual(GRID.gridX);
        expect(entity.initCellY + entity.dimY).toBeLessThanOrEqual(GRID.gridY);
      }
      expect(stepOf(run, 'fill').output).toMatchObject({
        added: 24,
        footprint: { dimX: 4, dimY: 4, source: 'placement-defaults v1' },
      });
      expect(run.summary).toMatchObject({ label: 'Blocked · Artwork incomplete', outcome: 'blocked' });
      expect(run.summary.levels.map(({ id, met }) => [id, met])).toEqual([
        ['content', false],
        ['renderable', false],
        ['placement', true],
        ['composition', true],
        ['runtime', false],
        ['checks', true],
        ['review', false],
        ['production', false],
      ]);
      expect(stepOf(run, 'reconcile').output).toMatchObject({
        grid: { from: { gridX: GRID.gridX, gridY: GRID.gridY }, to: { gridX: GRID.gridX, gridY: GRID.gridY } },
        changes: [],
        resizes: [],
        capacity: { fits: true },
      });
      expect(run.summary.levels[0].detail).toBe('4 of 5 items ready · lantern has no artwork');
      expect(run.summary.levels[4].detail).toMatch(/^\d+ publication checks? fail$/);
      expect(run.summary.blockers.map(({ message }) => message).join(' ')).toContain('lantern');
      const actions = await actionsOf(population._id);
      expect(actions.indexOf('map.fill.completed')).toBeLessThan(actions.indexOf('placement.completed'));
      expect(actions.at(-1)).toBe('run.ready_for_review');
    });

    it('publishes nothing: the live map, its revision and the publication stay as they were', async () => {
      const map = await all().CyberiaMap.findOne({ code: 'moss-hollow' }).lean();
      expect(map).toMatchObject({ revision: 1, entities: [] });
      const stored = await all().CyberiaProceduralPopulation.findById(population._id).lean();
      expect(stored.publication).toBeNull();
      expect(await all().CyberiaItemCatalog.resolve(['violet-moss'])).toEqual(new Map());
    });

    it('runs again without duplicating any floor, placement or result', async () => {
      const before = await getDraft(all(), population._id);
      const results = (await targetResults(all(), population._id, 'violet-moss')).results.length;
      await start(population._id);
      const run = await until(population._id, ['waiting_for_human', 'ready_for_review']);
      if (run.status === 'waiting_for_human') {
        expect(run.waiting.stepId).toBe('artwork:lantern');
        await resumeAutoRun({ models: all(), id: population._id, actor: MODERATOR, body: { skip: true } });
        await until(population._id, ['ready_for_review']);
      }
      const after = await getDraft(all(), population._id);
      expect(after.entities).toEqual(before.entities);
      expect(after.revision).toBe(before.revision);
      expect((await targetResults(all(), population._id, 'violet-moss')).results).toHaveLength(results);
      const again = await runOf(population._id);
      expect(stepOf(again, 'fill').output.added).toBe(0);
      expect(stepOf(again, 'artwork:violet-moss').decision.action).toBe('reuse');
      expect(stepOf(again, 'defaults').output).toMatchObject({ matched: 2, unmatched: [], drafted: [] });
      expect((await all().CyberiaProceduralPopulation.findById(population._id).lean()).defaultDrafts).toHaveLength(1);
    });
  });

  describe('control and durability', () => {
    it('waits while another population holds a new item id, then takes it once that population lets it go', async () => {
      const field = await create('quiet-field');
      await start(field._id);
      const run = await until(field._id, ['waiting_for_human'], { step: 60 * 1000 });
      expect(run.waiting).toEqual({
        stepId: 'artwork:violet-moss',
        reason: expect.stringContaining('Item violet-moss is reserved by the map population of moss-hollow'),
      });
      expect(stepOf(run, 'artwork:violet-skin').status).toBe('done');
      const actions = await actionsOf(field._id);
      expect(actions.filter((action) => action === 'item.generation.waiting')).toHaveLength(1);
      expect(actions).not.toContain('item.generation.started');
      const held = await all().CyberiaProceduralJob.find({ populationId: population._id }, { status: 1 }).lean();

      await removeTarget({ models: all(), id: population._id, itemId: 'violet-moss', actor: MODERATOR });
      await resumeAutoRun({ models: all(), id: field._id, actor: MODERATOR });
      await tick(field._id);
      await tick(field._id);
      expect(await actionsOf(field._id)).toContain('item.generation.started');
      const stored = await all()
        .CyberiaProceduralPopulation.find({ 'reservations.itemId': 'violet-moss' }, { mapCode: 1 })
        .lean();
      expect(stored.map(({ mapCode }) => mapCode)).toEqual(['quiet-field']);

      await stop(field._id);
      expect((await runOf(field._id)).status).toBe('cancelled');
      const after = await all().CyberiaProceduralJob.find({ populationId: population._id }, { status: 1 }).lean();
      expect(after).toEqual(held);
    });

    it('pauses after the operation that runs, keeps a human edit, and plans again when it resumes', async () => {
      const field = await create('pause-field');
      await start(field._id);
      await tick(field._id);
      const paused = await pauseAutoRun({ models: all(), id: field._id, actor: MODERATOR });
      expect(paused).toMatchObject({ status: 'running', requested: 'pause' });
      await tick(field._id);
      expect(await runOf(field._id)).toMatchObject({ status: 'paused', requested: '' });
      const steps = (await runOf(field._id)).steps.map(({ status }) => status);
      expect(await tick(field._id)).toBeNull();
      expect((await runOf(field._id)).steps.map(({ status }) => status)).toEqual(steps);
      const draft = await getDraft(all(), field._id);
      const warden = {
        entityType: 'bot',
        objectLayerItemIds: ['violet-skin'],
        initCellX: 1,
        initCellY: 1,
        dimX: 2,
        dimY: 2,
      };
      await saveDraft({
        models: all(),
        id: field._id,
        body: {
          grid: draft.grid,
          entities: [...draft.entities, warden],
          revision: draft.revision,
          baseRevision: draft.baseRevision,
        },
        actor: MODERATOR,
      });
      await resumeAutoRun({ models: all(), id: field._id, actor: MODERATOR });
      await tick(field._id);
      expect(await actionsOf(field._id)).toEqual([
        'run.started',
        'plan.completed',
        'run.paused',
        'run.resumed',
        'run.replanned',
      ]);
      const run = await until(field._id, ['ready_for_review']);
      const bots = (await getDraft(all(), field._id)).entities.filter(({ entityType }) => entityType === 'bot');
      expect(bots).toEqual([
        expect.objectContaining({ initCellX: 1, initCellY: 1, objectLayerItemIds: ['violet-skin'] }),
      ]);
      expect(run.summary).toMatchObject({ label: 'Ready · With warnings', blockers: [] });
      expect(run.summary.levels.find(({ id }) => id === 'runtime')).toEqual({
        id: 'runtime',
        met: true,
        warnings: 1,
        detail: 'The checks pass · runtime unassigned: an instance adds the map and connects its portals',
      });
      await rejection(resumeAutoRun({ models: all(), id: field._id, actor: MODERATOR }));
    });

    it('lets another worker continue a run whose lease expired, and a lost worker writes nothing', async () => {
      const field = await create('lease-field');
      await start(field._id);
      const held = await claimFor(field._id, 'worker-lost');
      expect(String(held._id)).toBe(String(field._id));
      expect(await claimFor(field._id, 'worker-b')).toBeNull();
      const taken = await claimFor(field._id, 'worker-b', later(3 * 60 * 1000));
      expect(String(taken._id)).toBe(String(field._id));
      expect(await advanceAutoRun({ models: all(), population: held, holder: 'worker-lost', options: host })).toBe(
        'queued',
      );
      expect(await runOf(field._id)).toMatchObject({ status: 'queued', steps: [] });
      expect(await actionsOf(field._id)).toEqual(['run.started']);
      expect(await advanceAutoRun({ models: all(), population: taken, holder: 'worker-b', options: host })).toBe(
        'running',
      );
      expect((await runOf(field._id)).steps.length).toBeGreaterThan(0);
      await stopAutoRun({ models: all(), id: field._id, actor: MODERATOR });
      await tick(field._id);
    });

    it('retries a generation that failed on a store, and records the failure once', async () => {
      const field = await create('retry-field');
      await start(field._id);
      await tick(field._id);
      await tick(field._id);
      await drain({
        persist: async () => {
          throw new Error('the store does not answer');
        },
      });
      await advance(field._id);
      const run = await until(field._id, ['waiting_for_human', 'ready_for_review']);
      const actions = await actionsOf(field._id);
      expect(actions.filter((action) => action === 'item.generation.failed')).toHaveLength(1);
      expect(stepOf(run, 'artwork:retry-grass')).toMatchObject({ status: 'done', output: { generations: 2 } });
      await stop(field._id);
    });

    it('takes the primitive fallback after three failed generations, a budget that holds across a replan', async () => {
      const field = await create('budget-field');
      await start(field._id);
      await advance(field._id);
      await advance(field._id);
      await drain(REFUSE);
      const draft = await getDraft(all(), field._id);
      await saveDraft({
        models: all(),
        id: field._id,
        body: {
          grid: draft.grid,
          entities: draft.entities,
          revision: draft.revision,
          baseRevision: draft.baseRevision,
        },
        actor: MODERATOR,
      });
      await advance(field._id);
      expect((await actionsOf(field._id)).at(-1)).toBe('run.replanned');
      expect(stepOf(await runOf(field._id), 'artwork:budget-grass').output.generations).toBe(1);
      const run = await until(field._id, ['ready_for_review', 'waiting_for_human'], { queue: REFUSE });
      expect(run.status).toBe('ready_for_review');
      expect(stepOf(run, 'artwork:budget-grass')).toMatchObject({
        status: 'done',
        decision: { action: 'fallback' },
        output: { generations: 3 },
      });
      const actions = await actionsOf(field._id);
      expect(actions.filter((action) => action === 'item.generation.started')).toHaveLength(3);
      expect(actions).toContain('item.fallback.created');
      expect(actions).not.toContain('run.waiting_for_human');
      const target = await targetIn(field._id, 'budget-grass');
      expect(target).toMatchObject({
        state: 'authored',
        resolution: 'author',
        chosen: null,
        artwork: { source: 'fallback' },
      });
      const frames = await all().ObjectLayerRenderFrames.findOne({ objectLayerCid: target.definitionCid }).lean();
      const [tile] = framesByDirection(all().ObjectLayerRenderFrames.sourceOf(frames))['08'];
      expect(tile.flat().every((rgba) => rgba[3] === 255)).toBe(true);
    });

    it('stops a run and the generation it started before a replan, and no generation of another population', async () => {
      const neighbor = await create('neighbor-field');
      await generateTarget({ models: all(), id: neighbor._id, itemId: 'neighbor-grass', actor: MODERATOR });
      const [other] = await all().CyberiaProceduralJob.find({ populationId: neighbor._id }).lean();
      const field = await create('stop-field');
      await start(field._id);
      await advance(field._id);
      await advance(field._id);
      const [job] = stepOf(await runOf(field._id), 'artwork:stop-grass').output.jobs;
      expect(job).toBeTruthy();
      const draft = await getDraft(all(), field._id);
      await saveDraft({
        models: all(),
        id: field._id,
        body: {
          grid: draft.grid,
          entities: draft.entities,
          revision: draft.revision,
          baseRevision: draft.baseRevision,
        },
        actor: MODERATOR,
      });
      await advance(field._id);
      expect((await actionsOf(field._id)).at(-1)).toBe('run.replanned');
      expect(stepOf(await runOf(field._id), 'artwork:stop-grass').output).toMatchObject({
        jobs: [job],
        generations: 1,
      });
      await stopAutoRun({ models: all(), id: field._id, actor: MODERATOR });
      await advance(field._id);
      expect((await runOf(field._id)).status).toBe('cancelled');
      expect((await all().CyberiaProceduralJob.findById(job).lean()).status).toBe('cancelled');
      expect((await all().CyberiaProceduralJob.findById(other._id).lean()).status).toBe(other.status);
      expect((await actionsOf(field._id)).at(-1)).toBe('run.stopped');
      expect((await targetResults(all(), field._id, 'stop-grass')).results).toHaveLength(1);
      await rejection(resumeAutoRun({ models: all(), id: field._id, actor: MODERATOR }));
      expect((await stopAutoRun({ models: all(), id: field._id, actor: MODERATOR })).status).toBe('cancelled');
    });

    it('gives an item a moderator chose to author by hand its fallback render, a mutation of a live skin, ready, and keeps that choice', async () => {
      await all().CyberiaMap.updateOne(
        { code: 'fallback-field' },
        { $push: { entities: { entityType: 'bot', objectLayerItemIds: ['small-skin'], initCellX: 1, initCellY: 1 } } },
      );
      const field = await create('fallback-field');
      await updateTarget({
        models: all(),
        id: field._id,
        itemId: 'small-skin',
        body: { resolution: 'author' },
        actor: MODERATOR,
      });
      await start(field._id);
      await until(field._id, ['waiting_for_human', 'ready_for_review']);
      const target = await targetIn(field._id, 'small-skin');
      expect(target).toMatchObject({
        state: 'authored',
        resolution: 'author',
        chosen: { by: MODERATOR },
        artwork: { cid: target.definitionCid, source: 'fallback' },
        fallback: {
          strategy: 'mutate-item-type-ref',
          cid: target.definitionCid,
          version: 1,
          contractVersion: 1,
          semantics: 'binding',
          factor: 0.5,
        },
      });
      const { reference } = target.fallback;
      expect(reference.itemId).not.toBe('small-skin');
      expect((await all().CyberiaItemCatalog.resolve([reference.itemId])).get(reference.itemId)).toBe(reference.cid);
      const definition = await all().ObjectLayer.findOne({ cid: target.definitionCid }).lean();
      expect(definition).toMatchObject({ origin: 'draft', data: { item: { id: 'small-skin', type: 'skin' } } });
      const frames = await all().ObjectLayerRenderFrames.findOne({ objectLayerCid: target.definitionCid }).lean();
      expect(framesByDirection(all().ObjectLayerRenderFrames.sourceOf(frames))['08']).toHaveLength(1);
      const { results } = await targetResults(all(), field._id, 'small-skin');
      expect(results.find(({ cid }) => cid === target.definitionCid)).toMatchObject({
        fallback: true,
        state: 'selected',
      });
      expect((await all().CyberiaItemCatalog.resolve(['small-skin'])).get('small-skin')).toBe(cids['small-skin']);
      await stop(field._id);
    });
  });

  describe('the universal primitive fallback', () => {
    let vein;

    it('gives renderless veinwood a fallback and runs on to review, with no human step', async () => {
      vein = await create('vein-field');
      expect(await targetIn(vein._id, 'veinwood')).toMatchObject({
        state: 'kept',
        resolution: 'keep',
        chosen: null,
        artwork: { cid: '', source: 'unrendered' },
      });
      await start(vein._id);
      const run = await until(vein._id, ['ready_for_review', 'waiting_for_human', 'failed']);
      expect(run.status).toBe('ready_for_review');
      expect(await actionsOf(vein._id)).not.toContain('run.waiting_for_human');
      expect(stepOf(run, 'artwork:veinwood')).toMatchObject({ status: 'done', decision: { action: 'fallback' } });
      const target = await targetIn(vein._id, 'veinwood');
      expect(target).toMatchObject({
        state: 'authored',
        resolution: 'author',
        chosen: null,
        artwork: { source: 'fallback' },
        fallback: { semantics: 'binding', version: 1, contractVersion: 1 },
      });
      expect(target.fallback).not.toHaveProperty('accepted');
      expect(['square', 'circle', 'triangle', 'diamond', 'hexagon']).toContain(target.fallback.shape);
    });

    it('keeps every semantic field of the item, and stores a revision the atlas path draws', async () => {
      const { definitionCid } = await targetIn(vein._id, 'veinwood');
      expect(definitionCid).not.toBe(cids.veinwood);
      const stored = await all().ObjectLayer.findOne({ cid: definitionCid }).lean();
      const { item, stats } = definitionOf('veinwood', 'static');
      expect(stored).toMatchObject({ origin: 'draft', data: { item, stats } });
      const frames = await all().ObjectLayerRenderFrames.findOne({ objectLayerCid: definitionCid }).lean();
      expect(minimumRenderProblems(all().ObjectLayerRenderFrames.sourceOf(frames))).toEqual([]);
      const render = await AtlasSpriteSheetService.renderOf(definitionCid, host);
      expect(render.png.length).toBeGreaterThan(0);
      expect(render.layout).toBeTruthy();
      expect((await all().CyberiaItemCatalog.resolve(['veinwood'])).get('veinwood')).toBe(cids.veinwood);
    });

    it('draws the same fallback again: a retry stores nothing new', async () => {
      const before = await targetIn(vein._id, 'veinwood');
      const again = await fallbackTarget({
        models: all(),
        id: vein._id,
        itemId: 'veinwood',
        actor: MODERATOR,
        options: host,
      });
      expect(again).toMatchObject({
        cid: before.fallback.cid,
        shape: before.fallback.shape,
        color: before.fallback.color,
      });
      expect((await targetIn(vein._id, 'veinwood')).drafts).toEqual(before.drafts);
    });

    it('places two portals with no instance topology, connects none, and reports each readiness level', async () => {
      const run = await runOf(vein._id);
      const draft = await getDraft(all(), vein._id);
      expect(draft.missing).toEqual([]);
      expect(draft.entities.filter(({ entityType }) => entityType === 'static')).toHaveLength(1);
      expect(draft.entities.filter(({ entityType }) => entityType === 'portal')).toEqual([
        expect.objectContaining({ objectLayerItemIds: ['vein-gate'], dimX: 2, dimY: 2 }),
        expect.objectContaining({ objectLayerItemIds: ['vein-gate'], dimX: 2, dimY: 2 }),
      ]);
      expect(stepOf(run, 'place:portals')).toMatchObject({
        status: 'done',
        output: { portals: { placed: 2, minimum: 2 }, counts: [{ key: 'portal|vein-gate', count: 1, placed: 2 }] },
      });
      expect(await all().CyberiaInstance.find({}, { code: 1 }).lean()).toEqual([
        expect.objectContaining({ code: 'moss-world' }),
      ]);
      const stored = await all().CyberiaProceduralPopulation.findById(vein._id).lean();
      expect(stored.instanceDrafts).toEqual([]);
      const levels = Object.fromEntries(run.summary.levels.map(({ id, ...level }) => [id, level]));
      expect(levels.content).toEqual({ met: true, warnings: 0, detail: '3 of 3 items ready · 1 fallback render' });
      expect(levels.placement).toMatchObject({
        met: true,
        detail: '2 portals, at least 2 · floor, bounds and routes hold',
      });
      expect(levels.runtime).toMatchObject({ met: true, warnings: 1 });
      expect(run.summary).toMatchObject({ label: 'Ready · With warnings', outcome: 'ready' });
    });

    it('publishes with its fallback: no approval to give', async () => {
      expect((await problemsOf(vein._id)).join(' ')).not.toMatch(/fallback|veinwood/);
      const view = await requestPublication({
        models: all(),
        id: vein._id,
        actor: MODERATOR,
        revision: await revisionOf(vein._id),
      });
      expect(view.publication).toMatchObject({ status: 'queued' });
      const audit = await all().CyberiaProceduralAudit.find({ populationId: vein._id, itemId: 'veinwood' }).lean();
      expect(audit.map(({ action }) => action)).toContain('target.fallback_prepared');
    });
  });

  describe('a map a saga defines and the database lacks', () => {
    it('drafts the new map document, runs every step on that draft, and passes its audit before any map is stored', async () => {
      const field = await createPopulation({
        models: all(),
        request: { mapCode: 'saga-field', seed: { mode: 'fixed', value: 41 } },
        actor: MODERATOR,
        drafts: { map: { code: 'saga-field', name: 'Saga Field', ...GRID }, items: {} },
      });
      expect(field.context.map).toMatchObject({ code: 'saga-field', revision: 1, draft: true });
      await start(field._id);
      const run = await until(field._id, ['ready_for_review', 'waiting_for_human', 'failed']);
      expect(run.status).toBe('ready_for_review');
      expect(stepOf(run, 'audit')).toMatchObject({ status: 'done', output: { ready: true, problems: 0 } });
      expect(run.summary.outcome).toBe('ready');
      const draft = await getDraft(all(), field._id);
      expect(draft).toMatchObject({ mapRevision: 1, baseRevision: 1 });
      expect(draft.entities.filter(({ entityType }) => entityType === 'portal')).toHaveLength(2);
      expect(await all().CyberiaMap.exists({ code: 'saga-field' })).toBeNull();
      expect(await rejection(validatePublication({ models: all(), id: field._id, options: host }))).toMatchObject({
        status: 404,
        message: 'Map saga-field not found',
      });
    });
  });

  describe('map reconciliation', () => {
    it('rebinds the two human portals to the gate its composition asks for, and retires the gates an earlier run added', async () => {
      const gates = await create('gates-field');
      const extra = [
        { entityType: 'portal', objectLayerItemIds: ['field-gate'], initCellX: 8, initCellY: 6, dimX: 2, dimY: 2 },
        { entityType: 'portal', objectLayerItemIds: ['field-gate'], initCellX: 12, initCellY: 12, dimX: 2, dimY: 2 },
      ];
      const { revision, baseRevision, grid } = await getDraft(all(), gates._id);
      await saveDraft({
        models: all(),
        id: gates._id,
        body: { grid, entities: [...OLD_GATES, ...extra], revision, baseRevision },
        actor: AUTO_RUN_ACTOR,
      });
      await all().CyberiaProceduralAudit.create({
        action: 'placement.completed',
        actor: AUTO_RUN_ACTOR,
        populationId: gates._id,
        runId: 'an-earlier-run',
        sequence: 1,
        detail: {
          cells: extra.map(({ initCellX, initCellY }) => ({
            key: 'portal|field-gate',
            cellX: initCellX,
            cellY: initCellY,
          })),
        },
      });
      await start(gates._id);
      const run = await until(gates._id, ['ready_for_review', 'waiting_for_human']);
      expect(run.status).toBe('ready_for_review');
      const portals = (await getDraft(all(), gates._id)).entities.filter(({ entityType }) => entityType === 'portal');
      expect(portals).toEqual(
        OLD_GATES.map((gate) => expect.objectContaining({ ...gate, objectLayerItemIds: ['field-gate'] })),
      );
      const { output } = stepOf(run, 'reconcile');
      expect(output.provenance).toMatchObject({ stored: 2, generated: 2 });
      expect(output.changes.map(({ outcome, provenance, review }) => [outcome, provenance, review])).toEqual([
        ['rebound', 'stored', true],
        ['rebound', 'stored', true],
        ['removed_obsolete_draft', 'generated', false],
        ['removed_obsolete_draft', 'generated', false],
      ]);
      expect(stepOf(run, 'place:portals').output.placed).toBe(0);
      expect(reconciliationOf(run.steps)).toMatchObject({ rebound: 2, removed: 2, created: 1, structural: true });
      expect(run.summary.outcome).toBe('ready');
      const stored = () => all().CyberiaProceduralPopulation.findById(gates._id).lean();
      expect(isRunCurrent(await stored())).toBe(true);
      const draft = await getDraft(all(), gates._id);
      await saveDraft({
        models: all(),
        id: gates._id,
        body: {
          grid: draft.grid,
          entities: draft.entities,
          revision: draft.revision,
          baseRevision: draft.baseRevision,
        },
        actor: MODERATOR,
      });
      expect(isRunCurrent(await stored())).toBe(false);
    });

    it('grows the grid until 40 obstacles fit, and keeps every coordinate', async () => {
      const field = await create('rocky-field');
      await start(field._id);
      const run = await until(field._id, ['ready_for_review', 'waiting_for_human']);
      expect(run.status).toBe('ready_for_review');
      const draft = await getDraft(all(), field._id);
      expect(draft.grid.gridX * draft.grid.gridY).toBeGreaterThan(GRID.gridX * GRID.gridY);
      expect(draft.grid).toMatchObject({ cellWidth: GRID.cellWidth, cellHeight: GRID.cellHeight });
      expect(draft.entities.filter(({ entityType }) => entityType === 'obstacle')).toHaveLength(40);
      expect(floorCoverage(draft.grid, draft.entities).every(Boolean)).toBe(true);
      expect(stepOf(run, 'reconcile').output).toMatchObject({
        grid: {
          from: { gridX: GRID.gridX, gridY: GRID.gridY },
          to: { gridX: draft.grid.gridX, gridY: draft.grid.gridY },
        },
        capacity: { fits: true },
      });
      const actions = await actionsOf(field._id);
      expect(actions).toEqual(expect.arrayContaining(['map.resized', 'placement.reconciled']));
      expect(actions).not.toContain('placement.shortfall');
      expect(run.summary.levels.find(({ id }) => id === 'composition')).toMatchObject({ met: true, warnings: 0 });
    });

    it('grows the grid until 40 NPCs fit, so the critical pass needs no human', async () => {
      const field = await create('crowd-field');
      await start(field._id);
      const run = await until(field._id, ['ready_for_review', 'waiting_for_human']);
      expect(run.status).toBe('ready_for_review');
      const draft = await getDraft(all(), field._id);
      expect(draft.entities.filter(({ entityType }) => entityType === 'bot')).toHaveLength(40);
      expect(run.summary.levels.find(({ id }) => id === 'placement').met).toBe(true);
    });

    it('asks a human for a placement no cell holds inside the size limit, never skips the step, and goes on once the moderator fixes it', async () => {
      const field = await create('giant-field');
      const giant = {
        entityType: 'bot',
        objectLayerItemIds: ['violet-skin'],
        initCellX: 0,
        initCellY: 0,
        dimX: 300,
        dimY: 4,
      };
      const { revision, baseRevision, grid } = await getDraft(all(), field._id);
      await saveDraft({
        models: all(),
        id: field._id,
        body: { grid, entities: [giant], revision, baseRevision },
        actor: MODERATOR,
      });
      await start(field._id);
      const run = await until(field._id, ['ready_for_review', 'waiting_for_human']);
      expect(run.waiting).toEqual({
        stepId: 'reconcile',
        reason: expect.stringContaining('no free cell holds it inside 256 × 256'),
      });
      expect(stepOf(run, 'reconcile').required).toBe(true);
      const held = await getDraft(all(), field._id);
      expect(held.grid).toEqual(grid);
      expect(
        await rejection(resumeAutoRun({ models: all(), id: field._id, actor: MODERATOR, body: { skip: true } })),
      ).toMatchObject({
        status: 409,
        message: 'Reconcile existing placements holds a mandatory map requirement: fix it, then resume',
      });
      const moved = { ...giant, dimX: 2, dimY: 2 };
      await saveDraft({
        models: all(),
        id: field._id,
        body: { grid, entities: [moved], revision: held.revision, baseRevision: held.baseRevision },
        actor: MODERATOR,
      });
      await resumeAutoRun({ models: all(), id: field._id, actor: MODERATOR });
      const reviewed = await until(field._id, ['ready_for_review']);
      expect(reviewed.summary.levels.find(({ id }) => id === 'placement').met).toBe(true);
      expect((await getDraft(all(), field._id)).entities).toContainEqual(expect.objectContaining(moved));
    });
  });
});
