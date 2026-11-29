/**
 * The plan of an automatic map population run, and the policy that decides what the run does with
 * each item. Pure: the same items, results and placement passes give the same steps and decisions.
 *
 * The policy keeps valid artwork, then takes the first path that gives the item a render: a result
 * its generation left to use, a new generation under its resolution, a Genesis Template rebuild, then
 * its fallback render, which makes the item ready: a mutation of a live definition of its item type
 * when the live content holds one ({@link mutationReferences}), else the primitive fallback. An item a
 * moderator chose to author by hand takes no template: its fallback render is the start of that work. A
 * human decides only a binding that moved, or an item no fallback draws (the run finds that when it
 * draws it).
 *
 * | item state                                          | decision                       | phase    |
 * | --------------------------------------------------- | ------------------------------ | -------- |
 * | kept, authored, selected, published (with a render) | `reuse`                        | resolve  |
 * | conflict                                            | `human`                        | resolve  |
 * | generating                                          | `await`                        | generate |
 * | choose (a valid result of its resolution)           | `select`                       | resolve  |
 * | failed (a retry can pass)                           | `retry`                        | generate |
 * | any other, with generations left                    | `generate` (render, template)  | generate |
 * | any other, with live references of its type         | `mutate`                       | generate |
 * | any other                                           | `fallback`                     | generate |
 *
 * @module src/projects/cyberia/procedural/population/auto-run-planner.js
 * @namespace CyberiaAutoRunPlanner
 */
import { createHash } from 'node:crypto';
import canonicalize from 'canonicalize';
import { mutationReferences } from '../fallback.js';
import { PLACEMENT_PASSES, PLANNER_VERSION, PORTAL_MINIMUM } from './placement-planner.js';
import { STAGES } from './stages.js';

/**
 * The version of the item policy: a run records it, and a change of the policy is a new version.
 * @constant {number}
 * @memberof CyberiaAutoRunPlanner
 */
export const POLICY_VERSION = 4;

/**
 * The generations a run starts for one item, across its plans, before it takes its fallback render.
 * @constant {number}
 * @memberof CyberiaAutoRunPlanner
 */
export const MAX_GENERATIONS = 3;

/** The phase of each decision. */
const PHASE_OF = Object.freeze({
  reuse: 'resolve',
  select: 'resolve',
  human: 'resolve',
  await: 'generate',
  generate: 'generate',
  retry: 'generate',
  mutate: 'generate',
  fallback: 'generate',
});

const REUSED = Object.freeze({
  kept: 'It keeps the artwork it runs now',
  authored: 'It uses its authored definition',
  selected: 'It uses its selected result',
  published: 'Its artwork is published',
});

const GENERATES = Object.freeze({
  render: 'generates a variation of its current artwork',
  template: 'rebuilds it from its Genesis Template',
});

const decide = (action, reason, extra = {}) => ({ action, reason, phase: PHASE_OF[action], ...extra });

/** Why an item needs new artwork, for the reason of a fallback render. */
function needOf({ state, resolution }, own, generations) {
  if (state === 'author') return 'It waits for hand authoring';
  if (REUSED[state]) return 'Its definition has no render';
  if (generations >= MAX_GENERATIONS) return `It failed ${MAX_GENERATIONS} generations in this run`;
  if (GENERATES[resolution])
    return `It cannot generate under ${resolution}: ${own?.reason || 'the item type offers no such start'}`;
  return 'No generator and no Genesis Template draws it';
}

/**
 * What a run does with one item now.
 * @param {Object} target - A target as the population view answers it: `state`, `artwork`,
 *   `resolution`, `resolutions` and `chosen`.
 * @param {Object} [context]
 * @param {Object[]} [context.results] - Its results ({@link targetResults}), newest first: read for `choose` and `failed`.
 * @param {number} [context.generations] - The generations the run started for it.
 * @param {Object[]} [context.references] - The live references of its item type ({@link referencePools}).
 * @returns {{action:string,reason:string,phase:string,resolution?:string,entryId?:string,jobId?:string,cid?:string}}
 *   `resolution` is the start a generation runs under.
 * @memberof CyberiaAutoRunPlanner
 */
export function itemDecision(target, { results = [], generations = 0, references = [] } = {}) {
  const { itemId, state, artwork, resolution, resolutions } = target;
  const offered = (id) => resolutions.find((entry) => entry.id === id);
  if (state === 'conflict')
    return decide('human', `${itemId} was bound again after it was kept: keep it again or choose new artwork`);
  if (state === 'generating') return decide('await', 'Its generation runs', { resolution });
  if (REUSED[state] && artwork.cid) return decide('reuse', REUSED[state]);
  const generated = results.filter(({ jobId, source }) => jobId && source === resolution);
  if (state === 'choose') {
    const usable = generated.find(({ actions }) => actions.find(({ id }) => id === 'use')?.available);
    if (usable)
      return decide('select', 'It uses its newest valid result', {
        resolution,
        entryId: usable.entryId,
        jobId: usable.jobId,
        cid: usable.cid,
      });
  }
  const left = generations < MAX_GENERATIONS;
  if (state === 'failed' && left) {
    const failed = generated.find(({ state: entry }) => entry === 'failed');
    if (failed?.actions.find(({ id }) => id === 'retry')?.available)
      return decide('retry', 'Its newest result failed on a step a second run can pass', {
        resolution,
        entryId: failed.entryId,
        jobId: failed.jobId,
      });
  }
  if (left && GENERATES[resolution] && offered(resolution)?.available)
    return decide('generate', `It ${GENERATES[resolution]}`, { resolution });
  const authoring = resolution === 'author' && Boolean(target.chosen);
  if (left && !authoring && offered('template')?.available)
    return decide('generate', `It ${GENERATES.template}: its artwork has no render`, { resolution: 'template' });
  const need = needOf(target, offered(resolution), generations);
  const mutable = mutationReferences(references, itemId);
  if (mutable.length > 0)
    return decide(
      'mutate',
      `${need}: a mutation of a live ${target.itemType} definition gives it a valid render (${mutable.length} ${mutable.length === 1 ? 'reference' : 'references'})`,
    );
  return decide('fallback', `${need}: the primitive fallback gives it a valid render`);
}

