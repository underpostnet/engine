/**
 * The plans of the Saga Auto Runs, the outcomes of their steps and the readiness of their summaries.
 * Pure: the same inputs give the same steps and the same summary.
 *
 * | run           | steps, in order                                                                       |
 * | ------------- | ------------------------------------------------------------------------------------- |
 * | `metadata`    | audit · migrate · compose · generate · check · validate                               |
 * | `procedural`  | preflight · renders · visual:<map> · providers · validate · readiness                 |
 * | `topology`    | preflight · instance:<world> · universes · validate                                   |
 * | `publication` | preflight · saga · renders · population:<map> · providers · audio · instances ·       |
 * |               | universes · verify · listing · stable · reload                                        |
 *
 * The first step of each run is done at plan time with what it read. A step runs once every step it
 * comes after is done or skipped, so a branch that waits for a human
 * leaves the independent branches running. A summary reads validated outputs, never the steps the
 * worker visited: a run ends `ready` only when its exit criteria hold.
 *
 * @module src/projects/cyberia/saga/saga-auto-run-planner.js
 * @namespace CyberiaSagaAutoRunPlanner
 */
import { createHash } from 'node:crypto';
import canonicalize from 'canonicalize';
import { needsCompletion } from './saga-coverage.js';

/**
 * The generations one metadata run starts: a full one for an empty package, then completions while
 * each one closes a gap.
 * @constant {number}
 * @memberof CyberiaSagaAutoRunPlanner
 */
export const MAX_GENERATIONS = 3;

/**
 * The actor of every write a run makes.
 * @constant {string}
 * @memberof CyberiaSagaAutoRunPlanner
 */
export const SAGA_RUN_ACTOR = 'system:saga-auto-run';

/**
 * The creator of the map populations of one workflow: no run of another workflow adopts or supersedes them.
 * @param {string} workflowId
 * @returns {string}
 * @memberof CyberiaSagaAutoRunPlanner
 */
export const populationActor = (workflowId) => `${SAGA_RUN_ACTOR}:${workflowId}`;

/**
 * Whether a saga run made a map population, not a moderator.
 * @param {{createdBy:string}} population
 * @returns {boolean}
 * @memberof CyberiaSagaAutoRunPlanner
 */
export const sagaMade = ({ createdBy }) => createdBy.startsWith(SAGA_RUN_ACTOR);

/** The wait before a step looks again at the work of another domain it waits for. */
const AWAIT_MS = 5000;
/** The findings a summary lists of one kind, at most. */
const SUMMARY_LIMIT = 200;

/**
 * The report gates a candidate meets on its own: the metadata readiness. The composition gate holds
 * each map to the composition contract of the Procedural Engine, and the input gate each item to one
 * identity, so an approved revision populates. The others read what the procedural run and the
 * publication make.
 * @constant {ReadonlyArray<string>}
 * @memberof CyberiaSagaAutoRunPlanner
 */
export const METADATA_GATES = Object.freeze(['metadata', 'composition', 'narrative', 'gameplay', 'economy', 'input']);

/**
 * The render states that meet the procedural readiness: an approved render of its item generation, a
 * bound rendered definition, or a fallback render, as a quality warning the publication binds.
 * @constant {ReadonlyArray<string>}
 * @memberof CyberiaSagaAutoRunPlanner
 */
export const RENDER_READY = Object.freeze(['approved', 'rendered', 'fallback']);

/**
 * The result of one map of a procedural run, by its state: a live map the run validated and left as
 * it is, a candidate draft that passed every check, a decision a moderator owes, a check that failed,
 * an input that changed after the run made the result, and a run that failed.
 * @constant {Readonly<Object<string,string>>}
 * @memberof CyberiaSagaAutoRunPlanner
 */
export const MAP_RESULTS = Object.freeze({
  reused: 'Ready — no changes required',
  draft: 'Ready — draft available',
  decision: 'Needs human decision',
  blocked: 'Blocked',
  outdated: 'Outdated',
  failed: 'Failed',
});

const list = (values) => values.join(', ');

/**
 * `n noun`, with the plural form for any other count.
 * @memberof CyberiaSagaAutoRunPlanner
 */
export const plural = (n, noun, many = `${noun}s`) => `${n} ${n === 1 ? noun : many}`;

/**
 * A finding of a step: a `blocker` keeps the run from its exit criteria, a `decision` waits for a
 * moderator, a `warning` informs the review, and `info` records what the step did.
 * @memberof CyberiaSagaAutoRunPlanner
 */
export const finding = (level, message, ref = '') => ({ level, message, ref });

