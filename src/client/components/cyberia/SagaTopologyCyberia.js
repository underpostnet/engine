/**
 * The World Topology Review of the Saga Engine: the topology candidate of the approved revision, as the
 * server checks it on the live state. One card summarizes it (the world, its required maps, spawn,
 * target universe with its live and candidate memberships, portal changes, reachability, blockers,
 * warnings and the candidate revision and digest) with one primary action: Approve World Topology, then
 * Review final publication once the approval holds. Each world and universe shows its graph before and
 * after, each change by kind (maps and members, portals and links, layout cells, spawn), its
 * reachability and its findings. A layout move is never shown as a portal change. A moderator approves
 * the exact revision and digest of the whole candidate once; editing a document in the Instance Studio
 * or the Universe Studio (the candidate, never the live document) is optional, and a save is no
 * approval. An approved candidate, or a stale workflow, is read only. The server checks, saves and
 * answers each refusal; this view shows its answers.
 *
 * @module src/client/components/cyberia/SagaTopologyCyberia.js
 */
import { NotificationManager } from '../core/NotificationManager.js';
import { escapeHtml } from '../core/VanillaJs.js';
import { CyberiaSagaWorkflowService as Workflow } from '../../services/cyberia-saga-workflow/CyberiaSagaWorkflowService.js';
import { GraphLayoutCyberia } from './GraphLayoutCyberia.js';
import { InstanceEngineCyberia } from './InstanceEngineCyberia.js';
import { UniverseEngineCyberia } from './UniverseEngineCyberia.js';

/** The status of a candidate, as its chip names it: `[label, tone]`. */
const STATUS = Object.freeze({
  ready: ['Ready for approval', 'good'],
  blocked: ['Blocked', 'bad'],
  stale: ['Stale', 'bad'],
});

/** Why the world of the saga belongs to the universe of the candidate, in words. */
const ORIGINS = Object.freeze({
  member: 'the live universe that holds it',
  chosen: 'the universe a moderator chose',
  related: 'the universe its related worlds share',
  own: 'the universe of its own code',
});

/** The state of a universe of a membership, in words. */
const MEMBERSHIP_STATES = Object.freeze({
  persisted: 'live',
  draft: 'live, changed in the candidate',
  new: 'new: the publication creates it',
});

/** The state of a document of the candidate, in words. */
const STATES = Object.freeze({
  new: 'New: the publication creates it',
  draft: 'Changed in the candidate',
  applied: 'The live document holds it',
  persisted: 'Unchanged',
});

/** The changes a diff names, in words: the same words as the edge labels of the graphs. */
const CHANGES = Object.freeze({
  added: 'Added',
  removed: 'Removed',
  redirected: 'Redirected',
  moved: 'Moved',
  placed: 'Placed',
});

/** The order of the tones of one graph edge: the most severe wins. */
const TONES = Object.freeze(['invalid', 'removed', 'redirected', 'added']);

const notify = (text, status = 'error') => NotificationManager.Push({ html: escapeHtml(text), status });
const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;
const short = (digest) => (digest ? digest.replace(/^sha256:/, '').slice(0, 12) : '—');
const cell = (mapCode, x, y) => `${mapCode} (${x}, ${y})`;
const portalText = ({ sourceMapCode, sourceCellX, sourceCellY, targetMapCode, targetCellX, targetCellY, portalMode }) =>
  `${cell(sourceMapCode, sourceCellX, sourceCellY)} → ${targetCellX < 0 ? `${targetMapCode} (random)` : cell(targetMapCode, targetCellX, targetCellY)} · ${portalMode}`;
const linkText = ({ sourceInstanceCode, targetInstanceCode, bidirectional }) =>
  `${sourceInstanceCode} ${bidirectional ? '↔' : '→'} ${targetInstanceCode}`;
const spawnText = (spawn) =>
  !spawn || (!spawn.sourceMapCode && !spawn.random)
    ? 'none (a random cell)'
    : spawn.random
      ? 'a random cell of a random map'
      : cell(spawn.sourceMapCode, spawn.sourceCellX, spawn.sourceCellY);
