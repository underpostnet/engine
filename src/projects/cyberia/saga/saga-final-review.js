/**
 * The Final Review of a saga workflow: one model of what the publication of the approved candidate
 * writes, read from the completeness report and the publication impact of the same read. Its summary
 * and its details come from that read. It blocks on a live dependency of the workflow that changed
 * (the workflow is then stale), each blocking finding of the candidate (a render of the release that
 * fails the render contract is one), a procedural candidate that changed after its approval, a map
 * population the publication check of the Procedural Engine refuses, and an approved topology that no
 * longer holds on the live state. Warnings never block. One approval covers every change the review
 * shows, the structural changes of shared maps included. It binds the approved revision, the procedural
 * run and snapshot, the topology candidate, the review, impact and publication plan digests
 * (`saga-publication-plan.js`), the baseline of the workflow, and the provider cells, shared maps and
 * listed world the publication applies ({@link finalReviewApproved}). The approval never changes: a
 * reset of the workflow is the one way to change it. A read that finds an approval that no longer holds
 * before the publication writes makes the workflow stale; once the publication wrote, the approval is
 * the plan it applies.
 *
 * @module src/projects/cyberia/saga/saga-final-review.js
 * @namespace CyberiaSagaFinalReview
 */
import { createHash } from 'node:crypto';
import canonicalize from 'canonicalize';
import { SAGA_RUN_FIELDS } from '../../../api/cyberia-saga-workflow/cyberia-saga-workflow.model.js';
import { AUTO_RUN_HOLDS } from '../../../client/components/cyberia/SharedDefaultsCyberia.js';
import { candidateReadiness, plural } from './saga-auto-run-planner.js';
import { publicationImpact } from './saga-impact.js';
import { assertCurrent, markStale, refreshStale } from './saga-dependencies.js';
import { populationBlockers } from './saga-procedural-review.js';
import { publicationPlan } from './saga-publication-plan.js';
import { candidateReport } from './saga-report.js';
import { sameCell } from './saga-sync.js';
import {
  assertOpen,
  finalReviewApproved,
  historyEntry,
  proceduralSnapshot,
  publicationState,
  staleMessage,
  topologyApproved,
} from './saga-workflow.js';

const httpError = (status, message) => Object.assign(new Error(message), { status, expected: true });
const cellText = ({ mapCode, cellX, cellY }) => `${mapCode} (${cellX}, ${cellY})`;
const short = (digest) =>
  String(digest ?? '')
    .replace(/^sha256:/, '')
    .slice(0, 12);

/** The fields of a workflow the review leaves out: packages, generations, history and run events. */
const REVIEW_PROJECTION = Object.freeze({
  'candidates.package': 0,
  'candidates.drafts': 0,
  generations: 0,
  history: 0,
  ...Object.fromEntries(Object.values(SAGA_RUN_FIELDS).map((field) => [`${field}.events`, 0])),
});

/** The saga families each part of the publication writes. */
const CONTENT_FAMILIES = Object.freeze(['objectLayers', 'entityTypeDefaults', 'skills', 'maps', 'economies']);
const BINDING_FAMILIES = Object.freeze(['quests', 'actions', 'dialogues']);

/**
 * The digest of a publication impact: everything it writes and reaches, without the live game servers
 * and without the import effects, which the review digest covers.
 * @param {Object} impact - {@link publicationImpact}.
 * @returns {string}
 * @memberof CyberiaSagaFinalReview
 */
export const impactDigest = ({ servers, effects, ...plan }) =>
  `sha256:${createHash('sha256')
    .update(canonicalize(JSON.parse(JSON.stringify(plan))))
    .digest('hex')}`;

/** The provider links of a procedural run. */
const linksOf = (procedural) => procedural.steps.find(({ kind }) => kind === 'providers')?.output?.links ?? [];