/**
 * The outcomes a step executor answers: done, still waiting on work it started, blocked for a human
 * with the category of the refusal (`SAGA_FAILURE_CATEGORIES`, a human decision by default) and the
 * editor link of the resource that holds it, failed:
 * the provider, the network or the application failed for good, and the run ends, or replan: what the
 * step reads changed since the plan, and the run plans again.
 * @memberof CyberiaSagaAutoRunPlanner
 */
export const outcome = Object.freeze({
  done: (step, events = []) => ({ status: 'done', step, events }),
  waiting: (step, now, events = []) => ({
    status: 'running',
    step: { ...step, nextAttemptAt: new Date(now.getTime() + AWAIT_MS) },
    events,
  }),
  blocked: (step, reason, events = [], category = 'decision', link = null) => ({
    status: 'blocked',
    step: {
      ...step,
      findings: [...(step.findings ?? []), finding('blocker', reason)],
      error: step.error ?? { message: reason, retryable: false, category, link, at: new Date() },
    },
    events,
  }),
  failed: (step, message, events = []) => ({
    status: 'failed',
    step: { ...step, error: { message, retryable: true, at: new Date() } },
    events,
  }),
  replan: (step, events = []) => ({ status: 'pending', step, events, plan: true }),
});

/**
 * Whether an addition meets a report row: a warning of a metadata gate that new content or a world draft
 * resolves, such as a recommended capability or a market selection the economy lists nothing for.
 * @param {{gate:string, level:string, remedy:string, draft?:string}} row
 * @returns {boolean}
 * @memberof CyberiaSagaAutoRunPlanner
 */
export const addableFinding = ({ gate, level, remedy, draft }) =>
  METADATA_GATES.includes(gate) && level === 'warning' && (remedy === 'generate' || Boolean(draft));

/**
 * What a repair asks the generator to correct: each error row Repair with AI takes
 * (`repairableByMetadata`), and with `warnings` each such warning row, such as an unused definition, as
 * `{ target, problem, findingId, document }`: the saga definition the row names, what is wrong, the id of
 * the finding, and the world document a draft of which may clear it instead (`<domain>:<code>`). A row
 * Repair with AI does not take is never asked: its owner corrects it.
 * @param {Object} report - The completeness report of the candidate.
 * @param {{warnings?:boolean}} [scope]
 * @returns {Array<{target:string, problem:string, findingId:string, document?:string}>}
 * @memberof CyberiaSagaAutoRunPlanner
 */
export const repairsOf = (report, { warnings = false } = {}) =>
  report.rows
    .filter(
      ({ level, repairableByMetadata }) =>
        repairableByMetadata && (level === 'error' || (warnings && level === 'warning')),
    )
    .map(({ definition, subject, message, findingId, draft }) => ({
      target: definition,
      problem: `${subject}: ${message}`,
      findingId,
      ...(draft && { document: draft }),
    }))
    .sort((a, b) => (a.target + a.problem < b.target + b.problem ? -1 : 1));

/**
 * The safe composition repairs of a report: each map the candidate defines that lacks a mandatory
 * role its biome has exactly one definition of. Any other composition problem is for the repair of a
 * generation, or for a moderator.
 * @param {Object} report - The completeness report of the candidate.
 * @returns {Array<{mapCode:string, role:string, entity:string}>}
 * @memberof CyberiaSagaAutoRunPlanner
 */
export const compositionRepairs = (report) =>
  (report.compositions ?? [])
    .filter(({ own }) => own)
    .flatMap(({ mapCode, problems }) =>
      problems
        .filter(({ role, candidates }) => role && candidates.length === 1)
        .map(({ role, candidates }) => ({ mapCode, role, entity: candidates[0] })),
    );

/**
 * A package with each composition repair: its entity joins the composition of its map once.
 * @param {Object} pkg - The saga package.
 * @param {Array<{mapCode:string, entity:string}>} repairs - {@link compositionRepairs}.
 * @returns {Object} The repaired package.
 * @memberof CyberiaSagaAutoRunPlanner
 */
export const withCompositionRepairs = (pkg, repairs) => ({
  ...pkg,
  definitions: pkg.definitions.map((definition) => {
    const added = repairs
      .filter(({ mapCode }) => definition.id === `map.${mapCode}`)
      .map(({ entity }) => entity)
      .filter((entity) => !(definition.composition ?? []).some((entry) => entry.entity === entity));
    return added.length === 0
      ? definition
      : {
          ...definition,
          composition: [...(definition.composition ?? []), ...added.map((entity) => ({ entity, count: 1 }))],
        };
  }),
});

