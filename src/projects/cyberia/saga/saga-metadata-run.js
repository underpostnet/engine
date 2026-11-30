/**
 * The metadata phase of a saga workflow: the validation that approves a revision, the repair of a
 * revision, and the optional AI run that generates an empty package.
 *
 * The validation is deterministic: the content rules and every metadata gate of the completeness
 * report on the newest revision, with no LLM and no change to the package. A valid revision becomes
 * the approved revision, the one authorization of the procedural run. A manual, uploaded, generated,
 * repaired or reworked package takes the same validation.
 *
 * A repair corrects the findings of the newest revision with the smallest change: the migration and
 * the safe composition repairs first, then the LLM for each blocking finding that names a saga
 * definition or a world document, and each warning that names a saga definition. An addition extends
 * the newest revision with the content a moderator asks for and the recommendations the moderator
 * selects, with the narrative the package already holds. Each proposes its package; the review of a
 * proposal checks it with no LLM against the revision it read, and an accepted proposal is validated
 * as the next revision at once.
 *
 * The AI run generates a saga on a moderator's request, with the narrative context of the workflow and,
 * for an empty package, the narrative options of the request. It audits the newest revision, migrates
 * it to the current schema, makes the safe composition repairs, asks the LLM to compose an empty saga,
 * complete each coverage gap and repair each finding that names a saga definition, checks the result
 * and records its metadata readiness. Each change is a new revision with its change set. A generation that closes no gap ends the run `no_progress`; a provider
 * or infrastructure failure fails it. A run never starts another run, and never approves a revision.
 *
 * @module src/projects/cyberia/saga/saga-metadata-run.js
 * @namespace CyberiaSagaMetadataRun
 */
import { ACTIVE_GENERATION } from '../../../api/cyberia-saga-workflow/cyberia-saga-workflow.model.js';
import { AUTO_RUN_HOLDS } from '../../../client/components/cyberia/SharedDefaultsCyberia.js';
import { optionalContentArtifact } from '../content/content-artifact.js';
import { proceduralModels } from '../procedural/engine.js';
import { referencePools } from '../procedural/fallback.js';
import { FINDING_OWNERS } from '../../../client/components/cyberia/SharedDefaultsCyberia.js';
import { assertContentSources, migrateSagaPackage, runtimeContractDigest } from './content-cli.js';
import {
  MAX_GENERATIONS,
  METADATA_GATES,
  SAGA_RUN_ACTOR,
  addableFinding,
  compositionRepairs,
  finding,
  gapText,
  llmUsage,
  metadataReadiness,
  outcome,
  planMetadata,
  plural,
  repairsOf,
  requestKey,
  requirementText,
  withCompositionRepairs,
} from './saga-auto-run-planner.js';
import { needsCompletion } from './saga-coverage.js';
import {
  INSTRUCTION_LIMIT,
  acceptProposal,
  generationDrafts,
  readGeneration,
  retryGeneration,
  startGeneration,
} from './saga-generation.js';
import { externalReferences, usageEvidence } from './saga-external-usage.js';
import { prepareInput, proceduralInput } from './saga-procedural-input.js';
import { REPAIR_FIELDS, candidateReport, reportModels, semanticReport, worldDocuments } from './saga-report.js';
import { requestBasis, validationBasis } from './saga-dependencies.js';
import {
  appendCandidate,
  assertOpen,
  candidateSemantic,
  diffCandidate,
  effectiveRequest,
  findingPaths,
  generationContext,
  historyEntry,
  jsonDiff,
  narrativeOf,
  packageSemantic,
  proposalOf,
  readCandidate,
  readWorkflow,
  requestOf,
} from './saga-workflow.js';

const httpError = (status, message) => Object.assign(new Error(message), { status, expected: true });

/** The findings a step keeps of one list, at most. */
const FINDING_LIMIT = 100;
/** The tries of a generation that stopped on transient errors. */
const MAX_RETRIES = 3;
/** The steps that change the candidate: a plan from the candidate they made keeps them done. */
const CHANGING_STEPS = Object.freeze(['migrate', 'compose', 'generate']);

/** The estimated LLM cost one metadata run may spend, in USD: past it, the run asks a moderator. */
export const RUN_BUDGET_USD = 5;

/** What must still hold for a run to add a candidate: it is the metadata run of the workflow, and no stop waits. */
const runFence = (run) => ({ 'metadataRun.id': run.id, 'metadataRun.request.action': { $ne: 'stop' } });

/** The target world of a compiled candidate as an AI operation reads it, or null when the candidate does not compile. */
const worldOf = ({ options }, semantic) =>
  semantic.compiled ? worldDocuments({ options, compiled: semantic.compiled, drafts: semantic.drafts }) : null;

/** The basis of a candidate revision of the workflow, with the newest revision it knows. */
const basisOf = (workflow, revision) => ({
  revision,
  digest: workflow.candidates.find((candidate) => candidate.revision === revision).digest,
  newest: workflow.candidates.at(-1).revision,
});

/** The report of a revision of the workflow of a run. */
const reportOf = ({ models, workflow, options, check }, revision) =>
  candidateReport({ models, id: workflow._id, revision, options, check });

/**
 * The metadata audit of a candidate: its content findings, each with the remedy that clears it (the
 * migration to the current schema, else a repair or a moderator), the change set of the migration, the
 * composition of each map with its safe repairs, its gameplay coverage with what a generation must
 * add, and the findings a repair corrects.
 */
