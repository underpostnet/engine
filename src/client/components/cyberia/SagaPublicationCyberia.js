/**
 * The Publication of the Saga Engine: one action that writes the approved Final Review to the live
 * database this host serves, and its result. The database publication and the game server runtime are
 * two states, shown apart: a published saga stays published whatever its game servers do. A hot reload
 * of the running game servers is optional and comes after the database publication. A publication that
 * holds after a write shows its reason and resumes from the step that holds; a step is never skipped.
 * The operations, the events and the game servers stay in the collapsed details of the area.
 *
 * @module src/client/components/cyberia/SagaPublicationCyberia.js
 */
import { NotificationManager } from '../core/NotificationManager.js';
import { escapeHtml } from '../core/VanillaJs.js';
import { CyberiaSagaWorkflowService as Workflow } from '../../services/cyberia-saga-workflow/CyberiaSagaWorkflowService.js';
import { SagaRuntimeCyberia } from './SagaRuntimeCyberia.js';
import { SAGA_FAILURE_CATEGORIES, SAGA_PUBLICATION_STATES } from './SharedDefaultsCyberia.js';

const notify = (text, status = 'error') => NotificationManager.Push({ html: escapeHtml(text), status });
const when = (date) => (date ? new Date(date).toLocaleString() : '—');

/** The editor that holds the resource of a held operation, by the view of its link. */
const EDITORS = Object.freeze({ procedural: 'Open in the Procedural Engine' });
const WORKING = Object.freeze(['preparing', 'writing', 'verifying']);

class SagaPublicationCyberia {
  /** The slot, the parameters, the key of what it shows, whether the moderator asks for a hot reload, and a request that runs. */
  static view = { root: null, params: null, key: '', reload: false, busy: false };

  static style = css`
    .saga-publish-card {
      padding: 12px 14px;
      margin-bottom: 10px;
      border: 1px solid var(--studio-subtle-border, #8884);
      border-left-width: 4px;
      border-radius: 6px;
    }
    .saga-publish-card[data-state='published'] {
      border-left-color: var(--studio-positive, #2e9d57);
    }
    .saga-publish-card[data-state='failed'],
    .saga-publish-card[data-state='recovering'] {
      border-left-color: #e53935;
    }
    .saga-publish-card h3 {
      margin: 0 0 8px;
      font-size: 16px;
    }
    .saga-publish-card p {
      margin: 4px 0 8px;
    }
    .saga-publish-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
      margin: 10px 0;
    }
    .saga-publish-primary {
      font-weight: bold;
      border-color: var(--studio-accent, #5aa7ff);
    }
    .saga-publish-result {
      display: grid;
      grid-template-columns: minmax(9rem, max-content) 1fr;
      gap: 6px 12px;
      margin: 10px 0 0;
      align-items: start;
    }
    .saga-publish-result dt {
      font-weight: bold;
    }
    .saga-publish-result dd {
      margin: 0;
      min-width: 0;
    }
    .saga-publish-chip[data-tone='good'] {
      background: var(--studio-positive, #2e9d57);
      color: #fff;
    }
    .saga-publish-chip[data-tone='pending'] {
      background: #c77700;
      color: #fff;
    }
    .saga-publish-chip[data-tone='bad'] {
      background: #e53935;
      color: #fff;
    }
    @media (max-width: 480px) {
      .saga-publish-result {
        grid-template-columns: 1fr;
      }
    }
  `;

  /**
   * Shows the publication of a workflow in a slot.
   * @param {HTMLElement|null} root
   * @param {Object} params
   * @param {Object|null} params.workflow - The workflow view.
   * @param {boolean} params.canMutate
   * @param {()=>Promise<void>} params.refresh - Reads the workflow again.
   * @param {(tab:string)=>void} params.open - Opens a view of the Saga Engine.
   * @param {(link:Object)=>void} params.follow - Opens the editor a link names.
   */
  static load(root, params) {
    const { view } = SagaPublicationCyberia;
    if (!root) return;
    const { workflow, canMutate } = params;
    const run = SagaPublicationCyberia.currentRun(workflow);
    const key = JSON.stringify([
      workflow?._id,
      workflow?.finalReviewApproved,
      workflow?.reviewApproval?.at,
      workflow?.publicationState,
      workflow?.stale?.at,
      run?.id,
      run?.status,
      run?.steps.map(({ status }) => status),
      canMutate,
    ]);
    Object.assign(view, { root, params });
    if (view.key === key && root.firstChild) return;
    view.key = key;
    SagaPublicationCyberia.paint();
  }