/**
 * The key of a generation request: the revision it starts from, what it asks for, the world it reads,
 * and the content, runtime contract and generator that answer it (`basis`). The same key twice is the same
 * request: a run never sends a request a completed generation answered, and a repair that changed
 * nothing never runs it again.
 * @param {{digest:string, requirements:Object|null, repairs:Object[], world:Object|null,
 *   basis:{contentDigest:string, contract:string, generator:string}}} request
 * @returns {string}
 * @memberof CyberiaSagaAutoRunPlanner
 */
export const requestKey = ({ digest, requirements, repairs, world, basis }) =>
  createHash('sha256').update(canonicalize({ digest, requirements, repairs, world, basis })).digest('hex');

/**
 * What the LLM calls of generations cost: the calls, the provider requests they sent, the tokens the
 * API reported and the estimated cost, in total, by stage, and of the generations that changed nothing.
 * Each attempt of a step counts. A call with no usage yet (`unmeasured`) or no cost (`unpriced`) adds
 * nothing to the sums.
 * @param {Object[]} generations - Generations with their steps.
 * @param {(generation:Object)=>boolean} [productive] - Whether a generation changed the candidate.
 * @returns {{calls:number, requests:number, inputTokens:number, outputTokens:number, cacheReadTokens:number,
 *   cacheWriteTokens:number, costUsd:number, unproductiveUsd:number, pricing:string, unmeasured:number,
 *   unpriced:number, stages:Object<string,{requests:number, costUsd:number}>}}
 * @memberof CyberiaSagaAutoRunPlanner
 */
