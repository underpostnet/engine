import { loggerFactory } from '../../components/core/Logger.js';
import {
  getApiBaseUrl,
  headersFactory,
  payloadFactory,
  buildQueryUrl,
  readResponse,
  sharedRead,
} from '../core/CoreService.js';
import { DraftPictures } from '../core/DraftPictures.js';
const logger = loggerFactory(import.meta);
logger.info('Load service');
const endpoint = 'cyberia-saga-workflow';

/** One request; concurrent reads of one URL share one request ({@link sharedRead}). */
const send = (url, method, body) => {
  const request = () =>
    fetch(url, {
      method,
      headers: headersFactory(),
      credentials: 'include',
      ...(body !== undefined && { body: payloadFactory(body) }),
    })
      .then(async (res) => ({ code: res.status, ...(await readResponse(res)) }))
      .catch((error) => {
        logger.error(error);
        throw error;
      });
  return method === 'GET' ? sharedRead(url, request) : request();
};

const at = (id, path = '') => getApiBaseUrl({ id: path ? `${id}/${path}` : id, endpoint });

const topologyPath = (kind, code) => `topology/${kind}/${encodeURIComponent(code)}`;

/**
 * The workflow API of the Saga Engine: workflows, their narrative context, the generation options,
 * generations, candidates, checks, the approval, the completeness report, the procedural review, the
 * world topology review, the Final Review, the map drafts of the saga draft context and the four runs:
 * `metadata`, `procedural`, `topology` and `publication`.
 */
class CyberiaSagaWorkflowService {
  /** A page of workflow summaries, or one workflow (`id`). */
  static get = (options = {}) => {
    const { id, page, limit, filterModel, sortModel } = options;
    return send(
      buildQueryUrl(getApiBaseUrl({ id, endpoint }), { page, limit, filterModel, sortModel }).toString(),
      'GET',
    );
  };

  /** Opens the workflow of the moderator on `{ sagaCode }`, or creates it with `{ context }` or a `{ package }`. */
  static post = (options = { body: {} }) => send(getApiBaseUrl({ endpoint }), 'POST', options.body);

  /** The seed the content source holds for a saga, to create the saga from; the read creates nothing. */
  static seed = ({ code }) => send(at(`seed/${encodeURIComponent(code)}`), 'GET');

  /** Removes the workflow record; every resource of another domain stays. */
  static remove = ({ id }) => send(at(id), 'DELETE');

  /** Starts the workflow again at revision 1 under the same id; every resource of another domain stays. */
  static reset = ({ id }) => send(at(id, 'reset'), 'POST', {});

  /** The generation options of the content source: defaults, bounds, accepted values and lore documents. */
  static options = () => send(getApiBaseUrl({ id: 'options', endpoint }), 'GET');

  /** Sets fields of the generation context: premise, saga identity, reused and related sagas. */
  static setContext = ({ id, body }) => send(at(id, 'context'), 'PUT', body);

  /** Queues a rework: `{ rework, narrative }`; its proposal waits for a review. */
  static generate = ({ id, body = {} }) => send(at(id, 'generations'), 'POST', body);

  /** Queues a repair of the newest revision, with no narrative option; its proposal waits for a review. */
  static repair = ({ id }) => send(at(id, 'generations'), 'POST', { repair: true });

  /** Queues an addition to the newest revision: what to add, and the report row keys of the recommendations it meets. */
  static addContent = ({ id, instruction, findings }) =>
    send(at(id, 'generations'), 'POST', { addition: { instruction, findings } });

  /** The changes and the validation of the proposal of a generation, with no LLM. */
  static reviewProposal = ({ id, attempt }) => send(at(id, `generations/${attempt}/review`), 'GET');

  /** Makes the proposal of a generation the next revision. */
  static acceptProposal = ({ id, attempt }) => send(at(id, `generations/${attempt}/accept`), 'POST', {});

  /** Rejects the proposal of a generation. */
  static rejectProposal = ({ id, attempt }) => send(at(id, `generations/${attempt}/reject`), 'POST', {});

  /** One generation with its stage results. */
  static getGeneration = ({ id, attempt }) => send(at(id, `generations/${attempt}`), 'GET');

