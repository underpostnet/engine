/**
 * Mongoose model for the CyberiaSagaWorkflow API: the Saga Engine workflow of one moderator on one
 * saga. The pair `createdBy` (the moderator) and `sagaCode` is unique: one workflow per moderator and
 * saga, and its saga code never changes.
 *
 * A workflow holds workflow data only: the narrative context, the generations of the semantic
 * generator with their stage results, the candidate packages, the last validation, the approval it
 * gives a valid revision, the dependencies a moderator excludes and the history.
 *
 * A generation is a durable job a worker runs under a lease, one step at a time: the theme, the six
 * stages and the package. Its request is frozen when it is queued, and each step records the model
 * call it made. Candidates are append-only: a generation or a save adds a revision and never changes one.
 *
 * Four automatic runs hold the operational state: the AI metadata run, the procedural run of the
 * approved revision, the world topology run and the publication. Each holds its plan as steps, its
 * lease, its events and its summary, and never holds content: what it makes is a generation, a
 * candidate, or a write of another domain under that domain's own guard.
 *
 * The world topology candidate holds the topology fields of each world and universe the approved
 * revision needs, and the live revision each one starts from. Each write moves its revision; the
 * topology approval binds one revision and its digest.
 *
 * @module src/api/cyberia-saga-workflow/cyberia-saga-workflow.model.js
 * @namespace CyberiaSagaWorkflowModel
 */
import { Schema, model } from 'mongoose';
import {
  AUTO_RUN_STATUS,
  AUTO_RUN_STEP_STATUS,
  REPAIR_OUTCOMES,
  SAGA_FAILURE_CATEGORIES,
} from '../../client/components/cyberia/SharedDefaultsCyberia.js';

/**
 * The statuses of a generation: it runs `queued`, `running`, then `completed`, `failed` or `cancelled`.
 * The run that started it holds it `paused` between two steps. A repair or a rework ends `proposed`;
 * a moderator accepts it (`completed`) or rejects it (`rejected`), and a newer generation rejects it.
 * @constant {ReadonlyArray<string>}
 * @memberof CyberiaSagaWorkflowModel
 */
export const GENERATION_STATUS = Object.freeze([
  'queued',
  'running',
  'paused',
  'proposed',
  'completed',
  'rejected',
  'failed',
  'cancelled',
]);

/**
 * The statuses of a generation that is not over: one of them at a time per workflow.
 * @constant {ReadonlyArray<string>}
 * @memberof CyberiaSagaWorkflowModel
 */
export const ACTIVE_GENERATION = Object.freeze(['queued', 'running', 'paused']);

/**
 * Why a generation failed: the generator refuses its request, its package fails the content rules, a
 * moderator saved a newer candidate while it ran, its proposal changes nothing, a repair clears none of
 * the findings it targets, or a step failed on each try.
 * @constant {ReadonlyArray<string>}
 * @memberof CyberiaSagaWorkflowModel
 */
export const GENERATION_FAILURES = Object.freeze(['refused', 'invalid', 'stale', 'unchanged', 'unresolved', 'step']);

/**
 * Where a candidate comes from: the package of the content source it opened, the stable publication of
 * the saga, the empty package of a new saga, a package a moderator uploaded, a migration to the current
 * schema, a composition repair, a generation, or a moderator edit.
 * @constant {ReadonlyArray<string>}
 * @memberof CyberiaSagaWorkflowModel
 */
export const CANDIDATE_KINDS = Object.freeze([
  'content',
  'published',
  'shell',
  'uploaded',
  'migrated',
  'composed',
  'generated',
  'edited',
  'cleaned',
]);

/**
 * The domains a world draft of a candidate changes: a market profile, an economy with its item rows,
 * and the economy the target world runs (its conf).
 * @constant {ReadonlyArray<string>}
 * @memberof CyberiaSagaWorkflowModel
 */
export const DRAFT_DOMAINS = Object.freeze(['market', 'economy', 'conf']);

