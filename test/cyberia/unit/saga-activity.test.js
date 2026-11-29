import { describe, expect, it } from 'vitest';
import { generationActivity } from '../../../src/projects/cyberia/saga/saga-activity.js';

// The activity of a generation, derived from its stored record and the workflow history: the ordered
// events with their identity, retries and failed requests, a no-change refusal, the validation of an
// accepted revision, and the usage of each attempt, with an absent usage or cost never read as zero.
const at = (second) => new Date(Date.UTC(2026, 10, 21, 19, 0, second));
const workflow = (history = [], validation = null) => ({
  _id: 'wf-1',
  candidates: [
    { revision: 1, digest: 'sha256:one' },
    { revision: 2, digest: 'sha256:two' },
  ],
  history,
  validation,
});
const call = (sent, answered, fields = {}) => ({
  template: 'repair',
  purpose: 'Repair the definitions the checks name',
  targets: ['resource.purplish-sap-vial-extracted'],
  promptDigest: '0123456789ab',
  sentAt: at(sent),
  respondedAt: answered === null ? null : at(answered),
  failedAt: null,
  added: [],
  changed: ['resource.purplish-sap-vial'],
  removed: [],
  attempts: 1,
  usage: { inputTokens: 13537, outputTokens: 3721, cacheReadTokens: 0, cacheWriteTokens: 0 },
  cost: { usd: 0.003214, pricing: '2026-11-19' },
  provider: 'anthropic',
  model: 'claude-haiku-5-5',
  stopReason: 'end_turn',
  ...fields,
});
const repair = (fields = {}) => ({
  attempt: 4,
  status: 'proposed',
  newest: 1,
  candidate: null,
  createdAt: at(0),
  finishedAt: at(30),
  decidedAt: null,
  error: { message: '', code: '', retryable: false },
  request: { saga: { code: 'amethyst' }, repair: [] },
  steps: [
    {
      id: 'repair',
      status: 'done',
      attempts: 1,
      startedAt: at(1),
      finishedAt: at(20),
      log: ['Stage repair'],
      calls: [],
      call: call(2, 19),
    },
    {
      id: 'package',
      status: 'done',
      attempts: 1,
      startedAt: at(21),
      finishedAt: at(22),
      log: [],
      calls: [],
      call: null,
    },
  ],
  ...fields,
});
const types = ({ events }) => events.map(({ type }) => type);

