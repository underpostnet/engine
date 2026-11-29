/**
 * The world view of the Saga Engine: the target world of a candidate, the economy it runs, and each
 * market profile, economy and world configuration the candidate drafts, by domain. Each draft shows
 * what the publication does with it, its checks, the store it was made from and its changes from the
 * stored document. A moderator edits or rejects each draft: each decision is a new revision, and the
 * report checks it again. The server checks and saves; this view shows the report and sends the
 * decisions.
 *
 * @module src/client/components/cyberia/SagaWorldCyberia.js
 */
import { Modal } from '../core/Modal.js';
import { NotificationManager } from '../core/NotificationManager.js';
import { escapeHtml, s } from '../core/VanillaJs.js';
import { CyberiaSagaWorkflowService } from '../../services/cyberia-saga-workflow/CyberiaSagaWorkflowService.js';
import { CHANGE_STYLE, changeList } from './SagaPackageCyberia.js';

/** The domains of a world draft, in the order a world needs them. */
const DOMAINS = Object.freeze([
  { id: 'market', label: 'Market profiles', icon: 'fa-solid fa-store' },
  { id: 'economy', label: 'Economies', icon: 'fa-solid fa-coins' },
  { id: 'conf', label: 'World configuration', icon: 'fa-solid fa-sliders' },
]);

/** What the publication does with a draft. */
const OPERATIONS = Object.freeze({ create: 'Creates it', update: 'Updates it', none: 'No change' });

/** The state of a draft, from the most severe row of its checks. */
const LEVELS = Object.freeze({
  error: { label: 'Blocking', icon: 'fa-solid fa-circle-xmark' },
  warning: { label: 'Warning', icon: 'fa-solid fa-triangle-exclamation' },
  pending: { label: 'Pending publication', icon: 'fa-solid fa-hourglass-half' },
  ok: { label: 'In the store', icon: 'fa-solid fa-circle-check' },
});

const notify = (text, status = 'error') => NotificationManager.Push({ html: escapeHtml(text), status });
const keyOf = ({ domain, code }) => `${domain}:${code}`;
const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;

/** The base of a draft, as a moderator reads it: a revision, or the economy a conf names. */
const baseText = (domain, base) =>
  base === null || base === undefined ? 'nothing' : domain === 'conf' ? `economy ${base}` : `revision ${base}`;

class SagaWorld {
  /** The slot, the parameters and the decision that runs, of the view in the page. */
  static view = { root: null, params: null, busy: false };

  static style = css`
    .saga-world-head {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr));
      gap: 6px 12px;
      margin-bottom: 10px;
    }
    .saga-world-domain {
      margin: 12px 0 6px;
      font-size: 14px;
    }
    .saga-world-draft {
      padding: 8px 10px;
      margin-bottom: 8px;
      border: 1px solid var(--studio-subtle-border, #8884);
      border-left-width: 4px;
      border-radius: 6px;
      min-width: 0;
    }
    .saga-world-draft:focus-visible {
      outline: 2px solid var(--studio-accent, #8888);
      outline-offset: 2px;
    }
    .saga-world-draft[data-level='error'] {
      border-left-color: #e53935;
    }
    .saga-world-draft[data-level='warning'] {
      border-left-color: #d49a00;
    }
    .saga-world-draft[data-level='ok'] {
      border-left-color: #2e9d57;
    }
    .saga-world-draft[data-level='pending'] {
      border-left-color: #888;
    }
    .saga-world-draft-head {
      display: flex;
      flex-wrap: wrap;
      gap: 6px 10px;
      align-items: center;
    }
    .saga-world-draft-head strong {
      font-family: monospace;
      overflow-wrap: anywhere;
    }
    .saga-world-checks {
      margin: 6px 0;
      padding-left: 18px;
      font-size: 12px;
    }
    .saga-world-draft[data-level='error'] .saga-world-state i {
      color: #e53935;
    }
    .saga-world-draft[data-level='warning'] .saga-world-state i {
      color: #d49a00;
    }
    .saga-world-draft[data-level='ok'] .saga-world-state i {
      color: #2e9d57;
    }
    .saga-world-editor {
      width: 100%;
      min-height: 50vh;
      font-family: monospace;
      font-size: 12px;
    }
    ${CHANGE_STYLE}
  `;

  /**
   * Shows the world of a report in a slot.
   * @param {HTMLElement|null} root
   * @param {Object} params
   * @param {Object|null} params.report - The report of a revision, with its `world`.
   * @param {Object|null} params.workflow - The workflow view: its newest revision holds the drafts a decision changes.
   * @param {boolean} params.canMutate
   * @param {()=>Promise<void>} params.onRead - Reads the report again.
   * @param {(view:Object)=>Promise<void>} params.onChanged - Takes the workflow view a decision answers.
   */
  static paint(root, params) {
    if (!root) return;
    Object.assign(SagaWorld.view, { root, params });
    root.innerHTML = html`<style>
        ${SagaWorld.style}
      </style>
      <div class="saga-world">${SagaWorld.render(params)}</div>`;
    SagaWorld.bind(root, params);
  }