const slug = (text) => String(text).replace(/[^A-Za-z0-9_-]/g, '-');

class SagaTopologyCyberia {
  /**
   * The slot, the parameters, the candidate it shows and the key of what it read, its graphs, the request
   * that runs, and the refusal of the last request.
   */
  static view = { root: null, params: null, topology: null, key: '', graphs: [], busy: false, load: 0, problem: '' };

  static style = css`
    .topology-review-card {
      padding: 12px 14px;
      margin-bottom: 10px;
      border: 1px solid var(--studio-subtle-border, #8884);
      border-left-width: 4px;
      border-radius: 6px;
    }
    .topology-review-card[data-status='ready'],
    .topology-review-card[data-status='approved'] {
      border-left-color: var(--studio-positive, #2e9d57);
    }
    .topology-review-card[data-status='blocked'],
    .topology-review-card[data-status='stale'] {
      border-left-color: #e53935;
    }
    .topology-review-card h3 {
      margin: 0 0 4px;
      font-size: 16px;
    }
    .topology-review-head {
      display: flex;
      flex-wrap: wrap;
      gap: 6px 10px;
      align-items: center;
      margin: 8px 0;
    }
    .topology-review-summary {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr));
      gap: 6px 12px;
      margin: 8px 0;
    }
    .topology-review-summary div {
      display: flex;
      flex-direction: column;
      min-width: 0;
    }
    .topology-review-summary dt {
      font-size: 12px;
      opacity: 0.8;
    }
    .topology-review-summary dd {
      margin: 0;
      font-weight: bold;
      overflow-wrap: anywhere;
    }
    .topology-review-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
      margin: 10px 0 6px;
    }
    .topology-review-primary {
      font-weight: bold;
      border-color: var(--studio-accent, #5aa7ff);
    }
    .topology-review-identity {
      font-size: 12px;
      overflow-wrap: anywhere;
    }
    .topology-review-problem:not(:empty) {
      color: #e53935;
      margin: 6px 0;
    }
    .topology-review-document {
      padding: 8px 10px;
      margin-bottom: 10px;
      border: 1px solid var(--studio-subtle-border, #8884);
      border-left-width: 4px;
      border-radius: 6px;
      min-width: 0;
    }
    .topology-review-document[data-level='error'] {
      border-left-color: #e53935;
    }
    .topology-review-document[data-level='ok'] {
      border-left-color: #2e9d57;
    }
    .topology-review-document-head {
      display: flex;
      flex-wrap: wrap;
      gap: 6px 10px;
      align-items: center;
    }
    .topology-review-document-head strong {
      font-family: monospace;
      overflow-wrap: anywhere;
    }
    .topology-review-graphs {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(16rem, 1fr));
      gap: 10px;
      margin: 8px 0;
    }
    .topology-review-graphs .graph-layout-canvas {
      height: 260px;
    }
    .topology-review-graph-title {
      font-size: 12px;
      font-weight: bold;
    }
    .topology-review-changes {
      display: grid;
      grid-template-columns: max-content 1fr;
      gap: 2px 10px;
      margin: 6px 0;
      font-size: 12px;
    }
    .topology-review-changes dt {
      font-weight: bold;
    }
    .topology-review-changes dd {
      margin: 0;
      overflow-wrap: anywhere;
    }
    .topology-review-findings {
      margin: 6px 0;
      padding-left: 18px;
      font-size: 12px;
    }
    .topology-review-findings > li {
      margin-bottom: 4px;
    }
    .topology-review-finding-error {
      color: #e53935;
    }
    .topology-review-chip-good {
      background: var(--studio-positive, #2e9d57);
      color: #fff;
    }
    .topology-review-chip-warn {
      background: #c77700;
      color: #fff;
    }
    .topology-review-chip-bad {
      background: #e53935;
      color: #fff;
    }
  `;

