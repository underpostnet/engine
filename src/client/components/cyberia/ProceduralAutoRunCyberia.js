/**
 * The automatic run panel of a map population: Auto-populate map, on the run panel of the Studio,
 * with the map draft as the run composes it beside the event history, and the map readiness for
 * review. It mounts once for a population and updates in place.
 *
 * @module src/client/components/cyberia/ProceduralAutoRunCyberia.js
 */
import { AutoRunPanel } from './AutoRunCyberia.js';
import { badge, button, denied, element, notify, refusal, shortCid, stamp } from './ProceduralReviewCyberia.js';
import { PRIMITIVE_FALLBACK_LABEL, REFERENCE_MUTATION_LABEL, fallbackText } from './SharedDefaultsCyberia.js';
import { CyberiaProceduralPopulationService as Population } from '../../services/cyberia-procedural-population/CyberiaProceduralPopulationService.js';

/** The path a decision takes, as the timeline names it. */
const PATH = Object.freeze({
  reuse: 'Existing artwork reused',
  select: 'Generated result used',
  await: 'Waits for its generation',
  render: 'Generated variation',
  template: 'Genesis Template rebuild',
  mutate: REFERENCE_MUTATION_LABEL,
  fallback: PRIMITIVE_FALLBACK_LABEL,
  human: 'Needs human decision',
});
/** The readiness levels of a map, in order, as the summary names them. */
const READINESS_LEVEL_LABELS = Object.freeze({
  content: 'Artwork ready',
  renderable: 'Renderable',
  placement: 'Placement valid',
  composition: 'Composition complete',
  runtime: 'Runtime valid',
  checks: 'Checks executed',
  review: 'Ready for review',
  production: 'Production approved',
});
/** The population step that shows the work of each kind of step. */
const INSPECT = Object.freeze({
  analyze: 'items',
  artwork: 'items',
  defaults: 'defaults',
  reconcile: 'map',
  fill: 'map',
  place: 'map',
  validate: 'map',
  audit: 'publish',
});

/** How the draft picture outlines each change a run makes to a placement, and the legend names it. */
const MARKS = Object.freeze({
  changed: { color: '#f5a524', label: 'Rebound or replaced' },
  moved: { color: '#3b82f6', label: 'Relocated' },
  new: { color: '#22c55e', label: 'New' },
  attention: { color: '#ef4444', label: 'Needs you' },
});
/** The mark of each change outcome. */
const MARK_OF = Object.freeze({
  rebound: 'changed',
  replaced: 'changed',
  relocated: 'moved',
  needs_human_review: 'attention',
});

const count = (n, noun, plural = `${noun}s`) => `${n} ${n === 1 ? noun : plural}`;
const spot = ({ key, cellX, cellY }) => `${key} at (${cellX}, ${cellY})`;
const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

