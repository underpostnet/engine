/**
 * The publication impact of the Saga Engine: what the publication of the approved revision and its
 * approved topology writes and which game servers run a changed world, computed by the server from the
 * current relationships before any write. It shows the saga content, each map, each world
 * (content-affected, topology-affected, both, or neither), each universe with the engine consumers that
 * read it, and each live game server process. The Final Review reads it and shows it in its details.
 *
 * @module src/client/components/cyberia/SagaImpactCyberia.js
 */
import { escapeHtml } from '../core/VanillaJs.js';

const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;
const list = (values) => (values.length > 0 ? values.join(', ') : 'none');
const short = (digest) => (digest ? digest.replace(/^sha256:/, '').slice(0, 12) : '—');

/** A table with a caption and one header row; each cell is escaped. */
const table = (caption, heads, rows, empty) =>
  rows.length === 0
    ? html`<div class="studio-form-hint">${escapeHtml(empty)}</div>`
    : html`<div class="saga-impact-scroll">
        <table class="saga-impact-table">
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
                    ${row.map((value) => html`<td>${escapeHtml(String(value))}</td>`).join('')}
                  </tr>`,
              )
              .join('')}
          </tbody>
        </table>
      </div>`;

class SagaImpactCyberia {
  /** The table of the publication views: the runtime panel shows its tables the same way. */
  static table = table;

  static style = css`
    .saga-impact-scroll {
      overflow-x: auto;
      margin: 6px 0;
    }
    .saga-impact-table {
      border-collapse: collapse;
      width: 100%;
      min-width: 40rem;
      font-size: 12px;
    }
    .saga-impact-table caption {
      text-align: left;
      font-weight: bold;
      padding: 4px 0;
    }
    .saga-impact-table th,
    .saga-impact-table td {
      border-bottom: 1px solid var(--studio-subtle-border, #8884);
      padding: 4px 6px;
      text-align: left;
      vertical-align: top;
      overflow-wrap: break-word;
    }
  `;

  /** Shows an impact in a slot. */
  static paint(root, impact) {
    const { saga, maps, instances, universes, servers, runtime, topology } = impact;
    const families = Object.entries(saga.families)
      .filter(([, { inserted, rebound, differsKept }]) => inserted + rebound + differsKept > 0)
      .map(([family, { inserted, rebound, inSync, differsKept }]) => [family, inserted, rebound, inSync, differsKept]);
    root.innerHTML = html`<style>
        ${SagaImpactCyberia.style}
      </style>
      <section class="saga-impact" aria-label="Publication impact">
        <p>
          Revision ${impact.revision} · content review ${escapeHtml(short(impact.review))} · topology candidate
          ${topology.revision} ${escapeHtml(short(topology.digest))} · ${escapeHtml(topology.label)}
        </p>
        <p>
          ${escapeHtml(
            `${plural(saga.renders, 'render')} and ${plural(saga.fallbacks, 'fallback render')} to bind · ${plural(saga.populations, 'map population')} to publish · ${plural(saga.providers, 'provider')} to link · items whose binding changes: ${list(saga.items)}`,
          )}
        </p>
        ${table(
          'Saga content: documents the import writes',
          ['Family', 'Created', 'Rebound', 'In sync', 'Kept'],
          families,
          'Every saga document is in sync with the database.',
        )}
        ${table(
          'Maps',
          ['Map', 'Result', 'Revision', 'Publishes', 'Portals change', 'Bindings that change', 'Preview', 'World'],
          maps.map(({ code, state, revision, created, publishes, portals, bindings, preview, instance }) => [
            code,
            state,
            created ? 'new' : revision,
            publishes ? 'yes' : 'no',
            portals ? 'yes' : 'no',
            list(bindings),
            preview,
            instance || 'none',
          ]),
          'The saga has no map.',
        )}
        ${table(
          'Worlds',
          ['World', 'Revision', 'Content affected because', 'Topology', 'Other sagas', 'Game servers reload'],
          instances.map(({ code, revision, created, content, topology: change, sagas, runtime: reloads }) => [
            code,
            created ? 'new' : `${revision}${change?.changed ? ` → ${revision === null ? 1 : revision + 1}` : ''}`,
            list(content),
            change?.changed
              ? [
                  change.maps.added.length > 0 ? `maps + ${list(change.maps.added)}` : '',
                  change.maps.removed.length > 0 ? `maps − ${list(change.maps.removed)}` : '',
                  `portals +${change.portals.added} −${change.portals.removed} ~${change.portals.redirected}`,
                  change.layout.moved + change.layout.placed > 0
                    ? `layout ${change.layout.moved} moved, ${change.layout.placed} placed`
                    : '',
                  change.spawn !== 'unchanged' ? 'spawn changes' : '',
                ]
                  .filter(Boolean)
                  .join(' · ')
              : 'no change',
            list(sagas),
            reloads ? 'yes' : 'no',
          ]),
          'The publication reaches no world.',
        )}
        ${table(
          'Universes',
          ['Universe', 'Revision', 'Members', 'Links', 'Layout', 'Worlds of the saga', 'Read by'],
          universes.map(({ code, revision, changed, members, links, layout, instances: worlds, consumers }) => [
            code,
            revision === null ? 'new' : `${revision}${changed ? ` → ${revision + 1}` : ''}`,
            `+${members.added.length} −${members.removed.length}${members.added.length > 0 ? ` (${list(members.added)})` : ''}`,
            `+${links.added} −${links.removed} ~${links.redirected}`,
            `${layout.moved} moved, ${layout.placed} placed`,
            list(worlds),
            consumers.join('; '),
          ]),
          'The publication changes no universe: the world of the saga belongs to none, or its universe stays.',
        )}
        <div class="studio-form-hint">
          No game server reloads for a universe: the engine reads it for each launch and travel, and the client map
          reads it again on its own.
        </div>
        ${table(
          `Game servers of the changed worlds (${list(runtime)})`,
          ['Process', 'World', 'Endpoint', 'State', 'Build', 'Release', 'World version'],
          servers.map(({ serverId, instanceCode, url, state, build, releaseId, worldVersion }) => [
            serverId,
            instanceCode,
            url,
            state,
            short(build),
            releaseId || 'workspace',
            short(worldVersion),
          ]),
          'No live game server runs a changed world: each one loads the publication when it starts.',
        )}
        <div class="studio-form-hint">
          No game server needs to run for the publication. A hot reload is optional: it follows the database publication
          and never waits for a process. A process that starts later loads the published world; a draining one ends
          without new sessions.
        </div>
      </section>`;
  }
}

export { SagaImpactCyberia };
