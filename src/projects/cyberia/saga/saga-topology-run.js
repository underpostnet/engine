/**
 * The world topology run of a saga workflow: the candidate worlds and universes of the approved
 * revision, from the maps its procedural run made ready. It writes the topology candidate of the
 * workflow only; no live instance or universe changes before the publication.
 *
 * It starts on the approved revision once its procedural run ended ready and before the topology is
 * approved, and ends when the approval or that procedural run changes. Each world of the scope and the
 * universes get one proposal step; the last step makes the candidate from a fresh read of the source,
 * so the candidate always matches the live state it was checked on. The proposal starts from the
 * current candidate, with every edit of a moderator and the universe it resolved, and adds only what the
 * saga still needs ({@link proposeTopology}). The same source and candidate give the same proposal: a
 * run that finds the candidate it would make writes nothing, and its checks only when they changed. The
 * run asks no moderator: it ends ready for one approval, or blocked on an error. Every step is required:
 * no step is skipped.
 *
 * @module src/projects/cyberia/saga/saga-topology-run.js
 * @namespace CyberiaSagaTopologyRun
 */
import canonicalize from 'canonicalize';
import { AUTO_RUN_HOLDS } from '../../../client/components/cyberia/SharedDefaultsCyberia.js';
import { instanceTopologyDiff, universeTopologyDiff } from '../instance/world-topology.js';
import { SAGA_RUN_ACTOR, finding, outcome, planTopology, plural, topologyReadiness } from './saga-auto-run-planner.js';
import {
  checkTopology,
  decisionLog,
  instanceScope,
  nextEntries,
  proposeTopology,
  sourceFingerprint,
  storeChecks,
  topologySource,
  writeTopology,
} from './saga-topology.js';
import { approvalCurrent, proceduralApproved } from './saga-workflow.js';

const httpError = (status, message) => Object.assign(new Error(message), { status, expected: true });

/** The source of a run, read again for each step. */
const sourceOf = ({ models, workflow, options, check }) => topologySource({ models, workflow, options, check });

/** What a change of a diff counts, in words. */
const counted = (diff) =>
  [
    diff.maps && diff.maps.added.length > 0 ? `${plural(diff.maps.added.length, 'map')} added` : '',
    diff.members && diff.members.added.length > 0 ? `${plural(diff.members.added.length, 'world')} added` : '',
    ...['portals', 'links'].flatMap((field) =>
      (diff[field] ?? []).some(({ change }) => change === 'added')
        ? [`${plural(diff[field].filter(({ change }) => change === 'added').length, field.slice(0, -1))} added`]
        : [],
    ),
    diff.spawn?.change === 'redirected' ? 'spawn set' : '',
  ]
    .filter(Boolean)
    .join(' · ') || 'no change';

/**
 * The plan: the preflight reads the approved revision, the maps of its procedural run and the live
 * worlds and universes, and names the worlds of the scope.
 */
async function plan(context) {
  const source = await sourceOf(context);
  const instances = [
    ...new Set([...instanceScope(source), ...(context.workflow.topology?.instances ?? []).map(({ code }) => code)]),
  ];
  const elsewhere = source.saga.mapCodes.filter(
    (code) => (source.owners.get(code) ?? source.saga.world) !== source.saga.world,
  );
  return {
    basis: { ...context.run.basis, world: source.saga.world },
    steps: planTopology({ instances }),
    output: {
      revision: source.revision,
      digest: source.digest,
      procedural: source.procedural,
      world: source.saga.world,
      instances,
      related: source.saga.related,
      maps: source.saga.mapCodes.map((code) => ({
        code,
        state: source.maps.get(code)?.state ?? 'missing',
        owner: source.owners.get(code) ?? '',
      })),
      places: source.saga.placeCodes,
    },
    findings: [
      finding(
        'info',
        `${plural(instances.length, 'world')} in scope · ${plural(source.saga.mapCodes.length, 'map')} of the saga · ${plural(source.saga.related.length, 'related world')}`,
      ),
      ...elsewhere.map((code) =>
        finding('info', `Map ${code} stays in world ${source.owners.get(code)}, which owns it`, code),
      ),
    ],
    detail: { instances },
  };
}

/** The proposal for one world of the scope: its entry, what it changes and the decisions it made. */
async function instanceStep(context) {
  const { step, workflow } = context;
  const proposal = proposeTopology(await sourceOf(context), workflow.topology ?? null);
  const entry = proposal.instances.find(({ code }) => code === step.subject);
  const decisions = proposal.decisions.filter(({ subject }) => subject === `instance:${step.subject}`);
  const diff = instanceTopologyDiff(entry.base, entry.document);
  return outcome.done(
    {
      output: { code: entry.code, baseRevision: entry.baseRevision, change: counted(diff), decisions },
      findings: decisions.map(({ message }) => finding('info', message, step.subject)),
    },
    [
      {
        action: 'topology.proposed',
        subject: `instance:${entry.code}`,
        reason: entry.baseRevision === null ? `New world · ${counted(diff)}` : counted(diff),
        detail: { baseRevision: entry.baseRevision, decisions: decisions.length },
      },
    ],
  );
}