/** What a step read and wrote, as short lines: its runs, results, fallback, footprints and placements. */
function outputLines(step, line, lines) {
  const output = step.output ?? {};
  if (output.jobs?.length)
    line(`Runs: ${output.jobs.map(shortCid).join(', ')} · ${count(output.generations ?? 0, 'generation')}`);
  if (output.cid) line(`Selected result ${shortCid(output.cid)}`);
  if (output.artwork?.cid) line(`Artwork ${shortCid(output.artwork.cid)} · ${output.artwork.source}`);
  if (output.reserved)
    line(
      `Waits for the generation that holds its item id: ${output.reserved.mapCode ? `map ${output.reserved.mapCode}` : `job ${shortCid(output.reserved.jobId)}`} · since ${stamp(output.reserved.since)}`,
    );
  if (output.fallback?.strategy === 'mutate-item-type-ref') {
    const { cid, reference, frames, accepted, rejected, semantics, version, contractVersion } = output.fallback;
    line(
      `${fallbackText(output.fallback)} · ${shortCid(cid)} from ${shortCid(reference.cid)} · ${count(frames, 'frame')}, ${accepted} contour moves kept, ${rejected} refused · semantics from its ${semantics} · mutation v${version}, render contract v${contractVersion}`,
    );
  } else if (output.fallback) {
    const { shape, color, cid, colorSource, semantics, version, contractVersion, refusal } = output.fallback;
    const fallback = element('p');
    const swatch = element('span', 'procedural-auto-swatch');
    swatch.style.background = color;
    swatch.setAttribute('aria-hidden', 'true');
    fallback.append(
      swatch,
      document.createTextNode(
        `${PRIMITIVE_FALLBACK_LABEL}: a ${shape} in ${color} (${colorSource} colors) · ${shortCid(cid)} · semantics from its ${semantics} · fallback v${version}, render contract v${contractVersion}${refusal ? ` · the mutation failed: ${refusal}` : ''}`,
      ),
    );
    lines.push(fallback);
  }
  if (step.kind === 'reconcile' && output.grid) {
    const { from, to } = output.grid;
    line(
      `Grid ${from.gridX} × ${from.gridY}${from.gridX === to.gridX && from.gridY === to.gridY ? ', kept' : ` → ${to.gridX} × ${to.gridY}`} · placements: ${output.provenance.stored} on the live map, ${output.provenance.draft} by a moderator, ${output.provenance.generated} by a run`,
    );
    for (const { reason } of output.resizes) line(`Resized: ${reason}`);
    line(
      output.entries
        .map(({ name, count: wanted, kept, rebound, replaced, retained, missing }) =>
          [
            `${name}: ${kept} kept`,
            ...(rebound > 0 ? [`${rebound} rebound`] : []),
            ...(replaced > 0 ? [`${replaced} replaced`] : []),
            ...(retained > 0 ? [`${retained} extra kept`] : []),
            `${missing} of ${wanted} to place`,
          ].join(', '),
        )
        .join(' · ') || 'No composition entry to match',
    );
    line(
      `Overlaps: ${output.overlaps.resolved} repaired, ${output.overlaps.invalid} invalid left, ${output.overlaps.visual} only draw · room for the rest: ${output.capacity.fits ? 'yes' : 'no'}`,
    );
    for (const { outcome, from, to, reason } of output.changes)
      line(`${outcome.replaceAll('_', ' ')}: ${spot(from)}${to ? ` → ${spot(to)}` : ''} · ${reason}`);
  }
  if (output.footprint)
    line(
      `Floor ${output.items.join(', ')} from ${output.source} · ${output.footprint.dimX} × ${output.footprint.dimY} (${output.footprint.source}) · ${count(output.added, 'tile')} added`,
    );
  if (output.floors?.length)
    line(
      output.floors
        .map(({ name, count: wanted, before, after }) => `${name}: ${before} → ${after} of ${wanted} tiles`)
        .join(' · '),
    );
  if (output.footprints?.length)
    line(
      `Footprints: ${output.footprints.map(({ key, dimX, dimY, source }) => `${key} ${dimX} × ${dimY} (${source})`).join('; ')}`,
    );
  if (output.portals) line(`Portals: ${output.portals.placed} on the map, at least ${output.portals.minimum}`);
  if (output.counts?.length)
    line(
      output.counts
        .map(({ name, placed, count: wanted }) => `${name}: ${wanted} requested, ${placed} placed`)
        .join(' · '),
    );
  if (step.kind === 'place')
    line(
      `${count(output.placed ?? 0, 'entity', 'entities')} placed${output.cells?.length ? `: ${output.cells.map(({ key, cellX, cellY }) => `${key} at (${cellX}, ${cellY})`).join('; ')}` : ''}`,
    );
  if (Array.isArray(output.unmatched))
    line(
      `${count(output.matched, 'entity', 'entities')} match a default · ${output.unmatched.length} do not${output.drafted?.length ? ` · ${count(output.drafted.length, 'draft default')}: ${output.drafted.map(({ key }) => key).join(', ')}` : ''}`,
    );
  if (step.kind === 'analyze' && output.map)
    line(
      `Map ${output.map.code} revision ${output.map.revision} · ${output.map.grid.gridX} × ${output.map.grid.gridY} cells · ${count(output.items.length, 'item')} · ${count(output.composition.length, 'composition entry', 'composition entries')} · ${count(output.anchors.length, 'anchor')} · seed ${output.seed}`,
    );
  if (step.kind === 'audit' && output.instances)
    line(output.instances.length > 0 ? `Runs in ${output.instances.join(', ')}` : 'No instance runs this map');
}

