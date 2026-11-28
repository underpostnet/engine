/**
 * The procedural review of the Saga Engine: the procedural candidate the Procedural Auto Run made for
 * the approved revision, as the server resolves it. It shows each map with its result, each render
 * with its state, each entity a map of the saga composes with the entity default the runtime picks
 * for it, its live, dead, drop and inventory items with the spawn state, type and render of each, its
 * combat readiness, and the audio of each map. A moderator adjusts each one in its own editor and
 * approves the exact run and readiness snapshot; the server checks and records the approval.
 *
 * @module src/client/components/cyberia/SagaProceduralReviewCyberia.js
 */
import { NotificationManager } from '../core/NotificationManager.js';
import { escapeHtml } from '../core/VanillaJs.js';
import { CyberiaSagaWorkflowService as Workflow } from '../../services/cyberia-saga-workflow/CyberiaSagaWorkflowService.js';
import { linkControl } from './SagaReportCyberia.js';

/** The lifecycle lists of an entity default, in the order the runtime meets them. */
const LIFECYCLE = Object.freeze([
  ['live', 'Live'],
  ['dead', 'Dead'],
  ['drop', 'Drop'],
  ['inventory', 'Inventory'],
]);

/** What keeps a hostile bot from fighting, in words. */
const COMBAT = Object.freeze({
  'no-weapon': 'It wears no weapon',
  'no-attack': 'No item it wears triggers an attack skill: it deals no damage',
});

const notify = (text, status = 'error') => NotificationManager.Push({ html: escapeHtml(text), status });
const short = (digest) => (digest ? digest.replace(/^sha256:/, '').slice(0, 12) : '—');
const list = (values) => (values.length > 0 ? values.join(', ') : 'none');

/** A table with a caption and one header row; each cell is escaped unless it is `{ html }`. */
const table = (caption, heads, rows, empty) =>
  rows.length === 0
    ? html`<div class="studio-form-hint">${escapeHtml(empty)}</div>`
    : html`<div class="procedural-review-scroll">
        <table class="procedural-review-table">
          <caption>
            ${escapeHtml(caption)}
          </caption>
          <thead>
            <tr>
              ${heads.map((head) => html`<th scope="col">${escapeHtml(head)}</th>`).join('')}
            </tr>
          </thead>
          <tbody>
            ${rows
              .map(
                (row) =>
                  html`<tr>
                    ${row.map((value) => html`<td>${value?.html ?? escapeHtml(String(value ?? ''))}</td>`).join('')}
                  </tr>`,
              )
              .join('')}
          </tbody>
        </table>
      </div>`;

/** The control that opens the editor a link names in the saga draft context; a locked review opens none. */
const openButton = (link, locked) =>
  linkControl(
    locked ? { ...link, live: locked } : link,
    'procedural-review-open',
    `data-link="${escapeHtml(JSON.stringify(link))}"`,
  );

class SagaProceduralReviewCyberia {
  /** The slot, the parameters, the review it shows, the key of what it read, and the request that runs. */
  static view = { root: null, params: null, review: null, message: '', key: '', busy: false, load: 0 };

  static style = css`
    .procedural-review-head {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr));
      gap: 6px 12px;
      margin-bottom: 10px;
    }
    .procedural-review-scroll {
      overflow-x: auto;
      margin: 6px 0;
    }
    .procedural-review-table {
      border-collapse: collapse;
      width: 100%;
      font-size: 12px;
    }
    .procedural-review-table caption {
      text-align: left;
      font-weight: bold;
      padding: 4px 0;
    }
    .procedural-review-table th,
    .procedural-review-table td {
      border-bottom: 1px solid var(--studio-subtle-border, #8884);
      padding: 4px 6px;
      text-align: left;
      vertical-align: top;
      overflow-wrap: anywhere;
    }
    .procedural-review-entity {
      padding: 8px 10px;
      margin-bottom: 10px;
      border: 1px solid var(--studio-subtle-border, #8884);
      border-left-width: 4px;
      border-radius: 6px;
      min-width: 0;
    }
    .procedural-review-entity[data-level='error'] {
      border-left-color: #e53935;
    }
    .procedural-review-entity[data-level='ok'] {
      border-left-color: #2e9d57;
    }
    .procedural-review-entity-head {
      display: flex;
      flex-wrap: wrap;
      gap: 6px 10px;
      align-items: center;
    }
    .procedural-review-entity-head strong {
      font-family: monospace;
      overflow-wrap: anywhere;
    }
    .procedural-review-problem {
      color: #e53935;
      font-size: 12px;
    }
    .procedural-review-chip-good {
      background: var(--studio-positive, #2e9d57);
      color: #fff;
    }
    .procedural-review-chip-bad {
      background: #e53935;
      color: #fff;
    }
  `;

  /** What a review depends on in a workflow view: a change of any of it reads the review again. */
  static keyOf = (workflow) =>
    JSON.stringify([
      workflow?._id,
      workflow?.approval?.revision,
      workflow?.proceduralRun?.id,
      workflow?.proceduralRun?.status,
      workflow?.proceduralApproved,
      workflow?.locks?.procedural,
    ]);