/**
 * The recorded actions of a workflow. A `run.*` entry names the run in its detail.
 * @constant {ReadonlyArray<string>}
 * @memberof CyberiaSagaWorkflowModel
 */
export const HISTORY_ACTIONS = Object.freeze([
  'workflow.created',
  'workflow.reset',
  'workflow.stale',
  'workflow.consolidated',
  'context.updated',
  'generation.queued',
  'generation.step_done',
  'generation.step_failed',
  'generation.completed',
  'generation.failed',
  'generation.cancel_requested',
  'generation.cancelled',
  'generation.paused',
  'generation.retried',
  'generation.proposed',
  'generation.accepted',
  'generation.rejected',
  'candidate.saved',
  'candidate.prepared',
  'candidate.validated',
  'candidate.approved',
  'exclusion.set',
  'exclusion.removed',
  'procedural.approved',
  'topology.generated',
  'topology.saved',
  'topology.confirmed',
  'topology.approved',
  'review.approved',
  'draft.saved',
  'runtime.reload',
  'run.started',
  'run.paused',
  'run.resumed',
  'run.stop_requested',
  'run.ended',
  'run.reset',
]);

/**
 * The automatic runs of a workflow, each with the phases of its steps in order. The metadata run
 * generates or repairs a revision with the AI; the procedural run gives the approved revision its renders and map
 * populations; the topology run proposes the worlds and universes of the saga; the publication writes
 * the reviewed result to the database, makes it stable and asks each live game server to reload.
 * @constant {Readonly<Object<string,ReadonlyArray<string>>>}
 * @memberof CyberiaSagaWorkflowModel
 */
export const SAGA_RUN_PHASES = Object.freeze({
  metadata: Object.freeze(['audit', 'migrate', 'compose', 'generate', 'check', 'validate']),
  procedural: Object.freeze(['preflight', 'stage', 'renders', 'visual', 'providers', 'validate', 'readiness']),
  topology: Object.freeze(['preflight', 'instance', 'universe', 'validate']),
  publication: Object.freeze([
    'preflight',
    'renders',
    'populations',
    'saga',
    'providers',
    'audio',
    'instances',
    'universes',
    'verify',
    'listing',
    'stable',
    'reload',
  ]),
});

/**
 * The field of each run on a workflow, in the order of the workflow.
 * @constant {Readonly<Object<string,string>>}
 * @memberof CyberiaSagaWorkflowModel
 */
export const SAGA_RUN_FIELDS = Object.freeze({
  metadata: 'metadataRun',
  procedural: 'proceduralRun',
  topology: 'topologyRun',
  publication: 'publicationRun',
});

/**
 * The levels of a finding of a step: a `blocker` keeps the saga from review, a `decision` waits for a
 * moderator choice, a `warning` informs the review, and `info` records what the step did.
 * @constant {ReadonlyArray<string>}
 * @memberof CyberiaSagaWorkflowModel
 */
export const SAGA_RUN_FINDINGS = Object.freeze(['blocker', 'decision', 'warning', 'info']);

/** The events a run keeps; the oldest go first. */
export const SAGA_RUN_EVENT_LIMIT = 1000;

const text = (max) => ({ type: String, trim: true, default: '', maxlength: max });

/**
 * The narrative context of the saga: what the moderator asks the generator for. The narrative options
 * travel with each LLM request, and its frozen request records them.
 */
const ContextSchema = new Schema(
  {
    prompt: text(4000),
    saga: { code: text(64), name: text(200), description: text(2000) },
    reuse: { type: [{ type: String, trim: true, maxlength: 200 }], default: [] },
    sagas: { type: [{ type: String, trim: true, maxlength: 64 }], default: [] },
  },
  { _id: false },
);