class ProceduralAutoRun {
  /** The population view and the draw helpers of the mounted panel. */
  static deps = null;
  /** The draft picture and the key of the revision it draws. */
  static picture = { key: '', reading: false };

  static panel = new AutoRunPanel({
    prefix: 'procedural-auto',
    ui: {
      element,
      badge,
      button,
      notify,
      refusal,
      denied,
      stamp,
      muted: 'procedural-muted',
      good: 'procedural-good',
      bad: 'procedural-bad',
      chip: 'procedural-chip',
      toolbar: 'procedural-buttons',
      cardHead: 'procedural-card-head',
    },
    text: {
      title: 'Automatic population',
      start: 'Auto-populate map',
      restart: 'Run again',
      startTitle: 'Prepare the map on its drafts, one operation at a time. It never publishes.',
      intro:
        'The engine runs the steps of this workflow for you on the drafts: it resolves and generates artwork, fills the floor, places the composition and audits the map. You watch, pause, edit and resume. Publication stays your decision.',
      idle: 'Not started. The manual workflow below works as before.',
      planning: 'Reads the map, its items and its composition',
      notices: {
        closed: 'This population takes no more changes.',
        active:
          'The run works on this population. Pause it before you edit: a change made while it runs makes it plan again.',
        paused: 'Paused. Edit what you need, then resume: the run reads your changes first.',
      },
      confirm: {
        start:
          'The run prepares this map on its drafts, one operation at a time: it reuses valid artwork, generates what is missing, gives a fallback render to an item nothing else draws (a mutation of a live definition of its item type, else a primitive), reuses, rebinds and repairs the placements the map holds, fills the floor, places what the composition still misses with at least two portals and audits the result. It connects no portal and never publishes. You can pause, edit and resume, or stop it at any time; its work stays.',
        stop: 'Stop the automatic run? The generations it started that still run stop. Every result, draft, placement and record stays; nothing is published.',
      },
      done: { start: 'The automatic run starts.' },
    },
    phases: [
      ['analyze', 'Analyzing map requirements'],
      ['resolve', 'Resolving item artwork'],
      ['generate', 'Generating missing content'],
      ['defaults', 'Preparing entity-type defaults'],
      ['reconcile', 'Reconciling existing placements'],
      ['fill', 'Filling the map floor'],
      ['place', 'Placing required entities'],
      ['validate', 'Validating map composition'],
      ['audit', 'Auditing runtime readiness'],
      ['review', 'Ready for human review'],
    ],
    events: {
      'run.started': 'Run started',
      'plan.completed': 'Plan ready',
      'run.replanned': 'Planned again',
      'item.resolved': 'Artwork resolved',
      'item.generation.started': 'Generation started',
      'item.generation.waiting': 'Waits for a reserved item id',
      'item.generation.completed': 'Generation completed',
      'item.generation.failed': 'Generation failed',
      'item.fallback.created': 'Fallback render created',
      'defaults.resolved': 'Defaults checked',
      'defaults.drafted': 'Defaults drafted',
      'defaults.needs_attention': 'Defaults need you',
      'map.resized': 'Map resized',
      'placement.reconciled': 'Placements reconciled',
      'map.fill.started': 'Map Fill started',
      'map.fill.completed': 'Map Fill completed',
      'placement.started': 'Placement started',
      'placement.completed': 'Placement completed',
      'placement.blocked': 'Placement needs action',
      'placement.shortfall': 'Placed with warnings',
      'audit.completed': 'Audit completed',
      'run.waiting_for_human': 'Waiting for you',
      'run.paused': 'Paused',
      'run.resumed': 'Resumed',
      'run.stopped': 'Stopped',
      'run.failed': 'Failed',
      'run.ready_for_review': 'Run ended',
    },
    decisionOf: ({ decision }) =>
      !decision
        ? ''
        : ['generate', 'retry'].includes(decision.action)
          ? PATH[decision.resolution]
          : (PATH[decision.action] ?? decision.action),
    outputLines,
    summaryCard: (run) => ProceduralAutoRun.summaryCard(run),
    requests: {
      start: (id, revision) => Population.startAutoRun({ id, revision }),
      pause: (id) => Population.pauseAutoRun({ id }),
      resume: (id, skip) => Population.resumeAutoRun({ id, skip }),
      stop: (id) => Population.stopAutoRun({ id }),
      events: (id, afterSequence) => Population.getAutoRunEvents({ id, afterSequence }),
    },
    inspect: (step) => ProceduralAutoRun.inspect(step),
  });

