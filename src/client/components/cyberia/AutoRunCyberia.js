/**
 * The panel of an automatic run of the Studio: its controls, its state, the card of the step that
 * waits for the moderator, of the summary or of a failure, the execution timeline of its phases and
 * steps, and the event history. It shows what the server recorded and decides nothing. It mounts once
 * for a subject and updates in place, so the controls keep their place and the focus while the run
 * works.
 *
 * A host gives the panel its domain: the phases, the labels of its events and decisions, the lines a
 * step output reads as, the card of its summary, its requests, and the look of its view (`ui`: the
 * element, badge and button helpers and the tone classes). `prefix` names the classes of the panel.
 *
 * @module src/client/components/cyberia/AutoRunCyberia.js
 */
import { Modal } from '../core/Modal.js';
import { escapeHtml } from '../core/VanillaJs.js';
import { AUTO_RUN_ACTIVE as ACTIVE } from './SharedDefaultsCyberia.js';

/** The statuses in which a run waits for the moderator. */
const HELD = Object.freeze(['paused', 'waiting_for_human']);
/** The state of a run, as its badge names it: `[label, tone]`. A run that ended shows its outcome. */
const RUN_STATE = Object.freeze({
  queued: ['Pending', 'pending'],
  planning: ['Running', 'pending'],
  running: ['Running', 'pending'],
  paused: ['Paused', 'muted'],
  waiting_for_human: ['Needs human decision', 'bad'],
  ready_for_review: ['Ended', 'muted'],
  failed: ['Failed', 'bad'],
  cancelled: ['Stopped', 'muted'],
});
/** The outcome of a run that ended, from its validated outputs: `[label, tone]`. */
const OUTCOME = Object.freeze({
  ready: ['Ready', 'good'],
  blocked: ['Blocked', 'bad'],
  no_progress: ['No progress', 'bad'],
  decision: ['Needs human decision', 'bad'],
  published: ['Published', 'good'],
});
/** The state of a phase or a step: `[icon, tone, label]`. */
const STATE = Object.freeze({
  pending: ['fa-regular fa-circle', 'muted', 'Pending'],
  running: ['fa-solid fa-spinner fa-spin', '', 'Running'],
  done: ['fa-solid fa-circle-check', 'good', 'Done'],
  blocked: ['fa-solid fa-hand', 'bad', 'Needs human decision'],
  skipped: ['fa-solid fa-forward', 'muted', 'Skipped'],
  failed: ['fa-solid fa-circle-xmark', 'bad', 'Failed'],
  idle: ['fa-regular fa-circle-check', 'muted', 'Nothing to do'],
});
/** The labels of the finding levels of a step. */
const LEVEL = Object.freeze({ blocker: 'Blocker', decision: 'Decision', warning: 'Warning', info: 'Info' });
/** The events the history keeps on the page; the server keeps every one. */
const LOG_LIMIT = 80;
/** The event pages one read of the history takes at most. */
const LOG_PAGES = 5;
/** The wait before a read asks again for an event the run counted but has not stored yet. */
const LOG_RETRY_MS = 400;

const confirmBody = (text) => html`<div class="in section-mp" style="text-align: left">${escapeHtml(text)}</div>`;