  /**
   * Shows the procedural review of a workflow in a slot, read again once what it depends on changed or
   * `force` asks.
   * @param {HTMLElement|null} root
   * @param {Object} params
   * @param {Object|null} params.workflow - The workflow view.
   * @param {boolean} params.canMutate
   * @param {()=>Promise<void>} params.refresh - Reads the workflow again.
   * @param {(link:Object)=>Promise<void>} params.follow - Opens the editor a link names.
   * @param {boolean} [force]
   */
  static async load(root, params, force = false) {
    const { view } = SagaProceduralReviewCyberia;
    Object.assign(view, { root, params });
    if (!root) return;
    const { workflow } = params;
    const key = SagaProceduralReviewCyberia.keyOf(workflow);
    const ready =
      workflow?.proceduralRun?.status === 'ready_for_review' && workflow.proceduralRun.summary?.outcome === 'ready';
    if (!ready) {
      Object.assign(view, { review: null, message: '', key });
      return SagaProceduralReviewCyberia.paint();
    }
    if (!force && view.key === key && (view.review || view.message)) return SagaProceduralReviewCyberia.paint();
    const load = ++view.load;
    root.innerHTML = html`<div class="studio-form-hint" role="status">Reading the procedural candidate…</div>`;
    const { status, data, message } = await Workflow.proceduralReview({ id: workflow._id });
    if (load !== view.load) return;
    Object.assign(view, {
      review: status === 'success' ? data : null,
      message: status === 'success' ? '' : message,
      key,
    });
    SagaProceduralReviewCyberia.paint();
  }

  /** Paints the review the view holds. */
  static paint() {
    const { root, params, review, message } = SagaProceduralReviewCyberia.view;
    if (!root) return;
    if (!params?.workflow) {
      root.innerHTML = html`<div class="saga-engine-empty">Select or start a saga.</div>`;
      return;
    }
    if (!review) {
      root.innerHTML = html`<div class="saga-engine-empty" role="status">
        ${escapeHtml(
          message ||
            'Run the Procedural Auto Run of the approved revision until it ends ready: this review shows its candidate.',
        )}
      </div>`;
      return;
    }
    const approvable = params.canMutate && !review.approved && !review.locked && review.readiness.status === 'ready';
    const blocked = review.entities.filter(({ combat }) => combat.problems.length > 0).length;
    root.innerHTML = html`<style>
        ${SagaProceduralReviewCyberia.style}
      </style>
      <section class="procedural-review" aria-label="Procedural review">
        <div class="procedural-review-head">
          <div>
            <span class="studio-form-chip ${review.approved ? 'procedural-review-chip-good' : ''}"
              >${review.approved ? 'Approved' : 'Not approved'}</span
            >
            ${
              blocked > 0
                ? html`<span class="studio-form-chip procedural-review-chip-bad"
                    >${blocked} ${blocked === 1 ? 'entity cannot' : 'entities cannot'} fight</span
                  >`
                : ''
            }
          </div>
          <div class="studio-form-hint" role="status" aria-live="polite">${escapeHtml(review.readiness.label)}</div>
          <div class="studio-form-mono">
            Revision ${review.revision} · procedural run ${escapeHtml(review.runId.slice(0, 8))} · snapshot
            ${escapeHtml(short(review.snapshot))}
          </div>
        </div>
        ${
          review.edited.length > 0
            ? html`<ul class="procedural-review-problem" role="alert">
                ${review.edited.map(({ message: text }) => html`<li>${escapeHtml(text)}</li>`).join('')}
              </ul>`
            : ''
        }
        <div class="studio-form-row">
          ${
            review.approved
              ? ''
              : html`<button
                  type="button"
                  class="studio-form-button saga-auto-primary procedural-review-approve"
                  ${approvable ? '' : 'disabled'}
                >
                  <i class="fa-solid fa-stamp" aria-hidden="true"></i> Approve the procedural candidate
                </button>`
          }
          <button type="button" class="studio-form-button procedural-review-reload">
            <i class="fa-solid fa-rotate" aria-hidden="true"></i> Read it again
          </button>
        </div>
        <div class="studio-form-hint" role="status">
          ${escapeHtml(
            review.locked
              ? `Read only. ${review.locked}.`
              : 'Adjust a map draft in the Map Engine or the Procedural Engine, and a saga entity in its package definition: each edit stays in this workflow. A shared live default has no draft here. The approval binds this run and this snapshot, and the approved candidate no longer changes: a reset of the workflow is the one way to change it.',
          )}
        </div>
        ${SagaProceduralReviewCyberia.mapsHtml(review)} ${SagaProceduralReviewCyberia.rendersHtml(review)}
        <div class="studio-group-title">Entity defaults</div>
        <div class="studio-form-hint">
          Each entity the maps compose, with the default the runtime picks for it: the most specific default whose live
          items it carries, else the first of its type.
        </div>
        ${review.entities.map((entity) => SagaProceduralReviewCyberia.entityHtml(entity, review.locked)).join('')}
        ${SagaProceduralReviewCyberia.audioHtml(review)}
      </section>`;
    SagaProceduralReviewCyberia.bind(root, review);
  }

