/**
 * The publication of a saga workflow: the approved Final Review goes to the live database this host
 * serves, whether or not a game server runs. A moderator starts it on the approved revision once the
 * Final Review is approved ({@link finalReviewApproved}). The approval holds every decision the
 * publication applies: the review, impact and plan digests, the provider cell of each quest and action,
 * the shared maps whose structural changes it approved and the world to list. It never touches a
 * content checkout, an artifact, a release or a content lifecycle.
 *
 * The worker checks the live dependencies of the workflow before the preflight (`saga-dependencies.js`):
 * a change makes the workflow stale and ends the run. The preflight runs every non-mutating check
 * before the first write, and runs only the immutable plan the Final Review approved
 * (`saga-publication-plan.js`): each step holds its operation, with the version each resource it writes
 * must be at. Each operation stays with the domain that owns it, in dependency order: the saga import
 * writes the documents of the revision, its items, saga record, world and conf, and lists no map; the
 * Procedural Engine binds the approved renders and fallback renders and publishes each map
 * population onto the stored map; the synchronization of the saga writes the provider cells and
 * dialogue links; the worlds take the approved topology in one map registry transaction, then the
 * universes take theirs; the live documents and every drawn item are verified; the listed world joins
 * the world list; and the saga becomes stable. Every database operation is required: a step that holds
 * waits for a resume, never for a skip.
 *
 * Each operation is idempotent, checks its resources just before it writes, and is recorded: a
 * publication that stopped resumes from the operation it stopped at, and a new publication of the same
 * result writes nothing twice. A resource at the version the plan expects, or at the version an earlier
 * operation of this publication wrote, is written; any other version is a change of another writer:
 * the operation waits for a recovery (`precondition`), and nothing writes over the change. A map
 * population follows the map and binding moves the saga import of this publication made. A world or
 * universe accepts the topology only at the revision the approval read, or at the revision this
 * publication's own saga import left it at, with its topology fields unchanged. The stable step makes
 * the published package the stable definition of the saga ({@link commitStable}) only after the
 * verification: the database publication is `published` from then on. The saga import writes the saga
 * record only while it holds the stable definition this workflow builds on and no other workflow
 * publishes, and names this publication pending until the stable step completes. No game server reloads
 * during the database publication: the reload step comes after, asks each live game server of a changed
 * world and ends, and the runtime view (`saga-runtime.js`) follows each process from the registry.
 *
 * @module src/projects/cyberia/saga/saga-publication.js
 * @namespace CyberiaSagaPublication
 */
import canonicalize from 'canonicalize';
import { DataBaseProviderService } from '../../../db/database-provider.js';
import { AUTO_RUN_HOLDS, LISTED_STATUS } from '../../../client/components/cyberia/SharedDefaultsCyberia.js';
import { instanceCache } from '../../../api/cyberia-instance/cyberia-instance.service.js';
import { liveServers } from '../../../api/cyberia-server-registry/cyberia-server-registry.service.js';
import { CacheService } from '../../../runtime/express/storage/cache.js';
import { revisionGuard } from '../../../runtime/express/storage/revision.js';
import { bindingProblems } from '../catalog/catalog-consistency.js';
import { CyberiaAudioService } from '../../../api/cyberia-audio/cyberia-audio.service.js';
import { CyberiaMapAudioConfService } from '../../../api/cyberia-map-audio-conf/cyberia-map-audio-conf.service.js';
import { audioRecordsPath } from '../instance/seed-audio.js';
import { registryModels, registryTransaction } from '../instance/map-registry.js';
import { requestWorldReloads, runtimeStatus, worldRuntime, worldVersions } from '../runtime/world-convergence.js';
import { contentPlanEntries, optionalContentArtifact, unplannedEntries } from '../content/content-artifact.js';
import { proceduralModels } from '../procedural/engine.js';
import { promoteDraft, promoteJob } from '../procedural/jobs/promotion.js';
import { populationModels } from '../procedural/population/map-context.js';
import {
  findPopulation,
  followImportedBindings,
  followImportedMap,
  populationStatus,
  targetsOf,
} from '../procedural/population/population.js';
import { requestPublication, retryPublication } from '../procedural/population/publication.js';
import {
  SAGA_RUN_ACTOR,
  candidateReadiness,
  finding,
  outcome,
  plural,
  publicationReadiness,
} from './saga-auto-run-planner.js';
import { impactDigest } from './saga-final-review.js';
import { publicationImpact } from './saga-impact.js';
import { acceptedChanges, populationBlockers, readyPopulations } from './saga-procedural-review.js';
import { audioSeeds, fallbackRenders, generatedRenders, publicationPlan } from './saga-publication-plan.js';
import { importSaga, reviewDigest } from './saga-import.js';
import { sameCell, syncSaga } from './saga-sync.js';
import { checkTopology, instanceTopology, topologySource, universeTopology } from './saga-topology.js';
import {
  approvalCurrent,
  contentStatus,
  finalReviewApproved,
  packageDigest,
  publicationState,
  topologyApproved,
} from './saga-workflow.js';
import { commitStable, recordPackage, stableConflict, stableGuard } from './saga-stable.js';
import { invalidateContentCache } from '../content/content-cache.js';
import { candidateReport, indexOver, liveMapIntegrity } from './saga-report.js';

const httpError = (status, message) => Object.assign(new Error(message), { status, expected: true });
/** A refusal of a resource that is not at the version the approved plan expects: the run needs recovery. */
const preconditionFailed = (message) => Object.assign(httpError(409, message), { category: 'precondition' });
const isClientError = (error) => error?.status >= 400 && error?.status < 500;
const cellText = ({ mapCode, cellX, cellY }) => `${mapCode} (${cellX}, ${cellY})`;
const same = (a, b) =>
  canonicalize(JSON.parse(JSON.stringify(a ?? null))) === canonicalize(JSON.parse(JSON.stringify(b ?? null)));

