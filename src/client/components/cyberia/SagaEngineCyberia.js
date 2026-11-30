/**
 * The Saga Engine of the Cyberia Studio: the catalog of the sagas a host holds, and the workflow of
 * the moderator on a saga, from its metadata to its publication.
 *
 * The Sagas tab lists the persisted workflows of the moderator, and apart from them the catalog of
 * every saga of the content source, the content artifact and the workspace, with the state of each
 * source apart: a seed of the content source is never a workflow. A stored saga opens without a
 * workflow: its report, its relationship graphs and its synchronization. A workflow exists only once the
 * moderator creates it: Generate Saga creates it and starts its initial AI generation in one action;
 * Start manually creates its empty package; Import JSON and Create from seed create it on a package. A
 * moderator has one workflow per saga. Its header shows the seven phases — metadata review, Procedural Auto
 * Run, procedural review, World Topology Auto Run, world topology review, final review and publication —
 * and the next action. Five work areas hold them: Metadata, Procedural, World Topology, Final Review and
 * Publication, each with the state of its run and review on its tab. Final Review is one summary and one
 * approval (`SagaFinalReviewCyberia.js`); Publication is one action that writes the approved Final Review
 * to the live database, with the database and game server runtime results apart
 * (`SagaPublicationCyberia.js`). An editor a review link opens works in the saga draft context of the
 * workflow (`StudioDraftCyberia.js`), and returns to the view it came from. The metadata
 * review validates the newest revision with no LLM, and a valid revision becomes the approved one. The
 * premise and the narrative options are the inputs of the initial generation: they change only while
 * the package is empty. A package with definitions takes the refinements of Metadata review: Repair,
 * Add Content and Rework with AI give a proposal the moderator reviews before it becomes a revision,
 * and Clean Package removes what it proves unused. Each run starts only on the moderator's request: the initial generation on an empty package, the procedural run on the approved one, the topology run
 * on the approved procedural candidate, the publication on the approved Final Review. Each result, and each save of the package editor, is a new candidate revision; each topology
 * edit is a new topology candidate revision. The completeness report names every gap with the editor that owns it, apart
 * from what waits for the publication. Every tab reads the newest revision: a new revision or a run
 * that ends reads the report again. This view decides nothing on its own: the server answers every
 * check, report and run, and each domain editor keeps its own work.
 *
 * @module src/client/components/cyberia/SagaEngineCyberia.js
 */
import { commonModeratorGuard } from '../core/CommonJs.js';
import { ListPager } from '../core/ListPager.js';
import { Modal } from '../core/Modal.js';
import { NotificationManager } from '../core/NotificationManager.js';
import { getProxyPath, getQueryParams, setPath, setQueryParams } from '../core/Router.js';
import { Tabs } from '../core/Tabs.js';
import { escapeHtml, htmls, s } from '../core/VanillaJs.js';
import { CyberiaProceduralJobService } from '../../services/cyberia-procedural-job/CyberiaProceduralJobService.js';
import { CyberiaProceduralPopulationService } from '../../services/cyberia-procedural-population/CyberiaProceduralPopulationService.js';
import { CyberiaSagaService } from '../../services/cyberia-saga/CyberiaSagaService.js';
import { CyberiaSagaWorkflowService } from '../../services/cyberia-saga-workflow/CyberiaSagaWorkflowService.js';
import { ProceduralEngineCyberia } from './ProceduralEngineCyberia.js';
import { SagaActivity } from './SagaActivityCyberia.js';
import { SagaAutoRun } from './SagaAutoRunCyberia.js';
import { SagaFinalReviewCyberia } from './SagaFinalReviewCyberia.js';
import { sagaBadge, sagaColor, setSagaColors } from './SagaCyberia.js';
import { SagaGraph } from './SagaGraphCyberia.js';
import { SagaPackage } from './SagaPackageCyberia.js';
import { SagaProceduralReviewCyberia } from './SagaProceduralReviewCyberia.js';
import { SagaPublicationCyberia } from './SagaPublicationCyberia.js';
import { SagaReport } from './SagaReportCyberia.js';
import { SagaSync } from './SagaSyncCyberia.js';
import { SagaTopologyCyberia } from './SagaTopologyCyberia.js';
import { SagaWorld } from './SagaWorldCyberia.js';
import {
  AUTO_RUN_HOLDS,
  CLEANUP_USAGES,
  FINDING_OWNERS,
  RENDER_STRATEGIES,
  REPAIR_OUTCOMES,
  SAGA_NARRATIVE_OPTIONS,
  SAGA_OPERATIONS,
} from './SharedDefaultsCyberia.js';
import { STUDIO_FORM_STYLE, choiceField } from './StudioFormCyberia.js';
import { StudioCyberia } from './StudioCyberia.js';
import { StudioDraftCyberia } from './StudioDraftCyberia.js';

const ROUTE = 'cyberia-saga-engine';
const TABS = 'saga-engine-tabs';
const CATALOG = 'saga-engine-catalog';
const SYNC_PANEL = 'saga-engine';
/** The first wait between two reads of the workflow while a generation or a run works. */
const POLL_MS = 2500;
/** The longest wait: each read that finds no change waits longer, up to it. */
const POLL_MAX_MS = 15000;
/** The tabs that show the completeness report. */
const REPORT_TABS = Object.freeze(['world', 'completeness', 'graphs']);
/** The runs of a workflow, each with its tab and its slot. */
const RUNS = Object.freeze({
  metadata: { tab: 'metadata-run', slot: '.saga-engine-metadata-run', label: 'saga generation' },
  procedural: { tab: 'procedural-run', slot: '.saga-engine-procedural-run', label: 'procedural run' },
  topology: { tab: 'topology-run', slot: '.saga-engine-topology-run', label: 'topology run' },
  publication: { tab: 'publication', slot: '.saga-engine-publication', label: 'publication' },
});
/** The tab each workflow phase opens. */
const PHASE_TABS = Object.freeze({
  metadata: 'metadata-run',
  procedural: 'procedural-run',
  proceduralReview: 'procedural-review',
  topology: 'topology-run',
  topologyReview: 'topology-review',
  review: 'review',
  publication: 'publication',
});
/**
 * The five work areas of a workflow, in order: each one covers phases of the workflow and holds the
 * views of their runs and reviews. A view id is the `tab` query parameter, so a link opens its area.
 */
const AREAS = Object.freeze([
  {
    id: 'metadata',
    label: 'Metadata',
    icon: 'fa-solid fa-robot',
    phases: ['metadata'],
    views: ['metadata-run', 'context', 'package', 'world'],
  },
  {
    id: 'procedural',
    label: 'Procedural',
    icon: 'fa-solid fa-wand-magic-sparkles',
    phases: ['procedural', 'proceduralReview'],
    views: ['procedural-run', 'procedural-review'],
  },
  {
    id: 'topology',
    label: 'World Topology',
    icon: 'fa-solid fa-route',
    phases: ['topology', 'topologyReview'],
    views: ['topology-run', 'topology-review'],
  },
  {
    id: 'final-review',
    label: 'Final Review',
    icon: 'fa-solid fa-clipboard-check',
    phases: ['review'],
    views: ['review', 'completeness', 'graphs', 'integration'],
  },
  {
    id: 'publication',
    label: 'Publication',
    icon: 'fa-solid fa-cloud-arrow-up',
    phases: ['publication'],
    views: ['publication'],
  },
]);
/** The area a tab opens: the area itself, or the area that holds the view. */
const areaOf = (tab) => AREAS.find(({ id, views }) => id === tab || views.includes(tab));
/** The tab set of the views of an area. */
const viewsRoot = (area) => s(`.saga-engine-${area.id}-views`);
/** The phase statuses that complete a phase. */
const COMPLETE = Object.freeze(['approved', 'done', 'published']);
/** The state of an area from the states of its phases: the most urgent one, done once each is complete. */
const areaState = (phases) =>
  ['stale', 'attention', 'approval', 'waiting', 'active', 'ready'].find((state) =>
    phases.some(({ status }) => status === state),
  ) ?? (phases.every(({ status }) => COMPLETE.includes(status)) ? 'done' : 'todo');
/** The tab that shows what a step of a run of each kind works on, by the kind of the step. */
const STEP_TABS = Object.freeze({
  metadata: { audit: 'package', migrate: 'package', generate: 'context', check: 'package' },
  procedural: {},
  topology: {
    preflight: 'topology-review',
    instance: 'topology-review',
    universe: 'topology-review',
    validate: 'topology-review',
  },
  publication: {
    saga: 'publication',
    instances: 'topology-review',
    universes: 'topology-review',
    verify: 'publication',
    stable: 'publication',
    reload: 'publication',
  },
});
/** What each status of a workflow phase means, with its mark: the header and each area show the same one. */
const PHASE_STATES = Object.freeze({
  todo: ['Not started', 'fa-regular fa-circle'],
  ready: ['Ready', 'fa-regular fa-circle-play'],
  active: ['Running', 'fa-solid fa-spinner'],
  waiting: ['Waits for you', 'fa-solid fa-hand'],
  approval: ['Awaiting approval', 'fa-solid fa-stamp'],
  attention: ['Needs attention', 'fa-solid fa-triangle-exclamation'],
  approved: ['Approved', 'fa-solid fa-lock'],
  done: ['Done', 'fa-solid fa-circle-check'],
  published: ['Published', 'fa-solid fa-cloud-arrow-up'],
  stale: ['Stale', 'fa-solid fa-link-slash'],
});
/** The stage of the workflow each run feeds: an approved stage takes no reset of its run. */
const RUN_STAGES = Object.freeze({ metadata: 'metadata', procedural: 'procedural', topology: 'topology' });

/** What each stage of a workflow means to the moderator. */
const STAGES = Object.freeze({
  stale: ['Stale: reset it', 'fa-solid fa-link-slash'],
  empty: ['No candidate yet', 'fa-solid fa-circle'],
  generating: ['Generating', 'fa-solid fa-spinner'],
  failed: ['Generation failed', 'fa-solid fa-circle-xmark'],
  draft: ['Draft, not checked', 'fa-solid fa-pen'],
  findings: ['Has findings', 'fa-solid fa-triangle-exclamation'],
  checked: ['Checked', 'fa-solid fa-list-check'],
  approved: ['Approved', 'fa-solid fa-stamp'],
  published: ['Published', 'fa-solid fa-cloud-arrow-up'],
});

/** The usages a cleanup removes, and those it keeps that a moderator reads before applying it. */
const CLEANUP_REMOVED = Object.freeze(['unused', 'redundant-identical']);
const CLEANUP_NOTED = Object.freeze(['referenced', 'externally-referenced', 'possible-duplicate', 'usage-unknown']);

/** What the premise and the description of a saga hold. */
const PREMISE_HINT =
  'Describe the situation, conflict and stakes of the saga. Leave it empty to let AI invent an original story from the foundation lore.';
const RANDOM_HINT = 'Leave the premise and the options empty to let AI invent the saga.';
const DESCRIPTION_HINT =
  'The short summary players read about the saga. The generation keeps it as written; the premise steers what it creates.';
/** The fields of the generator request that are narrative options. */
const NARRATIVE_KEYS = Object.freeze(Object.keys(SAGA_NARRATIVE_OPTIONS));
/** The narrative options a request holds: each one it sets. */
const narrativeOf = (request = {}) =>
  Object.fromEntries(NARRATIVE_KEYS.filter((key) => request[key]).map((key) => [key, request[key]]));

/** The seconds between two dates, or until now. */
const elapsed = (from, to = Date.now()) => Math.max(0, Math.round((new Date(to) - new Date(from)) / 1000));

/** What the workspace record of a saga means against the artifact. */
const WORKSPACE_STATES = Object.freeze({
  'in-sync': ['Imported, as built', 'fa-solid fa-circle-check'],
  differs: ['Imported, differs from the build', 'fa-solid fa-code-compare'],
  stored: ['Imported, not in the build', 'fa-solid fa-database'],
  absent: ['Not imported', 'fa-regular fa-circle'],
});

/** The filters of the catalog: the values each one takes, as the API names them. */
const CATALOG_CHOICES = Object.freeze({
  source: [
    ['', 'Any'],
    ['present', 'In the content source'],
    ['absent', 'Not in the content source'],
  ],
  artifact: [
    ['', 'Any'],
    ['present', 'Built'],
    ['absent', 'Not built'],
  ],
  workspace: [['', 'Any'], ...Object.entries(WORKSPACE_STATES).map(([value, [label]]) => [value, label])],
  workflow: [['', 'Any'], ['none', 'No workflow'], ...Object.entries(STAGES).map(([value, [label]]) => [value, label])],
});

/** The Studio route of each editor a report link names. */
const EDITORS = Object.freeze({
  'action-engine': 'cyberia-action-engine',
  'entity-engine': 'cyberia-entity-engine',
  'item-catalog': 'cyberia-item-catalog',
  'economy-engine': 'cyberia-economy-engine',
  'market-engine': 'cyberia-market-engine',
  'instance-engine': 'cyberia-instance-engine',
  'map-engine': 'cyberia-map-engine',
});

/** The name of the editor each report link view opens, as a finding action names it. */
const EDITOR_NAMES = Object.freeze({
  drafts: 'World drafts',
  'economy-engine': 'Economy editor',
  'market-engine': 'Market editor',
  'item-catalog': 'Item catalog',
  'action-engine': 'Action editor',
  'entity-engine': 'Entity editor',
  'instance-engine': 'Instance editor',
  'map-engine': 'Map editor',
  procedural: 'Procedural Engine',
});

/**
 * What corrects the findings of one owner: Repair with AI, a world draft of it the publication writes
 * through the owner, or the editor of the owner when Repair with AI takes none of them.
 */
const ownerHint = (owner, entries) => {
  const taken = entries.filter(({ repairableByMetadata }) => repairableByMetadata !== false);
  const absent = [
    ...new Set(
      entries.flatMap(({ requiredContext = [] }) =>
        requiredContext.filter(({ available }) => !available).map(({ name }) => name),
      ),
    ),
  ];
  const drafted = taken.some(({ repairScope }) => repairScope === 'world-draft');
  if (taken.length === entries.length)
    return drafted
      ? `Repair with AI may draft the ${(FINDING_OWNERS[owner] ?? owner).toLowerCase()} document or change the saga. The publication writes a draft through its owner.`
      : '';
  const rest =
    absent.length > 0
      ? `This host does not hold the ${absent.join(' and ')} context they need.`
      : owner === 'saga-package'
        ? 'Correct them by hand in Semantic package.'
        : 'Correct them in its editor.';
  return taken.length > 0
    ? `Repair with AI takes ${taken.length} of ${entries.length}. ${rest}`
    : `Repair with AI takes none. ${rest}`;
};