async function auditOf(context, semantic, report, working) {
  const { check, migrate, run } = context;
  const pkg = semantic.package;
  const migrated = await migrate(pkg);
  const changes = jsonDiff(pkg, migrated);
  const migrates = changes.length > 0;
  const key = ({ id, message }) => `${id}\n${message}`;
  const remaining = new Set(
    (migrates && semantic.findings.length > 0 ? (await check(migrated)).findings : semantic.findings).map(key),
  );
  const findings = semantic.findings.map(({ id, path, message }) => ({
    id,
    path,
    message,
    remedy: remaining.has(key({ id, message })) ? 'moderator' : 'migration',
  }));
  const { coverage } = report;
  const repairs = repairsOf(report);
  const compositions = compositionRepairs(report);
  const broken = (report.compositions ?? []).filter(({ status }) => status === 'blocked');
  const manifest = optionalContentArtifact()?.manifest;
  const references = (pkg.references ?? []).length;
  const output = {
    revision: working.revision,
    digest: working.digest,
    saga: report.saga,
    schemaVersion: pkg.schemaVersion ?? null,
    contentVersion: manifest?.contentVersion ?? '',
    sourceRevision: manifest?.sourceRevision ?? '',
    contract: runtimeContractDigest(),
    definitions: (pkg.definitions ?? []).length,
    references,
    findings: findings.slice(0, FINDING_LIMIT),
    migration: migrates ? { changes: changes.length } : null,
    coverage: coverage && {
      objectives: { covered: coverage.objectives.covered, missing: coverage.objectives.missing },
      capabilities: { covered: coverage.capabilities.covered, missing: coverage.capabilities.missing },
      quests: coverage.quests,
      unobtainable: coverage.items.unobtainable,
      requirements: coverage.requirements,
    },
    repairs: repairs.slice(0, FINDING_LIMIT),
    compositions: (report.compositions ?? []).map(({ mapCode, status, problems }) => ({
      mapCode,
      status,
      problems: problems.length,
    })),
    world: report.world && {
      ...report.world,
      drafts: semantic.drafts.map(({ domain, code }) => `${domain}:${code}`),
    },
    counts: report.counts,
    seed: run.seed,
    config: run.config,
  };
  const cleared = findings.filter(({ remedy }) => remedy === 'migration').length;
  const notes = [
    ...(findings.length > 0
      ? [
          finding(
            'info',
            `${plural(findings.length, 'content finding')}: ${cleared} cleared by the migration, ${findings.length - cleared} for a moderator`,
          ),
        ]
      : []),
    ...(migrates
      ? [finding('info', `The migration to the current schema changes ${plural(changes.length, 'path')}`)]
      : []),
    ...(broken.length > 0
      ? [
          finding(
            'info',
            `${plural(broken.length, 'map')} break the composition contract (${broken.map(({ mapCode }) => mapCode).join(', ')}): ${plural(compositions.length, 'safe repair')} with no LLM, the rest for the repair or a moderator`,
          ),
        ]
      : []),
    ...(coverage && needsCompletion(coverage)
      ? [finding('info', `The gameplay coverage lacks ${requirementText(coverage.requirements)}`)]
      : []),
    ...(repairs.length > 0
      ? [
          finding(
            'info',
            `${plural(repairs.length, 'finding')} name a definition of the saga package: the LLM repairs them`,
          ),
        ]
      : []),
    ...(!coverage ? [finding('info', 'The package does not compile: the content findings come first')] : []),
  ];
  return {
    empty: output.definitions === 0,
    migrates,
    compositions,
    repairs,
    output,
    findings: notes,
  };
}

/**
 * The plan of a metadata run from its candidate: the audit, then a step for each operation. A
 * migration or a generation the run finished stays done when the run plans again from its own
 * candidate; a candidate from outside runs them again. The generation step keeps what it started, so
 * its budget holds across plans.
 */
async function plan(context, action) {
  const { workflow, run } = context;
  const newest = workflow.candidates.at(-1);
  const replanned = action === 'run.replanned';
  const working = replanned
    ? { revision: newest.revision, digest: newest.digest }
    : { revision: run.basis.revision, digest: run.basis.digest };
  const { semantic, report } = await reportOf(context, working.revision);
  const audit = await auditOf(context, semantic, report, working);
  const done = replanned
    ? []
    : run.steps
        .filter(({ kind, status }) => CHANGING_STEPS.includes(kind) && status === 'done')
        .map(({ kind }) => kind);
  const previous = new Map(run.steps.map((entry) => [entry.id, entry]));
  const steps = planMetadata({
    audit: {
      empty: audit.empty,
      migrates: audit.migrates,
      compositions: audit.compositions.length,
      done,
    },
    coverage: report.coverage,
    repairs: audit.repairs,
  }).map((entry) =>
    done.includes(entry.kind)
      ? { ...entry, keep: true }
      : entry.kind === 'generate' && previous.get('generate')?.output
        ? { ...entry, output: { ...previous.get('generate').output, base: working.revision } }
        : entry,
  );
  return {
    steps,
    output: audit.output,
    findings: audit.findings,
    basis: { ...working, newest: newest.revision, world: report.world?.code ?? workflow.sagaCode },
    reason: replanned
      ? `Revision ${newest.revision} came from outside the run: the run planned again from it`
      : `${plural(steps.length, 'step')} for revision ${working.revision}`,
    detail: { requirements: report.coverage?.requirements ?? null },
  };
}

/**
 * The migration of the candidate to the current schema: cyberia-content normalizes the package, and a
 * package that changes is the next candidate, with its change set. A removed field is a warning: the
 * revision before keeps it. The run then plans again from the migrated candidate.
 */
async function migrateStep({ models, workflow, run, migrate }) {
  const { package: pkg, drafts } = await readCandidate(models, workflow._id, run.basis.revision);
  const migrated = await migrate(pkg);
  const changes = jsonDiff(pkg, migrated);
  if (changes.length === 0)
    return outcome.done({ output: { revision: run.basis.revision, changes: 0 } }, [
      { action: 'migration.checked', reason: `Revision ${run.basis.revision} is in the current schema` },
    ]);
  const candidate = await appendCandidate({
    models,
    id: workflow._id,
    pkg: migrated,
    drafts,
    kind: 'migrated',
    actor: SAGA_RUN_ACTOR,
    parent: run.basis.revision,
    newest: run.basis.newest,
    fence: runFence(run),
  });
  const path = (entry) => entry.path.join('.');
  const count = (op) => changes.filter((entry) => entry.op === op).length;
  return {
    ...outcome.done(
      {
        output: {
          from: run.basis.revision,
          revision: candidate.revision,
          changes: changes.length,
          added: count('add'),
          removed: count('remove'),
          changed: count('change'),
          paths: changes.slice(0, 20).map((entry) => `${entry.op} ${path(entry)}`),
        },
        findings: changes
          .filter(({ op }) => op === 'remove')
          .map((entry) =>
            finding(
              'warning',
              `The migration removed ${path(entry)}: revision ${run.basis.revision} keeps it`,
              path(entry),
            ),
          ),
      },
      [
        {
          action: 'migration.applied',
          reason: `Revision ${candidate.revision} holds revision ${run.basis.revision} in the current schema: ${plural(changes.length, 'change')}`,
          detail: { from: run.basis.revision, revision: candidate.revision, changes: changes.length },
        },
      ],
    ),
    basis: { revision: candidate.revision, digest: candidate.digest, newest: candidate.revision },
    plan: true,
  };
}

/** The seconds between two dates, rounded. */
const seconds = (from, to) => Math.max(0, Math.round((new Date(to) - new Date(from)) / 1000));

/** An amount in USD, as a moderator reads it: a cent and less with four decimals. */
const usd = (amount) => `${amount.toFixed(amount < 1 ? 4 : 2)} USD`;

/**
 * The events of the LLM calls of a generation the step has not reported yet: each call when it is
 * sent, then its answer or its failure, with the stage, the purpose, the definitions it targets, the
 * prompt template and digest, the try and the times. No event names the provider or the model.
 * @param {Object} generation - With its steps.
 * @param {string[]} reported - The keys of the call events reported before.
 * @returns {{events:Object[], reported:string[], waiting:Object|null}}
 */