/** The topology fields of a world no document holds yet: what a world the saga import created holds. */
const EMPTY_WORLD = Object.freeze(instanceTopology(null));

/** The approved revision compiled, and the procedural run it publishes, both still as reviewed. */
async function reviewed({ models, workflow, run, options, check }) {
  if (!approvalCurrent(workflow) || workflow.approval.revision !== run.basis.revision)
    throw httpError(409, `Revision ${run.basis.revision} is no longer the approved revision: review the newest one`);
  const procedural = workflow.proceduralRun;
  if (procedural?.status !== 'ready_for_review' || procedural.summary?.outcome !== 'ready')
    throw httpError(409, 'The procedural run of the approved revision did not end ready: reset the workflow');
  const { semantic, report } = await candidateReport({
    models,
    id: workflow._id,
    revision: run.basis.revision,
    options,
    check,
  });
  return {
    compiled: semantic.compiled,
    pkg: semantic.package,
    index: indexOver(optionalContentArtifact(), semantic.context),
    procedural,
    report,
  };
}

/**
 * Refuses a candidate that is not ready now, or that differs from the snapshot its readiness check
 * passed on: another map result, render state or render cid ({@link candidateReadiness}).
 */
function assertReadiness(report, procedural) {
  const checked = procedural.steps.find(({ kind }) => kind === 'readiness')?.output?.readiness;
  const now = candidateReadiness(report, procedural);
  if (now.status !== 'ready')
    throw httpError(409, `The candidate is not ready: ${now.label}. Reset the workflow, then resolve it`);
  if (now.snapshot !== checked?.snapshot)
    throw httpError(409, 'The candidate changed after its readiness check: reset the workflow');
}

/**
 * The renders of the procedural run as the Procedural Engine holds them now: each one approved or
 * promoted. A render whose approval was taken back is refused.
 */
async function approvedRenders(procedural, options) {
  const renders = generatedRenders(procedural);
  if (renders.length === 0) return [];
  const kept = await proceduralModels(options)
    .CyberiaProceduralJobItem.find(
      {
        $or: renders.map(({ jobId, itemId }) => ({ jobId, targetItemId: itemId })),
        status: { $in: ['approved', 'promoted'] },
      },
      { jobId: 1, targetItemId: 1 },
    )
    .lean();
  const unapproved = renders.filter(
    ({ jobId, itemId }) => !kept.some((item) => String(item.jobId) === jobId && item.targetItemId === itemId),
  );
  if (unapproved.length > 0)
    throw httpError(
      409,
      `The render of ${unapproved.map(({ itemId }) => itemId).join(', ')} is no longer approved: approve one in the Procedural Engine, or reset the workflow`,
    );
  return renders;
}

/**
 * Refuses a live map the procedural run reused that changed since: another grid or placement, or a
 * placement that now fails a check ({@link liveMapIntegrity}). A change of its name, description or
 * tags, such as the saga import makes, keeps it. A reused map publishes nothing.
 */
async function assertReusedMaps(procedural, index, options) {
  const models = populationModels(options);
  for (const { subject, output } of procedural.steps.filter(
    ({ kind, output: result }) => kind === 'visual' && result?.state === 'reused',
  )) {
    const live = await liveMapIntegrity(models, subject, index);
    const valid =
      live?.placements === output.target.placements &&
      live.output.blockers === 0 &&
      live.output.entries.every(({ placed, count }) => placed >= count);
    if (!valid)
      throw httpError(409, `The live map ${subject} changed after the procedural run reused it: reset the workflow`);
  }
}

/**
 * The entries a saga import checks before it writes: each entry of its content plan
 * ({@link contentPlanEntries}) and the economy the conf of its world names.
 */
const importEntries = (content, report) => {
  const { stored, next } = report.instanceConf.economyCode;
  const target = next ?? stored;
  return [
    ...contentPlanEntries(content),
    {
      key: `conf:${report.targetInstance.code}`,
      status: target === stored ? 'in-sync' : 'differs',
      target,
      base: stored,
    },
  ];
};

/** An unplanned entry in words: the version the plan expects and the version the store holds. */
const unplannedText = ({ key, expected, current }) =>
  `${key}: the plan expects ${expected.status} over ${expected.base || 'nothing'}, the store holds ${current ? `${current.status} over ${current.base || 'nothing'}` : 'nothing'}`;

/**
 * The plan of a publication. The preflight runs every non-mutating check before the first write: the
 * approval and the procedural result hold; every render is approved and every fallback render still
 * stored; each map population publishes as the Procedural Engine checks it ({@link populationBlockers});
 * the candidate is still ready on the snapshot its readiness check passed; the store, the topology and
 * the impact are as the Final Review showed them; and the operations are the plan the Final Review
 * approved ({@link publicationPlan}). It records what the saga import writes: each entry it checks
 * before it writes, and each binding it moves, which a kept map binding follows.
 */