const notify = (text, status = 'success') => NotificationManager.Push({ html: escapeHtml(text), status });
const list = (value) =>
  String(value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
const shortRevision = (revision) => (revision ? revision.slice(0, 7) : '—');
const when = (date) => (date ? new Date(date).toLocaleString() : '—');
/** A text field of the narrative context. */
const contextInput = (key, label, value, disabled, hint = '', type = 'text', extra = '') =>
  html`<label class="studio-form-field"
    ><span>${label}</span
    ><input type="${type}" data-context="${key}" value="${escapeHtml(value ?? '')}" ${extra} ${disabled} />${
      hint ? html`<span class="studio-form-hint">${escapeHtml(hint)}</span>` : ''
    }</label
  >`;

/** A group of checkboxes of a narrative option: the comma-separated values it holds. */
const narrativeChoices = (key, label, value, choices, disabled, hint) => {
  const checked = new Set(list(value));
  return html`<fieldset class="studio-form-field saga-engine-choices saga-engine-rework-group">
    <legend>${escapeHtml(label)}</legend>
    <div class="saga-engine-chips">
      ${choices
        .map(
          (choice) =>
            html`<label class="studio-form-toggle"
              ><input
                type="checkbox"
                data-narrative-list="${key}"
                value="${escapeHtml(choice.value)}"
                ${checked.has(choice.value) ? 'checked' : ''}
                ${disabled}
              /><span>${escapeHtml(choice.label)}</span></label
            >`,
        )
        .join('')}
    </div>
    <span class="studio-form-hint">${escapeHtml(hint)}</span>
  </fieldset>`;
};

const group = (title, icon, inner) =>
  html`<div class="in studio-group">
    <div class="in studio-group-title"><i class="${icon}" aria-hidden="true"></i> ${title}</div>
    ${inner}
  </div>`;

/** One read-only field: a label and its value. */
const field = (label, value) =>
  html`<div class="studio-form-field">
    <span>${label}</span><span class="studio-form-mono">${escapeHtml(value)}</span>
  </div>`;

/** A digest as a moderator reads it: its algorithm and its first hex digits. */
const shortDigest = (digest) => (digest ? digest.slice(0, 19) : '—');

class SagaEngineCyberia {
  static canMutate = false;
  /** The workflow view the panels show, or null. */
  static workflow = null;
  /** The saga of the served artifact the panels show without a workflow, or ''. */
  static sagaCode = '';
  static report = null;
  static reportFilter = 'open';
  /** The generation options of the content source, or the reason they are not available. */
  static options = null;
  static optionsProblem = '';
  /** The Rework workspace in sight: `{ source }`, the text of a package that does not parse, or null. */
  static reworking = null;
  /** Whether the Add Content workspace is in sight. */
  static adding = false;
  /**
   * The inputs of the initial generation of a workflow, by its id, when its run did not start or a reset
   * left it empty: `{ prompt, narrative, problem }`. The form shows them again.
   */
  static inputs = new Map();
  /** The premise each generation invented, by `<workflow id>:<attempt>`: null while it loads. */
  static themes = new Map();
  /** The last code check of the New saga form: a seed or a saga this host holds takes no new package. */
  static codeState = '';
  /** Whether the New saga form waits for the server. */
  static submitting = false;
  /** The recommendations the next addition meets: their report row keys, for the revision digest that holds them. */
  static requested = { digest: '', keys: [] };
  /** The generation whose proposal the server applies and validates now, or null. */
  static applying = null;
  /** The cleanup preview of the newest revision the server answered: `{ loading: true }` while it loads, or null. */
  static cleanup = null;
  /** Whether the server applies the previewed cleanup and validates it now. */
  static cleaning = false;
  /** The review of each proposal, by `<workflow id>:<attempt>`: null while it loads. */
  static reviews = new Map();
  /** The catalog filters, as the API names them. */
  static filters = { q: '', source: '', artifact: '', workspace: '', workflow: '', release: '', instance: '' };
  /** The newest catalog page: its releases and capabilities. */
  static catalog = null;
  static timer = null;
  /** Counts each workflow state the page applied: a read that started before a newer one is dropped. */
  static version = 0;
  static visibility = false;

  static style = css`
    .saga-engine [hidden] {
      display: none;
    }
    .saga-engine-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
    }
    .saga-engine-color {
      width: 32px;
      height: 28px;
      padding: 0;
      border: 1px solid currentColor;
      border-radius: 8px;
      background: none;
      cursor: pointer;
    }
    .saga-engine-color:focus-visible {
      outline: 2px solid Highlight;
      outline-offset: 2px;
    }
    .saga-engine-details > summary {
      cursor: pointer;
      font-weight: bold;
      padding: 6px 0;
    }
    .saga-engine-start,
    .saga-engine-initial {
      display: grid;
      gap: 8px;
    }
    .saga-engine-initial {
      margin-top: 8px;
      padding: 10px 12px;
      border: 1px solid var(--studio-subtle-border, #8884);
      border-left: 4px solid var(--studio-accent, #8888);
      border-radius: 6px;
    }
    .saga-engine-initial h4 {
      margin: 0;
    }
    .saga-engine-code-state:empty {
      display: none;
    }
    .saga-engine-code-state {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
      margin: 0;
    }
    .saga-engine-premise {
      margin: 2px 0;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
    .saga-engine-log {
      max-height: 160px;
      margin: 4px 0 0;
      overflow: auto;
      font-size: 11px;
      white-space: pre-wrap;
    }
    .saga-engine textarea {
      width: 100%;
      min-height: 64px;
      resize: vertical;
      font: inherit;
    }
    .saga-engine-choices {
      margin: 6px 0;
      padding: 4px 8px;
      border: 1px solid var(--studio-subtle-border, #8884);
      border-radius: 6px;
    }
    .saga-engine-empty {
      padding: 12px;
      opacity: 0.8;
    }
    .saga-engine-renders,
    .saga-engine-items,
    .saga-engine-providers,
    .saga-engine-maps {
      display: grid;
      gap: 6px;
      margin: 6px 0;
      padding: 0;
      list-style: none;
    }
    .saga-engine-renders > li,
    .saga-engine-items > li,
    .saga-engine-providers > li {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
      overflow-wrap: anywhere;
    }
    .saga-engine-maps > li {
      display: grid;
      gap: 4px;
      overflow-wrap: anywhere;
    }
    .saga-engine-maps > li + li {
      padding-top: 8px;
      border-top: 1px solid var(--studio-subtle-border, #8884);
    }
    .saga-engine-maps ul {
      margin: 4px 0;
      padding-left: 18px;
    }
    .saga-engine-maps summary {
      cursor: pointer;
    }
    .saga-engine-maps label {
      display: flex;
      gap: 6px;
      align-items: flex-start;
    }
    .saga-engine-maps .studio-form-button {
      justify-self: start;
    }
    .saga-engine-swatch {
      display: inline-block;
      width: 14px;
      height: 14px;
      border: 1px solid var(--studio-subtle-border, #8884);
      border-radius: 3px;
    }
    .saga-engine-providers select {
      min-height: 32px;
      max-width: 100%;
    }
    .saga-engine-filter-more {
      margin: 6px 0;
    }
    .saga-engine-filter-more summary {
      cursor: pointer;
    }
    .saga-engine-cards {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(min(100%, 340px), 1fr));
      gap: 8px;
      margin: 6px 0;
    }
    .saga-engine-card {
      display: grid;
      gap: 6px;
      align-content: start;
    }
    .saga-engine-card-text {
      display: -webkit-box;
      margin: 0;
      overflow: hidden;
      -webkit-line-clamp: 3;
      -webkit-box-orient: vertical;
    }
    .saga-engine-phases {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(min(100%, 150px), 1fr));
      gap: 6px;
      margin: 8px 0 4px;
      padding: 0;
      list-style: none;
      counter-reset: saga-phase;
    }
    .saga-engine-phase {
      counter-increment: saga-phase;
    }
    .saga-engine .saga-engine-phase-open {
      display: grid;
      gap: 2px;
      width: 100%;
      min-height: 44px;
      padding: 6px 8px;
      border: 1px solid var(--studio-subtle-border, #8884);
      border-radius: 6px;
      background: none;
      color: inherit;
      font: inherit;
      text-align: left;
      cursor: pointer;
    }
    .saga-engine .saga-engine-phase-open:focus-visible {
      outline: 2px solid var(--studio-accent, #8888);
      outline-offset: 2px;
    }
    .saga-engine-phase strong::before {
      content: counter(saga-phase) '. ';
    }
    .saga-engine .saga-engine-phase-open[aria-current='step'] {
      box-shadow: inset 4px 0 0 var(--studio-accent, #8888);
      padding-left: 14px;
    }
    .saga-engine-phase[data-status='done'] i,
    .saga-engine-phase[data-status='approved'] i,
    .saga-engine-phase[data-status='published'] i {
      color: var(--studio-positive, #2e9d57);
    }
    .saga-engine-phase[data-status='attention'] i,
    .saga-engine-phase[data-status='approval'] i,
    .saga-engine-phase[data-status='waiting'] i {
      color: var(--studio-accent-warm, #d49a00);
    }
    .saga-engine-phase[data-status='stale'] i {
      color: #e53935;
    }
    .saga-engine-stale {
      margin: 8px 0;
      padding: 10px 12px;
      border: 1px solid #e53935;
      border-left-width: 4px;
      border-radius: 6px;
    }
    .saga-engine-stale h4 {
      margin: 0 0 4px;
    }
    .saga-engine-stale-changes {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr));
      gap: 4px 12px;
      margin: 6px 0;
      padding: 0;
      list-style: none;
      font-size: 13px;
    }
    .saga-engine-stale-changes li {
      overflow-wrap: anywhere;
    }
    .saga-engine-next,
    .saga-engine-review-state {
      margin: 4px 0;
      font-weight: bold;
    }
    .saga-engine-operation {
      margin-top: 8px;
      overflow-wrap: anywhere;
    }
    .saga-engine-changes {
      display: grid;
      gap: 2px;
      margin: 6px 0;
      padding: 0;
      list-style: none;
    }
    .saga-engine-rework {
      display: flex;
      flex-direction: column;
      gap: 10px;
      min-height: 60vh;
      padding: 12px;
      border: 1px solid var(--studio-subtle-border, #8884);
      border-radius: 8px;
    }
    .saga-engine-rework h3,
    .saga-engine-rework h4 {
      margin: 0;
    }
    .saga-engine-rework-instruction {
      min-height: 7rem;
      resize: vertical;
    }
    .saga-engine-rework-groups {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(min(100%, 22rem), 1fr));
      gap: 10px;
    }
    .saga-engine-rework-group {
      min-width: 0;
      margin: 0;
      padding: 8px 10px;
      border: 1px solid var(--studio-subtle-border, #8884);
      border-radius: 6px;
    }
    .saga-engine-rework-actions {
      position: sticky;
      bottom: 0;
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      padding: 8px 0;
      border-top: 1px solid var(--studio-subtle-border, #8884);
      background: var(--editor-stage-background);
    }
    .saga-engine-findings {
      display: grid;
      gap: 4px;
      margin: 8px 0 0;
      padding: 0;
      list-style: none;
      overflow-wrap: anywhere;
    }
    .saga-engine-input {
      margin-top: 8px;
      padding: 8px 10px;
      border: 1px solid var(--studio-subtle-border, #8884);
      border-radius: 6px;
      overflow-wrap: anywhere;
    }
    .saga-engine-input h4 {
      margin: 0 0 4px;
    }
    .saga-engine-input-items {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(min(100%, 16rem), 1fr));
      gap: 2px 12px;
      margin: 6px 0 0;
      padding: 0;
      list-style: none;
    }
    .saga-engine-findings-title {
      margin: 10px 0 0;
    }
    .saga-engine-finding-group {
      margin-top: 8px;
      padding: 8px 10px;
      border: 1px solid var(--studio-subtle-border, #8884);
      border-radius: 6px;
    }
    .saga-engine-findings-owner {
      margin: 0;
    }
    .saga-engine-findings .saga-engine-request {
      margin-left: 6px;
      padding: 1px 8px;
      font-size: 12px;
    }
    @media (prefers-reduced-motion: no-preference) {
      .saga-engine-phase[data-status='active'] i,
      .saga-engine-busy {
        animation: saga-engine-spin 1.2s linear infinite;
      }
    }
    @keyframes saga-engine-spin {
      to {
        transform: rotate(360deg);
      }
    }
  `;

  /**
   * Opens the view on a workflow, or on a saga of the served artifact, at a tab.
   * @param {{workflowId?:string, sagaCode?:string, tab?:string}} [params]
   * @returns {boolean} Whether the host offers the view.
   */
  static open({ workflowId, sagaCode, tab } = {}) {
    const entry = s(`.main-btn-${ROUTE}`);
    if (!entry) return false;
    setPath(`${getProxyPath()}${ROUTE}`);
    setQueryParams({ workflow: workflowId ?? null, saga: sagaCode ?? null, tab: tab ?? null }, { replace: true });
    entry.click();
    return true;
  }

  static async render({ appStore }) {
    SagaEngineCyberia.canMutate = commonModeratorGuard(appStore?.Data?.user?.main?.model?.user?.role || 'guest');
    Object.assign(SagaEngineCyberia, { workflow: null, sagaCode: '', report: null });
    setTimeout(() => SagaEngineCyberia.mount());
    const catalogHtml = await ListPager.instance({
      id: CATALOG,
      limit: 8,
      unit: 'sagas',
      fetch: async ({ page, limit }) => {
        if (!SagaEngineCyberia.canMutate) return { data: [], total: 0 };
        const result = await CyberiaSagaService.catalog({ ...SagaEngineCyberia.filters, page, limit });
        if (result?.status !== 'success') {
          notify(result?.message ?? 'The saga catalog is not available.', 'error');
          return null;
        }
        SagaEngineCyberia.catalog = result.data;
        setSagaColors(Object.fromEntries(result.data.data.map(({ code, color }) => [code, color])));
        return result.data;
      },
      render: (rows) => SagaEngineCyberia.paintCatalog(rows),
    });
    const placeholder = (slot) =>
      html`<div class="${slot}"><div class="saga-engine-empty">Select or start a saga.</div></div>`;
    /** The views of a workflow, each a tab of its work area. */
    const views = {
      context: {
        id: 'context',
        label: 'Narrative and generation',
        icon: 'fa-solid fa-feather',
        content: placeholder('saga-engine-context'),
      },
      'metadata-run': {
        id: 'metadata-run',
        label: 'Metadata review',
        icon: 'fa-solid fa-list-check',
        content: html`<div class="saga-engine-metadata-review"></div>
          ${placeholder('saga-engine-metadata-run')}`,
      },
      package: {
        id: 'package',
        label: 'Semantic package',
        icon: 'fa-solid fa-file-code',
        content: html`<div class="saga-engine-package"></div>`,
      },
      world: {
        id: 'world',
        label: 'World drafts',
        icon: 'fa-solid fa-earth-americas',
        content: placeholder('saga-engine-world'),
      },
      'procedural-run': {
        id: 'procedural-run',
        label: 'Procedural Auto Run',
        icon: 'fa-solid fa-wand-magic-sparkles',
        content: placeholder('saga-engine-procedural-run'),
      },
      'procedural-review': {
        id: 'procedural-review',
        label: 'Procedural Review',
        icon: 'fa-solid fa-list-check',
        content: html`<div class="saga-engine-procedural-review"></div>`,
      },
      'topology-run': {
        id: 'topology-run',
        label: 'World Topology Auto Run',
        icon: 'fa-solid fa-route',
        content: placeholder('saga-engine-topology-run'),
      },
      'topology-review': {
        id: 'topology-review',
        label: 'World Topology Review',
        icon: 'fa-solid fa-diagram-project',
        content: html`<div class="saga-engine-topology"></div>`,
      },
      review: {
        id: 'review',
        label: 'Final Review',
        icon: 'fa-solid fa-clipboard-check',
        content: html`<div class="saga-engine-review"></div>`,
      },
      completeness: {
        id: 'completeness',
        label: 'Completeness',
        icon: 'fa-solid fa-diagram-project',
        content: placeholder('saga-engine-completeness'),
      },
      graphs: {
        id: 'graphs',
        label: 'Relationships',
        icon: 'fa-solid fa-circle-nodes',
        content: placeholder('saga-engine-graphs'),
      },
      integration: {
        id: 'integration',
        label: 'Providers and sync',
        icon: 'fa-solid fa-link',
        content: placeholder('saga-engine-integration'),
      },
      publication: {
        id: 'publication',
        label: 'Publication',
        icon: 'fa-solid fa-cloud-arrow-up',
        content: html`<div class="saga-engine-publication-card"></div>
          <details class="saga-engine-details">
            <summary>Publication details</summary>
            <div class="saga-engine-publication"></div>
            ${group('Stable saga', 'fa-solid fa-anchor', html`<div class="saga-engine-publication-stable"></div>`)}
          </details>`,
      },
    };
    return html`<style>
        ${STUDIO_FORM_STYLE}
        ${SagaEngineCyberia.style}
        ${SagaActivity.style}
      </style>
      <div class="in section-mp studio-editor studio-form saga-engine">
        <div class="studio-form-row">
          <div style="flex: 1 1 20rem;">
            <div class="saga-engine-title"></div>
            <div class="saga-engine-workflow"></div>
            <div class="studio-form-hint">
              A saga is the narrative layer over shared content: several sagas may use one map, one item and one world.
              The Saga Engine finds what a saga still needs; each domain editor does that work.
            </div>
          </div>
        </div>
        ${Tabs.render({
          id: TABS,
          label: 'Saga workflow',
          selected: 'workspace',
          tabs: [
            {
              id: 'workspace',
              label: 'Sagas',
              icon: 'fa-solid fa-book',
              content: html`${group(
                'Sagas',
                'fa-solid fa-book-open',
                html`<div class="studio-form-hint">
                    One row per saga: its seed, its build, its import and your workflow. Your workflow is yours alone,
                    and it always opens on Metadata.
                  </div>
                  <div class="saga-engine-filters"></div>
                  <div class="saga-engine-catalog-status studio-form-hint" role="status" aria-live="polite"></div>
                  <div class="${CATALOG}-rows saga-engine-cards"></div>
                  ${catalogHtml}`,
              )}
              ${group('New saga', 'fa-solid fa-plus', html`<div class="saga-engine-start"></div>`)}`,
            },
            ...AREAS.map((area) => ({
              id: area.id,
              label: area.label,
              icon: area.icon,
              content: html`<div
                  class="saga-engine-area-state"
                  data-area="${area.id}"
                  role="status"
                  aria-live="polite"
                ></div>
                ${
                  area.views.length === 1
                    ? views[area.views[0]].content
                    : Tabs.render({
                        id: `saga-engine-${area.id}-views`,
                        label: area.label,
                        tabs: area.views.map((view) => views[view]),
                      })
                }`,
            })),
          ],
        })}
      </div>`;
  }

  /**
   * Selects a tab: the catalog, a work area at the view it shows, or a view in its area.
   * @returns {string} The view in sight, '' when the tab names none.
   */
  static selectView(tab) {
    const area = areaOf(tab);
    if (!area) return Tabs.select(s(`.${TABS}`), tab) ? tab : '';
    Tabs.select(s(`.${TABS}`), area.id);
    if (area.views.length === 1) return area.views[0];
    const root = viewsRoot(area);
    const view = area.views.includes(tab) ? tab : (root?.dataset.activeTab ?? area.views[0]);
    Tabs.select(root, view);
    return view;
  }

  /** Opens a tab, as a click on it does. */
  static openTab(tab) {
    const view = SagaEngineCyberia.selectView(tab);
    if (view) SagaEngineCyberia.opened(view);
  }

  /**
   * What a tab needs once it opens: the query parameters that open it again on the same workflow, and
   * the report a report tab reads.
   */
  static opened(tab) {
    const { workflow } = SagaEngineCyberia;
    setQueryParams({ tab, ...(workflow && { workflow: workflow._id }) }, { replace: true });
    if (REPORT_TABS.includes(tab) && !SagaEngineCyberia.report) SagaEngineCyberia.loadReport();
    if (tab === 'topology-review') SagaEngineCyberia.paintTopology();
    if (tab === 'procedural-review') SagaEngineCyberia.paintProceduralReview();
    if (tab === 'review') SagaEngineCyberia.paintReview();
    if (tab === 'publication') SagaEngineCyberia.paintPublication();
  }

  static async mount() {
    if (!s('.saga-engine')) return;
    Tabs.bind(s(`.${TABS}`), { onChange: (tab) => SagaEngineCyberia.openTab(tab) });
    for (const area of AREAS.filter(({ views }) => views.length > 1))
      Tabs.bind(viewsRoot(area), { onChange: (view) => SagaEngineCyberia.opened(view) });
    if (!SagaEngineCyberia.visibility) {
      SagaEngineCyberia.visibility = true;
      document.addEventListener('visibilitychange', () => !document.hidden && SagaEngineCyberia.watch());
    }
    // An editor that returns here opens the view again: the address names the workflow and view it returns to.
    const modal = Modal.Data[`modal-${ROUTE}`];
    if (modal) modal.onReloadModalListener['saga-engine-route'] = () => SagaEngineCyberia.route();
    SagaEngineCyberia.paintFilters();
    SagaEngineCyberia.paintStart();
    await Promise.all([SagaEngineCyberia.reloadCatalog(), SagaEngineCyberia.loadOptions()]);
    SagaEngineCyberia.paintNarrativeSlots();
    await SagaEngineCyberia.route();
  }

  /** Fills each narrative options slot that still waits for the options of the content source. */
  static paintNarrativeSlots() {
    if (!SagaEngineCyberia.options && !SagaEngineCyberia.optionsProblem) return;
    for (const slot of document.querySelectorAll('.saga-engine-start [data-narrative-slot]:not([data-ready])')) {
      slot.innerHTML = SagaEngineCyberia.narrativeFields();
      if (SagaEngineCyberia.options) slot.dataset.ready = 'true';
    }
  }

  /** Reads the generation options of the content source once. */
  static async loadOptions() {
    if (!SagaEngineCyberia.canMutate || SagaEngineCyberia.options) return;
    const { status, data, message } = await CyberiaSagaWorkflowService.options().catch((error) => ({
      message: String(error?.message ?? error),
    }));
    if (status === 'success' && data?.defaults) SagaEngineCyberia.options = data;
    else SagaEngineCyberia.optionsProblem = message ?? 'The generation options are not available.';
  }

  /**
   * Shows what the query parameters name: a workflow at the view the address names (an editor returns
   * there), else on Metadata; else a saga of the artifact, else a tab. The open workflow is read again,
   * so a view shows what an editor saved meanwhile.
   */
  static async route() {
    const { workflow, saga, tab } = getQueryParams();
    if (workflow) {
      const view = areaOf(tab) ? tab : 'metadata-run';
      if (workflow !== SagaEngineCyberia.workflow?._id) await SagaEngineCyberia.select(workflow, null, view);
      else {
        await SagaEngineCyberia.reread();
        SagaEngineCyberia.openTab(view);
      }
      return;
    }
    if (saga && saga !== SagaEngineCyberia.sagaCode) await SagaEngineCyberia.selectSaga(saga);
    else SagaEngineCyberia.paintTitle();
    if (tab) SagaEngineCyberia.selectView(tab);
  }

  static paintTitle() {
    const { workflow, sagaCode, canMutate } = SagaEngineCyberia;
    const [label, icon] = STAGES[workflow?.stage] ?? ['', ''];
    const colorable = canMutate && workflow?.capabilities?.sources && workflow.package && !workflow.locks?.metadata;
    htmls(
      '.saga-engine-title',
      workflow
        ? html`<div class="saga-engine-chips">
            <strong>${escapeHtml(workflow.package?.saga?.name || workflow.sagaCode || 'New saga')}</strong>
            ${workflow.sagaCode ? sagaBadge(workflow.sagaCode).outerHTML : ''}
            ${
              colorable
                ? html`<input
                      type="color"
                      class="saga-engine-color"
                      value="${sagaColor(workflow.sagaCode)}"
                      title="Badge color: a change is a new revision"
                      aria-label="Badge color of saga ${escapeHtml(workflow.sagaCode)}"
                    />
                    ${
                      workflow.color
                        ? html`<button type="button" class="studio-form-button saga-engine-color-clear">
                            <i class="fa-solid fa-rotate-left" aria-hidden="true"></i> Hue of the code
                          </button>`
                        : ''
                    }`
                : ''
            }
            <span class="studio-form-chip"><i class="${icon}" aria-hidden="true"></i> ${escapeHtml(label)}</span>
            ${workflow.latest ? html`<span class="studio-form-chip">Revision ${workflow.latest.revision} · ${escapeHtml(workflow.latest.kind)}</span>` : ''}
            ${workflow.capabilities?.sources ? '' : html`<span class="studio-form-chip studio-form-bad">No content source: read only</span>`}
          </div>`
        : sagaCode
          ? html`<div class="saga-engine-chips">
              <strong>${escapeHtml(sagaCode)}</strong> ${sagaBadge(sagaCode).outerHTML}
              <span class="studio-form-chip">The served artifact, without a workflow</span>
            </div>`
          : html`<strong>Saga Engine</strong>`,
    );
    const color = s('.saga-engine-color');
    if (color) color.onchange = () => SagaEngineCyberia.saveColor(color.value);
    const clear = s('.saga-engine-color-clear');
    if (clear) clear.onclick = () => SagaEngineCyberia.saveColor('');
  }

  /**
   * Saves the badge color of the saga as a new revision of its package: `#rrggbb`, or '' for the hue of
   * its code. Unsaved changes of the package editor stay its own: they are saved or reset first.
   * @param {string} color
   */
  static async saveColor(color) {
    const { workflow } = SagaEngineCyberia;
    if (SagaPackage.dirty()) {
      notify('Save or reset the changes in Semantic package first: the badge color is a new revision', 'warning');
      return SagaEngineCyberia.paintTitle();
    }
    const saga = { ...workflow.package.saga, color };
    if (!color) delete saga.color;
    const result = await CyberiaSagaWorkflowService.saveCandidate({
      id: workflow._id,
      body: { package: { ...workflow.package, saga }, parent: workflow.latest.revision },
    }).catch((error) => ({ message: error.message }));
    if (result?.status !== 'success') {
      notify(result?.message ?? 'The badge color was not saved', 'error');
      return SagaEngineCyberia.paintTitle();
    }
    notify(`Badge color saved as revision ${result.data.latest.revision}`, 'success');
    await SagaEngineCyberia.changed(result.data);
  }

  /** The filter bar of the catalog: text, source, build, workspace, workflow, release and world. */
  static paintFilters() {
    const { filters } = SagaEngineCyberia;
    const choice = (key, label) =>
      choiceField({
        block: 'catalog',
        key,
        label,
        value: filters[key],
        options: CATALOG_CHOICES[key].map(([value, text]) => ({ value, label: text })),
      });
    const text = (key, label, placeholder, list = '') =>
      html`<label class="studio-form-field"
        ><span>${label}</span
        ><input
          type="search"
          data-block="catalog"
          data-key="${key}"
          value="${escapeHtml(filters[key])}"
          placeholder="${placeholder}"
          ${list ? `list="${list}"` : ''}
      /></label>`;
    const active = ['source', 'artifact', 'workspace', 'workflow', 'release', 'instance'].filter((key) => filters[key]);
    htmls(
      '.saga-engine-filters',
      html`${text('q', 'Search', 'Code or name')}
        <details class="saga-engine-filter-more" ${active.length ? 'open' : ''}>
          <summary>Filters${active.length ? ` (${active.length} on)` : ''}</summary>
          <div class="studio-form-grid">
            ${choice('source', 'Content source')} ${choice('artifact', 'Build')} ${choice('workspace', 'Workspace')}
            ${choice('workflow', 'Workflow')} ${text('release', 'In release', 'Release id', 'saga-engine-releases')}
            ${text('instance', 'In world', 'Instance code')}
          </div>
        </details>
        <datalist id="saga-engine-releases"></datalist>`,
    );
    let timer = null;
    for (const field of document.querySelectorAll('[data-block="catalog"]')) {
      const apply = () => {
        SagaEngineCyberia.filters[field.dataset.key] = field.value.trim();
        ListPager.load(CATALOG, 1);
      };
      field.onchange = apply;
      if (field.type === 'search')
        field.oninput = () => {
          clearTimeout(timer);
          timer = setTimeout(apply, 350);
        };
    }
  }

  /** One card per saga: each source, its world, counts, shared content, placement and workflow. */
  static paintCatalog(rows) {
    const { canMutate, catalog } = SagaEngineCyberia;
    const sources = catalog?.capabilities?.sources;
    const releases = s('#saga-engine-releases');
    if (releases)
      releases.innerHTML = (catalog?.releases ?? [])
        .map(({ releaseId, status }) => html`<option value="${escapeHtml(releaseId)}">${escapeHtml(status)}</option>`)
        .join('');
    htmls(
      '.saga-engine-catalog-status',
      !canMutate
        ? ''
        : `${catalog?.total ?? 0} saga(s).${sources ? '' : ' This host has no content source checkout: packages are read only.'}`,
    );
    const chip = (icon, text, bad = false) =>
      html`<span class="studio-form-chip ${bad ? 'studio-form-bad' : ''}"
        ><i class="${icon}" aria-hidden="true"></i> ${escapeHtml(text)}</span
      >`;
    const progress = ({ done, total }, label) => (total > 0 ? `${label} ${done}/${total}` : '');
    const card = (row) => {
      const [workspace, workspaceIcon] = WORKSPACE_STATES[row.workspace.status];
      const [stage, stageIcon] = row.workflow ? (STAGES[row.workflow.stage] ?? [row.workflow.stage, '']) : [];
      const { counts, placement, shared } = row;
      const world = row.instances.includes(row.code);
      const { lifecycle } = row;
      const [action, icon, label, enabled] = lifecycle.workflowExists
        ? ['workflow', 'fa-solid fa-folder-open', 'Open workflow', canMutate]
        : lifecycle.seedAvailable
          ? ['seed', 'fa-solid fa-seedling', 'Create from seed', canMutate && sources]
          : ['create', 'fa-solid fa-folder-plus', 'Create workflow', canMutate && sources];
      const actions = [
        html`<button
          type="button"
          class="studio-form-button saga-engine-catalog-${action}"
          style="font-weight: bold;"
          data-code="${escapeHtml(row.code)}"
          ${row.workflow ? `data-id="${escapeHtml(row.workflow._id)}"` : ''}
          ${enabled ? '' : 'disabled'}
        >
          <i class="${icon}" aria-hidden="true"></i> ${label}
        </button>`,
        row.artifact.present &&
          html`<button
            type="button"
            class="studio-form-button saga-engine-catalog-open"
            data-code="${escapeHtml(row.code)}"
          >
            <i class="fa-solid fa-diagram-project" aria-hidden="true"></i> Report
          </button>`,
        row.workflow &&
          html`<button
            type="button"
            class="studio-form-button saga-engine-catalog-remove"
            data-id="${escapeHtml(row.workflow._id)}"
            data-code="${escapeHtml(row.code)}"
            ${canMutate ? '' : 'disabled'}
          >
            <i class="fa-solid fa-trash-can" aria-hidden="true"></i> Remove workflow
          </button>`,
      ].filter(Boolean);
      return html`<article
        class="studio-form-card saga-engine-card"
        aria-labelledby="saga-engine-card-${escapeHtml(row.code)}"
      >
        <div class="saga-engine-chips">
          <h4 id="saga-engine-card-${escapeHtml(row.code)}" style="margin: 0;">${escapeHtml(row.name)}</h4>
          ${sagaBadge(row.code).outerHTML}
        </div>
        ${row.description ? html`<p class="saga-engine-card-text">${escapeHtml(row.description)}</p>` : ''}
        <div class="saga-engine-chips">
          ${chip('fa-solid fa-seedling', lifecycle.seedAvailable ? 'Seed in the content source' : 'No seed in the content source', !lifecycle.seedAvailable)}
          ${chip('fa-solid fa-box', row.artifact.present ? 'Built' : 'Not built', !row.artifact.present)}
          ${chip(workspaceIcon, workspace, row.workspace.status !== 'in-sync')}
          ${chip('fa-solid fa-earth-americas', world ? 'Authoring world ready' : 'No authoring world', !world)}
          ${row.release ? chip('fa-solid fa-tag', `${row.release.present ? 'In' : 'Not in'} ${row.release.releaseId}`, !row.release.present) : ''}
          ${lifecycle.workflowExists ? chip(stageIcon, `Your workflow: ${lifecycle.workflowActive ? `${stage} · revision ${row.workflow.revision}` : 'no revision'}`, !lifecycle.workflowActive) : chip('fa-regular fa-folder', 'No workflow of yours')}
        </div>
        <div class="studio-form-hint">
          ${[
            `${counts.maps} maps`,
            counts.places ? `${counts.places} places` : '',
            counts.items === null ? '' : `${counts.items} items`,
            `${counts.quests} quests`,
            `${counts.actions} actions`,
            counts.dialogues === null ? '' : `${counts.dialogues} dialogues`,
          ]
            .filter(Boolean)
            .join(' · ')}
        </div>
        <div class="studio-form-hint">
          ${[
            progress(placement.maps, 'Maps stored'),
            progress(placement.quests, 'Quests placed'),
            progress(placement.actions, 'Actions placed'),
            shared.maps.length || shared.items
              ? `Shares ${shared.maps.length} map(s) and ${shared.items} item(s) with other sagas`
              : '',
            row.instances.length ? `Worlds: ${row.instances.join(', ')}` : 'In no world',
            `Changed ${when(row.updatedAt)}`,
          ]
            .filter(Boolean)
            .map(escapeHtml)
            .join(' · ')}
        </div>
        ${actions.length ? html`<div class="studio-form-row" style="margin-top: 6px;">${actions.join('')}</div>` : ''}
      </article>`;
    };
    htmls(
      `.${CATALOG}-rows`,
      !canMutate
        ? html`<div class="studio-form-card">The saga catalog is for moderators.</div>`
        : rows.length === 0
          ? html`<div class="studio-form-card">No saga matches these filters.</div>`
          : rows.map(card).join(''),
    );
    for (const button of document.querySelectorAll('.saga-engine-catalog-open'))
      button.onclick = () => SagaEngineCyberia.selectSaga(button.dataset.code);
    const once = (button, task) => async () => {
      if (button.disabled) return;
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      await task();
      button.disabled = false;
      button.removeAttribute('aria-busy');
    };
    for (const button of document.querySelectorAll('.saga-engine-catalog-workflow'))
      button.onclick = once(button, () => SagaEngineCyberia.select(button.dataset.id));
    for (const button of document.querySelectorAll('.saga-engine-catalog-seed'))
      button.onclick = once(button, () => SagaEngineCyberia.createFromSeed(button.dataset.code));
    for (const button of document.querySelectorAll('.saga-engine-catalog-create'))
      button.onclick = once(button, () => SagaEngineCyberia.create({ sagaCode: button.dataset.code }));
    for (const button of document.querySelectorAll('.saga-engine-catalog-remove'))
      button.onclick = () => SagaEngineCyberia.remove(button.dataset.id, button.dataset.code);
  }

  /** Reads the saga list again. */
  static reloadCatalog(page) {
    return ListPager.load(CATALOG, page);
  }

  /** Creates the workflow of the moderator on the seed the content source holds for a saga, and opens it. */
  static async createFromSeed(code) {
    const { status, data, message } = await CyberiaSagaWorkflowService.seed({ code });
    if (status !== 'success') return notify(message, 'error');
    await SagaEngineCyberia.create({ package: data.package });
  }

  /**
   * The New saga form: one primary action per way to start. Generate with AI takes the code, the name,
   * an optional premise and the narrative options, collapsed; Start manually takes the code and the name;
   * Import JSON takes a package. A change of the code checks it against the saga list. A refused request
   * keeps every value.
   */
  static paintStart() {
    const disabled = SagaEngineCyberia.canMutate ? '' : 'disabled';
    const mode = (value, label, checked = false) =>
      html`<label class="studio-form-toggle"
        ><input type="radio" name="saga-engine-start-mode" value="${value}" ${checked ? 'checked' : ''} /><span
          >${label}</span
        ></label
      >`;
    htmls(
      '.saga-engine-start',
      html`<fieldset class="studio-form-field saga-engine-choices">
          <legend>Start from</legend>
          <div class="saga-engine-chips">
            ${mode('generate', 'Generate with AI', true)} ${mode('manual', 'Start manually')}
            ${mode('json', 'Import JSON')}
          </div>
        </fieldset>
        <div class="saga-engine-start-identity">
          <div class="studio-form-grid">
            <label class="studio-form-field"
              ><span>Code</span
              ><input
                class="saga-engine-new-code"
                placeholder="kebab-case, such as relay-watch"
                autocomplete="off"
                spellcheck="false"
                required
                aria-describedby="saga-engine-code-hint saga-engine-code-state"
                ${disabled}
              /><span class="studio-form-hint" id="saga-engine-code-hint"
                >The code names the saga for good: it never changes, and you have one workflow per saga.</span
              ></label
            >
            <label class="studio-form-field"
              ><span>Name</span><input class="saga-engine-new-name" autocomplete="off" ${disabled}
            /></label>
          </div>
          <div
            class="studio-form-hint saga-engine-code-state"
            id="saga-engine-code-state"
            role="status"
            aria-live="polite"
          ></div>
        </div>
        <div class="saga-engine-start-generate">
          <label class="studio-form-field"
            ><span>Premise (optional)</span
            ><textarea
              class="saga-engine-new-prompt"
              rows="4"
              aria-describedby="saga-engine-new-premise-hint"
              ${disabled}
            ></textarea
            ><span class="studio-form-hint" id="saga-engine-new-premise-hint">${PREMISE_HINT}</span>
          </label>
          <details class="saga-engine-details saga-engine-customization">
            <summary>Narrative customization</summary>
            <div data-narrative-slot ${SagaEngineCyberia.options ? 'data-ready="true"' : ''}>
              ${SagaEngineCyberia.narrativeFields()}
            </div>
          </details>
          <p class="studio-form-hint">${RANDOM_HINT}</p>
          <div class="studio-form-row">
            <button
              type="button"
              class="studio-form-button saga-engine-generate-saga"
              style="font-weight: bold;"
              ${disabled}
            >
              <i class="fa-solid fa-wand-magic-sparkles" aria-hidden="true"></i> Generate Saga
            </button>
          </div>
        </div>
        <div class="saga-engine-start-manual" hidden>
          <p class="studio-form-hint">
            The saga starts with an empty package: write it in Semantic package and validate it. While it stays empty,
            Metadata review also offers Generate Saga.
          </p>
          <div class="studio-form-row">
            <button type="button" class="studio-form-button saga-engine-new" style="font-weight: bold;" ${disabled}>
              <i class="fa-solid fa-plus" aria-hidden="true"></i> Create empty package
            </button>
          </div>
        </div>
        <div class="saga-engine-start-json" hidden>
          <div class="studio-form-hint">
            Upload or paste a saga package. Import JSON creates the saga: its first revision is your JSON as you give
            it, and it is validated with no LLM. A valid package continues to the Procedural Auto Run, and you fix an
            invalid one by hand or rework it with AI.
          </div>
          <label class="studio-form-field"
            ><span>JSON file</span
            ><input type="file" class="saga-engine-json-file" accept=".json,application/json" ${disabled}
          /></label>
          <label class="studio-form-field"
            ><span>Package JSON</span
            ><textarea
              class="saga-engine-json-text"
              rows="8"
              spellcheck="false"
              aria-describedby="saga-engine-json-state"
              ${disabled}
            ></textarea>
          </label>
          <p class="studio-form-hint" id="saga-engine-json-state" role="status" aria-live="polite"></p>
          <label class="studio-form-field saga-engine-json-code-field" hidden
            ><span>Saga code</span
            ><input class="saga-engine-json-code" placeholder="kebab-case, such as relay-watch" ${disabled}
          /></label>
          <div class="studio-form-row">
            <button type="button" class="studio-form-button saga-engine-json-start" disabled>
              <i class="fa-solid fa-file-import" aria-hidden="true"></i> Import JSON
            </button>
            <button type="button" class="studio-form-button saga-engine-json-rework" hidden>
              <i class="fa-solid fa-wand-magic-sparkles" aria-hidden="true"></i> Rework the text with AI
            </button>
          </div>
          <div class="saga-engine-json-conflict"></div>
        </div>`,
    );
    for (const radio of document.querySelectorAll('[name="saga-engine-start-mode"]'))
      radio.onchange = () => {
        if (!radio.checked) return;
        s('.saga-engine-start-identity').hidden = radio.value === 'json';
        s('.saga-engine-start-generate').hidden = radio.value !== 'generate';
        s('.saga-engine-start-manual').hidden = radio.value !== 'manual';
        s('.saga-engine-start-json').hidden = radio.value !== 'json';
      };
    let timer = null;
    s('.saga-engine-new-code').oninput = () => {
      clearTimeout(timer);
      timer = setTimeout(() => SagaEngineCyberia.checkCode(), 400);
    };
    s('.saga-engine-generate-saga').onclick = () => SagaEngineCyberia.generateSaga();
    s('.saga-engine-new').onclick = () => SagaEngineCyberia.startManually();
    s('.saga-engine-json-file').onchange = async ({ target }) => {
      const file = target.files?.[0];
      if (!file) return;
      s('.saga-engine-json-text').value = await file.text();
      SagaEngineCyberia.readUpload();
    };
    s('.saga-engine-json-text').oninput = () => SagaEngineCyberia.readUpload();
    s('.saga-engine-json-code').oninput = () => SagaEngineCyberia.readUpload();
    s('.saga-engine-json-start').onclick = () => {
      const { pkg, code, named } = SagaEngineCyberia.readUpload();
      if (!pkg || !code) return;
      const identity = pkg.saga !== null && typeof pkg.saga === 'object' && !Array.isArray(pkg.saga) ? pkg.saga : {};
      SagaEngineCyberia.upload(named ? pkg : { ...pkg, saga: { ...identity, code } }, code);
    };
    s('.saga-engine-json-rework').onclick = () => SagaEngineCyberia.reworkSource();
  }

  /**
   * Checks the code of the New saga form against the saga list, and shows the path it takes: a free code,
   * your workflow on it, the seed of the content source (Create from seed), or a saga this host holds
   * (its workflow opens on its package). A seed or a held saga takes no empty package.
   * @returns {Promise<string>} '', 'free', 'workflow', 'seed', 'exists', or 'unknown' when the list does
   *   not answer: the server then decides at the request.
   */
  static async checkCode() {
    const input = s('.saga-engine-new-code');
    const slot = s('.saga-engine-code-state');
    const code = input?.value.trim() ?? '';
    const settle = (state, inner = '') => {
      SagaEngineCyberia.codeState = state;
      if (slot) slot.innerHTML = inner;
      SagaEngineCyberia.syncStart();
      return state;
    };
    if (!code) return settle('');
    const result = await CyberiaSagaService.catalog({ q: code, page: 1, limit: 50 }).catch((error) => ({
      message: error.message,
    }));
    if (input.value.trim() !== code) return SagaEngineCyberia.codeState;
    if (result?.status !== 'success')
      return settle('unknown', 'The saga list does not answer: the server checks the code at the request.');
    const row = result.data.data.find((entry) => entry.code === code);
    const action = (name, icon, label) =>
      html`<button type="button" class="studio-form-button saga-engine-code-${name}">
        <i class="${icon}" aria-hidden="true"></i> ${label}
      </button>`;
    const state = !row
      ? settle(
          'free',
          html`<i class="fa-solid fa-circle-check" aria-hidden="true"></i> No saga holds code
            <span class="studio-form-mono">${escapeHtml(code)}</span>.`,
        )
      : row.lifecycle.workflowExists
        ? settle(
            'workflow',
            html`<span
                >You have a workflow on ${escapeHtml(code)}: Generate Saga continues it while its package is
                empty.</span
              >
              ${action('open', 'fa-solid fa-folder-open', 'Open your workflow')}`,
          )
        : row.lifecycle.seedAvailable
          ? settle(
              'seed',
              html`<span>The content source holds a seed of ${escapeHtml(code)}: create the saga from it.</span>
                ${action('seed', 'fa-solid fa-seedling', 'Create from seed')}`,
            )
          : settle(
              'exists',
              html`<span>Saga ${escapeHtml(code)} exists on this host: its workflow opens on its package.</span>
                ${action('create', 'fa-solid fa-folder-open', 'Open its workflow')}`,
            );
    const on = (name, task) => {
      const control = slot.querySelector(`.saga-engine-code-${name}`);
      if (control) control.onclick = task;
    };
    on('open', () => SagaEngineCyberia.select(row.workflow._id));
    on('seed', () => SagaEngineCyberia.createFromSeed(code));
    on('create', () => SagaEngineCyberia.create({ sagaCode: code }));
    return state;
  }

  /** Enables the actions of the New saga form for the code it holds, and marks the one that works. */
  static syncStart() {
    const blocked =
      !SagaEngineCyberia.canMutate ||
      SagaEngineCyberia.submitting ||
      ['seed', 'exists'].includes(SagaEngineCyberia.codeState);
    for (const button of document.querySelectorAll('.saga-engine-generate-saga, .saga-engine-new'))
      button.disabled = blocked;
  }

  /** The code of the New saga form, or '' after it asks for one. */
  static newCode() {
    const input = s('.saga-engine-new-code');
    const code = input.value.trim();
    if (!code) {
      notify('Name the saga code first.', 'warning');
      input.focus();
    }
    return code;
  }

  /** Runs one request of the New saga form at a time, with its button busy; a seed or a held saga stops it. */
  static async submitStart(button, task) {
    if (!button || button.disabled || !SagaEngineCyberia.newCode()) return;
    SagaEngineCyberia.submitting = true;
    SagaEngineCyberia.syncStart();
    button.setAttribute('aria-busy', 'true');
    try {
      if (!['seed', 'exists'].includes(await SagaEngineCyberia.checkCode())) await task();
    } finally {
      SagaEngineCyberia.submitting = false;
      button.removeAttribute('aria-busy');
      SagaEngineCyberia.syncStart();
    }
  }

  /** Empties the New saga form once its saga exists. */
  static clearStart() {
    for (const field of document.querySelectorAll(
      '.saga-engine-new-code, .saga-engine-new-name, .saga-engine-new-prompt, .saga-engine-start-generate select',
    ))
      field.value = '';
    for (const box of document.querySelectorAll('.saga-engine-start-generate [data-narrative-list]'))
      box.checked = false;
    s('.saga-engine-start-generate .saga-engine-customization')?.removeAttribute('open');
    s('.saga-engine-code-state')?.replaceChildren();
    SagaEngineCyberia.codeState = '';
  }

  /** Start manually: creates the saga with its empty package, and opens it on Metadata. */
  static startManually() {
    return SagaEngineCyberia.submitStart(s('.saga-engine-new'), async () => {
      const code = s('.saga-engine-new-code').value.trim();
      const name = s('.saga-engine-new-name').value;
      if (await SagaEngineCyberia.create({ sagaCode: code, context: { saga: { code, name, description: '' } } }))
        SagaEngineCyberia.clearStart();
    });
  }

  /**
   * Generate Saga: creates the workflow and starts its initial generation as one action
   * ({@link CyberiaSagaWorkflowService.generateSaga}), then opens its progress on Metadata. A refusal
   * before the workflow exists keeps the form; a workflow whose generation did not start opens with the
   * reason and the same inputs, ready to retry.
   */
  static generateSaga() {
    return SagaEngineCyberia.submitStart(s('.saga-engine-generate-saga'), async () => {
      const root = s('.saga-engine-start-generate');
      const prompt = root.querySelector('.saga-engine-new-prompt').value;
      const narrative = SagaEngineCyberia.readNarrative(root);
      const result = await CyberiaSagaWorkflowService.generateSaga({
        sagaCode: s('.saga-engine-new-code').value.trim(),
        name: s('.saga-engine-new-name').value,
        prompt,
        narrative,
      });
      if (!result.workflow) return notify(result.message, result.code === 409 ? 'warning' : 'error');
      const { _id, latest } = result.workflow;
      if (result.started) SagaEngineCyberia.inputs.delete(_id);
      else if (latest?.definitions === 0)
        SagaEngineCyberia.inputs.set(_id, { prompt, narrative, problem: result.message });
      SagaEngineCyberia.clearStart();
      await SagaEngineCyberia.reloadCatalog(1);
      await SagaEngineCyberia.select(_id);
      notify(
        result.started
          ? 'Generate Saga started: it runs in the background, also with this page closed.'
          : result.message,
        result.started ? 'success' : 'warning',
      );
    });
  }

  /**
   * Reads the JSON of the start card and shows what it holds: its saga identity, or why it is not a
   * package. The text stays as the moderator gave it.
   * @returns {{text:string, pkg:Object|null, code:string, named:string}} `named` is the code the package
   *   names; `code` is that code, else the code the moderator entered.
   */
  static readUpload() {
    const text = s('.saga-engine-json-text').value;
    let pkg = null;
    let problem = '';
    if (text.trim()) {
      try {
        pkg = JSON.parse(text);
        if (pkg === null || typeof pkg !== 'object' || Array.isArray(pkg)) {
          pkg = null;
          problem = 'The JSON is not a package: a package is an object with saga and definitions.';
        }
      } catch (error) {
        problem = `The text is not JSON: ${error.message}.`;
      }
    }
    const named = typeof pkg?.saga?.code === 'string' ? pkg.saga.code.trim() : '';
    const code = named || s('.saga-engine-json-code').value.trim();
    const definitions = Array.isArray(pkg?.definitions) ? pkg.definitions.length : 0;
    s('.saga-engine-json-code-field').hidden = !text.trim() || Boolean(named);
    s('#saga-engine-json-state').textContent = !text.trim()
      ? ''
      : problem
        ? `${problem} The text stays here: fix it, or enter a saga code and rework it with AI.`
        : named
          ? `Saga ${named}${pkg.saga.name ? ` · ${pkg.saga.name}` : ''} · ${definitions} definition${definitions === 1 ? '' : 's'}`
          : 'The package names no saga code: enter one. It becomes saga.code of the package.';
    const { canMutate } = SagaEngineCyberia;
    s('.saga-engine-json-start').disabled = !canMutate || !pkg || !code;
    s('.saga-engine-json-rework').hidden = !problem;
    s('.saga-engine-json-rework').disabled = !canMutate || !code;
    s('.saga-engine-json-conflict').replaceChildren();
    return { text, pkg, code, named };
  }

  /**
   * Opens the workflow of an uploaded package, then validates its newest revision with no LLM. A
   * workflow of the saga that holds another package stays as it is: the moderator opens it or sets
   * another code.
   */
  static async upload(pkg, code) {
    const { status, code: answer, data, message } = await CyberiaSagaWorkflowService.post({ body: { package: pkg } });
    if (status !== 'success') {
      if (answer !== 409) return notify(message, 'error');
      htmls(
        '.saga-engine-json-conflict',
        html`<div class="studio-form-dirty" role="alert">
          <p>${escapeHtml(message)}</p>
          <button type="button" class="studio-form-button saga-engine-json-open">
            <i class="fa-solid fa-folder-open" aria-hidden="true"></i> Open the existing workflow
          </button>
        </div>`,
      );
      s('.saga-engine-json-open').onclick = () => SagaEngineCyberia.create({ sagaCode: code });
      return;
    }
    if (data.candidates.length > 1 && data.latest?.kind === 'uploaded')
      notify(
        `Saga ${code} exists: your JSON is revision ${data.latest.revision}, over its ${data.baseline?.kind === 'published' ? 'stable publication' : 'content source package'}.`,
        'info',
      );
    await SagaEngineCyberia.reloadCatalog(1);
    await SagaEngineCyberia.select(data._id, data);
    await SagaPackage.validate();
  }

  /**
   * Opens the workflow of the saga code the moderator entered on its Rework workspace, with the text of a
   * package that does not parse as the input of the rework.
   */
  static async reworkSource() {
    const { text, code } = SagaEngineCyberia.readUpload();
    if (!code) return notify('Enter the saga code first.', 'warning');
    const opened = await CyberiaSagaWorkflowService.post({ body: { sagaCode: code } });
    if (opened.status !== 'success') return notify(opened.message, 'error');
    await SagaEngineCyberia.reloadCatalog(1);
    await SagaEngineCyberia.select(opened.data._id, opened.data);
    SagaEngineCyberia.openRework(text);
  }

  /**
   * Opens the workflow of the moderator on a saga, or creates it, on Metadata. A repeated request opens the same workflow.
   * @returns {Promise<boolean>} Whether the workflow opened.
   */
  static async create(body) {
    const { status, data, message } = await CyberiaSagaWorkflowService.post({ body });
    if (status !== 'success') {
      notify(message, 'error');
      return false;
    }
    await SagaEngineCyberia.reloadCatalog(1);
    await SagaEngineCyberia.select(data._id, data);
    return true;
  }

  /** Opens the Rework workspace of the open workflow; `source` is the text of a package that does not parse. */
  static openRework(source = '') {
    SagaEngineCyberia.reworking = { source };
    SagaEngineCyberia.selectView('metadata-run');
    SagaEngineCyberia.paintMetadataReview();
    s('.saga-engine-rework-instruction')?.focus();
  }

  /** Leaves the Rework workspace without a request. */
  static closeRework() {
    SagaEngineCyberia.reworking = null;
    SagaEngineCyberia.paintMetadataReview();
  }

  /** The report row keys of the recommendations the next addition meets: none once the newest revision changes. */
  static requestedKeys() {
    const { requested, workflow } = SagaEngineCyberia;
    return requested.digest === workflow?.latest?.digest ? requested.keys : [];
  }

  /** Adds a recommendation of the newest revision to the next addition, or takes it out. */
  static toggleRequested(key) {
    const keys = SagaEngineCyberia.requestedKeys();
    SagaEngineCyberia.requested = {
      digest: SagaEngineCyberia.workflow.latest.digest,
      keys: keys.includes(key) ? keys.filter((entry) => entry !== key) : [...keys, key],
    };
    SagaEngineCyberia.paintMetadataReview();
  }

  /** Opens the Add Content workspace of the open workflow, with the recommendations it holds. */
  static openAddition() {
    SagaEngineCyberia.adding = true;
    SagaEngineCyberia.selectView('metadata-run');
    SagaEngineCyberia.paintMetadataReview();
    s('.saga-engine-addition-instruction')?.focus();
  }

  /** Leaves the Add Content workspace; the recommendations it holds stay for the next addition. */
  static closeAddition() {
    SagaEngineCyberia.adding = false;
    SagaEngineCyberia.paintMetadataReview();
  }

  /** Queues the addition the workspace holds: what to add and every recommendation of the request, in one request. */
  static async startAddition() {
    const root = s('.saga-engine-addition');
    const start = root?.querySelector('.saga-engine-addition-start');
    if (!start || start.disabled) return;
    start.disabled = true;
    start.setAttribute('aria-busy', 'true');
    const { status, data, message } = await CyberiaSagaWorkflowService.addContent({
      id: SagaEngineCyberia.workflow._id,
      instruction: root.querySelector('.saga-engine-addition-instruction').value,
      findings: SagaEngineCyberia.requestedKeys(),
    });
    if (status !== 'success') {
      start.disabled = false;
      start.removeAttribute('aria-busy');
      return notify(message, 'error');
    }
    Object.assign(SagaEngineCyberia, { adding: false, requested: { digest: '', keys: [] } });
    notify(
      'Addition queued: it runs in the background, also with this page closed. Its proposal waits for your review.',
    );
    await SagaEngineCyberia.changed(data);
  }

  /** The narrative options a form holds: only the ones a moderator set. */
  static readNarrative(root) {
    const narrative = {};
    for (const field of root.querySelectorAll('[data-block="narrative"]'))
      if (field.value) narrative[field.dataset.key] = field.value;
    for (const key of ['factionContext', 'characterContext']) {
      const checked = [...root.querySelectorAll(`[data-narrative-list="${key}"]:checked`)].map(({ value }) => value);
      if (checked.length > 0) narrative[key] = checked.join(',');
    }
    return narrative;
  }

  /**
   * The inputs of the initial generation of an empty package: the ones a moderator entered for a start
   * that did not happen or kept through a reset, else the ones the last generation on this revision ran
   * with (its premise, or the premise it invented, and its effective options), else the premise alone.
   * @param {Object} workflow - The workflow view.
   * @returns {{prompt:string, narrative:Object, problem:string, retry:boolean, invented:boolean}}
   */
  static initialInputs(workflow) {
    const run = workflow.metadataRun?.basis?.revision === workflow.latest?.revision ? workflow.metadataRun : null;
    const kept = SagaEngineCyberia.inputs.get(workflow._id);
    if (kept) return { problem: '', ...kept, retry: Boolean(run), invented: false };
    if (!run)
      return { prompt: workflow.context?.prompt ?? '', narrative: {}, problem: '', retry: false, invented: false };
    const generation = workflow.generations.findLast(({ runId }) => runId === run.id);
    const key = generation && `${workflow._id}:${generation.attempt}`;
    if (key && !run.config?.prompt && !SagaEngineCyberia.themes.has(key))
      SagaEngineCyberia.loadTheme(generation.attempt);
    const theme = (key && SagaEngineCyberia.themes.get(key)) || '';
    return {
      prompt: run.config?.prompt || theme,
      narrative: narrativeOf(run.config ?? {}),
      problem: run.error?.message ?? run.summary?.label ?? `The generation ended ${run.status}`,
      retry: true,
      invented: Boolean(theme) && !run.config?.prompt,
    };
  }

  /** Reads once the premise a generation invented, for the retry of its initial generation. */
  static async loadTheme(attempt) {
    const id = SagaEngineCyberia.workflow._id;
    const key = `${id}:${attempt}`;
    SagaEngineCyberia.themes.set(key, null);
    const { status, data } = await CyberiaSagaWorkflowService.getGeneration({ id, attempt }).catch(() => ({}));
    SagaEngineCyberia.themes.set(key, status === 'success' ? (data.state?.theme ?? '') : '');
    if (SagaEngineCyberia.workflow?._id === id) SagaEngineCyberia.paintMetadataReview();
  }

  /**
   * Starts the initial generation of the open workflow with the inputs its card holds, as Generate Saga
   * does. A refusal keeps the inputs with its reason.
   */
  static async startInitial() {
    const root = s('.saga-engine-initial');
    const start = root?.querySelector('.saga-engine-initial-start');
    if (!start || start.disabled) return;
    start.disabled = true;
    start.setAttribute('aria-busy', 'true');
    const { workflow } = SagaEngineCyberia;
    const prompt = root.querySelector('.saga-engine-initial-premise').value;
    const narrative = SagaEngineCyberia.readNarrative(root);
    const result = await CyberiaSagaWorkflowService.generateSaga({ sagaCode: workflow.sagaCode, prompt, narrative });
    if (!result.started) {
      SagaEngineCyberia.inputs.set(workflow._id, { prompt, narrative, problem: result.message });
      SagaEngineCyberia.paintMetadataReview(true);
      return notify(result.message, result.code === 409 ? 'warning' : 'error');
    }
    SagaEngineCyberia.inputs.delete(workflow._id);
    notify('Generate Saga started: it runs in the background, also with this page closed.');
    await SagaEngineCyberia.reread();
  }

  /** Queues a repair of the newest revision: no option, the smallest change; its proposal waits for a review. */
  static async repair() {
    const control = s('.saga-engine-ai-repair');
    if (control?.disabled) return;
    control?.setAttribute('aria-busy', 'true');
    if (control) control.disabled = true;
    const { status, data, message } = await CyberiaSagaWorkflowService.repair({ id: SagaEngineCyberia.workflow._id });
    if (status !== 'success') {
      SagaEngineCyberia.paintMetadataReview(true);
      return notify(message, 'error');
    }
    notify('Repair queued: it runs in the background, also with this page closed. Its proposal waits for your review.');
    await SagaEngineCyberia.changed(data);
  }

  /** Queues the rework the workspace holds: its instruction, its source text and its options. */
  static async startRework() {
    const root = s('.saga-engine-rework');
    const start = root?.querySelector('.saga-engine-rework-start');
    if (!start || start.disabled) return;
    start.disabled = true;
    start.setAttribute('aria-busy', 'true');
    const { source } = SagaEngineCyberia.reworking ?? {};
    const { status, data, message } = await CyberiaSagaWorkflowService.generate({
      id: SagaEngineCyberia.workflow._id,
      body: {
        rework: { instruction: root.querySelector('.saga-engine-rework-instruction').value, ...(source && { source }) },
        narrative: SagaEngineCyberia.readNarrative(root),
      },
    });
    if (status !== 'success') {
      start.disabled = false;
      start.removeAttribute('aria-busy');
      return notify(message, 'error');
    }
    SagaEngineCyberia.reworking = null;
    notify('Rework queued: it runs in the background, also with this page closed. Its proposal waits for your review.');
    await SagaEngineCyberia.changed(data);
  }

  /** Reads the review of a proposal once: its changes and its validation, with no LLM. */
  static async loadReview(attempt) {
    const id = SagaEngineCyberia.workflow._id;
    const key = `${id}:${attempt}`;
    if (SagaEngineCyberia.reviews.has(key)) return;
    SagaEngineCyberia.reviews.set(key, null);
    const { status, data, message } = await CyberiaSagaWorkflowService.reviewProposal({ id, attempt });
    SagaEngineCyberia.reviews.set(key, status === 'success' ? data : { problem: message });
    if (SagaEngineCyberia.workflow?._id === id) SagaEngineCyberia.paintMetadataReview();
  }

  /** Shows a workflow in every panel, at a view of it: Metadata by default. */
  static async select(id, view = null, tab = 'metadata-run') {
    if (!view) {
      const result = await CyberiaSagaWorkflowService.get({ id });
      if (result.status !== 'success') return notify(result.message, 'error');
      view = result.data;
    }
    Object.assign(SagaEngineCyberia, {
      workflow: view,
      sagaCode: '',
      report: null,
      reworking: null,
      adding: false,
      requested: { digest: '', keys: [] },
      cleanup: null,
    });
    SagaEngineCyberia.version++;
    setQueryParams({ workflow: view._id, saga: null }, { replace: true });
    SagaEngineCyberia.paintAll();
    SagaEngineCyberia.openTab(tab);
    SagaEngineCyberia.watch();
  }

  /** Shows the report of a saga of the served artifact, without a workflow. */
  static async selectSaga(code) {
    Object.assign(SagaEngineCyberia, {
      workflow: null,
      sagaCode: code,
      report: null,
      reworking: null,
      adding: false,
      requested: { digest: '', keys: [] },
      cleanup: null,
    });
    setQueryParams({ workflow: null, saga: code }, { replace: true });
    SagaEngineCyberia.paintAll();
    SagaEngineCyberia.selectView('completeness');
    await SagaEngineCyberia.loadReport();
  }

  /**
   * Takes the workflow view the server answered and repaints what changed. A new revision, check,
   * approval or exclusion, or a run that ends, makes the report stale: a report tab in view reads it
   * again, the others read it when they open. A new revision goes to the package editor unless it holds
   * unsaved changes.
   */
  static async changed(view) {
    const before = SagaEngineCyberia.workflow;
    SagaEngineCyberia.workflow = view;
    setSagaColors({ [view.sagaCode]: view.color });
    SagaEngineCyberia.version++;
    const differs = (read) => JSON.stringify(read(before)) !== JSON.stringify(read(view));
    const statuses = (workflow) => Object.keys(RUNS).map((kind) => workflow?.[`${kind}Run`]?.status);
    const revised = differs((workflow) => [
      workflow?.latest?.digest,
      workflow?.validation?.checkedAt,
      workflow?.approval?.at,
      workflow?.exclusions,
      statuses(workflow),
    ]);
    SagaEngineCyberia.paintTitle();
    SagaEngineCyberia.paintAreas();
    SagaEngineCyberia.paintWorkflow();
    SagaEngineCyberia.paintMetadataReview();
    SagaEngineCyberia.paintContext();
    SagaEngineCyberia.paintRuns();
    SagaEngineCyberia.paintTopology();
    SagaEngineCyberia.paintPublication();
    if (getQueryParams().tab === 'procedural-review') SagaEngineCyberia.paintProceduralReview();
    SagaPackage.refresh(view);
    if (before?.latest?.revision !== view.latest?.revision && !SagaPackage.dirty())
      SagaPackage.load({ ...view.candidates.at(-1), package: view.package });
    if (revised) {
      SagaEngineCyberia.report = null;
      if (REPORT_TABS.includes(getQueryParams().tab)) await SagaEngineCyberia.loadReport();
      else {
        SagaEngineCyberia.paintWorld();
        SagaEngineCyberia.paintReport();
        SagaEngineCyberia.paintGraphs();
        SagaEngineCyberia.paintReview();
      }
    } else {
      SagaEngineCyberia.paintWorld();
      SagaEngineCyberia.paintReview();
    }
    if (before?.stage !== view.stage || differs(statuses)) await SagaEngineCyberia.reloadCatalog();
    SagaEngineCyberia.watch();
  }

  /**
   * The state of each work area: the run and the review it covers, each with its phase state, and the
   * state of the area on its tab, so a moderator sees where work waits without opening it.
   */
  static paintAreas() {
    const phases = SagaEngineCyberia.workflow?.phases ?? [];
    for (const area of AREAS) {
      const own = phases.filter(({ id }) => area.phases.includes(id));
      const slot = s(`.saga-engine-area-state[data-area="${area.id}"]`);
      const button = s(`.${TABS} > .editor-tab-list > [data-tab="${area.id}"]`);
      if (own.length === 0) {
        slot?.replaceChildren();
        button?.removeAttribute('title');
        button?.querySelector('.saga-engine-area-mark')?.remove();
        continue;
      }
      const [stateLabel, stateIcon] = PHASE_STATES[areaState(own)];
      if (slot)
        slot.innerHTML = html`<div class="studio-form-row saga-engine-area-phases">
          ${own
            .map(({ label, status }) => {
              const [text, icon] = PHASE_STATES[status];
              return html`<span class="saga-engine-area-phase" data-status="${escapeHtml(status)}">
                <i class="${icon}" aria-hidden="true"></i> ${escapeHtml(label)}: ${escapeHtml(text)}
              </span>`;
            })
            .join('')}
        </div>`;
      if (!button) continue;
      button.title = `${area.label}: ${stateLabel}`;
      const mark = button.querySelector('.saga-engine-area-mark') ?? document.createElement('i');
      mark.className = `saga-engine-area-mark ${stateIcon}`;
      mark.setAttribute('aria-hidden', 'true');
      mark.dataset.state = areaState(own);
      button.append(mark);
    }
  }

  static paintAll() {
    SagaEngineCyberia.paintTitle();
    SagaEngineCyberia.paintAreas();
    SagaEngineCyberia.paintWorkflow();
    SagaEngineCyberia.paintMetadataReview();
    SagaEngineCyberia.paintContext();
    SagaEngineCyberia.paintRuns();
    SagaEngineCyberia.paintPackage();
    SagaEngineCyberia.paintWorld();
    SagaEngineCyberia.paintReport();
    SagaEngineCyberia.paintGraphs();
    SagaEngineCyberia.paintIntegration();
    SagaEngineCyberia.paintTopology();
    SagaEngineCyberia.paintReview();
    SagaEngineCyberia.paintPublication();
  }

  /**
   * The header of a workflow: its eight phases, each a link to its tab, the next action, and the controls
   * the current state takes. It paints again only when one of them changed, so the focus stays where it is.
   */
  static paintWorkflow() {
    const slot = s('.saga-engine-workflow');
    if (!slot) return;
    const { workflow, canMutate } = SagaEngineCyberia;
    if (!workflow) {
      slot.replaceChildren();
      delete slot.dataset.key;
      return;
    }
    const runs = Object.keys(RUNS).map((kind) => [kind, workflow[`${kind}Run`]]);
    const resettable = runs.filter(
      ([kind, run]) => RUN_STAGES[kind] && run && !SagaAutoRun.working(run) && !workflow.locks?.[RUN_STAGES[kind]],
    );
    const { stale } = workflow;
    const key = JSON.stringify([
      workflow._id,
      workflow.phases,
      workflow.next,
      resettable.map(([kind]) => kind),
      stale,
      canMutate,
    ]);
    if (slot.dataset.key === key) return;
    slot.dataset.key = key;
    const current = workflow.phases.find(({ status }) => status !== 'done') ?? workflow.phases.at(-1);
    const button = (name, icon, label, title, primary = false) =>
      html`<button
        type="button"
        class="studio-form-button saga-engine-${name}"
        title="${escapeHtml(title)}"
        ${primary ? 'style="font-weight: bold;"' : ''}
        ${canMutate ? '' : 'disabled'}
      >
        <i class="${icon}" aria-hidden="true"></i> ${label}
      </button>`;
    const version = (value) =>
      value === undefined
        ? 'not in the workflow'
        : value === null || value === ''
          ? 'none'
          : typeof value === 'number'
            ? `revision ${value}`
            : String(value)
                .replace(/^sha256:/, '')
                .slice(0, 12);
    slot.innerHTML = html`${
        stale
          ? html`<section class="saga-engine-stale" role="alert" aria-labelledby="saga-engine-stale-title">
              <h4 id="saga-engine-stale-title">
                <i class="fa-solid fa-link-slash" aria-hidden="true"></i> Stale: live content changed
              </h4>
              <div class="studio-form-hint">
                Live content this workflow depends on changed after its approval, on
                ${escapeHtml(new Date(stale.at).toLocaleString())}. Its approved stages stay readable, and no run,
                approval or publication continues. Reset the workflow: the new workflow reads the current live state.
              </div>
              <ul class="saga-engine-stale-changes" aria-label="Changed live dependencies">
                ${stale.changes
                  .map(
                    ({ message, expected, current }) =>
                      html`<li>
                        <strong>${escapeHtml(message)}</strong>
                        <span class="studio-form-hint">
                          · expected ${escapeHtml(version(expected))} · now ${escapeHtml(version(current))}</span
                        >
                      </li>`,
                  )
                  .join('')}
              </ul>
              ${button(
                'reset',
                'fa-solid fa-rotate-left',
                'Reset Workflow',
                'Start this workflow again at revision 1 on the current live state. Live content stays.',
                true,
              )}
            </section>`
          : ''
      }
      <ol class="saga-engine-phases" aria-label="Workflow phases">
        ${workflow.phases
          .map(({ id, label, status }) => {
            const [text, icon] = PHASE_STATES[status];
            return html`<li class="saga-engine-phase" data-status="${status}">
              <button
                type="button"
                class="saga-engine-phase-open"
                data-phase="${id}"
                ${id === current.id ? 'aria-current="step"' : ''}
                title="Open ${escapeHtml(label)}"
              >
                <strong>${escapeHtml(label)}</strong>
                <span><i class="${icon}" aria-hidden="true"></i> ${text}</span>
              </button>
            </li>`;
          })
          .join('')}
      </ol>
      <p class="saga-engine-next" role="status" aria-live="polite">Next: ${escapeHtml(workflow.next)}</p>
      <div class="studio-form-row" role="toolbar" aria-label="Workflow controls">
        ${resettable
          .map(([kind]) =>
            button(
              `reset-${kind}`,
              'fa-solid fa-broom',
              `Reset ${RUNS[kind].label}`,
              `Remove the plan and the events of the ${RUNS[kind].label}. The confirmation lists what it stops, supersedes and discards; revisions, earlier approvals and published records stay.`,
            ),
          )
          .join('')}
        ${
          stale
            ? ''
            : button(
                'reset',
                'fa-solid fa-rotate-left',
                'Reset workflow',
                'Start this workflow again at revision 1: the one way to change an approved stage. Live maps, worlds, universes, items, renders, quests, actions, dialogues and skills stay.',
              )
        }
        ${button(
          'remove',
          'fa-solid fa-trash-can',
          'Remove workflow',
          'Remove this workflow. Maps, items, renders, quests, actions, dialogues, skills and map populations stay.',
        )}
      </div>`;
    for (const phase of slot.querySelectorAll('.saga-engine-phase-open'))
      phase.onclick = () => SagaEngineCyberia.openTab(PHASE_TABS[phase.dataset.phase]);
    const on = (name, handler) => {
      const control = slot.querySelector(`.saga-engine-${name}`);
      if (control) control.onclick = handler;
    };
    for (const [kind] of resettable) on(`reset-${kind}`, () => SagaEngineCyberia.resetRun(kind));
    on('reset', () => SagaEngineCyberia.reset(workflow._id, workflow.sagaCode));
    on('remove', () => SagaEngineCyberia.remove(workflow._id, workflow.sagaCode));
  }

  /** Asks a confirmation in a dialog, and answers whether the moderator confirmed. */
  static async confirm(id, text, confirmLabel, danger = false) {
    const answer = await Modal.RenderConfirm({
      id,
      confirmLabel,
      danger,
      html: async () => html`<div class="in section-mp" style="text-align: left">${text}</div>`,
    });
    return answer.status === 'confirm';
  }

  /** Starts the workflow of the moderator on a saga again at revision 1, on Metadata; every resource of another domain stays. */
  static async reset(id, code) {
    if (
      !(await SagaEngineCyberia.confirm(
        'saga-engine-confirm-reset',
        html`<p><strong>Reset saga workflow?</strong></p>
          <p>
            Your workflow on <span class="studio-form-mono">${escapeHtml(code)}</span> starts again at revision 1: the
            seed of the content source, else its stable publication, else an empty package. Its revisions, proposals,
            validation, approvals, runs, topology candidate and stale state go, and each open map population its
            procedural run made is superseded: its drafts stay as history. The narrative context stays, and so does
            every live map, world, universe, item, render, quest, action and dialogue, published content and the
            workflows of other moderators. The new workflow reads the current live state. An empty package offers
            Generate Saga again, with the premise and the narrative options of its last generation to edit.
          </p>`,
        'Reset workflow',
        true,
      ))
    )
      return;
    const config = SagaEngineCyberia.workflow?._id === id ? SagaEngineCyberia.workflow.metadataRun?.config : null;
    const { status, data, message } = await CyberiaSagaWorkflowService.reset({ id });
    if (status !== 'success') return notify(message, 'error');
    if (config) SagaEngineCyberia.inputs.set(id, { prompt: config.prompt ?? '', narrative: narrativeOf(config) });
    notify(`Your workflow on ${code} starts again at revision 1.`);
    await SagaEngineCyberia.reloadCatalog();
    await SagaEngineCyberia.select(data._id, data);
  }

  /** Removes the workflow of the moderator on a saga; every resource of another domain stays. */
  static async remove(id, code) {
    if (
      !(await SagaEngineCyberia.confirm(
        'saga-engine-confirm-remove',
        html`<p><strong>Remove saga workflow?</strong></p>
          <p>
            This removes your workflow on <span class="studio-form-mono">${escapeHtml(code)}</span>: its revisions,
            generations, approval and runs. Existing maps, items, renders, quests, actions, dialogues, skills, map
            populations and item generations remain available, and so do the content source and the stored saga.
          </p>`,
        'Remove workflow',
        true,
      ))
    )
      return;
    const { status, message } = await CyberiaSagaWorkflowService.remove({ id });
    if (status !== 'success') return notify(message, 'error');
    notify(`Your workflow on ${code} is removed. Every map, item, quest and action stays.`);
    if (SagaEngineCyberia.workflow?._id === id) {
      clearTimeout(SagaEngineCyberia.timer);
      Object.assign(SagaEngineCyberia, { workflow: null, sagaCode: '', report: null });
      setQueryParams({ workflow: null, saga: null, tab: null }, { replace: true });
      SagaEngineCyberia.paintAll();
      SagaEngineCyberia.selectView('workspace');
    }
    await SagaEngineCyberia.reloadCatalog();
  }

  /**
   * The metadata review of the newest revision: its validation with the blocking findings and warnings,
   * grouped by owner, the operations its state allows, the one operation of the revision with its
   * proposal, and the way to the Procedural Auto Run once the revision is approved. An empty package
   * takes one generation entry point, Generate Saga (Retry generation after a run that left it empty),
   * with its premise and narrative options; while it runs, its progress shows below. Any other package
   * shows Refine package: Repair, Add Content, Rework and Clean Package, and Repair is off only when the
   * validation finds nothing it takes. A recommendation an addition meets joins the request of the next
   * addition. Every state comes from the workflow the server answered.
   * @param {boolean} [force] - Paints again a review that shows the same state.
   */
  static paintMetadataReview(force = false) {
    const slot = s('.saga-engine-metadata-review');
    if (!slot) return;
    const { workflow, canMutate, reworking, adding, applying } = SagaEngineCyberia;
    if (!workflow) {
      slot.replaceChildren();
      delete slot.dataset.key;
      return;
    }
    if (reworking) {
      if (slot.dataset.key === 'rework') return;
      slot.dataset.key = 'rework';
      slot.innerHTML = SagaEngineCyberia.reworkHtml();
      slot.querySelector('.saga-engine-rework-start').onclick = () => SagaEngineCyberia.startRework();
      slot.querySelector('.saga-engine-rework-back').onclick = () => SagaEngineCyberia.closeRework();
      return;
    }
    const requested = SagaEngineCyberia.requestedKeys();
    const { latest, approved, capabilities } = workflow;
    const checked = workflow.validation?.digest === latest?.digest ? workflow.validation : null;
    const warnings = checked?.warnings ?? [];
    if (adding) {
      const key = JSON.stringify(['addition', latest?.digest, requested]);
      if (slot.dataset.key === key) return;
      slot.dataset.key = key;
      slot.innerHTML = SagaEngineCyberia.additionHtml(warnings.filter(({ key: row }) => requested.includes(row)));
      slot.querySelector('.saga-engine-addition-start').onclick = () => SagaEngineCyberia.startAddition();
      slot.querySelector('.saga-engine-addition-back').onclick = () => SagaEngineCyberia.closeAddition();
      for (const control of slot.querySelectorAll('[data-unrequest]'))
        control.onclick = () => {
          SagaEngineCyberia.requested = {
            digest: latest.digest,
            keys: requested.filter((entry) => entry !== control.dataset.unrequest),
          };
          control.closest('li').remove();
          const left = SagaEngineCyberia.requestedKeys().length;
          slot.querySelector('.saga-engine-addition-count').textContent = String(left);
          slot.dataset.key = JSON.stringify(['addition', latest.digest, SagaEngineCyberia.requestedKeys()]);
        };
      return;
    }
    const working = SagaAutoRun.working(workflow.metadataRun);
    const last = workflow.generations.findLast((generation) => generation.operation) ?? null;
    const operation =
      last && (last.status === 'proposed' || last.newest === latest?.revision || last.candidate === latest?.revision)
        ? last
        : null;
    const active = ['queued', 'running'].includes(operation?.status);
    const proposal = operation?.status === 'proposed' && operation.newest === latest?.revision ? operation : null;
    const review = proposal ? SagaEngineCyberia.reviews.get(`${workflow._id}:${proposal.attempt}`) : undefined;
    const empty = latest?.definitions === 0;
    const holds = AUTO_RUN_HOLDS.includes(workflow.metadataRun?.status);
    const initial = empty && !holds && !workflow.locks?.metadata ? SagaEngineCyberia.initialInputs(workflow) : null;
    const { cleanup, cleaning } = SagaEngineCyberia;
    const dirty = SagaPackage.dirty();
    const repairable = !checked || checked.repairs > 0;
    const key = JSON.stringify([
      initial,
      workflow._id,
      latest?.digest,
      checked,
      approved,
      workflow.locks?.metadata,
      working,
      canMutate,
      operation && [
        operation.attempt,
        operation.status,
        operation.error?.message,
        operation.activity,
        operation.heartbeatAt,
      ],
      review,
      requested,
      applying,
      cleanup,
      cleaning,
      dirty,
    ]);
    if (!force && slot.dataset.key === key) return;
    slot.dataset.key = key;
    if (proposal && review === undefined) SagaEngineCyberia.loadReview(proposal.attempt);
    const findings = checked?.findings ?? [];
    const plural = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;
    const state = !latest
      ? 'No revision yet: write a package in Semantic package, or generate one with AI.'
      : empty && holds
        ? `Generate Saga works on revision ${latest.revision}: its progress is below. Validate its revision when it ends.`
        : initial
          ? `Revision ${latest.revision} of saga ${workflow.sagaCode} is empty. Generate the saga with AI, or write its package in Semantic package and validate it.`
          : approved
            ? `Revision ${latest.revision} is valid and approved${warnings.length > 0 ? `, with ${plural(warnings.length, 'warning')}` : ''}.${workflow.locks?.metadata ? ` ${workflow.locks.metadata}.` : ''}`
            : checked
              ? `Revision ${latest.revision} has ${plural(findings.length, 'blocking finding')} and ${plural(warnings.length, 'warning')}. ${
                  repairable
                    ? 'Repair them with AI, or correct them by hand, then validate again.'
                    : 'Repair with AI takes none of them: open the editor each group names.'
                }`
              : `Revision ${latest.revision} is not validated yet.`;
    const locked = !canMutate || !capabilities?.sources || working || !latest || cleaning || workflow.locks?.metadata;
    const aiLocked = locked || active || applying !== null;
    const button = (name, icon, label, { disabled = false, primary = false, title = '' } = {}) =>
      html`<button
        type="button"
        class="studio-form-button saga-engine-${name}"
        ${primary ? 'style="font-weight: bold;"' : ''}
        ${title ? `title="${escapeHtml(title)}"` : ''}
        ${disabled ? 'disabled' : ''}
      >
        <i class="${icon}" aria-hidden="true"></i> ${label}
      </button>`;
    const busy = working
      ? 'Generate Saga works on this saga'
      : active
        ? `${SAGA_OPERATIONS[operation.operation].label} runs on revision ${operation.newest}`
        : '';
    const entries = [
      ...findings.map((entry) => ({ ...entry, label: 'Blocks' })),
      ...warnings.map((entry) => ({ ...entry, label: 'Warning' })),
    ].map((entry, index) => ({ ...entry, index }));
    const owners = Map.groupBy(entries, ({ ownerDomain }) => ownerDomain || 'saga-package');
    const findingHtml = (entry) =>
      html`<li>
        <strong>${entry.label}</strong>
        <button type="button" class="saga-package-link" data-finding="${entry.index}">${escapeHtml(entry.id)}</button>
        ${escapeHtml(entry.message)}
        ${
          entry.addable && !empty
            ? html`<button
                type="button"
                class="studio-form-button saga-engine-request"
                data-request="${escapeHtml(entry.key)}"
                aria-pressed="${requested.includes(entry.key)}"
                ${aiLocked ? 'disabled' : ''}
              >
                <i
                  class="fa-solid ${requested.includes(entry.key) ? 'fa-circle-minus' : 'fa-circle-plus'}"
                  aria-hidden="true"
                ></i>
                ${requested.includes(entry.key) ? 'Remove from request' : 'Add to request'}
              </button>`
            : ''
        }
      </li>`;
    const ownerHtml = ([owner, list]) => {
      const hint = ownerHint(owner, list);
      const editor = list.find(({ link }) => link && link.view !== 'package');
      return html`<section class="saga-engine-finding-group" data-owner="${escapeHtml(owner)}">
        <h5 class="saga-engine-findings-owner">${escapeHtml(FINDING_OWNERS[owner] ?? owner)} · ${list.length}</h5>
        ${hint ? html`<p class="studio-form-hint saga-engine-owner">${escapeHtml(hint)}</p>` : ''}
        ${
          editor && owner !== 'saga-package'
            ? html`<button
                type="button"
                class="studio-form-button saga-engine-owner-open"
                data-editor="${editor.index}"
              >
                <i class="fa-solid fa-arrow-up-right-from-square" aria-hidden="true"></i>
                Open ${escapeHtml(EDITOR_NAMES[editor.link.view] ?? 'its editor')}
              </button>`
            : ''
        }
        <ul class="saga-engine-findings" aria-label="${escapeHtml(FINDING_OWNERS[owner] ?? owner)} findings">
          ${list.map(findingHtml).join('')}
        </ul>
      </section>`;
    };
    const refine =
      workflow.locks?.metadata || empty
        ? ''
        : html`<div class="studio-form-row saga-engine-refine" role="toolbar" aria-label="Refine package">
            <span class="studio-form-hint">Refine package</span>
            ${button('ai-repair', 'fa-solid fa-screwdriver-wrench', 'Repair with AI', {
              disabled: aiLocked || !repairable,
              title:
                busy ||
                (repairable
                  ? 'Fix the findings with the smallest change'
                  : `Revision ${latest.revision} has no finding Repair with AI takes`),
            })}
            ${button(
              'ai-addition',
              'fa-solid fa-square-plus',
              `Add Content with AI${requested.length > 0 ? ` (${requested.length})` : ''}`,
              { disabled: aiLocked, title: busy || 'Extend the saga as you ask, in the narrative it holds' },
            )}
            ${button('ai-rework', 'fa-solid fa-wand-magic-sparkles', 'Rework with AI', {
              disabled: aiLocked,
              title: busy || 'Redesign the package as you ask',
            })}
            ${button('clean', 'fa-solid fa-broom', 'Clean Package', {
              disabled: aiLocked || dirty || cleanup?.loading,
              title:
                busy ||
                (dirty
                  ? 'Save the editor first: the cleanup reads the newest revision'
                  : 'Preview the definitions it proves unused, with no LLM: nothing changes until you apply it'),
            })}
          </div>`;
    slot.innerHTML = html`${group(
      'Metadata review',
      'fa-solid fa-list-check',
      html`${
          empty
            ? ''
            : html`<div class="studio-form-hint">
                Validate checks the newest revision with no LLM: a blocking finding stops it, a warning informs. Refine
                package changes it: Repair with AI fixes findings with the smallest change, Add Content with AI adds
                what you ask, Rework with AI redesigns the package, and each ends in a proposal you accept or reject.
                Clean Package removes, with no LLM, each definition it proves unused.
              </div>`
        }
        <p class="saga-engine-review-state" role="status" aria-live="polite">${escapeHtml(state)}</p>
        ${initial ? SagaEngineCyberia.initialHtml(initial, { locked: locked || active || applying !== null }) : ''}
        ${checked?.readiness ? SagaEngineCyberia.inputHtml(checked) : ''}
        <div class="studio-form-row" role="toolbar" aria-label="Metadata review">
          ${
            approved
              ? button('continue', 'fa-solid fa-wand-magic-sparkles', 'Continue to Procedural', { primary: true })
              : button('validate', 'fa-solid fa-list-check', `Validate revision ${latest?.revision ?? ''}`, {
                  primary: !empty,
                  disabled: locked,
                  title: working
                    ? 'Generate Saga works: validate its revision once it ends'
                    : empty
                      ? 'Validate the package you write in Semantic package, with no LLM'
                      : 'Validate with no LLM',
                })
          }
          ${button('open-package', 'fa-solid fa-file-code', 'Open Semantic package')}
        </div>
        ${refine} ${operation ? SagaEngineCyberia.operationHtml(operation, review) : ''}
        ${cleanup ? SagaEngineCyberia.cleanupHtml(cleanup, { locked: aiLocked }) : ''}
        ${
          entries.length > 0
            ? html`<h4 class="saga-engine-findings-title">
                  Validation of revision ${checked.revision}${proposal ? ', the current revision' : ''}
                </h4>
                ${[...owners].map(ownerHtml).join('')}`
            : ''
        }`,
    )}`;
    for (const link of slot.querySelectorAll('[data-finding]'))
      link.onclick = () =>
        SagaEngineCyberia.follow({ view: 'package', path: entries[Number(link.dataset.finding)].path });
    for (const control of slot.querySelectorAll('[data-editor]'))
      control.onclick = () => SagaEngineCyberia.follow(entries[Number(control.dataset.editor)].link);
    for (const control of slot.querySelectorAll('[data-request]'))
      control.onclick = () => SagaEngineCyberia.toggleRequested(control.dataset.request);
    for (const control of slot.querySelectorAll('.saga-engine-generation-action'))
      control.onclick = () =>
        SagaEngineCyberia.generationAction(control.dataset.action, Number(control.dataset.attempt));
    const on = (name, handler) => {
      const control = slot.querySelector(`.saga-engine-${name}`);
      if (control) control.onclick = handler;
    };
    on('validate', () => SagaPackage.validate());
    on('continue', () => SagaEngineCyberia.selectView('procedural-run'));
    on('initial-start', () => SagaEngineCyberia.startInitial());
    on('ai-repair', () => SagaEngineCyberia.repair());
    on('ai-addition', () => SagaEngineCyberia.openAddition());
    on('ai-rework', () => SagaEngineCyberia.openRework());
    on('clean', () => SagaEngineCyberia.previewCleanup());
    on('cleanup-apply', () => SagaEngineCyberia.applyCleanup());
    on('cleanup-close', () => {
      SagaEngineCyberia.cleanup = null;
      SagaEngineCyberia.paintMetadataReview();
    });
    for (const link of slot.querySelectorAll('.saga-engine-cleanup [data-definition]'))
      link.onclick = () => SagaEngineCyberia.follow({ view: 'package', definition: link.dataset.definition });
    on('open-package', () => SagaEngineCyberia.selectView('package'));
  }

  /**
   * The procedural input of a validation: whether every item the revision needs has an identity, how
   * many items get each render strategy, the items the validation bound from the content artifact, and
   * each item by its strategy.
   * @param {{readiness:{ready:boolean, counts:Object<string,number>, items:Object[]}, prepared?:Object[]}} validation
   * @returns {string}
   */
  static inputHtml({ readiness, prepared = [] }) {
    const { ready, counts, items } = readiness;
    const summary = Object.entries(RENDER_STRATEGIES)
      .filter(([strategy]) => counts[strategy] > 0)
      .map(([strategy, label]) => `${counts[strategy]} · ${label}`)
      .join(' · ');
    return html`<section class="saga-engine-input" aria-label="Procedural input">
      <h4>
        <i class="fa-solid ${ready ? 'fa-circle-check' : 'fa-circle-exclamation'}" aria-hidden="true"></i>
        Procedural input: ${ready ? 'ready' : `not ready · ${counts.invalid} item(s) have no identity`}
      </h4>
      <div class="studio-form-hint">
        ${escapeHtml(summary || 'No item needs a render')}. The Procedural Auto Run gives each item a render by its
        strategy, with no LLM and no approval: its existing artwork, else a Genesis Template of its type, else a
        mutation of a live definition of its type, else its primitive fallback.
      </div>
      ${
        prepared.length > 0
          ? html`<div class="studio-form-hint">
              Validate bound ${prepared.length} item(s) to the definition their source holds, with no render:
              ${escapeHtml(prepared.map(({ itemId, source }) => `${itemId} (${source})`).join(', '))}.
            </div>`
          : ''
      }
      <details>
        <summary>Items by render strategy</summary>
        <ul class="saga-engine-input-items">
          ${items
            .map(
              ({ itemId, itemType, source, strategy }) =>
                html`<li>
                  <strong>${escapeHtml(itemId)}</strong> ${escapeHtml(itemType || 'unknown type')} ·
                  ${escapeHtml(source)} · ${escapeHtml(RENDER_STRATEGIES[strategy])}
                </li>`,
            )
            .join('')}
        </ul>
      </details>
    </section>`;
  }

  /**
   * The one AI operation of the newest revision, in the state the server holds: queued or running with
   * its stage, its proposal with what it changes and its findings against the revision it read, applied
   * and validated, stale, rejected, or why it stopped. A proposal shows only once the server holds it.
   */
  static operationHtml(operation, review) {
    const { attempt, status, newest } = operation;
    const { workflow, applying } = SagaEngineCyberia;
    const words = SAGA_OPERATIONS[operation.operation];
    const latest = workflow.latest.revision;
    const action = (name, icon, label, { primary = false, disabled = false } = {}) =>
      html`<button
        type="button"
        class="studio-form-button saga-engine-generation-action"
        data-action="${name}"
        data-attempt="${attempt}"
        ${primary ? 'style="font-weight: bold;"' : ''}
        ${disabled ? 'disabled' : ''}
      >
        <i class="${icon}" aria-hidden="true"></i> ${label}
      </button>`;
    const card = (body, { role = 'status', label = '' } = {}) =>
      html`<div
        class="studio-form-card saga-engine-operation"
        role="${role}"
        ${role === 'status' ? 'aria-live="polite"' : ''}
        ${label ? `aria-label="${escapeHtml(label)}"` : ''}
      >
        ${body}
      </div>`;
    const spinner = html`<i class="fa-solid fa-circle-notch saga-engine-busy" aria-hidden="true"></i>`;
    const activity = SagaActivity.html(operation);
    if (['queued', 'running'].includes(status))
      return card(
        html`${spinner} <strong>${escapeHtml(`${words.running} revision ${newest}…`)}</strong> Its proposal comes here
          when it ends. ${action('cancel', 'fa-solid fa-stop', 'Cancel')} ${activity}`,
      );
    if (status === 'completed' && operation.candidate === latest)
      return card(
        html`<i class="fa-solid fa-circle-check" aria-hidden="true"></i>
          <strong>${escapeHtml(`${words.label} accepted as revision ${latest}.`)}</strong> The validation below reads
          revision ${latest}. ${activity}`,
      );
    if (status === 'rejected')
      return card(
        html`<strong>${escapeHtml(`${words.proposal} rejected:`)}</strong> revision ${latest} stays. ${activity}`,
      );
    const outcome = operation.outcome && REPAIR_OUTCOMES[operation.outcome.status];
    if (operation.error?.code === 'unchanged')
      return card(
        html`<i class="fa-solid fa-circle-info" aria-hidden="true"></i>
          <strong>${escapeHtml(`${words.label} · ${outcome ?? 'Changed nothing'}:`)}</strong> no proposal, and revision
          ${newest} stays. ${escapeHtml(operation.error.message)}. ${activity}`,
        { label: outcome ? `${words.label}: ${outcome}` : '' },
      );
    if (operation.error?.code === 'unresolved')
      return card(
        html`<i class="fa-solid fa-circle-xmark" aria-hidden="true"></i>
          <strong>${escapeHtml(`${words.label} · ${outcome}:`)}</strong> no proposal, and revision ${newest} stays.
          ${escapeHtml(operation.error.message)}. ${activity}`,
        { role: 'alert', label: `${words.label}: ${outcome}` },
      );
    if (status === 'failed' || status === 'cancelled') {
      const resumable = status === 'cancelled' || (status === 'failed' && operation.error?.retryable);
      return card(
        html`<strong>${escapeHtml(`${words.label} of revision ${newest}`)}</strong>
          ${escapeHtml(status)}${operation.error?.message ? `: ${escapeHtml(operation.error.message)}` : ''}.
          ${resumable ? action('retry', 'fa-solid fa-rotate-right', 'Resume') : ''} ${activity}`,
        { role: 'alert' },
      );
    }
    if (status !== 'proposed') return '';
    if (newest !== latest)
      return card(
        html`<strong>${escapeHtml(`${words.proposal} is stale:`)}</strong> it reads revision ${newest}, and revision
          ${latest} is newer. Reject it, then start the ${escapeHtml(words.label.toLowerCase())} again on revision
          ${latest}. ${action('reject', 'fa-solid fa-xmark', 'Reject Proposal')}`,
        { role: 'alert' },
      );
    if (applying === attempt)
      return card(
        html`${spinner}
          <strong
            >${escapeHtml(`Applying the ${words.proposal.toLowerCase()} as revision ${newest + 1} and validating it…`)}</strong
          >`,
      );
    const call = operation.steps.find(
      (step) => step.call?.template === operation.operation && step.call.respondedAt,
    )?.call;
    const ids = (label, list = []) =>
      list.length > 0 ? html`<li><strong>${label}</strong> ${escapeHtml(list.join(', '))}</li>` : '';
    const findingList = (title, list) =>
      list.length > 0
        ? html`<h5>${title} (${list.length})</h5>
            <ul class="saga-engine-findings">
              ${list
                .slice(0, 8)
                .map(
                  ({ id, message, level }) =>
                    html`<li>
                      <strong>${level === 'error' ? 'Blocks' : 'Warning'}</strong> ${escapeHtml(id)}
                      ${escapeHtml(message)}
                    </li>`,
                )
                .join('')}
              ${list.length > 8 ? html`<li class="studio-form-hint">And ${list.length - 8} more.</li>` : ''}
            </ul>`
        : '';
    const asked = operation.operation === 'addition' ? 'recommendation' : 'finding';
    const checks = !review
      ? html`<p class="studio-form-hint" role="status">${spinner} Checking the proposal with no LLM…</p>`
      : review.problem
        ? html`<p class="studio-form-dirty" role="alert">${escapeHtml(review.problem)}</p>`
        : html`<p>
              ${review.changes.total} changed path${review.changes.total === 1 ? '' : 's'} from revision
              ${review.revision}.
              ${
                review.ok
                  ? 'The proposal passes every metadata gate.'
                  : `The proposal keeps ${review.errors.length} blocking finding${review.errors.length === 1 ? '' : 's'}: accept it and fix ${review.errors.length === 1 ? 'it' : 'them'} by hand, or reject it.`
              }
            </p>
            ${
              review.outcome.asked > 0
                ? html`<p class="saga-engine-outcome" data-outcome="${review.outcome.status}">
                    <strong
                      >${
                        review.outcome.status === 'all'
                          ? 'Fully resolved:'
                          : review.outcome.status === 'some'
                            ? 'Partially resolved:'
                            : 'Not resolved:'
                      }</strong
                    >
                    it clears ${review.outcome.resolved} of the ${review.outcome.asked}
                    ${asked}${review.outcome.asked === 1 ? '' : 's'} of its request. The accepted revision shows each
                    one cleared only when its validation finds it so.
                  </p>`
                : ''
            }
            ${
              review.unresolved.length > 0
                ? html`<h5>What the LLM could not resolve (${review.unresolved.length})</h5>
                    <ul class="saga-engine-findings">
                      ${review.unresolved
                        .map(
                          ({ definition, reason }) =>
                            html`<li><strong>${escapeHtml(definition)}</strong> ${escapeHtml(reason)}</li>`,
                        )
                        .join('')}
                    </ul>`
                : ''
            }
            ${findingList(`Findings of revision ${review.revision} it resolves`, review.findings.resolved)}
            ${findingList(`Findings of revision ${review.revision} it keeps`, review.findings.remaining)}
            ${findingList('New findings of the proposal', review.findings.introduced)}
            ${
              review.conflicts.length > 0
                ? html`<h5>Conflicts it leaves to you (${review.conflicts.length})</h5>
                    <ul class="saga-engine-findings">
                      ${review.conflicts
                        .map(
                          ({ definition, conflict, resolution }) =>
                            html`<li>
                              <strong>${escapeHtml(definition)}</strong> ${escapeHtml(conflict)}
                              ${resolution ? html`<span class="studio-form-hint">${escapeHtml(resolution)}</span>` : ''}
                            </li>`,
                        )
                        .join('')}
                    </ul>`
                : ''
            }`;
    return card(
      html`<strong>${escapeHtml(`${words.proposal} · from revision ${newest}`)}</strong>
        ${outcome ? html`<span class="studio-form-chip saga-engine-outcome-status">${escapeHtml(outcome)}</span>` : ''}
        waits for your review.
        ${
          call
            ? html`<ul class="saga-engine-changes">
                ${ids('Added', call.added)} ${ids('Changed', call.changed)} ${ids('Removed', call.removed)}
              </ul>`
            : html`<p class="studio-form-hint">No LLM call: the schema migration and the composition repairs alone.</p>`
        }
        ${checks}
        <div class="studio-form-row" role="toolbar" aria-label="${escapeHtml(words.proposal)}">
          ${action('accept', 'fa-solid fa-check', `${words.accept} as revision ${newest + 1}`, { primary: true })}
          ${action('propose', 'fa-solid fa-file-pen', 'Open in Semantic package')}
          ${action('reject', 'fa-solid fa-xmark', 'Reject Proposal')}
        </div>
        ${activity}`,
      { role: 'region', label: `${words.proposal} of revision ${newest}` },
    );
  }

  /**
   * The cleanup preview of the newest revision, with no LLM: the count of each usage, what it removes and
   * why, what it keeps that a moderator reads first, the references it moves or drops, the dialogues of the
   * package, and the content check of the cleaned package. A revision with nothing safe to remove says
   * why each definition the validation may report stays, and offers no apply. Every count comes from the
   * preview the server answered.
   * @param {Object} cleanup - The preview the server answered, or `{ loading: true }`.
   * @param {{locked:boolean}} params - Whether another operation holds the workflow.
   * @returns {string}
   */
  static cleanupHtml(cleanup, { locked }) {
    const { workflow, cleaning } = SagaEngineCyberia;
    const card = (body) =>
      html`<section class="studio-form-card saga-engine-operation saga-engine-cleanup" aria-label="Clean Package">
        ${body}
      </section>`;
    if (cleanup.loading)
      return card(
        html`<h4>Clean Package</h4>
          <p class="studio-form-hint" role="status">
            <i class="fa-solid fa-circle-notch saga-engine-busy" aria-hidden="true"></i> Reading the usage of each
            definition…
          </p>`,
      );
    const stale = workflow.latest?.revision !== cleanup.revision;
    const of = (usages) => cleanup.definitions.filter(({ usage }) => usages.includes(usage));
    const entries = (title, list) =>
      list.length > 0
        ? html`<h5>${title} (${list.length})</h5>
            <ul class="saga-engine-findings">
              ${list
                .map(
                  ({ id, usage, reason, survivor }) =>
                    html`<li>
                      <strong>${escapeHtml(CLEANUP_USAGES[usage])}</strong>
                      <button type="button" class="saga-package-link" data-definition="${escapeHtml(id)}">
                        ${escapeHtml(id)}
                      </button>
                      ${survivor ? html`→ <code>${escapeHtml(survivor)}</code>` : ''} ${escapeHtml(reason)}
                    </li>`,
                )
                .join('')}
            </ul>`
        : '';
    const { counts } = cleanup;
    const plural = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;
    const tally = Object.entries(CLEANUP_USAGES)
      .filter(([usage]) => counts[usage] > 0)
      .map(([usage, label]) => html`<li><strong>${counts[usage]}</strong> ${escapeHtml(label)}</li>`)
      .join('');
    const kept = [
      counts.referenced > 0 &&
        `${plural(counts.referenced, 'definition')} no gameplay path uses ${counts.referenced === 1 ? 'stays' : 'stay'}: another definition names ${counts.referenced === 1 ? 'it' : 'each one'}, and the validation reports ${counts.referenced === 1 ? 'it' : 'them'}.`,
      counts['usage-unknown'] > 0 &&
        `${plural(counts['usage-unknown'], 'definition')} no path of this saga uses ${counts['usage-unknown'] === 1 ? 'stays' : 'stay'}: ${counts['usage-unknown'] === 1 ? 'its' : 'their'} external usage could not be verified.`,
      counts['possible-duplicate'] > 0 &&
        `${plural(counts['possible-duplicate'], 'possible duplicate')} ${counts['possible-duplicate'] === 1 ? 'stays' : 'stay'}: the cleanup merges only identical definitions it proves safe.`,
    ].filter(Boolean);
    const applicable = cleanup.check.ok && !stale && !locked;
    return card(
      html`<h4 tabindex="-1">Clean Package · revision ${cleanup.revision}</h4>
        ${
          stale
            ? html`<p class="studio-form-dirty" role="status">
                Revision ${workflow.latest?.revision} is newer: click Clean Package to preview it.
              </p>`
            : ''
        }
        <p role="status">
          ${
            cleanup.proposal
              ? html`<strong>${plural(counts.before - counts.after, 'definition')} to remove.</strong> ${counts.before}
                  definitions now, ${counts.after} after the cleanup. Nothing changes until you apply it.`
              : html`<strong>No safe removals found.</strong>
                  ${kept.length > 0 ? '' : `Each of the ${counts.before} definitions is used in the saga or outside it.`}`
          }
          ${kept.map(escapeHtml).join(' ')}
        </p>
        <ul class="saga-engine-changes" aria-label="Usage of the ${counts.before} definitions">
          ${tally}
        </ul>
        <p class="studio-form-hint">
          The cleanup removes definitions only. A recommendation of the validation, such as a market, is no definition:
          it never adds or removes one.
        </p>
        ${entries('Removes', of(CLEANUP_REMOVED))} ${entries('Keeps', of(CLEANUP_NOTED))}
        ${
          cleanup.rewrites.length > 0
            ? html`<h5>References it changes (${cleanup.rewrites.length})</h5>
                <ul class="saga-engine-findings">
                  ${cleanup.rewrites
                    .map(
                      ({ id, field, from, to }) =>
                        html`<li>
                          <code>${escapeHtml(id)}</code> ${escapeHtml(field)}: <code>${escapeHtml(from)}</code>
                          ${to ? html`→ <code>${escapeHtml(to)}</code>` : 'dropped'}
                        </li>`,
                    )
                    .join('')}
                </ul>`
            : ''
        }
        ${
          cleanup.references.length > 0
            ? html`<p class="studio-form-hint">
                No definition names these references after it: ${escapeHtml(cleanup.references.join(', '))}. They go
                too.
              </p>`
            : ''
        }
        ${
          cleanup.dialogues.length > 0
            ? html`<h5>Unused dialogues (${cleanup.dialogues.length})</h5>
                <ul class="saga-engine-findings">
                  ${cleanup.dialogues
                    .map(
                      ({ code, definition, removed }) =>
                        html`<li>
                          <code>${escapeHtml(code)}</code>
                          ${escapeHtml(
                            removed
                              ? `It goes with ${definition}.`
                              : definition
                                ? `It stays, because ${definition} stays.`
                                : 'No definition of the package makes it.',
                          )}
                        </li>`,
                    )
                    .join('')}
                </ul>`
            : ''
        }
        ${
          cleanup.check.ok
            ? ''
            : html`<p class="studio-form-dirty" role="alert">
                The cleaned package fails the content rules: ${escapeHtml(cleanup.check.findings[0].message)}
              </p>`
        }
        ${
          cleanup.complete
            ? ''
            : html`<p class="studio-form-hint">
                This host cannot read every external source (the content artifact or an instance snapshot): a definition
                no path uses keeps its usage unknown, and the cleanup never removes it.
              </p>`
        }
        <div class="studio-form-row" role="toolbar" aria-label="Clean Package">
          ${
            cleanup.proposal
              ? html`<button
                  type="button"
                  class="studio-form-button saga-engine-cleanup-apply"
                  style="font-weight: bold;"
                  ${applicable && !cleaning ? '' : 'disabled'}
                  ${cleaning ? 'aria-busy="true"' : ''}
                >
                  <i
                    class="fa-solid ${cleaning ? 'fa-circle-notch saga-engine-busy' : 'fa-broom'}"
                    aria-hidden="true"
                  ></i>
                  ${
                    cleaning
                      ? `Applying as revision ${cleanup.revision + 1} and validating it…`
                      : `Apply as revision ${cleanup.revision + 1}`
                  }
                </button>`
              : ''
          }
          <button type="button" class="studio-form-button saga-engine-cleanup-close" ${cleaning ? 'disabled' : ''}>
            <i class="fa-solid fa-xmark" aria-hidden="true"></i> Close
          </button>
        </div>`,
    );
  }

  /** Reads the cleanup preview of the newest revision, with no LLM: the server changes nothing. */
  static async previewCleanup() {
    const { workflow } = SagaEngineCyberia;
    if (!workflow || SagaEngineCyberia.cleanup?.loading) return;
    SagaEngineCyberia.cleanup = { loading: true };
    SagaEngineCyberia.paintMetadataReview();
    const result = await CyberiaSagaWorkflowService.cleanup({ id: workflow._id }).catch((error) => ({
      status: 'error',
      message: error.message,
    }));
    if (SagaEngineCyberia.workflow?._id !== workflow._id) return;
    SagaEngineCyberia.cleanup = result.status === 'success' ? result.data : null;
    if (result.status !== 'success') notify(result.message, result.code === 409 ? 'warning' : 'error');
    SagaEngineCyberia.paintMetadataReview();
    s('.saga-engine-cleanup h4')?.focus();
  }

  /** Saves the previewed cleanup as the next revision; the server validates it at once. */
  static async applyCleanup() {
    const { cleanup, workflow, cleaning } = SagaEngineCyberia;
    if (!cleanup?.proposal || cleaning) return;
    SagaEngineCyberia.cleaning = true;
    SagaEngineCyberia.paintMetadataReview();
    const { status, data, message } = await CyberiaSagaWorkflowService.applyCleanup({
      id: workflow._id,
      revision: cleanup.revision,
      proposal: cleanup.proposal,
    })
      .catch((error) => ({ status: 'error', message: error.message }))
      .finally(() => {
        SagaEngineCyberia.cleaning = false;
      });
    if (status !== 'success') {
      SagaEngineCyberia.paintMetadataReview(true);
      return notify(message, 'error');
    }
    SagaEngineCyberia.cleanup = null;
    await SagaEngineCyberia.changed(data);
    const { latest, validation } = data;
    notify(
      validation.ok
        ? `The cleaned package is revision ${latest.revision}: valid and approved`
        : `The cleaned package is revision ${latest.revision}, with ${validation.findings.length} blocking finding(s)`,
      validation.ok ? 'success' : 'warning',
    );
  }

  /** The Add Content workspace: what to add, and the recommendations of the newest revision its request meets. */
  static additionHtml(recommendations) {
    const { workflow } = SagaEngineCyberia;
    const revision = workflow.latest?.revision;
    return html`<section class="saga-engine-rework saga-engine-addition" aria-labelledby="saga-engine-addition-title">
      <h3 id="saga-engine-addition-title">
        <i class="fa-solid fa-square-plus" aria-hidden="true"></i> Add Content with AI
      </h3>
      <p class="studio-form-hint">
        The LLM reads the whole package of revision ${revision} and adds what you ask for. It keeps the name, the story,
        the factions, the naming and every definition of the saga, and it removes nothing. It asks for no narrative
        option: the package gives them. Nothing changes until you accept its proposal.
      </p>
      <label class="studio-form-field"
        ><span>What would you like to add?</span
        ><textarea
          class="saga-engine-addition-instruction"
          rows="6"
          aria-describedby="saga-engine-addition-hint"
        ></textarea
        ><span class="studio-form-hint" id="saga-engine-addition-hint"
          >For example: add a new map connected to the saga progression; add two hostile characters with working
          weapons; add more crafting recipes with the resources of the saga.</span
        >
      </label>
      <h4>
        Recommendations in this request: <span class="saga-engine-addition-count">${recommendations.length}</span>
      </h4>
      ${
        recommendations.length > 0
          ? html`<ul class="saga-engine-findings saga-engine-addition-findings">
              ${recommendations
                .map(
                  ({ key, id, message }) =>
                    html`<li>
                      <strong>${escapeHtml(id)}</strong> ${escapeHtml(message)}
                      <button type="button" class="studio-form-button" data-unrequest="${escapeHtml(key)}">
                        <i class="fa-solid fa-circle-minus" aria-hidden="true"></i> Remove
                      </button>
                    </li>`,
                )
                .join('')}
            </ul>`
          : html`<p class="studio-form-hint">
              No recommendation in this request. Choose Add to request on a recommendation in Metadata review, or
              describe what to add.
            </p>`
      }
      <div class="saga-engine-rework-actions" role="toolbar" aria-label="Add Content">
        <button type="button" class="studio-form-button saga-engine-addition-start" style="font-weight: bold;">
          <i class="fa-solid fa-square-plus" aria-hidden="true"></i> Add content to revision ${revision}
        </button>
        <button type="button" class="studio-form-button saga-engine-addition-back">
          <i class="fa-solid fa-arrow-left" aria-hidden="true"></i> Back to Metadata review
        </button>
      </div>
    </section>`;
  }

  /**
   * The one generation entry point of an empty package: its premise and its narrative options, collapsed
   * unless one is set, and Generate Saga; Retry generation, with the inputs the last generation ran with,
   * once a run left the package empty.
   * @param {{prompt:string, narrative:Object, problem:string, retry:boolean, invented:boolean}} inputs -
   *   {@link SagaEngineCyberia.initialInputs}.
   * @param {{locked:boolean}} params - Whether the workflow takes no start now.
   * @returns {string}
   */
  static initialHtml({ prompt, narrative, problem, retry, invented }, { locked }) {
    const label = retry ? 'Retry generation' : 'Generate Saga';
    const disabled = locked ? 'disabled' : '';
    return html`<section class="saga-engine-initial" aria-labelledby="saga-engine-initial-title">
      <h4 id="saga-engine-initial-title">
        <i class="fa-solid fa-wand-magic-sparkles" aria-hidden="true"></i> ${label}
      </h4>
      ${
        problem
          ? html`<p class="studio-form-dirty" role="alert">
              The generation did not ${retry ? 'finish' : 'start'}: ${escapeHtml(problem)}
            </p>`
          : ''
      }
      <label class="studio-form-field"
        ><span>Premise (optional)</span
        ><textarea class="saga-engine-initial-premise" rows="4" aria-describedby="saga-engine-initial-hint" ${disabled}>
${escapeHtml(prompt)}</textarea
        ><span class="studio-form-hint" id="saga-engine-initial-hint"
          >${invented ? 'The last generation invented this premise: keep it to retry the same story.' : PREMISE_HINT}</span
        >
      </label>
      <details class="saga-engine-details saga-engine-customization" ${Object.keys(narrative).length > 0 ? 'open' : ''}>
        <summary>Narrative customization</summary>
        ${SagaEngineCyberia.narrativeFields(narrative)}
      </details>
      <p class="studio-form-hint">
        ${retry ? 'The options are the ones the last generation ran with: a retry runs the same settings.' : RANDOM_HINT}
      </p>
      <div class="studio-form-row">
        <button
          type="button"
          class="studio-form-button saga-engine-initial-start"
          style="font-weight: bold;"
          ${disabled}
        >
          <i class="fa-solid ${retry ? 'fa-rotate-right' : 'fa-wand-magic-sparkles'}" aria-hidden="true"></i> ${label}
        </button>
      </div>
    </section>`;
  }

  /** The Rework workspace: the instruction and the narrative options of one rework, with room for each. */
  static reworkHtml() {
    const { workflow, reworking } = SagaEngineCyberia;
    const intro = reworking.source
      ? `The LLM reads the text of your JSON (${reworking.source.length} characters) and gives a package of saga ${workflow.sagaCode}. The generation keeps your text as you gave it.`
      : `The LLM reads the whole package of revision ${workflow.latest?.revision} and gives a new package: it may change the name, the story and any definition, and keeps the saga code ${workflow.sagaCode}.`;
    return html`<section class="saga-engine-rework" aria-labelledby="saga-engine-rework-title">
      <h3 id="saga-engine-rework-title">
        <i class="fa-solid fa-wand-magic-sparkles" aria-hidden="true"></i> Rework with AI
      </h3>
      <p class="studio-form-hint">${escapeHtml(intro)} Nothing changes until you accept its proposal.</p>
      <label class="studio-form-field"
        ><span>What to change (optional)</span
        ><textarea class="saga-engine-rework-instruction" rows="6" aria-describedby="saga-engine-rework-hint"></textarea
        ><span class="studio-form-hint" id="saga-engine-rework-hint"
          >For example: give the bandits a second quest; redesign the whole saga around a flooded mine. Empty: bring the
          package in line with the rules and keep its story.</span
        >
      </label>
      <h4>Narrative options of this rework</h4>
      <p class="studio-form-hint">
        Each option is optional and serves this rework only: an empty one takes the default of the content source, and
        the next rework starts empty again. The generation records the options it ran with.
      </p>
      ${SagaEngineCyberia.narrativeFields()}
      <div class="saga-engine-rework-actions" role="toolbar" aria-label="Rework">
        <button type="button" class="studio-form-button saga-engine-rework-start" style="font-weight: bold;">
          <i class="fa-solid fa-wand-magic-sparkles" aria-hidden="true"></i> Start rework
        </button>
        <button type="button" class="studio-form-button saga-engine-rework-back">
          <i class="fa-solid fa-arrow-left" aria-hidden="true"></i> Back to Metadata review
        </button>
      </div>
    </section>`;
  }

  /**
   * Resets a run that does not work, once the moderator reads its impact: the generation it stops and
   * what it does to each map population. The server applies the same list again at the reset.
   */
  static async resetRun(kind) {
    const { workflow } = SagaEngineCyberia;
    const { label } = RUNS[kind];
    const impact = await CyberiaSagaWorkflowService.resetImpact({ id: workflow._id, run: kind });
    if (impact.status !== 'success') return notify(impact.message, 'error');
    if (!impact.data) return notify(`The ${label} never ran: there is nothing to reset`, 'warning');
    const { generation, populations, candidate } = impact.data;
    const superseded = populations.filter((entry) => entry.superseded);
    const kept = populations.filter((entry) => !entry.superseded);
    const stops = generation === null ? '' : `, and generation ${generation}, which still runs, stops`;
    const list = (title, entries) =>
      entries.length === 0
        ? ''
        : html`<p><strong>${title}</strong></p>
            <ul>
              ${entries
                .map(
                  ({ mapCode, populationId, reason }) =>
                    html`<li>
                      Map <span class="studio-form-mono">${escapeHtml(mapCode)}</span>, population
                      <span class="studio-form-mono">${escapeHtml(populationId)}</span>: ${escapeHtml(reason)}
                    </li>`,
                )
                .join('')}
            </ul>`;
    if (
      !(await SagaEngineCyberia.confirm(
        `saga-engine-confirm-reset-${kind}`,
        html`<p><strong>Reset the ${label}?</strong></p>
          <p>
            Its plan and events go${stops}. Every revision, earlier approval, published record and history entry stays.
          </p>
          ${
            candidate === null
              ? ''
              : html`<p>
                  Topology candidate ${candidate}, with every edit and its approval, goes: the next run starts from the
                  live worlds and universes.
                </p>`
          }
          ${list(`${superseded.length} map ${superseded.length === 1 ? 'population is' : 'populations are'} superseded: the next run starts from the live maps`, superseded)}
          ${list(`${kept.length} map ${kept.length === 1 ? 'population stays' : 'populations stay'}`, kept)}`,
        `Reset ${label}`,
        superseded.length > 0 || candidate !== null,
      ))
    )
      return;
    const reset = await CyberiaSagaWorkflowService.resetRun({ id: workflow._id, run: kind });
    if (reset.status !== 'success') return notify(reset.message, 'error');
    const { status, data, message } = await CyberiaSagaWorkflowService.get({ id: workflow._id });
    if (status !== 'success') return notify(message, 'error');
    notify(
      superseded.length > 0
        ? `The ${label} is reset: ${superseded.length} map ${superseded.length === 1 ? 'population is' : 'populations are'} superseded`
        : `The ${label} is reset`,
    );
    await SagaEngineCyberia.changed(data);
  }

  /**
   * The narrative context form and the generations, in two parts: the form paints again only for
   * another workflow or a context the server changed, so polling never takes the input of a moderator.
   */
  static paintContext() {
    const { workflow, canMutate } = SagaEngineCyberia;
    const slot = s('.saga-engine-context');
    if (!slot) return;
    if (!workflow) {
      delete slot.dataset.key;
      slot.innerHTML = html`<div class="saga-engine-empty">
        ${SagaEngineCyberia.sagaCode ? 'A saga without a workflow has no generation: open its workflow first.' : 'Select or start a saga.'}
      </div>`;
      return;
    }
    const context = workflow.context ?? {};
    const sources = workflow.capabilities?.sources;
    const lock = workflow.locks?.metadata ?? '';
    const disabled = canMutate && sources && !lock ? '' : 'disabled';
    const key = JSON.stringify([workflow._id, context, canMutate, sources, lock]);
    if (slot.dataset.key !== key) {
      slot.dataset.key = key;
      slot.innerHTML = html`${group(
          'Narrative context',
          'fa-solid fa-feather',
          html`${sources ? '' : html`<div class="studio-form-dirty">This host has no cyberia-content source checkout: it cannot generate.</div>`}
            ${lock ? html`<div class="studio-form-hint" role="status">Read only. ${escapeHtml(lock)}.</div>` : ''}
            <div class="studio-form-grid">
              ${contextInput('saga.code', 'Saga code', workflow.sagaCode, 'disabled', 'The code of the workflow never changes')}
              ${contextInput('saga.name', 'Saga name', context.saga?.name, disabled)}
              ${contextInput('reuse', 'Definitions to reuse', (context.reuse ?? []).join(', '), disabled, 'Foundation or saga ids, comma-separated')}
              ${contextInput('sagas', 'Related sagas', (context.sagas ?? []).join(', '), disabled, 'Sagas whose definitions it may reuse')}
            </div>
            <div class="studio-form-field">
              <span>Premise</span>
              <p class="saga-engine-premise">
                ${escapeHtml(context.prompt || 'None: the generation invents one from the lore source.')}
              </p>
              <span class="studio-form-hint"
                >An input of Generate Saga: it changes in Metadata review while the package is empty.</span
              >
            </div>
            <label class="studio-form-field"
              ><span>Description</span
              ><textarea data-context="saga.description" aria-describedby="saga-engine-description-hint" ${disabled}>
${escapeHtml(context.saga?.description ?? '')}</textarea
              ><span class="studio-form-hint" id="saga-engine-description-hint">${DESCRIPTION_HINT}</span>
            </label>
            <div class="studio-form-row" style="margin-top: 6px;">
              <button type="button" class="studio-form-button saga-engine-context-save" ${disabled}>
                <i class="fa-solid fa-floppy-disk" aria-hidden="true"></i> Save context
              </button>
              <span class="studio-form-hint"
                >Generate Saga and Rework with AI read this context. Each generation freezes the narrative options it
                runs with, and keeps them when it resumes.</span
              >
            </div>`,
        )}
        <div class="saga-engine-generations"></div>`;
      s('.saga-engine-context-save').onclick = () => SagaEngineCyberia.saveContext();
    }
    const generations = slot.querySelector('.saga-engine-generations');
    const listKey = JSON.stringify([workflow.generations, canMutate]);
    if (generations.dataset.key === listKey) return;
    generations.dataset.key = listKey;
    generations.innerHTML = group(
      'Generations',
      'fa-solid fa-gears',
      workflow.generations.length === 0
        ? html`<div class="studio-form-hint">No generation yet.</div>`
        : [...workflow.generations]
            .reverse()
            .map((generation) => SagaEngineCyberia.generationHtml(generation))
            .join(''),
    );
    for (const button of generations.querySelectorAll('.saga-engine-generation-action'))
      button.onclick = () => SagaEngineCyberia.generationAction(button.dataset.action, Number(button.dataset.attempt));
    for (const details of generations.querySelectorAll('.saga-engine-results'))
      details.ontoggle = () => details.open && SagaEngineCyberia.loadResults(details, Number(details.dataset.attempt));
  }

  /**
   * The narrative options of one AI request, grouped and in full: each option with the values the
   * content source offers, and the default an empty one takes.
   * @param {Object} [values] - The value each option starts with: empty takes the default.
   */
  static narrativeFields(values = {}) {
    const { options, optionsProblem } = SagaEngineCyberia;
    if (!options)
      return html`<div class="studio-form-hint" role="status">
        ${escapeHtml(optionsProblem || 'Reading the generation options…')}
      </div>`;
    const { defaults } = options;
    const select = (key, choices, empty, hint) =>
      choiceField({
        block: 'narrative',
        key,
        label: SAGA_NARRATIVE_OPTIONS[key],
        value: values[key] ?? '',
        options: [{ value: '', label: empty }, ...choices],
        hint,
      });
    const plain = (entries) => entries.map((value) => ({ value, label: value }));
    const section = (legend, inner) =>
      html`<fieldset class="saga-engine-rework-group">
        <legend>${escapeHtml(legend)}</legend>
        <div class="studio-form-grid">${inner}</div>
      </fieldset>`;
    return html`<div class="saga-engine-rework-groups">
      ${section(
        'Lore and setting',
        html`${select(
          'loreSource',
          options.lore
            .filter(({ id }) => id !== defaults.loreSource)
            .map(({ id, name }) => ({ value: id, label: name })),
          `Default: ${options.lore.find(({ id }) => id === defaults.loreSource)?.name ?? 'World foundation'}`,
          'The lore document the saga grows from',
        )}
        ${select('spaceContext', plain(options.spaceContexts), 'Default: random', 'Where the saga takes place')}`,
      )}
      ${section(
        'Tone and culture',
        html`${select('tone', plain(options.tones), 'Default: random', 'The mood of the story')}
        ${select(
          'culturalExposure',
          plain(options.culturalExposures),
          'Default: random',
          'How far the names and customs travel',
        )}`,
      )}
      ${narrativeChoices(
        'factionContext',
        SAGA_NARRATIVE_OPTIONS.factionContext,
        values.factionContext,
        options.factions.map(({ id, name, color }) => ({ value: id, label: color ? `${name} (${color})` : name })),
        '',
        'The confederations that drive the saga. None selected: the confederations stay separate in the background, and the saga takes no side',
      )}
      ${narrativeChoices(
        'characterContext',
        SAGA_NARRATIVE_OPTIONS.characterContext,
        values.characterContext,
        plain(options.characterPools),
        '',
        'Inspiration for names. None selected: a random subset of the pools',
      )}
    </div>`;
  }

  static generationHtml(generation) {
    const { canMutate } = SagaEngineCyberia;
    const active = ['queued', 'running'].includes(generation.status);
    const button = (action, icon, label) =>
      canMutate
        ? html`<button
            type="button"
            class="studio-form-button saga-engine-generation-action"
            data-action="${action}"
            data-attempt="${generation.attempt}"
          >
            <i class="${icon}" aria-hidden="true"></i> ${label}
          </button>`
        : '';
    const { operation } = generation;
    const proposes = generation.status === 'proposed' || ['invalid', 'stale'].includes(generation.error?.code);
    const narrative = Object.entries(SAGA_NARRATIVE_OPTIONS).filter(([key]) => generation.request?.[key]);
    return html`<div class="studio-form-card">
      <div class="saga-engine-chips">
        <strong>Generation ${generation.attempt}</strong>
        <span class="studio-form-chip ${generation.status === 'failed' ? 'studio-form-bad' : ''}"
          >${escapeHtml(generation.status)}</span
        >
        ${generation.runId ? html`<span class="studio-form-chip">Generate Saga</span>` : ''}
        ${operation ? html`<span class="studio-form-chip">${operation} of revision ${generation.newest ?? '—'}</span>` : ''}
        ${generation.runId && generation.baseRevision ? html`<span class="studio-form-chip">completes revision ${generation.baseRevision}</span>` : ''}
        ${generation.candidate ? html`<span class="studio-form-chip">revision ${generation.candidate}</span>` : ''}
        <span class="studio-form-hint">${escapeHtml(when(generation.createdAt))}</span>
        ${active ? button('cancel', 'fa-solid fa-stop', 'Cancel') : ''}
        ${
          generation.status === 'cancelled' || (generation.status === 'failed' && generation.error?.retryable)
            ? button('retry', 'fa-solid fa-rotate-right', 'Resume')
            : ''
        }
        ${proposes ? button('propose', 'fa-solid fa-file-pen', 'Open in the package editor') : ''}
      </div>
      ${operation === 'rework' && generation.request.rework ? html`<div class="studio-form-hint">Instruction: ${escapeHtml(generation.request.rework)}</div>` : ''}
      ${operation === 'repair' ? html`<div class="studio-form-hint">A repair uses no narrative option: it keeps the story.</div>` : ''}
      ${
        operation !== 'repair' && narrative.length > 0
          ? html`<div class="saga-engine-chips" aria-label="Effective narrative settings of this generation">
              ${narrative
                .map(
                  ([key, label]) =>
                    html`<span class="studio-form-chip"
                      >${escapeHtml(label)}: ${escapeHtml(generation.request[key])}</span
                    >`,
                )
                .join('')}
            </div>`
          : ''
      }
      ${generation.error?.message ? html`<div class="studio-form-dirty" role="alert">${escapeHtml(generation.error.message)}</div>` : ''}
      ${
        generation.findings?.length
          ? html`<details>
              <summary>${generation.findings.length} content finding(s) of its package</summary>
              <ul>
                ${generation.findings
                  .map(
                    ({ id, message }) =>
                      html`<li><span class="studio-form-mono">${escapeHtml(id)}</span>: ${escapeHtml(message)}</li>`,
                  )
                  .join('')}
              </ul>
            </details>`
          : ''
      }
      ${generation.cancelRequestedAt && active ? html`<div class="studio-form-hint">Cancel requested: the running step stops.</div>` : ''}
      ${active && generation.heartbeatAt ? html`<div class="studio-form-hint">Worker seen ${elapsed(generation.heartbeatAt)} s ago</div>` : ''}
      ${SagaActivity.html(generation)}
      <div class="studio-form-hint">
        Content ${escapeHtml(generation.provenance?.contentVersion || '—')} · artifact
        ${escapeHtml(shortRevision(generation.provenance?.artifactRevision))} · checkout
        ${escapeHtml(shortRevision(generation.provenance?.checkoutRevision))} · contract
        ${escapeHtml(shortRevision(generation.provenance?.contract))}
      </div>
      <details class="saga-engine-results" data-attempt="${generation.attempt}">
        <summary>Request and stage results</summary>
        <pre class="saga-engine-log">Loading…</pre>
      </details>
    </div>`;
  }

  /** Reads the frozen request and the stage results of a generation into its details. */
  static async loadResults(details, attempt) {
    const { status, data, message } = await CyberiaSagaWorkflowService.getGeneration({
      id: SagaEngineCyberia.workflow._id,
      attempt,
    });
    const definitions = data?.state?.raw?.definitions ?? [];
    details.querySelector('.saga-engine-log').textContent =
      status !== 'success'
        ? message
        : JSON.stringify(
            {
              request: data.request,
              done: data.state.done,
              theme: data.state.theme,
              definitions: definitions.map((definition) => definition.id),
              findings: data.state.findings ?? [],
            },
            null,
            2,
          );
  }

  /** The context fields the form holds. */
  static readContext() {
    const context = { saga: { code: SagaEngineCyberia.workflow.sagaCode } };
    for (const field of document.querySelectorAll('.saga-engine-context [data-context]')) {
      const key = field.dataset.context;
      const value = field.value.trim();
      if (key === 'saga.code') continue;
      if (key.startsWith('saga.')) context.saga[key.slice('saga.'.length)] = value;
      else if (key === 'reuse' || key === 'sagas') context[key] = list(value);
      else context[key] = value;
    }
    return context;
  }

  static async saveContext() {
    const { status, data, message } = await CyberiaSagaWorkflowService.setContext({
      id: SagaEngineCyberia.workflow._id,
      body: SagaEngineCyberia.readContext(),
    });
    if (status !== 'success') return notify(message, 'error');
    notify('Narrative context saved');
    await SagaEngineCyberia.changed(data);
  }

  /**
   * One action on a generation: open its package in the editor, accept or reject its proposal (an
   * accepted proposal is validated at once, with no LLM), cancel it, or resume it.
   */
  static async generationAction(action, attempt) {
    const id = SagaEngineCyberia.workflow._id;
    if (action === 'propose') {
      const { status, data, message } = await CyberiaSagaWorkflowService.getGeneration({ id, attempt });
      if (status !== 'success') return notify(message, 'error');
      if (!data.state?.package) return notify('This generation holds no package.', 'warning');
      SagaEngineCyberia.selectView('package');
      await SagaPackage.propose(data.state.package, data.newest);
      return notify(
        data.status === 'proposed'
          ? `The proposal of generation ${attempt} is in the editor with its differences from revision ${data.newest}: Save draft makes it a revision`
          : `The package of generation ${attempt} is in the editor: fix it, then save it as a revision`,
      );
    }
    const run = {
      accept: CyberiaSagaWorkflowService.acceptProposal,
      reject: CyberiaSagaWorkflowService.rejectProposal,
      cancel: CyberiaSagaWorkflowService.cancelGeneration,
      retry: CyberiaSagaWorkflowService.retryGeneration,
    }[action];
    if (action === 'accept') {
      SagaEngineCyberia.applying = attempt;
      SagaEngineCyberia.paintMetadataReview();
    }
    const { status, data, message } = await run({ id, attempt }).finally(() => {
      if (action === 'accept') SagaEngineCyberia.applying = null;
    });
    if (status !== 'success') {
      SagaEngineCyberia.paintMetadataReview(true);
      return notify(message, 'error');
    }
    await SagaEngineCyberia.changed(data);
    if (action === 'accept') {
      const { revision, ok, findings } = data.validation;
      notify(
        ok
          ? `Revision ${revision} is valid and approved: continue to the Procedural Auto Run`
          : `Revision ${revision} has ${findings.length} blocking finding${findings.length === 1 ? '' : 's'}`,
        ok ? 'success' : 'warning',
      );
    }
    if (action === 'reject')
      notify(`The proposal of generation ${attempt} is rejected: revision ${data.latest.revision} stays the newest`);
  }

  /**
   * Reads the workflow again while a generation or a run works, a pause or a stop waiting for the
   * worker included: after 2.5 s, then 1.5 times longer after each read that finds no change, up to
   * 15 s; never while every run is paused, waits for the moderator or ended, nor while the page is
   * hidden. A read that a newer state overtook while it ran is dropped, so a poll
   * never paints an older state over the answer to a moderator request. A read that changed only the
   * runs repaints the run panels and the header, so a form a moderator edits keeps its input.
   */
  static watch(delay = POLL_MS) {
    clearTimeout(SagaEngineCyberia.timer);
    const { workflow } = SagaEngineCyberia;
    const generating = workflow?.generations.some(({ status }) => ['queued', 'running'].includes(status));
    const working = Object.keys(RUNS).some((kind) => SagaAutoRun.working(workflow?.[`${kind}Run`]));
    if (!(generating || working) || document.hidden) return;
    const id = workflow._id;
    SagaEngineCyberia.timer = setTimeout(async () => {
      if (!s('.saga-engine') || SagaEngineCyberia.workflow?._id !== id) return;
      const version = SagaEngineCyberia.version;
      const { status, data } = await CyberiaSagaWorkflowService.get({ id }).catch(() => ({}));
      if (SagaEngineCyberia.workflow?._id !== id) return;
      const later = Math.min(delay * 1.5, POLL_MAX_MS);
      if (status !== 'success' || SagaEngineCyberia.version !== version) return SagaEngineCyberia.watch(later);
      const before = SagaEngineCyberia.workflow;
      const same = (key) => JSON.stringify(before[key]) === JSON.stringify(data[key]);
      const ended = Object.keys(RUNS).every((kind) => before[`${kind}Run`]?.status === data[`${kind}Run`]?.status);
      if (['generations', 'candidates', 'validation', 'approval', 'stage', 'context'].every(same) && ended) {
        SagaEngineCyberia.workflow = data;
        SagaEngineCyberia.version++;
        SagaEngineCyberia.paintWorkflow();
        SagaEngineCyberia.paintRuns();
        return SagaEngineCyberia.watch(later);
      }
      const revisions = before.candidates.length;
      await SagaEngineCyberia.changed(data);
      if (data.candidates.length > revisions)
        notify(`Revision ${data.latest.revision} is the newest: every tab reads it`);
    }, delay);
  }

  /** The run panels of the workflow: the saga generation, the procedural run, the topology run and the publication. */
  static paintRuns() {
    const { workflow, sagaCode, canMutate } = SagaEngineCyberia;
    for (const [kind, { slot: selector }] of Object.entries(RUNS)) {
      const slot = s(selector);
      if (!slot) continue;
      if (!workflow) {
        slot.innerHTML = html`<div class="saga-engine-empty">
          ${sagaCode ? 'Open your workflow on this saga to run it.' : 'Select or start a saga.'}
        </div>`;
        continue;
      }
      // Metadata review starts the initial generation: its panel shows only a run that exists.
      if (kind === 'metadata' && !workflow.metadataRun) {
        slot.replaceChildren();
        continue;
      }
      if (!slot.querySelector('.saga-auto-run')) slot.replaceChildren();
      SagaAutoRun.update(kind, slot, {
        workflow,
        canMutate,
        refresh: async () => {
          const { status, data, message } = await CyberiaSagaWorkflowService.get({ id: workflow._id });
          if (status !== 'success') return notify(message, 'error');
          await SagaEngineCyberia.changed(data);
        },
        inspect: (step, run) => SagaEngineCyberia.inspect(step, run),
        select: (tab) => SagaEngineCyberia.openTab(tab),
        openDefinition: (definition) => SagaEngineCyberia.follow({ view: 'package', definition }),
      });
    }
  }

  /** Reads the open workflow again and shows what changed. */
  static async reread() {
    const { status, data, message } = await CyberiaSagaWorkflowService.get({ id: SagaEngineCyberia.workflow._id });
    if (status !== 'success') return notify(message, 'error');
    await SagaEngineCyberia.changed(data);
  }

  /** The world topology review: the topology candidate of the approved revision with its checks and graphs. */
  static paintTopology() {
    const { workflow, canMutate } = SagaEngineCyberia;
    SagaTopologyCyberia.load(s('.saga-engine-topology'), {
      workflow,
      canMutate,
      refresh: SagaEngineCyberia.reread,
      open: (tab) => SagaEngineCyberia.openTab(tab),
    });
  }

  /** The procedural review: the procedural candidate of the approved revision with its entity defaults. */
  static paintProceduralReview() {
    const { workflow, canMutate } = SagaEngineCyberia;
    SagaProceduralReviewCyberia.load(s('.saga-engine-procedural-review'), {
      workflow,
      canMutate,
      refresh: SagaEngineCyberia.reread,
      follow: (link) => SagaEngineCyberia.follow(link),
    });
  }

  /**
   * Opens the result of a map as the server names it: the exact draft of its population on the map
   * step, or the live map it reused, to read. A map with no target, or a host with no Procedural
   * Engine, says so.
   */
  static inspectMap(mapCode, target) {
    if (!target) return notify(`Map ${mapCode} has no result to inspect yet: its step names none`, 'warning');
    const opened =
      target.kind === 'draft'
        ? ProceduralEngineCyberia.open({ populationId: target.populationId, step: 'map' })
        : ProceduralEngineCyberia.open({ mapCode: target.mapCode });
    if (!opened) notify('This host has no Procedural Engine.', 'warning');
  }

  /**
   * Opens what a step of a run of a kind works on: its tab, or the map population or item generation it
   * delegated.
   */
  static async inspect(step, run) {
    if (step.kind === 'visual') return SagaEngineCyberia.inspectMap(step.subject, step.output?.target);
    if (step.kind === 'populations') return ProceduralEngineCyberia.open({ populationId: step.decision });
    const job = step.kind === 'renders' && step.output?.items?.find(({ jobId }) => jobId)?.jobId;
    if (job) return ProceduralEngineCyberia.open({ jobId: job });
    SagaEngineCyberia.openTab(STEP_TABS[run]?.[step.kind] ?? 'completeness');
  }

  static paintPackage() {
    SagaPackage.unmount();
    const { workflow } = SagaEngineCyberia;
    if (!workflow) {
      htmls('.saga-engine-package', html`<div class="saga-engine-empty">Select or start a saga.</div>`);
      return;
    }
    htmls('.saga-engine-package', SagaPackage.render());
    SagaPackage.mount({
      workflow,
      canMutate: SagaEngineCyberia.canMutate,
      onChanged: (view) => SagaEngineCyberia.changed(view),
    });
  }

  /** Reads the report of the shown candidate, or of the saga of the artifact. */
  static async loadReport() {
    const { workflow, sagaCode } = SagaEngineCyberia;
    if (!workflow && !sagaCode) return;
    const slot = s('.saga-engine-completeness');
    if (slot) slot.innerHTML = html`<div class="saga-engine-empty" role="status">Reading the report…</div>`;
    const result = workflow
      ? await CyberiaSagaWorkflowService.report({ id: workflow._id })
      : await CyberiaSagaService.report({ code: sagaCode });
    if (result.status !== 'success') {
      if (slot) slot.innerHTML = html`<div class="studio-form-dirty" role="alert">${escapeHtml(result.message)}</div>`;
      return;
    }
    SagaEngineCyberia.report = result.data;
    SagaEngineCyberia.paintWorld();
    SagaEngineCyberia.paintReport();
    SagaEngineCyberia.paintGraphs();
  }

  static paintReport() {
    const slot = s('.saga-engine-completeness');
    if (!slot) return;
    const { report, workflow, sagaCode, canMutate } = SagaEngineCyberia;
    if (!workflow && !sagaCode) {
      slot.innerHTML = html`<div class="saga-engine-empty">Select or start a saga.</div>`;
      return;
    }
    if (!report) {
      slot.innerHTML = html`<div class="saga-engine-empty">
        <button type="button" class="studio-form-button saga-engine-report-load">
          <i class="fa-solid fa-diagram-project" aria-hidden="true"></i> Read the completeness report
        </button>
      </div>`;
      s('.saga-engine-report-load').onclick = () => SagaEngineCyberia.loadReport();
      return;
    }
    slot.innerHTML = html`<div class="studio-form-row" style="margin-bottom: 6px;">
        <span class="studio-form-hint" style="flex: 1 1 14rem;">
          ${
            report.source.kind !== 'candidate'
              ? 'Source: the saga of the served artifact. Each row compares it with what this host stores.'
              : report.source.revision === workflow.latest?.revision
                ? `Source: revision ${report.source.revision}, the newest of the workflow. Each row compares it with what this host stores.`
                : `Source: revision ${report.source.revision}. Revision ${workflow.latest?.revision} is newer: read the report again.`
          }
        </span>
        <button type="button" class="studio-form-button saga-engine-report-refresh">
          <i class="fa-solid fa-rotate" aria-hidden="true"></i> Read again
        </button>
      </div>
      <div class="saga-engine-report-body"></div>`;
    s('.saga-engine-report-refresh').onclick = () => SagaEngineCyberia.loadReport();
    const params = {
      id: 'completeness',
      report,
      filter: { level: SagaEngineCyberia.reportFilter },
      canExclude: canMutate && Boolean(workflow),
      onLink: (link) => SagaEngineCyberia.follow(link),
      onExclude: (row) => SagaEngineCyberia.exclude(row),
      onInclude: (row) => SagaEngineCyberia.exclude(row, ''),
      onFilter: (level) => {
        SagaEngineCyberia.reportFilter = level;
        SagaEngineCyberia.paintReport();
      },
    };
    SagaReport.paint(s('.saga-engine-report-body'), params);
  }

  /** The target world of the report and the world drafts of its revision. */
  static paintWorld() {
    const slot = s('.saga-engine-world');
    if (!slot) return;
    const { report, workflow, sagaCode, canMutate } = SagaEngineCyberia;
    if (!workflow && !sagaCode) {
      slot.innerHTML = html`<div class="saga-engine-empty">Select or start a saga.</div>`;
      return;
    }
    SagaWorld.paint(slot, {
      report,
      workflow,
      canMutate,
      onRead: () => SagaEngineCyberia.loadReport(),
      onChanged: (view) => SagaEngineCyberia.changed(view),
    });
  }

  /** The narrative and the content graphs of the report. */
  static paintGraphs() {
    const slot = s('.saga-engine-graphs');
    if (!slot) return;
    const { report, workflow, sagaCode } = SagaEngineCyberia;
    if (!workflow && !sagaCode) {
      slot.innerHTML = html`<div class="saga-engine-empty">Select or start a saga.</div>`;
      return;
    }
    if (!report) {
      slot.innerHTML = html`<button type="button" class="studio-form-button saga-engine-graphs-load">
        <i class="fa-solid fa-circle-nodes" aria-hidden="true"></i> Read the relationships
      </button>`;
      s('.saga-engine-graphs-load').onclick = () => SagaEngineCyberia.loadReport();
      return;
    }
    SagaGraph.paint(slot, {
      id: 'saga-engine',
      graphs: report.graphs,
      onLink: (link) => SagaEngineCyberia.follow(link),
    });
  }

  /** The synchronization panel of the saga, once the saga is stored. */
  static async paintIntegration() {
    const slot = s('.saga-engine-integration');
    if (!slot) return;
    SagaSync.unmount(SYNC_PANEL);
    const code = SagaEngineCyberia.workflow?.sagaCode || SagaEngineCyberia.sagaCode;
    if (!code) {
      slot.innerHTML = html`<div class="saga-engine-empty">Select or start a saga.</div>`;
      return;
    }
    const { status, data } = await CyberiaSagaService.get({
      filterModel: { code: { filterType: 'text', type: 'equals', filter: code } },
      limit: 1,
    }).catch(() => ({}));
    const saga = status === 'success' ? data.data[0] : null;
    if (!saga) {
      slot.innerHTML = html`<div class="saga-engine-empty">
        Saga ${escapeHtml(code)} is not stored on this host yet: publish it from the final review. The synchronization
        places stored quests and actions only.
      </div>`;
      return;
    }
    slot.innerHTML = await SagaSync.render({
      id: SYNC_PANEL,
      canMutate: SagaEngineCyberia.canMutate,
      saga,
      onOpen: (kind, key) => StudioCyberia.open('cyberia-action-engine', { [`${kind}Code`]: key }),
      onSynced: async () => {
        SagaEngineCyberia.report = null;
        SagaEngineCyberia.paintReport();
      },
    });
    await SagaSync.mount(SYNC_PANEL);
  }

  /** The Final Review: one summary of the publication of the approved candidate, its decisions and its approval. */
  static paintReview() {
    const { workflow, canMutate } = SagaEngineCyberia;
    SagaFinalReviewCyberia.load(s('.saga-engine-review'), {
      workflow,
      canMutate,
      refresh: SagaEngineCyberia.reread,
      follow: (link) => SagaEngineCyberia.follow(link),
      inspectMap: (code, target) => SagaEngineCyberia.inspectMap(code, target),
      open: (tab) => SagaEngineCyberia.openTab(tab),
    });
  }

  /**
   * The Publication: one action that writes the approved Final Review to the live database, its database
   * and runtime results apart, and in its details the stable definition the workflow builds on.
   */
  static paintPublication() {
    const { workflow, canMutate } = SagaEngineCyberia;
    SagaPublicationCyberia.load(s('.saga-engine-publication-card'), {
      workflow,
      canMutate,
      refresh: SagaEngineCyberia.reread,
      open: (tab) => SagaEngineCyberia.openTab(tab),
      follow: (link) => SagaEngineCyberia.follow(link),
    });
    const slot = s('.saga-engine-publication-stable');
    if (!slot) return;
    const baseline = workflow?.baseline;
    const opened = !baseline
      ? 'not recorded'
      : `${{ content: 'the content source', published: 'the stable publication', shell: 'the empty package' }[baseline.kind]} · ${shortDigest(baseline.digest)}`;
    slot.innerHTML = workflow
      ? html`<div class="studio-form-grid">
            ${field('This workflow opened on', opened)}
            ${field(
            'Stable publication it writes over',
            baseline?.stable ? `revision ${baseline.stable.revision} · ${shortDigest(baseline.stable.digest)}` : 'none',
          )}
          </div>
          <div class="studio-form-hint">
            The stable step makes the published revision the definition a new workflow starts from, once the database
            content is verified. A publication that holds leaves it as it is.
          </div>`
      : '';
  }

  static async exclude(row, reason = null) {
    if (reason === null) {
      const answer = await Modal.RenderConfirm({
        id: 'saga-engine-exclude',
        confirmLabel: 'Exclude',
        html: async () =>
          html`<div class="in section-mp">
            <p>Leave <span class="studio-form-mono">${escapeHtml(row.subject)}</span> out of this saga on purpose?</p>
            <label class="studio-form-field"
              ><span>Reason</span
              ><input class="saga-engine-exclude-reason" name="reason" placeholder="Why it is not part of this saga"
            /></label>
          </div>`,
      });
      if (answer.status !== 'confirm') return;
      reason = answer.values.reason?.trim() ?? '';
      if (!reason) return notify('An exclusion needs a reason.', 'warning');
    }
    const { status, data, message } = await CyberiaSagaWorkflowService.exclude({
      id: SagaEngineCyberia.workflow._id,
      key: row.key,
      reason,
    });
    if (status !== 'success') return notify(message, 'error');
    await SagaEngineCyberia.changed(data);
    await SagaEngineCyberia.loadReport();
  }

  /**
   * Opens the editor a report link names in the saga draft context, or starts the procedural work it
   * asks for. A live document the saga does not change opens no editor.
   */
  static async follow(link) {
    const select = (tab) => SagaEngineCyberia.selectView(tab);
    if (link.live) return notify(link.live, 'warning');
    if (link.view === 'map-engine' && link.draft) {
      const opened = StudioCyberia.open('cyberia-map-engine', {
        ...StudioDraftCyberia.query('saga', SagaEngineCyberia.workflow._id),
        mapCode: link.mapCode,
      });
      return opened || notify('This host does not offer the Map Engine.', 'warning');
    }
    if (link.view === 'package') {
      select('package');
      if (link.definition) SagaPackage.focusDefinition(link.definition);
      else if (link.path) SagaPackage.focus(link.path);
      return;
    }
    if (['integration', 'context', 'metadata-run', 'topology-review'].includes(link.view))
      return SagaEngineCyberia.openTab(link.view);
    if (link.view === 'drafts') {
      select('world');
      if (!SagaEngineCyberia.report) await SagaEngineCyberia.loadReport();
      return SagaWorld.focus(link.draft);
    }
    if (link.view === 'completeness') {
      select('completeness');
      if (!SagaEngineCyberia.report) await SagaEngineCyberia.loadReport();
      return;
    }
    if (link.view === 'procedural') return await SagaEngineCyberia.delegate(link);
    const route = EDITORS[link.view];
    if (!route) return;
    const params = Object.fromEntries(
      ['questCode', 'actionCode', 'dialogueCode', 'economyCode', 'marketCode', 'mapCode']
        .filter((key) => link[key])
        .map((key) => [key, link[key]]),
    );
    if (!StudioCyberia.open(route, params)) notify('This host does not offer that editor.', 'warning');
  }

  /** Hands work to the Procedural Engine: an open population or job, or a new one through its own API. */
  static async delegate(link) {
    const confirm = (text, confirmLabel) =>
      Modal.RenderConfirm({
        id: 'saga-engine-delegate',
        confirmLabel,
        html: async () => html`<div class="in section-mp" style="text-align: center">${text}</div>`,
      }).then(({ status }) => status === 'confirm');
    if (link.action === 'generate-item') {
      if (
        !(await confirm(
          `Generate two variants of ${escapeHtml(link.itemId)} in the Procedural Engine? Each one waits for your review there;
          nothing replaces its binding until you promote one.`,
          'Generate',
        ))
      )
        return;
      const { status, data, message } = await CyberiaProceduralJobService.post({
        body: { mode: 'update-existing', source: { itemIds: [link.itemId] }, output: { variantsPerItem: 2 } },
      });
      if (status !== 'success') return notify(message, 'error');
      return ProceduralEngineCyberia.open({ jobId: data._id });
    }
    if (link.action === 'start-population') {
      if (
        !(await confirm(
          `Start a map population of ${escapeHtml(link.mapCode)} in the Procedural Engine? It drafts the items, the entity
          defaults and the placements; the live map changes only when you publish it there.`,
          'Start',
        ))
      )
        return;
      const { status, data, message } = await CyberiaProceduralPopulationService.post({
        body: { mapCode: link.mapCode, seed: { mode: 'auto' } },
      });
      if (status !== 'success') return notify(message, 'error');
      return ProceduralEngineCyberia.open({ populationId: data._id });
    }
    ProceduralEngineCyberia.open({
      jobId: link.jobId,
      populationId: link.populationId,
      ...(link.populationId && link.itemId && { step: 'items', itemId: link.itemId }),
    });
  }
}

export { SagaEngineCyberia };
