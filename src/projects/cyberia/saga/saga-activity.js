/**
 * The activity of a generation of a saga workflow: the events of its life in order, and the usage and
 * cost of its LLM calls ({@link llmUsage}), each attempt of a step included. It is derived from what the
 * generation record and the workflow history hold: nothing here is stored, so a read after a reload
 * gives the same activity. A call record holds no prompt and no answer.
 *
 * @module src/projects/cyberia/saga/saga-activity.js
 * @namespace CyberiaSagaActivity
 */
import { SAGA_OPERATIONS } from '../../../client/components/cyberia/SharedDefaultsCyberia.js';
import { llmUsage } from './saga-auto-run-planner.js';

/** The milliseconds from one time to another, or null when either is unknown. */
const span = (from, to) => (from && to ? new Date(to).getTime() - new Date(from).getTime() : null);

/** The tokens of a usage record, in words. */
const tokens = ({ inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0 }) =>
  `${inputTokens} in, ${outputTokens} out${cacheReadTokens + cacheWriteTokens > 0 ? `, ${cacheReadTokens} cached read, ${cacheWriteTokens} cached write` : ''} tokens`;

/** What one call answered, in words: its tokens and estimated cost, or that the API reported neither. */
const answered = ({ usage, cost, attempts }) =>
  [
    usage ? tokens(usage) : 'usage not reported',
    cost ? `$${cost.usd} estimated at the ${cost.pricing} price list` : 'cost not reported',
    attempts > 1 ? `after ${attempts} provider attempts` : '',
  ]
    .filter(Boolean)
    .join(' · ');

/**
 * The first validation of a revision the history holds from a time on, and whether it approved it.
 * @returns {{at:Date, result:string, approved:boolean}|null}
 */
function validationOf(history, revision, from) {
  const prefix = `revision ${revision}:`;
  const entry = history.find(
    ({ action, detail, at }) => action === 'candidate.validated' && detail.startsWith(prefix) && at >= from,
  );
  if (!entry) return null;
  const approved = history.some(
    ({ action, detail, at }) =>
      action === 'candidate.approved' && detail.startsWith(`revision ${revision} `) && +at === +entry.at,
  );
  return { at: entry.at, result: entry.detail.slice(prefix.length).trim(), approved };
}

/**
 * The activity of one generation.
 * @param {Object} generation - A generation with its steps, as a workflow stores it.
 * @param {{workflow:Object, operation:string}} params - The stored workflow, with its candidates, history
 *   and last validation; the proposal operation of the generation ({@link proposalOf}), '' for a
 *   generation of an AI run.
 * @returns {{events:Array<{id:string, seq:number, at:string, type:string, severity:string, summary:string,
 *   workflowId:string, attempt:number, operation:string, revision:number|null, digest:string, step?:string,
 *   durationMs?:number, details?:Object}>, usage:Object}} Events oldest first, each with the workflow, the
 *   generation, its operation and the revision it read; `usage` is {@link llmUsage} of the generation.
 * @memberof CyberiaSagaActivity
 */
