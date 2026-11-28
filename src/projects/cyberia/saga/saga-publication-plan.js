/**
 * The immutable plan of a saga publication: every operation it runs, in dependency order, each with the
 * domain that owns it, the resources it writes, the version each one must be at before the write
 * (`expected`) and the digest of what it writes (`payload`). The Final Review approval binds the digest
 * of the plan; the publication preflight builds it again from the same workflow and approval, and runs
 * it only while the two digests are equal. A game server reload is a runtime request outside the
 * database publication: it is in no digest.
 *
 * @module src/projects/cyberia/saga/saga-publication-plan.js
 * @namespace CyberiaSagaPublicationPlan
 */
import { createHash } from 'node:crypto';
import canonicalize from 'canonicalize';
import { planPublication } from './saga-auto-run-planner.js';
import { readyPopulations } from './saga-procedural-review.js';

const sha = (value) =>
  `sha256:${createHash('sha256')
    .update(canonicalize(JSON.parse(JSON.stringify(value))))
    .digest('hex')}`;

/** The renders of a procedural run, by its state there. */
const rendersOf = (procedural) => procedural.steps.find(({ kind }) => kind === 'renders')?.output?.items ?? [];

/**
 * The renders of a procedural run that an item generation holds.
 * @param {Object} procedural - The procedural run.
 * @returns {Object[]}
 * @memberof CyberiaSagaPublicationPlan
 */
export const generatedRenders = (procedural) =>
  rendersOf(procedural).filter(({ jobId, state }) => jobId && state !== 'fallback');

/**
 * The fallback renders of a procedural run: the publication binds each one.
 * @param {Object} procedural - The procedural run.
 * @returns {Object[]}
 * @memberof CyberiaSagaPublicationPlan
 */
export const fallbackRenders = (procedural) => rendersOf(procedural).filter(({ state }) => state === 'fallback');

/**
 * The maps of a procedural run that take the default audio at the publication.
 * @param {Object} procedural - The procedural run.
 * @returns {string[]}
 * @memberof CyberiaSagaPublicationPlan
 */
export const audioSeeds = (procedural) =>
  procedural.steps.find(({ kind }) => kind === 'preflight')?.output?.audio?.seeds ?? [];

/** The steps of a plan that are no database write: in no digest. */
const RUNTIME_STEPS = Object.freeze(['reload']);

/**
 * The digest of a publication plan: each database operation with its order, dependencies, resources,
 * expected versions and payload.
 * @param {Object[]} steps - {@link publicationPlan} steps.
 * @returns {string}
 * @memberof CyberiaSagaPublicationPlan
 */
export const publicationPlanDigest = (steps) =>
  sha(
    steps
      .filter(({ kind }) => !RUNTIME_STEPS.includes(kind))
      .map(({ id, kind, decision, after, operation }) => ({ id, kind, decision, after, operation })),
  );

/**
 * The publication plan of a workflow and its Final Review choices: the steps of {@link planPublication},
 * each with its operation.
 * @param {Object} params
 * @param {Object} params.workflow - With its approval, procedural run and topology candidate.
 * @param {string} params.world - The world of the saga.
 * @param {string} params.review - The digest of the content plan the saga import writes (`reviewDigest`).
 * @param {Object[]} params.providers - The provider cells the Final Review approved.
 * @param {string[]} params.list - The worlds the Final Review lists.
 * @param {boolean} [params.reload=false] - Whether the moderator asks the game servers to reload.
 * @returns {{steps:Object[], digest:string}}
 * @memberof CyberiaSagaPublicationPlan
 */
export function publicationPlan({ workflow, world, review, providers, list, reload = false }) {
  const { approval, proceduralRun: procedural, topology, sagaCode } = workflow;
  const renders = generatedRenders(procedural).map(({ itemId, jobId }) => ({ itemId, jobId }));
  const fallbacks = fallbackRenders(procedural).map(({ itemId, cid }) => ({ itemId, cid }));
  const populations = readyPopulations(procedural);
  const audio = audioSeeds(procedural);
  const revisions = (entries) => entries.map(({ code, baseRevision }) => ({ code, baseRevision }));
  const operations = {
    saga: {
      domain: 'saga import',
      resources: [`saga ${sagaCode}`, `world ${world}`],
      expected: review,
      payload: approval.digest,
    },
    renders: {
      domain: 'Procedural Engine',
      resources: [...renders, ...fallbacks].map(({ itemId }) => `item ${itemId}`),
      expected: { renders, fallbacks },
      payload: sha({ renders, fallbacks }),
    },
    ...Object.fromEntries(
      populations.map(({ code, populationId, revision, draftRevision }) => [
        `population:${code}`,
        {
          domain: 'Procedural Engine',
          resources: [`map ${code}`],
          expected: { populationId, revision, draftRevision },
          payload: populationId,
        },
      ]),
    ),
    providers: {
      domain: 'saga synchronization',
      resources: providers.map(({ kind, code }) => `${kind} ${code}`),
      expected: null,
      payload: sha(providers),
    },
    audio: { domain: 'map audio', resources: audio.map((code) => `map ${code}`), expected: null, payload: sha(audio) },
    instances: {
      domain: 'Instance',
      resources: topology.instances.map(({ code }) => `world ${code}`),
      expected: revisions(topology.instances),
      payload: topology.digest,
    },
    universes: {
      domain: 'Universe',
      resources: topology.universes.map(({ code }) => `universe ${code}`),
      expected: revisions(topology.universes),
      payload: topology.digest,
    },
    verify: { domain: 'saga publication', resources: [], expected: topology.digest, payload: null },
    listing: { domain: 'Instance', resources: list.map((code) => `world ${code}`), expected: null, payload: sha(list) },
    stable: { domain: 'saga', resources: [`saga ${sagaCode}`], expected: null, payload: approval.digest },
    reload: { domain: 'server registry', resources: [], expected: null, payload: null },
  };
  const steps = planPublication({
    renders: renders.length + fallbacks.length > 0,
    populations,
    audio: audio.length > 0,
    listing: list.length > 0,
    reload,
  }).map((entry) => (entry.kind === 'preflight' ? entry : { ...entry, operation: operations[entry.id] }));
  return { steps, digest: publicationPlanDigest(steps) };
}
