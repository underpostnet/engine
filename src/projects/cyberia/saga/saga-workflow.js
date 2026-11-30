/**
 * Saga workflows: how the Saga Engine authors a saga, from its narrative context to its publication.
 *
 * A workflow belongs to one moderator on one saga (see `saga-workflow-lifecycle.js`). Each candidate
 * is a revision of the package of that saga: the package of the content source, the stable
 * publication, the empty package of a new saga, a migration, a repair, a generation, or a moderator
 * save. The workflow moves through seven phases: the metadata review, where a validation approves the
 * newest revision, the procedural run of the approved revision, the approval of its procedural
 * candidate, the world topology run, the approval of its topology candidate, the final review, and the
 * publication to the database. The runtime of the game servers is its own state (`saga-runtime.js`):
 * it never holds the content of a publication. Nothing here writes a content
 * checkout, builds an artifact or releases content: the content lifecycle owns them.
 *
 * @module src/projects/cyberia/saga/saga-workflow.js
 * @namespace CyberiaSagaWorkflow
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DataBaseProviderService } from '../../../db/database-provider.js';
import { contentRoot, hasContentSources, ignoredSagas, sagaSourceDir } from '../content/content-artifact.js';
import {
  AUTO_RUN_ACTIVE,
  AUTO_RUN_HOLDS,
  CONTENT_CODE_PATTERN,
  SAGA_NARRATIVE_OPTIONS,
  SAGA_OPERATIONS,
} from '../../../client/components/cyberia/SharedDefaultsCyberia.js';
import {
  ACTIVE_GENERATION,
  DRAFT_DOMAINS,
  SAGA_RUN_FIELDS,
} from '../../../api/cyberia-saga-workflow/cyberia-saga-workflow.model.js';
import { checkSagaPackage, generatorOptions } from './content-cli.js';
import { generationActivity } from './saga-activity.js';

/** The candidates a workflow keeps: the oldest go first, never the approved or the newest generated one. */
export const CANDIDATE_LIMIT = 24;
/** The history entries a workflow view shows, newest first. */
const HISTORY_VIEW = 100;
/** The entries a diff answers. */
const DIFF_LIMIT = 500;
/** The largest package a candidate holds, in canonical JSON bytes. */
const PACKAGE_LIMIT = 1024 * 1024;

const httpError = (status, message) => Object.assign(new Error(message), { status, expected: true });
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The models of the workflows, and of the saga records a workflow builds on.
 * @param {import('../../../api/types.js').ApiRouterContext} options
 * @returns {{CyberiaSagaWorkflow: import('mongoose').Model, CyberiaSaga: import('mongoose').Model}}
 * @memberof CyberiaSagaWorkflow
 */
export const workflowModels = (options) => ({
  CyberiaSagaWorkflow: DataBaseProviderService.getModel('CyberiaSagaWorkflow', options),
  CyberiaSaga: DataBaseProviderService.getModel('CyberiaSaga', options),
});

/**
 * The canonical form of a package: the bytes its content file holds.
 * @param {Object} pkg
 * @returns {string}
 * @memberof CyberiaSagaWorkflow
 */
export const canonicalPackage = (pkg) => JSON.stringify(pkg, null, 2) + '\n';

/**
 * The digest of a package in canonical form.
 * @param {Object} pkg
 * @returns {string} `sha256:<hex>`
 * @memberof CyberiaSagaWorkflow
 */
export const packageDigest = (pkg) => `sha256:${createHash('sha256').update(canonicalPackage(pkg)).digest('hex')}`;

/**
 * The digest of a candidate: of its package, and of its world drafts when it holds any.
 * @param {Object} pkg
 * @param {Object[]} [drafts]
 * @returns {string} `sha256:<hex>`
 * @memberof CyberiaSagaWorkflow
 */
export const candidateDigest = (pkg, drafts = []) =>
  drafts.length === 0
    ? packageDigest(pkg)
    : `sha256:${createHash('sha256').update(canonicalPackage(pkg)).update(JSON.stringify(drafts)).digest('hex')}`;

/**
 * Checks that a package with its world drafts fits in one candidate.
 * @param {Object} pkg
 * @param {Object[]} [drafts]
 * @throws {Error} 400 above the size limit of a candidate.
 * @memberof CyberiaSagaWorkflow
 */
export function checkPackageSize(pkg, drafts = []) {
  if (Buffer.byteLength(canonicalPackage(pkg)) + Buffer.byteLength(JSON.stringify(drafts)) > PACKAGE_LIMIT)
    throw httpError(400, `A package with its drafts holds at most ${PACKAGE_LIMIT / 1024} KB of JSON`);
}

/**
 * The world drafts of a request body, checked as data: each names a known domain, a stable code, a
 * document object and a reason, once per domain and code. A market or an economy keeps its code; a
 * conf sets only `economyCode`. The owner rules check each document in the report.
 * @param {*} drafts
 * @returns {Object[]}
 * @throws {Error} 400 on a malformed draft.
 * @memberof CyberiaSagaWorkflow
 */
export function checkDrafts(drafts) {
  if (!Array.isArray(drafts)) throw httpError(400, 'drafts is a list');
  const seen = new Set();
  return drafts.map((draft) => {
    const { domain, code, data, reason = '', base = null } = isPlainObject(draft) ? draft : {};
    const key = `${domain}:${code}`;
    if (!DRAFT_DOMAINS.includes(domain)) throw httpError(400, `A draft domain is one of ${DRAFT_DOMAINS.join(', ')}`);
    if (!CONTENT_CODE_PATTERN.test(String(code ?? ''))) throw httpError(400, `Draft ${key} has no valid code`);
    if (!isPlainObject(data)) throw httpError(400, `Draft ${key} holds no document`);
    if (domain === 'conf' && (Object.keys(data).join() !== 'economyCode' || typeof data.economyCode !== 'string'))
      throw httpError(400, `Draft ${key} sets only economyCode`);
    if (domain !== 'conf' && data.code !== code) throw httpError(400, `Draft ${key} keeps the code ${code}`);
    if (typeof reason !== 'string') throw httpError(400, `Draft ${key} gives its reason as text`);
    if (seen.has(key)) throw httpError(400, `Draft ${key} appears twice`);
    seen.add(key);
    return { domain, code, data, reason, base };
  });
}

/**
 * A compiled saga with the world drafts of its candidate over it: a drafted market or economy replaces
 * the compiled one of its code, and a conf draft names the economy of the world. Every reader of a
 * candidate reads this combined state.
 * @param {Object|null} compiled
 * @param {Object[]} drafts
 * @returns {Object|null}
 * @memberof CyberiaSagaWorkflow
 */
export function withDrafts(compiled, drafts) {
  if (!compiled || drafts.length === 0) return compiled;
  const over = (documents = [], domain) => {
    const drafted = drafts.filter((draft) => draft.domain === domain).map(({ data }) => data);
    return [...documents.filter(({ code }) => !drafted.some((data) => data.code === code)), ...drafted];
  };
  const conf = drafts.find(({ domain }) => domain === 'conf');
  return {
    ...compiled,
    instance: conf ? { ...compiled.instance, economyCode: conf.data.economyCode } : compiled.instance,
    families: {
      ...compiled.families,
      markets: over(compiled.families.markets, 'market'),
      economies: over(compiled.families.economies, 'economy'),
    },
  };
}

