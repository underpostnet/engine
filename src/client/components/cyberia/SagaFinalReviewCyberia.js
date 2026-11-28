/**
 * The Final Review of the Saga Engine: one summary of what the publication of the approved candidate
 * writes, the choices it applies, and one approval that covers every change it shows. The summary says whether the candidate is ready,
 * names each blocking finding, counts what a moderator decides on, and lists each part of the
 * publication; the details stay collapsed: the publication plan, the readiness of each stage, the maps,
 * the provider cells, the items, the catalog bindings, the publication impact, the provenance and the
 * history. The server reads every part of it in one request, and the approval binds what it showed. It
 * shows one state: blocked, ready, approved, applied once the publication wrote, or stale with what moved.
 *
 * @module src/client/components/cyberia/SagaFinalReviewCyberia.js
 */
import { NotificationManager } from '../core/NotificationManager.js';
import { escapeHtml } from '../core/VanillaJs.js';
import { CyberiaSagaWorkflowService as Workflow } from '../../services/cyberia-saga-workflow/CyberiaSagaWorkflowService.js';
import { SagaAutoRun } from './SagaAutoRunCyberia.js';
import { SagaImpactCyberia } from './SagaImpactCyberia.js';
import { FINAL_REVIEW_STATES, SAGA_PUBLICATION_STATES } from './SharedDefaultsCyberia.js';

const notify = (text, status = 'error') => NotificationManager.Push({ html: escapeHtml(text), status });
/** The Final Review states whose approval holds. */
const APPROVED = Object.freeze(['approved', 'applied']);
const short = (digest) =>
  String(digest ?? '')
    .replace(/^sha256:/, '')
    .slice(0, 12);
const when = (date) => (date ? new Date(date).toLocaleString() : '—');
const cellText = ({ mapCode, cellX, cellY }) => `${mapCode} (${cellX}, ${cellY})`;
const sameCell = (a, b) => a.mapCode === b.mapCode && a.cellX === b.cellX && a.cellY === b.cellY;

/** Where a binding of the plan comes from, in words. */
const BINDING_SOURCES = Object.freeze({
  render: 'Item generation render',
  fallback: 'Fallback render',
  map: 'Map artwork',
});

/** The counts of the summary, in the order a moderator reads them. */
const COUNTS = Object.freeze([
  ['blocking', 'Blocking findings'],
  ['warnings', 'Warnings'],
  ['maps', 'Affected maps'],
  ['worlds', 'Affected worlds'],
  ['universes', 'Universe changes'],
  ['external', 'External configuration changes'],
]);

class SagaFinalReviewCyberia {
  /** The slot, the parameters, the review it shows, the key of what it read, the read that runs and a request that runs. */
  static view = { root: null, params: null, review: null, message: '', key: '', load: 0, busy: false };

  /** The choices of the moderator before the approval, by procedural run: provider cells and listed worlds. */
  static choices = { providers: new Map(), list: new Set() };

  static style = css`
    .saga-final-review-card {
      padding: 12px 14px;
      margin-bottom: 10px;
      border: 1px solid var(--studio-subtle-border, #8884);
      border-left-width: 4px;
      border-radius: 6px;
    }
    .saga-final-review-card[data-status='ready'] {
      border-left-color: var(--studio-positive, #2e9d57);
    }
    .saga-final-review-card[data-status='approved'],
    .saga-final-review-card[data-status='applied'] {
      border-left-color: var(--studio-positive, #2e9d57);
    }
    .saga-final-review-card[data-status='blocked'],
    .saga-final-review-card[data-status='stale'] {
      border-left-color: #e53935;
    }
    .saga-final-review-card h3 {
      margin: 0 0 8px;
      font-size: 16px;
    }
    .saga-final-review-counts {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr));
      gap: 6px 12px;
      margin: 0 0 10px;
    }
    .saga-final-review-counts div {
      display: flex;
      flex-direction: column;
    }
    .saga-final-review-counts dt {
      font-size: 12px;
      opacity: 0.8;
    }
    .saga-final-review-counts dd {
      margin: 0;
      font-size: 18px;
      font-weight: bold;
    }
    .saga-final-review-list {
      margin: 4px 0 10px;
      padding-left: 18px;
    }
    .saga-final-review-list li {
      margin: 3px 0;
      overflow-wrap: anywhere;
    }
    .saga-final-review-blockers {
      color: #e53935;
    }
    .saga-final-review-decisions {
      display: grid;
      gap: 6px;
      margin: 8px 0;
    }
    .saga-final-review-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
      margin-top: 10px;
    }
    .saga-final-review-primary {
      font-weight: bold;
      border-color: var(--studio-accent, #5aa7ff);
    }
    .saga-final-review-details > summary,
    .saga-final-review-warnings > summary {
      cursor: pointer;
      font-weight: bold;
      padding: 6px 0;
    }
    .saga-final-review-section {
      margin: 10px 0;
    }
    .saga-final-review-section h4 {
      margin: 6px 0;
      font-size: 14px;
    }
    .saga-final-review-section select {
      max-width: 100%;
    }
  `;