function callEvents(generation, reported) {
  const seen = new Set(reported);
  const events = [];
  let waiting = null;
  for (const entry of generation.steps.filter(({ call }) => call)) {
    const { call } = entry;
    const key = (phase) => `${generation.attempt}:${entry.id}:${entry.attempts}:${phase}`;
    const detail = {
      attempt: generation.attempt,
      stage: entry.id,
      try: entry.attempts,
      template: call.template,
      purpose: call.purpose,
      targets: call.targets,
      promptDigest: call.promptDigest,
      sentAt: call.sentAt,
    };
    const subject = `generation ${generation.attempt} · ${entry.id}`;
    if (!seen.has(key('sent'))) {
      seen.add(key('sent'));
      events.push({
        action: 'llm.sent',
        subject,
        reason: `${call.purpose}${call.targets.length > 0 ? `: ${call.targets.join(', ')}` : ''} · try ${entry.attempts}`,
        detail,
      });
    }
    if (entry.status === 'running' && !call.respondedAt) waiting = { ...detail, heartbeatAt: generation.heartbeatAt };
    else if (call.respondedAt && entry.status === 'done' && !seen.has(key('answered'))) {
      seen.add(key('answered'));
      const changes = [
        call.added.length > 0 ? `added ${call.added.join(', ')}` : '',
        call.changed?.length > 0 ? `changed ${call.changed.join(', ')}` : '',
      ].filter(Boolean);
      events.push({
        action: 'llm.answered',
        subject,
        reason: `Answer in ${seconds(call.sentAt, call.respondedAt)} s${call.cost ? ` · ${usd(call.cost.usd)} estimated` : ''}: ${changes.length > 0 ? changes.join('; ') : 'no definition changed'}`,
        detail: {
          ...detail,
          respondedAt: call.respondedAt,
          added: call.added,
          changed: call.changed ?? [],
          usage: call.usage ?? null,
          cost: call.cost ?? null,
        },
      });
    } else if (['queued', 'failed'].includes(entry.status) && entry.error && !seen.has(key('failed'))) {
      seen.add(key('failed'));
      events.push({
        action: entry.status === 'queued' ? 'llm.retry' : 'llm.failed',
        subject,
        reason: `${entry.status === 'queued' ? `Retry after ${seconds(call.sentAt, entry.finishedAt)} s` : 'Failed'}: ${entry.error}`,
        detail: { ...detail, error: entry.error, finishedAt: entry.finishedAt },
      });
    }
  }
  return { events, reported: [...seen], waiting };
}

/**
 * What the LLM calls of the generations of a run cost: a generation is productive when it made a new
 * revision.
 */
const runUsage = (generations, run, output) =>
  llmUsage(
    generations.filter(({ runId }) => runId === run.id),
    ({ attempt }) => {
      const entry = output.generations.find((asked) => asked.attempt === attempt);
      return entry?.outcome === 'candidate' && entry.candidate !== entry.base;
    },
  );

/**
 * The composition repair: each map the candidate defines that lacks a mandatory role takes the one
 * definition of that role its biome has as a composition entry, with no LLM call
 * ({@link compositionRepairs}). Every other composition problem goes to the repair of the generation,
 * else to a moderator. The run then plans again from that revision and checks it in full.
 */
async function composeStep(context) {
  const { models, workflow, run } = context;
  const { revision } = run.basis;
  const { report } = await reportOf(context, revision);
  const repaired = compositionRepairs(report);
  if (repaired.length === 0)
    return outcome.done({ output: { revision, repaired: [] } }, [
      { action: 'composition.checked', reason: `No map of revision ${revision} has a safe composition repair` },
    ]);
  const { package: pkg, drafts } = await readCandidate(models, workflow._id, revision);
  const candidate = await appendCandidate({
    models,
    id: workflow._id,
    pkg: withCompositionRepairs(pkg, repaired),
    drafts,
    kind: 'composed',
    actor: SAGA_RUN_ACTOR,
    parent: revision,
    newest: run.basis.newest,
    fence: runFence(run),
  });
  const detail = { from: revision, revision: candidate.revision, repaired };
  return {
    ...outcome.done({ output: detail }, [
      {
        action: 'composition.repaired',
        reason: `Revision ${candidate.revision} adds ${repaired.map(({ entity, mapCode }) => `${entity} to ${mapCode}`).join(', ')}`,
        detail,
      },
    ]),
    basis: { ...run.basis, revision: candidate.revision, digest: candidate.digest, newest: candidate.revision },
    plan: true,
  };
}

/**
 * The generation of the saga metadata under the configuration the run froze: a full generation for a
 * package with no definition, then completions of what the coverage lacks and repairs of each finding
 * that names a saga definition. `output.generations` records each generation the run started: its
 * base, what it was asked for, its outcome and its candidate; `output.waiting` the LLM call in flight.
 * The step ends when no gap remains, when a generation closes no gap (`stalled`: the run ends
 * `no_progress`), or when {@link MAX_GENERATIONS} are spent. A generation that fails on transient
 * errors resumes at most {@link MAX_RETRIES} times; then, or when the generator refuses the request,
 * the run fails: a failed request never makes a revision. A generation whose package fails the content
 * rules, or whose base a moderator replaced, counts against the budget, and its request may run again.
 * A request a completed generation answered never runs again. A candidate it ends on plans the run
 * again from it.
 */