/** The style of the panel classes of a prefix. */
const styleOf = (p) => css`
  .${p}-run {
    padding: 10px 12px;
    margin-bottom: 10px;
    border: 1px solid var(--studio-subtle-border);
    border-left: 3px solid var(--studio-accent);
    border-radius: 6px;
    min-width: 0;
  }
  .${p}-run .${p}-head {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 10px;
    align-items: center;
  }
  .${p}-run .${p}-title {
    margin: 0;
    font-size: 15px;
  }
  .${p}-run .${p}-label {
    font-size: 13px;
    overflow-wrap: anywhere;
  }
  .${p}-run .${p}-cards:empty, .${p}-run [hidden] {
    display: none;
  }
  .${p}-run .${p}-card {
    padding: 8px 10px;
    margin-top: 8px;
    border: 1px solid var(--studio-subtle-border);
    border-radius: 6px;
    font-size: 13px;
  }
  .${p}-run .${p}-card-bad {
    border-color: var(--studio-accent-warm);
  }
  .${p}-run .${p}-card-good {
    border-color: var(--studio-positive);
  }
  .${p}-run .${p}-body {
    display: grid;
    gap: 12px;
    margin-top: 10px;
  }
  @media (min-width: 900px) {
    .${p}-run .${p}-body {
      grid-template-columns: minmax(0, 3fr) minmax(260px, 2fr);
      align-items: start;
    }
  }
  .${p}-run .${p}-timeline {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .${p}-run .${p}-phase {
    border-bottom: 1px solid var(--studio-subtle-border);
    padding: 4px 0;
  }
  .${p}-run .${p}-phase summary,
  .${p}-run .${p}-phase-head {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 10px;
    align-items: baseline;
    cursor: pointer;
    font-size: 13px;
    min-height: 28px;
    padding: 2px 0;
  }
  .${p}-run .${p}-phase-head {
    cursor: default;
    padding-left: 16px;
  }
  .${p}-run .${p}-phase-name {
    font-weight: bold;
  }
  .${p}-run .${p}-steps {
    list-style: none;
    margin: 4px 0 6px;
    padding: 0 0 0 16px;
  }
  .${p}-run .${p}-step {
    padding: 6px 0;
    border-top: 1px dashed var(--studio-subtle-border);
    font-size: 12px;
    overflow-wrap: anywhere;
  }
  .${p}-run .${p}-step-head {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 8px;
    align-items: center;
    font-size: 13px;
  }
  .${p}-run .${p}-step ul {
    margin: 4px 0;
    padding-left: 18px;
  }
  .${p}-run .${p}-step p {
    margin: 2px 0;
  }
  .${p}-run .${p}-side {
    display: grid;
    gap: 8px;
    min-width: 0;
  }
  .${p}-run .${p}-log {
    list-style: none;
    margin: 0;
    padding: 0;
    max-height: 320px;
    overflow-y: auto;
    overscroll-behavior: contain;
    font-size: 12px;
  }
  .${p}-run .${p}-log li {
    padding: 4px 0;
    border-bottom: 1px solid var(--studio-subtle-border);
    overflow-wrap: anywhere;
  }
  .${p}-run .${p}-log time {
    opacity: 0.7;
    margin-right: 6px;
    font-variant-numeric: tabular-nums;
  }
  .${p}-run .${p}-levels {
    list-style: none;
    margin: 6px 0;
    padding: 0;
  }
  .${p}-run .${p}-levels li {
    padding: 3px 0;
  }
  @media (prefers-reduced-motion: reduce) {
    .${p}-run .fa-spin {
      animation: none;
    }
  }
`;

/**
 * The panel of the automatic run of one subject: a map population, a saga workflow.
 * @param {Object} spec
 * @param {string} spec.prefix - The class prefix of the panel.
 * @param {Object} spec.ui - The look of the host view: `element`, `badge`, `button`, `notify`, `refusal`,
 *   `denied`, `stamp`, and the classes `muted`, `good`, `bad`, `chip`, `toolbar` and `cardHead`.
 * @param {Object} spec.text - `title`, `start`, `startTitle`, `restart`, `intro`, `idle`, `planning`,
 *   the `notices` of a closed subject, an active and a paused run, the `confirm` texts of `start` and
 *   `stop`, and the `done` messages of each request.
 * @param {Array<[string,string]>} spec.phases - Each phase id with its name, in order.
 * @param {Object<string,string>} spec.events - The name of each event action.
 * @param {(step:Object)=>string} spec.decisionOf - The chip of a step decision, or ''.
 * @param {(step:Object, line:(text:string)=>void, lines:HTMLElement[])=>void} spec.outputLines - Adds
 *   what a step read and wrote.
 * @param {(run:Object)=>HTMLElement} spec.summaryCard - The card of a run that ended.
 * @param {(run:Object)=>({state:[string,string], label:string}|null)} [spec.activity] - What the run
 *   does or left, when the host knows more than its status: the badge and the line it shows, or null.
 * @param {Object} spec.requests - `start`, `pause`, `resume(subject, skip)`, `stop`, and
 *   `events(subject, afterSequence)`; each answers the API response.
 * @param {(step:Object)=>Promise<void>} [spec.inspect] - Opens what a step works on.
 * @param {boolean} [spec.controls] - false hides the controls, the intro and the notice: the host starts
 *   and resumes the run with its own actions.
 * @param {boolean} [spec.starts] - false hides the start and its notice: the host starts the run, and the
 *   panel pauses, resumes and stops it.
 * @param {Object<string,[string,string,string]>} [spec.categories] - The `[label, tone, meaning]` of each
 *   category a refused step names (`step.error.category`).
 */