  /** Stops a generation that waits or runs. */
  static cancelGeneration = ({ id, attempt }) => send(at(id, `generations/${attempt}/cancel`), 'POST', {});

  /** Resumes a failed or cancelled generation at its first step not done. */
  static retryGeneration = ({ id, attempt }) => send(at(id, `generations/${attempt}/retry`), 'POST', {});

  /** One candidate with its package. */
  static getCandidate = ({ id, revision }) => send(at(id, `candidates/${revision}`), 'GET');

  /** Saves `{ package, parent }` as the next candidate. */
  static saveCandidate = ({ id, body }) => send(at(id, 'candidates'), 'POST', body);

  /** The differences of `{ package }` from the candidate `{ revision }`. */
  static diff = ({ id, body }) => send(at(id, 'diff'), 'POST', body);

  /** Validates the newest candidate `revision` with no LLM: a valid one becomes the approved revision. */
  static validate = ({ id, revision }) => send(at(id, 'validate'), 'POST', { revision });

  /** The deterministic cleanup preview of the newest revision; it changes nothing. */
  static cleanup = ({ id }) => send(at(id, 'cleanup'), 'GET');

  /** Applies the previewed cleanup: the cleaned package becomes the next revision, then validates. */
  static applyCleanup = ({ id, revision, proposal }) => send(at(id, 'cleanup'), 'POST', { revision, proposal });

  /** Leaves the report row `key` out with a `reason`; an empty reason takes it back. */
  static exclude = ({ id, key, reason }) => send(at(id, 'exclusions'), 'PUT', { key, reason });

  /** The completeness report of a candidate, the newest by default. */
  static report = ({ id, revision }) =>
    send(`${at(id, 'report')}${revision ? `?revision=${encodeURIComponent(revision)}` : ''}`, 'GET');

  /**
   * Starts the run `run` on `revision`, or answers the run that holds it. A metadata run on an empty
   * package takes the `narrative` options; a publication applies the approved Final Review, and
   * `reload` asks the live game servers to reload after it.
   */
  static startRun = ({ id, run, revision, narrative, reload }) =>
    send(at(id, `runs/${run}`), 'POST', {
      revision,
      ...(narrative && { narrative }),
      ...(reload !== undefined && { reload }),
    });

  /**
   * Generates a saga as one operation: opens the workflow of the moderator on the saga (a repeated
   * request opens the same one), sets the premise while its package is empty, then starts the initial
   * generation (the metadata run) with the narrative options. A workflow whose package holds definitions starts no run, and a
   * running generation answers the same run.
   * @param {{sagaCode:string, name?:string, prompt?:string, narrative?:Object}} params
   * @returns {Promise<{status:string, message?:string, workflow?:Object, started:boolean}>} `workflow`
   *   once it exists, also when the start is refused.
   */
  static generateSaga = async ({ sagaCode, name = '', prompt = '', narrative = {} }) => {
    const premise = prompt.trim();
    const opened = await CyberiaSagaWorkflowService.post({
      body: { sagaCode, context: { prompt: premise, saga: { code: sagaCode, name: name.trim(), description: '' } } },
    });
    if (opened.status !== 'success') return { ...opened, started: false };
    let workflow = opened.data;
    const { latest } = workflow;
    if (latest?.definitions !== 0)
      return {
        status: 'error',
        message: `Your workflow on ${sagaCode} holds revision ${latest?.revision} with definitions: refine it in Metadata review`,
        workflow,
        started: false,
      };
    if ((workflow.context?.prompt ?? '') !== premise) {
      const saved = await CyberiaSagaWorkflowService.setContext({ id: workflow._id, body: { prompt: premise } });
      if (saved.status !== 'success') return { ...saved, workflow, started: false };
      workflow = saved.data;
    }
    const run = await CyberiaSagaWorkflowService.startRun({
      id: workflow._id,
      run: 'metadata',
      revision: latest.revision,
      narrative,
    });
    return run.status === 'success'
      ? { status: 'success', workflow, started: true }
      : { ...run, workflow, started: false };
  };

  /** The world topology candidate with its checks, graphs and provenance; null before the first topology run. */
  static getTopology = ({ id }) => send(at(id, 'topology'), 'GET');