/** The maps of a procedural run that another owner shares and whose population changes their structure. */
const sharedMapsOf = (procedural) =>
  procedural.steps
    .filter(({ kind, output }) => kind === 'visual' && output?.owners?.length > 0 && output.reconciliation?.structural)
    .map(({ subject, output }) => ({ code: subject, owners: output.owners }));

/**
 * The provider cell of each quest and action of a procedural run: the cell the moderator chose, else
 * the one the run proposed. A cell that is not a provider cell of its link is refused.
 * @param {Object} procedural - The procedural run.
 * @param {Object[]} [chosen] - `{ kind, code, mapCode, cellX, cellY }` the moderator chose.
 * @returns {Object[]}
 * @throws {Error} 409 for an unknown link or a cell it does not offer.
 * @memberof CyberiaSagaFinalReview
 */
export function reviewedProviders(procedural, chosen = []) {
  const links = linksOf(procedural);
  const unknown = chosen.find(({ kind, code }) => !links.some((link) => link.kind === kind && link.code === code));
  if (unknown) throw httpError(409, `The Final Review shows no ${unknown.kind} ${unknown.code}: read it again`);
  return links.map((link) => {
    const cell = chosen.find(({ kind, code }) => kind === link.kind && code === link.code) ?? link.chosen;
    if (!cell || !link.candidates.some((candidate) => sameCell(candidate, cell)))
      throw httpError(
        409,
        `${link.kind} ${link.code}: ${cell ? cellText(cell) : 'no cell'} is not a provider cell the Final Review shows`,
      );
    return { kind: link.kind, code: link.code, mapCode: cell.mapCode, cellX: cell.cellX, cellY: cell.cellY };
  });
}

/** The workflow with what the review reads, once its topology is approved. */
async function reviewWorkflow({ CyberiaSagaWorkflow }, id) {
  const workflow = await CyberiaSagaWorkflow.findById(id, REVIEW_PROJECTION)
    .lean()
    .catch(() => null);
  if (!workflow) throw httpError(404, `Saga workflow ${id} not found`);
  if (!topologyApproved(workflow))
    throw httpError(409, 'Approve the world topology first: the Final Review covers the approved topology');
  return workflow;
}

/** The sum of what a publication writes of some saga families. */
const written = (families, names) =>
  names.reduce((sum, name) => sum + (families[name] ? families[name].inserted + families[name].rebound : 0), 0);

/**
 * The summary of a Final Review: its blocking findings, the counts a moderator decides on, each part of
 * the publication, the readiness of each earlier stage at its exact approval, and the decisions the
 * publication applies. Once the publication wrote, the live state holds its own writes: the summary
 * then names no blocker, and the publication shows what holds it.
 */