  /** The maps of the candidate with their results. */
  static mapsHtml({ maps }) {
    return table(
      'Maps',
      ['Map', 'Result', 'State', 'Population', 'Why'],
      maps.map(({ code, outcome, state, populationId, label }) => [
        code,
        outcome,
        state,
        populationId ? populationId.slice(0, 8) : '—',
        label,
      ]),
      'The saga has no map.',
    );
  }

  /** The renders of the candidate with their states. */
  static rendersHtml({ renders }) {
    return table(
      'Renders the run made',
      ['Item', 'State', 'Render'],
      renders.map(({ itemId, state, label, cid }) => [itemId, label ?? state, short(cid)]),
      'Every item the saga shows has its render already.',
    );
  }

  /** One entity: its behavior, the default the runtime picks, its resolved inventory and its combat readiness. */
  static entityHtml(
    { entity, entityType, behavior, owned, default: picked, lifecycle, inventory, combat, link },
    locked = '',
  ) {
    const problems = combat.problems.map((problem) => COMBAT[problem] ?? problem);
    const roles = (itemId) =>
      LIFECYCLE.filter(([key]) => lifecycle[key].includes(itemId))
        .map(([, label]) => label)
        .join(', ');
    return html`<article
      class="procedural-review-entity"
      data-entity="${escapeHtml(entity)}"
      data-level="${problems.length > 0 ? 'error' : 'ok'}"
    >
      <div class="procedural-review-entity-head">
        <strong>${escapeHtml(entity)}</strong>
        <span class="studio-form-chip">${escapeHtml(entityType)}</span>
        <span class="studio-form-chip">${escapeHtml(behavior || 'no behavior')}</span>
        ${openButton(link, locked)}
      </div>
      <div class="studio-form-hint">
        ${
          picked
            ? escapeHtml(
                `The runtime picks the ${picked.entityType} default of ${list(picked.liveItemIds)}${picked.behavior ? `, behavior ${picked.behavior}` : ''}`,
              )
            : 'No default of its type: it runs its own items alone'
        }
      </div>
      ${table(
        `What ${entity} carries`,
        ['Item', 'Type', 'Lists', 'At spawn', 'Quantity', 'Drop chance', 'Render'],
        inventory.map(({ itemId, type, active, quantity, dropChance, render }) => [
          itemId,
          type || '—',
          roles(itemId),
          active ? 'Worn' : 'Carried',
          quantity,
          lifecycle.drop.includes(itemId) ? dropChance : '—',
          render ? render.label : 'Not required',
        ]),
        'Its default names no item.',
      )}
      ${
        behavior === 'hostile'
          ? problems.length > 0
            ? html`<ul class="procedural-review-problem">
                ${problems.map((problem) => html`<li>${escapeHtml(problem)}</li>`).join('')}
              </ul>`
            : html`<div class="studio-form-hint">
                ${escapeHtml(
                  `Fights with ${combat.attacks.map(({ logicEventId, triggerItemId }) => `${logicEventId} of ${triggerItemId}`).join(', ')}`,
                )}
              </div>`
          : ''
      }
    </article>`;
  }

  /** The audio of each map: its own, the default the publication seeds, or the client defaults it inherits. */
  static audioHtml({ audio, locked }) {
    const bindings = (events) => `${events} event ${events === 1 ? 'binding' : 'bindings'}`;
    const describe = ({ state, defaultMusic, events }) =>
      state === 'kept'
        ? `Its own: ${defaultMusic ? `music ${defaultMusic}, ` : ''}${bindings(events)}`
        : state === 'seed'
          ? `The publication seeds the default: music ${defaultMusic}, ${bindings(events)}`
          : 'Inherits the client defaults: another source owns this map';
    return table(
      'Map audio',
      ['Map', 'Configuration', ''],
      audio.map((entry) => [entry.mapCode, describe(entry), { html: openButton(entry.link, locked) }]),
      'The saga has no map.',
    );
  }

  /** Wires the buttons of the review. */
  static bind(root, review) {
    const { params } = SagaProceduralReviewCyberia.view;
    root
      .querySelector('.procedural-review-reload')
      ?.addEventListener('click', () => SagaProceduralReviewCyberia.load(root, params, true));
    root.querySelector('.procedural-review-approve')?.addEventListener('click', async (event) => {
      const button = event.currentTarget;
      if (SagaProceduralReviewCyberia.view.busy) return;
      SagaProceduralReviewCyberia.view.busy = true;
      button.disabled = true;
      const { status, message } = await Workflow.approveProcedural({
        id: params.workflow._id,
        runId: review.runId,
        snapshot: review.snapshot,
      });
      SagaProceduralReviewCyberia.view.busy = false;
      if (status !== 'success') {
        button.disabled = false;
        return notify(message, 'warning');
      }
      notify('Procedural candidate approved', 'success');
      await params.refresh();
    });
    for (const button of root.querySelectorAll('.procedural-review-open'))
      button.addEventListener('click', () => params.follow(JSON.parse(button.dataset.link)));
  }
}

export { SagaProceduralReviewCyberia };
