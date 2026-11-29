import express from 'express';
import { startSagaWorker } from '../../projects/cyberia/saga/saga-worker.js';
import { CyberiaSagaWorkflowController } from './cyberia-saga-workflow.controller.js';

/** @type {import('../types.js').ApiModuleDefinition} */
export const ApiModule = {
  id: 'cyberia-saga-workflow',
  services: ['database', 'auth'],
  /**
   * Starts the worker of the host path: generations and the three runs of each workflow.
   * @param {import('../types.js').ApiRouterContext} context
   * @returns {Promise<void>}
   */
  initialize: async (context) => {
    startSagaWorker(context);
  },
  /**
   * The workflow API of the Saga Engine: every route needs a moderator.
   * @param {import('../types.js').ApiRouterContext} context
   * @returns {import('express').Router}
   */
  createRouter(context) {
    const { auth } = context.services;
    const router = express.Router();
    const guards = auth.requireModerator;
    const handle = (method) => async (req, res) => await CyberiaSagaWorkflowController[method](req, res, context);
    router.get(`/`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'List your saga workflows'
        #swagger.description = 'Paginated summaries of the workflows of the signed-in moderator, newest change first: saga code, stage (stale, generating, failed, draft, findings, checked, approved, published), candidates, newest generation, approval and the state of each run.'
        #swagger.path = '/cyberia-saga-workflow'
        #swagger.method = 'get'
      */
      return await handle('get')(req, res);
    });
    router.post(`/`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Open your workflow on a saga'
        #swagger.description = 'Answers the one workflow the signed-in moderator has on the saga { sagaCode }, or creates it from an explicit request: a JSON seed { package }, or a blank saga with { context }. A new workflow opens on the package the content source holds as revision 1, else on its stable publication, else on the uploaded package, else on the empty package of the saga. sagaCode defaults to the code of the package. An uploaded package of a saga that exists becomes revision 2. 409 for a saga cyberia-content.config.js ignores, for a blank saga the content source holds a seed of (create it from that seed), and when the workflow of the moderator holds another package than the uploaded one. Needs the cyberia-content sources.'
        #swagger.path = '/cyberia-saga-workflow'
        #swagger.method = 'post'
      */
      return await handle('post')(req, res);
    });
    router.get(`/options`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Read the generation options'
        #swagger.description = 'The options of a semantic generation the content source offers: the default and the bounds of each option, the thinking levels, space contexts, tones, cultural exposures, naming pools, confederations and lore documents. Needs a cyberia-content source checkout.'
        #swagger.path = '/cyberia-saga-workflow/options'
        #swagger.method = 'get'
      */
      return await handle('options')(req, res);
    });
    router.get(`/seed/:code`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Read the seed of a saga'
        #swagger.description = 'The package the content source holds for a saga, as its file holds it, for a moderator to create the saga from with POST /. A read creates no workflow. 404 without a seed; 409 for a saga cyberia-content.config.js ignores or without a content source; 422 for a seed that does not parse.'
        #swagger.path = '/cyberia-saga-workflow/seed/{code}'
        #swagger.method = 'get'
      */
      return await handle('seed')(req, res);
    });
    router.get(`/:id`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Read a saga workflow'
        #swagger.description = 'The workflow of the signed-in moderator, read after a check of its live dependencies: summary, its seven phases (todo, ready, active, waiting, approval, attention, approved, done, published or stale) and the next action, narrative context, candidates without packages, the newest package, generations with steps, model calls and logs, the last check, the approval, the baseline of its live dependencies, the lock of each stage, exclusions, the metadata run, the procedural run, the topology run, the topology candidate head with its universe and approval, the publication, the stale state (each live dependency that changed, with its expected and current version) and the newest history. 404 for a workflow of another moderator.'
        #swagger.path = '/cyberia-saga-workflow/{id}'
        #swagger.method = 'get'
      */
      return await handle('get')(req, res);
    });
    router.delete(`/:id`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Remove your saga workflow'
        #swagger.description = 'Removes the workflow record: its candidates, generations, approval and runs. Maps, items, renders, quests, actions, dialogues, skills, map populations, item generations, the stored saga and the content source stay. 404 for a workflow of another moderator.'
        #swagger.path = '/cyberia-saga-workflow/{id}'
        #swagger.method = 'delete'
      */
      return await handle('delete')(req, res);
    });
    router.post(`/:id/reset`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Reset your saga workflow'
        #swagger.description = 'Starts the workflow again under the same id: revision 1 on the seed of the content source, else on the stable publication, else on the empty package of the saga, with the narrative context it holds. Each open map population its procedural run made is superseded first (its drafts stay as history). Its revisions, generations, validation, approvals, runs, topology candidate and stale state then go in one write. Live maps, worlds, universes, items, renders, quests, actions, dialogues, skills, the stored saga, the content source and every other workflow stay. The reset is the one way to change an approved stage or to leave a stale state. 404 for a workflow of another moderator; 409 while a generation or a run works, or while its publication holds the saga.'
        #swagger.path = '/cyberia-saga-workflow/{id}/reset'
        #swagger.method = 'post'
      */
      return await handle('reset')(req, res);
    });
    router.put(`/:id/context`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Set the narrative context'
        #swagger.description = 'Sets fields of the generation context of the workflow: prompt, saga { code, name, description }, reuse and sagas. The narrative options travel with each AI request, not in the context. 400 for a value the generation options do not take, or another saga code.'
        #swagger.path = '/cyberia-saga-workflow/{id}/context'
        #swagger.method = 'put'
      */
      return await handle('context')(req, res);
    });
    router.post(`/:id/generations`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Queue a generation'
        #swagger.description = 'Freezes the request of the generation context with the { narrative } options of this request (loreSource, spaceContext, tone, factionContext, characterContext, culturalExposure; each one left out takes the generator default) and the content provenance into the next generation. The background worker runs it step by step under a lease. Its package becomes the next candidate when it passes the content rules and no newer candidate was saved meanwhile. With { rework: { instruction, source } } the LLM reworks the whole newest candidate as the instruction asks, or the text source of a package that does not parse. With { repair: true } it repairs the findings of the metadata gates of the newest candidate with the smallest change and no narrative option: the migration and the safe composition repairs apply first with no LLM. With { addition: { instruction, findings } } it extends the newest candidate with what the instruction asks for and meets each selected recommendation (findings: report row keys of warnings an addition meets), in one request, with the narrative the package holds and no narrative option; it removes no definition, and the migration applies first. A rework, a repair or an addition ends proposed: a moderator reviews, accepts or rejects it, and a newer generation rejects it. 400 for an addition with neither an instruction nor a finding, or a finding no addition meets; 409 while a generation of the workflow runs, for a revision with nothing to repair, or a finding the newest revision no longer holds.'
        #swagger.path = '/cyberia-saga-workflow/{id}/generations'
        #swagger.method = 'post'
      */
      return await handle('generate')(req, res);
    });
    router.get(`/:id/generations/:attempt`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Read a generation'
        #swagger.description = 'The generation with its frozen request, provenance, steps, logs and the generator state: the stage results a retry resumes from.'
        #swagger.path = '/cyberia-saga-workflow/{id}/generations/{attempt}'
        #swagger.method = 'get'
      */
      return await handle('generation')(req, res);
    });
    router.post(`/:id/generations/:attempt/cancel`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Cancel a generation'
        #swagger.description = 'Cancels a queued generation at once; a running one stops at its next check and stores nothing more.'
        #swagger.path = '/cyberia-saga-workflow/{id}/generations/{attempt}/cancel'
        #swagger.method = 'post'
      */
      return await handle('cancelGeneration')(req, res);
    });
    router.post(`/:id/generations/:attempt/retry`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Retry a generation'
        #swagger.description = 'Queues a failed or cancelled generation again; it resumes at its first step not done. 409 when the generator refused its request.'
        #swagger.path = '/cyberia-saga-workflow/{id}/generations/{attempt}/retry'
        #swagger.method = 'post'
      */
      return await handle('retryGeneration')(req, res);
    });
    router.get(`/:id/generations/:attempt/review`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Review a proposal'
        #swagger.description = 'The proposal of a repair, an addition or a rework with no LLM: its operation, the revision it read, each JSON path it changes, the metadata gates on it as a validation reads them (ok, errors, warnings), its findings against those of the revision it read (findings: resolved, remaining, introduced, each with its report row key), and the conflicts an addition names. 409 for a generation that holds no proposal.'
        #swagger.path = '/cyberia-saga-workflow/{id}/generations/{attempt}/review'
        #swagger.method = 'get'
      */
      return await handle('reviewProposal')(req, res);
    });
    router.post(`/:id/generations/:attempt/accept`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Accept a proposal'
        #swagger.description = 'The package of the proposal, with its world drafts over those of the revision it read, becomes the next revision, and the validation runs on it at once with its procedural input, as POST /{id}/validate does; a repeated accept answers the same revision. 409 for a generation that holds no proposal, or a revision saved after the proposal started.'
        #swagger.path = '/cyberia-saga-workflow/{id}/generations/{attempt}/accept'
        #swagger.method = 'post'
      */
      return await handle('acceptProposal')(req, res);
    });
    router.post(`/:id/generations/:attempt/reject`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Reject a proposal'
        #swagger.description = 'No revision takes the proposal; its generation keeps its state. A repeated reject changes nothing.'
        #swagger.path = '/cyberia-saga-workflow/{id}/generations/{attempt}/reject'
        #swagger.method = 'post'
      */
      return await handle('rejectProposal')(req, res);
    });
    router.get(`/:id/candidates/:revision`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Read a candidate'
        #swagger.description = 'One candidate revision with its package, world drafts, kind, digest, parent and actor.'
        #swagger.path = '/cyberia-saga-workflow/{id}/candidates/{revision}'
        #swagger.method = 'get'
      */
      return await handle('candidate')(req, res);
    });
    router.post(`/:id/candidates`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Save a candidate'
        #swagger.description = 'Saves { package, drafts, parent } as the next revision. drafts, the world drafts { domain, code, data, reason, base } of the market profiles, economies and conf of the target world, replaces those of the parent; without it the parent drafts stay. It writes nothing outside the workflow; a package and drafts equal to the newest add nothing. 400 for a malformed draft.'
        #swagger.path = '/cyberia-saga-workflow/{id}/candidates'
        #swagger.method = 'post'
      */
      return await handle('saveCandidate')(req, res);
    });
    router.post(`/:id/diff`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Diff a package'
        #swagger.description = 'The differences of { package } from the candidate { revision }: each changed, added or removed JSON path; definitions pair by id, item policies by itemId.'
        #swagger.path = '/cyberia-saga-workflow/{id}/diff'
        #swagger.method = 'post'
      */
      return await handle('diff')(req, res);
    });
    router.post(`/:id/validate`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Validate the newest candidate'
        #swagger.description = 'Validates the newest candidate { revision } with no LLM: the cyberia-content rules against the foundation, every other saga and the runtime contract, and every metadata gate of its completeness report, the procedural input included: each item the revision reaches needs one identity. When the only blocking findings are items the foundation or another saga of the content artifact defines, it first stores each definition with no render and binds its label, through the content import, then validates again. It stores the blocking findings, the warnings with their JSON paths, the procedural input (each item with its source and render strategy: existing, generated, fallback or invalid), the items it prepared, and the content artifact and runtime contract it read; it changes no package. A valid revision becomes the approved revision, the one authorization of the Procedural Auto Run; an invalid one leaves no approval. The first procedural run start on it records the baseline of its live dependencies (the content artifact, the runtime contract, the world of the saga and the worlds that own its maps and places, its maps, the universes that hold those worlds, the conf of the world, and each economy and market it drafts), and locks it. 409 for a revision that is not the newest, a locked revision, a stale workflow, or while the AI run works.'
        #swagger.path = '/cyberia-saga-workflow/{id}/validate'
        #swagger.method = 'post'
      */
      return await handle('validate')(req, res);
    });
    router.get(`/:id/cleanup`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Preview the cleanup of the newest candidate'
        #swagger.description = 'The deterministic cleanup of the newest candidate, with no LLM: the usage of each definition it defines (used, externally-referenced, unused, redundant-identical, possible-duplicate, usage-unknown) with the reason, the references it moves to a surviving duplicate or drops from an art direction match, the foundation references no definition names after it, the unused dialogues with the definition each comes from, the definition counts before and after, and the content check of the cleaned package. External usage reads the catalog bindings, the stored documents the candidate does not compile, the other sagas and each instance snapshot of the content artifact; a source it cannot read makes the usage unknown. It changes nothing. proposal is the digest of the cleaned package, empty when there is nothing to clean. 409 for a revision that does not compile.'
        #swagger.path = '/cyberia-saga-workflow/{id}/cleanup'
        #swagger.method = 'get'
      */
      return await handle('cleanup')(req, res);
    });
    router.post(`/:id/cleanup`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Apply the cleanup of the newest candidate'
        #swagger.description = 'Saves the cleanup a moderator previewed, { revision, proposal }, as the next revision (kind cleaned, the world drafts of its parent), then validates it as POST /{id}/validate does. 400 without a revision or a proposal; 409 for another newest revision, while the AI run works, with nothing to clean, for a proposal the newest revision no longer gives, or a cleaned package that fails the content rules.'
        #swagger.path = '/cyberia-saga-workflow/{id}/cleanup'
        #swagger.method = 'post'
      */
      return await handle('applyCleanup')(req, res);
    });
    router.put(`/:id/exclusions`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Exclude a report row'
        #swagger.description = 'Leaves the report row { key } out with a { reason }; an empty reason takes it back.'
        #swagger.path = '/cyberia-saga-workflow/{id}/exclusions'
        #swagger.method = 'put'
      */
      return await handle('exclusion')(req, res);
    });
    router.post(`/:id/runs/:run`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Start a run of a saga workflow'
        #swagger.description = 'Starts the run :run on { revision }. metadata: the AI generation a moderator asks for, on the newest candidate, with the { narrative } options of an empty package (loreSource, spaceContext, tone, factionContext, characterContext, culturalExposure; each one left out takes the generator default): it audits the content rules, the foundation references, the composition contract of each map (a map whose biome has one floor or portal takes it with no LLM) and the coverage, migrates, generates what the coverage lacks and repairs each finding that names a saga definition with each LLM call recorded, checks and ends with the metadata readiness; it approves nothing: a validation does. procedural: on the approved revision whose metadata gates hold, each map composition and item identity included (409 names the first blocker), it hands the maps, items and entity-type defaults the database lacks to the Procedural Engine as drafts, draws and suggests once the renders of items no map places or several maps place or gives each one no generator draws its primitive fallback, populates each map with that one render for each item it shares, reconciling the placements it holds before it adds any, previews the provider cell and dialogues of each quest and action on the final placements, and ends with the procedural readiness; it writes nothing the game runtime reads. topology: on the approved revision once a moderator approved its procedural candidate, it proposes the topology of the world of the saga and of each world that owns a saga map (maps, a seeded Portal Connector ring through free portal entities, layout cells, spawn) and of its universe (the live universe that holds the world, else the one the candidate names, else the one the owners of its places share, else one of its own code with no link; the world leaves every other universe of the candidate), starts from the current candidate with every moderator edit, adds only what the saga needs, reaches each required map a player misses through a free portal entity, a portal no route needs or a route the new maps continue, writes the topology candidate of the workflow, checks it on the live state and ends ready for one approval, or blocked; no live world or universe changes; a moderator skips none of its steps. publication: on the approved revision and topology, with { review }, the digest of the content plan the final review showed, { topology }, the digest of the approved topology it showed, { providers }, the provider cells it approved as [{ kind, code, mapCode, cellX, cellY }], { maps }, the shared maps whose structural changes it approved, and { list }, the world of the saga when the final review lists it; it refuses a store that changed since that review, a render whose approval was taken back, a provider cell the review did not show, and a topology that no longer holds, records the impact plan, imports the saga into the served database, binds the approved renders and primitive fallbacks, publishes each map population, links the reviewed providers and dialogues, applies the approved topology to the worlds and the universes at the revisions it approved, verifies the live topology and every drawn render, lists the world { list } names, makes the saga stable, then asks each live game server of a changed world to reload without waiting for it: a world with no game server is awaiting boot. GET /:id/runtime follows the game servers. Each start, and each plan of a run, checks the live dependencies of the workflow first: one that changed makes the workflow stale and ends the run. 400 for a field the run does not take, or narrative options for a package with definitions; 409 when what the run works on is not ready, its stage is approved, or the workflow is stale; a run that holds answers as it is.'
        #swagger.path = '/cyberia-saga-workflow/{id}/runs/{run}'
        #swagger.method = 'post'
      */
      return await handle('startRun')(req, res);
    });
    router.get(`/:id/runs/:run`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Read a run of a saga workflow'
        #swagger.description = 'The run :run (metadata, procedural, topology or publication): its status, basis, steps with their outputs and findings, the step that waits for a moderator, and its summary with the outcome. Null when it never ran.'
        #swagger.path = '/cyberia-saga-workflow/{id}/runs/{run}'
        #swagger.method = 'get'
      */
      return await handle('run')(req, res);
    });
    router.get(`/:id/runs/:run/events`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Read the events of a run'
        #swagger.description = 'The events of the run :run after ?afterSequence=, in order, at most ?limit= (200): the history a client reads again after a reconnection.'
        #swagger.path = '/cyberia-saga-workflow/{id}/runs/{run}/events'
        #swagger.method = 'get'
      */
      return await handle('runEvents')(req, res);
    });
    router.post(`/:id/runs/:run/pause`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Pause a run'
        #swagger.description = 'The run pauses after the operation that runs.'
        #swagger.path = '/cyberia-saga-workflow/{id}/runs/{run}/pause'
        #swagger.method = 'post'
      */
      return await handle('pauseRun')(req, res);
    });
    router.post(`/:id/runs/:run/resume`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Resume a run'
        #swagger.description = 'Resumes a paused run, one that waits for a moderator, or a publication that ended after a write, from its last recorded step. { skip: true } continues without the step it waits on. 409 on a stale workflow.'
        #swagger.path = '/cyberia-saga-workflow/{id}/runs/{run}/resume'
        #swagger.method = 'post'
      */
      return await handle('resumeRun')(req, res);
    });
    router.post(`/:id/runs/:run/stop`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Stop a run'
        #swagger.description = 'The run stops after the operation that runs and cancels its generation that still runs. Every candidate and record stays; what the Procedural Engine made stays there.'
        #swagger.path = '/cyberia-saga-workflow/{id}/runs/{run}/stop'
        #swagger.method = 'post'
      */
      return await handle('stopRun')(req, res);
    });
    router.get(`/:id/runs/:run/reset`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Preview the reset of a run'
        #swagger.description = 'What a reset of the run does, before it does it: { run, working, generation, populations }. Each map population the run worked on is superseded (an open population the run made: its run stops, it is cancelled, its drafts stay as history) or kept, with why. Null when the run never ran. Nothing is written.'
        #swagger.path = '/cyberia-saga-workflow/{id}/runs/{run}/reset'
        #swagger.method = 'get'
      */
      return await handle('resetImpact')(req, res);
    });
    router.post(`/:id/runs/:run/reset`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Reset a run'
        #swagger.description = 'Removes a paused, waiting or ended run with its plan and events, stops its generation that still runs, and supersedes each open map population the run made, as the preview names them. Candidates, generations, the approval, item generations, published records, moderator populations and the history stay; nothing is deleted. A second reset does nothing. 409 while the run works, once its stage is approved, or on a stale workflow: a reset of the workflow changes those.'
        #swagger.path = '/cyberia-saga-workflow/{id}/runs/{run}/reset'
        #swagger.method = 'post'
      */
      return await handle('resetRun')(req, res);
    });
    router.get(`/:id/procedural-review`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Read the procedural review'
        #swagger.description = 'The procedural candidate of the approved revision once its procedural run ended ready: the run and the snapshot of its readiness check, the approval, each map with its result, each render with its state, each entity a map of the saga composes with the entity default the runtime picks for it, its live, dead, drop and inventory items, its resolved inventory with the type and render of each item and its combat readiness, and the audio configuration of each map. Nothing is written. 409 before the run ended ready.'
        #swagger.path = '/cyberia-saga-workflow/{id}/procedural-review'
        #swagger.method = 'get'
      */
      return await handle('proceduralReview')(req, res);
    });
    router.post(`/:id/procedural/approve`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Approve the procedural candidate'
        #swagger.description = 'Approves the procedural candidate { runId, snapshot } the procedural review showed, once its readiness check gives that snapshot again now and no live dependency of the workflow changed. The approval records the baseline of the workflow and opens the World Topology Auto Run; the approved candidate no longer changes. Approving it again writes nothing. 409 for another run or snapshot, a candidate that changed since its check, or a stale workflow.'
        #swagger.path = '/cyberia-saga-workflow/{id}/procedural/approve'
        #swagger.method = 'post'
      */
      return await handle('approveProcedural')(req, res);
    });
    router.get(`/:id/topology`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Read the world topology candidate'
        #swagger.description = 'The topology candidate of the approved revision: its revision, digest, source and provenance, the universe of the world and why (member, chosen, related or own), the live and candidate universe memberships of the world, the decisions its proposal made automatically, the edits, the approval, why it takes no change (locked), the stale state, its checks on the live state (errors and warnings), and each world and universe with its graph before and after and what changed: maps, portals by source endpoint, layout cells, spawn, members and links. Null before the first topology run. It writes only the stale state and fresh checks.'
        #swagger.path = '/cyberia-saga-workflow/{id}/topology'
        #swagger.method = 'get'
      */
      return await handle('topology')(req, res);
    });
    router.post(`/:id/topology/approve`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Approve the world topology'
        #swagger.description = 'Approves the whole topology candidate { revision, digest } once its checks hold on the live state (no error) and no live dependency of the workflow changed. One approval covers every change of the candidate and records the baseline of the workflow. The approval opens the final review, and the approved candidate takes no further write. Approving it again writes nothing. 409 for another revision or digest, a stale candidate or workflow, or checks that do not hold.'
        #swagger.path = '/cyberia-saga-workflow/{id}/topology/approve'
        #swagger.method = 'post'
      */
      return await handle('approveTopology')(req, res);
    });
    router.post(`/:id/topology/portals`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Check portals on the topology maps'
        #swagger.description = 'What { mapCodes, portals, playerSpawn } connect on the maps of the topology candidate, walked from the spawn: unreachable maps, portals with no portal entity at their source, portals outside the world and portal entities no portal starts from. Nothing is stored.'
        #swagger.path = '/cyberia-saga-workflow/{id}/topology/portals'
        #swagger.method = 'post'
      */
      return await handle('topologyPortals')(req, res);
    });
    router.post(`/:id/topology/portal-connect`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Propose portals on the topology maps'
        #swagger.description = 'The portals of { mapCodes, portals, playerSpawn } once each map a player cannot reach from the spawn is connected on the maps of the topology candidate, as the World Topology Auto Run connects it: the portals stay and only what the maps miss is added; a world with no portal takes the whole Portal Connector ring. Nothing is stored: the Instance Studio saves them to the candidate.'
        #swagger.path = '/cyberia-saga-workflow/{id}/topology/portal-connect'
        #swagger.method = 'post'
      */
      return await handle('topologyPortalConnect')(req, res);
    });
    router.get(`/:id/topology/world-preview/:code`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Topology world preview'
        #swagger.description = 'The preview of a world of the topology candidate at ?revision=: its maps on their cells with its portals, each drafted map drawn from its population draft. Nothing is stored.'
        #swagger.path = '/cyberia-saga-workflow/{id}/topology/world-preview/{code}'
        #swagger.method = 'get'
      */
      return await handle('topologyWorldPicture')(req, res);
    });
    router.get(`/:id/topology/:kind/:code`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Read a topology document'
        #swagger.description = 'A world (:kind instances) or universe (:kind universes) of the topology candidate as a Studio edits it: the Studio fields, the topology fields of the candidate over the live ones, its state, revisions and the candidate revision. 404 for a document neither the host nor the candidate holds.'
        #swagger.path = '/cyberia-saga-workflow/{id}/topology/{kind}/{code}'
        #swagger.method = 'get'
      */
      return await handle('topologyDraft')(req, res);
    });
    router.put(`/:id/topology/:kind/:code`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Save a topology document'
        #swagger.description = 'Saves { document, revision } of a world or universe into the topology candidate: its topology fields (maps, portals, layout and spawn; or members and links) become the document of the candidate, and revision names the document revision the Studio read. The live document does not change. A universe that holds the world of the saga becomes the universe a moderator chose; a save never moves the world out of the live universe that holds it. 400 for a change of a field outside the topology, or a world moved out of its live universe; 409 for a stale revision, a stale candidate or workflow, an approved topology, or a run that works.'
        #swagger.path = '/cyberia-saga-workflow/{id}/topology/{kind}/{code}'
        #swagger.method = 'put'
      */
      return await handle('saveTopologyDraft')(req, res);
    });
    router.get(`/:id/final-review`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Read the Final Review'
        #swagger.description = 'The Final Review of the approved revision once its topology is approved: the summary (ready or blocked, blocking and warning counts, affected maps, worlds, universes and external configuration, each part of the publication, the readiness of each earlier stage at its exact approval, and the decisions the publication applies), the review and impact digests an approval binds, the approval, and the completeness report and publication impact the details show. Nothing is written. 409 before the topology approval.'
        #swagger.path = '/cyberia-saga-workflow/{id}/final-review'
        #swagger.method = 'get'
      */
      return await handle('finalReview')(req, res);
    });
    router.post(`/:id/final-review/approve`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Approve the Final Review'
        #swagger.description = 'Approves the whole Final Review { review, impact, providers?, list? }: the digests the Final Review showed, the provider cells chosen and the world to list. One approval covers every change it shows, the structural changes of shared maps included. The review is read again and must give those digests. The approval binds the approved revision, the procedural run and snapshot, the topology candidate and the baseline of the workflow, and never changes. Approving it again with its digests writes nothing. 409 for a candidate that is not ready, digests that changed, a run that works, an approved review, or a live dependency that changed.'
        #swagger.path = '/cyberia-saga-workflow/{id}/final-review/approve'
        #swagger.method = 'post'
      */
      return await handle('approveFinalReview')(req, res);
    });
    router.get(`/:id/maps/:code/draft`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Read a map draft of the workflow'
        #swagger.description = 'The draft of map :code in the saga draft context: the grid and placements of the map population of the procedural run of the workflow, with the workflow that holds it. The map may not exist live yet. 404 for a map the workflow does not draft.'
        #swagger.path = '/cyberia-saga-workflow/{id}/maps/{code}/draft'
        #swagger.method = 'get'
      */
      return await handle('mapDraft')(req, res);
    });
    router.put(`/:id/maps/:code/draft`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Save a map draft of the workflow'
        #swagger.description = 'Saves { grid, entities, revision, baseRevision } into the map population of the procedural run of the workflow; revision names the draft revision the editor read. The live map does not change; the procedural run checks the change when it runs again. 409 once the procedural review is approved, on a stale workflow, for a run that works, a closed population or a stale draft revision.'
        #swagger.path = '/cyberia-saga-workflow/{id}/maps/{code}/draft'
        #swagger.method = 'put'
      */
      return await handle('saveMapDraft')(req, res);
    });
    router.get(`/:id/runtime`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Read the runtime of the publication'
        #swagger.description = 'The game servers of each world the last publication changed, from the registry: each process (serverId, url, state, seq, build, releaseId, worldVersion, reload, reloaded, startedAt, lastSeen) with its status (ready, draining, reload-requested, reload-pending, reload-failed, outdated, unverifiable, stale), each endpoint by url, the world status (awaiting-boot, ready, partial, reload-requested, reload-pending, loaded, degraded, stale), the version a process must run, whether it is listed and whether it takes sessions. The content stays published whatever the runtime is. Null before a publication made the saga stable.'
        #swagger.path = '/cyberia-saga-workflow/{id}/runtime'
        #swagger.method = 'get'
      */
      return await handle('runtime')(req, res);
    });
    router.post(`/:id/runtime/reload`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Reload the game servers'
        #swagger.description = 'Asks each live game server of the worlds of the last publication that runs another world version for a reload: an outdated process, one whose reload failed, and one whose request waited too long. A draining process and an open request are not asked. The content stays as published. 409 before a publication made the saga stable.'
        #swagger.path = '/cyberia-saga-workflow/{id}/runtime/reload'
        #swagger.method = 'post'
      */
      return await handle('reloadRuntime')(req, res);
    });
    router.get(`/:id/report`, ...guards, async (req, res) => {
      /*
        #swagger.summary = 'Read the completeness report'
        #swagger.description = 'The completeness report of the candidate ?revision= (the newest by default): one row per dependency with its status, level, remedy and owner editor, and the metadata, narrative, gameplay, items, economy, visual, spatial, integration and runtime gates. A row the publication writes is pending, never an error.'
        #swagger.path = '/cyberia-saga-workflow/{id}/report'
        #swagger.method = 'get'
      */
      return await handle('report')(req, res);
    });
    return router;
  },
};
