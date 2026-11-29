/**
 * The activity of one Saga Engine generation, as the server derives it from the generation record
 * (`generation.activity`): its state, the step that runs, its newest event, how long it has run, the
 * usage and cost of its LLM calls, and its whole timeline on demand. Generate, Repair, Add Content and
 * Rework show the same activity. The view reads only what the server answered: it never sums a cost.
 *
 * @module src/client/components/cyberia/SagaActivityCyberia.js
 */
import { escapeHtml } from '../core/VanillaJs.js';
import { REPAIR_OUTCOMES } from './SharedDefaultsCyberia.js';

/** The icon of each event severity. */
const SEVERITY_ICONS = Object.freeze({
  info: 'fa-regular fa-circle-dot',
  success: 'fa-solid fa-circle-check',
  warning: 'fa-solid fa-triangle-exclamation',
  error: 'fa-solid fa-circle-xmark',
});

/** The statuses of a generation that end it. */
const TERMINAL = Object.freeze(['proposed', 'completed', 'rejected', 'failed', 'cancelled']);

const seconds = (ms) =>
  ms >= 60000 ? `${Math.floor(ms / 60000)} min ${Math.round((ms % 60000) / 1000)} s` : `${Math.round(ms / 1000)} s`;
const time = (at) => new Date(at).toLocaleTimeString();

const count = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;
/** An estimated amount in USD: a cent and less with four decimals. */
const usd = (amount) => `${amount.toFixed(amount < 1 ? 4 : 2)} USD`;

/**
 * What LLM calls cost, in one line, from the usage the server summed: '' before the first request. A
 * usage or a cost the API did not report reads "not reported", never zero.
 * @param {Object} usage - The `llmUsage` of the server.
 * @returns {string}
 */
const usageText = (usage) => {
  if (!(usage?.requests > 0)) return '';
  const { requests, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd, pricing } = usage;
  const { calls = requests, unmeasured = 0, unpriced = 0, unproductiveUsd = 0 } = usage;
  const cached = cacheReadTokens + cacheWriteTokens;
  return [
    `LLM: ${count(requests, 'request')}`,
    unmeasured === calls
      ? 'usage not reported'
      : `${inputTokens + cached} input and ${outputTokens} output tokens${cached > 0 ? ` (${cacheReadTokens} cached read, ${cacheWriteTokens} cached write)` : ''}${unmeasured > 0 ? `, ${count(unmeasured, 'call')} with no reported usage` : ''}`,
    unpriced === calls
      ? 'cost not reported'
      : `${usd(costUsd)} estimated${pricing ? ` at the ${pricing} price list` : ''}${unpriced > 0 ? `, ${count(unpriced, 'call')} with no reported cost` : ''}${unproductiveUsd > 0 ? `, ${usd(unproductiveUsd)} of it on generations that changed nothing` : ''}`,
  ].join(' · ');
};

/** The details of one event a moderator may read: what was asked of the model, and what it answered. */
function detailsHtml({ details }) {
  if (!details) return '';
  const rows = [
    ['Provider and model', [details.provider, details.model].filter(Boolean).join(' · ')],
    ['Targets', details.targets?.join(', ')],
    ['Stop reason', details.stopReason],
    ['Added', details.added?.join(', ')],
    ['Changed', details.changed?.join(', ')],
    ['Removed', details.removed?.join(', ')],
    ['Prompt', details.template && `${details.template} · ${details.promptDigest}`],
  ].filter(([, value]) => value);
  return html`${
    rows.length > 0
      ? html`<dl class="saga-activity-details">
          ${rows
            .map(
              ([label, value]) =>
                html`<dt>${label}</dt>
                  <dd>${escapeHtml(value)}</dd>`,
            )
            .join('')}
        </dl>`
      : ''
  }${details.log?.length ? html`<pre class="saga-activity-log">${escapeHtml(details.log.join('\n'))}</pre>` : ''}`;
}

class SagaActivity {
  static style = css`
    .saga-activity {
      display: grid;
      gap: 4px;
      margin-top: 6px;
      overflow-wrap: anywhere;
    }
    .saga-activity-timeline ol {
      display: grid;
      gap: 4px;
      margin: 6px 0 0;
      padding: 0;
      list-style: none;
    }
    .saga-activity-event {
      padding: 4px 0;
      border-top: 1px solid var(--studio-subtle-border, #8884);
      font-size: 12px;
    }
    .saga-activity-event[data-severity='error'] > i {
      color: var(--studio-accent-bad, #c0392b);
    }
    .saga-activity-event[data-severity='warning'] > i {
      color: var(--studio-accent-warm, #d49a00);
    }
    .saga-activity-details {
      display: grid;
      grid-template-columns: max-content 1fr;
      gap: 2px 10px;
      margin: 4px 0 0;
    }
    .saga-activity-details dd {
      margin: 0;
    }
    .saga-activity-log {
      max-height: 12rem;
      margin: 4px 0 0;
      overflow: auto;
      white-space: pre-wrap;
    }
  `;

  /**
   * The activity of a generation: its state, step, newest event, duration and usage, and its timeline.
   * @param {Object} generation - A generation of the workflow view, with its `activity`.
   * @param {{open?:boolean}} [options] - Whether the timeline shows open.
   * @returns {string}
   */
  static html(generation, { open = false } = {}) {
    const { events, usage } = generation.activity;
    const latest = events.at(-1);
    const running = generation.steps.find((step) => step.status === 'running');
    const ended = TERMINAL.includes(generation.status);
    const duration = events.length > 0 ? (ended ? new Date(latest.at) : Date.now()) - new Date(events[0].at) : 0;
    return html`<section class="saga-activity" aria-label="Activity of generation ${generation.attempt}">
      <div class="studio-form-hint" role="status" aria-live="polite">
        <strong
          >${escapeHtml(generation.outcome ? REPAIR_OUTCOMES[generation.outcome.status] : generation.status)}</strong
        >${running ? ` · step ${escapeHtml(running.id)}` : ''} · ${ended ? 'ran' : 'running for'}
        ${seconds(duration)}${latest ? ` · ${escapeHtml(latest.summary)}` : ''}
      </div>
      <div class="studio-form-hint">${escapeHtml(usageText(usage) || 'No LLM request')}</div>
      <details class="saga-activity-timeline" ${open ? 'open' : ''}>
        <summary>Activity · ${events.length} event${events.length === 1 ? '' : 's'}</summary>
        <ol>
          ${events
            .map(
              (event) =>
                html`<li class="saga-activity-event" data-severity="${event.severity}">
                  <i class="${SEVERITY_ICONS[event.severity]}" aria-hidden="true"></i>
                  <time datetime="${event.at}">${time(event.at)}</time> <strong>${escapeHtml(event.type)}</strong>
                  ${event.step ? html`<span class="studio-form-mono">${escapeHtml(event.step)}</span>` : ''}
                  ${escapeHtml(event.summary)}${event.durationMs !== null && event.durationMs !== undefined ? ` · ${seconds(event.durationMs)}` : ''}
                  ${detailsHtml(event)}
                </li>`,
            )
            .join('')}
        </ol>
      </details>
    </section>`;
  }
}

export { SagaActivity, usageText };