  /**
   * Shows the topology candidate of a workflow in a slot, read again once the candidate, its approval or
   * its run changed, or `force` asks.
   * @param {HTMLElement|null} root
   * @param {Object} params
   * @param {Object|null} params.workflow - The workflow view.
   * @param {boolean} params.canMutate
   * @param {()=>Promise<void>} params.refresh - Reads the workflow again.
   * @param {(tab:string)=>void} params.open - Opens a view of the Saga Engine.
   * @param {boolean} [force]
   */
  static async load(root, params, force = false) {
    const { view } = SagaTopologyCyberia;
    view.root = root;
    view.params = params;
    if (!root) return;
    const { workflow } = params;
    const key = JSON.stringify([
      workflow?._id,
      workflow?.topology?.revision,
      workflow?.topology?.current,
      workflow?.topologyApproved,
      workflow?.topologyRun?.status,
      workflow?.locks?.topology,
    ]);
    if (!workflow?.topology) {
      Object.assign(view, { topology: null, key });
      return SagaTopologyCyberia.paint();
    }
    if (!force && view.key === key && view.topology) {
      if (!root.querySelector('.topology-review')) SagaTopologyCyberia.paint();
      return;
    }
    const load = ++view.load;
    const { status, data, message } = await Workflow.getTopology({ id: workflow._id });
    if (load !== view.load) return;
    if (status !== 'success') return notify(message);
    Object.assign(view, { topology: data, key, problem: '' });
    SagaTopologyCyberia.paint();
  }

  /** Shows the candidate the view holds. */
  static paint() {
    const { root, params, topology, problem } = SagaTopologyCyberia.view;
    if (!root) return;
    for (const graph of SagaTopologyCyberia.view.graphs) graph.destroy?.();
    SagaTopologyCyberia.view.graphs = [];
    if (!params?.workflow) {
      root.innerHTML = html`<div class="saga-engine-empty">Select or start a saga.</div>`;
      return;
    }
    if (!topology) {
      root.innerHTML = html`<div class="saga-engine-empty">
        Run the World Topology Auto Run of the approved revision: it makes the topology candidate this review shows.
      </div>`;
      return;
    }
    const { canMutate } = params;
    const { checks, documents } = topology;
    const [label, tone] = STATUS[checks.status] ?? STATUS.blocked;
    const blocked = SagaTopologyCyberia.blockedBecause(topology, canMutate);
    const editable = canMutate && topology.current && !topology.locked;
    root.innerHTML = html`<style>
        ${SagaTopologyCyberia.style}
      </style>
      <section class="topology-review" aria-labelledby="topology-review-title">
        <div class="topology-review-card" data-status="${topology.approved ? 'approved' : escapeHtml(checks.status)}">
          <h3 id="topology-review-title">World Topology Review</h3>
          <div class="studio-form-hint">Review and approve the topology for this saga.</div>
          <div class="topology-review-head">
            <span class="studio-form-chip topology-review-chip-${tone}">${label}</span>
            <span class="studio-form-chip ${topology.approved ? 'topology-review-chip-good' : ''}"
              >${
                topology.approved
                  ? `Approved · candidate ${topology.approval.revision} · ${new Date(topology.approval.at).toLocaleString()}`
                  : 'Not approved'
              }</span
            >
            <span class="studio-form-mono topology-review-identity">
              Candidate ${topology.revision} · ${short(topology.digest)} · revision ${topology.source.revision} ·
              procedural run ${escapeHtml(String(topology.source.procedural).slice(0, 8))}
            </span>
          </div>
          <div class="studio-form-hint" role="status" aria-live="polite">${escapeHtml(checks.label)}</div>
          ${SagaTopologyCyberia.summaryHtml(topology)} ${SagaTopologyCyberia.membershipHtml(topology)}
          ${SagaTopologyCyberia.findingsHtml(checks, editable)}
          <div class="topology-review-problem" role="alert">${escapeHtml(problem)}</div>
          <div class="topology-review-actions">
            ${
              topology.approved
                ? html`<button type="button" class="studio-form-button topology-review-primary topology-review-next">
                    <i class="fa-solid fa-clipboard-check" aria-hidden="true"></i> Review final publication
                  </button>`
                : html`<button
                    type="button"
                    class="studio-form-button topology-review-primary topology-review-approve"
                    aria-describedby="topology-review-why"
                    ${blocked ? 'disabled' : ''}
                  >
                    <i class="fa-solid fa-stamp" aria-hidden="true"></i> Approve World Topology
                  </button>`
            }
            <button type="button" class="studio-form-button topology-review-reload">
              <i class="fa-solid fa-rotate" aria-hidden="true"></i> Check again on the live state
            </button>
          </div>
          <div class="studio-form-hint" id="topology-review-why">
            ${escapeHtml(
              topology.locked
                ? `Read only. ${topology.locked}.`
                : blocked ||
                    'One approval covers this whole candidate: its maps, portals, layout and spawn, and its universe. Edit a document in its Studio first if you want: the Studio saves to the candidate, never to the live document. The approved candidate no longer changes.',
            )}
          </div>
        </div>
        <div class="studio-group-title">Worlds and universes</div>
        <div class="topology-review-documents">
          ${documents.map((document) => SagaTopologyCyberia.documentHtml(document, editable)).join('')}
        </div>
        ${SagaTopologyCyberia.listHtml(
          'Chosen automatically',
          topology.automatic.map(({ message }) => message),
          'The World Topology Auto Run made these changes on its own: your approval of the candidate covers them.',
        )}
        ${SagaTopologyCyberia.listHtml(
          'Edits',
          topology.edits.map(
            ({ revision, action, target, actor, at }) =>
              `Candidate ${revision} · ${action}${target ? ` ${target}` : ''} · ${actor} · ${new Date(at).toLocaleString()}`,
          ),
          'Who changed the candidate, newest first.',
        )}
      </section>`;
    SagaTopologyCyberia.bind(root, topology);
  }