/** The model call of a generator step: what it asked for and when, never the prompt. */
const CallSchema = new Schema(
  {
    template: { type: String, default: '' },
    purpose: { type: String, default: '' },
    targets: { type: [String], default: [] },
    promptDigest: { type: String, default: '' },
    sentAt: { type: Date, default: null },
    respondedAt: { type: Date, default: null },
    added: { type: [String], default: [] },
    removed: { type: [String], default: [] },
    changed: { type: [String], default: [] },
    failedAt: { type: Date, default: null },
    // The tries it took, the tokens the API reported and their estimated cost at the price list it names:
    // null until the API reports them.
    attempts: { type: Number, default: null },
    usage: {
      type: new Schema(
        { inputTokens: Number, outputTokens: Number, cacheReadTokens: Number, cacheWriteTokens: Number },
        { _id: false },
      ),
      default: null,
    },
    cost: { type: new Schema({ usd: Number, pricing: String }, { _id: false }), default: null },
    // The provider and the model that answered, and why the answer ended.
    provider: { type: String, default: '' },
    model: { type: String, default: '' },
    stopReason: { type: String, default: '' },
  },
  { _id: false },
);

const StepSchema = new Schema(
  {
    id: { type: String, required: true },
    status: { type: String, enum: ['queued', 'running', 'done', 'failed'], default: 'queued' },
    attempts: { type: Number, default: 0 },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
    error: { type: String, default: '' },
    log: { type: [String], default: [] },
    call: { type: CallSchema, default: null },
    // The calls of the earlier attempts of the step: their usage and cost count too.
    calls: { type: [CallSchema], default: [] },
  },
  { _id: false },
);

const GenerationSchema = new Schema(
  {
    attempt: { type: Number, required: true, min: 1 },
    status: { type: String, enum: GENERATION_STATUS, default: 'queued' },
    // The request the generator runs and where it ran from: frozen when the generation is queued.
    request: { type: Schema.Types.Mixed, required: true },
    provenance: {
      contentVersion: { type: String, default: '' },
      artifactSchema: { type: Number, default: null },
      artifactRevision: { type: String, default: '' },
      checkoutRevision: { type: String, default: '' },
      // SHA-256 of the runtime contract the generator validates against.
      contract: { type: String, default: '' },
    },
    // The generator state after the last step done: the stage results a retry resumes from.
    state: { type: Schema.Types.Mixed, required: true },
    steps: { type: [StepSchema], default: [] },
    lease: { holder: { type: String, default: '' }, expiresAt: { type: Date, default: null } },
    // The last sign of life of the worker that runs a step.
    heartbeatAt: { type: Date, default: null },
    cancelRequestedAt: { type: Date, default: null },
    // The run that started it paused: the generation stops before its next step.
    pauseRequestedAt: { type: Date, default: null },
    // `code` names why it failed: `refused` request, `invalid` package, `stale` base, an `unchanged` package, a
    // repair that cleared no finding it targets (`unresolved`), or a `step` that kept failing.
    error: {
      message: { type: String, default: '' },
      code: { type: String, enum: ['', ...GENERATION_FAILURES], default: '' },
      retryable: { type: Boolean, default: false },
      at: { type: Date, default: null },
    },
    candidate: { type: Number, default: null },
    // The content findings of a package that failed them: it never becomes a candidate.
    findings: { type: [{ id: String, message: String, _id: false }], default: [] },
    // When a step that failed on a transient error runs again.
    retryAt: { type: Date, default: null },
    // The newest candidate when it was queued: its package becomes a candidate only while that one is newest.
    newest: { type: Number, default: null },
    // A completion: the candidate revision whose package it completes, and the metadata run that asked.
    baseRevision: { type: Number, default: null },
    runId: { type: String, default: '' },
    // The key of what a metadata run or a repair asked: the same key is never asked again.
    requestKey: { type: String, default: '' },
    // How a repair ended (REPAIR_OUTCOMES), by the finding ids it targets, and the paths it changed.
    outcome: {
      type: new Schema(
        {
          status: { type: String, enum: Object.keys(REPAIR_OUTCOMES) },
          asked: { type: Number, default: 0 },
          resolved: { type: [String], default: [] },
          remaining: { type: [String], default: [] },
          changed: { type: Number, default: 0 },
          reason: { type: String, default: '' },
        },
        { _id: false },
      ),
      default: null,
    },
    createdBy: { type: String, required: true },
    createdAt: { type: Date, required: true },
    finishedAt: { type: Date, default: null },
    // Who accepted or rejected its proposal, and when.
    decidedBy: { type: String, default: '' },
    decidedAt: { type: Date, default: null },
  },
  { _id: false },
);