export class AutoRunPanel {
  constructor(spec) {
    this.spec = spec;
    this.view = null;
    this.busy = false;
  }

  /** Whether the server still works on a run: it runs, or a pause or a stop waits for the worker. */
  static working(run) {
    return Boolean(run) && (ACTIVE.includes(run.status) || Boolean(run.requested));
  }

  /** The badge of a run that ended for review: the outcome its summary records; null for any other run. */
  static outcomeOf(run) {
    return run?.status === 'ready_for_review' ? (OUTCOME[run.summary?.outcome] ?? null) : null;
  }

  /**
   * Shows the run of a subject in a slot: mounts the panel for a new subject, then updates it.
   * @param {HTMLElement|null} slot
   * @param {Object} deps
   * @param {string} deps.subject - The id the requests name.
   * @param {Object|null} deps.run - The run view the server answered.
   * @param {boolean} deps.open - Whether the subject takes changes.
   * @param {boolean} deps.canMutate
   * @param {()=>Promise<void>} deps.refresh - Reads the subject again.
   * @param {Object} [deps.request] - What a start sends with the subject.
   * @param {string} [deps.closed] - Why the subject takes no start, in place of the closed notice.
   */
  update(slot, deps) {
    if (!slot) return;
    if (this.view?.subject !== deps.subject || !this.view.root.isConnected) this.mount(slot, deps.subject);
    this.view.deps = deps;
    this.paint();
  }

  mount(slot, subject) {
    const { prefix: p, ui, text } = this.spec;
    const { element, button } = ui;
    const root = element('section', `${p}-run`);
    root.setAttribute('aria-labelledby', `${p}-run-title`);
    const style = element('style');
    style.textContent = styleOf(p);
    const head = element('div', `${p}-head`);
    const title = element('h3', `${p}-title`, text.title);
    title.id = `${p}-run-title`;
    const state = element('span');
    const label = element('span', `${p}-label`);
    const status = element('div');
    status.setAttribute('role', 'status');
    status.append(state, document.createTextNode(' '), label);
    head.append(title, status);
    const controls = {
      start: button('fa-solid fa-play', text.start, () => this.start(), { primary: true, title: text.startTitle }),
      pause: button('fa-solid fa-pause', 'Pause', () => this.pause(), {
        title: 'Pause after the operation that runs. Everything it did stays.',
      }),
      resume: button('fa-solid fa-play', 'Resume', () => this.resume(false), {
        title: 'Continue from the last recorded step. A change you made makes the run plan again first.',
      }),
      skip: button('fa-solid fa-forward', 'Continue without this step', () => this.resume(true), {
        title: 'Skip the step that waits for you. Its findings stay in the review.',
      }),
      stop: button('fa-solid fa-stop', 'Stop', () => this.stop(), {
        title: 'Stop the run. Everything it did stays; nothing is published.',
      }),
    };
    const toolbar = element('div', ui.toolbar);
    toolbar.setAttribute('role', 'toolbar');
    toolbar.setAttribute('aria-label', 'Automatic run controls');
    toolbar.append(...Object.values(controls));
    toolbar.hidden = this.spec.controls === false;
    const intro = element('p', ui.muted, text.intro);
    const notice = element('p', ui.muted);
    const cards = element('div', `${p}-cards`);
    const timeline = element('ol', `${p}-timeline`);
    timeline.setAttribute('aria-label', 'Execution timeline');
    const extra = element('div');
    const log = element('ol', `${p}-log`);
    log.setAttribute('aria-label', 'Event history, newest first');
    log.setAttribute('aria-live', 'polite');
    log.setAttribute('aria-relevant', 'additions');
    const logBox = element('details');
    logBox.open = true;
    logBox.append(element('summary', `${p}-phase-name`, 'Event history'), log);
    const side = element('div', `${p}-side`);
    side.append(extra, logBox);
    const body = element('div', `${p}-body`);
    body.append(timeline, side);
    root.append(style, head, toolbar, intro, notice, cards, body);
    slot.replaceChildren(root);
    this.view = {
      subject,
      root,
      parts: { state, label, controls, toolbar, intro, notice, cards, body, timeline, extra, log },
      deps: null,
      log: { runId: '', last: 0, wanted: 0, reading: false },
      expanded: new Map(),
      timelineKey: '',
      cardsKey: '',
    };
  }

