/**
 * The runtime of the last publication of a saga workflow: whether the game servers of each world it
 * changed run the published revision, as the registry reports it now. The runtime is apart from the
 * database publication: a published saga stays published whatever its game servers do, and a world
 * with no game server waits for one to boot. The panel shows one runtime state with its meaning, asks
 * the game servers that run an older world version to reload, and keeps each world and process in a
 * collapsed section. It reads the runtime again while it still changes. The server decides every status.
 *
 * @module src/client/components/cyberia/SagaRuntimeCyberia.js
 */
import { NotificationManager } from '../core/NotificationManager.js';
import { escapeHtml } from '../core/VanillaJs.js';
import { CyberiaSagaWorkflowService as Workflow } from '../../services/cyberia-saga-workflow/CyberiaSagaWorkflowService.js';
import { SagaImpactCyberia } from './SagaImpactCyberia.js';
import { SAGA_RUNTIME_STATES } from './SharedDefaultsCyberia.js';

/** One report interval of a game server: the runtime changes no faster. */
const POLL_MS = 20000;

/** Each process status, in words. */
const PROCESS_STATUS = Object.freeze({
  ready: 'Ready',
  draining: 'Draining: existing sessions only',
  'reload-requested': 'Reload requested',
  'reload-pending': 'Reload pending',
  'reload-failed': 'Reload failed',
  outdated: 'Runs another world version',
  unverifiable: 'Reports no world version: redeploy cyberia-server',
  stale: 'Stale: no report in time',
});

/** The process statuses a reload request changes. */
const REQUESTABLE = Object.freeze(['outdated', 'reload-failed', 'reload-requested', 'reload-pending']);

/** The runtime states that still change on their own: a boot or a reload outcome is due. */
const CHANGING = Object.freeze(['awaiting-boot', 'reload-requested']);

const notify = (text, status = 'error') => NotificationManager.Push({ html: escapeHtml(text), status });
const short = (digest) => (digest ? digest.replace(/^sha256:/, '').slice(0, 12) : '—');
const when = (at) => (at ? new Date(at).toLocaleString() : '—');

class SagaRuntimeCyberia {
  /** The slot, the workflow it reads, whether the moderator acts, the read that runs, and the next read. */
  static view = { root: null, workflow: null, canMutate: false, load: 0, timer: 0 };

  static style = css`
    .saga-runtime-chip[data-tone='good'] {
      background: var(--studio-positive, #2e9d57);
      color: #fff;
    }
    .saga-runtime-chip[data-tone='pending'] {
      background: #c77700;
      color: #fff;
    }
    .saga-runtime-chip[data-tone='bad'] {
      background: #e53935;
      color: #fff;
    }
    .saga-runtime-world {
      border-top: 1px solid var(--studio-subtle-border, #8884);
      margin-top: 8px;
      padding-top: 6px;
    }
    .saga-runtime-details > summary {
      cursor: pointer;
      padding: 4px 0;
    }
  `;

  /**
   * Shows the runtime of the last publication of a workflow in a slot.
   * @param {HTMLElement|null} root
   * @param {Object|null} workflow - The workflow view.
   * @param {{canMutate?: boolean}} [options]
   */
  static async load(root, workflow, { canMutate = false } = {}) {
    const { view } = SagaRuntimeCyberia;
    clearTimeout(view.timer);
    if (!root) return;
    Object.assign(view, { root, workflow, canMutate });
    if (workflow?.publicationState !== 'published') {
      root.innerHTML = html`<div class="studio-form-hint">The runtime follows the database publication.</div>`;
      return;
    }
    const load = ++view.load;
    const { status, data, message } = await Workflow.runtime({ id: workflow._id });
    if (load !== view.load || !root.isConnected) return;
    if (status !== 'success') {
      root.innerHTML = html`<div class="studio-form-hint" role="status">${escapeHtml(message)}</div>`;
      return;
    }
    SagaRuntimeCyberia.show(root, data);
  }

  /** Shows a runtime, and reads it again after one report interval while it still changes. */
  static show(root, runtime) {
    const { view } = SagaRuntimeCyberia;
    clearTimeout(view.timer);
    SagaRuntimeCyberia.paint(root, runtime);
    if (runtime && CHANGING.includes(runtime.convergence))
      view.timer = setTimeout(
        () => SagaRuntimeCyberia.load(root, view.workflow, { canMutate: view.canMutate }),
        POLL_MS,
      );
  }