  /** Why the approval waits, in words, or '' once a moderator can approve the candidate. */
  static blockedBecause({ checks, current, locked }, canMutate) {
    if (!canMutate) return 'A moderator of this workflow approves it.';
    if (locked) return `${locked}.`;
    if (!current || checks.status === 'stale')
      return 'The candidate is stale: run the World Topology Auto Run again, then review it.';
    if (checks.status === 'blocked') return 'Resolve each blocker first: edit the document it names in its Studio.';
    return '';
  }

  /**
   * The summary of a candidate from its checked documents: the world of the saga, its required maps,
   * spawn, target universe, portal changes, the reachability of the required maps, the count of each
   * finding, and the candidate revision and digest.
   */
  static summaryHtml({ world, documents, checks, universe, memberships, revision, digest }) {
    const instances = documents.filter(({ kind }) => kind === 'instance');
    const own = instances.find(({ code }) => code === world) ?? instances[0];
    if (!own) return '';
    const required = instances.flatMap(({ required: codes, reachable }) =>
      codes.map((code) => ({ code, reached: reachable.includes(code) })),
    );
    const unreached = required.filter(({ reached }) => !reached).map(({ code }) => code);
    const portals = instances.flatMap(({ diff }) => diff.portals);
    const changed = ['added', 'redirected', 'removed']
      .map((change) => [change, portals.filter((entry) => entry.change === change).length])
      .filter(([, count]) => count > 0)
      .map(([change, count]) => `${count} ${CHANGES[change].toLowerCase()}`);
    const target = documents.find(({ kind, code }) => kind === 'universe' && code === universe?.code);
    const entries = [
      ['World', own.name !== own.code ? `${own.name} · ${own.code}` : own.code],
      ['Required maps', `${required.length} · ${required.map(({ code }) => code).join(', ') || 'none'}`],
      ['Spawn', spawnText(own.after.spawn)],
      [
        'Target universe',
        universe
          ? `${universe.code} · ${ORIGINS[universe.origin] ?? universe.origin}${target?.state === 'new' ? ' · the publication creates it' : ''}`
          : 'None',
      ],
      [
        'Universe membership',
        `Live: ${memberships?.live ?? 'none'} · candidate: ${memberships?.candidate.map(({ code }) => code).join(', ') || 'none'}`,
      ],
      ['Portals', `${own.after.edges.length} · ${changed.join(', ') || 'no change'}`],
      [
        'Required maps reached',
        `${required.length - unreached.length} of ${required.length}${unreached.length > 0 ? ` · not reached: ${unreached.join(', ')}` : ''}`,
      ],
      ['Blockers', String(checks.errors.length)],
      ['Warnings', String(checks.warnings.length)],
      ['Candidate', `revision ${revision} · ${short(digest)}`],
    ];
    return html`<dl class="topology-review-summary" aria-label="Topology candidate summary">
      ${entries
        .map(
          ([term, text]) =>
            html`<div>
              <dt>${escapeHtml(term)}</dt>
              <dd>${escapeHtml(text)}</dd>
            </div>`,
        )
        .join('')}
    </dl>`;
  }