export function generationActivity(generation, { workflow, operation }) {
  const events = [];
  const add = (at, type, severity, summary, fields = {}) => {
    if (at) events.push({ at: new Date(at).toISOString(), type, severity, summary, ...fields });
  };
  const words = SAGA_OPERATIONS[operation];
  add(
    generation.createdAt,
    'operation.queued',
    'info',
    `${words?.label ?? 'Generation'} queued on revision ${generation.newest ?? 'none'}`,
  );
  generation.steps.forEach((step, index) => {
    const type =
      index === 0 && step.attempts <= 1 ? 'operation.started' : step.attempts > 1 ? 'llm.retry' : 'step.started';
    add(
      step.startedAt,
      type,
      step.attempts > 1 ? 'warning' : 'info',
      `Step ${step.id} started, attempt ${step.attempts}`,
      { step: step.id },
    );
    for (const call of [...(step.calls ?? []), ...(step.call ? [step.call] : [])]) {
      const details = {
        template: call.template,
        targets: call.targets,
        promptDigest: call.promptDigest,
        provider: call.provider,
        model: call.model,
      };
      add(call.sentAt, 'llm.request.started', 'info', `${call.purpose || call.template}: request sent`, {
        step: step.id,
        details,
      });
      if (call.respondedAt)
        add(call.respondedAt, 'llm.response.received', 'success', `Answer received: ${answered(call)}`, {
          step: step.id,
          durationMs: span(call.sentAt, call.respondedAt),
          details: {
            ...details,
            stopReason: call.stopReason,
            attempts: call.attempts,
            usage: call.usage,
            cost: call.cost,
            added: call.added,
            changed: call.changed,
            removed: call.removed,
          },
        });
      else if (call.failedAt)
        add(call.failedAt, 'llm.request.failed', 'error', `Request failed: ${answered(call)}`, {
          step: step.id,
          durationMs: span(call.sentAt, call.failedAt),
          details: { ...details, attempts: call.attempts, usage: call.usage, cost: call.cost },
        });
    }
    if (step.status === 'done')
      add(step.finishedAt, 'step.completed', 'success', `Step ${step.id} done`, {
        step: step.id,
        durationMs: span(step.startedAt, step.finishedAt),
        details: { log: step.log },
      });
    else if (step.status === 'failed')
      add(step.finishedAt, 'step.failed', 'error', `Step ${step.id} failed: ${step.error}`, {
        step: step.id,
        durationMs: span(step.startedAt, step.finishedAt),
        details: { log: step.log },
      });
  });
  const { status, finishedAt, decidedAt, candidate, error, outcome } = generation;
  if (words && ['proposed', 'completed', 'rejected'].includes(status))
    add(finishedAt, 'proposal.ready', 'success', `${words.proposal} ready for review`);
  if (status === 'completed')
    add(
      words ? decidedAt : finishedAt,
      words ? 'proposal.accepted' : 'operation.completed',
      'success',
      words ? `${words.proposal} accepted as revision ${candidate}` : `Revision ${candidate} made`,
    );
  if (status === 'rejected') add(decidedAt, 'proposal.rejected', 'info', `${words.proposal} rejected`);
  if (status === 'failed')
    add(
      finishedAt,
      outcome ? `repair.${outcome.status}` : 'operation.failed',
      error.code === 'unchanged' ? 'warning' : 'error',
      error.message || 'The operation failed',
    );
  if (status === 'cancelled') add(finishedAt, 'operation.cancelled', 'warning', 'The operation was cancelled');
  const validation =
    status === 'completed' && candidate ? validationOf(workflow.history, candidate, decidedAt ?? finishedAt) : null;
  if (validation) {
    const { readiness } =
      workflow.validation?.revision === candidate && +new Date(workflow.validation.checkedAt) === +validation.at
        ? workflow.validation
        : {};
    add(
      validation.at,
      'validation.completed',
      validation.approved ? 'success' : 'warning',
      [
        `Revision ${candidate} validated: ${validation.result}`,
        validation.approved ? 'metadata approved' : 'not approved',
        readiness ? `procedural input ${readiness.ready ? 'ready' : 'not ready'}` : '',
      ]
        .filter(Boolean)
        .join(' · '),
    );
  }
  events.sort((left, right) => left.at.localeCompare(right.at));
  const identity = {
    workflowId: String(workflow._id),
    attempt: generation.attempt,
    operation: operation || 'generate',
    revision: generation.newest ?? null,
    digest: workflow.candidates.find(({ revision }) => revision === generation.newest)?.digest ?? '',
  };
  return {
    events: events.map((event, seq) => ({ id: `${generation.attempt}:${seq}`, seq, ...event, ...identity })),
    usage: llmUsage([generation]),
  };
}