function summaryOf({ workflow, report, impact, readiness, populations, stale, applied }) {
  const procedural = workflow.proceduralRun;
  const snapshot = proceduralSnapshot(procedural);
  const current = readiness.status === 'ready' && readiness.snapshot === snapshot;
  const topologyReady = impact.topology.status === 'ready';
  const { saga } = impact;
  const drafts = report.world.drafts.filter(({ op }) => op !== 'none');
  const universes = impact.universes.filter(({ changed }) => changed);
  const worlds = impact.instances.filter(({ topology }) => topology?.changed);
  const validated = workflow.validation?.digest === workflow.approval.digest && workflow.validation.ok;
  const blockers = applied
    ? []
    : [
        ...(stale ? [staleMessage(stale)] : []),
        ...readiness.blockers.map(({ message }) => message),
        ...(readiness.status === 'ready' && !current
          ? ['The candidate changed after the procedural approval: reset the workflow']
          : []),
        ...populations.map(({ message }) => message),
        ...(topologyReady ? [] : [`The approved world topology no longer holds: ${impact.topology.label}`]),
      ];
  return {
    blockers,
    counts: {
      blocking: applied ? 0 : readiness.counts.error + blockers.length - readiness.blockers.length,
      warnings: readiness.counts.warning,
      fallbacks: saga.fallbacks,
      maps: impact.maps.filter(({ publishes }) => publishes).length,
      worlds: impact.instances.length,
      universes: universes.length,
      external: drafts.length,
    },
    includes: [
      {
        id: 'content',
        label: 'Saga content and shared dependencies',
        detail: plural(written(saga.families, CONTENT_FAMILIES), 'document') + ' to write',
      },
      {
        id: 'procedural',
        label: 'Procedural maps, populations, item renders and catalog bindings',
        detail: `${plural(saga.populations, 'map population')} · ${plural(saga.renders, 'render')} · ${plural(saga.fallbacks, 'fallback render')} · ${plural(impact.bindings.length, 'catalog binding')}`,
      },
      {
        id: 'bindings',
        label: 'Quest, action, provider and dialogue bindings',
        detail: `${plural(written(saga.families, BINDING_FAMILIES), 'document')} · ${plural(saga.providers, 'provider')}`,
      },
      {
        id: 'world',
        label: 'World and economy configuration',
        detail:
          drafts.length > 0
            ? drafts.map(({ domain, code, op }) => `${domain} ${code} (${op})`).join(' · ')
            : 'No change',
      },
      {
        id: 'topology',
        label: 'World topology and Universe membership',
        detail: `${plural(worlds.length, 'world')} · ${plural(universes.length, 'universe')} change`,
      },
    ],
    stages: [
      {
        id: 'metadata',
        label: 'Metadata',
        ready: validated,
        detail: `Revision ${workflow.approval.revision} ${validated ? 'is valid' : 'is not validated'} · ${short(workflow.approval.digest)}`,
      },
      {
        id: 'procedural',
        label: 'Procedural',
        ready: current,
        detail: `Run ${procedural.id.slice(0, 8)} approved · snapshot ${short(snapshot)}${current ? '' : ' · changed since'}`,
      },
      {
        id: 'topology',
        label: 'World topology',
        ready: topologyReady,
        detail: `Candidate ${workflow.topology.revision} approved · ${impact.topology.label}`,
      },
    ],
    decisions: {
      sharedMaps: sharedMapsOf(procedural),
      providers: linksOf(procedural)
        .filter(({ candidates }) => candidates.length > 1)
        .map(({ kind, code, skin, candidates, chosen }) => ({ kind, code, skin, candidates, chosen })),
      listing: { world: saga.world, listed: saga.listed },
    },
  };
}

/** The publication states of a workflow before its publication writes: its approval still reads the live state. */
const UNWRITTEN = Object.freeze(['not-started', 'preparing', 'failed']);

/** Whether the publication of the approved Final Review wrote: the approved plan is then what it applies. */
const appliedOf = (workflow) =>
  finalReviewApproved(workflow) && !UNWRITTEN.includes(publicationState(workflow.publicationRun ?? null));

/**
 * The report, the impact and the summary of a workflow whose topology is approved, with its stale state
 * read now. The map populations are checked as the publication preflight checks them, with what the
 * saga import and the topology write before them, until the publication wrote.
 */
async function reviewOf({ models, workflow, options, check }) {
  const applied = appliedOf(workflow);
  const stale = await refreshStale({ models, workflow, options });
  const { report } = await candidateReport({
    models,
    id: workflow._id,
    revision: workflow.approval.revision,
    options,
    check,
  });
  const impact = await publicationImpact({ models, workflow, options, check });
  const readiness = candidateReadiness(report, workflow.proceduralRun);
  const populations = applied ? [] : await populationBlockers(workflow.proceduralRun, options, true, impact.effects);
  return {
    report,
    impact,
    stale,
    applied,
    summary: summaryOf({ workflow, report, impact, readiness, populations, stale, applied }),
  };
}

/**
 * The publication plan of a workflow with the Final Review choices: those of its approval, else the
 * cells the procedural run proposed and no listed world.
 */