async function plan(context) {
  const { run, options, workflow } = context;
  const { compiled, pkg, index, procedural, report: completeness } = await reviewed(context);
  const record = await DataBaseProviderService.servedModels(options)
    .CyberiaSaga.findOne({ code: compiled.saga.code }, { code: 1, stable: 1, pending: 1 })
    .lean();
  const conflict = stableConflict(record, workflow);
  if (conflict) throw httpError(409, conflict);
  const renders = await approvedRenders(procedural, options);
  const fallbacks = fallbackRenders(procedural);
  const drawn = new Set(
    await proceduralModels(options).ObjectLayer.distinct('cid', { cid: { $in: fallbacks.map(({ cid }) => cid) } }),
  );
  const gone = fallbacks.filter(({ cid }) => !drawn.has(cid));
  if (gone.length > 0)
    throw httpError(
      409,
      `The fallback render of ${gone.map(({ itemId }) => itemId).join(', ')} is gone: reset the workflow`,
    );
  const { providers, maps: shared, list } = run.config;
  const audio = audioSeeds(procedural);
  const populations = readyPopulations(procedural);
  const impact = await publicationImpact({ ...context, workflow });
  const [blocked] = await populationBlockers(procedural, options, true, impact.effects);
  if (blocked) throw httpError(409, blocked.message);
  await assertReusedMaps(procedural, index, options);
  const world = compiled.instance.code;
  const { plan: content, report } = await importSaga({
    saga: compiled,
    models: DataBaseProviderService.servedModels(options),
    context: options,
    instanceCode: world,
    createInstance: true,
    rebind: true,
    attachMaps: false,
    dryRun: true,
  });
  if (reviewDigest(content, report.instanceConf.economyCode.stored) !== run.config.review)
    throw httpError(409, 'The database changed since the Final Review: reset the workflow');
  assertReadiness(completeness, procedural);
  const { topology } = workflow;
  if (!topologyApproved(workflow) || topology.digest !== run.config.topology)
    throw httpError(409, 'The world topology is no longer the one the Final Review approved: reset the workflow');
  const checks = await checkTopology({
    source: await topologySource({ ...context, workflow }),
    topology,
    options,
  });
  if (checks.status !== 'ready')
    throw httpError(409, `The approved world topology no longer holds: ${checks.label}. Reset the workflow`);
  if (impactDigest(impact) !== run.config.impact)
    throw httpError(409, 'The publication impact changed since the Final Review: reset the workflow');
  const operations = publicationPlan({
    workflow,
    world,
    review: run.config.review,
    providers,
    list,
    reload: run.config.reload,
  });
  if (operations.digest !== run.config.plan)
    throw preconditionFailed('The publication plan is not the plan the Final Review approved: reset the workflow');
  const served = await liveServers(options);
  const versions = await worldVersions(options, [
    ...new Set([...impact.runtime, ...served.map(({ instanceCode }) => instanceCode)]),
  ]);
  return {
    basis: { ...run.basis, world },
    steps: operations.steps,
    output: {
      revision: run.basis.revision,
      digest: run.basis.digest,
      saga: compiled.saga.code,
      renders: renders.map(({ itemId, jobId }) => ({ itemId, jobId })),
      fallbacks: fallbacks.map(({ itemId, cid }) => ({ itemId, cid })),
      audio,
      visuals: completeness.rows
        .filter(({ key, status }) => key.startsWith('item:') && status !== 'unused')
        .map(({ subject }) => subject)
        .sort(),
      populations,
      providers,
      shared,
      listing: list,
      import: {
        saga: report.saga,
        targetInstance: report.targetInstance,
        families: report.families,
        entries: importEntries(content, report),
        bindings: content.objectLayers
          .filter(({ status }) => status !== 'in-sync')
          .map(({ itemId, boundCid, cid }) => ({ itemId, from: boundCid, to: cid })),
      },
      stable: {
        digest: packageDigest(recordPackage(compiled.saga, pkg.schemaVersion)),
        schemaVersion: pkg.schemaVersion,
      },
      topology: {
        revision: topology.revision,
        digest: topology.digest,
        instances: topology.instances.map(({ code, baseRevision, base, document }) => ({
          code,
          baseRevision,
          base,
          document,
        })),
        universes: topology.universes.map(({ code, baseRevision, base, document }) => ({
          code,
          baseRevision,
          base,
          document,
        })),
      },
      impact,
      versions,
    },
    findings: [
      finding(
        'info',
        `${plural(renders.length, 'render')} and ${plural(fallbacks.length, 'fallback render')} to bind · ${plural(populations.length, 'map population')} to publish · ${plural(providers.length, 'provider')} to link`,
      ),
      ...(shared.length > 0
        ? [finding('info', `The Final Review approved the structural changes of shared maps ${shared.join(', ')}`)]
        : []),
      finding(
        'info',
        `Topology candidate ${topology.revision} · ${plural(impact.instances.length, 'world')} and ${plural(impact.universes.length, 'universe')} in its scope · ${plural(impact.servers.length, 'live game server')} of ${plural(impact.runtime.length, 'changed world')}`,
      ),
      ...(report.saga.status === 'differs-kept' || report.saga.status === 'rebound'
        ? [
            finding(
              'info',
              `The stored saga record differs in ${report.saga.fields.join(', ')}: the publication moves it to revision ${run.basis.revision}`,
            ),
          ]
        : []),
    ],
    detail: {
      populations: populations.length,
      renders: renders.length,
      fallbacks: fallbacks.length,
      topology: topology.revision,
      runtime: impact.runtime,
      plan: operations.digest,
    },
  };
}

/**
 * Binds each approved render of the item generations of the procedural run and each primitive
 * fallback, once the saga import bound its item; a bound one is skipped, and an item a moderator gave
 * a render meanwhile keeps it.
 */