async function generateStep(context) {
  const { models, workflow, run, step, now } = context;
  const output = {
    generations: [],
    retries: 0,
    base: run.basis.revision,
    remaining: null,
    reported: [],
    waiting: null,
    stalled: false,
    ...(step.output ?? {}),
  };
  const { generations } = await models.CyberiaSagaWorkflow.findById(workflow._id, {
    'generations.attempt': 1,
    'generations.status': 1,
    'generations.error': 1,
    'generations.candidate': 1,
    'generations.runId': 1,
    'generations.heartbeatAt': 1,
    'generations.steps': 1,
    'generations.requestKey': 1,
  }).lean();
  const latest = generations.filter(({ runId }) => runId === run.id).at(-1);
  const entry = latest && output.generations.find(({ attempt }) => attempt === latest.attempt);
  const events = [];
  if (latest) {
    const calls = callEvents(latest, output.reported);
    events.push(...calls.events);
    output.reported = calls.reported;
    output.waiting = calls.waiting;
    output.stages = latest.steps.map(({ id, status }) => ({ id, status }));
  }
  if (entry && !entry.outcome) {
    const subject = `generation ${latest.attempt}`;
    if (ACTIVE_GENERATION.includes(latest.status)) return outcome.waiting({ output }, now, events);
    if (latest.status === 'cancelled' || latest.error?.code === 'step') {
      if (output.retries >= MAX_RETRIES)
        return outcome.failed(
          { output: { ...output, waiting: null } },
          `Generation ${latest.attempt} ended ${latest.status} ${output.retries} times: ${latest.error?.message || 'a moderator cancelled it'}`,
          events,
        );
      await retryGeneration({ models, id: workflow._id, attempt: latest.attempt, actor: SAGA_RUN_ACTOR });
      return outcome.waiting({ output: { ...output, retries: output.retries + 1 } }, now, [
        ...events,
        {
          action: 'generation.retried',
          subject,
          reason: `It resumes at its first stage not done: ${latest.error?.message || latest.status}`,
        },
      ]);
    }
    if (latest.error?.code === 'refused')
      return outcome.failed(
        { output: { ...output, waiting: null } },
        `The generator refuses the request: ${latest.error.message}`,
        events,
      );
    entry.outcome = latest.status === 'completed' ? 'candidate' : latest.error?.code || 'failed';
    entry.candidate = latest.candidate ?? null;
    if (entry.outcome === 'candidate' && entry.candidate !== entry.base) output.base = entry.candidate;
    events.push({
      action: entry.outcome === 'candidate' ? 'generation.completed' : 'generation.rejected',
      subject,
      reason:
        entry.outcome === 'candidate'
          ? entry.candidate === entry.base
            ? `No change: the package equals revision ${entry.base}`
            : `Revision ${entry.candidate} passes the content rules and holds what it added`
          : latest.error?.message || latest.status,
      detail: { attempt: latest.attempt, outcome: entry.outcome, candidate: entry.candidate },
    });
  }
  const { semantic, report } = await reportOf(context, output.base);
  const coverage = report.coverage;
  const repairs = repairsOf(report);
  const basis = basisOf(workflow, output.base);
  const usage = runUsage(generations, run, output);
  const empty = workflow.candidates.find(({ revision }) => revision === output.base).definitions === 0;
  const requirements = coverage && (empty || needsCompletion(coverage)) ? coverage.requirements : null;
  const finish = (findings = [], stalled = false) => ({
    ...outcome.done(
      { output: { ...output, remaining: requirements, repairs, stalled, waiting: null, usage }, findings },
      events,
    ),
    basis,
    plan: output.base !== run.basis.revision,
  });
  if (!requirements && repairs.length === 0) return finish();
  const remaining = gapText(requirements, repairs);
  const gap = JSON.stringify([requirements, repairs]);
  const met = output.generations.find(
    ({ requirements: asked, repairs: fixes = [] }) => JSON.stringify([asked, fixes]) === gap,
  );
  if (entry?.outcome === 'candidate' && (entry.candidate === entry.base || met))
    return finish(
      [
        finding(
          'decision',
          entry.candidate === entry.base
            ? `Generation ${entry.attempt} changed nothing: the saga still needs ${remaining}. Decide them in the package editor`
            : `Generation ${entry.attempt} led back to the gap generation ${met.attempt} met: the saga still needs ${remaining}. Decide them in the package editor`,
        ),
      ],
      true,
    );
  if (usage.costUsd >= RUN_BUDGET_USD)
    return finish([
      finding(
        'decision',
        `The run spent ${usd(usage.costUsd)} of its ${usd(RUN_BUDGET_USD)} LLM budget: decide ${remaining} in the package editor, or run it again`,
      ),
    ]);
  if (output.generations.length >= MAX_GENERATIONS)
    return finish([
      finding(
        'decision',
        entry?.outcome === 'invalid'
          ? `Generation ${entry.attempt} made a package that fails the content rules, and the run spent its ${MAX_GENERATIONS} generations: fix that package from Narrative and generation, or decide ${remaining} in the package editor`
          : `After ${plural(output.generations.length, 'generation')} the saga still needs ${remaining}: decide them in the package editor`,
      ),
    ]);
  if (generations.some(({ status }) => ACTIVE_GENERATION.includes(status)))
    return outcome.waiting({ output }, now, [
      ...events,
      { action: 'generation.waiting', reason: 'Another generation of the workflow runs: the run waits for it' },
    ]);
  const world = repairs.length > 0 ? await worldOf(context, semantic) : null;
  const key = requestKey({ digest: basis.digest, requirements, repairs, world, basis: requestBasis() });
  const asked = generations.find((generation) => generation.requestKey === key && generation.status === 'completed');
  if (asked)
    return finish(
      [
        finding(
          'decision',
          `Generation ${asked.attempt} already asked the same of revision ${output.base} in the same world: the saga still needs ${remaining}. Change the saga or the world, or decide in the package editor`,
        ),
      ],
      true,
    );
  const view = await startGeneration({
    models,
    id: workflow._id,
    actor: SAGA_RUN_ACTOR,
    run: {
      runId: run.id,
      request: run.config,
      base: empty ? null : output.base,
      coverage: requirements ?? { objectives: [], capabilities: [], obtain: [] },
      repair: repairs,
      world,
      requestKey: key,
    },
  });
  const attempt = view.generations.at(-1).attempt;
  return {
    ...outcome.waiting(
      {
        output: {
          ...output,
          remaining: requirements,
          repairs,
          usage,
          generations: [
            ...output.generations,
            {
              attempt,
              base: output.base,
              requirements: empty ? null : requirements,
              repairs: empty ? [] : repairs,
              outcome: '',
              candidate: null,
            },
          ],
        },
      },
      now,
      [
        ...events,
        {
          action: 'generation.started',
          subject: `generation ${attempt}`,
          reason: empty
            ? `It composes the saga on the empty revision ${output.base}`
            : `It completes revision ${output.base} with ${remaining}`,
          detail: { attempt, base: output.base, coverage: empty ? null : requirements, repairs: empty ? [] : repairs },
        },
      ],
    ),
    basis,
  };
}

/** What the generations of a run cost, as its generation step last recorded it. */
const generateUsage = (run) => run.steps.find(({ kind }) => kind === 'generate')?.output?.usage ?? null;

/** The content rules on the candidate the run works on. */
async function checkStep({ models, workflow, run, check }) {
  const { revision } = run.basis;
  const { package: pkg } = await readCandidate(models, workflow._id, revision);
  const { findings: problems } = await check(pkg);
  const ok = problems.length === 0;
  const event = {
    action: 'check.completed',
    reason: ok
      ? `Revision ${revision} passes the content rules`
      : `Revision ${revision}: ${plural(problems.length, 'content finding')}`,
  };
  const output = { revision, findings: problems.length };
  if (ok) return outcome.done({ output }, [event]);
  return outcome.blocked(
    {
      output,
      findings: problems.slice(0, FINDING_LIMIT).map(({ id, message }) => finding('blocker', `${id}: ${message}`, id)),
    },
    `Revision ${revision} fails ${plural(problems.length, 'content rule')}: fix them in the package editor, then resume`,
    [event],
  );
}

/**
 * The metadata readiness of the candidate: every narrative, gameplay and economy row of its report,
 * with each item source followed to its root. A row a publication writes is pending, never a finding.
 */