const planOf = (workflow, impact) =>
  publicationPlan({
    workflow,
    world: impact.saga.world,
    review: impact.review,
    providers:
      workflow.reviewApproval?.providers ??
      linksOf(workflow.proceduralRun)
        .filter(({ chosen }) => chosen)
        .map(({ kind, code, chosen: { mapCode, cellX, cellY } }) => ({ kind, code, mapCode, cellX, cellY })),
    list: workflow.reviewApproval?.list ?? [],
  });

/**
 * The one state of a Final Review against the read of now (`FINAL_REVIEW_STATES`): `applied` once
 * the publication of its approval wrote, whatever the live state holds after its writes; `stale` for a
 * stale workflow, an approval an earlier stage no longer holds, or an approval the read no longer gives,
 * with the reason and, for a digest, the approved and current value; `approved`; else `blocked` or
 * `ready` before an approval.
 */
function reviewState(workflow, { summary, impact, stale, applied }) {
  const approval = workflow.reviewApproval;
  if (applied) return { status: 'applied', reason: '' };
  if (stale) return { status: 'stale', reason: staleMessage(stale) };
  const [blocker = ''] = summary.blockers;
  if (!approval) return { status: blocker ? 'blocked' : 'ready', reason: blocker };
  if (!finalReviewApproved(workflow))
    return { status: 'stale', reason: 'An earlier stage changed after the Final Review approval' };
  if (blocker) return { status: 'stale', reason: blocker };
  const digests = [
    ['review', approval.review, impact.review, 'The content the publication writes changed'],
    ['impact', approval.impact, impactDigest(impact), 'What the publication writes or reaches changed'],
    ['plan', approval.plan, planOf(workflow, impact).digest, 'The publication plan is not the plan the approval bound'],
  ];
  const moved = digests.find(([, approved, current]) => approved !== current);
  if (!moved) return { status: 'approved', reason: '' };
  const [name, approved, current, reason] = moved;
  return { status: 'stale', reason, digest: { name, approved, current } };
}

/**
 * The Final Review of a workflow: its summary, the review and impact digests an approval binds, the
 * approval, and the report and impact the details show.
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {string} params.id
 * @param {Object} params.options - The API context.
 * @param {Function} [params.check] - The content check.
 * @returns {Promise<Object>} `summary`, `review`, `impact` (its digest), `approval`, `state` ({@link reviewState}),
 *   `operations`, `report` and `plan` (the impact).
 * @throws {Error} 404 for an unknown workflow; 409 before the topology approval.
 * @memberof CyberiaSagaFinalReview
 */
export async function readFinalReview({ models, id, options, check }) {
  const workflow = await reviewWorkflow(models, id);
  const read = await reviewOf({ models, workflow, options, check });
  const { report, impact, summary } = read;
  const state = reviewState(workflow, read);
  if (state.status === 'stale' && !read.stale && finalReviewApproved(workflow))
    await markStale({
      models,
      workflow,
      changes: [
        {
          key: 'review:approval',
          kind: 'review',
          code: workflow.sagaCode,
          expected: state.digest?.approved ?? workflow.reviewApproval.impact,
          current: state.digest?.current ?? impactDigest(impact),
          message: `The approved Final Review no longer holds: ${state.reason}`,
        },
      ],
    });
  const operations = planOf(workflow, impact);
  return {
    revision: workflow.approval.revision,
    summary,
    review: impact.review,
    impact: impactDigest(impact),
    approval: workflow.reviewApproval ?? null,
    state,
    operations: {
      digest: operations.digest,
      steps: operations.steps.map(({ id: step, title, operation }) => ({ id: step, title, operation })),
    },
    report,
    plan: impact,
  };
}