export function llmUsage(generations, productive = () => true) {
  const usage = {
    calls: 0,
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    unproductiveUsd: 0,
    pricing: '',
    unmeasured: 0,
    unpriced: 0,
    stages: {},
  };
  const round = (usd) => Math.round(usd * 1e6) / 1e6;
  for (const generation of generations)
    for (const { id, call, calls = [] } of generation.steps ?? [])
      for (const record of [...calls, ...(call ? [call] : [])]) {
        const stage = (usage.stages[id] ??= { requests: 0, costUsd: 0 });
        usage.calls += 1;
        usage.requests += record.attempts ?? 1;
        stage.requests += record.attempts ?? 1;
        if (record.usage)
          for (const field of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'])
            usage[field] += record.usage[field] ?? 0;
        else usage.unmeasured += 1;
        if (!record.cost) {
          usage.unpriced += 1;
          continue;
        }
        usage.costUsd = round(usage.costUsd + record.cost.usd);
        if (!productive(generation)) usage.unproductiveUsd = round(usage.unproductiveUsd + record.cost.usd);
        usage.pricing = record.cost.pricing || usage.pricing;
        stage.costUsd = round(stage.costUsd + record.cost.usd);
      }
  return usage;
}

/** What a generation asks for, in words: the coverage it adds and the definitions and documents it repairs. */
export const gapText = (requirements, repairs) =>
  [
    requirements ? requirementText(requirements) : '',
    repairs.length > 0 ? `repairs of ${list([...new Set(repairs.map(({ target }) => target))])}` : '',
  ]
    .filter(Boolean)
    .join('; ');

/** What a completion asks the generator for, in words. */
export const requirementText = ({ objectives, capabilities, obtain }) =>
  [
    objectives.length > 0 ? `quests with ${list(objectives)} objectives` : '',
    capabilities.length > 0 ? `actions that offer ${list(capabilities)}` : '',
    obtain.length > 0 ? `a source for ${list(obtain)}` : '',
  ]
    .filter(Boolean)
    .join('; ');

const step = (id, phase, title, reason, extra = {}) => ({
  id,
  phase,
  kind: phase,
  subject: '',
  title,
  reason,
  decision: '',
  after: [],
  required: false,
  ...extra,
});

/**
 * The steps of a metadata run: the AI generation and repair a moderator asks for.
 * @param {Object} params
 * @param {{empty:boolean, migrates:boolean, compositions:number, done?:string[]}} params.audit - Whether the
 *   package has no definition, whether the migration changes it, the safe composition repairs
 *   ({@link compositionRepairs}), and the metadata steps this run finished: they stay.
 * @param {Object|null} params.coverage - The candidate coverage; null when the package does not compile.
 * @param {Object[]} [params.repairs] - {@link repairsOf}.
 * @returns {Object[]}
 * @memberof CyberiaSagaAutoRunPlanner
 */
export function planMetadata({ audit, coverage, repairs = [] }) {
  const done = new Set(audit.done ?? []);
  const migrate = audit.migrates || done.has('migrate');
  const compose = audit.compositions > 0 || done.has('compose');
  const prepared = migrate ? ['migrate'] : [];
  const before = [...prepared, ...(compose ? ['compose'] : [])];
  const completes = Boolean(coverage) && (audit.empty || needsCompletion(coverage));
  const generate = done.has('generate') || completes || repairs.length > 0;
  return [
    step(
      'audit',
      'audit',
      'Metadata audit',
      'The content rules, the foundation references, the migration to the current schema and the gameplay coverage',
    ),
    ...(migrate
      ? [
          step(
            'migrate',
            'migrate',
            'Schema migration',
            'cyberia-content normalizes the package to the current schema: the change set is recorded',
          ),
        ]
      : []),
    ...(compose
      ? [
          step(
            'compose',
            'compose',
            'Composition repair',
            'A map lacks a floor or a portal its biome has exactly one definition of: the run adds it to the composition, with no LLM',
            { after: prepared },
          ),
        ]
      : []),
    ...(generate
      ? [
          step(
            'generate',
            'generate',
            audit.empty ? 'Generate the saga' : 'Complete and repair the saga',
            audit.empty
              ? 'The package has no definition: the LLM composes the saga from its narrative context'
              : `The LLM adds ${gapText(completes ? coverage.requirements : null, repairs) || 'what the candidate lacks'}`,
            { after: before },
          ),
        ]
      : []),
    step('check', 'check', 'Metadata check', 'The content rules check the candidate', {
      after: [...before, ...(generate ? ['generate'] : [])],
    }),
    step(
      'validate',
      'validate',
      'Metadata readiness',
      'Every narrative, gameplay and economy dependency of the candidate, with each item source followed to its root',
      { after: ['check'] },
    ),
  ];
}

/**
 * The steps of a procedural run of the approved revision: the renders and each map read the drafts of
 * the revision, so no step stores a record before the publication. A map that shares an item with
 * another map follows the renders, which give that item one render. The providers follow the final
 * placements of every map. A map step is required: a moderator fixes its population, never skips it.
 * @param {Object} params
 * @param {Array<{code:string, decision:string, reason:string, shares?:boolean}>} params.maps - Each map of
 *   the saga: the Procedural Engine populates it, or its placements and renders are reused; `shares`
 *   when it places an item of `renders`.
 * @param {string[]} params.renders - The items without a render that no map of the saga composes, or
 *   that several of its maps compose.
 * @returns {Object[]}
 * @memberof CyberiaSagaAutoRunPlanner
 */
export function planProcedural({ maps, renders }) {
  const own = renders.length > 0;
  const visual = maps.map(({ code, decision, reason, shares = false }) =>
    step(`visual:${code}`, 'visual', `Map ${code}`, reason, {
      subject: code,
      decision,
      after: ['preflight', ...(own && shares ? ['renders'] : [])],
      required: true,
    }),
  );
  return [
    step(
      'preflight',
      'preflight',
      'Procedural preflight',
      'The approved revision, its maps, the items it needs and the renders they lack',
    ),
    ...(own
      ? [
          step(
            'renders',
            'renders',
            'Item renders',
            `${list(renders)}: an item generation of the Procedural Engine draws each one once, else its fallback render, and every map that places it uses that render`,
            { after: ['preflight'] },
          ),
        ]
      : []),
    ...visual,
    step(
      'providers',
      'providers',
      'Quest and action providers',
      'The synchronization of the saga places each provider on the final placements and links its dialogues',
      { after: visual.length > 0 ? visual.map(({ id }) => id) : ['preflight'] },
    ),
    step('validate', 'validate', 'Procedural readiness', 'Every render, placement, composition and provider check', {
      after: [...(own ? ['renders'] : []), 'providers'],
    }),
    step(
      'readiness',
      'readiness',
      'Candidate readiness',
      'Every gate of the revision with what this run made: the gameplay graph, each render, map, provider, dialogue and runtime contract. The final review opens only on a ready candidate',
      { after: ['validate'], required: true },
    ),
  ];
}

/**
 * The steps of a world topology run of the approved revision: one proposal for each world of its scope,
 * one for the universes, then the candidate and its checks. A moderator skips none of them: the
 * topology is a mandatory gate of the publication.
 * @param {Object} params
 * @param {string[]} params.instances - The worlds of the scope, the world of the saga first.
 * @returns {Object[]}
 * @memberof CyberiaSagaAutoRunPlanner
 */
export function planTopology({ instances }) {
  const worlds = instances.map((code) =>
    step(`instance:${code}`, 'instance', `World ${code}`, 'Its maps, portals, layout and spawn', {
      subject: code,
      after: ['preflight'],
      required: true,
    }),
  );
  return [
    step(
      'preflight',
      'preflight',
      'Topology preflight',
      'The approved revision, the maps of its procedural run, and the live worlds and universes it reaches',
    ),
    ...worlds,
    step(
      'universes',
      'universe',
      'Universes',
      'The universe of the world of the saga, its member cells and its links',
      { after: ['preflight'], required: true },
    ),
    step(
      'validate',
      'validate',
      'Topology candidate',
      'The candidate of every world and universe, checked against the runtime contract and the map registry',
      { after: [...worlds.map(({ id }) => id), 'universes'], required: true },
    ),
  ];
}

/**
 * The steps of a publication: the preflight, the saga import, the render bindings, one step per map
 * population, the providers, the default audio, the worlds and universes of the approved topology, the
 * verification, the listing, and the stable step that ends the database publication. Every database
 * step is required: a step that holds waits for a resume. The optional reload step comes last: it asks
 * the live game servers of each changed world to reload and never waits for one.
 * @param {Object} params
 * @param {boolean} params.renders - Whether approved renders wait for their binding.
 * @param {Array<{code:string, populationId:string}>} params.populations - The map populations to publish.
 * @param {boolean} params.audio - Whether maps of the saga take the default audio.
 * @param {boolean} params.listing - Whether the Final Review lists a world.
 * @param {boolean} params.reload - Whether the moderator asks the live game servers to reload.
 * @returns {Object[]}
 * @memberof CyberiaSagaAutoRunPlanner
 */
export function planPublication({ renders, populations, audio, listing, reload }) {
  const required = (id, phase, title, reason, extra) => step(id, phase, title, reason, { ...extra, required: true });
  const maps = populations.map(({ code, populationId }) =>
    required(
      `population:${code}`,
      'populations',
      `Publish map ${code}`,
      'The Procedural Engine publishes the population onto the stored map: its artwork, placements and runtime refresh',
      { subject: code, decision: populationId, after: ['saga'] },
    ),
  );
  const writes = [...(renders ? ['renders'] : []), ...maps.map(({ id }) => id)];
  return [
    step(
      'preflight',
      'preflight',
      'Publication preflight',
      'The Final Review approval, the approved renders and topology, the procedural result, and the store and impact as the Final Review showed them',
    ),
    required(
      'saga',
      'saga',
      'Publish the saga',
      'The saga import writes the approved revision: its documents, maps, items, saga record and world',
      { after: ['preflight'] },
    ),
    ...(renders
      ? [
          required(
            'renders',
            'renders',
            'Bind item renders',
            'Each approved render and fallback render binds its item',
            {
              after: ['saga'],
            },
          ),
        ]
      : []),
    ...maps,
    required(
      'providers',
      'providers',
      'Link quest and action providers',
      'The synchronization of the saga writes the provider cells and dialogue links the Final Review approved',
      { after: writes.length > 0 ? writes : ['saga'] },
    ),
    ...(audio
      ? [
          required(
            'audio',
            'audio',
            'Seed the map audio',
            'Each map of the saga with no audio configuration of its own takes the default audio; the bank first imports each default code it lacks from the records',
            { after: ['providers'] },
          ),
        ]
      : []),
    required(
      'instances',
      'instances',
      'Apply the world topology',
      'Each world takes the maps, portals, layout and spawn the topology review approved, at the revision it approved',
      { after: [audio ? 'audio' : 'providers'] },
    ),
    required(
      'universes',
      'universes',
      'Apply the universe topology',
      'Each universe takes the members, cells and links the topology review approved, at the revision it approved',
      { after: ['instances'] },
    ),
    required(
      'verify',
      'verify',
      'Verify the published content',
      'The live worlds and universes hold the approved topology, and every item the game client draws resolves to a render',
      { after: ['universes'] },
    ),
    ...(listing
      ? [
          required(
            'listing',
            'listing',
            'List the world',
            'Each world the Final Review lists joins the world list: players launch it once a game server runs it',
            { after: ['verify'] },
          ),
        ]
      : []),
    required(
      'stable',
      'stable',
      'Make the saga stable',
      'The published revision becomes the stable definition of the saga: the database publication ends here',
      { after: [listing ? 'listing' : 'verify'] },
    ),
    ...(reload
      ? [
          step(
            'reload',
            'reload',
            'Ask the game servers to reload',
            'Each live game server of a changed world gets a reload request; a world with no game server loads the content when one boots',
            { after: ['stable'] },
          ),
        ]
      : []),
  ];
}

/**
 * The fingerprint of a plan: SHA-256 of the seed, the basis and each step with its decision.
 * @param {{seed:number, basis:Object, steps:Object[]}} params
 * @returns {string}
 * @memberof CyberiaSagaAutoRunPlanner
 */
export const planFingerprint = ({ seed, basis, steps }) =>
  createHash('sha256')
    .update(
      canonicalize({
        seed,
        basis: { revision: basis.revision, digest: basis.digest },
        steps: steps.map(({ id, decision }) => [id, decision]),
      }),
    )
    .digest('hex');

const unique = (entries) =>
  [...new Map(entries.map((value) => [value.message, value])).values()].slice(0, SUMMARY_LIMIT);

/** The findings of the steps of a run at one level. */
const stepFindings = (steps, level) =>
  steps.flatMap(({ id, phase, findings }) =>
    findings
      .filter((entry) => entry.level === level)
      .map(({ message, ref }) => ({ ref: ref || id, gate: phase, message })),
  );

/**
 * The summary of a metadata run: each metadata gate of the report, its blockers, decisions and
 * warnings, the composition of each map with the repairs the run made to it, and its outcome. The run
 * is `ready` once every metadata gate holds and no step holds a blocker or a decision: "Ready for
 * approval"; `no_progress` when a generation closed no gap; else `blocked`, labeled with the first
 * blocker of the first gate that fails, or "Needs human decision" with the first decision. Rows a
 * publication writes are pending, never findings of the candidate. `usage` is what the LLM calls of
 * the run cost.
 * @param {Object} params
 * @param {Object} params.report - The completeness report of the candidate.
 * @param {Object[]} params.steps - The steps of the run.
 * @param {Object|null} [params.usage] - {@link llmUsage} of the generations of the run.
 * @returns {{outcome:string, label:string, revision:number, digest:string, dimensions:Object[],
 *   blockers:Object[], decisions:Object[], warnings:Object[], pending:number, compositions:Object[],
 *   coverage:Object|null, usage:Object|null}}
 * @memberof CyberiaSagaAutoRunPlanner
 */
export function metadataReadiness({ report, steps, usage = null }) {
  const rows = report.rows.filter(({ gate }) => METADATA_GATES.includes(gate));
  const entry = ({ key, gate, message, subject }) => ({ ref: key, gate, message: `${subject}: ${message}` });
  const blockers = unique([
    ...rows.filter(({ level }) => level === 'error').map(entry),
    ...stepFindings(steps, 'blocker'),
  ]);
  const decisions = unique(stepFindings(steps, 'decision'));
  const warnings = unique([
    ...rows.filter(({ level }) => level === 'warning').map(entry),
    ...stepFindings(steps, 'warning'),
  ]);
  const dimensions = report.gates
    .filter(({ id }) => METADATA_GATES.includes(id))
    .map(({ id, label, status, errors, warnings: warned }) => ({
      id,
      label,
      met: status !== 'blocked',
      errors,
      warnings: warned,
    }));
  const stalled = steps.some(({ kind, output }) => kind === 'generate' && output?.stalled);
  const unmet = dimensions.find(({ met }) => !met);
  const stopped = steps.find(({ findings }) =>
    findings.some(({ level }) => level === 'blocker' || level === 'decision'),
  );
  const result = !unmet && !stopped && decisions.length === 0 ? 'ready' : stalled ? 'no_progress' : 'blocked';
  const { revision, digest } = report.source;
  const first = unmet && blockers.find(({ gate }) => gate === unmet.id);
  const label =
    result === 'ready'
      ? `Ready for approval · revision ${revision}`
      : result === 'no_progress'
        ? `No progress · the saga still needs ${gapText(report.coverage && needsCompletion(report.coverage) ? report.coverage.requirements : null, repairsOf(report)) || 'a decision'}`
        : unmet
          ? `Blocked · ${unmet.label}${first ? `: ${first.message}` : ''}`
          : decisions.length > 0
            ? `Needs human decision · ${decisions[0].message}`
            : `Blocked · ${stopped?.title ?? 'a step holds a blocker'}`;
  const repaired = steps.find(({ kind }) => kind === 'compose')?.output?.repaired ?? [];
  const { coverage } = report;
  return {
    outcome: result,
    label,
    revision,
    digest,
    dimensions,
    blockers,
    decisions,
    warnings,
    pending: report.rows.filter(({ level }) => level === 'pending').length,
    compositions: (report.compositions ?? []).map((composition) => ({
      ...composition,
      repaired: repaired.filter(({ mapCode }) => mapCode === composition.mapCode),
    })),
    coverage: coverage && {
      objectives: { covered: coverage.objectives.covered, missing: coverage.objectives.missing },
      capabilities: { covered: coverage.capabilities.covered, missing: coverage.capabilities.missing },
      quests: coverage.quests,
      unobtainable: coverage.items.unobtainable,
      providers: coverage.providers,
    },
    usage,
  };
}

/** The blockers a readiness keeps, at most. */
const READINESS_BLOCKERS = 50;

/**
 * The readiness of a candidate: its completeness report with the procedural run of its revision, every
 * gate at once, and the snapshot of the exact inputs it checked: the revision and its digest, the run,
 * each map result and its target, and the cid each item renders with. A candidate the publication binds
 * keeps its cid, so a published candidate keeps its snapshot. A blocking row of any gate holds it; a
 * warning, a pending publication or a render approval does not.
 * @param {Object} report - The completeness report of the revision, with the run ({@link buildReport}).
 * @param {{id:string, basis:Object, steps:Object[]}} run - The procedural run of the revision.
 * @returns {{status:string, label:string, revision:number, snapshot:string,
 *   counts:{error:number,warning:number,pending:number}, blockers:Object[]}}
 * @memberof CyberiaSagaAutoRunPlanner
 */
export function candidateReadiness(report, run) {
  const count = (level) => report.rows.filter((row) => row.level === level).length;
  const blocking = report.rows.filter(({ level }) => level === 'error');
  const snapshot = {
    revision: run.basis.revision,
    digest: run.basis.digest,
    run: run.id,
    maps: run.steps
      .filter(({ kind }) => kind === 'visual')
      .map(({ subject, output }) => [subject, output?.state ?? '', output?.target ?? null]),
    renders: (report.usage?.items ?? []).map(({ itemId, render }) => [itemId, render?.cid ?? '']),
  };
  const counts = { error: blocking.length, warning: count('warning'), pending: count('pending') };
  const [first] = blocking;
  return {
    status: first ? 'blocked' : 'ready',
    label: first
      ? `Blocked · ${plural(counts.error, 'blocking finding')}, first: ${first.subject}: ${first.message}`
      : `Ready · ${plural(counts.warning, 'warning')} · ${counts.pending} pending publication`,
    revision: run.basis.revision,
    snapshot: `sha256:${createHash('sha256').update(canonicalize(snapshot)).digest('hex')}`,
    counts,
    blockers: blocking.slice(0, READINESS_BLOCKERS).map(({ key, gate, subject, message, link }) => ({
      ref: subject,
      key,
      gate,
      message: `${subject}: ${message}`,
      link: link ?? null,
    })),
  };
}

/**
 * The summary of a procedural run, from the outputs of the Procedural Engine and the synchronization
 * of the saga: each map with its result ({@link MAP_RESULTS}), the target a reviewer inspects and the
 * checks it passed, each item render with its state, and each quest and action with its provider and
 * dialogues. `procedural` is the readiness of that work alone: every map is ready (a validated live
 * map, or a candidate draft), every render has a valid candidate and every quest and action has a
 * provider. `readiness` is the candidate readiness of the revision ({@link candidateReadiness}). The run
 * is `ready` only when both are: a ready procedural work never stands for a ready candidate.
 * @param {Object} params
 * @param {Object[]} params.steps - The steps of the run.
 * @param {{revision:number, digest:string}} params.basis - The approved revision.
 * @returns {{outcome:string, label:string, procedural:{outcome:string,label:string}, readiness:Object|null,
 *   revision:number, digest:string, maps:Object[], renders:Object[],
 *   providers:{links:Object[],dialogues:Object[]}|null, blockers:Object[], decisions:Object[], warnings:Object[]}}
 * @memberof CyberiaSagaAutoRunPlanner
 */
export function proceduralReadiness({ steps, basis }) {
  const maps = steps
    .filter(({ kind }) => kind === 'visual')
    .map(({ subject, status, output }) => ({
      code: subject,
      populationId: output?.populationId ?? '',
      outcome: status === 'done' && output?.outcome === 'ready' ? 'ready' : 'blocked',
      state: output?.state ?? 'blocked',
      label: output?.label ?? (status === 'skipped' ? 'Skipped' : 'Not populated'),
      target: output?.target ?? null,
      integrity: output?.integrity ?? null,
      levels: output?.levels ?? null,
      reconciliation: output?.reconciliation ?? null,
      owners: output?.owners ?? [],
    }));
  const renders = steps.find(({ kind }) => kind === 'renders')?.output?.items ?? [];
  const providers = steps.find(({ kind }) => kind === 'providers');
  const blockers = unique([
    ...maps
      .filter(({ outcome: result }) => result !== 'ready')
      .map(({ code, label }) => ({ ref: code, gate: 'visual', message: `Map ${code}: ${label}` })),
    ...renders
      .filter(({ state }) => !RENDER_READY.includes(state))
      .map(({ itemId, state }) => ({ ref: itemId, gate: 'renders', message: `${itemId}: render ${state}` })),
    ...(providers?.status === 'skipped'
      ? [{ ref: 'providers', gate: 'providers', message: `${providers.title}: a moderator skipped it` }]
      : []),
    ...stepFindings(steps, 'blocker'),
  ]);
  const decisions = unique(stepFindings(steps, 'decision'));
  const result = blockers.length === 0 && decisions.length === 0 ? 'ready' : 'blocked';
  const first = blockers[0] ?? decisions[0];
  const procedural = {
    outcome: result,
    label:
      result === 'ready'
        ? `Ready · every map, render and provider of revision ${basis.revision}`
        : `Blocked · ${first.message}`,
  };
  const readiness = steps.find(({ kind }) => kind === 'readiness')?.output?.readiness ?? null;
  const ready = result === 'ready' && readiness?.status === 'ready';
  return {
    outcome: ready ? 'ready' : 'blocked',
    label: ready
      ? `Ready · review revision ${basis.revision}, then publish it`
      : result !== 'ready'
        ? procedural.label
        : `Blocked · ${readiness ? `candidate readiness: ${readiness.label}` : 'the candidate readiness has not run'}`,
    procedural,
    readiness,
    revision: basis.revision,
    digest: basis.digest,
    maps,
    renders,
    audio: steps.find(({ kind }) => kind === 'preflight')?.output?.audio ?? null,
    providers: providers?.output ?? null,
    blockers,
    decisions,
    warnings: unique(stepFindings(steps, 'warning')),
  };
}

/**
 * The summary of a world topology run: the status of its candidate ({@link TOPOLOGY_STATUS} of the
 * checks), with the errors, the warnings and what the proposal chose automatically. A moderator
 * resolves each error in the topology review.
 * @param {Object} params
 * @param {Object[]} params.steps - The steps of the run.
 * @param {{revision:number, digest:string}} params.basis
 * @returns {{outcome:string, label:string, revision:number, digest:string, candidate:Object|null,
 *   errors:Object[], warnings:Object[], automatic:Object[]}}
 * @memberof CyberiaSagaAutoRunPlanner
 */
export function topologyReadiness({ steps, basis }) {
  const output = steps.find(({ kind }) => kind === 'validate')?.output ?? null;
  const checks = output?.checks ?? null;
  return {
    outcome: checks?.status ?? 'blocked',
    label: checks?.label ?? 'Blocked · the candidate was not made',
    revision: basis.revision,
    digest: basis.digest,
    candidate: output ? { revision: output.revision, digest: output.digest } : null,
    errors: (checks?.errors ?? []).slice(0, SUMMARY_LIMIT),
    warnings: (checks?.warnings ?? []).slice(0, SUMMARY_LIMIT),
    automatic: (output?.automatic ?? []).slice(0, SUMMARY_LIMIT),
  };
}

/**
 * The summary of a publication, once every operation is done: each operation with what it wrote, the
 * stable definition the saga took, whether the world of the saga is listed, and the runtime the reload
 * step recorded. The content is published once the saga is stable; the runtime of each game server
 * is its own state, which the runtime view reads from the registry.
 * @param {Object} params
 * @param {Object[]} params.steps - The steps of the publication.
 * @param {{revision:number, digest:string, world:string}} params.basis
 * @returns {{outcome:string, label:string, revision:number, digest:string, world:string, listed:boolean,
 *   stable:Object|null, runtime:Object|null, operations:Object[], warnings:Object[]}}
 * @memberof CyberiaSagaAutoRunPlanner
 */
export function publicationReadiness({ steps, basis }) {
  const operations = steps.map(({ id, title, status, output }) => ({ id, title, status, output }));
  const output = (kind) => steps.find((entry) => entry.kind === kind)?.output ?? null;
  const { world } = basis;
  const listing = output('listing');
  const listed =
    Boolean(output('preflight')?.impact?.saga?.listed) ||
    [...(listing?.listed ?? []), ...(listing?.kept ?? [])].includes(world);
  const reload = output('reload');
  const runtime = reload ? { status: reload.status, worlds: reload.states, requested: reload.requested.length } : null;
  return {
    outcome: 'published',
    label: `Published to the live database · revision ${basis.revision} · world ${world} ${listed ? 'listed' : 'unlisted'}`,
    revision: basis.revision,
    digest: basis.digest,
    world,
    listed,
    stable: output('stable')?.stable ?? null,
    runtime,
    operations,
    warnings: unique(stepFindings(steps, 'warning')),
  };
}
