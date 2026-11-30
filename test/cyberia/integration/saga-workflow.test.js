import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DataBaseProviderService } from '../../../src/db/database-provider.js';
import {
  appendCandidate,
  diffCandidate,
  listWorkflows,
  packageDigest,
  readCandidate,
  readWorkflow,
  saveCandidate,
  setExclusion,
  sourceCodes,
  updateContext,
  workflowModels,
} from '../../../src/projects/cyberia/saga/saga-workflow.js';
import {
  consolidateWorkflows,
  ensureWorkflow,
  openWorkflow,
  ownWorkflow,
  readSeed,
  removeWorkflow,
  resetWorkflow,
} from '../../../src/projects/cyberia/saga/saga-workflow-lifecycle.js';
import { sagaCatalog, sagaColors } from '../../../src/projects/cyberia/saga/saga-catalog.js';
import { startSagaWorker } from '../../../src/projects/cyberia/saga/saga-worker.js';
import {
  acceptProposal,
  cancelGeneration,
  claimGeneration,
  drainGenerations,
  readGeneration,
  rejectProposal,
  retryGeneration,
  runGeneration,
  startGeneration,
} from '../../../src/projects/cyberia/saga/saga-generation.js';
import { mongodBinary, startMongod } from '../../support/mongod.js';
import {
  STUB_DEFAULTS,
  STUB_REPAIR_STEPS,
  STUB_REWORK_STEPS,
  STUB_STEPS,
  steerPremise,
  stubPackage,
  writeIgnoredSagas,
  writeSagaContent,
} from '../support/saga-content.js';

// Saga workflows on a real MongoDB, with the real child-process bridge over a stub cyberia-content
// CLI: one workflow per moderator and saga, opened on the content source, an uploaded package or the
// empty package, durable generations under a lease with each model call and the narrative options of
// its request recorded, reworks that end as proposals, resumable failed stages, cancellation,
// append-only candidates the system never lets bury a moderator's, checks with JSON paths, the CLI
// entry, the removal and the consolidation.
const options = { host: 'saga-workflow-test', path: '/' };
const actor = 'moderator-1';
let models;
let root;

const sagaFile = (code) => path.join(root, 'src', 'content', 'sagas', `${code}.json`);
const startNew = (prompt, code = 'ash-relay', who = actor) =>
  openWorkflow({ models, body: { sagaCode: code, context: { prompt } }, actor: who });
// Create from seed in Studio: the seed of the content source, uploaded as the JSON package.
const fromSeed = (who = actor) => openWorkflow({ models, body: { package: stubPackage() }, actor: who });
const drain = (now) => drainGenerations({ models, holder: 'worker-1', now });
const shell = (code) => ({
  schemaVersion: 3,
  saga: { code, name: code, description: '' },
  references: [],
  definitions: [],
});