  /** The procedural candidate of the approved revision, as the procedural review shows it. */
  static proceduralReview = ({ id }) => send(at(id, 'procedural-review'), 'GET');

  /** Approves the procedural candidate: the run `runId` with the readiness `snapshot` the review showed. */
  static approveProcedural = ({ id, runId, snapshot }) =>
    send(at(id, 'procedural/approve'), 'POST', { runId, snapshot });

  /** Approves the topology candidate `revision` with its `digest`. */
  static approveTopology = ({ id, revision, digest }) => send(at(id, 'topology/approve'), 'POST', { revision, digest });

  /** A world (`kind` instances) or universe (`kind` universes) of the topology candidate, as a Studio edits it. */
  static getTopologyDraft = ({ id, kind, code }) => send(at(id, topologyPath(kind, code)), 'GET');

  /** Saves `{ document, revision }` of a world or universe into the topology candidate. */
  static saveTopologyDraft = ({ id, kind, code, body }) => send(at(id, topologyPath(kind, code)), 'PUT', body);

  /** What `{ mapCodes, portals, playerSpawn }` connect on the maps of the topology candidate. */
  static topologyPortals = ({ id, body }) => send(at(id, 'topology/portals'), 'POST', body);

  /** The portals the Portal Connector proposes for `{ mapCodes }` on the maps of the topology candidate. */
  static topologyPortalConnect = ({ id, body }) => send(at(id, 'topology/portal-connect'), 'POST', body);

  /** The preview of a world of the topology candidate at a candidate revision. */
  static topologyWorldPicture = ({ id, code, revision }) =>
    DraftPictures.read({
      url: at(id, `topology/world-preview/${encodeURIComponent(code)}`),
      name: `saga-${id}/${code}`,
      revision,
    });

  /** The Final Review: its summary, digests and approval, with the report and publication impact it reads. */
  static finalReview = ({ id }) => send(at(id, 'final-review'), 'GET');

  /** Approves `{ review, impact, providers?, maps?, list? }` the Final Review showed. */
  static approveFinalReview = ({ id, body }) => send(at(id, 'final-review/approve'), 'POST', body);

  /** The draft of a map of the workflow, as the Map Engine edits it in the saga draft context. */
  static getMapDraft = ({ id, code }) => send(at(id, `maps/${encodeURIComponent(code)}/draft`), 'GET');

  /** Saves `{ grid, entities, revision, baseRevision }` into the map draft of the workflow. */
  static saveMapDraft = ({ id, code, body }) => send(at(id, `maps/${encodeURIComponent(code)}/draft`), 'PUT', body);

  /** The game servers of the worlds of the last publication; null before a publication made the saga stable. */
  static runtime = ({ id }) => send(at(id, 'runtime'), 'GET');

  /** Asks each live game server of those worlds that runs another world version to reload. */
  static reloadRuntime = ({ id }) => send(at(id, 'runtime/reload'), 'POST', {});

  /** The events of the run `run` after `afterSequence`: a bounded page, with `more` when others wait. */
  static getRunEvents = ({ id, run, afterSequence = 0 }) =>
    send(`${at(id, `runs/${run}/events`)}?afterSequence=${Number(afterSequence) || 0}`, 'GET');

  /** Asks the run `run` to pause after the operation that runs. */
  static pauseRun = ({ id, run }) => send(at(id, `runs/${run}/pause`), 'POST', {});

  /** Resumes the run `run`; `skip` continues without the step that waits for a moderator. */
  static resumeRun = ({ id, run, skip = false }) => send(at(id, `runs/${run}/resume`), 'POST', { skip: Boolean(skip) });

  /** Asks the run `run` to stop after the operation that runs. */
  static stopRun = ({ id, run }) => send(at(id, `runs/${run}/stop`), 'POST', {});

  /** What a reset of the run `run` does, before it does it. */
  static resetImpact = ({ id, run }) => send(at(id, `runs/${run}/reset`), 'GET');

  /** Removes the run `run` that does not work; candidates, the approval and records stay. */
  static resetRun = ({ id, run }) => send(at(id, `runs/${run}/reset`), 'POST', {});
}

export { CyberiaSagaWorkflowService };