  /** What a review depends on in a workflow view: a change of any of it reads the review again. */
  static keyOf = (workflow) =>
    JSON.stringify([
      workflow?._id,
      workflow?.approval?.digest,
      workflow?.proceduralRun?.id,
      workflow?.proceduralApproval?.at,
      workflow?.topology?.digest,
      workflow?.topologyApproved,
      workflow?.reviewApproval?.at,
      workflow?.publicationState,
      workflow?.stale?.at,
    ]);

  /**
   * Shows the Final Review of a workflow in a slot, read again once what it depends on changed or
   * `force` asks.
   * @param {HTMLElement|null} root
   * @param {Object} params
   * @param {Object|null} params.workflow - The workflow view.
   * @param {boolean} params.canMutate
   * @param {()=>Promise<void>} params.refresh - Reads the workflow again.
   * @param {(link:Object)=>void} params.follow - Opens the editor a link names.
   * @param {(code:string, target:Object)=>void} params.inspectMap - Opens the result of a map.
   * @param {(tab:string)=>void} params.open - Opens a view of the Saga Engine.
   * @param {boolean} [force]
   */
  static async load(root, params, force = false) {
    const { view } = SagaFinalReviewCyberia;
    Object.assign(view, { root, params });
    if (!root) return;
    const { workflow } = params;
    const key = SagaFinalReviewCyberia.keyOf(workflow);
    if (!workflow?.topologyApproved) {
      Object.assign(view, { review: null, message: '', key });
      return SagaFinalReviewCyberia.paint();
    }
    if (!force && view.key === key && (view.review || view.message)) return SagaFinalReviewCyberia.paint();
    const load = ++view.load;
    root.innerHTML = html`<div class="studio-form-hint" role="status">Reading the Final Review…</div>`;
    const { status, data, message } = await Workflow.finalReview({ id: workflow._id });
    if (load !== view.load) return;
    Object.assign(view, {
      review: status === 'success' ? data : null,
      message: status === 'success' ? '' : message,
      key,
    });
    SagaFinalReviewCyberia.paint();
  }

  /** The key of a decision on the procedural run of the shown workflow. */
  static choiceKey(value) {
    return `${SagaFinalReviewCyberia.view.params?.workflow?.proceduralRun?.id}:${value}`;
  }

  /** Paints the review the view holds. */
  static paint() {
    const { root, params, review, message } = SagaFinalReviewCyberia.view;
    if (!root) return;
    if (!params?.workflow) {
      root.innerHTML = html`<div class="saga-engine-empty">Select or start a saga.</div>`;
      return;
    }
    if (!review) {
      root.innerHTML = html`<div class="saga-engine-empty" role="status">
        ${escapeHtml(message || 'Approve the world topology first: the Final Review covers the approved topology.')}
      </div>`;
      return;
    }
    root.innerHTML = html`<style>
        ${SagaFinalReviewCyberia.style}
        ${SagaImpactCyberia.style}
      </style>
      ${SagaFinalReviewCyberia.summaryHtml(review)}
      <details class="saga-final-review-details">
        <summary>View publication details</summary>
        ${SagaFinalReviewCyberia.detailsHtml(review)}
        <section class="saga-final-review-section" aria-label="Publication impact">
          <h4>Publication impact</h4>
          <div class="saga-final-review-impact"></div>
        </section>
      </details>`;
    SagaImpactCyberia.paint(root.querySelector('.saga-final-review-impact'), review.plan);
    SagaFinalReviewCyberia.bind(root, review);
  }