  /** The element a host draws its own content in, beside the event history. */
  get extra() {
    return this.view?.parts.extra ?? null;
  }

  /** Updates every part of the panel from the run as the server answered it. */
  paint() {
    const { parts, deps } = this.view;
    const { ui, text } = this.spec;
    const { run, open } = deps;
    const status = run?.status ?? '';
    const requested = run?.requested ?? '';
    const activity = run && !requested ? (this.spec.activity?.(run) ?? null) : null;
    const state = !run
      ? ['Not started', 'muted']
      : requested
        ? [requested === 'stop' ? 'Stopping' : 'Pausing', 'pending']
        : (activity?.state ?? AutoRunPanel.outcomeOf(run) ?? RUN_STATE[status]);
    if (parts.state.textContent !== state[0]) parts.state.replaceChildren(ui.badge(state));
    const label = activity?.label ?? this.labelOf(run);
    if (parts.label.textContent !== label) parts.label.textContent = label;
    const holds = ACTIVE.includes(status) || HELD.includes(status);
    const { start, pause, resume, skip, stop } = parts.controls;
    start.disabled = !open || holds;
    start.lastChild.textContent = ` ${run && !holds ? text.restart : text.start}`;
    pause.disabled = !ACTIVE.includes(status) || Boolean(requested);
    resume.disabled = !(HELD.includes(status) || (ACTIVE.includes(status) && requested === 'pause'));
    const held = run?.steps.find(({ id }) => id === run.waiting?.stepId);
    skip.disabled = status !== 'waiting_for_human' || Boolean(held?.required);
    skip.title = held?.required
      ? 'This step is required: fix it, then resume'
      : 'Skip the step that waits for you. Its findings stay in the review.';
    stop.disabled = !holds || requested === 'stop';
    // The toolbar shows the controls that apply now: a run that ended offers its restart only.
    start.hidden = holds || this.spec.starts === false;
    for (const control of [pause, resume, skip, stop]) control.hidden = control.disabled;
    parts.toolbar.setAttribute('aria-busy', String(this.busy));
    parts.intro.hidden = Boolean(run) || this.spec.controls === false;
    parts.notice.textContent = !open
      ? this.spec.starts === false
        ? ''
        : (deps.closed ?? text.notices.closed)
      : ACTIVE.includes(status)
        ? text.notices.active
        : status === 'paused'
          ? text.notices.paused
          : '';
    parts.notice.hidden = !parts.notice.textContent || this.spec.controls === false;
    const cardsKey = JSON.stringify([run?.id, status, run?.waiting, run?.summary?.label, run?.error?.message]);
    if (cardsKey !== this.view.cardsKey) {
      this.view.cardsKey = cardsKey;
      parts.cards.replaceChildren(...this.cards(run));
    }
    parts.body.hidden = !run;
    if (run) {
      this.paintTimeline(run);
      this.readLog(run);
    }
  }

  /** The one line that says where the run is. */
  labelOf(run) {
    const { ui, text } = this.spec;
    if (!run) return text.idle;
    const current = run.steps.find(({ status }) => status === 'pending' || status === 'running');
    switch (run.status) {
      case 'queued':
        return 'Waits for the worker';
      case 'planning':
        return text.planning;
      case 'running':
        return current ? `Now: ${current.title}` : 'Ends the run';
      case 'paused':
        return current ? `Next: ${current.title}` : 'Paused';
      case 'waiting_for_human':
        return run.waiting?.reason ?? 'A step needs you';
      case 'ready_for_review':
        return run.summary?.label ?? 'Ready';
      case 'failed':
        return run.error?.message ?? 'The run failed';
      default:
        return `Stopped ${ui.stamp(run.finishedAt)} · its work stays`;
    }
  }