  static render({ report, workflow, canMutate }) {
    if (!report)
      return html`<button type="button" class="studio-form-button saga-world-read">
        <i class="fa-solid fa-earth-americas" aria-hidden="true"></i> Read the world drafts
      </button>`;
    const { world, source } = report;
    if (!world)
      return html`<div class="studio-form-hint">
        The package does not compile: the world of the saga shows once it compiles.
      </div>`;
    const newest = source.revision === workflow?.latest?.revision;
    const decides = canMutate && newest && !SagaWorld.view.busy;
    const { stored, next } = world.economyCode;
    const field = (label, value) =>
      html`<div class="studio-form-field">
        <span>${label}</span><span class="studio-form-mono">${escapeHtml(value)}</span>
      </div>`;
    return html`<div class="saga-world-head">
        ${field('Target world', world.code)}
        ${field(
          'Economy it runs',
          stored === next ? stored || '—' : `${stored || 'none'} → ${next} once the saga is published`,
        )}
        ${workflow ? field('Revision', String(source.revision)) : ''}
      </div>
      <div class="studio-form-row">
        <span class="studio-form-hint saga-world-state-line" role="status" aria-live="polite" style="flex: 1 1 14rem;"
          >${escapeHtml(
            !workflow
              ? 'The saga of the served artifact holds no world draft: a workflow revision holds them.'
              : !newest
                ? `Revision ${workflow.latest?.revision} is newer: read the world drafts again before you decide.`
                : SagaWorld.view.busy
                  ? 'Saves the decision as a new revision…'
                  : 'Each edit or rejection is a new revision. The report then checks the world again.',
          )}</span
        >
        <button type="button" class="studio-form-button saga-world-read">
          <i class="fa-solid fa-rotate" aria-hidden="true"></i> Read again
        </button>
      </div>
      ${
        !workflow
          ? ''
          : world.drafts.length === 0
            ? html`<div class="studio-form-hint">
                Revision ${source.revision} drafts no world document. Generate Saga drafts the market profiles and the
                economy the world lacks, and a repair drafts what the world economy must change.
              </div>`
            : DOMAINS.map(({ id, label, icon }) => {
                const drafts = world.drafts.filter(({ domain }) => domain === id);
                if (drafts.length === 0) return '';
                return html`<section aria-label="${label}">
                  <h4 class="saga-world-domain">
                    <i class="${icon}" aria-hidden="true"></i> ${label} (${drafts.length})
                  </h4>
                  ${drafts.map((draft) => SagaWorld.draftHtml(draft, report.rows, decides)).join('')}
                </section>`;
              }).join('')
      }`;
  }

  /** One draft: what the publication does, its checks, its base and its changes. */
  static draftHtml(draft, rows, decides) {
    const { domain, code, base, current, op, total, changes } = draft;
    const key = keyOf(draft);
    const checks = rows.filter((row) => row.category === 'world' && row.draft === key);
    const level =
      ['error', 'warning', 'pending', 'ok'].find((name) => checks.some((row) => row.level === name)) ?? 'ok';
    const state = LEVELS[level];
    const disabled = decides ? '' : 'disabled';
    return html`<article class="saga-world-draft" data-level="${level}" data-draft="${escapeHtml(key)}" tabindex="-1">
      <div class="saga-world-draft-head">
        <strong>${escapeHtml(code)}</strong>
        <span class="studio-form-chip">${OPERATIONS[op]}</span>
        <span class="studio-form-chip saga-world-state"
          ><i class="${state.icon}" aria-hidden="true"></i> ${state.label}</span
        >
      </div>
      ${
        checks.length > 0
          ? html`<ul class="saga-world-checks" aria-label="Checks of ${escapeHtml(key)}">
              ${checks.map(({ message }) => html`<li>${escapeHtml(message)}</li>`).join('')}
            </ul>`
          : ''
      }
      <div class="studio-form-hint">
        Made from ${escapeHtml(baseText(domain, base))} · the store holds ${escapeHtml(baseText(domain, current))} now
      </div>
      ${
        total > 0
          ? html`<details ${total <= 8 ? 'open' : ''}>
              <summary>
                ${plural(total, 'change')} from the stored
                document${total > changes.length ? `; the first ${changes.length} show` : ''}
              </summary>
              ${changeList(changes, '(document)')}
            </details>`
          : ''
      }
      <div class="studio-form-row">
        <button
          type="button"
          class="studio-form-button"
          data-world-edit="${escapeHtml(key)}"
          aria-label="Edit the draft of ${escapeHtml(`${domain} ${code}`)}"
          ${disabled}
        >
          <i class="fa-solid fa-pen" aria-hidden="true"></i> Edit
        </button>
        <button
          type="button"
          class="studio-form-button"
          data-world-reject="${escapeHtml(key)}"
          aria-label="Reject the draft of ${escapeHtml(`${domain} ${code}`)}"
          ${disabled}
        >
          <i class="fa-solid fa-xmark" aria-hidden="true"></i> Reject
        </button>
      </div>
    </article>`;
  }