  /** The summary: the state, the counts, what the publication includes, the decisions and the approval. */
  static summaryHtml(review) {
    const { workflow, canMutate } = SagaFinalReviewCyberia.view.params;
    const { summary, approval, state } = review;
    const warnings = review.report.rows.filter(({ level }) => level === 'warning');
    const approved = APPROVED.includes(state.status);
    const revoked = Boolean(approval) && state.status === 'stale';
    const [label] = FINAL_REVIEW_STATES[state.status];
    const [publication] = SAGA_PUBLICATION_STATES[workflow.publicationState] ?? [];
    return html`<section
      class="saga-final-review-card"
      data-status="${escapeHtml(state.status)}"
      aria-labelledby="saga-final-review-title"
    >
      <h3 id="saga-final-review-title" role="status" aria-live="polite">
        ${escapeHtml(state.reason ? `${label} · ${state.reason}` : label)}
      </h3>
      ${
        state.digest
          ? html`<p class="studio-form-hint">
              The ${escapeHtml(state.digest.name)} digest was ${escapeHtml(short(state.digest.approved))} at the
              approval and is ${escapeHtml(short(state.digest.current))} now.
            </p>`
          : ''
      }
      ${
        state.status === 'applied' && publication
          ? html`<p class="studio-form-hint">
              Publication: ${escapeHtml(publication)}. The Publication shows each operation and what holds it.
            </p>`
          : ''
      }
      <dl class="saga-final-review-counts">
        ${COUNTS.map(
          ([key, label]) =>
            html`<div>
              <dt>${escapeHtml(label)}</dt>
              <dd>${summary.counts[key]}</dd>
            </div>`,
        ).join('')}
      </dl>
      ${
        summary.blockers.length > 0
          ? html`<strong>Blocking findings</strong>
              <ul class="saga-final-review-list saga-final-review-blockers">
                ${summary.blockers.map((message) => html`<li>${escapeHtml(message)}</li>`).join('')}
              </ul>`
          : ''
      }
      <strong>This publication includes:</strong>
      <ul class="saga-final-review-list">
        ${summary.includes
          .map(
            ({ label, detail }) =>
              html`<li>${escapeHtml(label)} <span class="studio-form-hint">· ${escapeHtml(detail)}</span></li>`,
          )
          .join('')}
      </ul>
      ${
        warnings.length > 0
          ? html`<details class="saga-final-review-warnings">
              <summary>
                ${warnings.length} ${warnings.length === 1 ? 'warning' : 'warnings'}: quality notes, never blockers
              </summary>
              <ul class="saga-final-review-list">
                ${warnings
                  .map(
                    ({ subject, message }) =>
                      html`<li><strong>${escapeHtml(subject)}</strong>: ${escapeHtml(message)}</li>`,
                  )
                  .join('')}
              </ul>
            </details>`
          : ''
      }
      ${approved || revoked ? SagaFinalReviewCyberia.approvalHtml(approval) : SagaFinalReviewCyberia.decisionsHtml(summary, canMutate)}
      ${
        revoked
          ? html`<p class="studio-form-hint" role="alert">
              Approved stages never change: reset the workflow to review the live state again.
            </p>`
          : ''
      }
      <div class="saga-final-review-actions">
        ${
          approved
            ? html`<button type="button" class="studio-form-button saga-final-review-primary saga-final-review-next">
                <i class="fa-solid fa-cloud-arrow-up" aria-hidden="true"></i> Go to Publication
              </button>`
            : revoked
              ? ''
              : html`<button
                  type="button"
                  class="studio-form-button saga-final-review-primary saga-final-review-approve"
                  ${canMutate && state.status === 'ready' && workflow.publicationState !== 'published' ? '' : 'disabled'}
                >
                  <i class="fa-solid fa-stamp" aria-hidden="true"></i> Approve Final Review
                </button>`
        }
        <button type="button" class="studio-form-button saga-final-review-reload">
          <i class="fa-solid fa-rotate" aria-hidden="true"></i> Read again
        </button>
      </div>
    </section>`;
  }