/**
 * Why the world of a saga belongs to the universe of its topology candidate: a live universe holds it
 * (`member`), a moderator chose it (`chosen`), it holds the worlds the saga places content in
 * (`related`), or it is the universe of the world's own code (`own`).
 * @constant {ReadonlyArray<string>}
 * @memberof CyberiaSagaWorkflowModel
 */
export const UNIVERSE_ORIGINS = Object.freeze(['member', 'chosen', 'related', 'own']);

/** A world document a candidate creates or updates in the target world, in the shape its owner stores. */
const DraftSchema = new Schema(
  {
    domain: { type: String, enum: DRAFT_DOMAINS, required: true },
    // The stable code: of the market or the economy, or of the world for a conf.
    code: { type: String, required: true },
    // The whole market profile, the whole economy with its `items`, or `{ economyCode }` for a conf.
    data: { type: Schema.Types.Mixed, required: true },
    reason: { type: String, default: '' },
    // What the store held when the draft was made: the revision of the market or the economy, null when
    // absent; the economy code of the conf.
    base: { type: Schema.Types.Mixed, default: null },
  },
  { _id: false, minimize: false },
);

const CandidateSchema = new Schema(
  {
    revision: { type: Number, required: true, min: 1 },
    kind: { type: String, enum: CANDIDATE_KINDS, required: true },
    package: { type: Schema.Types.Mixed, required: true },
    drafts: { type: [DraftSchema], default: [] },
    // sha256 of the canonical JSON of the package, and of its drafts when it holds any.
    digest: { type: String, required: true },
    // What a list shows of the package, which never changes.
    sagaCode: { type: String, default: '' },
    name: { type: String, default: '' },
    color: { type: String, default: '' },
    definitions: { type: Number, default: 0 },
    generation: { type: Number, default: null },
    parent: { type: Number, default: null },
    actor: { type: String, required: true },
    at: { type: Date, required: true },
  },
  { _id: false, minimize: false },
);

/**
 * One world or universe of a topology candidate: the topology fields it publishes (`document`), the
 * live revision it starts from (`baseRevision`, null for a document the publication creates) with its
 * topology fields then (`base`), and its own revision for each save.
 */
const TopologyEntrySchema = new Schema(
  {
    code: { type: String, required: true },
    baseRevision: { type: Number, default: null },
    base: { type: Schema.Types.Mixed, default: null },
    document: { type: Schema.Types.Mixed, required: true },
    revision: { type: Number, required: true, min: 1 },
    savedBy: { type: String, default: '' },
    savedAt: { type: Date, required: true },
  },
  { _id: false, minimize: false },
);

/**
 * The world topology candidate of the approved revision. `source` names what it reads: the approved
 * revision, the procedural run and the fingerprint of the maps, worlds and universes. `universe` is the
 * universe the world of the saga belongs to, and why. `decisions` are what the proposals chose
 * automatically, `edits` who changed what, and `checks` the checks of its last write or run.
 */
const TopologySchema = new Schema(
  {
    revision: { type: Number, required: true, min: 1 },
    digest: { type: String, required: true },
    source: {
      type: new Schema({ revision: Number, digest: String, procedural: String, fingerprint: String }, { _id: false }),
      required: true,
    },
    runId: { type: String, default: '' },
    universe: {
      type: new Schema(
        { code: { type: String, required: true }, origin: { type: String, enum: UNIVERSE_ORIGINS, required: true } },
        { _id: false },
      ),
      default: null,
    },
    instances: { type: [TopologyEntrySchema], default: [] },
    universes: { type: [TopologyEntrySchema], default: [] },
    decisions: { type: [Schema.Types.Mixed], default: [] },
    checks: { type: Schema.Types.Mixed, default: null },
    edits: {
      type: [
        new Schema(
          { revision: Number, action: String, target: { type: String, default: '' }, actor: String, at: Date },
          { _id: false },
        ),
      ],
      default: [],
    },
  },
  { _id: false, minimize: false },
);