  /**
   * The universe memberships of the world when the candidate breaks the one-universe rule: the live
   * universe that holds it, each universe of the candidate that holds it with its state, and what to do.
   */
  static membershipHtml({ memberships }) {
    if (!memberships) return '';
    const { world, live, candidate } = memberships;
    const kept = candidate.length === 1 && (!live || candidate[0].code === live);
    if (candidate.length <= 1 && kept) return '';
    return html`<div class="topology-review-membership" role="alert">
      <div class="studio-group-title">Universe membership of world ${escapeHtml(world)}</div>
      <dl class="topology-review-changes">
        <dt>Live</dt>
        <dd>${escapeHtml(live ? `Universe ${live} holds it` : 'No live universe holds it')}</dd>
        <dt>Candidate</dt>
        <dd>
          ${escapeHtml(
            candidate.map(({ code, state }) => `${code} (${MEMBERSHIP_STATES[state] ?? state})`).join(', ') ||
              'No universe holds it',
          )}
        </dd>
        <dt>Rule</dt>
        <dd>
          ${escapeHtml(
            live
              ? `A world belongs to one universe, and a saga keeps it in universe ${live}, the live one that holds it. Run the World Topology Auto Run again, or edit universe ${live} in the Universe Studio.`
              : 'A world belongs to one universe. Remove it from all but one in the Universe Studio, or run the World Topology Auto Run again to keep the universe you chose.',
          )}
        </dd>
      </dl>
    </div>`;
  }

  /** The blockers, each with the Studio that edits the document it names, and the warnings. */
  static findingsHtml({ errors, warnings }, editable) {
    return html`${
      errors.length > 0
        ? html`<div class="studio-group-title">Blockers</div>
            <ul class="topology-review-findings">
              ${errors
                .map(
                  ({ message, subject }) =>
                    html`<li>
                      <span class="topology-review-finding-error">${escapeHtml(message)}</span>
                      ${SagaTopologyCyberia.editButton(subject, editable)}
                    </li>`,
                )
                .join('')}
            </ul>`
        : ''
    }
    ${SagaTopologyCyberia.listHtml(
      'Warnings',
      warnings.map(({ message }) => message),
      'Warnings never block the approval.',
    )}`;
  }

  /** The button that opens the document a finding names in its Studio, on the candidate. */
  static editButton(subject, editable) {
    const [kind, code] = String(subject).split(':');
    if (!['instance', 'universe'].includes(kind) || !code) return '';
    return html`<button
      type="button"
      class="studio-form-button topology-review-edit"
      data-kind="${kind}"
      data-code="${escapeHtml(code)}"
      ${editable ? '' : 'disabled'}
    >
      <i class="fa-solid fa-pen-to-square" aria-hidden="true"></i>
      Edit in the ${kind === 'instance' ? 'Instance' : 'Universe'} Studio
    </button>`;
  }