async function validateStep(context) {
  const { report } = await reportOf(context, context.run.basis.revision);
  const summary = metadataReadiness({ report, steps: context.run.steps, usage: generateUsage(context.run) });
  return outcome.done({ output: { summary, gates: report.gates, counts: report.counts } }, [
    {
      action: 'validation.completed',
      reason: summary.label,
      detail: { outcome: summary.outcome, met: summary.dimensions.filter(({ met }) => met).map(({ id }) => id) },
    },
  ]);
}

/** The summary of a metadata run: the readiness its validation recorded, else read now. */
async function summarize(context) {
  const { run } = context;
  const recorded = run.steps.find(({ kind, status }) => kind === 'validate' && status === 'done')?.output?.summary;
  if (recorded) return recorded;
  const { report } = await reportOf(context, run.basis.revision);
  return metadataReadiness({ report, steps: run.steps, usage: generateUsage(run) });
}

/**
 * The metadata run: the AI generation of the newest revision, started only on a moderator's request.
 * It freezes the narrative context of the workflow with the narrative options of the start
 * (`narrative`), each one it leaves out at its default, and plans again from a revision it did not make.
 * Only an empty package takes narrative options: a package with definitions holds its narrative.
 * @constant {Object}
 * @memberof CyberiaSagaMetadataRun
 */
export const metadataRun = Object.freeze({
  stage: 'metadata',
  takes: Object.freeze(['narrative']),
  async start({ workflow, revision, body }) {
    assertContentSources();
    const newest = workflow.candidates.at(-1);
    if (!newest) throw httpError(409, 'The workflow has no revision: open the saga again');
    if (newest.revision !== revision)
      throw httpError(409, `The newest candidate is revision ${newest.revision}, not ${revision}: review it again`);
    const narrative = narrativeOf(body.narrative);
    if (newest.definitions > 0 && Object.values(narrative).some(Boolean))
      throw httpError(
        400,
        `Revision ${revision} holds definitions, which give its narrative: only an empty package takes narrative options. Use Rework with AI to change its narrative`,
      );
    return {
      basis: { revision: newest.revision, digest: newest.digest, newest: newest.revision },
      config: await effectiveRequest(requestOf(generationContext(workflow), narrative)),
    };
  },
  replans: true,
  /** Whether the run made the newest candidate: a generation it started. */
  made: (workflow, run, newest) =>
    workflow.generations.some(({ attempt, runId }) => runId === run.id && attempt === newest.generation),
  plan,
  executors: Object.freeze({
    migrate: migrateStep,
    compose: composeStep,
    generate: generateStep,
    check: checkStep,
    validate: validateStep,
  }),
  summarize,
});

/**
 * The deterministic validation of a candidate revision: the content rules of cyberia-content against
 * the foundation and the runtime contract, and every metadata gate of its completeness report. It calls
 * no LLM and changes no package. An error blocks, a warning does not.
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {string} params.id
 * @param {number} params.revision
 * @param {import('../../../api/types.js').ApiRouterContext} params.options - The host the report reads.
 * @param {Function} [params.check] - The content check: the content CLI by default.
 * @returns {Promise<{semantic:Object, report:Object, ok:boolean, errors:Object[], warnings:Object[]}>}
 *   `errors` and `warnings` are findings `{ id, message, path }` at the JSON path of the package.
 * @memberof CyberiaSagaMetadataRun
 */
export async function metadataValidation({ models, id, revision, options, check }) {
  const { semantic, report } = await candidateReport({ models, id, revision, options, check });
  return { semantic, report, ...gateFindings(semantic, report) };
}

/**
 * The errors and the warnings of the metadata gates of a report, at the JSON paths of its package, each
 * with the key of its report row, the editor of its owner (`link`), the unknown definition it names
 * (`reference`) and the fields of its correction ({@link REPAIR_FIELDS}); a warning an addition meets is
 * `addable`.
 */
function gateFindings(semantic, report) {
  const rows = report.rows.filter(({ gate }) => METADATA_GATES.includes(gate));
  const findingsOf = (level) =>
    findingPaths(
      semantic.package,
      rows
        .filter((row) => row.level === level)
        .map((row) => ({
          id: row.definition || row.subject,
          message: row.message,
          key: row.key,
          level,
          ...(row.link && { link: row.link }),
          ...(row.reference && { reference: row.reference }),
          ...Object.fromEntries(REPAIR_FIELDS.map((field) => [field, row[field]])),
          ...(addableFinding(row) && { addable: true }),
        })),
    );
  const errors = findingsOf('error');
  return { ok: Boolean(semantic.compiled) && errors.length === 0, errors, warnings: findingsOf('warning') };
}

/** Why Repair with AI takes none of the blocking findings of a revision: the owner of each one. */
function repairRefusal(revision, blocking) {
  const missing = blocking.filter(({ requiredContext = [] }) => requiredContext.some(({ available }) => !available));
  const reasons = blocking.slice(0, 5).map(({ definition, subject, ownerDomain, requiredContext = [] }) => {
    const absent = requiredContext.filter(({ available }) => !available).map(({ name }) => name);
    return absent.length > 0
      ? `${definition || subject} needs the ${absent.join(' and ')} context, which this host does not hold`
      : `${definition || subject} is for ${FINDING_OWNERS[ownerDomain] ?? ownerDomain}`;
  });
  return `Revision ${revision} has no finding Repair with AI corrects (${
    missing.length > 0 ? 'needs-domain-context' : 'not-repairable-in-this-stage'
  }): ${reasons.join('; ')}${blocking.length > 5 ? `; and ${blocking.length - 5} more` : ''}. Correct each one in the editor of its owner`;
}

/**
 * Starts a repair of the newest revision: the LLM corrects what its findings name ({@link repairsOf}), the
 * warnings included, with the smallest change and no narrative option: a definition of the saga package,
 * or a draft of the world document a finding names. It reads the target world when the candidate compiles
 * into one. The migration to the current schema and the safe composition repairs apply first, with no
 * LLM; a repair with no finding for the LLM proposes their result alone. A repair that already ran on the
 * same revision, findings, world, content and runtime contract and changed nothing does not run again. The
 * proposal waits for a moderator ({@link proposalReview}).
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {string} params.id
 * @param {string} params.actor
 * @param {{repair?:true}} [params.body]
 * @param {import('../../../api/types.js').ApiRouterContext} params.options
 * @param {Function} [params.check] - The content check: the content CLI by default.
 * @param {Function} [params.migrate] - The schema migration: the content CLI by default.
 * @returns {Promise<Object>} The workflow view.
 * @throws {Error} 400 for another field; 409 while the AI run or a generation works, for a revision with
 *   nothing to repair, for a revision whose findings another domain owns, and for the repeat of a repair
 *   that changed nothing.
 * @memberof CyberiaSagaMetadataRun
 */
