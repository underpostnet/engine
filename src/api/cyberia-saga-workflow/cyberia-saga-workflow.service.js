/**
 * CyberiaSagaWorkflow service: the workflow API of the Saga Engine. A moderator opens the one workflow
 * they have on a saga, sets its narrative context, generates candidates in the background, repairs or
 * reworks the newest one into a proposal it accepts or rejects, edits, diffs them, validates the newest
 * one (a valid revision becomes approved), reads the completeness
 * report of a candidate, runs the AI metadata run, runs the procedural run and the world topology run, adjusts and approves the topology
 * candidate (the Instance and Universe Studios edit it through the topology draft routes), reads and
 * approves the Final Review, runs the publication, edits a map draft in the saga draft context of the
 * Map Engine, resets a run, and resets or removes the workflow. Every route of a
 * workflow answers its own moderator only.
 *
 * @module src/api/cyberia-saga-workflow/cyberia-saga-workflow.service.js
 * @namespace CyberiaSagaWorkflowService
 */
import { DataQuery } from '../../runtime/express/storage/data-query.js';
import {
  diffCandidate,
  listWorkflows,
  readCandidate,
  readWorkflow,
  saveCandidate,
  setExclusion,
  updateContext,
  workflowModels,
} from '../../projects/cyberia/saga/saga-workflow.js';
import {
  openWorkflow,
  ownWorkflow,
  readSeed,
  removeWorkflow,
  resetWorkflow,
} from '../../projects/cyberia/saga/saga-workflow-lifecycle.js';
import {
  cancelGeneration,
  readGeneration,
  rejectProposal,
  retryGeneration,
  startGeneration,
} from '../../projects/cyberia/saga/saga-generation.js';
import { candidateReport } from '../../projects/cyberia/saga/saga-report.js';
import { checkWorkflow } from '../../projects/cyberia/saga/saga-dependencies.js';
import { generatorOptions } from '../../projects/cyberia/saga/content-cli.js';
import {
  getSagaRun,
  pauseSagaRun,
  resetSagaRun,
  sagaResetImpact,
  resumeSagaRun,
  sagaRunEvents,
  startSagaRun,
  stopSagaRun,
} from '../../projects/cyberia/saga/saga-auto-run.js';
import {
  acceptAndValidate,
  proposalReview,
  startAddition,
  startRepair,
  startRework,
  validateRevision,
} from '../../projects/cyberia/saga/saga-metadata-run.js';
import { applyCleanup, cleanupPreview } from '../../projects/cyberia/saga/saga-cleanup.js';
import { approveFinalReview, readFinalReview } from '../../projects/cyberia/saga/saga-final-review.js';
import { readMapDraft, saveMapDraft } from '../../projects/cyberia/saga/saga-editor-context.js';
import { readRuntime, reloadRuntime } from '../../projects/cyberia/saga/saga-runtime.js';
import {
  approveTopology,
  readTopology,
  saveTopologyDraft,
  topologyDraftView,
  topologyPortalConnect,
  topologyPortals,
  topologyWorldPicture,
} from '../../projects/cyberia/saga/saga-topology-review.js';
import { approveProcedural, readProceduralReview } from '../../projects/cyberia/saga/saga-procedural-review.js';

const actorOf = (req) => String(req.auth.user._id);
const paged = (page, { data, total }) => ({ data, total, page: page.page, totalPages: Math.ceil(total / page.limit) });

/** The models of a request on the workflow `:id` of its moderator, and that moderator. */
async function own(req, options) {
  const models = workflowModels(options);
  const actor = actorOf(req);
  await ownWorkflow(models, req.params.id, actor);
  return { models, id: req.params.id, actor };
}

class CyberiaSagaWorkflowService {
  /**
   * GET `/` (paginated, newest change first) or `/:id`: the workflows of the moderator, or one view, read
   * after a check of its live dependencies.
   */
  static get = async (req, res, options) => {
    if (req.params.id) {
      const { models, id } = await own(req, options);
      await checkWorkflow({ models, id, options });
      return await readWorkflow(models, id);
    }
    const page = DataQuery.parse(req.query);
    return paged(
      page,
      await listWorkflows(workflowModels(options), { ...page, query: { ...page.query, createdBy: actorOf(req) } }),
    );
  };

  /**
   * POST `/`: opens the workflow of the moderator on `{ sagaCode }`, or creates it with `{ context }` (a
   * blank saga) or `{ package }` (a JSON seed).
   */
  static post = async (req, res, options) =>
    await openWorkflow({ models: workflowModels(options), body: req.body, actor: actorOf(req) });

  /** GET `/seed/:code`: the seed the content source holds for a saga, to create the saga from. Creates nothing. */
  static seed = async (req) => readSeed(req.params.code);

  /** DELETE `/:id`: removes the workflow record; every resource of another domain stays. */
  static delete = async (req, res, options) => await removeWorkflow(await own(req, options));

  /**
   * POST `/:id/reset`: starts the workflow again at revision 1 under the same id and supersedes its open
   * map populations; live content stays.
   */
  static reset = async (req, res, options) => await resetWorkflow({ ...(await own(req, options)), options });