  /** A list in a closed section, or nothing when it is empty. */
  static listHtml(title, entries, hint) {
    if (entries.length === 0) return '';
    return html`<details>
      <summary>${escapeHtml(title)} (${entries.length})</summary>
      <div class="studio-form-hint">${escapeHtml(hint)}</div>
      <ul class="topology-review-findings">
        ${entries.map((entry) => html`<li>${escapeHtml(entry)}</li>`).join('')}
      </ul>
    </details>`;
  }

  /** One world or universe of the candidate: its state, its graphs before and after, its changes and findings. */
  static documentHtml(document, editable) {
    const { kind, code, name, state, baseRevision, revision, draftRevision, diff, findings } = document;
    const level = findings.some(({ level: found }) => found === 'error') ? 'error' : 'ok';
    const noun = kind === 'instance' ? 'World' : 'Universe';
    const id = `topology-review-${kind}-${slug(code)}`;
    const revisions = [
      revision === null ? 'not stored' : `live revision ${revision}`,
      baseRevision === null ? 'created by the publication' : `from revision ${baseRevision}`,
      `candidate entry ${draftRevision}`,
    ].join(' · ');
    return html`<article
      class="topology-review-document"
      data-level="${level}"
      data-kind="${kind}"
      data-code="${escapeHtml(code)}"
      aria-label="${noun} ${escapeHtml(code)}"
    >
      <div class="topology-review-document-head">
        <i class="fa-solid ${kind === 'instance' ? 'fa-earth-americas' : 'fa-circle-nodes'}" aria-hidden="true"></i>
        <strong>${noun} ${escapeHtml(name !== code ? `${name} · ${code}` : code)}</strong>
        <span class="studio-form-chip">${escapeHtml(STATES[state] ?? state)}</span>
        <span class="studio-form-hint">${escapeHtml(revisions)}</span>
        ${SagaTopologyCyberia.editButton(`${kind}:${code}`, editable)}
      </div>
      <div class="topology-review-graphs">
        <div>
          <div class="topology-review-graph-title">
            Live${revision === null ? ': not stored' : ` · revision ${revision}`}
          </div>
          ${document.before ? GraphLayoutCyberia.render({ id: `${id}-before`, label: `${noun} ${code} before` }) : html`<div class="studio-form-hint">No live document.</div>`}
        </div>
        <div>
          <div class="topology-review-graph-title">Candidate · entry ${draftRevision}</div>
          ${GraphLayoutCyberia.render({ id: `${id}-after`, label: `${noun} ${code} in the candidate` })}
        </div>
      </div>
      <dl class="topology-review-changes">
        ${(kind === 'instance'
          ? SagaTopologyCyberia.instanceChanges(document)
          : SagaTopologyCyberia.universeChanges(diff)
        )
          .map(
            ([term, text]) =>
              html`<dt>${escapeHtml(term)}</dt>
                <dd>${escapeHtml(text)}</dd>`,
          )
          .join('')}
      </dl>
      ${
        findings.length > 0
          ? html`<ul class="topology-review-findings">
              ${findings
                .map(
                  ({ level: found, message }) =>
                    html`<li class="topology-review-finding-${found}">${escapeHtml(`${found}: ${message}`)}</li>`,
                )
                .join('')}
            </ul>`
          : ''
      }
    </article>`;
  }

