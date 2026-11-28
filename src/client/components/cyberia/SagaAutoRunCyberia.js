/**
 * The run panels of the Saga Engine: the initial generation (Generate Saga), the procedural run, the world
 * topology run and the publication of a workflow, each on the run panel of the Studio. The generation panel
 * shows the progress of a run Metadata review starts, with each LLM request of its generations and
 * repairs, and leads to the validation of its revision; the procedural
 * panel shows the item renders, fallback renders and map populations it delegated and the provider of
 * each quest and action; the topology panel shows what it proposed for each world and universe and
 * leads to the topology review; the publication panel shows each operation it wrote, the stable saga
 * and the reload it asked, with no control of its own: the Publication card starts and resumes it
 * (`SagaPublicationCyberia.js`). The runtime of the game servers is its own panel
 * (`SagaRuntimeCyberia.js`). The server decides every step and every outcome; these panels show them
 * and send the moderator's requests.
 *
 * @module src/client/components/cyberia/SagaAutoRunCyberia.js
 */
import { NotificationManager } from '../core/NotificationManager.js';
import { escapeHtml } from '../core/VanillaJs.js';
import { AutoRunPanel } from './AutoRunCyberia.js';
import { READINESS_LEVEL_LABELS } from './ProceduralAutoRunCyberia.js';
import { RENDER_STRATEGIES, SAGA_FAILURE_CATEGORIES } from './SharedDefaultsCyberia.js';
import { usageText } from './SagaActivityCyberia.js';
import { CyberiaSagaWorkflowService as Workflow } from '../../services/cyberia-saga-workflow/CyberiaSagaWorkflowService.js';