  /** PUT `/:id/context`: sets fields of the narrative context of the next generation. */
  static context = async (req, res, options) => await updateContext({ ...(await own(req, options)), body: req.body });

  /**
   * POST `/:id/generations`: queues the next generation; `{ repair: true }` a repair, `{ addition }` an
   * addition, `{ rework }` a rework.
   */
  static generate = async (req, res, options) =>
    req.body?.repair
      ? await startRepair({ ...(await own(req, options)), body: req.body, options })
      : req.body?.addition
        ? await startAddition({ ...(await own(req, options)), body: req.body, options })
        : req.body?.rework
          ? await startRework({ ...(await own(req, options)), body: req.body, options })
          : await startGeneration({ ...(await own(req, options)), body: req.body });

  /** GET `/:id/generations/:attempt`: a generation with its stage results. */
  static generation = async (req, res, options) => {
    const { models, id } = await own(req, options);
    return await readGeneration(models, id, Number(req.params.attempt));
  };

  /** POST `/:id/generations/:attempt/cancel`: stops a generation that waits or runs. */
  static cancelGeneration = async (req, res, options) =>
    await cancelGeneration({ ...(await own(req, options)), attempt: Number(req.params.attempt) });

  /** POST `/:id/generations/:attempt/retry`: resumes a failed or cancelled generation at its first step not done. */
  static retryGeneration = async (req, res, options) =>
    await retryGeneration({ ...(await own(req, options)), attempt: Number(req.params.attempt) });

  /** GET `/:id/generations/:attempt/review`: the changes and the validation of a proposal, with no LLM. */
  static reviewProposal = async (req, res, options) =>
    await proposalReview({ ...(await own(req, options)), attempt: Number(req.params.attempt), options });

  /** POST `/:id/generations/:attempt/accept`: the proposal becomes the next revision, validated at once. */
  static acceptProposal = async (req, res, options) =>
    await acceptAndValidate({ ...(await own(req, options)), attempt: Number(req.params.attempt), options });

  /** POST `/:id/generations/:attempt/reject`: no revision takes the proposal. */
  static rejectProposal = async (req, res, options) =>
    await rejectProposal({ ...(await own(req, options)), attempt: Number(req.params.attempt) });

  /** GET `/:id/candidates/:revision`: one candidate with its package. */
  static candidate = async (req, res, options) => {
    const { models, id } = await own(req, options);
    return await readCandidate(models, id, Number(req.params.revision));
  };

  /** POST `/:id/candidates`: saves `{ package, parent }` as the next candidate. */
  static saveCandidate = async (req, res, options) =>
    await saveCandidate({ ...(await own(req, options)), body: req.body });

  /** POST `/:id/diff`: the differences of `{ package }` from the candidate `{ revision }`. */
  static diff = async (req, res, options) => await diffCandidate({ ...(await own(req, options)), body: req.body });

  /**
   * POST `/:id/validate`: validates the newest candidate `{ revision }` with no LLM, its procedural input
   * prepared first; a valid one becomes approved.
   */
  static validate = async (req, res, options) =>
    await validateRevision({ ...(await own(req, options)), body: req.body ?? {}, options });

  /** GET `/:id/cleanup`: the deterministic cleanup preview of the newest candidate; it changes nothing. */
  static cleanup = async (req, res, options) => await cleanupPreview({ ...(await own(req, options)), options });

  /** POST `/:id/cleanup`: the previewed cleanup `{ revision, proposal }` becomes the next revision, then validates. */
  static applyCleanup = async (req, res, options) =>
    await applyCleanup({ ...(await own(req, options)), body: req.body ?? {}, options });

  /** PUT `/:id/exclusions`: leaves the report row `{ key }` out with a `reason`; an empty reason takes it back. */
  static exclusion = async (req, res, options) => await setExclusion({ ...(await own(req, options)), body: req.body });

  /** GET `/options`: the generation options of the content source. */
  static options = async () => {
    const { problems, ...options } = await generatorOptions();
    return options;
  };

  /** GET `/:id/runs/:run`: a run of the workflow (`metadata`, `procedural`, `topology` or `publication`). */
  static run = async (req, res, options) => {
    const { models, id } = await own(req, options);
    return await getSagaRun(models, id, req.params.run);
  };

  /** POST `/:id/runs/:run`: starts the run on `{ revision }`, or answers the run that holds it. */
  static startRun = async (req, res, options) =>
    await startSagaRun({ ...(await own(req, options)), options, kind: req.params.run, body: req.body ?? {} });

  /** GET `/:id/runs/:run/events?afterSequence=&limit=`: the events of the run after a sequence. */
  static runEvents = async (req, res, options) => {
    const { models, id } = await own(req, options);
    return await sagaRunEvents(models, id, req.params.run, req.query);
  };

  /** POST `/:id/runs/:run/pause`: the run pauses after the operation that runs. */
  static pauseRun = async (req, res, options) =>
    await pauseSagaRun({ ...(await own(req, options)), kind: req.params.run });