export async function startRepair({ models, id, actor, body = {}, options, check, migrate = migrateSagaPackage }) {
  const unknown = Object.keys(body ?? {}).filter((key) => key !== 'repair');
  if (unknown.length > 0)
    throw httpError(400, `A repair takes no ${unknown.join(', ')}: it keeps the story and asks for no option`);
  const { workflow, revision } = await operationBasis(models, id, 'repair');
  const { semantic, report } = await candidateReport({ models, id, revision, options, check });
  const asked = repairsOf(report, { warnings: true });
  const base = withCompositionRepairs(await migrate(semantic.package), compositionRepairs(report));
  if (asked.length === 0 && jsonDiff(semantic.package, base).length === 0) {
    const blocking = report.rows.filter(({ level, gate }) => level === 'error' && METADATA_GATES.includes(gate));
    throw httpError(
      409,
      blocking.length > 0
        ? repairRefusal(revision, blocking)
        : `Revision ${revision} has no finding a repair corrects: validate it, or rework it with AI`,
    );
  }
  const findings = await withEvidence({ models: reportModels(options), semantic, report, findings: asked });
  const world = await worldOf({ options }, semantic);
  const key = requestKey({
    digest: semantic.source.digest,
    requirements: null,
    repairs: findings,
    world,
    basis: requestBasis(),
  });
  const repeated = workflow.generations.findLast(
    (generation) => generation.requestKey === key && ['no-op', 'failed'].includes(generation.outcome?.status),
  );
  if (repeated)
    throw httpError(
      409,
      `Repair ${repeated.attempt} asked the same of revision ${revision}, with the same findings, world, content, generator and runtime contract, and resolved none of them: correct them in Semantic package or in the editor of their owner, or give an instruction with Rework with AI`,
    );
  const { saga, reuse, sagas } = workflow.context ?? {};
  const request = { ...requestOf({ saga, reuse, sagas }), repair: findings, ...(world && { world }) };
  return await startGeneration({ models, id, actor, prepared: { revision, base, request, requestKey: key } });
}

/**
 * The findings of a repair, each one that names an unused definition with how a world runs that
 * definition now ({@link usageEvidence}): the documents a repair expresses in the package.
 */
async function withEvidence({ models, semantic, report, findings }) {
  const unused = new Set(
    report.rows
      .filter(({ status, definition }) => status === 'unused' && definition)
      .map(({ definition }) => definition),
  );
  if (!findings.some(({ target }) => unused.has(target))) return findings;
  const { external } = await externalReferences({ models, semantic, report });
  const labelOf = new Map(
    Object.entries(semantic.context.labels ?? {}).map(([label, definition]) => [definition, label]),
  );
  return findings.map((finding) => {
    const evidence = unused.has(finding.target)
      ? usageEvidence(external, labelOf.get(finding.target) ?? finding.target)
      : [];
    return evidence.length > 0 ? { ...finding, evidence } : finding;
  });
}

/** The newest revision an AI operation of a moderator reads, while no AI run works on the workflow. */
async function operationBasis(models, id, operation) {
  assertContentSources();
  const workflow = await models.CyberiaSagaWorkflow.findById(id, {
    context: 1,
    'candidates.revision': 1,
    'candidates.digest': 1,
    'metadataRun.status': 1,
    'generations.attempt': 1,
    'generations.requestKey': 1,
    'generations.outcome': 1,
    'proceduralRun.basis': 1,
    approval: 1,
    dependencies: 1,
    stale: 1,
  }).lean();
  if (!workflow) throw httpError(404, `Saga workflow ${id} not found`);
  assertOpen(workflow, 'metadata');
  if (AUTO_RUN_HOLDS.includes(workflow.metadataRun?.status))
    throw httpError(409, `The AI run works on this saga: wait for it to end, then ${operation} its revision`);
  const revision = workflow.candidates.at(-1)?.revision;
  if (!revision) throw httpError(409, `The workflow has no revision to ${operation}`);
  return { workflow, revision };
}

/**
 * Starts a rework: the LLM redesigns the newest revision as the moderator asks, or the text of a package
 * that does not parse (`rework.source`), with optional narrative options ({@link startGeneration}). A
 * rework of the newest revision reads its target world, as a repair and an addition do, and may draft
 * its documents. The proposal waits for a moderator ({@link proposalReview}).
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {string} params.id
 * @param {string} params.actor
 * @param {{narrative?:Object, rework:{instruction?:string, source?:string}}} params.body
 * @param {import('../../../api/types.js').ApiRouterContext} params.options
 * @param {Function} [params.check] - The content check: the content CLI by default.
 * @returns {Promise<Object>} The workflow view.
 * @throws {Error} 400 for a malformed request; 409 while the AI run or a generation works.
 * @memberof CyberiaSagaMetadataRun
 */
export async function startRework({ models, id, actor, body, options, check }) {
  const { revision } = await operationBasis(models, id, 'rework');
  const world = body.rework?.source
    ? null
    : await worldOf({ options }, (await candidateSemantic(models, id, revision, check)).semantic);
  return await startGeneration({ models, id, actor, body, world });
}

/** The most findings one addition takes. */
const ADDITION_FINDINGS = 50;

/**
 * Starts an addition to the newest revision: the LLM adds what the moderator asks for (`instruction`)
 * and meets each recommendation the moderator selects (`findings`, by report row key) in one request.
 * It reads the whole package, which gives its narrative: it takes no narrative option, and it keeps
 * every definition. The schema migration applies first. The proposal waits for a moderator
 * ({@link proposalReview}).
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {string} params.id
 * @param {string} params.actor
 * @param {{addition?:{instruction?:string, findings?:string[]}}} [params.body]
 * @param {import('../../../api/types.js').ApiRouterContext} params.options
 * @param {Function} [params.check] - The content check: the content CLI by default.
 * @param {Function} [params.migrate] - The schema migration: the content CLI by default.
 * @returns {Promise<Object>} The workflow view.
 * @throws {Error} 400 for another field, an empty request, or a finding no addition meets; 409 while
 *   the AI run or a generation works, or for a finding the newest revision no longer holds.
 * @memberof CyberiaSagaMetadataRun
 */