async function rendersStep({ workflow, options }) {
  const models = proceduralModels(options);
  const promoted = [];
  const failed = [];
  for (const jobId of [...new Set(generatedRenders(workflow.proceduralRun).map(({ jobId }) => jobId))]) {
    const result = await promoteJob({ models, jobId, actor: SAGA_RUN_ACTOR, options });
    promoted.push(...result.promoted);
    failed.push(...result.failed);
  }
  for (const { itemId, cid } of fallbackRenders(workflow.proceduralRun))
    try {
      if (await promoteDraft({ models, itemId, revisionCid: cid, actor: SAGA_RUN_ACTOR, options }))
        promoted.push(itemId);
    } catch (error) {
      if (!isClientError(error)) throw error;
      failed.push({ targetItemId: itemId, message: error.message });
    }
  const output = { promoted, failed };
  const events =
    promoted.length > 0
      ? [{ action: 'renders.promoted', reason: `${plural(promoted.length, 'render')} bound`, detail: output }]
      : [];
  if (failed.length > 0)
    return outcome.blocked(
      { output },
      `${failed.map(({ targetItemId, message }) => `${targetItemId}: ${message}`).join('; ')}. Repair it in the Procedural Engine, then resume`,
      events,
    );
  return outcome.done({ output }, events);
}

/**
 * Seeds the default audio of each map the procedural run found with no audio of its own, once: a map
 * that has a configuration now keeps it. The audio bank first imports each default code it lacks from
 * the cyberia-audio records. A code the records do not hold holds the step; a resume seeds again.
 */
async function audioStep({ run, options }) {
  const { audio } = run.steps.find(({ kind }) => kind === 'preflight').output;
  const { seeds, kept, missing } = await CyberiaMapAudioConfService.seedPlan(audio, options);
  const output = { seeded: [], kept, imported: [] };
  if (seeds.length > 0 && missing.length > 0)
    try {
      const imported = await CyberiaAudioService.importRecords(
        { recordsPath: audioRecordsPath(), codes: missing },
        options,
      );
      output.imported = imported.map(({ code }) => code);
    } catch (error) {
      return outcome.blocked(
        { output },
        `The audio bank lacks ${missing.join(', ')}, and the cyberia-audio records cannot give ${missing.length === 1 ? 'it' : 'them'}: ${error.message}. Record them with cyberia run-workflow seed-audio --records-only, then resume`,
      );
    }
  for (const mapCode of seeds)
    try {
      await CyberiaMapAudioConfService.seedDefault(mapCode, options);
      output.seeded.push(mapCode);
    } catch (error) {
      return outcome.blocked(
        { output },
        `The default audio of map ${mapCode} cannot be seeded: ${error.message}. Then resume`,
      );
    }
  return outcome.done({ output }, [
    ...(output.imported.length > 0
      ? [
          {
            action: 'audio.imported',
            reason: `${output.imported.join(', ')} from the cyberia-audio records`,
            detail: { codes: output.imported },
          },
        ]
      : []),
    ...(output.seeded.length > 0
      ? [{ action: 'audio.seeded', reason: `Default audio of ${output.seeded.join(', ')}`, detail: output }]
      : []),
  ]);
}

/** The retries of a failed publication phase one map step asks for, before it waits for a moderator. */
const PUBLISH_RETRIES = 3;

/** A kept binding that moved in words: the definition it keeps and the definition its item runs now. */
const movedText = ({ itemId, observed, binding }) =>
  `${itemId} keeps ${observed.cid} at binding revision ${observed.bindingRevision}, the catalog binds ${binding?.cid || 'nothing'} at revision ${binding?.revision ?? 0}`;

/**
 * Publishes one map population through the Procedural Engine and waits for its commit. It asks for
 * one publication at a time, at the population revision the approved plan reads, with every change of
 * the population accepted and the game server reload left to the end of the saga publication. Before
 * it asks, the draft follows the map move and the kept bindings follow the binding moves the saga
 * import of this publication made ({@link followImportedMap}, {@link followImportedBindings}): a binding
 * at any other definition is a change of another writer, and the step waits for a recovery. A
 * publication it asked for that closes before its commit holds the step with that reason, and a resume
 * asks once more. A failed phase a retry clears runs again, at most {@link PUBLISH_RETRIES} times.
 */