  /** What an approval holds: who approved, when, and the decisions the publication applies. */
  static approvalHtml(approval) {
    return html`<ul class="saga-final-review-list">
      <li>
        Approved ${escapeHtml(when(approval.at))} · plan ${escapeHtml(short(approval.plan))} · impact
        ${escapeHtml(short(approval.impact))}
      </li>
      <li>
        ${approval.list.length > 0 ? `The publication lists world ${escapeHtml(approval.list.join(', '))}` : 'The publication lists no world'}
      </li>
      ${approval.maps.length > 0 ? html`<li>Structural changes approved on shared maps ${escapeHtml(approval.maps.join(', '))}</li>` : ''}
    </ul>`;
  }

  /**
   * The publication options before an approval: the listing of the world of the saga. The approval
   * covers the structural changes of each shared map, which this part names.
   */
  static decisionsHtml(summary, canMutate) {
    const { sharedMaps, listing } = summary.decisions;
    const { choices } = SagaFinalReviewCyberia;
    const disabled = canMutate ? '' : 'disabled';
    const box = (kind, value, checked, label) =>
      html`<label class="studio-form-toggle">
        <input
          type="checkbox"
          data-choice="${kind}"
          value="${escapeHtml(value)}"
          ${checked ? 'checked' : ''}
          ${disabled}
        />
        <span>${escapeHtml(label)}</span>
      </label>`;
    return html`<div class="saga-final-review-decisions" role="group" aria-label="Decisions of the publication">
      ${sharedMaps
        .map(
          ({ code, owners }) =>
            html`<span class="studio-form-hint"
              >The publication changes the structure of map ${escapeHtml(code)}, which ${escapeHtml(owners.join(', '))}
              ${owners.length === 1 ? 'shares' : 'share'}: the approval covers it.</span
            >`,
        )
        .join('')}
      ${
        listing.listed
          ? html`<span class="studio-form-hint"
              >World ${escapeHtml(listing.world)} is listed: players launch it once a game server runs it.</span
            >`
          : box(
              'list',
              listing.world,
              choices.list.has(SagaFinalReviewCyberia.choiceKey(listing.world)),
              `List world ${listing.world} for players`,
            )
      }
    </div>`;
  }