const element = (tag, className = '', text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const notify = (text, status = 'error') => NotificationManager.Push({ html: escapeHtml(text), status });
const list = (values) => (values.length > 0 ? values.join(', ') : 'none');
const count = (n, noun, plural = `${noun}s`) => `${n} ${n === 1 ? noun : plural}`;
const seconds = (from, to = Date.now()) => Math.max(0, Math.round((new Date(to) - new Date(from)) / 1000));

/** The look of the panels: the Studio form classes and the tones of a run. */
const UI = Object.freeze({
  element,
  badge: ([label, tone]) => element('span', `studio-form-chip saga-auto-state-${tone}`, label),
  button: (icon, label, onclick, { primary = false, title = '' } = {}) => {
    const control = element('button', `studio-form-button${primary ? ' saga-auto-primary' : ''}`, ` ${label}`);
    control.type = 'button';
    const mark = element('i', icon);
    mark.setAttribute('aria-hidden', 'true');
    control.prepend(mark);
    control.title = title || label;
    control.onclick = onclick;
    return control;
  },
  notify,
  refusal: (response) => notify(response.message, response.code === 409 ? 'warning' : 'error'),
  denied: () => notify('Permission denied. The Saga Engine needs a moderator.'),
  stamp: (date) => (date ? new Date(date).toLocaleString() : '—'),
  muted: 'saga-auto-muted',
  good: 'saga-auto-good',
  bad: 'saga-auto-bad',
  chip: 'studio-form-chip',
  toolbar: 'studio-form-row',
  cardHead: 'saga-auto-card-head',
});

/** The name of each event of the four runs. */
const EVENTS = Object.freeze({
  'run.started': 'Run started',
  'plan.completed': 'Plan ready',
  'run.replanned': 'Planned again',
  'run.waiting_for_human': 'Needs human decision',
  'run.paused': 'Paused',
  'run.resumed': 'Resumed',
  'run.stopped': 'Stopped',
  'run.outdated': 'Outdated',
  'run.failed': 'Failed',
  'run.ended': 'Run ended',
  'migration.checked': 'Schema current',
  'migration.applied': 'Schema migrated',
  'composition.checked': 'Compositions checked',
  'composition.repaired': 'Composition repaired',
  'generation.started': 'Generation started',
  'generation.retried': 'Generation resumed',
  'generation.waiting': 'Waits for a generation',
  'generation.completed': 'Generation completed',
  'generation.rejected': 'Generation rejected',
  'llm.sent': 'LLM request sent',
  'llm.answered': 'LLM response received',
  'llm.retry': 'LLM request retried',
  'llm.failed': 'LLM request failed',
  'check.completed': 'Content rules checked',
  'validation.completed': 'Readiness checked',
  'readiness.ready': 'Candidate ready',
  'readiness.blocked': 'Candidate blocked',
  'render.started': 'Render generation started',
  'render.approved': 'Genesis Template render approved',
  'render.fallback': 'Fallback render drawn',
  'render.stale': 'Render lost from the content store',
  'world.listed': 'World listed',
  'renders.ready': 'Renders ready',
  'population.outdated': 'Outdated population',
  'population.created': 'Map population created',
  'map.population_started': 'Map population started',
  'map.population_ended': 'Map population ended',
  'map.waiting': 'Map waits',
  'map.ready': 'Map ready',
  'providers.planned': 'Providers planned',
  'providers.linked': 'Providers linked',
  'renders.promoted': 'Renders bound',
  'population.rebased': 'Map draft follows the import',
  'population.publishing': 'Map publishing',
  'population.retried': 'Map publication retried',
  'population.published': 'Map published',
  'saga.published': 'Saga published',
  'topology.proposed': 'Topology proposed',
  'topology.generated': 'Topology candidate made',
  'topology.kept': 'Topology candidate kept',
  'topology.applied': 'Topology applied',
  'content.verified': 'Published content verified',
  'content.unrendered': 'Item resolves to no render',
  'saga.stable': 'Saga stable',
  'reload.requested': 'Reload requested',
  'runtime.recorded': 'Runtime recorded',
});

/** Why a provider cell is the one a quest or an action takes. */
const PROVIDER_SOURCE = Object.freeze({
  kept: 'kept from the stored document',
  single: 'the one provider cell',
  recommended: 'recommended: confirm it in the final review',
});

const cellText = ({ mapCode, cellX, cellY }) => `${mapCode} (${cellX}, ${cellY})`;

/** The decision of a map step, as the timeline names it. */
const DECISION = Object.freeze({
  populate: 'Procedural Engine populates it',
  reuse: 'Placements and renders reused',
});

/** The LLM request of a generator step, as one line: what it works on and how long it took. */
const callLine = (stage, { purpose, targets, sentAt, respondedAt }) =>
  `${stage}: ${purpose}${targets.length > 0 ? ` (${targets.join(', ')})` : ''} · ${respondedAt ? `answered in ${seconds(sentAt, respondedAt)} s` : `waiting ${seconds(sentAt)} s`}`;

/** What a metadata step read and wrote, as short lines. */
function metadataLines(step, line) {
  const output = step.output ?? {};
  switch (step.kind) {
    case 'audit':
      if (!output.revision) return;
      line(
        `Revision ${output.revision} · ${count(output.definitions, 'definition')} · ${count(output.references, 'foundation reference')} · schema ${output.schemaVersion ?? '—'} · content ${output.contentVersion || '—'}`,
      );
      if (output.findings.length > 0)
        line(
          `Content findings: ${output.findings.length} · cleared by the migration ${output.findings.filter(({ remedy }) => remedy === 'migration').length}`,
        );
      if (output.coverage) {
        line(
          `Objectives used: ${list(output.coverage.objectives.covered)} · missing: ${list(output.coverage.objectives.missing)}`,
        );
        line(
          `Capabilities offered: ${list(output.coverage.capabilities.covered)} · missing: ${list(output.coverage.capabilities.missing)}`,
        );
        line(`No reachable source gives: ${list(output.coverage.unobtainable)}`);
      }
      if (output.compositions?.length)
        line(
          `Map compositions: ${output.compositions.map(({ mapCode, status, problems }) => (status === 'passes' ? `${mapCode} passes` : `${mapCode} ${count(problems, 'problem')}`)).join(' · ')}`,
        );
      if (output.repairs?.length)
        line(`To repair: ${output.repairs.map(({ target, problem }) => `${target} (${problem})`).join('; ')}`);
      if (output.world)
        line(
          `World ${output.world.code} · economy ${output.world.economyCode.stored ?? 'none'}${output.world.economyCode.next !== output.world.economyCode.stored ? ` → ${output.world.economyCode.next}` : ''} · drafts: ${list(output.world.drafts)}`,
        );
      return;
    case 'migrate':
      if (output.changes === 0) line(`Revision ${output.revision} is in the current schema`);
      else if (output.revision)
        line(
          `Revision ${output.from} → ${output.revision}: ${output.added} added · ${output.changed} changed · ${output.removed} removed`,
        );
      return;
    case 'compose':
      if (output.repaired?.length)
        line(
          `Revision ${output.from} → ${output.revision}: adds ${output.repaired.map(({ entity, mapCode }) => `${entity} to ${mapCode}`).join(', ')}`,
        );
      else if (output.revision) line(`No map of revision ${output.revision} has a safe composition repair`);
      return;
    case 'generate':
      if (output.generations?.length)
        line(
          `Generations: ${output.generations.map(({ attempt, outcome, candidate, base }) => (outcome === 'candidate' ? `${attempt} → ${candidate === base ? 'no change' : `revision ${candidate}`}` : `${attempt} ${outcome || 'runs'}`)).join(', ')} · the run works on revision ${output.base}`,
        );
      if (output.waiting && step.status === 'running')
        line(`Waiting for response · ${callLine(output.waiting.stage, output.waiting)}`);
      if (output.stalled) line('No progress: the last generation closed no gap');
      if (usageText(output.usage)) line(usageText(output.usage));
      return;
    case 'check':
      if (output.revision) line(`Revision ${output.revision}: ${count(output.findings, 'content finding')}`);
      return;
    case 'validate':
      if (output.summary)
        line(
          `${output.summary.dimensions.filter(({ met }) => met).length} of ${count(output.summary.dimensions.length, 'metadata gate')} met · ${output.summary.pending} rows wait for the publication`,
        );
  }
}

/** What a procedural step read and wrote, as short lines. */
function proceduralLines(step, line) {
  const output = step.output ?? {};
  switch (step.kind) {
    case 'preflight':
      if (output.revision)
        line(
          `Approved revision ${output.revision} · ${count(output.maps.length, 'map')} · ${count(output.renders.length, 'item')} without a render no map places`,
        );
      if (output.drafts)
        line(`Drafts the publication stores: maps ${list(output.drafts.maps)} · items ${list(output.drafts.items)}`);
      return;
    case 'renders':
      for (const { itemId, state, source, detail } of output.items ?? [])
        line(
          state === 'fallback'
            ? `${itemId}: ${detail} · a quality warning: the publication binds it`
            : `${itemId}: ${[RENDER_STRATEGIES[source], state, detail].filter(Boolean).join(' · ')}`,
        );
      return;
    case 'providers':
      for (const { kind, code, skin, chosen, source, candidates, detail } of output.links ?? [])
        line(
          chosen
            ? `${kind} ${code}: ${skin} at ${cellText(chosen)} · ${PROVIDER_SOURCE[source]}${candidates.length > 1 ? ` of ${candidates.length} cells` : ''}`
            : `${kind} ${code}: ${detail}`,
        );
      if (output.dialogues)
        line(
          `${count(output.dialogues.filter(({ outcome }) => ['assigned', 'kept'].includes(outcome)).length, 'dialogue link')} of ${output.dialogues.length}`,
        );
      return;
    case 'visual':
      if (output.target?.kind === 'live') line(output.label);
      if (output.document)
        line(
          output.document.state === 'new'
            ? `New map document: its population drafts it at revision ${output.document.revision}, and the publication creates it`
            : `Map document: its population drafts it from revision ${output.document.revision}`,
        );
      if (output.populationId)
        line(
          `Map population ${output.populationId}${output.runId ? ` · run ${output.runId.slice(0, 8)}` : ''}${output.label ? ` · ${output.label}` : ''}`,
        );
      if (output.levels) line(SagaAutoRun.levelsText(output.levels));
      if (output.integrity) line(SagaAutoRun.integrityText(output.integrity));
      if (output.reconciliation) line(SagaAutoRun.reconciliationText(output.reconciliation));
      if (output.owners?.length > 0 && output.reconciliation?.structural)
        line(`Shared with ${list(output.owners)}: confirm its structural changes in the final review`);
      return;
    case 'validate':
      if (output.procedural) line(output.procedural.label);
      return;
    case 'readiness':
      if (output.readiness) line(output.readiness.label);
  }
}

/** What a topology step proposed, as short lines. */
function topologyLines(step, line) {
  const output = step.output ?? {};
  switch (step.kind) {
    case 'preflight':
      if (output.world)
        line(
          `World ${output.world} · ${count(output.instances.length, 'world')} in scope · maps ${list(output.maps.map(({ code, state }) => `${code} (${state})`))}${output.related.length > 0 ? ` · related worlds ${list(output.related)}` : ''}`,
        );
      return;
    case 'instance':
      if (output.code)
        line(
          `${output.baseRevision === null ? 'New world' : `From revision ${output.baseRevision}`} · ${output.change}`,
        );
      for (const { message } of output.decisions ?? []) line(message);
      return;
    case 'universe':
      for (const { code, baseRevision, change } of output.entries ?? [])
        line(`${baseRevision === null ? 'New universe' : 'Universe'} ${code}: ${change}`);
      for (const { message } of output.decisions ?? []) line(message);
      return;
    case 'validate':
      if (output.checks)
        line(`Candidate revision ${output.revision}${output.kept ? ' (kept)' : ''} · ${output.checks.label}`);
  }
}

/** What a publication step wrote, as short lines. */
function publicationLines(step, line) {
  const output = step.output ?? {};
  switch (step.kind) {
    case 'preflight':
      if (output.import)
        line(
          `Revision ${output.revision} · saga record ${output.import.saga.status} · world ${output.import.targetInstance.code}${output.import.targetInstance.created ? ' (new)' : ''} · ${count(output.populations.length, 'map population')} · ${count(output.renders.length, 'render')} · ${count(output.fallbacks.length, 'fallback render')} · ${count(output.providers.length, 'provider')}`,
        );
      if (output.shared?.length > 0) line(`Structural changes confirmed on shared maps ${list(output.shared)}`);
      if (output.listing?.length > 0) line(`Lists world ${list(output.listing)} once a ready game server runs it`);
      if (output.topology)
        line(
          `Topology candidate ${output.topology.revision} · ${count(output.topology.instances.length, 'world')} · ${count(output.topology.universes.length, 'universe')}`,
        );
      if (output.impact)
        line(
          `Game servers to reload: ${count(output.impact.servers.length, 'live process', 'live processes')} of ${list(output.impact.runtime)}`,
        );
      return;
    case 'renders':
      if (output.promoted)
        line(
          `${count(output.promoted.length, 'render')} bound${output.failed.length ? ` · ${output.failed.length} failed` : ''}`,
        );
      return;
    case 'providers':
      if (output.counts)
        line(`${count(output.counts.assigned, 'link')} written · ${count(output.counts.kept, 'link')} kept`);
      if (output.changed)
        line(`Changed since the final review: ${output.changed.map((cell) => `${cell.kind} ${cell.code}`).join(', ')}`);
      return;
    case 'populations':
      if (output.status) line(`Map population ${output.populationId}: ${output.status}`);
      return;
    case 'audio':
      if (output.seeded)
        line(
          `Default audio seeded on ${list(output.seeded)} · kept on ${list(output.kept)} · imported from the records: ${list(output.imported ?? [])}`,
        );
      return;
    case 'saga':
      if (output.saga)
        line(
          `Saga ${output.saga.status} · world ${output.world.code}${output.targetInstance.created ? ' (new)' : ''} · revision ${output.world.from ?? 'none'} → ${output.world.to}`,
        );
      return;
    case 'instances':
    case 'universes':
      for (const { code, from, to } of output.written ?? []) line(`${code}: revision ${from ?? 'new'} → ${to}`);
      for (const { code } of output.kept ?? []) line(`${code}: holds the approved topology already`);
      return;
    case 'verify':
      if (output.topology?.length > 0) line(`Changed after the approval: ${list(output.topology)}`);
      if (output.unrendered?.length > 0) line(`No usable render: ${list(output.unrendered)}`);
      if (output.items !== undefined) line(`Live topology holds · ${count(output.items, 'drawn item')} rendered`);
      return;
    case 'listing':
      if (output.listed) line(`Listed: ${list(output.listed)} · listed already: ${list(output.kept)}`);
      return;
    case 'stable':
      if (output.stable) line(`Stable revision ${output.stable.revision} · ${output.status}`);
      return;
    case 'reload':
      if (output.worlds)
        line(
          `Runtime ${output.status} · worlds ${list(output.worlds)}${output.unplanned?.length ? ` · beyond the plan: ${list(output.unplanned)}` : ''} · ${count(output.requested.length, 'reload request')}`,
        );
  }
}

/** The operations of a publication that write to the database or the game servers. */
const WRITES = Object.freeze([
  'saga',
  'renders',
  'populations',
  'providers',
  'instances',
  'universes',
  'listing',
  'stable',
  'reload',
]);

/**
 * The badge and the line of a publication that stopped before its end: partially completed once an
 * operation wrote, else failed.
 */
function publicationActivity(run) {
  if (!['waiting_for_human', 'failed', 'cancelled'].includes(run.status)) return null;
  const written = run.steps.filter(({ kind, status }) => WRITES.includes(kind) && status === 'done');
  const left = run.steps.filter(({ kind, status }) => WRITES.includes(kind) && status !== 'done');
  if (written.length > 0)
    return {
      state: ['Publication partially completed', 'bad'],
      label: `Done: ${written.map(({ title }) => title).join(', ')} · left: ${left.map(({ title }) => title).join(', ')}. ${run.status === 'waiting_for_human' ? 'Resume to continue' : 'Publish again to finish the rest'}`,
    };
  return run.status === 'failed'
    ? { state: ['Publication failed', 'bad'], label: run.error?.message ?? 'Nothing was written' }
    : null;
}

/** The badge and the line of a generation that waits on an LLM request: what the request composes first. */
function requestActivity(run) {
  const waiting = run.steps.find(({ kind, status }) => kind === 'generate' && status === 'running')?.output?.waiting;
  if (!waiting) return null;
  const heartbeat = waiting.heartbeatAt ? ` · worker seen ${seconds(waiting.heartbeatAt)} s ago` : '';
  return {
    state: ['Waiting for response', 'pending'],
    label: `Now: ${waiting.purpose} · waiting ${seconds(waiting.sentAt)} s · try ${waiting.try}${heartbeat}`,
  };
}

class SagaAutoRun {
  /** What the host gives the panels: the workflow, the moderator flag, the refresh, the tab opener and the approval. */
  static deps = null;

  static style = css`
    .saga-auto-run .saga-auto-muted {
      opacity: 0.75;
    }
    .saga-auto-run .saga-auto-good {
      color: var(--studio-positive, #2e9d57);
    }
    .saga-auto-run .saga-auto-bad {
      color: var(--studio-accent-warm, #e53935);
    }
    .saga-auto-run .saga-auto-card-head {
      font-weight: bold;
      margin-bottom: 4px;
    }
    .saga-auto-run .saga-auto-primary {
      border-color: var(--studio-accent, #8888);
      font-weight: bold;
    }
    .saga-auto-run .saga-auto-state-good {
      background: var(--studio-positive, #2e9d57);
      color: #fff;
    }
    .saga-auto-run .saga-auto-state-bad {
      background: var(--studio-accent-warm, #e53935);
      color: #fff;
    }
    .saga-auto-run .studio-form-row {
      margin: 6px 0;
    }
    .saga-auto-run .saga-auto-composition-list {
      display: grid;
      gap: 8px;
      margin: 6px 0;
      padding: 0;
      list-style: none;
    }
    .saga-auto-run .saga-auto-composition-list > li {
      overflow-wrap: anywhere;
    }
    .saga-auto-run .saga-auto-composition-list p {
      margin: 2px 0;
    }
  `;

  /** The requests of a run, bound to its kind. */
  static requests(run) {
    return {
      start: (id, body) => Workflow.startRun({ id, run, ...body }),
      pause: (id) => Workflow.pauseRun({ id, run }),
      resume: (id, skip) => Workflow.resumeRun({ id, run, skip }),
      stop: (id) => Workflow.stopRun({ id, run }),
      events: (id, afterSequence) => Workflow.getRunEvents({ id, run, afterSequence }),
    };
  }

  static panels = {
    metadata: new AutoRunPanel({
      prefix: 'saga-metadata',
      ui: UI,
      categories: SAGA_FAILURE_CATEGORIES,
      starts: false,
      text: {
        title: 'Generation progress',
        start: 'Generate Saga',
        restart: 'Generate Saga',
        startTitle: 'Metadata review starts Generate Saga.',
        intro: '',
        idle: 'Not started.',
        planning: 'Reads the revision: the content rules, the foundation references, the schema and the coverage',
        notices: {
          closed: '',
          active:
            'Generate Saga works on this saga. A revision you save meanwhile makes it plan again from yours: a package it makes never replaces yours.',
          paused: 'Paused. Edit what you need, then resume: the generation reads your changes first.',
        },
        confirm: {
          stop: 'Stop Generate Saga? Its generation that still runs stops. Every revision and record stays.',
        },
        done: { start: '' },
      },
      phases: [
        ['audit', 'Metadata audit'],
        ['migrate', 'Schema migration'],
        ['compose', 'Composition repair'],
        ['generate', 'Generation and repair'],
        ['check', 'Content rules'],
        ['validate', 'Metadata readiness'],
      ],
      events: EVENTS,
      decisionOf: () => '',
      outputLines: metadataLines,
      summaryCard: (run) => SagaAutoRun.metadataCard(run),
      activity: requestActivity,
      requests: SagaAutoRun.requests('metadata'),
      inspect: (step) => SagaAutoRun.deps.inspect(step, 'metadata'),
    }),
    procedural: new AutoRunPanel({
      prefix: 'saga-procedural',
      ui: UI,
      categories: SAGA_FAILURE_CATEGORIES,
      text: {
        title: 'Procedural Auto Run',
        start: 'Start Procedural Auto Run',
        restart: 'Run again',
        startTitle:
          'Give the approved revision its renders, map populations and providers through the Procedural Engine.',
        intro:
          'The run works on the approved revision only and never changes its semantics. The maps, items and entity-type defaults the database lacks reach the Procedural Engine as drafts, so nothing runs for players before the publication. It gives each item no map places its minimum render with no LLM and no approval: its existing artwork, else a Genesis Template render it approves, else a mutation of a live definition of its item type, else a primitive fallback. It populates each map through the Procedural Engine, then places the provider of each quest and action on the final placements. It ends Ready only when every population passes its checks, every render has a valid candidate and every quest and action has a provider. You review all of it in the final review.',
        idle: 'Not started.',
        planning: 'Reads the approved revision, its maps, the renders it lacks and its providers',
        notices: {
          closed:
            'Validate the newest revision in Metadata review first: the procedural run works on the approved revision.',
          active:
            'The run works on the approved revision. A new revision ends it: validate the new one, then run it again.',
          paused: 'Paused. Finish what you need in the Procedural Engine, then resume.',
        },
        confirm: {
          start:
            'The run hands the maps, items and defaults of the approved revision the database lacks to the Procedural Engine as drafts, draws the renders no map places, populates each map of the saga and proposes the provider of each quest and action. It writes nothing players see: only the publication does.',
          stop: 'Stop the Procedural Auto Run? Every map population and item generation stays in the Procedural Engine.',
        },
        done: { start: 'The Procedural Auto Run starts.' },
      },
      phases: [
        ['preflight', 'Preflight'],
        ['renders', 'Item renders'],
        ['visual', 'Map populations'],
        ['providers', 'Quest and action providers'],
        ['validate', 'Procedural readiness'],
        ['readiness', 'Candidate readiness'],
      ],
      events: EVENTS,
      decisionOf: ({ decision }) => DECISION[decision] ?? '',
      outputLines: proceduralLines,
      summaryCard: (run) => SagaAutoRun.proceduralCard(run),
      requests: SagaAutoRun.requests('procedural'),
      inspect: (step) => SagaAutoRun.deps.inspect(step, 'procedural'),
    }),
    topology: new AutoRunPanel({
      prefix: 'saga-topology',
      ui: UI,
      categories: SAGA_FAILURE_CATEGORIES,
      text: {
        title: 'World Topology Auto Run',
        start: 'Start World Topology Auto Run',
        restart: 'Run again',
        startTitle: 'Propose the worlds and universes of the approved revision from the maps its procedural run made.',
        intro:
          'The run reconciles the topology of the world of the saga, of each world that owns one of its maps, and of its universe: the maps each world lists, the portals between them, the layout cells, the spawn, the universe it joins and its links. It starts from the live worlds and universes with every edit the candidate holds, and adds only what the saga needs, with no LLM: a map players cannot reach gets an exit of a reached map (a free portal entity, else a portal no route needs, else a route the new map continues) and the Portal Connector rings it from there, the same way for the same maps; new nodes take the first free layout cell; the world stays in the live universe that holds it, else joins the universe you chose, else the one its related worlds share, else one of its own with no link; every valid portal, cell and link stays. It ends ready for one approval, or blocked with the exact reason. It writes the topology candidate only: no live world or universe changes before the publication.',
        idle: 'Not started.',
        planning: 'Reads the approved revision, the maps of its procedural run and the live worlds and universes',
        notices: {
          closed:
            'Run the Procedural Auto Run of the approved revision until it ends Ready: the topology run reads its maps.',
          active: 'The run proposes the topology. A new approval or procedural run ends it.',
          paused: 'Paused. Resume to continue from the next proposal.',
        },
        confirm: {
          start:
            'The run reconciles the worlds and universes of the approved revision and writes them as the topology candidate. It keeps every edit the candidate holds and adds only what the saga still needs. No live world or universe changes.',
          stop: 'Stop the World Topology Auto Run? The topology candidate stays as it is.',
        },
        done: { start: 'The World Topology Auto Run starts.' },
      },
      phases: [
        ['preflight', 'Preflight'],
        ['instance', 'Worlds'],
        ['universe', 'Universes'],
        ['validate', 'Topology candidate'],
      ],
      events: EVENTS,
      decisionOf: () => '',
      outputLines: topologyLines,
      summaryCard: (run) => SagaAutoRun.topologyCard(run),
      requests: SagaAutoRun.requests('topology'),
      inspect: (step) => SagaAutoRun.deps.inspect(step, 'topology'),
    }),
    publication: new AutoRunPanel({
      prefix: 'saga-publication',
      ui: UI,
      categories: SAGA_FAILURE_CATEGORIES,
      controls: false,
      text: {
        title: 'Publication operations',
        start: 'Publish to Live Database',
        restart: 'Publish to Live Database',
        startTitle: 'Write the approved Final Review to the live database this host serves.',
        intro: '',
        idle: 'Not published.',
        planning: 'Checks the Final Review approval and what each operation writes',
        notices: { closed: '', active: '', paused: '' },
        confirm: { start: '', stop: '' },
        done: { start: '' },
      },
      phases: [
        ['preflight', 'Preflight'],
        ['saga', 'Saga documents'],
        ['renders', 'Item renders'],
        ['populations', 'Map populations'],
        ['providers', 'Providers and dialogues'],
        ['audio', 'Map audio'],
        ['instances', 'World topology'],
        ['universes', 'Universe topology'],
        ['verify', 'Content verification'],
        ['listing', 'World listing'],
        ['stable', 'Stable saga'],
        ['reload', 'Game server reload'],
      ],
      events: EVENTS,
      decisionOf: () => '',
      outputLines: publicationLines,
      summaryCard: (run) => SagaAutoRun.publicationCard(run),
      activity: publicationActivity,
      requests: SagaAutoRun.requests('publication'),
      inspect: (step) => SagaAutoRun.deps.inspect(step, 'publication'),
    }),
  };

  /**
   * Shows a run of a workflow in a slot: mounts its panel for a new workflow, then updates it.
   * @param {'metadata'|'procedural'|'topology'|'publication'} kind
   * @param {HTMLElement|null} slot
   * @param {Object} deps
   * @param {Object} deps.workflow - The workflow view.
   * @param {boolean} deps.canMutate
   * @param {()=>Promise<void>} deps.refresh - Reads the workflow again.
   * @param {(step:Object, run:string)=>Promise<void>} deps.inspect - Opens what a step of a run works on.
   * @param {(tab:string)=>void} deps.select - Opens a tab of the Saga Engine.
   * @param {(definition:string)=>void} deps.openDefinition - Opens a definition in the package editor.
   */
  static update(kind, slot, deps) {
    if (!slot) return;
    const { workflow } = deps;
    const panel = SagaAutoRun.panels[kind];
    const fresh = panel.view?.subject !== workflow._id || !panel.view.root.isConnected;
    SagaAutoRun.deps = deps;
    const procedural = workflow.proceduralRun;
    const revision = workflow.approval?.revision;
    const proceduralReady =
      workflow.approved &&
      procedural?.status === 'ready_for_review' &&
      procedural.summary?.outcome === 'ready' &&
      procedural.basis.revision === revision;
    const sources = Boolean(workflow.capabilities?.sources);
    const empty = workflow.latest?.definitions === 0;
    // The stage a run feeds: an approved stage, or a stale workflow, takes no new run.
    const lock = workflow.locks?.[{ metadata: 'metadata', procedural: 'procedural', topology: 'topology' }[kind]] ?? '';
    const stale = workflow.stale ? workflow.next : '';
    const open = {
      metadata: sources && empty,
      procedural: workflow.approved,
      topology: proceduralReady,
      publication: workflow.finalReviewApproved,
    }[kind];
    panel.update(slot, {
      subject: workflow._id,
      run: workflow[`${kind}Run`],
      open: open && !lock && !stale,
      canMutate: deps.canMutate,
      refresh: deps.refresh,
      ...((lock || stale) && { closed: lock || stale }),
      request: { revision: kind === 'metadata' ? workflow.latest?.revision : revision },
    });
    if (fresh) {
      panel.view.root.classList.add('saga-auto-run');
      const style = element('style');
      style.textContent = SagaAutoRun.style;
      panel.view.root.prepend(style);
    }
  }

  /**
   * One line of what a map population reconciled: the grid, then each count that is not zero.
   * @param {Object} reconciliation - The reconciliation of the population run.
   * @returns {string}
   */
  static reconciliationText({ grid, reused, rebound, relocated, replaced, removed, created, excess, overlaps }) {
    const { from, to } = grid;
    return [
      from.gridX === to.gridX && from.gridY === to.gridY
        ? `Grid ${to.gridX} × ${to.gridY}`
        : `Grid ${from.gridX} × ${from.gridY} → ${to.gridX} × ${to.gridY}`,
      `${count(reused, 'placement')} reused`,
      ...[
        [rebound, 'rebound'],
        [relocated, 'relocated'],
        [replaced, 'replaced'],
        [removed, 'removed'],
      ]
        .filter(([n]) => n > 0)
        .map(([n, verb]) => `${n} ${verb}`),
      count(created, 'new entity', 'new entities'),
      ...(excess > 0 ? [`${excess} extra kept`] : []),
      ...(overlaps.resolved > 0 ? [`${count(overlaps.resolved, 'overlap')} repaired`] : []),
      ...(overlaps.visual > 0 ? [`${count(overlaps.visual, 'visual overlap')} allowed`] : []),
    ].join(' · ');
  }

  /**
   * One line of the placement checks of a map: its placements, the checks that fail, the overlaps that
   * only draw and its portals.
   * @param {Object} integrity - The integrity of the map: a live map, or the validation of a draft.
   * @returns {string}
   */
  static integrityText({ placements, blockers, overlaps, portals }) {
    return [
      count(placements, 'placement'),
      blockers > 0 ? `${count(blockers, 'placement check')} fail` : 'placement checks pass',
      ...(overlaps.visual > 0 ? [`${count(overlaps.visual, 'visual overlap')} allowed`] : []),
      `${portals.placed} portals, at least ${portals.minimum}`,
    ].join(' · ');
  }

  /**
   * One line of the readiness levels of a map population, each by its name: met or not met.
   * @param {Array<{id:string, met:boolean}>} levels
   * @returns {string}
   */
  static levelsText(levels) {
    return levels
      .filter(({ id }) => !['checks', 'review', 'production'].includes(id))
      .map(({ id, met }) => `${READINESS_LEVEL_LABELS[id]}: ${met ? 'met' : 'not met'}`)
      .join(' · ');
  }

  /** Whether the server still works on a run. */
  static working(run) {
    return AutoRunPanel.working(run);
  }

  /** The buttons of a summary card. */
  static actions(...buttons) {
    const row = element('div', 'studio-form-row');
    row.append(...buttons.filter(Boolean));
    return row;
  }

  /**
   * The composition of each map of the revision against the population contract: its status, how many
   * entities of each type it asks for, the repairs the run made, each problem with what fixes it, and
   * its definition in the package editor.
   */
  static compositionList(compositions) {
    const { openDefinition } = SagaAutoRun.deps;
    const section = element('section', 'saga-auto-compositions');
    section.setAttribute('aria-label', 'Map compositions');
    const entries = element('ul', 'saga-auto-composition-list');
    for (const { mapCode, status, roles, problems, repaired = [] } of compositions) {
      const item = element('li');
      const head = element('div');
      head.append(
        element('strong', '', `Map ${mapCode}`),
        document.createTextNode(' '),
        UI.badge(status === 'passes' ? ['Passes', 'good'] : ['Blocked', 'bad']),
      );
      item.append(
        head,
        element(
          'p',
          UI.muted,
          Object.entries(roles)
            .map(([entityType, wanted]) => `${wanted} ${entityType}`)
            .join(' · ') || 'The composition asks for no entity',
        ),
        ...repaired.map(({ entity }) => element('p', UI.good, `Repaired: ${entity} joined the composition`)),
        ...problems.map(({ message }) => element('p', UI.bad, message)),
      );
      if (problems.length > 0)
        item.append(
          UI.button('fa-solid fa-file-code', 'Open the map definition', () => openDefinition(`map.${mapCode}`), {
            title: `Open map.${mapCode} in the package editor`,
          }),
        );
      entries.append(item);
    }
    section.append(element('div', UI.cardHead, 'Map compositions'), entries);
    return section;
  }

  /**
   * The metadata readiness an AI run ended with: each metadata gate, the decisions, blockers and
   * warnings, the composition of each map, the coverage and the rows that wait for the publication.
   */
  static metadataCard(run) {
    const { workflow, select } = SagaAutoRun.deps;
    const { outcome, label, revision, dimensions, decisions, blockers, warnings, coverage, pending, compositions } =
      run.summary;
    const card = SagaAutoRun.panels.metadata.checklistCard({
      label: outcome === 'ready' ? label : `${label} · revision ${revision}`,
      attention: outcome !== 'ready',
      aria: 'Metadata readiness',
      entries: dimensions.map(({ label: name, met, errors, warnings: warned }) => ({
        name,
        met,
        warned: warned > 0,
        detail: errors > 0 || warned > 0 ? `${count(errors, 'blocker')} · ${count(warned, 'warning')}` : '',
      })),
      lists: [
        ['Decisions for you', decisions, true],
        ['Blockers', blockers, decisions.length === 0],
        ['Warnings', warnings, false],
      ],
    });
    if (compositions?.length) card.append(SagaAutoRun.compositionList(compositions));
    if (coverage)
      card.append(
        element(
          'p',
          '',
          `Quest objectives used: ${list(coverage.objectives.covered)} · missing: ${list(coverage.objectives.missing)}`,
        ),
        element(
          'p',
          '',
          `Action capabilities offered: ${list(coverage.capabilities.covered)} · missing: ${list(coverage.capabilities.missing)}`,
        ),
      );
    if (pending > 0)
      card.append(
        element(
          'p',
          UI.muted,
          `Valid candidate — pending publication: ${count(pending, 'row')} of the report wait for the publication, never for a fix.`,
        ),
      );
    const drafts = workflow.latest?.revision === revision ? (workflow.drafts ?? []) : [];
    if (drafts.length > 0)
      card.append(
        element(
          'p',
          '',
          `World drafts: ${list(drafts.map(({ domain, code }) => `${domain} ${code}`))}. Review each one before you validate the revision.`,
        ),
      );
    if (usageText(run.summary.usage)) card.append(element('p', UI.muted, usageText(run.summary.usage)));
    card.append(
      element(
        'p',
        '',
        `Compare revision ${revision} with the earlier ones in the package editor, then validate it in Metadata review: the validation approves a valid revision.`,
      ),
      SagaAutoRun.actions(
        UI.button('fa-solid fa-file-code', 'Open the package', () => select('package')),
        drafts.length > 0 && UI.button('fa-solid fa-earth-americas', 'Review the world drafts', () => select('world')),
        UI.button('fa-solid fa-diagram-project', 'Open the completeness report', () => select('completeness')),
      ),
    );
    return card;
  }

  /** The procedural readiness: each map with the outcome of its population, each item render and each provider. */
  static proceduralCard(run) {
    const { select } = SagaAutoRun.deps;
    const { outcome, label, revision, procedural, readiness, maps, renders, providers, blockers, decisions, warnings } =
      run.summary;
    const card = SagaAutoRun.panels.procedural.checklistCard({
      label: outcome === 'ready' ? label : `${label} · revision ${revision}`,
      attention: outcome !== 'ready',
      aria: 'Procedural readiness',
      entries: [
        { name: 'Procedural readiness', met: procedural.outcome === 'ready', detail: procedural.label },
        {
          name: 'Candidate readiness',
          met: readiness?.status === 'ready',
          warned: readiness?.counts.warning > 0,
          detail: readiness?.label ?? 'The candidate readiness has not run',
        },
        ...maps.map(({ code, outcome: result, label: state, levels, integrity, reconciliation, owners = [] }) => ({
          name: `Map ${code}`,
          met: result === 'ready',
          warned: owners.length > 0 && Boolean(reconciliation?.structural),
          detail: [
            state,
            ...(levels ? [SagaAutoRun.levelsText(levels)] : []),
            ...(reconciliation ? [SagaAutoRun.reconciliationText(reconciliation)] : []),
            ...(integrity && !reconciliation ? [SagaAutoRun.integrityText(integrity)] : []),
          ].join(' · '),
        })),
        ...renders.map(({ itemId, state, source, detail }) => ({
          name: `Render of ${itemId}`,
          met: ['approved', 'rendered', 'fallback'].includes(state),
          warned: state === 'fallback',
          detail:
            state === 'fallback'
              ? `${detail} · a quality warning: improve it in the Object Layer Studio, or publish it as it is`
              : [RENDER_STRATEGIES[source], state, detail].filter(Boolean).join(' · '),
        })),
        ...(providers?.links ?? []).map(({ kind, code, skin, chosen, source, detail }) => ({
          name: `Provider of ${kind} ${code}`,
          met: Boolean(chosen),
          warned: source === 'recommended',
          detail: chosen ? `${skin} at ${cellText(chosen)} · ${PROVIDER_SOURCE[source]}` : detail,
        })),
      ],
      lists: [
        ['Decisions for you', decisions, true],
        ['Blockers', blockers, decisions.length === 0],
        ['Warnings', warnings, false],
      ],
    });
    card.append(
      SagaAutoRun.actions(
        outcome === 'ready' &&
          UI.button('fa-solid fa-list-check', 'Open the procedural review', () => select('procedural-review'), {
            primary: true,
          }),
      ),
    );
    return card;
  }

  /**
   * The world topology candidate the run made: its status, the errors the topology review resolves, the
   * warnings, and what the proposal chose on its own. The checks the candidate stores win over the
   * summary of the run, so a moderator edit after the run shows here too.
   */
  static topologyCard(run) {
    const { select, workflow } = SagaAutoRun.deps;
    const stored = workflow.topology?.runId === run.id ? workflow.topology.checks : null;
    const { automatic } = run.summary;
    const { errors, warnings } = stored ?? run.summary;
    const outcome = stored?.status ?? run.summary.outcome;
    const label = stored?.label ?? run.summary.label;
    const revision = stored ? workflow.topology.revision : run.summary.candidate?.revision;
    const card = SagaAutoRun.panels.topology.checklistCard({
      label,
      attention: outcome === 'blocked',
      aria: 'World topology candidate',
      entries: [
        {
          name: revision ? `Topology candidate ${revision}` : 'Topology candidate',
          met: outcome === 'ready',
          warned: false,
          detail: label,
        },
      ],
      lists: [
        ['Blockers', errors.map(({ message, subject }) => ({ ref: subject, message })), true],
        ['Chosen automatically', automatic.map(({ message, subject }) => ({ ref: subject, message })), false],
        ['Warnings', warnings.map(({ message, subject }) => ({ ref: subject, message })), false],
      ],
    });
    card.append(
      SagaAutoRun.actions(
        UI.button('fa-solid fa-diagram-project', 'Open the topology review', () => select('topology-review'), {
          primary: true,
        }),
      ),
    );
    return card;
  }

  /** The publication: the stable saga, the listing, and each operation with what it wrote. */
  static publicationCard(run) {
    const { label, operations, warnings, stable, listed, world } = run.summary;
    return SagaAutoRun.panels.publication.checklistCard({
      label,
      attention: false,
      aria: 'Publication operations',
      entries: [
        {
          name: 'Database publication',
          met: Boolean(stable),
          warned: false,
          detail: stable ? `Stable revision ${stable.revision} · publication ${stable.publicationId}` : '',
        },
        {
          name: `World ${world}`,
          met: listed,
          warned: !listed,
          detail: listed ? 'Listed: players launch it' : 'Unlisted: players cannot launch it from the world list',
        },
        ...operations.map(({ title, status }) => ({
          name: title,
          met: status === 'done',
          warned: status === 'skipped',
          detail: status === 'done' ? '' : status,
        })),
      ],
      lists: [['Warnings', warnings, true]],
    });
  }
}

export { SagaAutoRun };