  /** The cards of the run: the step that waits for the moderator, the summary of its outcome, or the failure. */
  cards(run) {
    if (!run) return [];
    const { prefix: p, ui, inspect } = this.spec;
    const { element, button } = ui;
    if (run.status === 'waiting_for_human') {
      const step = run.steps.find(({ id }) => id === run.waiting?.stepId);
      const category = this.categoryOf(step);
      const card = element('div', `${p}-card ${p}-card-bad`);
      card.setAttribute('role', 'alert');
      card.append(
        element(
          'div',
          ui.cardHead,
          `${category?.[0] ?? 'Needs human decision'} · ${step?.title ?? run.waiting?.stepId}`,
        ),
        element('p', '', run.waiting?.reason ?? ''),
        element(
          'p',
          ui.muted,
          category?.[2] ??
            (step?.required
              ? 'This step is required: fix it, then resume.'
              : 'Fix it, then resume; or continue without this step.'),
        ),
      );
      if (step && inspect)
        card.append(
          button('fa-solid fa-magnifying-glass', 'Inspect', () => inspect(step), {
            title: 'Open what this operation works on.',
          }),
        );
      return [card];
    }
    if (run.status === 'ready_for_review' && run.summary) return [this.spec.summaryCard(run)];
    if (run.status === 'failed') {
      const card = element('div', `${p}-card ${p}-card-bad`);
      card.setAttribute('role', 'alert');
      card.append(
        element('div', ui.cardHead, 'The run failed'),
        element('p', '', run.error?.message ?? ''),
        element('p', ui.muted, 'Run again: the new run reuses everything this one did.'),
      );
      return [card];
    }
    return [];
  }

  /**
   * A checklist card of a summary: each entry with its mark, its name, its state and its detail, then
   * the lists of findings, each collapsed but the first open one.
   * @param {Object} params
   * @param {string} params.label - The head of the card.
   * @param {boolean} params.attention - Whether the card asks for attention.
   * @param {string} params.aria - The name of the checklist.
   * @param {Array<{name:string, met:boolean, warned:boolean, detail:string}>} params.entries
   * @param {Array<[string, Object[], boolean]>} params.lists - Each title, its entries `{ message }`, open.
   * @returns {HTMLElement}
   */
  checklistCard({ label, attention, aria, entries, lists }) {
    const { prefix: p, ui } = this.spec;
    const { element } = ui;
    const card = element('div', `${p}-card ${attention ? `${p}-card-bad` : `${p}-card-good`}`);
    const checklist = element('ul', `${p}-levels`);
    checklist.setAttribute('aria-label', aria);
    for (const { name, met, warned, detail } of entries) {
      const [icon, tone, state] = !met
        ? ['fa-regular fa-circle', ui.muted, 'Not yet']
        : warned
          ? ['fa-solid fa-triangle-exclamation', '', 'Met with warnings']
          : ['fa-solid fa-circle-check', ui.good, 'Met'];
      const mark = element('i', `${icon} ${tone}`);
      mark.setAttribute('aria-hidden', 'true');
      const row = element('li');
      row.append(mark, element('strong', '', ` ${name}`), element('span', ui.muted, ` · ${state}`));
      if (detail) row.append(element('div', ui.muted, detail));
      checklist.append(row);
    }
    card.append(element('div', ui.cardHead, label), checklist);
    for (const [title, list, open] of lists)
      if (list.length > 0) {
        const box = element('details');
        box.open = open;
        const items = element('ul');
        for (const { message } of list) items.append(element('li', '', message));
        box.append(element('summary', '', `${title} · ${list.length}`), items);
        card.append(box);
      }
    return card;
  }

  /** The state of a phase from the steps the server recorded. */
  phaseState(phase, run) {
    const order = (id) => this.spec.phases.findIndex(([entry]) => entry === id);
    if (phase === 'review') return run.status === 'ready_for_review' ? 'done' : 'pending';
    const steps = run.steps.filter((step) => step.phase === phase);
    const later = run.steps.some(({ phase: other, status }) => order(other) > order(phase) && status !== 'pending');
    if (steps.length === 0) return later || run.status === 'ready_for_review' ? 'idle' : 'pending';
    if (steps.some(({ status }) => status === 'blocked')) return 'blocked';
    if (steps.every(({ status }) => status === 'done' || status === 'skipped')) return 'done';
    if (
      steps.some(({ status }) => status === 'running') ||
      (ACTIVE.includes(run.status) && steps.some(({ status }) => status === 'done'))
    )
      return 'running';
    return 'pending';
  }

  /** The `[label, tone, meaning]` of the category a refused step names, or null. */
  categoryOf(step) {
    return (!step?.error?.retryable && this.spec.categories?.[step?.error?.category]) || null;
  }