  /** The details: the stages, the maps, the provider cells, the items, the provenance and the history. */
  static detailsHtml(review) {
    const { workflow } = SagaFinalReviewCyberia.view.params;
    const { summary } = review;
    const section = (title, inner) =>
      html`<section class="saga-final-review-section" aria-label="${escapeHtml(title)}">
        <h4>${escapeHtml(title)}</h4>
        ${inner}
      </section>`;
    const list = (entries, empty) =>
      entries.length > 0
        ? html`<ul class="saga-final-review-list">
            ${entries.join('')}
          </ul>`
        : html`<div class="studio-form-hint">${escapeHtml(empty)}</div>`;
    const { operations } = review;
    return [
      section(
        `Publication plan · ${short(operations.digest)}`,
        html`<div class="studio-form-hint">
            Each operation writes only while its resources are at the version shown here. The approval binds this plan;
            the publication runs it unchanged.
          </div>
          <ol class="saga-final-review-list saga-final-review-plan">
            ${operations.steps
              .map(
                ({ title, operation }) =>
                  html`<li>
                    <strong>${escapeHtml(title)}</strong>
                    ${
                      operation
                        ? html`<span class="studio-form-hint">
                            · ${escapeHtml(operation.domain)}
                            ${
                              operation.resources.length > 0
                                ? `· ${escapeHtml(operation.resources.slice(0, 6).join(', '))}${operation.resources.length > 6 ? ` and ${operation.resources.length - 6} more` : ''}`
                                : ''
                            }
                          </span>`
                        : ''
                    }
                  </li>`,
              )
              .join('')}
          </ol>`,
      ),
      section(
        'Stage readiness',
        list(
          summary.stages.map(
            ({ label, ready, detail }) =>
              html`<li>
                <i
                  class="${ready ? 'fa-solid fa-circle-check' : 'fa-solid fa-triangle-exclamation'}"
                  aria-hidden="true"
                ></i>
                <strong>${escapeHtml(label)}</strong>: ${escapeHtml(detail)}
              </li>`,
          ),
          '',
        ),
      ),
      section('Maps', html`<ul class="saga-final-review-list saga-final-review-maps"></ul>`),
      section(
        'Quest and action providers',
        html`<div class="studio-form-hint">
            The publication links each quest and action to the cell shown here, with its dialogues.
          </div>
          <ul class="saga-final-review-list saga-final-review-providers"></ul>`,
      ),
      section(
        'Items and their gameplay use',
        list(
          [...(review.report.usage?.items ?? [])]
            .sort((a, b) => Number(b.owned) - Number(a.owned) || a.itemId.localeCompare(b.itemId))
            .map(
              ({ itemId, owned, label, path, reason, render }) =>
                html`<li>
                  <strong>${escapeHtml(itemId)}</strong> · ${owned ? 'Saga item' : 'Shared dependency'} ·
                  ${escapeHtml(label)}
                  <div class="studio-form-hint">${escapeHtml(path || reason || '')}</div>
                  ${render ? html`<div class="studio-form-hint">${escapeHtml(render.reason)}</div>` : ''}
                </li>`,
            ),
          'The saga names no item.',
        ),
      ),
      section(
        'Item catalog bindings',
        html`<div class="studio-form-hint">
            The catalog binds each item to one definition. The publication binds each item from the definition it runs
            now to the one shown here, and refuses an item whose binding changed meanwhile.
          </div>
          ${list(
            review.plan.bindings.map(
              ({ itemId, previous, target, source, maps }) =>
                html`<li>
                  <strong>${escapeHtml(itemId)}</strong> · ${escapeHtml(BINDING_SOURCES[source])} ·
                  ${escapeHtml(previous ? short(previous) : 'unbound')} → ${escapeHtml(short(target))}
                  ${maps.length > 0 ? html`<div class="studio-form-hint">Placed on ${escapeHtml(maps.join(', '))}</div>` : ''}
                </li>`,
            ),
            'The publication binds no item.',
          )}`,
      ),
      section(
        'Provenance',
        list(
          [
            `Approved revision ${workflow.approval?.revision} · ${short(workflow.approval?.digest)}`,
            `Content review ${short(review.review)} · impact ${short(review.impact)}`,
            'The Saga Engine publishes to the database this host serves. It never commits, builds or releases content: the content lifecycle does that.',
          ].map((text) => html`<li>${escapeHtml(text)}</li>`),
          '',
        ),
      ),
      section(
        'History',
        html`<div class="saga-engine-log">
          ${workflow.history
            .map(
              (entry) =>
                `${escapeHtml(when(entry.at))} · ${escapeHtml(entry.action)} · ${escapeHtml(entry.actor)} · ${escapeHtml(entry.detail)}`,
            )
            .join('<br />')}
        </div>`,
      ),
    ].join('');
  }