async function populationStep({ run, step, options, now }) {
  const models = populationModels(options);
  const { populationId: id, revision: planned } = step.operation.expected;
  const link = { view: 'procedural', populationId: id };
  const population = await models.CyberiaProceduralPopulation.findById(id, {
    revision: 1,
    cancelledAt: 1,
    publication: 1,
    autoRun: 1,
  }).lean();
  if (!population || population.cancelledAt)
    return outcome.blocked(
      {},
      `The map population ${id} of ${step.subject} is gone: reset the workflow`,
      [],
      'precondition',
    );
  const publication = population.publication;
  const { requested = '', retries = 0 } = step.output ?? {};
  const output = { populationId: id, status: publication?.status ?? '', requested, retries };
  if (publication?.commit)
    return outcome.done(
      {
        output,
        findings:
          publication.status === 'completed'
            ? []
            : [
                finding(
                  'warning',
                  `The Procedural Engine still refreshes map ${step.subject}: ${publication.error?.message ?? publication.status}`,
                  step.subject,
                ),
              ],
      },
      [
        {
          action: 'population.published',
          subject: step.subject,
          reason: `Map population ${id} is in the database`,
          detail: output,
        },
      ],
    );
  const held = { ...output, requested: '', retries: 0 };
  if (populationStatus(population) === 'publishing') {
    if (!publication.error) return outcome.waiting({ output }, now);
    if (publication.error.retryable !== false && retries < PUBLISH_RETRIES) {
      await retryPublication({ models, id, now });
      return outcome.waiting({ output: { ...output, retries: retries + 1 } }, now, [
        { action: 'population.retried', subject: step.subject, reason: publication.error.message },
      ]);
    }
    return outcome.blocked(
      { output: held },
      `The publication of map ${step.subject} failed: ${publication.error.message}. Repair it in the Procedural Engine, then resume`,
      [],
      publication.error.retryable === false ? 'validation' : 'decision',
      link,
    );
  }
  if (publication && publication.id === requested)
    return outcome.blocked(
      { output: held },
      `The Procedural Engine refused map ${step.subject} after the preflight passed it: ${publication.error?.message ?? publication.status}. Repair it in the Procedural Engine, then resume: the publication asks again`,
      [],
      'discrepancy',
      link,
    );
  if (AUTO_RUN_HOLDS.includes(population.autoRun?.status))
    return outcome.blocked(
      { output },
      `A run holds the map population of ${step.subject}: let it end, then resume`,
      [],
      'decision',
      link,
    );
  if (population.revision !== planned)
    return outcome.blocked(
      { output },
      `Map population ${id} of ${step.subject} is at revision ${population.revision}, the approved plan reads revision ${planned}: nothing writes over the change. Reset the workflow`,
      [],
      'precondition',
      link,
    );
  const events = [];
  const preflight = run.steps.find(({ kind }) => kind === 'preflight').output;
  const move = run.steps.find(({ kind }) => kind === 'saga')?.output?.moved?.find(({ code }) => code === step.subject);
  if (move && (await followImportedMap({ models, id, move })))
    events.push({
      action: 'population.rebased',
      subject: step.subject,
      reason: `The saga import moved map ${move.code} from revision ${move.from} to ${move.to}: the draft follows it with every placement`,
      detail: move,
    });
  const followed = await followImportedBindings({ models, id, moves: preflight.import.bindings });
  if (followed.length > 0)
    events.push({
      action: 'population.bindings_followed',
      subject: step.subject,
      reason: `The saga import bound ${followed.map(({ itemId }) => itemId).join(', ')} to the approved definitions: the kept artwork follows them`,
      detail: { bindings: followed },
    });
  const current = await findPopulation(models, id);
  const moved = (await targetsOf(models, current)).filter(({ state }) => state === 'conflict');
  if (moved.length > 0)
    return outcome.blocked(
      { output },
      `Another writer bound ${moved.map(({ itemId }) => itemId).join(', ')} after the approved plan: ${moved.map(movedText).join('; ')}. Nothing writes over the change: reset the workflow`,
      events,
      'precondition',
      link,
    );
  await requestPublication({
    models,
    id,
    actor: SAGA_RUN_ACTOR,
    revision: planned,
    acknowledged: acceptedChanges(current),
    reload: false,
    now,
  });
  const { publication: started } = await models.CyberiaProceduralPopulation.findById(id, {
    'publication.id': 1,
  }).lean();
  return outcome.waiting({ output: { ...output, status: 'queued', requested: started.id, retries: 0 } }, now, [
    ...events,
    {
      action: 'population.publishing',
      subject: step.subject,
      reason: `The Procedural Engine publishes map population ${id}`,
    },
  ]);
}

/**
 * The saga import of the approved revision into the served database: absent documents are inserted,
 * a differing one moves to the revision, the world takes the maps, and every placement and render
 * stays. Before it writes, each entry of the import is as the approved plan read it, or as an earlier
 * try of this step wrote it ({@link unplannedEntries}); any other change waits for a recovery. It records each map it moved ({@link movedMaps}), so the draft of its population follows the
 * move. Once the import commits, the content caches of the host are invalidated. Idempotent: a second
 * import finds every document in sync.
 */
async function sagaStep(context) {
  const { compiled } = await reviewed(context);
  const models = DataBaseProviderService.servedModels(context.options);
  const code = context.run.basis.world;
  const { stable, import: planned } = context.run.steps.find(({ kind }) => kind === 'preflight').output;
  const imported = {
    saga: compiled,
    models,
    context: context.options,
    instanceCode: code,
    createInstance: true,
    rebind: true,
    attachMaps: false,
  };
  const read = await importSaga({ ...imported, dryRun: true });
  const changed = unplannedEntries(planned.entries, importEntries(read.plan, read.report));
  if (changed.length > 0)
    return outcome.blocked(
      { output: { changed: changed.map(({ key }) => key) } },
      `${plural(changed.length, 'document')} changed after the approved plan: ${changed.slice(0, 5).map(unplannedText).join('; ')}. Nothing writes over them: reset the workflow`,
      [],
      'precondition',
    );
  const revisionOf = async () => (await models.CyberiaInstance.findOne({ code }, { revision: 1 }).lean())?.revision;
  const earlier = context.step.output?.world;
  const from = earlier ? earlier.from : ((await revisionOf()) ?? null);
  const { plan, report } = await importSaga({
    ...imported,
    guard: stableGuard(context.workflow, {
      publicationId: context.run.id,
      revision: context.run.basis.revision,
      digest: stable.digest,
      at: context.now,
    }),
  });
  await invalidateContentCache(context.options);
  const output = {
    saga: report.saga,
    targetInstance: report.targetInstance,
    world: { code, from, to: (await revisionOf()) ?? 1 },
    moved: movedMaps(plan, context.step.output?.moved),
    families: report.families,
    conflicts: report.conflicts,
    registry: report.registry,
  };
  if (report.conflicts.length > 0)
    throw preconditionFailed(`${plural(report.conflicts.length, 'document')} changed meanwhile: the import runs again`);
  return outcome.done({ output }, [
    {
      action: 'saga.published',
      reason: `Saga ${report.saga.code} is ${report.saga.status} in world ${report.targetInstance.code}`,
      detail: { saga: report.saga, targetInstance: report.targetInstance },
    },
  ]);
}

/**
 * The maps a saga import moved to the next revision, each `{ code, from, to }`: a stored map whose
 * name, description or tags differ. A move an earlier try of the step recorded stays.
 */