  /** The publication of the approved revision, or null: an older one is no publication of this revision. */
  static currentRun(workflow) {
    const run = workflow?.publicationRun;
    return run && run.basis?.revision === workflow.approval?.revision ? run : null;
  }

  /** Paints the card: what the moderator does now, then the database and runtime results. */
  static paint() {
    const { root, params } = SagaPublicationCyberia.view;
    const { workflow } = params;
    if (!workflow) {
      root.innerHTML = html`<div class="saga-engine-empty">Select or start a saga.</div>`;
      return;
    }
    const run = SagaPublicationCyberia.currentRun(workflow);
    const state = run ? workflow.publicationState : 'not-started';
    root.innerHTML = html`<style>
        ${SagaPublicationCyberia.style}
      </style>
      <section class="saga-publish-card" data-state="${state}" aria-labelledby="saga-publish-title">
        ${SagaPublicationCyberia.actionHtml(workflow, run, state)}
        ${run ? SagaPublicationCyberia.resultHtml(state) : ''}
      </section>`;
    SagaPublicationCyberia.bind(root, workflow);
    const runtime = root.querySelector('.saga-publish-runtime');
    if (runtime) SagaRuntimeCyberia.load(runtime, workflow, { canMutate: params.canMutate });
  }

  /** What the moderator does in a state: approve first, publish, follow the work, resume, or nothing more. */
  static actionHtml(workflow, run, state) {
    const { canMutate } = SagaPublicationCyberia.view.params;
    const revision = workflow.approval?.revision;
    const title = (text) => html`<h3 id="saga-publish-title">${escapeHtml(text)}</h3>`;
    if (state === 'published') return title(`Revision ${revision} is in the live database`);
    if (WORKING.includes(state)) {
      const done = run.steps.filter(({ status }) => status === 'done').length;
      const current = run.steps.find(({ status }) => ['running', 'pending'].includes(status));
      return html`${title(`Publishing revision ${revision} to the live database`)}
        <p role="status" aria-live="polite">
          ${escapeHtml(current?.title ?? 'Preparing')} · ${done} of ${run.steps.length || '…'} operations done
        </p>`;
    }
    if (state === 'recovering') {
      const held = run.steps.find(({ id }) => id === run.waiting?.stepId);
      const [label, , meaning] = SAGA_FAILURE_CATEGORIES[held?.error?.category] ?? [];
      const editor = EDITORS[held?.error?.link?.view];
      return html`${title(label ? `The publication needs recovery · ${label}` : 'The publication needs recovery')}
        <p role="alert">${escapeHtml(run.waiting?.reason ?? run.error?.message ?? 'An operation holds.')}</p>
        <p class="studio-form-hint">
          What the publication wrote stays.
          ${escapeHtml(meaning ?? 'Fix the cause, then resume: it continues from the operation it stopped at.')}
        </p>
        <div class="saga-publish-actions">
          ${
            editor
              ? html`<button type="button" class="studio-form-button saga-publish-editor">
                  <i class="fa-solid fa-up-right-from-square" aria-hidden="true"></i> ${escapeHtml(editor)}
                </button>`
              : ''
          }
          <button
            type="button"
            class="studio-form-button saga-publish-primary saga-publish-resume"
            ${canMutate ? '' : 'disabled'}
          >
            <i class="fa-solid fa-play" aria-hidden="true"></i> Resume publication
          </button>
        </div>`;
    }
    if (workflow.stale)
      return html`${title('Publication')}
        <p role="alert">${escapeHtml(workflow.next)}</p>
        <p class="studio-form-hint">
          A stale workflow publishes nothing: reset it from the header, then run it again on the current live state.
        </p>`;
    if (!workflow.finalReviewApproved)
      return html`${title('Publication')}
        <p>Approve the Final Review first: the publication writes what it approved.</p>
        <div class="saga-publish-actions">
          <button type="button" class="studio-form-button saga-publish-review">
            <i class="fa-solid fa-clipboard-check" aria-hidden="true"></i> Open Final Review
          </button>
        </div>`;
    const { reviewApproval: approval } = workflow;
    return html`${title(`Publish revision ${revision} to the live database`)}
      <p>
        This publishes the approved saga and all required external dependencies to the live content database served by
        this host. A running cyberia-server is not required.
      </p>
      <ul class="studio-form-hint">
        <li>Final Review approved ${escapeHtml(when(approval.at))}</li>
        <li>
          ${approval.list.length > 0 ? `Lists world ${escapeHtml(approval.list.join(', '))} for players` : 'Lists no world'}
        </li>
      </ul>
      ${
        state === 'failed'
          ? html`<p role="alert">
              ${escapeHtml(run.error?.message ?? 'The publication did not start.')} Nothing was written.
            </p>`
          : ''
      }
      <label class="studio-form-toggle">
        <input type="checkbox" class="saga-publish-reload" ${SagaPublicationCyberia.view.reload ? 'checked' : ''} />
        <span>Request hot reload on currently active game servers</span>
      </label>
      <div class="studio-form-hint">
        The reload request follows the database publication and never holds it. A game server that starts later loads
        the published revision.
      </div>
      <div class="saga-publish-actions">
        <button
          type="button"
          class="studio-form-button saga-publish-primary saga-publish-start"
          ${canMutate ? '' : 'disabled'}
        >
          <i class="fa-solid fa-cloud-arrow-up" aria-hidden="true"></i> Publish to Live Database
        </button>
      </div>`;
  }