  /** The label of a step: the category of its refusal, a failure it retries, or its state. */
  stepLabel(step) {
    if (step.status === 'blocked') return this.categoryOf(step)?.[0] ?? STATE.blocked[2];
    if (step.status === 'pending' && step.error?.retryable) return 'Retryable failure';
    return STATE[step.status][2];
  }

  /** The tone class of a state. */
  tone(state) {
    return this.spec.ui[STATE[state][1]] ?? '';
  }

  /** The timeline: each phase with its state and its steps. It paints again only when a step changed. */
  paintTimeline(run) {
    const { prefix: p, ui, phases, decisionOf } = this.spec;
    const { element } = ui;
    const key = JSON.stringify([
      run.id,
      run.status,
      run.steps.map((step) => [step.id, step.status, step.attempts, decisionOf(step), step.output]),
    ]);
    if (key === this.view.timelineKey) return;
    this.view.timelineKey = key;
    const { timeline } = this.view.parts;
    const focused = timeline.contains(document.activeElement) ? document.activeElement.dataset.key : '';
    const items = phases.map(([phase, name]) => {
      const state = this.phaseState(phase, run);
      const steps = run.steps.filter((step) => step.phase === phase);
      const [icon, , label] = STATE[state];
      const tone = this.tone(state);
      const item = element('li', `${p}-phase`);
      item.dataset.state = state;
      const done = steps.filter(({ status }) => status === 'done' || status === 'skipped').length;
      const line = [element('i', `${icon} ${tone}`), element('span', `${p}-phase-name`, name)];
      line[0].setAttribute('aria-hidden', 'true');
      const stateText = element('span', tone, steps.length > 1 ? `${label} · ${done} of ${steps.length}` : label);
      if (steps.length === 0) {
        const head = element('div', `${p}-phase-head`);
        head.append(...line, stateText);
        item.append(head);
        return item;
      }
      const box = element('details');
      box.open = this.view.expanded.get(phase) ?? (state === 'running' || state === 'blocked');
      box.ontoggle = () => this.view.expanded.set(phase, box.open);
      const summary = element('summary');
      summary.append(...line, stateText);
      const list = element('ol', `${p}-steps`);
      list.append(...steps.map((step) => this.stepItem(step)));
      box.append(summary, list);
      item.append(box);
      return item;
    });
    timeline.replaceChildren(...items);
    if (focused) timeline.querySelector(`[data-key="${CSS.escape(focused)}"]`)?.focus();
  }

  /** One step: its state, what it does and why, its decision, what it read and wrote, its findings and error. */
  stepItem(step) {
    const { prefix: p, ui, decisionOf, outputLines, inspect } = this.spec;
    const { element, button } = ui;
    const item = element('li', `${p}-step`);
    item.dataset.status = step.status;
    const [icon] = STATE[step.status];
    const tone = this.tone(step.status);
    const head = element('div', `${p}-step-head`);
    const mark = element('i', `${icon} ${tone}`);
    mark.setAttribute('aria-hidden', 'true');
    head.append(mark, element('strong', '', step.title), element('span', tone, this.stepLabel(step)));
    const decision = decisionOf(step);
    if (decision) head.append(element('span', ui.chip, decision));
    if (inspect) {
      const control = button('fa-solid fa-magnifying-glass', 'Inspect', () => inspect(step), {
        title: `Open what ${step.title} works on.`,
      });
      control.dataset.key = `inspect:${step.id}`;
      head.append(control);
    }
    item.append(head, element('p', ui.muted, `Why: ${step.reason}`));
    const reason = typeof step.decision === 'object' ? step.decision?.reason : '';
    if (reason) item.append(element('p', '', `Decision: ${reason}`));
    const lines = [];
    outputLines(step, (text) => lines.push(element('p', '', text)), lines);
    item.append(...lines);
    if (step.findings.length > 0) {
      const list = element('ul');
      for (const { level, message } of step.findings)
        list.append(
          element('li', level === 'blocker' ? ui.bad : level === 'info' ? ui.muted : '', `${LEVEL[level]}: ${message}`),
        );
      item.append(list);
    }
    if (step.error?.retryable)
      item.append(
        element(
          'p',
          ui.bad,
          `Try ${step.attempts} failed: ${step.error.message}${step.nextAttemptAt ? ` · next try ${ui.stamp(step.nextAttemptAt)}` : ''}`,
        ),
      );
    else if (step.status === 'blocked' && this.categoryOf(step))
      item.append(element('p', ui.muted, this.categoryOf(step)[2]));
    if (step.skippedBy)
      item.append(element('p', ui.muted, `A moderator continued without it ${ui.stamp(step.finishedAt)}`));
    return item;
  }