const movedMaps = (plan, earlier = []) => {
  const moved = plan.documents.maps
    .filter(({ status }) => status === 'differs')
    .map(({ doc, stored }) => ({ code: doc.code, from: stored.revision ?? 1, to: (stored.revision ?? 1) + 1 }));
  return [...earlier.filter(({ code }) => !moved.some((entry) => entry.code === code)), ...moved];
};

/**
 * Links each quest and action to the provider cell the final review showed, with its dialogues,
 * through the synchronization of the saga on the published maps. A preview first checks that each
 * cell still resolves as reviewed; the apply names the revisions that preview read. A link the
 * store already holds writes nothing.
 */
async function providersStep({ run, options }) {
  const { saga: code, providers: selections } = run.steps.find(({ kind }) => kind === 'preflight').output;
  const preview = await syncSaga({ options, code, selections });
  const changed = selections.filter((cell) => {
    const entry = preview.entries.find(({ kind, code: linked }) => kind === cell.kind && linked === cell.code);
    return !['assigned', 'kept'].includes(entry?.outcome) || !sameCell(entry.chosen, cell);
  });
  if (changed.length > 0)
    return outcome.blocked(
      { output: { changed } },
      `The provider plan changed since the final review: ${changed.map((cell) => `${cell.kind} ${cell.code} at ${cellText(cell)}`).join(', ')}. Run the Procedural Auto Run again, then review it`,
    );
  const applied = await syncSaga({ options, code, apply: true, selections, reviewed: preview.reviewed });
  const failed = applied.entries.filter(
    ({ kind, outcome: result }) => result === 'failed' && ['quest', 'action', 'dialogue'].includes(kind),
  );
  const output = { counts: applied.counts };
  if (failed.length > 0)
    return outcome.blocked(
      { output },
      `${failed.map((entry) => `${entry.kind} ${entry.code}: ${entry.detail}`).join('; ')}. Repair it, then resume`,
    );
  return outcome.done({ output }, [
    {
      action: 'providers.linked',
      subject: code,
      reason: `${plural(applied.counts.assigned, 'link')} written · ${plural(applied.counts.kept, 'link')} kept`,
      detail: output,
    },
  ]);
}

/** The topology the preflight recorded: the approved candidate this publication applies. */
const approvedTopology = (run) => run.steps.find(({ kind }) => kind === 'preflight').output.topology;

/**
 * The revision a document of the topology must be at before the publication writes it: the revision
 * the approval read, or the revision this publication's own saga import left the world of the saga at.
 */
const expectedRevision = (entry, imported) =>
  imported?.code === entry.code && imported.from === entry.baseRevision ? imported.to : entry.baseRevision;

/**
 * Writes the approved topology of each world, in one map registry transaction: each world takes its
 * maps, portals, layout and spawn at the revision the approval read (or its own saga import left),
 * with its topology fields as the approval read them. A world that holds the approved topology already
 * is kept, so a resume writes nothing twice. Any other change is a conflict: the publication waits.
 */
async function instancesStep({ run, options }) {
  const { instances } = approvedTopology(run);
  const imported = run.steps.find(({ kind }) => kind === 'saga')?.output?.world ?? null;
  const models = registryModels(options);
  const written = [];
  const kept = [];
  await registryTransaction(models, async (session) => {
    for (const entry of instances) {
      const live = await models.CyberiaInstance.findOne({ code: entry.code }).session(session).lean();
      const current = live ? instanceTopology(live) : null;
      if (current && same(current, entry.document)) {
        kept.push({ code: entry.code, revision: live.revision ?? 1 });
        continue;
      }
      const expected = expectedRevision(entry, imported);
      if (!live || (live.revision ?? 1) !== expected || !same(current, entry.base ?? EMPTY_WORLD))
        throw preconditionFailed(
          `World ${entry.code} changed after the topology approval: it is at revision ${live?.revision ?? 'none'}, the approval read revision ${expected ?? 'none'}. Nothing writes over the change: reset the workflow`,
        );
      const { filter, next } = revisionGuard(live);
      const { modifiedCount } = await models.CyberiaInstance.updateOne(
        filter,
        { $set: { ...entry.document, revision: next } },
        { session, runValidators: true },
      );
      if (modifiedCount === 0) throw preconditionFailed(`World ${entry.code} changed while the topology was written`);
      written.push({ code: entry.code, from: live.revision ?? 1, to: next });
    }
  });
  await CacheService.invalidate(instanceCache(options));
  return outcome.done({ output: { written, kept } }, [
    ...written.map(({ code, from, to }) => ({
      action: 'topology.applied',
      subject: `instance:${code}`,
      reason: `World ${code} takes the approved topology: revision ${from} to ${to}`,
      detail: { from, to },
    })),
  ]);
}

/**
 * Writes the approved topology of each universe: its members, cells and links at the revision the
 * approval read; a new universe is created. A universe that holds it already is kept.
 */