  /**
   * The maps of the details: each map with its result, the source it stands on, its checks, what its
   * population reconciled and its structural changes, and the way to open its draft.
   */
  static paintMaps(list, maps) {
    const { follow, inspectMap } = SagaFinalReviewCyberia.view.params;
    if (maps.length === 0) {
      list.innerHTML = html`<li class="studio-form-hint">The saga has no map.</li>`;
      return;
    }
    const where = ({ key, cellX, cellY }) => `${key} at (${cellX}, ${cellY})`;
    const verbs = { rebound: 'Rebound', relocated: 'Relocated', needs_human_review: 'Needs you' };
    const hint = (text) =>
      Object.assign(document.createElement('div'), { className: 'studio-form-hint', textContent: text });
    const button = (icon, label, onclick) => {
      const control = Object.assign(document.createElement('button'), {
        type: 'button',
        className: 'studio-form-button',
      });
      control.innerHTML = html`<i class="${icon}" aria-hidden="true"></i> ${escapeHtml(label)}`;
      control.onclick = onclick;
      return control;
    };
    list.replaceChildren(
      ...maps.map(({ code, label, target, integrity, reconciliation }) => {
        const item = document.createElement('li');
        item.append(
          Object.assign(document.createElement('strong'), { textContent: code }),
          document.createTextNode(` · ${label}`),
        );
        if (target?.kind === 'live') item.append(hint(`Source: the live map, revision ${target.revision}`));
        if (target?.kind === 'draft')
          item.append(
            hint(`Source: the draft of map population ${target.populationId}, revision ${target.draftRevision}`),
          );
        if (integrity) item.append(hint(SagaAutoRun.integrityText(integrity)));
        if (reconciliation) {
          item.append(
            hint(SagaAutoRun.reconciliationText(reconciliation)),
            hint(
              reconciliation.composition
                .map(({ name, count, before, after }) => `${name}: ${before} → ${after} of ${count}`)
                .join(' · '),
            ),
          );
          const changes = [
            ...reconciliation.resizes.map(
              ({ from, to, reason }) => `Grid ${from.gridX} × ${from.gridY} → ${to.gridX} × ${to.gridY}: ${reason}`,
            ),
            ...reconciliation.reviewed.map(
              ({ outcome, from, to, reason }) =>
                `${verbs[outcome] ?? outcome} ${where(from)}${to ? ` → ${where(to)}` : ''}: ${reason}`,
            ),
          ];
          if (changes.length > 0) {
            const details = document.createElement('details');
            const entries = document.createElement('ul');
            entries.append(
              ...changes.map((text) => Object.assign(document.createElement('li'), { textContent: text })),
            );
            details.append(
              Object.assign(document.createElement('summary'), {
                textContent: `${changes.length} structural ${changes.length === 1 ? 'change' : 'changes'}`,
              }),
              entries,
            );
            item.append(details);
          }
        }
        if (target?.kind === 'draft')
          item.append(
            button('fa-solid fa-pen-ruler', 'Open the map draft in the Map Engine', () =>
              follow({ view: 'map-engine', mapCode: code, draft: true }),
            ),
            document.createTextNode(' '),
          );
        if (target)
          item.append(
            button(
              'fa-solid fa-map',
              target.kind === 'live' ? 'Inspect the live map' : 'Compare in the Procedural Engine',
              () => inspectMap(code, target),
            ),
          );
        return item;
      }),
    );
  }