/**
 * @typedef {Object} CyberiaSagaWorkflow
 * @property {string} sagaCode - The saga of the workflow: every candidate composes it.
 * @property {string} createdBy - The moderator the workflow belongs to.
 * @property {Object|null} baseline - The package the workflow opened on: an uploaded package, the content
 *   source, the stable publication of the saga or the empty package, with its digest, and the stable
 *   publication it writes over.
 * @property {Object} context - The narrative context of the saga: premise, identity, reuse and related sagas.
 * @property {Object[]} generations - Each generation, with its frozen request, steps and state.
 * @property {Object[]} candidates - Each candidate package, by revision.
 * @property {Object|null} validation - The last validation: the revision, digest, blocking findings, warnings, the
 *   findings a repair corrects, the procedural input, the items it prepared, the content artifact and runtime contract it read, and when.
 * @property {Object|null} approval - The revision a validation found valid: the one the procedural run
 *   works on.
 * @property {Object|null} dependencies - The baseline of the live dependencies the first procedural run of
 *   the approved revision recorded: the approved `revision`, the `scope`, each entry and their digest.
 * @property {Object[]} exclusions - The dependencies a moderator leaves out, with the reason.
 * @property {Object|null} metadataRun - The metadata run that runs or ran.
 * @property {Object|null} proceduralRun - The procedural run that runs or ran.
 * @property {Object|null} proceduralApproval - The procedural candidate a moderator approved: the run and
 *   the snapshot of its readiness check.
 * @property {Object|null} topology - The world topology candidate of the approved revision.
 * @property {Object|null} topologyApproval - The topology candidate revision a moderator approved.
 * @property {Object|null} reviewApproval - The Final Review a moderator approved: the candidate, the
 *   procedural run and snapshot, the topology candidate, the review, impact and publication plan
 *   digests, and the provider cells, shared maps and listed worlds the publication applies.
 * @property {Object|null} topologyRun - The world topology run that runs or ran.
 * @property {Object|null} publicationRun - The publication that runs or ran.
 * @property {Object|null} stale - When a live dependency changed after the baseline, and each change: only
 *   a reset continues.
 * @property {Object[]} history - Who did what, when.
 * @memberof CyberiaSagaWorkflowModel
 */
const RunFindingSchema = new Schema(
  {
    level: { type: String, required: true, enum: SAGA_RUN_FINDINGS },
    message: { type: String, required: true },
    ref: { type: String, default: '' },
  },
  { _id: false },
);

/**
 * Why a step stopped: a retryable failure, or a refusal of one of {@link SAGA_FAILURE_CATEGORIES}, with
 * the editor link of the resource that holds it.
 */
const RunErrorSchema = new Schema(
  {
    message: { type: String, required: true },
    retryable: { type: Boolean, default: false },
    category: { type: String, enum: ['', ...Object.keys(SAGA_FAILURE_CATEGORIES)], default: '' },
    link: { type: Schema.Types.Mixed, default: null },
    at: { type: Date },
  },
  { _id: false },
);

/** One operation of an automatic run: what it does and why, what it decided, read and wrote. */
const RunStepSchema = new Schema(
  {
    id: { type: String, required: true },
    phase: { type: String, required: true, enum: [...new Set(Object.values(SAGA_RUN_PHASES).flat())] },
    kind: { type: String, required: true },
    subject: { type: String, default: '' },
    title: { type: String, required: true },
    reason: { type: String, default: '' },
    status: { type: String, required: true, enum: AUTO_RUN_STEP_STATUS, default: 'pending' },
    decision: { type: String, default: '' },
    // The steps that run first: this step waits until each one is done or skipped.
    after: { type: [String], default: [] },
    // A required step: a moderator fixes it, never skips it.
    required: { type: Boolean, default: false },
    attempts: { type: Number, default: 0, min: 0 },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
    nextAttemptAt: { type: Date, default: null },
    output: { type: Schema.Types.Mixed, default: null },
    // The operation of a publication step: its domain, resources, expected versions and payload digest.
    operation: { type: Schema.Types.Mixed, default: null },
    findings: { type: [RunFindingSchema], default: [] },
    error: { type: RunErrorSchema, default: null },
    skippedBy: { type: String, default: '' },
  },
  { _id: false, minimize: false },
);

