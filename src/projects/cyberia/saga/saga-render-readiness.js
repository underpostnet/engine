/**
 * The render state of each item a saga names: one contract for the completeness report, the visual
 * gate, the candidate readiness and the final review. The live catalog gives the active render; the
 * procedural run of the revision gives the candidates: the renders it approved or drew as a primitive
 * fallback, and the artwork of each map population whose current draft the run holds
 * ({@link currentDraft}). A candidate counts only after its stored definition passes the render
 * contract for its item ({@link storedRenderProblems}). A candidate of another revision, or of a
 * population the run no longer holds, is stale. A population that ran proves no render on its own.
 * The catalog binds one definition per item, so a current map population that places an item with
 * another definition than its candidate makes that candidate invalid.
 *
 * @module src/projects/cyberia/saga/saga-render-readiness.js
 * @namespace CyberiaSagaRenderReadiness
 */
import { storedRenderProblems } from '../catalog/object-layer-catalog.js';
import { isRunCurrent } from '../procedural/population/auto-run.js';
import { READY_STATES, populationStatus, targetsOf } from '../procedural/population/population.js';

/**
 * The render states of an item.
 * @constant {Readonly<Object<string,string>>}
 * @memberof CyberiaSagaRenderReadiness
 */
export const RENDER_STATES = Object.freeze({
  active: 'Active render',
  candidate: 'Valid render candidate',
  fallback: 'Valid fallback render',
  missing: 'Missing',
  invalid: 'Invalid',
  stale: 'Stale',
  'not-required': 'Not required',
});

/**
 * The map population whose draft a visual output of the procedural run names, while it still counts:
 * open, its run current and ready. Else null: an older, cancelled or blocked draft never stands for the map.
 * @param {Object|undefined} output - The output of a `visual` step.
 * @param {Object[]} populations - Lean populations, with `draft` and `autoRun`.
 * @returns {Object|null}
 * @memberof CyberiaSagaRenderReadiness
 */
export const currentDraft = (output, populations) => {
  const population = output?.state === 'draft' && populations.find(({ _id }) => String(_id) === output.populationId);
  return population &&
    populationStatus(population) === 'open' &&
    isRunCurrent(population) &&
    population.autoRun.summary.outcome === 'ready'
    ? population
    : null;
};

/** The render candidate state a step of the renders gives an item, by its state there. */
const RENDER_CANDIDATES = Object.freeze({ approved: 'candidate', fallback: 'fallback' });

/** The item generation statuses of an approved candidate. */
const APPROVED = Object.freeze(['approved', 'promoted']);

/**
 * The render candidate of each item the procedural run gives one, before its contract check: its cid,
 * its state and the run record it comes from. A render of an item generation reads its candidate as the
 * generation holds it now: an approved candidate replaces a fallback render, and a render whose
 * approval was taken back is no candidate. A fallback render names the strategy that drew it.
 * @param {Object} models - {@link populationModels}.
 * @param {Object|null} run - The procedural run of the workflow.
 * @param {number} revision - The revision the report reads.
 * @returns {Promise<Map<string,{state:string,cid:string,from:Object,stale:boolean,conflicts:Object[],strategy?:string}>>}
 *   `conflicts` names each current map population that places the item with another definition.
 * @memberof CyberiaSagaRenderReadiness
 */