  /**
   * Reads the events after the last one on the page, and adds them at the top of the history. A read
   * goes on, a bounded number of pages, until it holds the newest sequence any paint saw meanwhile, so
   * the last events of a run show after the polls stop.
   */
  async readLog(run) {
    const { view } = this;
    const { log } = view;
    const list = view.parts.log;
    if (log.runId !== run.id) {
      Object.assign(log, { runId: run.id, last: 0, wanted: 0 });
      list.replaceChildren();
    }
    log.wanted = Math.max(log.wanted, run.sequence);
    if (log.reading || log.wanted <= log.last) return;
    log.reading = true;
    try {
      for (let page = 0, more = true; page < LOG_PAGES && (more || log.last < log.wanted); page++) {
        const response = await this.spec.requests.events(view.subject, log.last);
        if (response.status !== 'success' || response.data.runId !== log.runId) return;
        for (const event of response.data.events) list.prepend(this.eventItem(event));
        if (response.data.last === log.last) await new Promise((done) => setTimeout(done, LOG_RETRY_MS));
        log.last = response.data.last;
        more = response.data.more;
      }
      while (list.children.length > LOG_LIMIT) list.lastChild.remove();
    } finally {
      log.reading = false;
    }
  }

  eventItem({ action, itemId, subject, reason, createdAt, at }) {
    const { element } = this.spec.ui;
    const item = element('li');
    const date = new Date(createdAt ?? at);
    const time = element('time', '', date.toLocaleTimeString());
    time.dateTime = date.toISOString();
    item.append(time, element('strong', '', this.spec.events[action] ?? action));
    if (itemId || subject) item.append(document.createTextNode(` · ${itemId || subject}`));
    if (reason) item.append(element('div', this.spec.ui.muted, reason));
    return item;
  }

  /** Sends one request at a time, tells its outcome, and reads the subject again. */
  async act(call, success) {
    const { deps, parts, subject } = this.view;
    const { ui } = this.spec;
    if (!deps.canMutate) return ui.denied();
    if (this.busy) return;
    this.busy = true;
    parts.toolbar.setAttribute('aria-busy', 'true');
    try {
      const response = await call(subject);
      if (response.status !== 'success') ui.refusal(response);
      else if (success) ui.notify(success, 'success');
      await deps.refresh();
    } finally {
      this.busy = false;
      parts.toolbar.setAttribute('aria-busy', 'false');
    }
  }

  async confirm({ id, text, confirmLabel, danger = false }) {
    const answer = await Modal.RenderConfirm({ id, confirmLabel, danger, html: async () => confirmBody(text) });
    return answer.status === 'confirm';
  }

  async start() {
    const { prefix: p, text, requests, ui } = this.spec;
    const { deps } = this.view;
    if (!deps.canMutate) return ui.denied();
    if (!(await this.confirm({ id: `${p}-start-confirm`, confirmLabel: 'Start run', text: text.confirm.start })))
      return;
    await this.act((subject) => requests.start(subject, deps.request), text.done.start);
  }

  async pause() {
    await this.act((subject) => this.spec.requests.pause(subject), 'The run pauses after the operation that runs.');
  }

  async resume(skip) {
    const { prefix: p, requests } = this.spec;
    const run = this.view.deps.run;
    if (skip) {
      const step = run.steps.find(({ id }) => id === run.waiting?.stepId);
      if (
        !(await this.confirm({
          id: `${p}-skip-confirm`,
          confirmLabel: 'Continue without it',
          text: `Continue without "${step?.title ?? run.waiting?.stepId}"? ${run.waiting?.reason ?? ''} The run marks the step skipped with your name, and its findings stay in the review.`,
        }))
      )
        return;
    }
    await this.act(
      (subject) => requests.resume(subject, skip),
      skip ? 'The run continues without that step.' : 'The run resumes.',
    );
  }

  async stop() {
    const { prefix: p, text, requests } = this.spec;
    if (
      !(await this.confirm({
        id: `${p}-stop-confirm`,
        confirmLabel: 'Stop run',
        danger: true,
        text: text.confirm.stop,
      }))
    )
      return;
    await this.act((subject) => requests.stop(subject), 'The run stops after the operation that runs.');
  }
}