  static bind(root, params) {
    for (const button of root.querySelectorAll('.saga-world-read')) button.onclick = () => params.onRead();
    for (const button of root.querySelectorAll('[data-world-edit]'))
      button.onclick = () => SagaWorld.edit(button.dataset.worldEdit);
    for (const button of root.querySelectorAll('[data-world-reject]'))
      button.onclick = () => SagaWorld.reject(button.dataset.worldReject);
  }

  /** Shows and focuses the draft a report link names. */
  static focus(key) {
    const article = [...(SagaWorld.view.root?.querySelectorAll('[data-draft]') ?? [])].find(
      (node) => node.dataset.draft === key,
    );
    if (!article) return;
    article.scrollIntoView({ block: 'center' });
    article.focus({ preventScroll: true });
  }

  /** Edits the document and the reason of a draft. The edit is made from the store the review shows. */
  static async edit(key) {
    const { report, workflow } = SagaWorld.view.params;
    const draft = workflow.drafts.find((entry) => keyOf(entry) === key);
    const review = report.world.drafts.find((entry) => keyOf(entry) === key);
    if (!draft || !review) return;
    const answer = await Modal.RenderConfirm({
      id: 'saga-world-edit',
      confirmLabel: 'Save as a new revision',
      html: async () =>
        html`<div class="in section-mp">
          <p>Edit the ${escapeHtml(`${draft.domain} ${draft.code}`)} draft. The code stays the same.</p>
          <label class="studio-form-field"
            ><span>Reason</span
            ><input class="saga-world-edit-reason" name="reason" value="${escapeHtml(draft.reason ?? '')}"
          /></label>
          <label class="studio-form-field"
            ><span>Document (JSON)</span
            ><textarea class="saga-world-editor saga-world-edit-data" name="data" spellcheck="false">
${escapeHtml(JSON.stringify(draft.data, null, 2))}</textarea>
          </label>
        </div>`,
    });
    if (answer.status !== 'confirm') return;
    let data;
    try {
      data = JSON.parse(answer.values.data ?? '');
    } catch {
      return notify('The document is not JSON: nothing is saved.');
    }
    const reason = answer.values.reason?.trim() ?? '';
    await SagaWorld.save(
      workflow.drafts.map((entry) => (keyOf(entry) === key ? { ...entry, data, reason, base: review.current } : entry)),
      `The ${draft.domain} ${draft.code} draft is saved as a new revision`,
    );
  }

  /** Rejects a draft: the next revision drops it, and the publication leaves its stored document as it is. */
  static async reject(key) {
    const { workflow } = SagaWorld.view.params;
    const draft = workflow.drafts.find((entry) => keyOf(entry) === key);
    if (!draft) return;
    const answer = await Modal.RenderConfirm({
      id: 'saga-world-reject',
      confirmLabel: 'Reject',
      html: async () =>
        html`<div class="in section-mp" style="text-align: center">
          Reject the ${escapeHtml(`${draft.domain} ${draft.code}`)} draft? The next revision drops it, and the
          publication leaves the stored document as it is.
        </div>`,
    });
    if (answer.status !== 'confirm') return;
    await SagaWorld.save(
      workflow.drafts.filter((entry) => keyOf(entry) !== key),
      `The ${draft.domain} ${draft.code} draft is rejected in a new revision`,
    );
  }

  /** Saves the package of the newest revision with these drafts as the next revision. */
  static async save(drafts, done) {
    const { view } = SagaWorld;
    if (view.busy) return;
    const { workflow, onChanged } = view.params;
    view.busy = true;
    SagaWorld.paint(view.root, view.params);
    const result = await CyberiaSagaWorkflowService.saveCandidate({
      id: workflow._id,
      body: { package: workflow.package, drafts, parent: workflow.latest.revision },
    }).catch((error) => ({ status: 'error', message: error.message }));
    view.busy = false;
    if (result.status !== 'success') {
      notify(result.message, result.code === 409 ? 'warning' : 'error');
      SagaWorld.paint(view.root, view.params);
      return;
    }
    notify(done, 'success');
    await onChanged(result.data);
  }
}

export { SagaWorld };