/**
 * The package the content source holds for a saga: `pkg` is null for a file that does not parse, with
 * its `error`. Null when the source holds no package of the saga.
 * @param {string} code
 * @returns {{file:string, pkg:Object|null, error:string, modifiedAt:Date}|null}
 * @throws {Error} 400 for a code that cannot name a file.
 * @memberof CyberiaSagaWorkflow
 */
export function sourcePackage(code) {
  if (!CONTENT_CODE_PATTERN.test(String(code ?? ''))) throw httpError(400, `${code} is not a saga code`);
  const file = path.join(sagaSourceDir(), `${code}.json`);
  if (!fs.existsSync(file)) return null;
  const source = {
    file: path.relative(contentRoot(), file),
    pkg: null,
    error: '',
    modifiedAt: fs.statSync(file).mtime,
  };
  try {
    return { ...source, pkg: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch (error) {
    return { ...source, error: error.message };
  }
}

/**
 * The saga codes the content source holds a package of, sorted, without the ignored sagas; none on a
 * host with no content source.
 * @returns {string[]}
 * @memberof CyberiaSagaWorkflow
 */
export function sourceCodes() {
  if (!hasContentSources() || !fs.existsSync(sagaSourceDir())) return [];
  const ignored = ignoredSagas();
  return fs
    .readdirSync(sagaSourceDir())
    .filter((name) => name.endsWith('.json'))
    .map((name) => name.slice(0, -'.json'.length))
    .filter((code) => !ignored.has(code))
    .sort();
}

/**
 * One history entry.
 * @param {string} action - One of the model's `HISTORY_ACTIONS`.
 * @param {string} actor
 * @param {string} [detail]
 * @param {Date} [at]
 * @returns {Object}
 * @memberof CyberiaSagaWorkflow
 */
export const historyEntry = (action, actor, detail = '', at = new Date()) => ({ action, actor, at, detail });

/** The code of the saga a package composes, or ''. */
export const codeOf = (pkg) => (typeof pkg?.saga?.code === 'string' ? pkg.saga.code : '');

/**
 * Whether the approval of a workflow covers its newest revision.
 * @param {{approval:Object|null, candidates:Object[]}} workflow
 * @returns {boolean}
 * @memberof CyberiaSagaWorkflow
 */
export const approvalCurrent = ({ approval, candidates = [] }) => {
  const newest = candidates.at(-1);
  return Boolean(approval && newest && approval.revision === newest.revision && approval.digest === newest.digest);
};

/** Whether a run worked on the approved revision of the workflow. */
const onApproval = (workflow, run) => approvalCurrent(workflow) && run?.basis?.revision === workflow.approval.revision;

/**
 * Whether the approved revision of a workflow is locked: a procedural run of it started, and recorded the
 * baseline of its live dependencies (`saga-dependencies.js`).
 * @param {Object} workflow
 * @returns {boolean}
 * @memberof CyberiaSagaWorkflow
 */
export const revisionLocked = (workflow) =>
  onApproval(workflow, workflow.proceduralRun) && workflow.dependencies?.revision === workflow.approval.revision;

/** Whether a later approval of a workflow stands on the baseline of its live dependencies. */
const onBaseline = (workflow, approval) =>
  revisionLocked(workflow) && approval?.dependencies === workflow.dependencies.digest;

/**
 * The snapshot of the readiness check of a procedural run: the exact candidate it checked, '' before one.
 * @param {Object|null} run
 * @returns {string}
 * @memberof CyberiaSagaWorkflow
 */
export const proceduralSnapshot = (run) =>
  run?.steps?.find(({ kind }) => kind === 'readiness')?.output?.readiness?.snapshot ?? '';

/**
 * Whether the procedural approval of a workflow covers its procedural candidate as it is now: the
 * procedural run of the approved revision ended ready, and a moderator approved that run with the
 * snapshot its readiness check recorded.
 * @param {Object} workflow
 * @returns {boolean}
 * @memberof CyberiaSagaWorkflow
 */
export const proceduralApproved = (workflow) => {
  const { proceduralRun: run, proceduralApproval: approval } = workflow;
  return Boolean(
    approval &&
    onApproval(workflow, run) &&
    onBaseline(workflow, approval) &&
    run.status === 'ready_for_review' &&
    run.summary?.outcome === 'ready' &&
    approval.runId === run.id &&
    approval.snapshot === proceduralSnapshot(run),
  );
};

/**
 * Whether the world topology candidate of a workflow stands on its current approval and on the
 * approved procedural candidate of that approval.
 * @param {Object} workflow
 * @returns {boolean}
 * @memberof CyberiaSagaWorkflow
 */
export const topologyOnSource = (workflow) => {
  const { topology, approval, proceduralRun } = workflow;
  return Boolean(
    topology &&
    proceduralApproved(workflow) &&
    topology.source.revision === approval.revision &&
    topology.source.digest === approval.digest &&
    topology.source.procedural === proceduralRun?.id,
  );
};

/**
 * Whether the topology approval of a workflow covers its candidate as it is now: the same revision and
 * digest, on the current source.
 * @param {Object} workflow
 * @returns {boolean}
 * @memberof CyberiaSagaWorkflow
 */
export const topologyApproved = (workflow) =>
  topologyOnSource(workflow) &&
  onBaseline(workflow, workflow.topologyApproval) &&
  workflow.topologyApproval.revision === workflow.topology.revision &&
  workflow.topologyApproval.digest === workflow.topology.digest;

/**
 * Whether the Final Review approval of a workflow covers its candidate as it is now: the approved
 * revision, the procedural run and snapshot, and the topology candidate it bound.
 * @param {Object} workflow
 * @returns {boolean}
 * @memberof CyberiaSagaWorkflow
 */
export const finalReviewApproved = (workflow) => {
  const { reviewApproval: review, approval, proceduralRun, topology } = workflow;
  return Boolean(
    review &&
    topologyApproved(workflow) &&
    onBaseline(workflow, review) &&
    review.revision === approval.revision &&
    review.digest === approval.digest &&
    review.proceduralRun === proceduralRun.id &&
    review.snapshot === proceduralSnapshot(proceduralRun) &&
    review.topologyRevision === topology.revision &&
    review.topologyDigest === topology.digest,
  );
};

/**
 * What a stale workflow needs, in words: the first live change and the reset.
 * @param {{changes:Array<{message:string}>}} stale - The stale state of a workflow.
 * @returns {string}
 * @memberof CyberiaSagaWorkflow
 */
export const staleMessage = ({ changes }) =>
  `Live content this workflow depends on changed: ${changes[0].message}${changes.length > 1 ? ` (and ${changes.length - 1} more)` : ''}. Reset the workflow: it starts again on the current live state`;

/** The stages of a workflow that lock: the predicate of each lock, and why it holds. */
const APPROVED_STAGES = Object.freeze({
  metadata: [revisionLocked, 'The approved revision is in the Procedural Auto Run and no longer changes'],
  procedural: [proceduralApproved, 'The procedural review is approved and no longer changes'],
  topology: [topologyApproved, 'The world topology review is approved and no longer changes'],
  review: [finalReviewApproved, 'The Final Review is approved and no longer changes'],
});

/**
 * Why a stage of a workflow takes no change, or '': the workflow is stale, or the stage is locked. A
 * review stage locks once a moderator approves it; the metadata review locks once the Procedural Auto
 * Run starts on its approved revision. A locked stage never changes: only a reset of the workflow
 * changes it.
 * @param {Object} workflow
 * @param {'metadata'|'procedural'|'topology'|'review'} [stage] - Without one, only the stale state counts.
 * @returns {string}
 * @memberof CyberiaSagaWorkflow
 */
export function stageLock(workflow, stage) {
  if (workflow.stale) return staleMessage(workflow.stale);
  if (!stage) return '';
  const [locked, why] = APPROVED_STAGES[stage];
  return locked(workflow) ? `${why}: reset the workflow to change it` : '';
}

/**
 * Refuses a change to a locked stage, and every change to a stale workflow.
 * @param {Object} workflow
 * @param {'metadata'|'procedural'|'topology'|'review'} [stage]
 * @throws {Error} 409 with {@link stageLock}.
 * @memberof CyberiaSagaWorkflow
 */
export function assertOpen(workflow, stage) {
  const lock = stageLock(workflow, stage);
  if (lock) throw httpError(409, lock);
}

/** The publication steps that write the database. */
const DATABASE_WRITES = Object.freeze([
  'saga',
  'renders',
  'populations',
  'providers',
  'audio',
  'instances',
  'universes',
  'listing',
]);

/**
 * The state of the database publication of a run: `not-started`, `preparing`, `writing`, `verifying`,
 * `published` (the saga is stable), `failed` (nothing written) or `recovering` (a step holds after a
 * write: a resume completes it). The runtime is never part of it.
 * @param {Object|null} run - The publication run.
 * @returns {string} A key of `SAGA_PUBLICATION_STATES`.
 * @memberof CyberiaSagaWorkflow
 */
export function publicationState(run) {
  if (!run) return 'not-started';
  const steps = run.steps ?? [];
  if (steps.find(({ kind }) => kind === 'stable')?.status === 'done') return 'published';
  const wrote = steps.some(({ kind, status }) => DATABASE_WRITES.includes(kind) && status === 'done');
  if (['waiting_for_human', 'paused'].includes(run.status) || (wrote && !AUTO_RUN_HOLDS.includes(run.status)))
    return 'recovering';
  if (!AUTO_RUN_HOLDS.includes(run.status)) return 'failed';
  const current = steps.find(({ status }) => ['running', 'pending'].includes(status));
  if (!current || current.kind === 'preflight') return 'preparing';
  return ['verify', 'stable'].includes(current.kind) ? 'verifying' : 'writing';
}

/**
 * The content lifecycle of a workflow: `draft`, `review` (the newest revision is approved), `approved`
 * (its Final Review is approved: the publication may write it), `publishing`, `published` (the
 * publication of the approved revision made the saga stable) or `publication-failed`. A game server
 * never changes it.
 * @param {Object} workflow
 * @returns {string}
 * @memberof CyberiaSagaWorkflow
 */
export function contentStatus(workflow) {
  const run = workflow.publicationRun;
  if (onApproval(workflow, run)) {
    const state = publicationState(run);
    if (state === 'published') return 'published';
    if (state === 'failed') return 'publication-failed';
    if (state !== 'not-started') return 'publishing';
  }
  return finalReviewApproved(workflow) ? 'approved' : approvalCurrent(workflow) ? 'review' : 'draft';
}

/**
 * Where a workflow stands, from its newest records: `stale`, `generating`, `failed`, `published`,
 * `approved`, `checked`, `findings`, `draft` or `empty`.
 */
function stageOf(workflow) {
  const { candidates = [], generations = [], validation } = workflow;
  if (workflow.stale) return 'stale';
  const generation = generations.at(-1);
  if (generation && ['queued', 'running'].includes(generation.status)) return 'generating';
  const latest = candidates.at(-1);
  if (!latest) return generation?.status === 'failed' ? 'failed' : 'empty';
  if (contentStatus(workflow) === 'published') return 'published';
  if (approvalCurrent(workflow)) return 'approved';
  if (validation?.digest === latest.digest) return validation.ok ? 'checked' : 'findings';
  return 'draft';
}

/**
 * A candidate record of a package: the package and what a list shows of it.
 * @param {Object} pkg
 * @param {Object} fields - `revision`, `kind`, `actor`, `at` and the optional `parent` and `generation`.
 * @returns {Object}
 * @memberof CyberiaSagaWorkflow
 */
export const candidateOf = (pkg, fields, drafts = []) => ({
  ...fields,
  package: pkg,
  drafts,
  digest: candidateDigest(pkg, drafts),
  sagaCode: codeOf(pkg),
  name: typeof pkg?.saga?.name === 'string' ? pkg.saga.name : '',
  color: typeof pkg?.saga?.color === 'string' ? pkg.saga.color : '',
  definitions: Array.isArray(pkg?.definitions) ? pkg.definitions.length : 0,
});

/** The metadata of a candidate, without its package and its drafts. */
const candidateMeta = ({ package: pkg, drafts, ...meta }) => meta;

/**
 * What a generation proposes instead of a revision: a repair, an addition or a rework a moderator
 * asked for. Only a moderator's acceptance makes its package the next revision.
 * @param {{request:Object, runId?:string}} generation
 * @returns {'repair'|'addition'|'rework'|''}
 * @memberof CyberiaSagaWorkflow
 */
export const proposalOf = ({ request, runId }) =>
  runId
    ? ''
    : request.rework !== undefined
      ? 'rework'
      : request.addition !== undefined
        ? 'addition'
        : request.repair !== undefined
          ? 'repair'
          : '';

/**
 * What a client shows of an automatic run: its state, plan, waiting step and summary, and whether a
 * pause or a stop waits for the worker. The lease and the events stay on the server.
 * @param {Object|null} run - A run of a workflow.
 * @returns {Object|null}
 * @memberof CyberiaSagaWorkflow
 */
export function runView(run) {
  if (!run) return null;
  const { lease, request, events, ...view } = run;
  return { ...view, requested: request?.action ?? '' };
}

/**
 * The seven phases of a workflow, in order: the validation of the newest revision approves a valid
 * package (the AI run may generate or repair it first), the procedural run gives it its renders, map
 * populations and providers, a
 * moderator reviews and approves that procedural candidate, the topology run proposes its worlds and
 * universes, a moderator adjusts and approves that topology, a moderator approves the Final Review, and
 * the publication writes it to the live database and makes it stable. A game server reload is optional.
 * @constant {ReadonlyArray<{id:string,label:string}>}
 * @memberof CyberiaSagaWorkflow
 */
export const WORKFLOW_PHASES = Object.freeze(
  [
    { id: 'metadata', label: 'Metadata review' },
    { id: 'procedural', label: 'Procedural Auto Run' },
    { id: 'proceduralReview', label: 'Procedural review' },
    { id: 'topology', label: 'World Topology Auto Run' },
    { id: 'topologyReview', label: 'World topology review' },
    { id: 'review', label: 'Final review' },
    { id: 'publication', label: 'Publication' },
  ].map(Object.freeze),
);

/** The outcomes that complete the phase of each run: each topology candidate goes to its review. */
const DONE_OUTCOMES = Object.freeze({
  procedural: ['ready'],
  topology: ['ready', 'blocked'],
  publication: ['published'],
});

/** The step a run works on or waits on, or null. */
const currentStep = (run) =>
  run.steps.find(({ id }) => id === run.waiting?.stepId) ??
  run.steps.find(({ status }) => ['running', 'pending', 'blocked'].includes(status)) ??
  null;

/**
 * The phase status of a run of a kind: `active`, `waiting`, `attention` or `done`; null for a run that
 * holds no result, such as a cancelled one.
 */
const runStatus = (run, kind) =>
  AUTO_RUN_ACTIVE.includes(run.status)
    ? 'active'
    : ['paused', 'waiting_for_human'].includes(run.status)
      ? 'waiting'
      : run.status === 'failed'
        ? 'attention'
        : run.status === 'ready_for_review'
          ? DONE_OUTCOMES[kind].includes(run.summary?.outcome)
            ? 'done'
            : 'attention'
          : null;

/** What a run that holds or ended asks next, or ''. */
const runNext = (run, name) => {
  const step = currentStep(run);
  if (AUTO_RUN_ACTIVE.includes(run.status)) return `The ${name} works${step ? `: ${step.title}` : ''}`;
  if (run.status === 'paused') return `Resume the ${name}`;
  if (run.status === 'waiting_for_human') return run.waiting?.reason || `The ${name} waits for you`;
  if (run.status === 'failed') return `The ${name} failed: ${run.error?.message ?? 'see its events'}. Start it again`;
  return '';
};

/**
 * The statuses of a workflow phase: `todo` (its prerequisites do not hold), `ready` (it can start),
 * `active`, `waiting` (on a moderator), `approval` (a valid candidate waits for its approval),
 * `attention` (a blocker or a failure), `approved` (an approval that no longer changes), `done`,
 * `published` and `stale` (a live dependency changed: only a reset continues).
 * @constant {ReadonlyArray<string>}
 * @memberof CyberiaSagaWorkflow
 */
export const PHASE_STATUSES = Object.freeze([
  'todo',
  'ready',
  'active',
  'waiting',
  'approval',
  'attention',
  'approved',
  'done',
  'published',
  'stale',
]);

/**
 * Where a workflow stands in its seven phases, and the next action it needs ({@link PHASE_STATUSES}).
 * The metadata review is approved once the newest revision is, and asks for attention when its
 * validation found a blocker. A run counts only on what it serves: the AI run on the newest revision,
 * the procedural run on the approved one, the topology run on the approved procedural candidate, and
 * the publication on the approved revision and topology. The topology review follows the checks its
 * candidate stores: it waits for an approval of a ready candidate and asks for attention on a blocked
 * one. On a stale workflow every phase that started is stale, and the next action is the reset.
 * @param {Object} workflow - A stored workflow, without its packages.
 * @returns {{phases:Array<{id:string,label:string,status:string}>, next:string}}
 * @memberof CyberiaSagaWorkflow
 */
export function phasesOf(workflow) {
  const { candidates = [], generations = [], metadataRun, proceduralRun, topologyRun, publicationRun } = workflow;
  const newest = candidates.at(-1);
  if (!newest)
    return { phases: WORKFLOW_PHASES.map((phase) => ({ ...phase, status: 'todo' })), next: 'Open the saga again' };
  const active = generations.find(({ status }) => ACTIVE_GENERATION.includes(status));
  const generating = Boolean(active);
  const proposal = generations.findLast(
    ({ status, newest: read }) => status === 'proposed' && read === newest.revision,
  );
  const onNewest =
    metadataRun &&
    (AUTO_RUN_HOLDS.includes(metadataRun.status) ||
      (metadataRun.basis?.revision === newest.revision && metadataRun.basis?.digest === newest.digest));
  const approved = approvalCurrent(workflow);
  const working = onNewest && AUTO_RUN_HOLDS.includes(metadataRun.status);
  const blocked = workflow.validation?.digest === newest.digest && !workflow.validation.ok;
  const failed = onNewest && metadataRun.status === 'failed';
  const metadata = approved
    ? 'approved'
    : working
      ? runStatus(metadataRun, 'metadata')
      : generating
        ? 'active'
        : proposal
          ? 'waiting'
          : blocked || failed
            ? 'attention'
            : 'ready';
  const ran = (run, kind, holds) => (holds && run ? runStatus(run, kind) : null);
  const procedural =
    ran(proceduralRun, 'procedural', onApproval(workflow, proceduralRun)) ?? (approved ? 'ready' : 'todo');
  const proceduralReady = proceduralApproved(workflow);
  const onProcedural =
    proceduralReady && onApproval(workflow, topologyRun) && topologyRun.basis.procedural === proceduralRun.id;
  const topology = ran(topologyRun, 'topology', onProcedural) ?? (proceduralReady ? 'ready' : 'todo');
  const topologyReady = topologyApproved(workflow);
  const candidate = topology === 'done' && topologyOnSource(workflow) ? workflow.topology.checks : null;
  const reviewed = finalReviewApproved(workflow);
  const published = publicationState(publicationRun) === 'published';
  const publishing = (reviewed || published) && onApproval(workflow, publicationRun);
  const publication = published
    ? 'published'
    : (ran(publicationRun, 'publication', publishing) ?? (reviewed ? 'ready' : 'todo'));
  const status = {
    metadata,
    procedural,
    proceduralReview: proceduralReady ? 'approved' : procedural === 'done' ? 'approval' : 'todo',
    topology,
    topologyReview: topologyReady
      ? 'approved'
      : candidate?.status === 'ready'
        ? 'approval'
        : candidate?.status === 'blocked'
          ? 'attention'
          : 'todo',
    review: reviewed || publishing ? 'approved' : topologyReady ? 'approval' : 'todo',
    publication,
  };
  if (workflow.stale)
    return {
      phases: WORKFLOW_PHASES.map((phase) => ({
        ...phase,
        status: status[phase.id] === 'todo' ? 'todo' : 'stale',
      })),
      next: staleMessage(workflow.stale),
    };
  const revision = newest.revision;
  const next = generating
    ? proposalOf(active)
      ? `${SAGA_OPERATIONS[proposalOf(active)].running} revision ${active.newest}: review its proposal when it ends`
      : 'A generation runs: it adds the next revision'
    : proposal
      ? `Review the ${SAGA_OPERATIONS[proposalOf(proposal)].proposal.toLowerCase()} of generation ${proposal.attempt}: accept it as the next revision, or reject it`
      : status.publication === 'published'
        ? `Revision ${revision} is in the live database. Publication shows the game server runtime`
        : status.publication === 'ready'
          ? `Publish revision ${revision} to the live database`
          : status.publication !== 'todo'
            ? runNext(publicationRun, 'publication') ||
              `${publicationRun.error?.message ?? publicationRun.summary?.label ?? 'The publication ended'}. Publish again`
            : status.review === 'approval'
              ? `Approve the Final Review of revision ${revision}`
              : status.topologyReview === 'approval'
                ? `Review the world topology of revision ${revision} and approve it; the Instance and Universe Studios edit it if you want`
                : status.topologyReview === 'attention'
                  ? `Topology candidate ${workflow.topology.revision}: ${candidate.label}. Open the World Topology Review and edit the world or universe each blocker names: each save checks the candidate again`
                  : status.topology !== 'ready' && status.topology !== 'todo'
                    ? runNext(topologyRun, 'World Topology Auto Run') ||
                      `${topologyRun.summary?.label ?? 'The topology run ended'}. Fix it, then run it again`
                    : status.topology === 'ready'
                      ? `Start the World Topology Auto Run on revision ${revision}`
                      : status.procedural !== 'ready' && status.procedural !== 'todo'
                        ? runNext(proceduralRun, 'Procedural Auto Run') ||
                          (status.procedural === 'done'
                            ? `Review the procedural candidate of revision ${revision}: its maps, renders and entity defaults, then approve it`
                            : `${proceduralRun.summary?.label ?? 'The procedural run ended'}. Fix it, then run it again`)
                        : approved
                          ? `Start the Procedural Auto Run on revision ${revision}`
                          : working
                            ? runNext(metadataRun, 'saga generation')
                            : failed
                              ? `The saga generation failed: ${metadataRun.error?.message ?? 'see its events'}. ${newest.definitions === 0 ? 'Retry it in Metadata review' : `Validate revision ${revision}, or refine it in Metadata review`}`
                              : blocked
                                ? `Revision ${revision} has ${workflow.validation.findings.length} blocking finding(s): fix it in the package editor, or repair it with AI, then validate it`
                                : newest.definitions === 0
                                  ? `Generate the saga in Metadata review, or write the package of revision ${revision} and validate it`
                                  : `Validate revision ${revision}: a valid package continues to the Procedural Auto Run`;
  return { phases: WORKFLOW_PHASES.map((phase) => ({ ...phase, status: status[phase.id] })), next };
}

/** The summary a workflow list shows. */
const summaryOf = (workflow) => {
  const latest = workflow.candidates.at(-1);
  const generation = workflow.generations.at(-1);
  return {
    _id: workflow._id,
    sagaCode: workflow.sagaCode,
    name: workflow.context?.saga?.name || '',
    color: latest?.color ?? '',
    stage: stageOf(workflow),
    candidates: workflow.candidates.length,
    latest: latest
      ? {
          revision: latest.revision,
          kind: latest.kind,
          digest: latest.digest,
          definitions: latest.definitions,
          at: latest.at,
        }
      : null,
    generation: generation ? { attempt: generation.attempt, status: generation.status } : null,
    approval: workflow.approval ?? null,
    runs: Object.fromEntries(
      Object.entries(SAGA_RUN_FIELDS).map(([kind, field]) => [
        kind,
        workflow[field] ? { status: workflow[field].status, label: workflow[field].summary?.label ?? '' } : null,
      ]),
    ),
    createdBy: workflow.createdBy,
    createdAt: workflow.createdAt,
    updatedAt: workflow.updatedAt,
  };
};

/** The heavy fields every read leaves out: the packages, the generator states and the run events. */
const HEAVY = Object.freeze({
  'candidates.package': 0,
  'candidates.drafts': 0,
  'generations.state': 0,
  ...Object.fromEntries(Object.values(SAGA_RUN_FIELDS).map((field) => [`${field}.events`, 0])),
});

/** The fields a view leaves out: the heavy ones, and the package text a rework read. */
const LIGHT = Object.freeze({ ...HEAVY, 'generations.request.source': 0 });

/** The fields a list leaves out: the heavy ones, the requests and the history. */
const SUMMARY = Object.freeze({
  ...HEAVY,
  'generations.request': 0,
  history: 0,
  'topology.instances': 0,
  'topology.universes': 0,
  'topology.decisions': 0,
  'topology.edits': 0,
  'topology.checks': 0,
});

/**
 * A page of workflows, newest change first. A workflow of an ignored saga is left out.
 * @param {Object} models - {@link workflowModels}.
 * @param {{query:Object,sort:Object,skip:number,limit:number}} page - A parsed data query.
 * @returns {Promise<{data:Object[],total:number}>}
 * @memberof CyberiaSagaWorkflow
 */
export async function listWorkflows({ CyberiaSagaWorkflow }, { query, sort, skip, limit }) {
  const filter = { $and: [query ?? {}, { sagaCode: { $nin: [...ignoredSagas()] } }] };
  const [documents, total] = await Promise.all([
    CyberiaSagaWorkflow.find(filter, SUMMARY)
      .sort(Object.keys(sort ?? {}).length > 0 ? sort : { updatedAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    CyberiaSagaWorkflow.countDocuments(filter),
  ]);
  return { data: documents.map(summaryOf), total };
}

/** A stored workflow without its heavy fields. */
async function findWorkflow({ CyberiaSagaWorkflow }, id, projection = LIGHT) {
  const workflow = await CyberiaSagaWorkflow.findById(id, projection)
    .lean()
    .catch(() => null);
  if (!workflow) throw httpError(404, `Saga workflow ${id} not found`);
  return workflow;
}

/**
 * The view of a workflow: its summary, context, candidates without packages, the newest package,
 * generations without their state, each with the `operation` it proposes ({@link proposalOf}) and its
 * `activity` ({@link generationActivity}), the last check, the approval, the exclusions, each run, the
 * stale state, why each stage takes no change (`locks`, {@link stageLock}), the newest history, its phases
 * and the next action.
 * @param {Object} models - {@link workflowModels}.
 * @param {string} id
 * @returns {Promise<Object>}
 * @memberof CyberiaSagaWorkflow
 */
export async function readWorkflow(models, id) {
  const [workflow, newest] = await Promise.all([
    findWorkflow(models, id),
    models.CyberiaSagaWorkflow.findById(id, { candidates: { $slice: -1 } }).lean(),
  ]);
  return {
    ...summaryOf(workflow),
    baseline: workflow.baseline ?? null,
    context: workflow.context,
    candidates: workflow.candidates.map(candidateMeta),
    package: newest?.candidates?.[0]?.package ?? null,
    drafts: newest?.candidates?.[0]?.drafts ?? [],
    generations: workflow.generations.map((generation) => {
      const operation = proposalOf(generation);
      return {
        ...generation,
        operation,
        activity: generationActivity(generation, { workflow, operation }),
      };
    }),
    validation: workflow.validation ?? null,
    approved: approvalCurrent(workflow),
    dependencies: workflow.dependencies ?? null,
    exclusions: workflow.exclusions,
    metadataRun: runView(workflow.metadataRun ?? null),
    proceduralRun: runView(workflow.proceduralRun ?? null),
    proceduralApproval: workflow.proceduralApproval ?? null,
    proceduralApproved: proceduralApproved(workflow),
    topologyRun: runView(workflow.topologyRun ?? null),
    topology: workflow.topology
      ? {
          revision: workflow.topology.revision,
          digest: workflow.topology.digest,
          source: workflow.topology.source,
          universe: workflow.topology.universe ?? null,
          current: topologyOnSource(workflow),
          runId: workflow.topology.runId,
          checks: workflow.topology.checks ?? null,
          edits: workflow.topology.edits.slice(-HISTORY_VIEW).reverse(),
        }
      : null,
    topologyApproval: workflow.topologyApproval ?? null,
    topologyApproved: topologyApproved(workflow),
    reviewApproval: workflow.reviewApproval ?? null,
    finalReviewApproved: finalReviewApproved(workflow),
    publicationRun: runView(workflow.publicationRun ?? null),
    publicationState: publicationState(workflow.publicationRun ?? null),
    contentStatus: contentStatus(workflow),
    stale: workflow.stale ?? null,
    locks: Object.fromEntries(Object.keys(APPROVED_STAGES).map((stage) => [stage, stageLock(workflow, stage)])),
    history: workflow.history.slice(-HISTORY_VIEW).reverse(),
    ...phasesOf(workflow),
    capabilities: { sources: hasContentSources() },
  };
}

/**
 * One candidate with its package.
 * @param {Object} models - {@link workflowModels}.
 * @param {string} id
 * @param {number} revision
 * @returns {Promise<Object>}
 * @throws {Error} 404 when the workflow keeps no such revision.
 * @memberof CyberiaSagaWorkflow
 */
export async function readCandidate({ CyberiaSagaWorkflow }, id, revision) {
  const workflow = await CyberiaSagaWorkflow.findById(id, {
    candidates: { $elemMatch: { revision: Number(revision) } },
  })
    .lean()
    .catch(() => null);
  const candidate = workflow?.candidates?.[0];
  if (!candidate) throw httpError(404, `Saga workflow ${id} keeps no candidate ${revision}`);
  return candidate;
}

/** The context fields a moderator sets, each to its type. */
const CONTEXT_FIELDS = Object.freeze(['prompt', 'saga', 'reuse', 'sagas']);

/**
 * The generation context of a workflow from a request body: premise, saga identity, reused and related
 * saga codes, each of its type. The LLM and its settings are fixed on the server: a body never names them.
 * @param {Object} body
 * @returns {Object}
 * @throws {Error} 400 for an unknown field or a value of another type.
 * @memberof CyberiaSagaWorkflow
 */
export function contextOf(body = {}) {
  if (!isPlainObject(body)) throw httpError(400, 'The context must be an object');
  const unknown = Object.keys(body).filter((key) => !CONTEXT_FIELDS.includes(key));
  if (unknown.length > 0) throw httpError(400, `Unknown context field(s): ${unknown.join(', ')}`);
  const context = {};
  if (body.prompt !== undefined) {
    if (typeof body.prompt !== 'string') throw httpError(400, 'prompt must be text');
    context.prompt = body.prompt.trim();
  }
  if (body.saga !== undefined) {
    if (!isPlainObject(body.saga)) throw httpError(400, 'saga must be an object');
    context.saga = Object.fromEntries(
      ['code', 'name', 'description'].map((key) => [
        key,
        typeof body.saga[key] === 'string' ? body.saga[key].trim() : '',
      ]),
    );
  }
  for (const key of ['reuse', 'sagas'])
    if (body[key] !== undefined) {
      if (!Array.isArray(body[key]) || !body[key].every((value) => typeof value === 'string'))
        throw httpError(400, `${key} must be a list of codes`);
      context[key] = [...new Set(body[key].map((value) => value.trim()).filter(Boolean))];
    }
  return context;
}

/**
 * The narrative options of one LLM request from a request body. An option left out or empty takes the
 * default of cyberia-content; cyberia-content checks each value it sets.
 * @param {Object} [body]
 * @returns {Object}
 * @throws {Error} 400 for an unknown option or a value that is not text.
 * @memberof CyberiaSagaWorkflow
 */
export function narrativeOf(body = {}) {
  if (!isPlainObject(body)) throw httpError(400, 'The narrative options must be an object');
  const unknown = Object.keys(body).filter((key) => !Object.hasOwn(SAGA_NARRATIVE_OPTIONS, key));
  if (unknown.length > 0) throw httpError(400, `Unknown narrative option(s): ${unknown.join(', ')}`);
  return Object.fromEntries(
    Object.keys(SAGA_NARRATIVE_OPTIONS)
      .filter((key) => body[key] !== undefined)
      .map((key) => {
        if (typeof body[key] !== 'string') throw httpError(400, `${key} must be text`);
        return [key, body[key].trim()];
      }),
  );
}

/**
 * The generator request of a narrative context and the narrative options of one request: each field
 * they set, nothing empty.
 * @param {Object} context
 * @param {Object} [narrative] - {@link narrativeOf}.
 * @returns {Object}
 * @memberof CyberiaSagaWorkflow
 */
export const requestOf = (context, narrative = {}) =>
  Object.fromEntries(
    [...CONTEXT_FIELDS.map((key) => [key, context[key]]), ...Object.entries(narrative)].filter(([key, value]) =>
      key === 'saga'
        ? Object.values(value ?? {}).some(Boolean)
        : Array.isArray(value)
          ? value.length > 0
          : value !== '' && value !== null && value !== undefined,
    ),
  );

/**
 * The narrative context a generation reads: the context of the workflow, with the badge color of its
 * newest revision in the saga identity, so a new package keeps the color a moderator set.
 * @param {{context?:Object, candidates?:Object[]}} workflow
 * @returns {Object}
 * @memberof CyberiaSagaWorkflow
 */
export const generationContext = ({ context = {}, candidates = [] }) => {
  const color = candidates.at(-1)?.color;
  return color ? { ...context, saga: { ...context.saga, color } } : context;
};

/**
 * Checks a generator request against the options of the content source.
 * @param {Object} request - {@link requestOf}.
 * @returns {Promise<Object>} The options of the content source, with `effective`, the request with the
 *   content default of each option its steps read, and `steps`, the steps it runs in order.
 * @throws {Error} 400 with the problems of a value no option takes.
 * @memberof CyberiaSagaWorkflow
 */
export async function checkRequest(request) {
  const options = await generatorOptions(request);
  if (options.problems.length > 0) throw httpError(400, `Generation settings: ${options.problems.join('; ')}`);
  return options;
}

/**
 * The effective generator configuration of a request: what a generation or a run freezes, so a retry
 * or a resume runs the same settings. The content source resolves each default.
 * @param {Object} request - {@link requestOf}.
 * @returns {Promise<Object>}
 * @throws {Error} 400 for a value no generator option takes.
 * @memberof CyberiaSagaWorkflow
 */
export const effectiveRequest = async (request) => (await checkRequest(request)).effective;

/**
 * Sets the narrative context of the next generation. The premise is an input of the initial
 * generation: it changes only while the newest revision is empty, and the write holds only while no
 * newer revision lands.
 * @param {Object} params
 * @param {Object} params.models - {@link workflowModels}.
 * @param {string} params.id
 * @param {Object} params.body - The context fields to set.
 * @param {string} params.actor
 * @returns {Promise<Object>} {@link readWorkflow}.
 * @throws {Error} 400 for another saga code; 409 for a premise change of a revision with definitions.
 * @memberof CyberiaSagaWorkflow
 */
export async function updateContext({ models, id, body, actor }) {
  const workflow = await findWorkflow(models, id, LIGHT);
  assertOpen(workflow, 'metadata');
  const context = contextOf(body);
  if (context.saga && context.saga.code !== workflow.sagaCode)
    throw httpError(400, `The workflow authors saga ${workflow.sagaCode}: its code does not change`);
  const newest = workflow.candidates.at(-1);
  const premise = context.prompt !== undefined && context.prompt !== (workflow.context?.prompt ?? '');
  if (premise && newest?.definitions > 0)
    throw httpError(
      409,
      `Revision ${newest.revision} holds definitions, which give its narrative: the premise changes only while the package is empty. Use Rework with AI to change its narrative`,
    );
  if (hasContentSources()) await checkRequest(requestOf({ ...workflow.context, ...context }));
  const { matchedCount } = await models.CyberiaSagaWorkflow.updateOne(
    { _id: id, ...(premise && newest && { 'candidates.revision': { $not: { $gt: newest.revision } } }) },
    {
      $set: Object.fromEntries(Object.entries(context).map(([key, value]) => [`context.${key}`, value])),
      $push: { history: historyEntry('context.updated', actor, Object.keys(context).join(', ')) },
    },
    { runValidators: true },
  );
  if (matchedCount === 0) throw httpError(409, 'The workflow changed meanwhile: review it again');
  return await readWorkflow(models, id);
}

/**
 * The revisions a workflow drops to keep {@link CANDIDATE_LIMIT}: the oldest, never the approved one
 * or the newest generated one.
 * @param {Object[]} candidates - Candidate metadata, oldest first.
 * @param {Object|null} approval
 * @returns {number[]}
 * @memberof CyberiaSagaWorkflow
 */
export function droppedRevisions(candidates, approval) {
  const generated = candidates.filter(({ kind }) => kind === 'generated').at(-1)?.revision;
  const keep = new Set([approval?.revision, generated, candidates.at(-1)?.revision]);
  const droppable = candidates.filter(({ revision }) => !keep.has(revision));
  return droppable.slice(0, Math.max(0, candidates.length - CANDIDATE_LIMIT)).map(({ revision }) => revision);
}

/**
 * Appends a candidate: the next revision of the workflow. A package and drafts equal to the newest
 * candidate add nothing; a package of another saga is refused.
 * @param {Object} params
 * @param {Object} params.models - {@link workflowModels}.
 * @param {string} params.id
 * @param {Object} params.pkg - The package.
 * @param {Object[]} [params.drafts] - Its world drafts: {@link checkDrafts}.
 * @param {string} params.kind - One of the model's `CANDIDATE_KINDS`.
 * @param {string} params.actor
 * @param {number|null} [params.parent] - The revision the package comes from.
 * @param {number|null} [params.generation] - The generation that made it.
 * @param {number|null} [params.newest] - The revision that must still be the newest: a package the
 *   system made never buries a revision a moderator saved meanwhile.
 * @param {Object} [params.fence] - What else must hold on the workflow for the write to land: the
 *   worker that made the package still runs it.
 * @returns {Promise<Object>} The candidate metadata.
 * @throws {Error} 400 for a package too large or of another saga; 409 when `newest` is no longer the
 *   newest, or the fence no longer holds.
 * @memberof CyberiaSagaWorkflow
 */
export async function appendCandidate({
  models,
  id,
  pkg,
  kind,
  actor,
  parent = null,
  generation = null,
  newest: expected = null,
  fence = {},
  drafts = [],
}) {
  checkPackageSize(pkg, drafts);
  const digest = candidateDigest(pkg, drafts);
  for (let attempt = 0; attempt < 3; attempt++) {
    const workflow = await findWorkflow(models, id, {
      sagaCode: 1,
      candidates: { revision: 1, kind: 1, digest: 1 },
      approval: 1,
      'proceduralRun.basis': 1,
      dependencies: 1,
      stale: 1,
    });
    assertOpen(workflow, 'metadata');
    if (codeOf(pkg) !== workflow.sagaCode)
      throw httpError(400, `The package composes saga ${codeOf(pkg) || 'without a code'}, not ${workflow.sagaCode}`);
    const newest = workflow.candidates.at(-1);
    if (newest?.digest === digest) return newest;
    if (expected !== null && newest?.revision !== expected)
      throw httpError(
        409,
        `Revision ${newest.revision} was saved after revision ${expected}: the package does not replace it`,
      );
    const revision = (newest?.revision ?? 0) + 1;
    const at = new Date();
    const candidate = candidateOf(pkg, { revision, kind, generation, parent, actor, at }, drafts);
    const { modifiedCount } = await models.CyberiaSagaWorkflow.updateOne(
      {
        _id: id,
        'candidates.revision': { $ne: revision },
        $nor: [{ 'approval.revision': newest?.revision, 'dependencies.revision': newest?.revision }],
        stale: null,
        ...fence,
      },
      {
        $push: {
          candidates: candidate,
          history: historyEntry('candidate.saved', actor, `revision ${revision} (${kind}) ${digest}`, at),
        },
      },
    );
    if (modifiedCount === 0) {
      if (!(await models.CyberiaSagaWorkflow.exists({ _id: id, ...fence })))
        throw httpError(409, 'The work that made this package stopped: the package is discarded');
      continue;
    }
    const dropped = droppedRevisions([...workflow.candidates, candidate], workflow.approval);
    if (dropped.length > 0)
      await models.CyberiaSagaWorkflow.updateOne(
        { _id: id },
        { $pull: { candidates: { revision: { $in: dropped } } } },
      );
    return candidateMeta(candidate);
  }
  throw httpError(409, 'Another save took the revision meanwhile: reload the workflow');
}

/**
 * Saves a moderator's package and world drafts as the next candidate. A body without `drafts` keeps the
 * drafts of its parent; `drafts` replaces them, so a moderator edits or rejects each draft. It changes
 * nothing outside the workflow.
 * @param {Object} params
 * @param {Object} params.models - {@link workflowModels}.
 * @param {string} params.id
 * @param {{package:Object, drafts?:Object[], parent?:number}} params.body
 * @param {string} params.actor
 * @returns {Promise<Object>} {@link readWorkflow}.
 * @throws {Error} 400 for a package that is not an object or a malformed draft.
 * @memberof CyberiaSagaWorkflow
 */
export async function saveCandidate({ models, id, body = {}, actor }) {
  if (!isPlainObject(body.package)) throw httpError(400, 'The package must be a JSON object');
  const parent = body.parent ?? null;
  const drafts =
    body.drafts !== undefined
      ? checkDrafts(body.drafts)
      : parent !== null
        ? (await readCandidate(models, id, parent)).drafts
        : [];
  await appendCandidate({ models, id, pkg: body.package, drafts, kind: 'edited', actor, parent });
  return await readWorkflow(models, id);
}

/** A JSON path of a field path the content rules name: `steps[0].type` → `['steps', 0, 'type']`. */
const fieldPath = (field) =>
  field
    .split(/\.|\[(\d+)\]/)
    .filter((part) => part !== undefined && part !== '')
    .map((part) => (/^\d+$/.test(part) ? Number(part) : part));

/**
 * The findings of a check, each with the JSON path of the package it concerns: the definition its id
 * names, and the field its message starts with when the definition holds that field. Every other
 * field of a finding stays.
 * @param {Object} pkg
 * @param {Array<{id:string,message:string}>} findings
 * @returns {Array<{id:string,message:string,path:Array<string|number>}>}
 * @memberof CyberiaSagaWorkflow
 */
export function findingPaths(pkg, findings) {
  const definitions = Array.isArray(pkg?.definitions) ? pkg.definitions : [];
  return findings.map((finding) => {
    const { id, message } = finding;
    const field = /^([A-Za-z][\w]*(?:\[\d+\]|\.[A-Za-z][\w]*)*)\s/.exec(message)?.[1] ?? '';
    const index = definitions.findIndex((definition) => definition?.id === id);
    if (index < 0) {
      const root = field.split(/[.[]/)[0];
      return { ...finding, path: isPlainObject(pkg) && root in pkg ? fieldPath(field) : [] };
    }
    const relative = field && field.split(/[.[]/)[0] in definitions[index] ? fieldPath(field) : [];
    return { ...finding, path: ['definitions', index, ...relative] };
  });
}

/** The fields that name the entries of a list: a definition by its `id`, an item policy by its `itemId`. */
const ENTRY_KEYS = Object.freeze(['id', 'itemId']);

/** The field that names each entry of a list once, or undefined. */
const entryKey = (list) =>
  Array.isArray(list) && list.length > 0
    ? ENTRY_KEYS.find(
        (key) =>
          list.every((entry) => isPlainObject(entry) && typeof entry[key] === 'string') &&
          new Set(list.map((entry) => entry[key])).size === list.length,
      )
    : undefined;

/**
 * The differences between two JSON values: each changed, added or removed path. Two lists whose
 * entries one field names once each ({@link ENTRY_KEYS}) pair their entries by it.
 * @param {*} before
 * @param {*} after
 * @param {Array<string|number>} [at]
 * @returns {Array<{path:Array<string|number>, op:'add'|'remove'|'change', before?:*, after?:*}>}
 * @memberof CyberiaSagaWorkflow
 */
export function jsonDiff(before, after, at = []) {
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  const key = entryKey(before);
  if (key && key === entryKey(after)) {
    const old = new Map(before.map((entry) => [entry[key], entry]));
    const next = new Map(after.map((entry) => [entry[key], entry]));
    return [
      ...before
        .filter((entry) => !next.has(entry[key]))
        .map((entry) => ({ path: [...at, entry[key]], op: 'remove', before: entry })),
      ...after.flatMap((entry) =>
        old.has(entry[key])
          ? jsonDiff(old.get(entry[key]), entry, [...at, entry[key]])
          : [{ path: [...at, entry[key]], op: 'add', after: entry }],
      ),
    ];
  }
  if (isPlainObject(before) && isPlainObject(after))
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((key) =>
      !(key in after)
        ? [{ path: [...at, key], op: 'remove', before: before[key] }]
        : !(key in before)
          ? [{ path: [...at, key], op: 'add', after: after[key] }]
          : jsonDiff(before[key], after[key], [...at, key]),
    );
  if (Array.isArray(before) && Array.isArray(after))
    return Array.from({ length: Math.max(before.length, after.length) }, (_, index) =>
      index >= after.length
        ? [{ path: [...at, index], op: 'remove', before: before[index] }]
        : index >= before.length
          ? [{ path: [...at, index], op: 'add', after: after[index] }]
          : jsonDiff(before[index], after[index], [...at, index]),
    ).flat();
  return [{ path: at, op: 'change', before, after }];
}

/**
 * The differences between a package and a candidate.
 * @param {Object} params
 * @param {Object} params.models - {@link workflowModels}.
 * @param {string} params.id
 * @param {{package:Object, revision:number}} params.body
 * @returns {Promise<{revision:number, total:number, entries:Object[]}>} At most {@link DIFF_LIMIT} entries.
 * @memberof CyberiaSagaWorkflow
 */
export async function diffCandidate({ models, id, body = {} }) {
  if (!isPlainObject(body.package)) throw httpError(400, 'The package must be a JSON object');
  const candidate = await readCandidate(models, id, body.revision);
  const entries = jsonDiff(candidate.package, body.package);
  return { revision: candidate.revision, total: entries.length, entries: entries.slice(0, DIFF_LIMIT) };
}

/**
 * The semantic input of the report of a package: the package as the content source checks and
 * compiles it, with its world drafts over it ({@link withDrafts}).
 * @param {{package:Object, drafts?:Object[], source:Object}} input - `source` names where the package
 *   is: a candidate `{ kind, revision, digest }`, or a proposal `{ kind, attempt }`.
 * @param {typeof checkSagaPackage} [check]
 * @returns {Promise<Object>}
 * @memberof CyberiaSagaWorkflow
 */
export async function packageSemantic({ package: pkg, drafts = [], source }, check = checkSagaPackage) {
  const result = await check(pkg);
  return {
    code: codeOf(pkg),
    source,
    findings: findingPaths(pkg, result.findings),
    compiled: withDrafts(result.compiled ?? null, drafts),
    drafts,
    context: result.context ?? {
      definitions: {},
      sources: {},
      labels: {},
      entities: {},
      references: {},
      referencedBy: {},
    },
    package: pkg,
  };
}

/**
 * The semantic input of the report of a candidate ({@link packageSemantic}), and the exclusions of its
 * workflow.
 * @param {Object} models - {@link workflowModels}.
 * @param {string} id
 * @param {number|string} [revision] - The newest candidate by default.
 * @param {typeof checkSagaPackage} [check]
 * @returns {Promise<{semantic:Object, exclusions:Object[]}>}
 * @throws {Error} 404 when the workflow has no candidate.
 * @memberof CyberiaSagaWorkflow
 */
export async function candidateSemantic(models, id, revision, check = checkSagaPackage) {
  const workflow = await findWorkflow(models, id, { exclusions: 1, 'candidates.revision': 1 });
  const target = revision ? Number(revision) : workflow.candidates.at(-1)?.revision;
  if (!target) throw httpError(404, 'The workflow has no candidate yet: generate or save one');
  const { package: pkg, drafts, revision: read, digest } = await readCandidate(models, id, target);
  return {
    semantic: await packageSemantic(
      { package: pkg, drafts, source: { kind: 'candidate', revision: read, digest } },
      check,
    ),
    exclusions: workflow.exclusions,
  };
}

/**
 * Leaves a dependency of the report out on purpose, with the reason, or takes it back with an empty reason.
 * @param {Object} params
 * @param {Object} params.models - {@link workflowModels}.
 * @param {string} params.id
 * @param {{key:string, reason?:string}} params.body - The key of a report row.
 * @param {string} params.actor
 * @returns {Promise<Object>} {@link readWorkflow}.
 * @memberof CyberiaSagaWorkflow
 */
export async function setExclusion({ models, id, body = {}, actor }) {
  const key = typeof body.key === 'string' ? body.key.trim() : '';
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (!key) throw httpError(400, 'Name the report row to exclude');
  assertOpen(await findWorkflow(models, id), 'metadata');
  const at = new Date();
  await models.CyberiaSagaWorkflow.updateOne({ _id: id }, { $pull: { exclusions: { key } } });
  await models.CyberiaSagaWorkflow.updateOne(
    { _id: id },
    {
      $push: {
        ...(reason && { exclusions: { key, reason, actor, at } }),
        history: historyEntry(
          reason ? 'exclusion.set' : 'exclusion.removed',
          actor,
          reason ? `${key}: ${reason}` : key,
          at,
        ),
      },
    },
    { runValidators: true },
  );
  return await readWorkflow(models, id);
}