const RunEventSchema = new Schema(
  {
    sequence: { type: Number, required: true, min: 1 },
    action: { type: String, required: true },
    actor: { type: String, required: true },
    subject: { type: String, default: '' },
    reason: { type: String, default: '' },
    detail: { type: Schema.Types.Mixed, default: null },
    at: { type: Date, required: true },
  },
  { _id: false },
);

/**
 * An automatic run of a workflow. A request writes it `queued`; a moderator writes only a resume and
 * a `request` to pause or stop, which the worker applies at its next checkpoint. Every other write is
 * the worker's, under a filter on `id` and `lease.holder`, so a worker that lost its lease changes
 * nothing. `config` is what the run froze: the generator configuration of a metadata run.
 */
const RunSchema = new Schema(
  {
    id: { type: String, required: true },
    status: { type: String, required: true, enum: AUTO_RUN_STATUS },
    requestedBy: { type: String, default: '' },
    requestedAt: { type: Date, required: true },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
    seed: { type: Number, required: true, min: 0 },
    config: { type: Schema.Types.Mixed, default: null },
    fingerprint: { type: String, default: '' },
    // The candidate the run works on, and the newest candidate it saw: a newer one a metadata run did not make plans it again.
    // A run after the procedural run names it (`procedural`); a run that writes a world names it (`world`).
    basis: {
      type: new Schema(
        { revision: Number, digest: String, newest: Number, procedural: String, world: String },
        { _id: false },
      ),
      required: true,
    },
    steps: { type: [RunStepSchema], default: [] },
    sequence: { type: Number, default: 0, min: 0 },
    events: { type: [RunEventSchema], default: [] },
    replans: { type: Number, default: 0, min: 0 },
    // The plans in a row that threw: the run fails after three.
    failures: { type: Number, default: 0, min: 0 },
    lease: {
      type: new Schema(
        { holder: { type: String, required: true }, expiresAt: { type: Date, required: true } },
        { _id: false },
      ),
      default: null,
    },
    request: {
      type: new Schema(
        {
          action: { type: String, required: true, enum: ['pause', 'stop'] },
          by: { type: String, default: '' },
          at: { type: Date, required: true },
        },
        { _id: false },
      ),
      default: null,
    },
    waiting: {
      type: new Schema(
        { stepId: { type: String, required: true }, reason: { type: String, default: '' } },
        { _id: false },
      ),
      default: null,
    },
    summary: { type: Schema.Types.Mixed, default: null },
    error: { type: RunErrorSchema, default: null },
  },
  { _id: false },
);