async function universesStep({ run, options }) {
  const { universes } = approvedTopology(run);
  const Universe = DataBaseProviderService.servedModels(options).CyberiaUniverse;
  const written = [];
  const kept = [];
  for (const entry of universes) {
    const live = await Universe.findOne({ code: entry.code }).lean();
    if (live && same(universeTopology(live), entry.document)) {
      kept.push({ code: entry.code, revision: live.revision ?? 1 });
      continue;
    }
    if (entry.baseRevision === null) {
      if (live)
        throw preconditionFailed(
          `Universe ${entry.code} was created after the topology approval: nothing writes over it, reset the workflow`,
        );
      await Universe.create({ code: entry.code, name: entry.code, ...entry.document, revision: 1 }).catch((error) => {
        throw error?.code === 11000
          ? preconditionFailed(`A world of universe ${entry.code} joined another universe meanwhile`)
          : error;
      });
      written.push({ code: entry.code, from: null, to: 1 });
      continue;
    }
    if (!live || (live.revision ?? 1) !== entry.baseRevision || !same(universeTopology(live), entry.base))
      throw preconditionFailed(
        `Universe ${entry.code} changed after the topology approval: it is at revision ${live?.revision ?? 'none'}, the approval read revision ${entry.baseRevision}. Nothing writes over the change: reset the workflow`,
      );
    const { modifiedCount } = await Universe.updateOne(
      { code: entry.code, revision: entry.baseRevision },
      { $set: entry.document, $inc: { revision: 1 } },
      { runValidators: true },
    ).catch((error) => {
      throw error?.code === 11000
        ? preconditionFailed(`A world of universe ${entry.code} joined another universe meanwhile`)
        : error;
    });
    if (modifiedCount === 0) throw preconditionFailed(`Universe ${entry.code} changed while the topology was written`);
    written.push({ code: entry.code, from: entry.baseRevision, to: entry.baseRevision + 1 });
  }
  return outcome.done({ output: { written, kept } }, [
    ...written.map(({ code, from, to }) => ({
      action: 'topology.applied',
      subject: `universe:${code}`,
      reason: from === null ? `Universe ${code} is created` : `Universe ${code}: revision ${from} to ${to}`,
      detail: { from, to },
    })),
  ]);
}

/** The live documents of the approved topology that no longer hold it. */
async function liveTopologyChanges(run, options) {
  const { instances, universes } = approvedTopology(run);
  const served = DataBaseProviderService.servedModels(options);
  const changed = [];
  for (const entry of instances) {
    const live = await served.CyberiaInstance.findOne({ code: entry.code }).lean();
    if (!live || !same(instanceTopology(live), entry.document)) changed.push(`world ${entry.code}`);
  }
  for (const entry of universes) {
    const live = await served.CyberiaUniverse.findOne({ code: entry.code }).lean();
    if (!live || !same(universeTopology(live), entry.document)) changed.push(`universe ${entry.code}`);
  }
  return changed;
}

/**
 * Verifies the published content before the stable step: the live worlds and universes hold the
 * approved topology, and each item a gameplay path draws resolves to a published definition with its
 * render and its atlas on this host (`bindingProblems`), as the game client reads it. A problem holds
 * the step; a resume verifies again. No game server takes part.
 */
async function verifyStep({ run, options }) {
  const { visuals } = run.steps.find(({ kind }) => kind === 'preflight').output;
  const changed = await liveTopologyChanges(run, options);
  if (changed.length > 0)
    return outcome.blocked(
      { output: { topology: changed } },
      `The live ${changed.join(', ')} no longer hold the approved topology: another write changed them after the publication. Reset the workflow`,
      [],
      'precondition',
    );
  const unrendered = await bindingProblems(DataBaseProviderService.servedModels(options), visuals);
  if (unrendered.size > 0) {
    const text = [...unrendered].map(([itemId, { cid, problem }]) => `${itemId} (${problem} ${cid})`).join(', ');
    return outcome.blocked(
      { output: { unrendered: [...unrendered.keys()] } },
      `${plural(unrendered.size, 'item')} the game client draws resolve${unrendered.size === 1 ? 's' : ''} to no usable render: ${text}. Bind each one to a rendered definition in the Item Catalog, then resume`,
      [{ action: 'content.unrendered', reason: text, detail: { items: [...unrendered.keys()] } }],
      'validation',
    );
  }
  return outcome.done({ output: { topology: [], unrendered: [], items: visuals.length } }, [
    {
      action: 'content.verified',
      reason: `The live topology holds the approval and ${plural(visuals.length, 'drawn item')} resolve to a render`,
    },
  ]);
}

/**
 * Asks each live game server of a world the publication changed to reload, then ends: it never waits
 * for a process. It runs only when the moderator asks for it, after the stable step: the database
 * publication is complete before it. The worlds are the ones the impact plan reloads, the ones that
 * changed beyond it, and the world it lists. It records the world version each one runs now, the
 * version a process must report, and the runtime status at that moment; a world with no process is
 * `awaiting-boot`, and the next process that starts loads that version. Requests are idempotent by id:
 * a retry asks nothing twice. A registry that does not answer ends the step with a warning, never a
 * hold. The registry reads on its own clock: a report is as fresh as the wall clock says.
 */
async function reloadStep({ run, options }) {
  const preflight = run.steps.find(({ kind }) => kind === 'preflight').output;
  const before = preflight.versions;
  try {
    const read = await worldVersions(options, [
      ...new Set([...preflight.impact.runtime, ...Object.keys(before), ...preflight.listing]),
    ]);
    const changed = Object.keys(read).filter((code) => read[code] && read[code] !== before[code]);
    const worlds = [...new Set([...preflight.impact.runtime, ...changed, ...preflight.listing])]
      .filter((code) => read[code])
      .sort();
    const versions = Object.fromEntries(worlds.map((code) => [code, read[code]]));
    const requested = await requestWorldReloads({
      options,
      versions,
      generation: run.id,
      requestedBy: SAGA_RUN_ACTOR,
    });
    const runtime = await worldRuntime({ options, versions });
    const unplanned = changed.filter((code) => !preflight.impact.runtime.includes(code));
    const output = {
      worlds,
      versions,
      unplanned,
      requested,
      status: runtimeStatus(runtime),
      states: runtime.map(({ code, status }) => ({ code, status })),
    };
    return outcome.done(
      {
        output,
        findings: [
          ...unplanned.map((code) =>
            finding('warning', `World ${code} changed beyond the impact plan: its game servers reload too`, code),
          ),
          ...runtime
            .filter(({ status }) => status === 'awaiting-boot')
            .map(({ code }) =>
              finding('info', `No game server runs world ${code}: the next one that starts loads it`, code),
            ),
        ],
      },
      [
        ...requested.map(({ serverId, instanceCode, id }) => ({
          action: 'reload.requested',
          subject: serverId,
          reason: `${instanceCode}: reload ${id}`,
          detail: { instanceCode, requestId: id },
        })),
        {
          action: 'runtime.recorded',
          reason: `Runtime ${output.status} · ${plural(worlds.length, 'world')} · ${plural(requested.length, 'reload request')}`,
          detail: { status: output.status, worlds },
        },
      ],
    );
  } catch (error) {
    const message = `The reload request did not reach the game servers: ${error.message}. The database publication stays; ask again from Publication`;
    return outcome.done({ output: { requested: [], failed: error.message }, findings: [finding('warning', message)] }, [
      { action: 'runtime.recorded', reason: message, detail: { status: 'request-failed' } },
    ]);
  }
}