  /** POST `/:id/runs/:run/resume`: resumes a paused run, or one that waits; `{ skip }` continues without its step. */
  static resumeRun = async (req, res, options) =>
    await resumeSagaRun({ ...(await own(req, options)), kind: req.params.run, body: req.body ?? {} });

  /** POST `/:id/runs/:run/stop`: the run stops after the operation that runs. */
  static stopRun = async (req, res, options) =>
    await stopSagaRun({ ...(await own(req, options)), kind: req.params.run });

  /** GET `/:id/runs/:run/reset`: what a reset of the run does, before it does it. */
  static resetImpact = async (req, res, options) =>
    await sagaResetImpact({ ...(await own(req, options)), options, kind: req.params.run });

  /** POST `/:id/runs/:run/reset`: removes a run that does not work and supersedes what it made; records stay. */
  static resetRun = async (req, res, options) =>
    await resetSagaRun({ ...(await own(req, options)), options, kind: req.params.run });

  /** GET `/:id/procedural-review`: the procedural candidate of the approved revision as a moderator reviews it. */
  static proceduralReview = async (req, res, options) =>
    await readProceduralReview({ ...(await own(req, options)), options });

  /** POST `/:id/procedural/approve`: approves the procedural candidate `{ runId, snapshot }` the review showed. */
  static approveProcedural = async (req, res, options) =>
    await approveProcedural({ ...(await own(req, options)), body: req.body ?? {}, options });

  /** GET `/:id/topology`: the topology candidate with its checks on the live state, graphs and provenance. */
  static topology = async (req, res, options) => await readTopology({ ...(await own(req, options)), options });

  /** POST `/:id/topology/approve`: approves the topology candidate `{ revision, digest }` once its checks hold. */
  static approveTopology = async (req, res, options) =>
    await approveTopology({ ...(await own(req, options)), body: req.body ?? {}, options });

  /** GET `/:id/topology/:kind/:code`: a world or universe of the candidate as a Studio edits it. */
  static topologyDraft = async (req, res, options) =>
    await topologyDraftView({ ...(await own(req, options)), kind: req.params.kind, code: req.params.code, options });

  /** PUT `/:id/topology/:kind/:code`: saves `{ document, revision }` of a world or universe into the candidate. */
  static saveTopologyDraft = async (req, res, options) =>
    await saveTopologyDraft({
      ...(await own(req, options)),
      kind: req.params.kind,
      code: req.params.code,
      body: req.body ?? {},
      options,
    });

  /** POST `/:id/topology/portals`: what `{ mapCodes, portals, playerSpawn }` connect on the maps of the candidate. */
  static topologyPortals = async (req, res, options) =>
    await topologyPortals({ ...(await own(req, options)), body: req.body ?? {}, options });

  /** POST `/:id/topology/portal-connect`: the portals the Portal Connector proposes for `{ mapCodes }`. */
  static topologyPortalConnect = async (req, res, options) =>
    await topologyPortalConnect({ ...(await own(req, options)), body: req.body ?? {}, options });

  /** GET `/:id/topology/world-preview/:code?revision=`: the preview of a world of the candidate. */
  static topologyWorldPicture = async (req, res, options) =>
    await topologyWorldPicture({
      ...(await own(req, options)),
      code: req.params.code,
      revision: req.query.revision,
      options,
    });

  /** GET `/:id/final-review`: the Final Review summary, its digests and approval, with the report and impact it reads. */
  static finalReview = async (req, res, options) => await readFinalReview({ ...(await own(req, options)), options });

  /** POST `/:id/final-review/approve`: approves `{ review, impact, providers?, maps?, list? }` the Final Review showed. */
  static approveFinalReview = async (req, res, options) =>
    await approveFinalReview({ ...(await own(req, options)), body: req.body ?? {}, options });

  /** GET `/:id/maps/:code/draft`: the draft of a map of the workflow, as the Map Engine edits it. */
  static mapDraft = async (req, res, options) =>
    await readMapDraft({ ...(await own(req, options)), code: req.params.code, options });

  /** PUT `/:id/maps/:code/draft`: saves `{ grid, entities, revision, baseRevision }` into the map draft of the workflow. */
  static saveMapDraft = async (req, res, options) =>
    await saveMapDraft({ ...(await own(req, options)), code: req.params.code, body: req.body ?? {}, options });

  /** GET `/:id/runtime`: the game servers of the worlds of the last publication, from the registry. */
  static runtime = async (req, res, options) => await readRuntime({ ...(await own(req, options)), options });

  /** POST `/:id/runtime/reload`: asks each live game server that runs another world version to reload. */
  static reloadRuntime = async (req, res, options) => await reloadRuntime({ ...(await own(req, options)), options });

  /** GET `/:id/report?revision=`: the completeness report of a candidate, the newest by default. */
  static report = async (req, res, options) => {
    const { models, id } = await own(req, options);
    return (await candidateReport({ models, id, revision: req.query.revision, options })).report;
  };
}

export { CyberiaSagaWorkflowService };