  /** The changes of a world, by kind: maps, portals, layout, spawn and reachability. */
  static instanceChanges({ diff, required, reachable, entry }) {
    const portals = (change) => diff.portals.filter((entry) => entry.change === change);
    return [
      [
        'Maps',
        [...diff.maps.added.map((code) => `+ ${code}`), ...diff.maps.removed.map((code) => `− ${code}`)].join(', ') ||
          'No change',
      ],
      ...['added', 'redirected', 'removed']
        .filter((change) => portals(change).length > 0)
        .map((change) => [
          `Portals ${CHANGES[change].toLowerCase()}`,
          portals(change)
            .map(({ before, after }) =>
              change === 'redirected' ? `${portalText(before)} ⇒ ${portalText(after)}` : portalText(after ?? before),
            )
            .join('; '),
        ]),
      [
        'Layout',
        diff.layout
          .filter(({ change }) => change !== 'unchanged')
          .map(
            ({ mapCode, change, after }) =>
              `${mapCode} ${CHANGES[change].toLowerCase()} to cell ${after.x}, ${after.y}`,
          )
          .join('; ') || 'No change',
      ],
      [
        'Spawn',
        diff.spawn.change === 'unchanged'
          ? `${spawnText(diff.spawn.after)} (no change)`
          : `${spawnText(diff.spawn.before)} → ${spawnText(diff.spawn.after)}`,
      ],
      [
        'Reachability',
        `${entry.mode === 'fixed' ? `From ${entry.mapCode}` : 'From any map'}: ${reachable.join(', ') || 'none'}${
          required.length > 0
            ? ` · required maps of the saga: ${required
                .map((code) => `${code} ${reachable.includes(code) ? 'reached' : 'not reached'}`)
                .join(', ')}`
            : ''
        }`,
      ],
    ];
  }

  /** The changes of a universe, by kind: members, links and layout. */
  static universeChanges(diff) {
    const links = (change) => diff.links.filter((entry) => entry.change === change);
    return [
      [
        'Members',
        [...diff.members.added.map((code) => `+ ${code}`), ...diff.members.removed.map((code) => `− ${code}`)].join(
          ', ',
        ) || 'No change',
      ],
      ...['added', 'redirected', 'removed']
        .filter((change) => links(change).length > 0)
        .map((change) => [
          `Links ${CHANGES[change].toLowerCase()}`,
          links(change)
            .map(({ before, after }) =>
              change === 'redirected' ? `${linkText(before)} ⇒ ${linkText(after)}` : linkText(after ?? before),
            )
            .join('; '),
        ]),
      [
        'Layout',
        diff.layout
          .filter(({ change }) => change !== 'unchanged')
          .map(
            ({ instanceCode, change, after }) =>
              `${instanceCode} ${CHANGES[change].toLowerCase()} to cell ${after.x}, ${after.y}`,
          )
          .join('; ') || 'No change',
      ],
    ];
  }

  /**
   * The graph of one side of a document: its nodes on their cells and one edge per pair of nodes, with the
   * most severe change of its portals or link as its tone, named in its label too.
   */
  static graphOf(document, side) {
    const graph = document[side];
    const instance = document.kind === 'instance';
    const added = instance ? document.diff.maps.added : document.diff.members.added;
    const moved = new Set(
      document.diff.layout
        .filter(({ change }) => change === 'moved')
        .map((entry) => (instance ? entry.mapCode : entry.instanceCode)),
    );
    const names = new Map((document.maps ?? []).map((map) => [map.code, map]));
    const pairs = new Map();
    const loops = new Map();
    for (const edge of graph.edges) {
      const [source, target] = instance
        ? [edge.sourceMapCode, edge.targetMapCode]
        : [edge.sourceInstanceCode, edge.targetInstanceCode];
      if (source === target) {
        loops.set(source, (loops.get(source) ?? 0) + 1);
        continue;
      }
      const key = [source, target].sort().join('\u0000');
      const pair = pairs.get(key) ?? { source, target, forward: 0, back: 0, tones: new Set() };
      if (pair.source === source) pair.forward++;
      else pair.back++;
      if (edge.flag) pair.tones.add(edge.flag);
      if (edge.change !== 'unchanged') pair.tones.add(edge.change);
      if (!instance && edge.bidirectional) pair.back++;
      pairs.set(key, pair);
    }
    return {
      nodes: graph.nodes.map(({ code, x, y }) => {
        const map = names.get(code);
        const spawn = instance && graph.spawn?.sourceMapCode === code && !graph.spawn.random;
        return {
          code,
          label: map?.name || code,
          sublabel: map?.name && map.name !== code ? code : '',
          note: [
            side === 'after' && added.includes(code) ? 'Added' : '',
            side === 'after' && moved.has(code) ? 'Moved' : '',
            spawn ? 'Spawn' : '',
            map?.state === 'draft' ? 'Draft map' : '',
            side === 'after' && instance && !document.reachable.includes(code) ? 'Not reached' : '',
          ]
            .filter(Boolean)
            .join(' · '),
          x,
          y,
          current: spawn,
          loops: loops.get(code) ?? 0,
        };
      }),
      edges: [...pairs.values()].map(({ source, target, forward, back, tones }) => {
        const tone = TONES.find((entry) => tones.has(entry)) ?? '';
        const total = instance ? forward + back : 1;
        return {
          source: forward > 0 ? source : target,
          target: forward > 0 ? target : source,
          bidirectional: forward > 0 && back > 0,
          tone,
          label: [total > 1 ? `${total} portals` : '', tone ? (CHANGES[tone] ?? tone).toLowerCase() : '']
            .filter(Boolean)
            .join(' · '),
        };
      }),
      empty: instance ? 'No map' : 'No world',
      hint: 'Read only: edit it in its Studio.',
    };
  }