/** The order of the items: by stage, then by item id. */
const stageOrder = Object.fromEntries(STAGES.map(({ id, order }) => [id, order]));
const byStage = (left, right) =>
  stageOrder[left.stage] - stageOrder[right.stage] ||
  (left.itemId < right.itemId ? -1 : left.itemId > right.itemId ? 1 : 0);

const SOURCE = Object.freeze({
  foundation: 'the foundation composition names it',
  placement: 'the map places it',
  manual: 'a moderator added it',
});

/**
 * The steps of a run, in order, each with its phase, what it does and why the map needs it: the
 * analysis, the artwork of each item, the entity-type defaults, the reconciliation of the placements
 * the draft holds, the Map Fill, each placement pass, the composition validation and the runtime audit.
 * A step that holds a mandatory map requirement is `required`: a moderator fixes it, never skips it.
 * Those are the reconciliation, the Map Fill, each critical placement pass and the validation.
 * @param {Object} params
 * @param {Object[]} params.targets - The targets with their decision (`decision`).
 * @param {Object<string,number>} params.missing - Entity type → entities the composition still misses.
 * @returns {Object[]} Steps: `{ id, phase, kind, itemId, title, reason, decision }`.
 * @memberof CyberiaAutoRunPlanner
 */
export function planSteps({ targets, missing }) {
  const step = (id, phase, kind, title, reason, extra = {}) => ({
    id,
    phase,
    kind,
    itemId: '',
    title,
    reason,
    decision: null,
    required: false,
    ...extra,
  });
  const needed = (pass) => pass.entityTypes.reduce((sum, type) => sum + (missing[type] ?? 0), 0);
  return [
    step(
      'analyze',
      'analyze',
      'analyze',
      'Analyze map requirements',
      'The run reads the map, its items, defaults, composition and topology once, and plans from them',
    ),
    ...[...targets].sort(byStage).map(({ itemId, sources, decision }) =>
      step(
        `artwork:${itemId}`,
        decision.phase,
        'artwork',
        `Artwork of ${itemId}`,
        `Every item the map needs draws: ${sources.map((source) => SOURCE[source]).join(', ')}`,
        {
          itemId,
          decision: { action: decision.action, reason: decision.reason, resolution: decision.resolution ?? '' },
        },
      ),
    ),
    step(
      'defaults',
      'defaults',
      'defaults',
      'Entity-type defaults',
      'Each placed entity with a behavior runs the default that names its items',
    ),
    step(
      'reconcile',
      'reconcile',
      'reconcile',
      'Reconcile existing placements',
      'The run reuses, rebinds and repairs what the draft holds, and sizes the grid, before it adds anything',
      { required: true },
    ),
    step(
      'fill',
      'fill',
      'fill',
      'Fill the map floor',
      'Map Fill is the first map operation: every cell takes a floor before any entity',
      { required: true },
    ),
    ...PLACEMENT_PASSES.map((pass) =>
      step(
        `place:${pass.id}`,
        'place',
        'place',
        pass.name,
        [
          ...(pass.id === 'portals'
            ? [`Every map holds at least ${PORTAL_MINIMUM} portals: an instance connects them later`]
            : []),
          needed(pass) > 0
            ? `The foundation composition still asks for ${needed(pass)} of these entities`
            : 'The run checks that the composition asks for no more of these entities',
        ].join('. '),
        { required: pass.critical },
      ),
    ),
    step(
      'validate',
      'validate',
      'validate',
      'Validate map composition',
      'Coverage, bounds, overlaps, counts, anchors and routes of the draft',
      { required: true },
    ),
    step(
      'audit',
      'audit',
      'audit',
      'Audit runtime readiness',
      'What the publication would check, the defaults and where the map runs',
    ),
  ];
}

/**
 * The fingerprint of a plan: SHA-256 of the versions, the seed, the revisions it starts from and each
 * step with its decision.
 * @param {Object} params
 * @param {number} params.seed
 * @param {Object} params.basis - `{ populationRevision, draftRevision, mapRevision }`.
 * @param {Object[]} params.steps
 * @returns {string}
 * @memberof CyberiaAutoRunPlanner
 */
export const planFingerprint = ({ seed, basis, steps }) =>
  createHash('sha256')
    .update(
      canonicalize({
        plannerVersion: PLANNER_VERSION,
        policyVersion: POLICY_VERSION,
        seed,
        basis,
        steps: steps.map(({ id, decision }) => [id, decision?.action ?? '', decision?.resolution ?? '']),
      }),
    )
    .digest('hex');