  /** The two results, apart: the database publication, and the runtime of the game servers. */
  static resultHtml(state) {
    const [label, tone] = SAGA_PUBLICATION_STATES[state];
    return html`<dl class="saga-publish-result">
      <dt>Database publication</dt>
      <dd>
        <span class="studio-form-chip saga-publish-chip" data-tone="${tone}" role="status"
          >${escapeHtml(label)}</span
        >
      </dd>
      <dt>Runtime</dt>
      <dd class="saga-publish-runtime"></dd>
    </dl>`;
  }

  /** Wires the controls of the card. */
  static bind(root, workflow) {
    const { view } = SagaPublicationCyberia;
    const reload = root.querySelector('.saga-publish-reload');
    if (reload) reload.onchange = () => (view.reload = reload.checked);
    const review = root.querySelector('.saga-publish-review');
    if (review) review.onclick = () => view.params.open('review');
    const start = root.querySelector('.saga-publish-start');
    if (start)
      start.onclick = () =>
        SagaPublicationCyberia.request(start, () =>
          Workflow.startRun({
            id: workflow._id,
            run: 'publication',
            revision: workflow.approval.revision,
            reload: view.reload,
          }),
        );
    const editor = root.querySelector('.saga-publish-editor');
    if (editor) {
      const run = SagaPublicationCyberia.currentRun(workflow);
      editor.onclick = () => view.params.follow(run.steps.find(({ id }) => id === run.waiting?.stepId).error.link);
    }
    const resume = root.querySelector('.saga-publish-resume');
    if (resume)
      resume.onclick = () =>
        SagaPublicationCyberia.request(resume, () =>
          Workflow.resumeRun({ id: workflow._id, run: 'publication', skip: false }),
        );
  }

  /** Sends one request of the card, then reads the workflow again. */
  static async request(button, send) {
    const { view } = SagaPublicationCyberia;
    if (view.busy) return;
    view.busy = true;
    button.disabled = true;
    const { status, message, code } = await send();
    view.busy = false;
    if (status !== 'success') {
      button.disabled = false;
      return notify(message, code === 409 ? 'warning' : 'error');
    }
    await view.params.refresh();
  }
}

export { SagaPublicationCyberia };