  /** Wires the controls and draws the graphs of a painted candidate. */
  static bind(root, topology) {
    const { params } = SagaTopologyCyberia.view;
    const workflowId = params.workflow._id;
    for (const article of root.querySelectorAll('.topology-review-document')) {
      const document = topology.documents.find(
        ({ kind, code }) => kind === article.dataset.kind && code === article.dataset.code,
      );
      for (const side of ['before', 'after']) {
        const canvas = article.querySelector(`.topology-review-${document.kind}-${slug(document.code)}-${side}`);
        if (!canvas || !document[side]) continue;
        const graph = GraphLayoutCyberia.bind(canvas, { editable: () => false });
        graph.update(SagaTopologyCyberia.graphOf(document, side));
        graph.fit();
        SagaTopologyCyberia.view.graphs.push(graph);
      }
    }
    for (const button of root.querySelectorAll('.topology-review-edit'))
      button.onclick = () => {
        const context = { kind: 'saga', id: workflowId };
        const opened =
          button.dataset.kind === 'instance'
            ? InstanceEngineCyberia.open({ instanceCode: button.dataset.code, context })
            : UniverseEngineCyberia.open({ universeCode: button.dataset.code, context });
        if (!opened) notify('This host has no Cyberia Studio editor for it.', 'warning');
      };
    root.querySelector('.topology-review-reload').onclick = () => SagaTopologyCyberia.load(root, params, true);
    const next = root.querySelector('.topology-review-next');
    if (next) next.onclick = () => params.open('review');
    const approve = root.querySelector('.topology-review-approve');
    if (approve)
      approve.onclick = () =>
        SagaTopologyCyberia.send(
          () => Workflow.approveTopology({ id: workflowId, revision: topology.revision, digest: topology.digest }),
          `World topology candidate ${topology.revision} is approved: review the final publication.`,
        );
  }

  /**
   * Sends one request at a time with every control disabled, shows the candidate it answers and reads
   * the workflow again. A refusal stays in the card with the reason the server gives.
   */
  static async send(request, done = '') {
    const { view } = SagaTopologyCyberia;
    if (view.busy) return;
    view.busy = true;
    for (const control of view.root.querySelectorAll('.topology-review button')) control.disabled = true;
    try {
      const { status, data, message, code } = await request().catch((error) => ({
        status: 'error',
        message: String(error?.message ?? error),
      }));
      if (status !== 'success') {
        view.problem = message;
        SagaTopologyCyberia.paint();
        return notify(message, code === 409 ? 'warning' : 'error');
      }
      Object.assign(view, { topology: data, problem: '' });
      SagaTopologyCyberia.paint();
      if (done) notify(done, 'success');
      await view.params.refresh();
    } finally {
      view.busy = false;
    }
  }
}

export { SagaTopologyCyberia };