export async function renderCandidates(models, run, revision) {
  const candidates = new Map();
  if (!run) return candidates;
  const stale = run.basis.revision !== revision;
  for (const entry of run.steps.find(({ kind }) => kind === 'renders')?.output?.items ?? []) {
    if (!RENDER_CANDIDATES[entry.state]) continue;
    const item =
      entry.jobId &&
      (await models.CyberiaProceduralJobItem.findOne(
        entry.candidateId
          ? { _id: entry.candidateId }
          : { jobId: entry.jobId, targetItemId: entry.itemId, status: { $in: APPROVED } },
        { status: 1, candidateCid: 1 },
      ).lean());
    const approved = APPROVED.includes(item?.status);
    if (entry.state === 'approved' && !approved) continue;
    candidates.set(entry.itemId, {
      state: approved ? RENDER_CANDIDATES.approved : RENDER_CANDIDATES[entry.state],
      cid: item?.candidateCid ?? entry.cid,
      stale,
      from: { jobId: entry.jobId ?? '' },
      conflicts: [],
      ...(!approved && entry.state === 'fallback' && { strategy: entry.source }),
    });
  }
  const visual = run.steps.filter(({ kind, output }) => kind === 'visual' && output?.populationId);
  const populations = await models.CyberiaProceduralPopulation.find({
    _id: { $in: visual.map(({ output }) => output.populationId) },
  }).lean();
  for (const { subject, output } of visual) {
    const population = populations.find(({ _id }) => String(_id) === output.populationId);
    if (!population) continue;
    const current = !stale && Boolean(currentDraft(output, populations));
    for (const { itemId, state, artwork, fallback } of await targetsOf(models, population)) {
      if (!READY_STATES.includes(state) || !artwork.cid) continue;
      const known = candidates.get(itemId);
      if (!known || (known.stale && current))
        candidates.set(itemId, {
          state: artwork.source === 'fallback' ? 'fallback' : 'candidate',
          ...(artwork.source === 'fallback' && { strategy: fallback.strategy ?? 'primitive-fallback' }),
          cid: artwork.cid,
          stale: !current,
          from: {
            populationId: output.populationId,
            mapCode: subject,
            draftRevision: output.target?.draftRevision ?? 0,
          },
          conflicts: [],
        });
      else if (current && !known.stale && known.cid !== artwork.cid)
        known.conflicts.push({ mapCode: subject, cid: artwork.cid });
    }
  }
  return candidates;
}

/**
 * The render state of one item: its active render, else its candidate checked against the render
 * contract, else missing. An item no gameplay path uses needs no render.
 * @param {Object} models - {@link populationModels}.
 * @param {Object} params
 * @param {string} params.itemId
 * @param {string} params.problem - Its binding problem ({@link bindingProblems}): '' for an active render.
 * @param {string} params.bound - The cid the catalog binds it to, '' when none.
 * @param {Object|undefined} params.candidate - {@link renderCandidates}.
 * @param {boolean} params.required - Whether a gameplay path uses it.
 * @returns {Promise<{state:string, reason:string, cid:string, from:Object|null, strategy?:string}>} A
 *   fallback render names its `strategy`, a key of `RENDER_STRATEGIES`.
 * @memberof CyberiaSagaRenderReadiness
 */
export async function renderState(models, { itemId, problem, bound, candidate, required }) {
  const result = (state, reason, fields = {}) => ({ state, reason, cid: '', from: null, ...fields });
  if (!problem) return result('active', 'Active render — bound, rendered and in its atlas', { cid: bound });
  if (!required) return result('not-required', 'Not required — no gameplay path uses it, so it needs no render');
  if (!candidate)
    return result(
      'missing',
      problem === 'no-atlas'
        ? 'Missing atlas — its active render has no atlas on this host: rebuild it'
        : 'Missing required world render — no active or valid candidate render',
    );
  const fields = { cid: candidate.cid, from: candidate.from };
  if (candidate.stale) return result('stale', 'Render candidate belongs to an outdated source revision', fields);
  const [conflict] = candidate.conflicts;
  if (conflict)
    return result(
      'invalid',
      `Map ${conflict.mapCode} places revision ${conflict.cid}, not the render candidate ${candidate.cid}: the catalog binds one definition per item. Run the Procedural Auto Run again`,
      fields,
    );
  const { problems } = await storedRenderProblems(models, { cid: candidate.cid, itemId });
  if (problems.some((entry) => entry.startsWith('its item id is')))
    return result('invalid', 'Render candidate exists but is not bound to this item/revision', fields);
  if (problems.length > 0)
    return result(
      'invalid',
      `Render candidate ${candidate.cid} fails its render contract: ${problems.join('; ')}`,
      fields,
    );
  return candidate.state === 'fallback'
    ? result('fallback', 'Valid fallback render — a quality warning: the publication binds it', {
        ...fields,
        strategy: candidate.strategy,
      })
    : result('candidate', 'Valid candidate — pending publication', fields);
}