/**
 * Lists each world the Final Review lists: players launch it from the world list once a game server
 * runs it. A world listed already is kept, so a resume writes nothing twice. The listing is not in the
 * world version: no game server reloads for it.
 */
async function listingStep({ run, options }) {
  const { listing } = run.steps.find(({ kind }) => kind === 'preflight').output;
  const { CyberiaInstance } = registryModels(options);
  const output = { listed: [], kept: [] };
  for (const code of listing) {
    const live = await CyberiaInstance.findOne({ code }, { status: 1, revision: 1 }).lean();
    if (!live) throw preconditionFailed(`World ${code} is gone: publish again`);
    if (live.status === LISTED_STATUS) {
      output.kept.push(code);
      continue;
    }
    const { filter, next } = revisionGuard(live);
    const { modifiedCount } = await CyberiaInstance.updateOne(filter, {
      $set: { status: LISTED_STATUS, revision: next },
    });
    if (modifiedCount === 0)
      throw preconditionFailed(`World ${code} changed while the publication listed it: publish again`);
    output.listed.push(code);
  }
  await CacheService.invalidate(instanceCache(options));
  return outcome.done(
    { output },
    output.listed.map((code) => ({
      action: 'world.listed',
      subject: `instance:${code}`,
      reason: `World ${code} is listed: players launch it`,
    })),
  );
}

/**
 * Makes the published package the stable definition of the saga once its content is verified: the
 * saga record names this publication stable, and the next publication of the workflow writes over it.
 * A retry finds it stable and writes nothing.
 */
async function stableStep({ models, workflow, run, options, now }) {
  const { saga: code, revision, stable } = run.steps.find(({ kind }) => kind === 'preflight').output;
  const result = await commitStable({
    CyberiaSaga: DataBaseProviderService.servedModels(options).CyberiaSaga,
    code,
    workflow,
    publication: {
      publicationId: run.id,
      revision,
      digest: stable.digest,
      schemaVersion: stable.schemaVersion,
      by: run.requestedBy,
      at: now,
    },
  });
  await models.CyberiaSagaWorkflow.updateOne(
    { _id: workflow._id },
    { $set: { 'baseline.stable': { digest: stable.digest, publicationId: run.id, revision } } },
  );
  const output = { status: result.status, stable: result.stable };
  return outcome.done({ output }, [
    {
      action: 'saga.stable',
      subject: code,
      reason: `Revision ${revision} is the stable definition of saga ${code}: a new workflow starts from it`,
      detail: output,
    },
  ]);
}

/**
 * The publication. It starts on the approved revision once its procedural run ended ready and its
 * world topology is approved, with the digests of the content plan and the topology the final review
 * showed, and ends `published` once the saga is stable and each live game server of a changed world
 * was asked to reload. No game server needs to run. A published revision publishes once: a reset of
 * the workflow publishes another one.
 * @constant {Object}
 * @memberof CyberiaSagaPublication
 */
export const publicationRun = Object.freeze({
  takes: Object.freeze(['reload']),
  /** A publication that ended after a write resumes from the operation it stopped at. */
  recovers: (run) => publicationState(run) === 'recovering',
  start({ workflow, revision, body }) {
    const { reload = false } = body;
    if (typeof reload !== 'boolean') throw httpError(400, 'reload is true or false');
    if (
      ['metadataRun', 'proceduralRun', 'topologyRun'].some((field) => AUTO_RUN_HOLDS.includes(workflow[field]?.status))
    )
      throw httpError(409, 'A run of this workflow works: wait for it to end');
    if (!finalReviewApproved(workflow) || workflow.reviewApproval.revision !== revision)
      throw httpError(409, `Approve the Final Review of revision ${revision} first`);
    if (contentStatus(workflow) === 'published')
      throw httpError(409, `Revision ${revision} is in the live database: reset the workflow to publish another one`);
    const { review, impact, topologyDigest, providers, maps, list, plan: approved } = workflow.reviewApproval;
    return {
      basis: { ...workflow.proceduralRun.basis, procedural: workflow.proceduralRun.id },
      config: { review, impact, topology: topologyDigest, providers, maps, list, plan: approved, reload },
    };
  },
  replans: false,
  plan,
  executors: Object.freeze({
    renders: rendersStep,
    populations: populationStep,
    saga: sagaStep,
    providers: providersStep,
    audio: audioStep,
    instances: instancesStep,
    universes: universesStep,
    verify: verifyStep,
    listing: listingStep,
    stable: stableStep,
    reload: reloadStep,
  }),
  summarize: async ({ run }) => publicationReadiness({ steps: run.steps, basis: run.basis }),
});