  /** Shows a runtime in a slot: its state, the actions it takes, and each world in a collapsed section. */
  static paint(root, runtime) {
    if (!runtime) {
      root.innerHTML = html`<div class="studio-form-hint">The runtime follows the database publication.</div>`;
      return;
    }
    const { worlds } = runtime;
    const [label, tone, meaning] = SAGA_RUNTIME_STATES[runtime.convergence];
    const asks = worlds.some(({ processes }) => processes.some(({ status }) => REQUESTABLE.includes(status)));
    root.innerHTML = html`<style>
        ${SagaImpactCyberia.style}
        ${SagaRuntimeCyberia.style}
      </style>
      <section class="saga-runtime" aria-label="Game server runtime">
        <div class="studio-form-row">
          <span class="studio-form-chip saga-runtime-chip" data-tone="${tone}">${escapeHtml(label)}</span>
          <span class="studio-form-hint" role="status" aria-live="polite"
            >${escapeHtml(meaning)} Checked ${escapeHtml(when(runtime.checkedAt))}.</span
          >
        </div>
        <div class="studio-form-row">
          <button
            type="button"
            class="studio-form-button saga-runtime-reload"
            title="Ask each live game server that runs an older world version to reload. The database stays as published."
            ${SagaRuntimeCyberia.view.canMutate && asks ? '' : 'disabled'}
          >
            <i class="fa-solid fa-arrows-rotate" aria-hidden="true"></i> Request hot reload
          </button>
          <button type="button" class="studio-form-button saga-runtime-check">
            <i class="fa-solid fa-rotate" aria-hidden="true"></i> Check again
          </button>
        </div>
        <details class="saga-runtime-details">
          <summary>Game servers of ${worlds.length} ${worlds.length === 1 ? 'world' : 'worlds'}</summary>
          ${
            worlds.length === 0
              ? html`<div class="studio-form-hint">No world of this publication needs a game server reload.</div>`
              : worlds.map((world) => SagaRuntimeCyberia.worldHtml(world)).join('')
          }
        </details>
      </section>`;
    const { view } = SagaRuntimeCyberia;
    root.querySelector('.saga-runtime-check').onclick = () =>
      SagaRuntimeCyberia.load(root, view.workflow, { canMutate: view.canMutate });
    root.querySelector('.saga-runtime-reload').onclick = () => SagaRuntimeCyberia.reload(root);
  }

  /** One world: its runtime state, the version a game server must run, its endpoints and its processes. */
  static worldHtml({ code, convergence, expected, published, changed, listed, available, endpoints, processes }) {
    const [label, tone] = SAGA_RUNTIME_STATES[convergence];
    const { table } = SagaImpactCyberia;
    return html`<div class="saga-runtime-world">
      <div class="studio-form-row">
        <strong class="studio-form-mono">${escapeHtml(code)}</strong>
        <span class="studio-form-chip saga-runtime-chip" data-tone="${tone}">${escapeHtml(label)}</span>
        <span class="studio-form-chip">${listed ? 'Listed' : 'Unlisted'}</span>
        <span class="studio-form-chip">${available ? 'Takes new sessions' : 'Takes no new session'}</span>
      </div>
      <div class="studio-form-hint">
        World version a game server must run:
        ${escapeHtml(short(expected))}${
          changed ? ` · the world changed after this publication, which published ${escapeHtml(short(published))}` : ''
        }
      </div>
      ${table(
        'Endpoints',
        ['URL', 'Processes', 'Ready', 'Draining', 'Stale', 'All current'],
        endpoints.map(({ url, processes: count, ready, draining, stale, converged }) => [
          url,
          count,
          ready,
          draining,
          stale,
          converged ? 'yes' : 'no',
        ]),
        'No game server reports this world: it waits for one to boot.',
      )}
      ${table(
        'Processes',
        [
          'Process',
          'Endpoint',
          'State',
          'Status',
          'World version',
          'Reload',
          'Outcome',
          'Last report',
          'Build',
          'Release',
        ],
        processes.map(
          ({
            serverId,
            url,
            state,
            status: process,
            worldVersion,
            reload,
            reloaded,
            lastSeen,
            seq,
            build,
            releaseId,
          }) => [
            serverId,
            url,
            state,
            PROCESS_STATUS[process] ?? process,
            `${short(worldVersion)}${worldVersion && worldVersion === expected ? ' (current)' : ''}`,
            reload ? `${reload.id} · ${reload.mode} · ${when(reload.requestedAt)}` : 'none',
            reloaded
              ? `${reloaded.id} · ${reloaded.ok ? 'ok' : 'failed'}${reloaded.message ? ` · ${reloaded.message}` : ''}`
              : 'none',
            `${when(lastSeen)} · report ${seq}`,
            short(build),
            releaseId || 'workspace',
          ],
        ),
        'No process.',
      )}
    </div>`;
  }

  /** Asks the game servers to reload, then shows the runtime it answers. */
  static async reload(root) {
    const { view } = SagaRuntimeCyberia;
    const button = root.querySelector('.saga-runtime-reload');
    button.disabled = true;
    const { status, data, message } = await Workflow.reloadRuntime({ id: view.workflow._id });
    if (status !== 'success') {
      button.disabled = false;
      return notify(message);
    }
    notify(
      data.asked.length > 0
        ? `${data.asked.length} game server${data.asked.length === 1 ? '' : 's'} asked to reload.`
        : 'No game server needs a new request: each one runs the world, drains, or has an open request.',
      data.asked.length > 0 ? 'success' : 'warning',
    );
    SagaRuntimeCyberia.show(root, data);
  }
}

export { SagaRuntimeCyberia };