export async function startAddition({ models, id, actor, body = {}, options, check, migrate = migrateSagaPackage }) {
  const unknown = Object.keys(body ?? {}).filter((key) => key !== 'addition');
  if (unknown.length > 0)
    throw httpError(400, `An addition takes no ${unknown.join(', ')}: the package gives its narrative`);
  const { instruction = '', findings: keys = [], ...extra } = body.addition ?? {};
  if (Object.keys(extra).length > 0) throw httpError(400, `An addition does not take ${Object.keys(extra).join(', ')}`);
  if (typeof instruction !== 'string' || instruction.length > INSTRUCTION_LIMIT)
    throw httpError(400, `An addition instruction is text of at most ${INSTRUCTION_LIMIT} characters`);
  if (!Array.isArray(keys) || keys.length > ADDITION_FINDINGS || !keys.every((key) => typeof key === 'string'))
    throw httpError(400, `An addition names at most ${ADDITION_FINDINGS} findings, each by its report row key`);
  if (!instruction.trim() && keys.length === 0)
    throw httpError(400, 'An addition names what to add, or a recommendation to meet');
  const { workflow, revision } = await operationBasis(models, id, 'extend');
  const { semantic, report } = await candidateReport({ models, id, revision, options, check });
  const rows = new Map(report.rows.map((row) => [row.key, row]));
  const selected = [...new Set(keys)].map((key) => {
    const row = rows.get(key);
    if (!row) throw httpError(409, `Revision ${revision} holds no finding ${key}: select it again`);
    if (!addableFinding(row)) throw httpError(400, `Finding ${key} is no recommendation an addition meets`);
    return row;
  });
  const findings = findingPaths(
    semantic.package,
    selected.map(({ key, gate, category, level, subject, message, definition }) => ({
      id: definition || subject,
      key,
      gate,
      category,
      level,
      message,
      ...(definition && { definition }),
    })),
  );
  const world = semantic.compiled ? await worldOf({ options }, semantic) : null;
  const { saga, reuse, sagas } = workflow.context ?? {};
  const request = {
    ...requestOf({ saga, reuse, sagas }),
    addition: { instruction: instruction.trim(), findings },
    ...(world && { world }),
  };
  const base = await migrate(semantic.package);
  return await startGeneration({ models, id, actor, prepared: { revision, base, request } });
}

/**
 * Accepts the proposal of a repair, an addition or a rework ({@link acceptProposal}) and validates the
 * revision it makes at once ({@link validateRevision}), with its procedural input: the moderator reads
 * the new revision validated.
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {string} params.id
 * @param {number} params.attempt
 * @param {string} params.actor
 * @param {import('../../../api/types.js').ApiRouterContext} params.options
 * @param {Function} [params.check]
 * @returns {Promise<Object>} The workflow view.
 * @throws {Error} 409 when the generation holds no proposal, or a newer revision makes it stale.
 * @memberof CyberiaSagaMetadataRun
 */
export async function acceptAndValidate({ models, id, attempt, actor, options, check }) {
  const { latest } = await acceptProposal({ models, id, attempt, actor });
  return await validateRevision({ models, id, actor, body: { revision: latest.revision }, options, check });
}

/** The findings of a proposal against those of the revision it read, by report row: resolved, remaining and new. */
function findingChanges(source, proposed) {
  const before = [...source.errors, ...source.warnings];
  const after = [...proposed.errors, ...proposed.warnings];
  const had = new Set(before.map(({ key }) => key));
  const has = new Set(after.map(({ key }) => key));
  return {
    resolved: before.filter(({ key }) => !has.has(key)),
    remaining: after.filter(({ key }) => had.has(key)),
    introduced: after.filter(({ key }) => !had.has(key)),
  };
}

/**
 * How a proposal meets what its request asked to clear: the findings of the revision it read that a
 * repair targets (by finding id) or an addition selects (by row key), and how many of them it resolves:
 * `all`, `some` or `none`, with the finding ids it resolves and keeps.
 */
function askedOutcome({ request }, source, changes) {
  const targets = new Set((request.repair ?? []).map(({ findingId }) => findingId));
  const keys = new Set((request.addition?.findings ?? []).map(({ key }) => key));
  const asked = [...source.errors, ...source.warnings].filter(
    ({ findingId, key }) => targets.has(findingId) || keys.has(key),
  );
  const cleared = new Set(changes.resolved.map(({ key }) => key));
  const resolved = asked.filter(({ key }) => cleared.has(key));
  return {
    asked: asked.length,
    resolved: resolved.length,
    status: resolved.length === 0 ? 'none' : resolved.length === asked.length ? 'all' : 'some',
    ids: {
      resolved: resolved.map(({ findingId }) => findingId),
      remaining: asked.filter(({ key }) => !cleared.has(key)).map(({ findingId }) => findingId),
    },
  };
}

/**
 * The review of the proposal of a repair, an addition or a rework, with no LLM: its changes from the
 * revision it read, the metadata gates on it as a validation reads them, its findings against those of
 * that revision, how it meets the findings its request asked to clear, and each finding the LLM could
 * not clear and conflict an addition names.
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {string} params.id
 * @param {number} params.attempt - The generation.
 * @param {import('../../../api/types.js').ApiRouterContext} params.options
 * @param {Function} [params.check] - The content check: the content CLI by default.
 * @returns {Promise<{attempt:number, operation:string, revision:number, changes:Object, ok:boolean,
 *   errors:Object[], warnings:Object[], findings:{resolved:Object[], remaining:Object[], introduced:Object[]},
 *   outcome:{asked:number, resolved:number, status:string}, unresolved:Object[], conflicts:Object[]}>}
 *   `changes` lists each changed JSON path of the package; `findings` holds the findings of the revision it
 *   read that the proposal clears or keeps, and the findings it adds; `outcome` how it meets the findings
 *   its request asked to clear; `unresolved` each one the LLM could not clear, with the reason.
 * @throws {Error} 409 when the generation holds no proposal.
 * @memberof CyberiaSagaMetadataRun
 */
export async function proposalReview({ models, id, attempt, options, check }) {
  const generation = await readGeneration(models, id, attempt);
  if (generation.status !== 'proposed') throw httpError(409, `Generation ${attempt} holds no proposal to review`);
  return await reviewOf({ models, id, generation, options, check });
}

/** The review of the package a generation holds against the revision it read ({@link proposalReview}). */
async function reviewOf({ models, id, generation, options, check }) {
  const pkg = generation.state.package;
  const drafts = await generationDrafts(models, id, generation);
  const { exclusions, validation, candidates } = await models.CyberiaSagaWorkflow.findById(id, {
    exclusions: 1,
    validation: 1,
    'candidates.revision': 1,
    'candidates.digest': 1,
  }).lean();
  const { semantic, report } = await semanticReport({
    models,
    id,
    semantic: await packageSemantic(
      { package: pkg, drafts, source: { kind: 'proposal', attempt: generation.attempt } },
      check,
    ),
    exclusions,
    options,
  });
  const proposed = gateFindings(semantic, report);
  const read = candidates.find(({ revision }) => revision === generation.newest);
  const stored = validation?.revision === generation.newest && validation.digest === read?.digest;
  const source =
    stored && [...validation.findings, ...validation.warnings].every(({ key, findingId }) => key && findingId)
      ? { errors: validation.findings, warnings: validation.warnings }
      : await metadataValidation({ models, id, revision: generation.newest, options, check });
  const findings = findingChanges(source, proposed);
  return {
    attempt: generation.attempt,
    operation: proposalOf(generation),
    revision: generation.newest,
    changes: await diffCandidate({ models, id, body: { package: pkg, revision: generation.newest } }),
    ...proposed,
    findings,
    outcome: askedOutcome(generation, source, findings),
    unresolved: generation.state.unresolved ?? [],
    conflicts: generation.state.conflicts ?? [],
  };
}