describe.skipIf(!mongodBinary)('saga workflows on a real MongoDB', () => {
  let mongod;

  beforeAll(async () => {
    for (const key of ['DB_USER', 'DB_PASSWORD', 'DB_AUTH_SOURCE', 'DB_REPLICA_SET']) delete process.env[key];
    mongod = await startMongod('cyberia-saga-workflow');
    await DataBaseProviderService.load({
      apis: [
        'cyberia-saga',
        'cyberia-saga-workflow',
        'cyberia-map',
        'cyberia-quest',
        'cyberia-action',
        'cyberia-instance',
        'cyberia-content-release',
      ],
      ...options,
      db: { provider: 'mongoose', host: mongod.host, name: 'cyberia-saga-workflow' },
    });
    models = workflowModels(options);
  });

  afterAll(async () => {
    await DataBaseProviderService.getProvider(options)
      ?.close()
      .catch(() => {});
    delete DataBaseProviderService.instance[`${options.host}${options.path}`];
    await mongod?.stop();
    delete process.env.CYBERIA_CONTENT_ROOT;
  });

  beforeEach(async () => {
    await models.CyberiaSagaWorkflow.deleteMany({});
    root = writeSagaContent(fs.mkdtempSync(path.join(os.tmpdir(), 'cyberia-saga-content-')));
    process.env.CYBERIA_CONTENT_ROOT = root;
  });

  it('creates a saga from a seed of the content source as its first candidate, and a new saga on its empty package', async () => {
    await expect(openWorkflow({ models, body: { sagaCode: 'frontier' }, actor })).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('create the saga from it with Create from seed'),
    });
    expect(await models.CyberiaSagaWorkflow.countDocuments({})).toBe(0);
    const view = await fromSeed();
    expect(view).toMatchObject({ sagaCode: 'frontier', stage: 'draft', approved: false, approval: null });
    expect(view.candidates).toEqual([
      expect.objectContaining({
        revision: 1,
        kind: 'content',
        sagaCode: 'frontier',
        digest: packageDigest(stubPackage()),
      }),
    ]);
    expect(view.package).toEqual(stubPackage());
    expect(view.phases.map(({ id, status }) => [id, status])).toEqual([
      ['metadata', 'ready'],
      ['procedural', 'todo'],
      ['proceduralReview', 'todo'],
      ['topology', 'todo'],
      ['topologyReview', 'todo'],
      ['review', 'todo'],
      ['publication', 'todo'],
    ]);
    expect(view.next).toBe('Validate revision 1: a valid package continues to the Procedural Auto Run');
    expect(view.runs).toEqual({ metadata: null, procedural: null, topology: null, publication: null });
    expect(view.capabilities).toEqual({ sources: true });
    const fresh = await startNew('A relay keeper');
    expect(fresh.candidates).toEqual([expect.objectContaining({ revision: 1, kind: 'shell', sagaCode: 'ash-relay' })]);
    expect(fresh.package).toEqual(shell('ash-relay'));
    await expect(startNew('A relay keeper', 'Ash Relay!')).rejects.toMatchObject({ status: 400 });
    await expect(openWorkflow({ models, body: { context: {} }, actor })).rejects.toMatchObject({ status: 400 });
  });

  it('changes the premise only while the newest revision is empty, and keeps the rest of the context open', async () => {
    const { _id } = await startNew('A relay keeper');
    await updateContext({ models, id: _id, body: { prompt: 'A relay warden' }, actor });
    expect((await readWorkflow(models, _id)).context.prompt).toBe('A relay warden');
    await saveCandidate({ models, id: _id, body: { package: stubPackage('ash-relay'), parent: 1 }, actor });
    await expect(updateContext({ models, id: _id, body: { prompt: 'Another premise' }, actor })).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('the premise changes only while the package is empty'),
    });
    const saga = { code: 'ash-relay', name: 'Ash Relay', description: 'The relay holds.' };
    await updateContext({ models, id: _id, body: { prompt: 'A relay warden', saga }, actor });
    expect((await readWorkflow(models, _id)).context).toMatchObject({ prompt: 'A relay warden', saga });
  });

  it('keeps one workflow per moderator and saga: a second open answers it, another moderator gets their own', async () => {
    const [first, again] = await Promise.all([startNew('A'), startNew('A')]);
    expect(String(again._id)).toBe(String(first._id));
    expect(String((await startNew('B'))._id)).toBe(String(first._id));
    const other = await startNew('A', 'ash-relay', 'moderator-2');
    expect(String(other._id)).not.toBe(String(first._id));
    expect(await models.CyberiaSagaWorkflow.countDocuments({})).toBe(2);
    await expect(
      models.CyberiaSagaWorkflow.create({ sagaCode: 'ash-relay', createdBy: actor, candidates: [], history: [] }),
    ).rejects.toMatchObject({ code: 11000 });
  });

  it('keeps the saga code of a workflow: a package or a context of another saga is refused', async () => {
    const { _id } = await fromSeed();
    await expect(
      saveCandidate({ models, id: _id, body: { package: stubPackage('elsewhere') }, actor }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      updateContext({ models, id: _id, body: { saga: { code: 'elsewhere', name: 'x', description: '' } }, actor }),
    ).rejects.toMatchObject({ status: 400 });
    expect((await readWorkflow(models, _id)).candidates).toHaveLength(1);
  });

  it('runs a durable generation step by step into a new candidate, with its provenance and logs', async () => {
    const { _id } = await startNew('A relay keeper');
    const queued = await startGeneration({ models, id: _id, actor });
    expect(queued.generations).toEqual([expect.objectContaining({ attempt: 1, status: 'queued' })]);
    await expect(startGeneration({ models, id: _id, actor })).rejects.toMatchObject({ status: 409 });

    expect(await drain()).toBe(1);
    const view = await readWorkflow(models, _id);
    const [generation] = view.generations;
    expect(generation).toMatchObject({ status: 'completed', candidate: 2, newest: 1 });
    expect(generation.request).toEqual({
      ...STUB_DEFAULTS,
      prompt: 'A relay keeper',
      saga: { code: 'ash-relay', name: 'ash-relay', description: '' },
    });
    expect(generation.provenance.contract).toMatch(/^[0-9a-f]{64}$/);
    expect(generation.steps.map(({ id, status, attempts }) => [id, status, attempts])).toEqual(
      STUB_STEPS.map((id) => [id, 'done', 1]),
    );
    expect(generation.steps[2].log).toEqual(['Stage maps']);
    expect(generation.heartbeatAt).toEqual(expect.any(Date));
    expect(generation.steps.map(({ call }) => call?.template ?? null)).toEqual([
      null,
      'composition',
      'maps',
      'quests',
      'dialogues',
      'actions',
      'abilities',
      null,
      null,
    ]);
    expect(generation.steps[3].call).toEqual({
      template: 'quests',
      purpose: 'Stub quests',
      targets: [],
      promptDigest: '0123456789ab',
      sentAt: expect.any(Date),
      respondedAt: expect.any(Date),
      added: [],
      removed: [],
      changed: [],
      failedAt: null,
      attempts: 1,
      usage: { inputTokens: 1000, outputTokens: 250, cacheReadTokens: 0, cacheWriteTokens: 0 },
      cost: { usd: 0.0045, pricing: 'stub' },
      provider: 'stub',
      model: 'stub-model',
      stopReason: 'end_turn',
    });
    expect((await readGeneration(models, _id, 1)).state.call).toBeUndefined();
    expect(view.candidates.map(({ revision, kind, generation: made }) => [revision, kind, made])).toEqual([
      [1, 'shell', null],
      [2, 'generated', 1],
    ]);
    expect(view.package.saga).toEqual({
      code: 'ash-relay',
      name: 'Generated ash-relay',
      description: 'A generated saga.',
    });
    expect(view.sagaCode).toBe('ash-relay');
    expect((await readGeneration(models, _id, 1)).state.done).toEqual(STUB_STEPS);
    expect(view.history.map(({ action }) => action)).toEqual(
      expect.arrayContaining(['generation.queued', 'generation.step_done', 'generation.completed']),
    );
  });

  it('runs a failed stage again after a wait, without the stages it stored', async () => {
    const { _id } = await startNew('fail-once:maps');
    await startGeneration({ models, id: _id, actor });
    await drain();
    let [generation] = (await readWorkflow(models, _id)).generations;
    expect(generation).toMatchObject({ status: 'queued' });
    expect(generation.steps[2]).toMatchObject({
      id: 'maps',
      status: 'queued',
      error: 'The LLM answered 503',
      call: { template: 'maps', sentAt: expect.any(Date), respondedAt: null },
    });
    expect(new Date(generation.retryAt).getTime()).toBeGreaterThan(Date.now() + 20000);
    expect(await drain()).toBe(0);
    expect(await drain(new Date(Date.now() + 60000))).toBe(1);
    [generation] = (await readWorkflow(models, _id)).generations;
    expect(generation.status).toBe('completed');
    const attempts = Object.fromEntries(generation.steps.map(({ id, attempts: count }) => [id, count]));
    expect(attempts).toMatchObject({ theme: 1, composition: 1, maps: 2, quests: 1 });
  });

  it('fails a refused request for good: a retry refuses it', async () => {
    const { _id } = await startNew('refuse');
    await startGeneration({ models, id: _id, actor });
    await drain();
    const [generation] = (await readWorkflow(models, _id)).generations;
    expect(generation).toMatchObject({
      status: 'failed',
      error: { message: 'theme: Unknown definitions to reuse: weapon.nothing', retryable: false },
    });
    await expect(retryGeneration({ models, id: _id, attempt: 1, actor })).rejects.toMatchObject({ status: 409 });
    await expect(
      startGeneration({ models, id: _id, actor, body: { context: { prompt: 'A relay keeper' } } }),
    ).rejects.toMatchObject({ status: 400, message: 'A generation does not take context' });
    await steerPremise(models, _id, 'A relay keeper');
    expect((await startGeneration({ models, id: _id, actor })).generations.at(-1)).toMatchObject({
      attempt: 2,
      status: 'queued',
    });
  });

  it('records the narrative options of each request in its generation, and never keeps them for the next one', async () => {
    const { _id } = await startNew('A relay keeper');
    await startGeneration({ models, id: _id, actor, body: { narrative: { tone: 'tragic', factionContext: '' } } });
    await drain();
    await startGeneration({ models, id: _id, actor });
    const [first, second] = (await readWorkflow(models, _id)).generations;
    const request = { prompt: 'A relay keeper', saga: { code: 'ash-relay', name: 'ash-relay', description: '' } };
    expect(first.request).toEqual({ ...STUB_DEFAULTS, ...request, tone: 'tragic' });
    expect(second.request).toEqual({ ...STUB_DEFAULTS, ...request });
    expect((await readWorkflow(models, _id)).context).not.toHaveProperty('tone');
    await drain();
    await expect(
      startGeneration({ models, id: _id, actor, body: { narrative: { model: 'x' } } }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('reworks the whole newest revision into a proposal that only an accept makes a revision', async () => {
    const { _id } = await fromSeed();
    const broken = { id: 'quest.broken', name: 'Broken', description: 'x' };
    await saveCandidate({ models, id: _id, body: { package: stubPackage('frontier', [broken]), parent: 1 }, actor });
    await startGeneration({
      models,
      id: _id,
      actor,
      body: { rework: { instruction: 'Fix the broken quest' }, narrative: { tone: 'comedy' } },
    });
    await drain();
    let view = await readWorkflow(models, _id);
    const [generation] = view.generations;
    expect(generation).toMatchObject({
      status: 'proposed',
      operation: 'rework',
      candidate: null,
      newest: 2,
      baseRevision: 2,
    });
    expect(generation.request).toMatchObject({ rework: 'Fix the broken quest', tone: 'comedy' });
    expect(generation.steps.map(({ id }) => id)).toEqual(STUB_REWORK_STEPS);
    expect(generation.steps[1].call).toMatchObject({
      template: 'rework',
      added: ['quest.reworked'],
      removed: ['quest.broken'],
    });
    expect(view.candidates.map(({ revision }) => revision)).toEqual([1, 2]);
    expect(view.next).toBe('Review the rework proposal of generation 1: accept it as the next revision, or reject it');
    expect(view.phases[0]).toMatchObject({ id: 'metadata', status: 'waiting' });
    const proposal = (await readGeneration(models, _id, 1)).state.package;
    expect(proposal.definitions.map(({ id }) => id)).toEqual(['quest.relay-first', 'quest.reworked']);
    view = await acceptProposal({ models, id: _id, attempt: 1, actor });
    expect(
      view.candidates.map(({ revision, kind, generation: made, parent }) => [revision, kind, made, parent]),
    ).toEqual([
      [1, 'content', null, null],
      [2, 'edited', null, 1],
      [3, 'generated', 1, 2],
    ]);
    expect(view.package).toEqual(proposal);
    expect(view.generations[0]).toMatchObject({ status: 'completed', candidate: 3 });
    const { events, usage } = view.generations[0].activity;
    expect(events.map(({ type }) => type)).toEqual(
      expect.arrayContaining([
        'operation.queued',
        'operation.started',
        'llm.request.started',
        'llm.response.received',
        'proposal.ready',
        'proposal.accepted',
      ]),
    );
    expect(events.map(({ seq }) => seq)).toEqual(events.map((event, index) => index));
    for (const event of events)
      expect(event).toMatchObject({ workflowId: String(_id), attempt: 1, operation: 'rework', revision: 2 });
    expect(events.find(({ type }) => type === 'llm.response.received').details).toMatchObject({
      provider: 'stub',
      model: 'stub-model',
      usage: { inputTokens: 1000, outputTokens: 250 },
      cost: { usd: 0.0045, pricing: 'stub' },
    });
    expect(usage).toMatchObject({ requests: 1, costUsd: 0.0045, pricing: 'stub', unmeasured: 0, unpriced: 0 });
    expect((await acceptProposal({ models, id: _id, attempt: 1, actor })).candidates).toHaveLength(3);
    await expect(rejectProposal({ models, id: _id, attempt: 1, actor })).rejects.toMatchObject({ status: 409 });

    await startGeneration({ models, id: _id, actor, body: { rework: {} } });
    await saveCandidate({ models, id: _id, body: { package: stubPackage('frontier'), parent: 3 }, actor });
    await drain();
    expect((await readWorkflow(models, _id)).generations.at(-1)).toMatchObject({
      status: 'failed',
      error: { code: 'stale' },
    });
  });

  it('ends a repair that changes nothing with no proposal and no revision, and names each finding it could not resolve', async () => {
    const { _id } = await fromSeed();
    const { package: base } = await readCandidate(models, _id, 1);
    await startGeneration({
      models,
      id: _id,
      actor,
      prepared: {
        revision: 1,
        base,
        request: { saga: base.saga, repair: [{ target: 'item.gone', problem: 'unused item' }] },
      },
    });
    await drain();
    const view = await readWorkflow(models, _id);
    const [generation] = view.generations;
    expect(generation.request).not.toHaveProperty('loreSource');
    expect(generation.steps.map(({ id }) => id)).toEqual(STUB_REPAIR_STEPS);
    expect(generation).toMatchObject({
      status: 'failed',
      candidate: null,
      error: {
        code: 'unchanged',
        retryable: false,
        message:
          'The repair changed nothing in revision 1: item.gone, the package holds no definition to correct. Its findings stay: correct them in Semantic package, or ask for another operation',
      },
    });
    expect(view.candidates).toHaveLength(1);
    expect(generation.activity.events.at(-1)).toMatchObject({ type: 'repair.no-op', severity: 'warning' });
    expect(generation.outcome).toMatchObject({ status: 'no-op', resolved: [], changed: 0 });
    expect(generation.activity.usage).toMatchObject({ requests: 0, unmeasured: 0, unpriced: 0 });
  });

  it('rejects a proposal on request, supersedes it with a newer generation, and refuses a stale accept', async () => {
    const { _id } = await fromSeed();
    await startGeneration({ models, id: _id, actor, body: { rework: { instruction: 'First' } } });
    await drain();
    let view = await rejectProposal({ models, id: _id, attempt: 1, actor });
    expect(view.generations[0].status).toBe('rejected');
    expect(view.candidates).toHaveLength(1);
    expect((await rejectProposal({ models, id: _id, attempt: 1, actor })).generations[0].status).toBe('rejected');
    await expect(acceptProposal({ models, id: _id, attempt: 1, actor })).rejects.toMatchObject({ status: 409 });

    await startGeneration({ models, id: _id, actor, body: { rework: { instruction: 'Second' } } });
    await drain();
    await startGeneration({ models, id: _id, actor, body: { rework: { instruction: 'Third' } } });
    view = await readWorkflow(models, _id);
    expect(view.generations.map(({ status }) => status)).toEqual(['rejected', 'rejected', 'queued']);
    await drain();
    await saveCandidate({
      models,
      id: _id,
      body: { package: stubPackage('frontier', [{ id: 'quest.more' }]), parent: 1 },
      actor,
    });
    await expect(acceptProposal({ models, id: _id, attempt: 3, actor })).rejects.toMatchObject({ status: 409 });
    expect((await readWorkflow(models, _id)).candidates).toHaveLength(2);
  });

  it('reworks the text of a package that does not parse, and keeps that text in the generation only', async () => {
    const { _id } = await startNew('');
    const source = '{ "saga": { "code": "ash-relay" }, "definitions": [ broken';
    await startGeneration({ models, id: _id, actor, body: { rework: { instruction: '', source } } });
    await drain();
    const view = await readWorkflow(models, _id);
    expect(view.generations[0]).toMatchObject({ status: 'proposed', baseRevision: null, newest: 1 });
    expect(view.generations[0].request).not.toHaveProperty('source');
    const generation = await readGeneration(models, _id, 1);
    expect(generation.request).toMatchObject({ rework: '', source });
    const page = { query: { createdBy: actor }, sort: {}, skip: 0, limit: 8 };
    const { data, total } = await listWorkflows(models, page);
    expect(total).toBe(1);
    expect(data[0]).toMatchObject({ sagaCode: 'ash-relay', generation: { attempt: 1, status: 'proposed' } });
    expect(data[0]).not.toHaveProperty('generations');
    expect(generation.state.package.saga.code).toBe('ash-relay');
    expect(view.candidates).toHaveLength(1);
    await expect(startGeneration({ models, id: _id, actor, body: { rework: { source: 7 } } })).rejects.toMatchObject({
      status: 400,
    });
  });

  it('opens a workflow on an uploaded package as it is, and refuses an upload over another package', async () => {
    const uploaded = { ...stubPackage('ember-line'), definitions: [{ id: 'quest.unused', name: 'Unused' }] };
    const view = await openWorkflow({ models, body: { package: uploaded }, actor });
    expect(view.sagaCode).toBe('ember-line');
    expect(view.baseline).toMatchObject({ kind: 'uploaded', digest: packageDigest(uploaded), stable: null });
    expect(view.candidates).toEqual([expect.objectContaining({ revision: 1, kind: 'uploaded', definitions: 1 })]);
    expect(view.package).toEqual(uploaded);
    expect(String((await openWorkflow({ models, body: { package: uploaded }, actor }))._id)).toBe(String(view._id));
    await expect(openWorkflow({ models, body: { package: stubPackage('ember-line') }, actor })).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('Your workflow of saga ember-line holds revision 1'),
    });
    await expect(openWorkflow({ models, body: { sagaCode: 'other', package: uploaded }, actor })).rejects.toMatchObject(
      { status: 400 },
    );
    await expect(openWorkflow({ models, body: { package: { definitions: [] } }, actor })).rejects.toMatchObject({
      status: 400,
      message: 'The package names no saga code: set saga.code',
    });
    await expect(openWorkflow({ models, body: { package: [] }, actor })).rejects.toMatchObject({ status: 400 });

    const over = await openWorkflow({
      models,
      body: { package: stubPackage('frontier', [{ id: 'quest.more' }]) },
      actor,
    });
    expect(over.baseline.kind).toBe('content');
    expect(over.candidates.map(({ revision, kind, parent }) => [revision, kind, parent])).toEqual([
      [1, 'content', null],
      [2, 'uploaded', 1],
    ]);
    const same = await openWorkflow({ models, body: { package: stubPackage('frontier') }, actor: 'moderator-2' });
    expect(same.candidates.map(({ kind }) => kind)).toEqual(['content']);
  });

  it('starts the Saga Engine worker on an empty database and imports no seed, no saga and no workflow', async () => {
    const worker = startSagaWorker(options, { intervalMs: 20 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    worker.stop();
    expect(await models.CyberiaSagaWorkflow.countDocuments({})).toBe(0);
    expect(await models.CyberiaSaga.countDocuments({})).toBe(0);
    expect(sourceCodes()).toEqual(['frontier']);
  });

  it('lists persisted workflows only: a seed is no workflow until a moderator creates the saga from it', async () => {
    const page = { query: { createdBy: actor }, sort: {}, skip: 0, limit: 10 };
    expect(await listWorkflows(models, page)).toEqual({ data: [], total: 0 });
    expect(sourceCodes()).toEqual(['frontier']);
    expect(readSeed('frontier')).toMatchObject({
      sagaCode: 'frontier',
      file: 'src/content/sagas/frontier.json',
      package: stubPackage(),
    });
    expect(() => readSeed('elsewhere')).toThrow(expect.objectContaining({ status: 404 }));
    const catalogRow = async () => (await sagaCatalog(options, {}, { owner: actor })).data[0];
    expect(await catalogRow()).toMatchObject({
      code: 'frontier',
      lifecycle: { seedAvailable: true, domainImported: false, workflowExists: false, workflowActive: false },
      workflow: null,
    });
    expect(await models.CyberiaSagaWorkflow.countDocuments({})).toBe(0);
    const { _id } = await fromSeed();
    expect((await listWorkflows(models, page)).data.map(({ _id: id }) => String(id))).toEqual([String(_id)]);
    expect((await catalogRow()).lifecycle).toEqual({
      seedAvailable: true,
      domainImported: false,
      workflowExists: true,
      workflowActive: true,
    });
    expect((await catalogRow()).workflow).toMatchObject({ revision: 1 });
  });

  it('shows a saga in the badge color of its newest revision, and in the hue of its code when it names none', async () => {
    const { _id } = await fromSeed();
    expect(await sagaColors(options)).toEqual({});
    const painted = stubPackage();
    painted.saga.color = '#1a2b3c';
    expect((await saveCandidate({ models, id: _id, body: { package: painted, parent: 1 }, actor })).color).toBe(
      '#1a2b3c',
    );
    expect(await sagaColors(options)).toEqual({ frontier: '#1a2b3c' });
    expect((await sagaCatalog(options, {}, { owner: actor })).data[0].color).toBe('#1a2b3c');
    await saveCandidate({ models, id: _id, body: { package: stubPackage(), parent: 2 }, actor });
    expect(await sagaColors(options)).toEqual({});
  });

  it('creates a saga from a seed once, however many creations run at once', async () => {
    const views = await Promise.all(Array.from({ length: 6 }, () => fromSeed()));
    expect(new Set(views.map(({ _id }) => String(_id))).size).toBe(1);
    expect(await models.CyberiaSagaWorkflow.countDocuments({})).toBe(1);
    expect(views[0].candidates.map(({ kind }) => kind)).toEqual(['content']);
  });

  it('treats a saga the content configuration ignores as absent, until the configuration names it no more', async () => {
    const { _id } = await fromSeed();
    writeIgnoredSagas(root, ['frontier']);
    const ignored = { status: 409, message: expect.stringContaining('ignored by cyberia-content.config.js') };
    expect(sourceCodes()).toEqual([]);
    const page = { query: {}, sort: {}, skip: 0, limit: 10 };
    expect(await listWorkflows(models, page)).toEqual({ data: [], total: 0 });
    expect((await sagaCatalog(options, {}, { owner: actor })).data).toEqual([]);
    await expect(ownWorkflow(models, _id, actor)).rejects.toMatchObject(ignored);
    await expect(fromSeed('moderator-2')).rejects.toMatchObject(ignored);
    await expect(
      openWorkflow({ models, body: { sagaCode: 'frontier', context: { prompt: 'x' } }, actor: 'moderator-2' }),
    ).rejects.toMatchObject(ignored);
    await expect(ensureWorkflow({ models, code: 'frontier', actor: 'moderator-2' })).rejects.toMatchObject(ignored);
    expect(() => readSeed('frontier')).toThrow(expect.objectContaining(ignored));

    writeIgnoredSagas(root, []);
    expect(sourceCodes()).toEqual(['frontier']);
    expect(await models.CyberiaSagaWorkflow.countDocuments({})).toBe(1);
    expect((await listWorkflows(models, page)).total).toBe(1);
    expect(await ownWorkflow(models, _id, actor)).toMatchObject({ sagaCode: 'frontier' });
  });

  it('ensures the workflow the CLI opens: a plan writes nothing, a rerun reuses it, a newer revision stays', async () => {
    expect(await ensureWorkflow({ models, code: 'frontier', actor, dryRun: true })).toEqual({
      status: 'planned',
      workflowId: null,
      revision: 1,
      digest: packageDigest(stubPackage()),
      source: { kind: 'content', digest: packageDigest(stubPackage()) },
    });
    expect(await models.CyberiaSagaWorkflow.countDocuments({})).toBe(0);
    const created = await ensureWorkflow({ models, code: 'frontier', actor });
    expect(created).toMatchObject({ status: 'created', revision: 1, digest: packageDigest(stubPackage()) });
    expect(await ensureWorkflow({ models, code: 'frontier', actor })).toEqual({ ...created, status: 'in-sync' });
    const edited = stubPackage('frontier', [{ id: 'quest.more' }]);
    await saveCandidate({ models, id: created.workflowId, body: { package: edited, parent: 1 }, actor });
    expect(await ensureWorkflow({ models, code: 'frontier', actor, dryRun: true })).toMatchObject({
      status: 'differs',
      revision: 2,
      digest: packageDigest(edited),
      source: { kind: 'content', digest: packageDigest(stubPackage()) },
    });
    expect((await readWorkflow(models, created.workflowId)).package).toEqual(edited);
    expect(await models.CyberiaSagaWorkflow.countDocuments({})).toBe(1);
  });

  it('gives a generation whose lease expired to another worker, and stores nothing of the worker that lost it', async () => {
    const { _id } = await startNew('A relay keeper');
    await startGeneration({ models, id: _id, actor });
    const now = Date.now();
    const first = await claimGeneration({ models, holder: 'worker-a', now: new Date(now), leaseMs: 1000 });
    expect(first).toEqual({ id: String(_id), attempt: 1 });
    expect(await claimGeneration({ models, holder: 'worker-b', now: new Date(now + 500) })).toBe(null);

    const lost = await runGeneration({
      models,
      ...first,
      holder: 'worker-a',
      heartbeatMs: 60000,
      runStep: async (state) => {
        expect(await claimGeneration({ models, holder: 'worker-b', now: new Date(now + 2000) })).toEqual(first);
        return { ...state, steps: STUB_STEPS, done: ['theme'] };
      },
    });
    expect(lost).toBe('lost');
    expect((await readGeneration(models, _id, 1)).state.done).toEqual([]);

    expect(await runGeneration({ models, ...first, holder: 'worker-b' })).toBe('completed');
    expect((await readGeneration(models, _id, 1)).state.done).toEqual(STUB_STEPS);
  });

  it('cancels a running step at once, stores nothing more, and resumes on a retry', async () => {
    const { _id } = await startNew('A relay keeper');
    await startGeneration({ models, id: _id, actor });
    const claimed = await claimGeneration({ models, holder: 'worker-a' });
    let started;
    const running = new Promise((resolve) => (started = resolve));
    const outcome = runGeneration({
      models,
      ...claimed,
      holder: 'worker-a',
      heartbeatMs: 20,
      runStep: (state, { signal }) =>
        new Promise((resolve, reject) => {
          started();
          signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    });
    await running;
    const requested = await cancelGeneration({ models, id: _id, attempt: 1, actor });
    expect(requested.generations[0].cancelRequestedAt).toBeTruthy();
    expect(await outcome).toBe('cancelled');
    const view = await readWorkflow(models, _id);
    expect(view.generations[0].status).toBe('cancelled');
    expect(view.candidates).toHaveLength(1);

    await retryGeneration({ models, id: _id, attempt: 1, actor });
    await drain();
    expect((await readWorkflow(models, _id)).generations[0]).toMatchObject({ status: 'completed', candidate: 2 });
  });

  it('cancels a generation that waits at once', async () => {
    const { _id } = await startNew('A relay keeper');
    await startGeneration({ models, id: _id, actor });
    const view = await cancelGeneration({ models, id: _id, attempt: 1, actor });
    expect(view.generations[0].status).toBe('cancelled');
    expect(await drain()).toBe(0);
  });

  it('fails a generation whose package breaks the content rules: no candidate takes it, and its state keeps it', async () => {
    const { _id } = await startNew('invalid');
    await startGeneration({ models, id: _id, actor });
    await drain();
    const view = await readWorkflow(models, _id);
    expect(view.generations[0]).toMatchObject({
      status: 'failed',
      candidate: null,
      error: { code: 'invalid', retryable: false },
      findings: [{ id: 'quest.relay-first', message: 'provider names unknown definition character.nobody' }],
    });
    expect(view.candidates).toHaveLength(1);
    expect((await readGeneration(models, _id, 1)).state.package.saga.code).toBe('ash-relay');
    await expect(retryGeneration({ models, id: _id, attempt: 1, actor })).rejects.toMatchObject({ status: 409 });
  });

  it('never lets a generated package bury a revision a moderator saved while it ran', async () => {
    const { _id } = await startNew('A relay keeper');
    await startGeneration({ models, id: _id, actor });
    const edited = { ...shell('ash-relay'), saga: { code: 'ash-relay', name: 'Edited', description: '' } };
    await saveCandidate({ models, id: _id, body: { package: edited, parent: 1 }, actor });
    await drain();
    const view = await readWorkflow(models, _id);
    expect(view.generations[0]).toMatchObject({ status: 'failed', error: { code: 'stale', retryable: false } });
    expect(view.candidates.map(({ kind }) => kind)).toEqual(['shell', 'edited']);
    expect(view.package).toEqual(edited);
    await expect(
      appendCandidate({ models, id: _id, pkg: shell('ash-relay'), kind: 'generated', actor, newest: 1 }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('keeps every candidate: an edit adds a revision, an equal package adds none, and a diff pairs definitions by id', async () => {
    const { _id } = await fromSeed();
    const edited = stubPackage();
    edited.definitions[0].description = 'Talk to the merchant twice.';
    let view = await saveCandidate({ models, id: _id, body: { package: edited, parent: 1 }, actor });
    expect(view.candidates.map(({ revision, kind, parent }) => [revision, kind, parent])).toEqual([
      [1, 'content', null],
      [2, 'edited', 1],
    ]);
    view = await saveCandidate({ models, id: _id, body: { package: edited, parent: 2 }, actor });
    expect(view.candidates).toHaveLength(2);
    expect((await readCandidate(models, _id, 1)).package).toEqual(stubPackage());

    const diff = await diffCandidate({ models, id: _id, body: { package: edited, revision: 1 } });
    expect(diff.entries).toEqual([
      {
        path: ['definitions', 'quest.relay-first', 'description'],
        op: 'change',
        before: 'Talk to the merchant.',
        after: 'Talk to the merchant twice.',
      },
    ]);
  });

  it('removes only the workflow of its moderator, and refuses while a generation of it works', async () => {
    const { _id } = await startNew('A relay keeper');
    await startGeneration({ models, id: _id, actor });
    await expect(removeWorkflow({ models, id: _id, actor: 'moderator-2' })).rejects.toMatchObject({ status: 404 });
    const claimed = await claimGeneration({ models, holder: 'worker-a' });
    let refusal;
    const outcome = await runGeneration({
      models,
      ...claimed,
      holder: 'worker-a',
      heartbeatMs: 60000,
      runStep: async (state) => {
        refusal = await removeWorkflow({ models, id: _id, actor }).catch((error) => error);
        return { ...state, steps: STUB_STEPS, done: STUB_STEPS, package: stubPackage('ash-relay'), findings: [] };
      },
    });
    expect(refusal).toMatchObject({ status: 409 });
    expect(outcome).toBe('completed');
    expect(await removeWorkflow({ models, id: _id, actor })).toEqual({ _id, sagaCode: 'ash-relay' });
    expect(await models.CyberiaSagaWorkflow.countDocuments({})).toBe(0);
    expect(fs.existsSync(sagaFile('frontier'))).toBe(true);
  });

  it('resets only the workflow of its moderator to revision 1 under the same id, in one write, and refuses while it works', async () => {
    const { _id } = await fromSeed();
    const other = await fromSeed('moderator-2');
    await steerPremise(models, _id, 'Keep this premise');
    const edited = stubPackage('frontier', [{ id: 'quest.more', name: 'More' }]);
    await saveCandidate({ models, id: _id, body: { package: edited, parent: 1 }, actor });
    await startGeneration({ models, id: _id, actor });
    await expect(resetWorkflow({ models, id: _id, actor })).rejects.toMatchObject({ status: 409 });
    await cancelGeneration({ models, id: _id, attempt: 1, actor });
    await expect(resetWorkflow({ models, id: _id, actor: 'moderator-2' })).rejects.toMatchObject({ status: 404 });
    const reset = await resetWorkflow({ models, id: _id, actor });
    expect(String(reset._id)).toBe(String(_id));
    expect(reset.candidates.map(({ revision, kind }) => [revision, kind])).toEqual([[1, 'content']]);
    expect(reset.latest.digest).toBe(packageDigest(stubPackage()));
    expect(reset.generations).toEqual([]);
    expect(reset.context.prompt).toBe('Keep this premise');
    expect(reset.history.map(({ action }) => action)).toEqual(['workflow.reset']);
    expect(await models.CyberiaSagaWorkflow.countDocuments({})).toBe(2);
    expect((await readWorkflow(models, other._id)).candidates).toHaveLength(1);
    expect(String((await resetWorkflow({ models, id: _id, actor }))._id)).toBe(String(_id));
    expect(fs.existsSync(sagaFile('frontier'))).toBe(true);
  });

  it('consolidates the workflows a moderator kept for one saga, newest candidate kept, every candidate once', async () => {
    await models.CyberiaSagaWorkflow.collection.dropIndex('createdBy_1_sagaCode_1');
    const at = (minutes) => new Date(Date.UTC(2026, 10, 1, 0, minutes));
    const candidate = (revision, pkg, kind, minutes, extra = {}) => ({
      revision,
      kind,
      package: pkg,
      digest: packageDigest(pkg),
      sagaCode: pkg.saga.code,
      name: pkg.saga.name,
      definitions: pkg.definitions.length,
      actor,
      at: at(minutes),
      ...extra,
    });
    const content = stubPackage();
    const edited = stubPackage('frontier', [{ id: 'quest.next', name: 'Next' }]);
    const generated = stubPackage('frontier', [{ id: 'quest.made', name: 'Made' }]);
    const generation = (attempt, minutes, status, made) => ({
      attempt,
      status,
      request: { prompt: 'A relay keeper' },
      state: { done: [] },
      steps: [],
      candidate: made,
      createdBy: actor,
      createdAt: at(minutes),
    });
    const { insertedIds } = await models.CyberiaSagaWorkflow.collection.insertMany([
      {
        sagaCode: 'frontier',
        createdBy: actor,
        context: {},
        candidates: [
          candidate(1, content, 'content', 1),
          candidate(2, generated, 'generated', 3, { generation: 1, parent: 1 }),
        ],
        generations: [generation(1, 2, 'completed', 2), generation(2, 4, 'running', null)],
        approval: { revision: 2, digest: packageDigest(generated), runId: 'run-1', by: actor, at: at(5) },
        metadataRun: { id: 'run-1', status: 'ready_for_review', steps: [] },
        exclusions: [],
        history: [{ action: 'workflow.created', actor, at: at(1), detail: 'first' }],
        updatedAt: at(5),
      },
      {
        sagaCode: 'frontier',
        createdBy: actor,
        context: {},
        candidates: [candidate(1, content, 'content', 6), candidate(2, edited, 'edited', 7, { parent: 1 })],
        generations: [],
        exclusions: [{ key: 'item:pistol', reason: 'Lore only', actor, at: at(7) }],
        history: [{ action: 'workflow.created', actor, at: at(6), detail: 'second' }],
        updatedAt: at(7),
      },
      {
        sagaCode: '',
        createdBy: actor,
        context: { prompt: 'Nothing yet' },
        candidates: [],
        generations: [],
        history: [],
      },
      {
        sagaCode: '',
        createdBy: 'moderator-2',
        context: {},
        candidates: [candidate(1, generated, 'generated', 8)],
        generations: [],
        history: [],
      },
    ]);
    const report = await consolidateWorkflows(models);
    expect(report).toMatchObject({ applied: false, removed: [{ _id: String(insertedIds[2]) }] });
    expect(await models.CyberiaSagaWorkflow.countDocuments({})).toBe(4);

    const applied = await consolidateWorkflows(models, { apply: true });
    expect(applied.merged).toEqual([
      expect.objectContaining({
        sagaCode: 'frontier',
        kept: String(insertedIds[1]),
        removed: [String(insertedIds[0])],
        candidates: 3,
        generations: 2,
        cancelled: [2],
      }),
    ]);
    expect(applied.coded).toEqual([{ _id: String(insertedIds[3]), sagaCode: 'frontier' }]);
    const kept = await readWorkflow(models, insertedIds[1]);
    expect(
      kept.candidates.map(({ revision, kind, parent, generation: made }) => [revision, kind, parent, made]),
    ).toEqual([
      [1, 'content', null, null],
      [2, 'generated', 1, 1],
      [3, 'edited', 1, null],
    ]);
    expect(kept.package).toEqual(edited);
    expect(kept.generations.map(({ attempt, status, candidate: made }) => [attempt, status, made])).toEqual([
      [1, 'completed', 2],
      [2, 'cancelled', null],
    ]);
    expect(kept).toMatchObject({ approval: null, metadataRun: null, proceduralRun: null, publicationRun: null });
    expect(kept.exclusions).toEqual([expect.objectContaining({ key: 'item:pistol' })]);
    expect(kept.history[0]).toMatchObject({ action: 'workflow.consolidated' });
    expect(kept.history.map(({ detail }) => detail)).toEqual(expect.arrayContaining(['first', 'second']));
    expect(await consolidateWorkflows(models, { apply: true })).toEqual({
      applied: true,
      merged: [],
      coded: [],
      removed: [],
    });
    await models.CyberiaSagaWorkflow.syncIndexes();
    expect(await models.CyberiaSagaWorkflow.countDocuments({})).toBe(2);
  });

  it('leaves a report row out with its reason, and takes it back', async () => {
    const { _id } = await startNew('A relay keeper');
    let view = await setExclusion({ models, id: _id, body: { key: 'item:pistol', reason: 'Lore only' }, actor });
    expect(view.exclusions).toEqual([expect.objectContaining({ key: 'item:pistol', reason: 'Lore only', actor })]);
    view = await setExclusion({ models, id: _id, body: { key: 'item:pistol', reason: '' }, actor });
    expect(view.exclusions).toEqual([]);
    expect(view.history.map(({ action }) => action).slice(0, 2)).toEqual(['exclusion.removed', 'exclusion.set']);
  });
});