  /**
   * The provider cells of the details: each quest and action with the cell it takes. A link with
   * several cells takes a choice until the approval; the approval keeps the cell shown.
   */
  static paintProviders(list, review) {
    const { workflow, canMutate } = SagaFinalReviewCyberia.view.params;
    const links = workflow.proceduralRun?.summary?.providers?.links ?? [];
    if (links.length === 0) {
      list.innerHTML = html`<li class="studio-form-hint">No quest or action to place.</li>`;
      return;
    }
    const approved = APPROVED.includes(review.state.status) ? review.approval.providers : null;
    const dialogues = (workflow.proceduralRun.summary.providers.dialogues ?? []).filter(({ outcome }) =>
      ['assigned', 'kept'].includes(outcome),
    );
    list.replaceChildren(
      ...links.map((link) => {
        const item = document.createElement('li');
        item.append(
          Object.assign(document.createElement('strong'), { textContent: `${link.kind} ${link.code}` }),
          document.createTextNode(` · ${link.skin} · `),
        );
        const cell =
          approved?.find(({ kind, code }) => kind === link.kind && code === link.code) ??
          SagaFinalReviewCyberia.providerCell(link);
        if (!approved && canMutate && link.candidates.length > 1) {
          const select = document.createElement('select');
          select.setAttribute('aria-label', `Provider cell of ${link.kind} ${link.code}`);
          select.append(
            ...link.candidates.map((candidate, index) =>
              Object.assign(document.createElement('option'), {
                value: String(index),
                textContent: `${cellText(candidate)}${index === 0 ? ' · recommended' : ''}`,
                selected: Boolean(cell) && sameCell(candidate, cell),
              }),
            ),
          );
          select.onchange = () =>
            SagaFinalReviewCyberia.choices.providers.set(
              SagaFinalReviewCyberia.choiceKey(`${link.kind}:${link.code}`),
              link.candidates[Number(select.value)],
            );
          item.append(select);
        } else item.append(document.createTextNode(cell ? cellText(cell) : link.detail));
        const linked = dialogues.filter(({ actionCode }) => link.kind === 'action' && actionCode === link.code);
        if (linked.length > 0)
          item.append(
            Object.assign(document.createElement('div'), {
              className: 'studio-form-hint',
              textContent: `Dialogues ${linked.map(({ code }) => code).join(', ')}`,
            }),
          );
        return item;
      }),
    );
  }

  /** The cell a link takes before the approval: the moderator's choice, else the one the run proposed. */
  static providerCell(link) {
    const choice = SagaFinalReviewCyberia.choices.providers.get(
      SagaFinalReviewCyberia.choiceKey(`${link.kind}:${link.code}`),
    );
    return choice && link.candidates.some((candidate) => sameCell(candidate, choice)) ? choice : link.chosen;
  }

  /** Wires the review: the decisions, the approval, the next step and the details. */
  static bind(root, review) {
    const { params } = SagaFinalReviewCyberia.view;
    const { choices } = SagaFinalReviewCyberia;
    for (const box of root.querySelectorAll('[data-choice]'))
      box.onchange = () => {
        const set = choices[box.dataset.choice];
        const key = SagaFinalReviewCyberia.choiceKey(box.value);
        if (box.checked) set.add(key);
        else set.delete(key);
      };
    root.querySelector('.saga-final-review-reload').onclick = () => SagaFinalReviewCyberia.load(root, params, true);
    const next = root.querySelector('.saga-final-review-next');
    if (next) next.onclick = () => params.open('publication');
    const approve = root.querySelector('.saga-final-review-approve');
    if (approve) approve.onclick = () => SagaFinalReviewCyberia.approve(approve, review);
    SagaFinalReviewCyberia.paintMaps(
      root.querySelector('.saga-final-review-maps'),
      params.workflow.proceduralRun?.summary?.maps ?? [],
    );
    SagaFinalReviewCyberia.paintProviders(root.querySelector('.saga-final-review-providers'), review);
  }

  /** Approves the review the moderator read, with the decisions they made, then opens the publication. */
  static async approve(button, review) {
    const { view, choices } = SagaFinalReviewCyberia;
    if (view.busy) return;
    const { summary } = review;
    const links = view.params.workflow.proceduralRun?.summary?.providers?.links ?? [];
    const { world } = summary.decisions.listing;
    view.busy = true;
    button.disabled = true;
    const { status, message } = await Workflow.approveFinalReview({
      id: view.params.workflow._id,
      body: {
        review: review.review,
        impact: review.impact,
        providers: links.flatMap(({ kind, code, ...link }) => {
          const cell = SagaFinalReviewCyberia.providerCell({ kind, code, ...link });
          return cell ? [{ kind, code, mapCode: cell.mapCode, cellX: cell.cellX, cellY: cell.cellY }] : [];
        }),
        list: choices.list.has(SagaFinalReviewCyberia.choiceKey(world)) ? [world] : [],
      },
    });
    view.busy = false;
    if (status !== 'success') {
      button.disabled = false;
      return notify(message, 'warning');
    }
    notify('Final Review approved: publish it to the live database', 'success');
    await view.params.refresh();
    view.params.open('publication');
  }
}

export { SagaFinalReviewCyberia };