describe('the activity of a saga generation', () => {
  it('orders the events of a repair proposal, each with its workflow, generation, operation and source revision', () => {
    const activity = generationActivity(repair(), { workflow: workflow(), operation: 'repair' });
    expect(types(activity)).toEqual([
      'operation.queued',
      'operation.started',
      'llm.request.started',
      'llm.response.received',
      'step.completed',
      'step.started',
      'step.completed',
      'proposal.ready',
    ]);
    activity.events.forEach((event, seq) =>
      expect(event).toMatchObject({
        id: `4:${seq}`,
        seq,
        workflowId: 'wf-1',
        attempt: 4,
        operation: 'repair',
        revision: 1,
        digest: 'sha256:one',
      }),
    );
    const answer = activity.events.find(({ type }) => type === 'llm.response.received');
    expect(answer).toMatchObject({
      step: 'repair',
      severity: 'success',
      durationMs: 17000,
      summary: 'Answer received: 13537 in, 3721 out tokens · $0.003214 estimated at the 2026-11-19 price list',
      details: {
        provider: 'anthropic',
        model: 'claude-haiku-5-5',
        stopReason: 'end_turn',
        promptDigest: '0123456789ab',
      },
    });
    expect(JSON.stringify(activity)).not.toMatch(/prompt"|system|messages/);
    expect(activity.usage).toMatchObject({ calls: 1, requests: 1, costUsd: 0.003214, unmeasured: 0, unpriced: 0 });
  });

  it('counts each attempt of a retried step, and keeps a failed request with no usage apart from zero', () => {
    const retried = repair({
      steps: [
        {
          id: 'repair',
          status: 'done',
          attempts: 2,
          startedAt: at(10),
          finishedAt: at(25),
          log: [],
          calls: [call(2, null, { failedAt: at(8), attempts: 3, usage: null, cost: null })],
          call: call(11, 24),
        },
      ],
    });
    const activity = generationActivity(retried, { workflow: workflow(), operation: 'repair' });
    expect(types(activity)).toEqual([
      'operation.queued',
      'llm.request.started',
      'llm.request.failed',
      'llm.retry',
      'llm.request.started',
      'llm.response.received',
      'step.completed',
      'proposal.ready',
    ]);
    expect(activity.events.find(({ type }) => type === 'llm.request.failed')).toMatchObject({
      severity: 'error',
      summary: 'Request failed: usage not reported · cost not reported · after 3 provider attempts',
    });
    expect(activity.usage).toMatchObject({
      calls: 2,
      requests: 4,
      inputTokens: 13537,
      costUsd: 0.003214,
      unmeasured: 1,
      unpriced: 1,
    });
  });

  it('ends a repair that changed nothing with a warning, not a proposal', () => {
    const message = 'The repair changed nothing in revision 1: item.gone, no use. Its findings stay';
    const activity = generationActivity(
      repair({ status: 'failed', error: { message, code: 'unchanged', retryable: false } }),
      { workflow: workflow(), operation: 'repair' },
    );
    expect(types(activity)).not.toContain('proposal.ready');
    expect(activity.events.at(-1)).toMatchObject({ type: 'operation.failed', severity: 'warning', summary: message });
    const recorded = generationActivity(
      repair({
        status: 'failed',
        error: { message, code: 'unchanged', retryable: false },
        outcome: { status: 'no-op', asked: 1, resolved: [], remaining: ['f'], changed: 0, reason: '' },
      }),
      { workflow: workflow(), operation: 'repair' },
    );
    expect(recorded.events.at(-1)).toMatchObject({ type: 'repair.no-op', severity: 'warning', summary: message });
  });

  it('follows an accepted proposal to the validation of its revision in the history, apart from approval and readiness', () => {
    const history = [
      { action: 'candidate.validated', actor: 'm', detail: 'revision 2: valid, 3 warnings', at: at(5) },
      { action: 'generation.accepted', actor: 'm', detail: 'generation 4', at: at(40) },
      { action: 'candidate.validated', actor: 'm', detail: 'revision 2: 1 blocking finding, 3 warnings', at: at(41) },
      { action: 'candidate.validated', actor: 'm', detail: 'revision 2: valid, 2 warnings', at: at(50) },
      { action: 'candidate.approved', actor: 'm', detail: 'revision 2 sha256:two', at: at(50) },
    ];
    const accepted = repair({ status: 'completed', candidate: 2, decidedAt: at(40) });
    const activity = generationActivity(accepted, {
      workflow: workflow(history, { revision: 2, checkedAt: at(50), readiness: { ready: true } }),
      operation: 'repair',
    });
    expect(types(activity).slice(-3)).toEqual(['proposal.ready', 'proposal.accepted', 'validation.completed']);
    expect(activity.events.at(-1)).toMatchObject({
      severity: 'warning',
      summary: 'Revision 2 validated: 1 blocking finding, 3 warnings · not approved',
    });
    const approved = generationActivity(accepted, {
      workflow: workflow(history.slice(3), { revision: 2, checkedAt: at(50), readiness: { ready: true } }),
      operation: 'repair',
    });
    expect(approved.events.at(-1)).toMatchObject({
      severity: 'success',
      summary: 'Revision 2 validated: valid, 2 warnings · metadata approved · procedural input ready',
    });
  });

  it('names a generation of an AI run a generate operation that makes its revision', () => {
    const made = repair({ status: 'completed', candidate: 2, runId: 'run-1', newest: null });
    const activity = generationActivity(made, { workflow: workflow(), operation: '' });
    expect(types(activity).at(-1)).toBe('operation.completed');
    expect(activity.events[0]).toMatchObject({
      operation: 'generate',
      revision: null,
      digest: '',
      summary: 'Generation queued on revision none',
    });
  });
});