  static style = css`
    .procedural-auto-run .procedural-auto-swatch {
      display: inline-block;
      width: 12px;
      height: 12px;
      vertical-align: middle;
      border: 1px solid var(--studio-subtle-border);
      margin-right: 4px;
    }
  `;

  /** Whether the server still works on a run: it runs, or a pause or a stop waits for the worker. */
  static working(run) {
    return AutoRunPanel.working(run);
  }

  /**
   * Shows the run of a population in a slot: mounts the panel for a new population, then updates it.
   * @param {HTMLElement|null} slot
   * @param {Object} deps
   * @param {Object} deps.population - The population view.
   * @param {boolean} deps.canMutate
   * @param {(step:string,itemId?:string)=>Promise<void>} deps.open - Opens a step, or an item of the items step.
   * @param {()=>Promise<void>} deps.refresh - Reads the population again.
   * @param {(draft:Object,options:{marks:Object[]})=>{frame:HTMLElement,paint:()=>void}} deps.draftCanvas - Draws
   *   a map draft with the changes of the run outlined.
   */
  static update(slot, deps) {
    if (!slot) return;
    const { population } = deps;
    const { panel } = ProceduralAutoRun;
    const fresh = panel.view?.subject !== population._id || !panel.view.root.isConnected;
    ProceduralAutoRun.deps = deps;
    panel.update(slot, {
      subject: population._id,
      run: population.autoRun,
      open: population.status === 'open',
      canMutate: deps.canMutate,
      refresh: deps.refresh,
      request: population.revision,
    });
    if (fresh) {
      ProceduralAutoRun.picture = { key: '', reading: false };
      const style = element('style');
      style.textContent = ProceduralAutoRun.style;
      panel.view.root.prepend(style);
    }
    if (population.autoRun) ProceduralAutoRun.paintPicture(population);
  }

  /** The summary of a map ready for review: its readiness levels, blockers and warnings, and the publish step. */
  static summaryCard(run) {
    const { label, levels, blockers, warnings } = run.summary;
    const card = ProceduralAutoRun.panel.checklistCard({
      label,
      attention: blockers.length > 0 || levels.some(({ id, met }) => !met && id !== 'production'),
      aria: 'Map readiness',
      entries: levels.map(({ id, met, warnings: warned, detail }) => ({
        name: READINESS_LEVEL_LABELS[id],
        met,
        warned: warned > 0,
        detail,
      })),
      lists: [
        ['Blockers', blockers, true],
        ['Warnings', warnings, false],
      ],
    });
    card.append(
      element(
        'p',
        'procedural-muted',
        'Review the draft, refine any fallback render in the Object Layer Studio if you want, then publish from the publish step. To connect its portals, add the map to an instance and run the Portal Connector.',
      ),
      button('fa-solid fa-cloud-arrow-up', 'Open the publish step', () => ProceduralAutoRun.deps.open('publish')),
    );
    return card;
  }

  /**
   * The placements a run changed, each with its mark and the color the draft picture outlines it
   * with: rebound or replaced, relocated, new, or waiting for a human.
   * @param {Object|null} run
   * @returns {Array<{key:string,cellX:number,cellY:number,mark:string,color:string}>}
   */
  static marksOf(run) {
    return (run?.steps ?? [])
      .flatMap(({ kind, output }) => [
        ...(output?.changes ?? [])
          .filter(({ outcome }) => MARK_OF[outcome])
          .map(({ outcome, from, to }) => ({ mark: MARK_OF[outcome], ...(to ?? from) })),
        ...(kind === 'place' ? (output?.cells ?? []).map((cell) => ({ mark: 'new', ...cell })) : []),
      ])
      .map((entry) => ({ ...entry, color: MARKS[entry.mark].color }));
  }