/** The status of a repair that changed paths, by how many of its findings it resolves. */
const REPAIR_STATUS = Object.freeze({ all: 'repaired', some: 'partially-repaired', none: 'failed' });

/**
 * How a repair that changed paths ends, checked with no LLM against the revision it read: the
 * REPAIR_OUTCOMES status by the findings it targets that it resolves, their ids, and the count of paths
 * it changed. The generation worker records it before the repair becomes a proposal.
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {string} params.id
 * @param {Object} params.generation - The repair, with its state.
 * @param {import('../../../api/types.js').ApiRouterContext} params.options
 * @param {Function} [params.check] - The content check: the content CLI by default.
 * @returns {Promise<{status:string, asked:number, resolved:string[], remaining:string[], changed:number, reason:string}>}
 * @memberof CyberiaSagaMetadataRun
 */
export async function assessRepair({ models, id, generation, options, check }) {
  const { outcome, changes, errors } = await reviewOf({ models, id, generation, options, check });
  const status = REPAIR_STATUS[outcome.status];
  return {
    status,
    asked: outcome.asked,
    resolved: outcome.ids.resolved,
    remaining: outcome.ids.remaining,
    changed: changes.total,
    reason:
      status === 'failed'
        ? `It changed ${plural(changes.total, 'path')} and resolved none of its ${plural(outcome.asked, 'finding')}`
        : `It resolves ${outcome.resolved} of its ${plural(outcome.asked, 'finding')}; the proposal keeps ${plural(errors.length, 'blocking finding')}`,
  };
}

/**
 * The validation of a revision, with its procedural input prepared first: when the only errors of its
 * metadata gates are items the content artifact defines, it binds them ({@link prepareInput}) and
 * validates again. A package with any other error prepares nothing.
 */
async function preparedValidation({ models, id, revision, options, check }) {
  const first = await metadataValidation({ models, id, revision, options, check });
  const errors = first.report.rows.filter(({ gate, level }) => level === 'error' && METADATA_GATES.includes(gate));
  if (!first.semantic.compiled || errors.length === 0 || errors.some(({ remedy }) => remedy !== 'prepare'))
    return { ...first, prepared: [] };
  const prepared = await prepareInput({ report: first.report, models: reportModels(options), options });
  if (prepared.length === 0) return { ...first, prepared };
  return { ...(await metadataValidation({ models, id, revision, options, check })), prepared };
}

/**
 * Validates the newest revision with no LLM ({@link metadataValidation}) and records the result, with
 * the count of findings a repair corrects ({@link repairsOf}), its procedural input
 * ({@link proceduralInput}) and the items it prepared ({@link preparedValidation}).
 * A valid revision becomes the approved revision: the procedural run works on it. An invalid one leaves
 * no approval. A validation never changes the package. Once the procedural run starts on the approved
 * revision, it is locked: a reset of the workflow is the one way to change it.
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {string} params.id
 * @param {string} params.actor
 * @param {{revision:number}} params.body - The newest revision, as the moderator saw it.
 * @param {import('../../../api/types.js').ApiRouterContext} params.options
 * @param {Function} [params.check]
 * @param {Date} [params.now]
 * @returns {Promise<Object>} The workflow view.
 * @throws {Error} 400 without a revision; 409 for a revision that is not the newest, a locked revision or
 *   a stale workflow, while the AI run works, or when a new revision arrived meanwhile.
 * @memberof CyberiaSagaMetadataRun
 */
export async function validateRevision({ models, id, actor, body = {}, options, check, now = new Date() }) {
  if (!Number.isInteger(body?.revision)) throw httpError(400, 'A validation names the newest revision');
  const workflow = await models.CyberiaSagaWorkflow.findById(id, {
    'candidates.revision': 1,
    'candidates.digest': 1,
    'metadataRun.status': 1,
    'proceduralRun.basis': 1,
    approval: 1,
    dependencies: 1,
    stale: 1,
  }).lean();
  if (!workflow) throw httpError(404, `Saga workflow ${id} not found`);
  assertOpen(workflow, 'metadata');
  const newest = workflow.candidates.at(-1);
  if (newest?.revision !== body.revision)
    throw httpError(409, `The newest candidate is revision ${newest?.revision}, not ${body.revision}: read it again`);
  if (AUTO_RUN_HOLDS.includes(workflow.metadataRun?.status))
    throw httpError(409, 'The AI run works on this saga: wait for it to end, then validate its revision');
  const { report, ok, errors, warnings, prepared } = await preparedValidation({
    models,
    id,
    revision: newest.revision,
    options,
    check,
  });
  const { revision, digest } = newest;
  const basis = validationBasis();
  const itemTypes = report.rows.filter(({ key }) => key.startsWith('item:')).map(({ itemType }) => itemType);
  const pools = await referencePools(proceduralModels(options), [...new Set(itemTypes.filter(Boolean))]);
  const readiness = proceduralInput(report, pools);
  const result = ok ? 'valid' : `${plural(errors.length, 'blocking finding')}`;
  const { matchedCount } = await models.CyberiaSagaWorkflow.updateOne(
    {
      _id: id,
      'candidates.revision': { $not: { $gt: revision } },
      $nor: [{ 'approval.revision': revision, 'dependencies.revision': revision }],
      stale: null,
    },
    {
      $set: {
        validation: {
          revision,
          digest,
          ok,
          findings: errors,
          warnings,
          repairs: repairsOf(report, { warnings: true }).length,
          readiness,
          prepared,
          ...basis,
          checkedAt: now,
        },
        approval: ok ? { revision, digest, by: actor, at: now } : null,
        dependencies: null,
      },
      $push: {
        history: {
          $each: [
            ...(prepared.length > 0
              ? [
                  historyEntry(
                    'candidate.prepared',
                    actor,
                    `revision ${revision}: ${plural(prepared.length, 'item')} bound from the content artifact: ${prepared.map(({ itemId }) => itemId).join(', ')}`,
                    now,
                  ),
                ]
              : []),
            historyEntry(
              'candidate.validated',
              actor,
              `revision ${revision}: ${result}, ${plural(warnings.length, 'warning')}`,
              now,
            ),
            ...(ok ? [historyEntry('candidate.approved', actor, `revision ${revision} ${digest}`, now)] : []),
          ],
        },
      },
    },
  );
  if (matchedCount === 0) throw httpError(409, 'The workflow changed meanwhile: read it again');
  return await readWorkflow(models, id);
}