const CyberiaSagaWorkflowSchema = new Schema(
  {
    sagaCode: { type: String, trim: true, required: true, maxlength: 64, immutable: true },
    baseline: {
      type: new Schema(
        {
          kind: { type: String, enum: ['content', 'published', 'shell', 'uploaded'], required: true },
          digest: { type: String, required: true },
          // The stable publication the next publication of the workflow writes over.
          stable: {
            type: new Schema({ digest: String, publicationId: String, revision: Number }, { _id: false }),
            default: null,
          },
        },
        { _id: false },
      ),
      default: null,
    },
    context: { type: ContextSchema, default: () => ({}) },
    generations: { type: [GenerationSchema], default: [] },
    candidates: { type: [CandidateSchema], default: [] },
    validation: {
      type: new Schema(
        {
          revision: Number,
          digest: String,
          ok: Boolean,
          findings: { type: Schema.Types.Mixed, default: [] },
          warnings: { type: Schema.Types.Mixed, default: [] },
          // The findings a repair corrects: the errors, and the warnings that name a saga definition.
          repairs: { type: Number, default: 0 },
          // The procedural input of the revision, and the items the validation bound from the content artifact.
          readiness: { type: Schema.Types.Mixed, default: null },
          prepared: { type: Schema.Types.Mixed, default: [] },
          contentDigest: { type: String, default: '' },
          contract: { type: String, default: '' },
          checkedAt: Date,
        },
        { _id: false },
      ),
      default: null,
    },
    approval: {
      type: new Schema(
        {
          revision: Number,
          digest: String,
          by: String,
          at: Date,
        },
        { _id: false },
      ),
      default: null,
    },
    exclusions: {
      type: [
        new Schema(
          {
            key: { type: String, required: true, trim: true, maxlength: 300 },
            reason: { type: String, required: true, trim: true, maxlength: 1000 },
            actor: { type: String, required: true },
            at: { type: Date, required: true },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    metadataRun: { type: RunSchema, default: null },
    proceduralRun: { type: RunSchema, default: null },
    dependencies: {
      type: new Schema(
        {
          revision: { type: Number, required: true },
          scope: { type: Schema.Types.Mixed, required: true },
          entries: { type: [Schema.Types.Mixed], default: [] },
          digest: { type: String, required: true },
          at: { type: Date, required: true },
        },
        { _id: false, minimize: false },
      ),
      default: null,
    },
    proceduralApproval: {
      type: new Schema({ runId: String, snapshot: String, dependencies: String, by: String, at: Date }, { _id: false }),
      default: null,
    },
    topology: { type: TopologySchema, default: null },
    topologyApproval: {
      type: new Schema(
        { revision: Number, digest: String, dependencies: String, by: String, at: Date },
        { _id: false },
      ),
      default: null,
    },
    topologyRun: { type: RunSchema, default: null },
    reviewApproval: {
      type: new Schema(
        {
          revision: Number,
          digest: String,
          proceduralRun: String,
          snapshot: String,
          topologyRevision: Number,
          topologyDigest: String,
          review: String,
          impact: String,
          providers: {
            type: [
              new Schema({ kind: String, code: String, mapCode: String, cellX: Number, cellY: Number }, { _id: false }),
            ],
            default: [],
          },
          maps: { type: [String], default: [] },
          list: { type: [String], default: [] },
          plan: String,
          dependencies: String,
          by: String,
          at: Date,
        },
        { _id: false },
      ),
      default: null,
    },
    publicationRun: { type: RunSchema, default: null },
    stale: {
      type: new Schema(
        { at: { type: Date, required: true }, changes: { type: [Schema.Types.Mixed], default: [] } },
        { _id: false },
      ),
      default: null,
    },
    history: {
      type: [
        new Schema(
          {
            action: { type: String, enum: HISTORY_ACTIONS, required: true },
            actor: { type: String, required: true },
            at: { type: Date, required: true },
            detail: { type: String, default: '' },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    createdBy: { type: String, required: true, immutable: true },
  },
  // A package or a draft keeps an empty object it holds: its digest covers it.
  { timestamps: true, minimize: false },
);

CyberiaSagaWorkflowSchema.index({ createdBy: 1, sagaCode: 1 }, { unique: true });
CyberiaSagaWorkflowSchema.index({ createdBy: 1, updatedAt: -1 });
CyberiaSagaWorkflowSchema.index({ 'generations.status': 1 });
for (const field of Object.values(SAGA_RUN_FIELDS))
  CyberiaSagaWorkflowSchema.index({ [`${field}.status`]: 1, [`${field}.lease.expiresAt`]: 1 });

const CyberiaSagaWorkflowModel = model('CyberiaSagaWorkflow', CyberiaSagaWorkflowSchema);
const ProviderSchema = CyberiaSagaWorkflowSchema;

export { CyberiaSagaWorkflowSchema, CyberiaSagaWorkflowModel, ProviderSchema };