/** The proposal for the universes: the universe the world of the saga belongs to, and each universe of the candidate. */
async function universeStep(context) {
  const proposal = proposeTopology(await sourceOf(context), context.workflow.topology ?? null);
  const decisions = proposal.decisions.filter(({ subject }) => subject.startsWith('universe:'));
  const entries = proposal.universes.map(({ code, baseRevision, base, document }) => ({
    code,
    baseRevision,
    change: counted(universeTopologyDiff(base, document)),
  }));
  return outcome.done(
    {
      output: { universe: proposal.universe, entries, decisions },
      findings: decisions.map(({ message, subject }) => finding('info', message, subject)),
    },
    entries.map(({ code, baseRevision, change }) => ({
      action: 'topology.proposed',
      subject: `universe:${code}`,
      reason: baseRevision === null ? `New universe · ${change}` : change,
    })),
  );
}

/** The documents of a candidate in code order, and the universe of its world: what a proposal compares. */
const documentsOf = ({ instances, universes, universe = null }) => {
  const entries = (list) =>
    list
      .map(({ code, baseRevision, base, document }) => ({ code, baseRevision, base, document }))
      .sort((a, b) => a.code.localeCompare(b.code));
  return canonicalize(
    JSON.parse(JSON.stringify({ instances: entries(instances), universes: entries(universes), universe })),
  );
};

/**
 * The candidate: the whole proposal on a fresh read of the source and the current candidate, written as
 * the next revision of the topology candidate unless the candidate holds it already, then checked. The
 * run ends with the status of the checks, which the candidate stores: a moderator approves it in the
 * topology review.
 */
async function validateStep(context) {
  const { models, workflow, run, options, now } = context;
  const source = await sourceOf(context);
  const previous = workflow.topology ?? null;
  const proposal = proposeTopology(source, previous);
  const fingerprint = sourceFingerprint(source, proposal);
  const kept =
    previous && previous.source.fingerprint === fingerprint && documentsOf(previous) === documentsOf(proposal);
  const topology = kept
    ? previous
    : await writeTopology({
        models,
        id: workflow._id,
        previous,
        fields: {
          source: { revision: source.revision, digest: source.digest, procedural: source.procedural, fingerprint },
          instances: nextEntries(previous?.instances ?? [], proposal.instances, SAGA_RUN_ACTOR, now),
          universes: nextEntries(previous?.universes ?? [], proposal.universes, SAGA_RUN_ACTOR, now),
          universe: proposal.universe,
          decisions: decisionLog(previous?.decisions ?? [], proposal.decisions),
          runId: run.id,
        },
        actor: SAGA_RUN_ACTOR,
        action: 'generated',
        checked: source,
        options,
        now,
      });
  const checks = kept
    ? await storeChecks(models, workflow._id, topology, await checkTopology({ source, topology, options }))
    : topology.checks;
  const output = {
    revision: topology.revision,
    digest: topology.digest,
    kept: Boolean(kept),
    checks,
    automatic: topology.decisions,
  };
  return outcome.done(
    {
      output,
      findings: [
        ...checks.errors.map(({ message, subject }) => finding('blocker', message, subject)),
        ...checks.warnings.map(({ message, subject }) => finding('warning', message, subject)),
      ],
    },
    [
      {
        action: kept ? 'topology.kept' : 'topology.generated',
        reason: `${kept ? 'The candidate holds this proposal already' : `Topology candidate ${topology.revision}`} · ${checks.label}`,
        detail: { revision: topology.revision, digest: topology.digest, status: checks.status },
      },
    ],
  );
}

/**
 * The world topology run. It starts on the approved revision once its procedural run ended ready,
 * never while another run of the workflow works, and ends when the approval or the procedural run changes.
 * @constant {Object}
 * @memberof CyberiaSagaTopologyRun
 */
export const topologyRun = Object.freeze({
  stage: 'topology',
  async start({ models, workflow, revision, options, check }) {
    if (!approvalCurrent(workflow))
      throw httpError(409, 'Validate the newest revision first: the topology run works on the approved revision');
    if (workflow.approval.revision !== revision)
      throw httpError(409, `The approved revision is ${workflow.approval.revision}, not ${revision}: review it again`);
    for (const kind of ['metadataRun', 'proceduralRun', 'publicationRun'])
      if (AUTO_RUN_HOLDS.includes(workflow[kind]?.status))
        throw httpError(409, 'Another run of this workflow works: wait for it to end');
    if (!proceduralApproved(workflow))
      throw httpError(
        409,
        `Run the Procedural Auto Run on revision ${revision} until it ends ready, then approve its candidate in the procedural review first`,
      );
    await topologySource({ models, workflow, options, check });
    const newest = workflow.candidates.at(-1);
    return {
      basis: {
        revision: newest.revision,
        digest: newest.digest,
        newest: newest.revision,
        procedural: workflow.proceduralRun.id,
      },
    };
  },
  stale: (workflow, run) =>
    approvalCurrent(workflow) &&
    workflow.approval.revision === run.basis.revision &&
    workflow.proceduralRun?.id === run.basis.procedural &&
    proceduralApproved(workflow)
      ? ''
      : `The approval or the approved procedural candidate of revision ${run.basis.revision} changed: approve the procedural candidate, then run the topology run again`,
  replans: false,
  discards: Object.freeze(['topology', 'topologyApproval']),
  plan,
  executors: Object.freeze({ instance: instanceStep, universe: universeStep, validate: validateStep }),
  summarize: async ({ run }) => topologyReadiness({ steps: run.steps, basis: run.basis }),
});