/**
 * Approves the Final Review `{ review, impact, providers?, list? }`: the digests the moderator read,
 * the provider cells they chose and the world they list. The review is read again now and must give
 * those digests, and no live dependency of the workflow may have changed. The approval records each
 * shared map whose structure the publication changes and the baseline of the workflow. Approving the
 * approved review again with its digests writes nothing; any other approval of it is refused.
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {string} params.id
 * @param {Object} params.body
 * @param {string} params.actor
 * @param {Object} params.options - The API context.
 * @param {Function} [params.check] - The content check.
 * @returns {Promise<Object>} The Final Review approval.
 * @throws {Error} 400 for a malformed body; 409 for a candidate that is not ready, digests that changed,
 *   a cell the review does not show, a world outside the saga, a run that works, an approved review or a
 *   stale workflow.
 * @memberof CyberiaSagaFinalReview
 */
export async function approveFinalReview({ models, id, body = {}, actor, options, check }) {
  const { review, impact, providers = [], list = [] } = body ?? {};
  if (typeof review !== 'string' || typeof impact !== 'string')
    throw httpError(400, 'An approval names the review and impact digests the Final Review showed');
  const isCell = (cell) =>
    ['kind', 'code', 'mapCode'].every((key) => typeof cell?.[key] === 'string') &&
    Number.isInteger(cell.cellX) &&
    Number.isInteger(cell.cellY);
  if (!Array.isArray(providers) || !providers.every(isCell))
    throw httpError(400, 'providers lists the cells the moderator chose: { kind, code, mapCode, cellX, cellY }');
  if (!Array.isArray(list) || !list.every((code) => typeof code === 'string'))
    throw httpError(400, 'list holds world codes');
  const workflow = await reviewWorkflow(models, id);
  if (
    finalReviewApproved(workflow) &&
    workflow.reviewApproval.review === review &&
    workflow.reviewApproval.impact === impact
  )
    return workflow.reviewApproval;
  assertOpen(workflow, 'review');
  if (Object.values(SAGA_RUN_FIELDS).some((field) => AUTO_RUN_HOLDS.includes(workflow[field]?.status)))
    throw httpError(409, 'A run of this workflow works: wait for it to end');
  await assertCurrent({ models, workflow, options });
  const read = await reviewOf({ models, workflow, options, check });
  if (read.summary.blockers.length > 0) throw httpError(409, `Blocked · ${read.summary.blockers[0]}`);
  if (read.impact.review !== review || impactDigest(read.impact) !== impact)
    throw httpError(409, 'The publication changed since you read the Final Review: read it again');
  const world = read.impact.saga.world;
  const outside = list.find((code) => code !== world);
  if (outside) throw httpError(409, `The publication lists only the world of the saga, ${world}, not ${outside}`);
  const procedural = workflow.proceduralRun;
  const cells = reviewedProviders(procedural, providers);
  const listed = [...new Set(list)];
  const approval = {
    revision: workflow.approval.revision,
    digest: workflow.approval.digest,
    proceduralRun: procedural.id,
    snapshot: proceduralSnapshot(procedural),
    topologyRevision: workflow.topology.revision,
    topologyDigest: workflow.topology.digest,
    review,
    impact,
    providers: cells,
    maps: sharedMapsOf(procedural).map(({ code }) => code),
    list: listed,
    plan: publicationPlan({ workflow, world, review, providers: cells, list: listed }).digest,
    dependencies: workflow.dependencies.digest,
    by: actor,
    at: new Date(),
  };
  const { matchedCount } = await models.CyberiaSagaWorkflow.updateOne(
    {
      _id: id,
      'approval.digest': approval.digest,
      'proceduralRun.id': approval.proceduralRun,
      'topology.digest': approval.topologyDigest,
      'reviewApproval.dependencies': { $ne: approval.dependencies },
      stale: null,
    },
    {
      $set: { reviewApproval: approval },
      $push: {
        history: historyEntry(
          'review.approved',
          actor,
          `revision ${approval.revision} · topology ${approval.topologyRevision} · impact ${short(impact)}`,
        ),
      },
    },
  );
  if (matchedCount === 0) throw httpError(409, 'The workflow changed meanwhile: read the Final Review again');
  return approval;
}