  /** The legend of the marks a draft picture shows: each mark with its color and count. */
  static legend(marks) {
    const legend = element('p', 'procedural-muted');
    for (const [mark, { color, label }] of Object.entries(MARKS)) {
      const shown = marks.filter((entry) => entry.mark === mark).length;
      if (shown === 0) continue;
      const swatch = element('span', 'procedural-auto-swatch');
      swatch.style.border = `2px solid ${color}`;
      swatch.setAttribute('aria-hidden', 'true');
      legend.append(swatch, document.createTextNode(`${label}: ${shown} `));
    }
    return legend;
  }

  /**
   * The changes of the placements the run made to the draft, for a reviewer: each rebind, replacement,
   * relocation and removal with where it starts and ends and why, the human placements marked; and
   * each change of the grid. Null when the run changed none.
   * @param {Object|null} run
   * @returns {HTMLElement|null}
   */
  static changesCard(run) {
    const steps = (run?.steps ?? []).filter(({ kind }) => kind === 'reconcile' || kind === 'fill');
    const changes = steps.flatMap(({ output }) => output?.changes ?? []);
    const resizes = steps.flatMap(({ output }) => output?.resizes ?? []);
    if (changes.length === 0 && resizes.length === 0) return null;
    const card = element('div', 'procedural-card');
    card.append(
      element('div', 'procedural-card-head', `Changes of the automatic run · ${count(changes.length, 'placement')}`),
    );
    const list = element('ul', 'procedural-list');
    for (const { from, to, reason } of resizes)
      list.append(element('li', '', `Grid ${from.gridX} × ${from.gridY} → ${to.gridX} × ${to.gridY}: ${reason}`));
    for (const { outcome, from, to, reason, review } of changes)
      list.append(
        element(
          'li',
          review ? 'procedural-bad' : '',
          `${outcome.replaceAll('_', ' ')}${review ? ' · human placement' : ''}: ${spot(from)}${to ? ` → ${spot(to)}` : ''} · ${reason}`,
        ),
      );
    card.append(list);
    return card;
  }

  /** The map draft as the run leaves it, drawn again only when its revision changes. */
  static async paintPicture(population) {
    const key = `${population._id}@${population.draft?.revision ?? 0}`;
    const { picture, panel } = ProceduralAutoRun;
    if (picture.key === key || picture.reading) return;
    picture.reading = true;
    try {
      const response = await Population.getDraft({ id: population._id });
      if (panel.view?.subject !== population._id) return;
      const box = panel.extra;
      if (response.status !== 'success') {
        box.replaceChildren(element('p', 'procedural-muted', `Preview unavailable: ${response.message}`));
        return;
      }
      const draft = response.data;
      const marks = ProceduralAutoRun.marksOf(population.autoRun);
      const drawn = ProceduralAutoRun.deps.draftCanvas(draft, { marks });
      box.replaceChildren(
        element(
          'div',
          'procedural-auto-phase-name',
          population.draft
            ? `Map draft · revision ${draft.revision} · ${draft.grid.gridX} × ${draft.grid.gridY} · ${count(draft.entities.length, 'placement')}`
            : 'Live map · no draft yet',
        ),
        drawn.frame,
        ...(marks.length > 0 ? [ProceduralAutoRun.legend(marks)] : []),
      );
      drawn.paint();
      picture.key = key;
    } finally {
      picture.reading = false;
    }
  }

  /** Opens what a step works on: its population step, on its item; the page scrolls to it. */
  static async inspect(step) {
    await ProceduralAutoRun.deps.open(INSPECT[step.kind], step.itemId);
    document
      .querySelector('.procedural-population .procedural-stepper')
      ?.scrollIntoView({ block: 'start', behavior: reducedMotion() ? 'auto' : 'smooth' });
  }
}

export { ProceduralAutoRun, READINESS_LEVEL_LABELS };
