/**
 * The package view of the Saga Engine: the full JSON of a candidate in an editor, its definitions
 * grouped by kind with the references between them, the blocking findings and warnings of the last
 * validation at their JSON paths, the differences from another revision, the save and validation of
 * the newest revision, and the download of the approved one. The server validates, diffs and saves;
 * this view shows the results and sends the moderator's decisions.
 *
 * @module src/client/components/cyberia/SagaPackageCyberia.js
 */
import { createJSONEditor } from 'vanilla-jsoneditor';
import { ThemeEvents, darkTheme } from '../core/Css.js';
import { loggerFactory } from '../core/Logger.js';
import { Modal } from '../core/Modal.js';
import { NotificationManager } from '../core/NotificationManager.js';
import { getProxyPath } from '../core/Router.js';
import { append, escapeHtml, htmls, s } from '../core/VanillaJs.js';
import { CyberiaSagaWorkflowService } from '../../services/cyberia-saga-workflow/CyberiaSagaWorkflowService.js';

/** The kinds a summary shows first, in this order; any other kind follows by name. */
const KIND_ORDER = Object.freeze(['map', 'character', 'quest', 'action', 'ability']);
/** A definition id: `<kind>.<slug>`. */
const ID_PATTERN = /^[a-z]+\.[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** The longest value a diff entry shows. */
const VALUE_LENGTH = 160;

const logger = loggerFactory(import.meta);

const canonical = (value) => JSON.stringify(value, null, 2);
const kindOf = (id) => String(id).split('.')[0];
/** The longest start of a path that names a value of a document: a finding on a missing value shows on its parent. */
const presentPath = (json, path = []) => {
  const present = [];
  let value = json;
  for (const key of path) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)) break;
    value = value[key];
    present.push(key);
  }
  return present;
};
const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;
const shortValue = (value) => {
  const text = value === undefined ? '' : JSON.stringify(value);
  return text.length > VALUE_LENGTH ? `${text.slice(0, VALUE_LENGTH)}…` : text;
};

/** Every definition id a value names, with the top-level field that names it. */
const referencesOf = (definition) =>
  Object.entries(definition)
    .filter(([field]) => field !== 'id')
    .flatMap(([field, value]) => {
      const found = new Set();
      const walk = (entry) => {
        if (typeof entry === 'string' && ID_PATTERN.test(entry)) found.add(entry);
        else if (Array.isArray(entry)) entry.forEach(walk);
        else if (entry && typeof entry === 'object') Object.values(entry).forEach(walk);
      };
      walk(value);
      return [...found].map((id) => ({ field, id }));
    });

const notify = (html, status = 'success') => NotificationManager.Push({ html, status });

/** The mark and the name of each operation of a JSON difference. */
const OPS = Object.freeze({
  add: ['fa-plus', 'Added'],
  remove: ['fa-minus', 'Removed'],
  change: ['fa-pen', 'Changed'],
});

/** The look of a {@link changeList}. */
const CHANGE_STYLE = css`
  .saga-change {
    padding: 4px 0;
    border-top: 1px solid var(--studio-subtle-border, #8884);
    font-size: 12px;
  }
  .saga-change code {
    overflow-wrap: anywhere;
  }
`;

/**
 * The entries of a JSON difference as markup: each path with its operation, what it was and what it
 * is now.
 * @param {Array<{path:Array<string|number>, op:'add'|'remove'|'change', before?:*, after?:*}>} entries
 * @param {string} [root] - The name of the empty path.
 * @returns {string}
 */
const changeList = (entries, root = '(package)') =>
  entries
    .map(
      ({ path, op, before, after }) =>
        html`<div class="saga-change">
          <i class="fa-solid ${OPS[op][0]}" aria-hidden="true"></i> ${OPS[op][1]}
          <code>${escapeHtml(path.join(' › ') || root)}</code>
          ${op !== 'add' ? html`<div class="studio-form-hint">was <code>${escapeHtml(shortValue(before))}</code></div>` : ''}
          ${op !== 'remove' ? html`<div class="studio-form-hint">now <code>${escapeHtml(shortValue(after))}</code></div>` : ''}
        </div>`,
    )
    .join('');

class SagaPackage {
  /** The workflow view the package belongs to. */
  static workflow = null;
  /** The candidate the editor holds: `{ revision, digest, package }`. */
  static candidate = null;
  /** The JSON in the editor, or null while it does not parse. */
  static current = null;
  static editor = null;
  /** `loading` while a revision is read, `ready` on a revision, `empty` with no revision, `error` when it cannot show one. */
  static state = 'loading';
  /** What the retry of an error state runs. */
  static retry = null;
  static busy = false;
  static canMutate = false;
  /** Runs with the workflow view an operation answers. */
  static onChanged = async () => {};

  static style = css`
    .saga-package-bar {
      position: sticky;
      top: 0;
      z-index: 2;
      padding: 6px 0;
      background: var(--editor-stage-background);
    }
    .saga-package-editor {
      min-height: 420px;
      height: 70vh;
      border: 1px solid var(--studio-subtle-border, #8884);
      border-radius: 6px;
    }
    .saga-package-editor:empty {
      display: none;
    }
    .saga-package-editor .jse-main {
      height: 100%;
    }
    .saga-package-status:not(:empty) {
      margin-bottom: 8px;
    }
    .saga-package-side {
      display: grid;
      gap: 8px;
      align-content: start;
    }
    .saga-package-definition {
      padding: 4px 0;
      border-top: 1px solid var(--studio-subtle-border, #8884);
    }
    .studio-form .saga-package-link {
      appearance: none;
      padding: 0;
      border: 0;
      background: transparent;
      color: inherit;
      font: inherit;
      font-family: monospace;
      font-size: 12px;
      text-decoration: underline dotted;
      overflow-wrap: anywhere;
      cursor: pointer;
    }
    .saga-package-finding {
      padding: 4px 0;
      border-top: 1px solid var(--studio-subtle-border, #8884);
      font-size: 12px;
    }
    ${CHANGE_STYLE}
  `;

  /** The view markup. Call {@link SagaPackage.mount} once it is in the page. */
  static render() {
    return html`<style>
        ${SagaPackage.style}
      </style>
      <div class="saga-package">
        <div class="studio-form-row saga-package-bar">
          <span class="studio-form-chip saga-package-identity"></span>
          <label class="studio-form-field" style="flex: 0 1 14rem;"
            ><span>Revision</span>
            <select class="saga-package-revision" aria-label="Candidate revision"></select
          ></label>
          <button type="button" class="studio-form-button saga-package-save">
            <i class="fa-solid fa-floppy-disk" aria-hidden="true"></i> Save draft
          </button>
          <button type="button" class="studio-form-button saga-package-reset">
            <i class="fa-solid fa-rotate-left" aria-hidden="true"></i> Reset
          </button>
          <button type="button" class="studio-form-button saga-package-validate">
            <i class="fa-solid fa-list-check" aria-hidden="true"></i> <span>Validate</span>
          </button>
          <button type="button" class="studio-form-button saga-package-download">
            <i class="fa-solid fa-download" aria-hidden="true"></i> Download JSON
          </button>
          <span class="studio-form-hint saga-package-state" role="status" aria-live="polite"></span>
        </div>
        <div class="saga-package-dirty"></div>
        <div class="studio-form-split">
          <div style="flex: 3 1 420px;">
            <div class="saga-package-status" aria-live="polite"></div>
            <div class="saga-package-editor"></div>
          </div>
          <div class="saga-package-side">
            <div class="studio-form-card saga-package-findings"></div>
            <div class="studio-form-card saga-package-summary"></div>
            <div class="studio-form-card saga-package-diff">
              <h4>Differences</h4>
              <div class="studio-form-row">
                <label class="studio-form-field" style="flex: 1 1 10rem;"
                  ><span>Compare the editor with</span>
                  <select class="saga-package-diff-from"></select
                ></label>
                <button type="button" class="studio-form-button saga-package-diff-run">
                  <i class="fa-solid fa-code-compare" aria-hidden="true"></i> Compare
                </button>
              </div>
              <div class="saga-package-diff-list" aria-live="polite"></div>
            </div>
          </div>
        </div>
      </div>`;
  }

  /**
   * Connects the view to a workflow and shows its newest candidate.
   * @param {Object} params
   * @param {Object} params.workflow - The workflow view.
   * @param {boolean} params.canMutate
   * @param {(view:Object)=>Promise<void>} params.onChanged
   */
  static async mount({ workflow, canMutate, onChanged }) {
    Object.assign(SagaPackage, { workflow, canMutate, onChanged, candidate: null, current: null, state: 'loading' });
    if (!s('.saga-package')) return;
    const on = (selector, handler) => (s(selector).onclick = handler);
    on('.saga-package-save', () => SagaPackage.save());
    on('.saga-package-reset', () => SagaPackage.reset());
    on('.saga-package-validate', () => SagaPackage.validate());
    on('.saga-package-download', () => SagaPackage.download());
    on('.saga-package-diff-run', () => SagaPackage.diff());
    s('.saga-package-revision').onchange = ({ target }) => SagaPackage.show(Number(target.value));
    const newest = workflow.candidates.at(-1);
    SagaPackage.load(newest ? { ...newest, package: workflow.package } : null);
  }

  /** The workflow the server answered; the editor keeps its content. */
  static refresh(workflow) {
    SagaPackage.workflow = workflow;
    SagaPackage.renderRevisions();
    SagaPackage.renderState();
    SagaPackage.renderFindings();
    SagaPackage.editor?.updateProps({
      readOnly: !SagaPackage.editable(),
      validator: (json) => SagaPackage.validationErrors(json),
    });
  }

  /** Whether the moderator edits the package: an approved revision, or a stale workflow, is read only. */
  static editable() {
    return SagaPackage.canMutate && !SagaPackage.workflow?.locks?.metadata;
  }

  /**
   * Creates the editor on a document, once the view holds the candidate it shows. An editor that renders
   * nothing shows the error state.
   */
  static createEditor(json) {
    if (!s('.jse-dark-theme-link'))
      append(
        'head',
        html`<link
          class="jse-dark-theme-link"
          rel="stylesheet"
          type="text/css"
          href="${getProxyPath()}styles/vanilla-jsoneditor/jse-theme-dark.css"
        />`,
      );
    const host = s('.saga-package-editor');
    const editor = createJSONEditor({
      target: host,
      props: {
        content: { json },
        mode: 'tree',
        readOnly: !SagaPackage.editable(),
        mainMenuBar: true,
        navigationBar: true,
        statusBar: true,
        validator: (value) => SagaPackage.validationErrors(value),
        onChange: (content) => SagaPackage.changed(content),
      },
    });
    const theme = () => host.classList.toggle('jse-theme-dark', darkTheme);
    theme();
    ThemeEvents['saga-package-json-editor'] = theme;
    requestAnimationFrame(() => {
      if (SagaPackage.editor === editor && !host.firstElementChild)
        SagaPackage.fail('The JSON editor rendered nothing', () => SagaPackage.reopen());
    });
    return editor;
  }

  /** Shows a document in the editor, and creates the editor on it when there is none. */
  static open(json) {
    if (!s('.saga-package-editor')) return;
    try {
      if (SagaPackage.editor) SagaPackage.editor.set({ json });
      else SagaPackage.editor = SagaPackage.createEditor(json);
    } catch (error) {
      SagaPackage.fail(`The JSON editor cannot show the package: ${error.message}`, () => SagaPackage.reopen());
    }
  }

  /** Creates the editor again on what it held, unsaved changes included. */
  static reopen() {
    SagaPackage.unmount();
    SagaPackage.state = SagaPackage.candidate ? 'ready' : 'empty';
    SagaPackage.renderStatus();
    SagaPackage.open(SagaPackage.current ?? SagaPackage.candidate?.package ?? {});
  }

  /** Shows the error state with its retry, and reports the failure. */
  static fail(message, retry) {
    logger.error(message);
    Object.assign(SagaPackage, { state: 'error', retry });
    SagaPackage.renderStatus(message);
  }

  /** The state of the editor above it: nothing once it shows a revision. */
  static renderStatus(message = '') {
    const slot = s('.saga-package-status');
    if (!slot) return;
    slot.dataset.state = SagaPackage.state;
    if (SagaPackage.state === 'error') {
      slot.innerHTML = html`<div class="studio-form-dirty" role="alert">
        ${escapeHtml(message)}
        <button type="button" class="studio-form-button saga-package-retry">
          <i class="fa-solid fa-rotate-right" aria-hidden="true"></i> Try again
        </button>
      </div>`;
      slot.querySelector('.saga-package-retry').onclick = () => SagaPackage.retry?.();
      return;
    }
    slot.innerHTML =
      SagaPackage.state === 'loading' && message
        ? html`<div class="studio-form-hint" role="status">
            <i class="fa-solid fa-spinner fa-spin" aria-hidden="true"></i> ${escapeHtml(message)}
          </div>`
        : '';
  }

  /**
   * The findings of the last validation, while the editor holds the revision it validated, each at the
   * nearest node of `json` its path names.
   */
  static validationErrors(json) {
    const { validation } = SagaPackage.workflow ?? {};
    if (!validation || validation.revision !== SagaPackage.candidate?.revision || SagaPackage.dirty()) return [];
    const at =
      (severity) =>
      ({ path, message }) => ({ path: presentPath(json, path), message, severity });
    return [...validation.findings.map(at('error')), ...(validation.warnings ?? []).map(at('warning'))];
  }

  /**
   * Puts a candidate in the editor: its package becomes the content to compare edits with. No candidate
   * is the empty state: the editor holds an empty package to write. A candidate without its package is
   * an error, never an empty document.
   */
  static load(candidate) {
    if (candidate && (candidate.package === null || typeof candidate.package !== 'object'))
      return SagaPackage.fail(`Revision ${candidate.revision} came without its package`, () =>
        SagaPackage.show(candidate.revision),
      );
    Object.assign(SagaPackage, {
      candidate,
      current: candidate?.package ?? null,
      state: candidate ? 'ready' : 'empty',
      retry: null,
    });
    SagaPackage.renderStatus();
    SagaPackage.open(candidate?.package ?? {});
    SagaPackage.renderRevisions();
    SagaPackage.renderState();
    SagaPackage.renderFindings();
    SagaPackage.renderSummary();
    if (s('.saga-package-diff-list')) htmls('.saga-package-diff-list', '');
  }

  /**
   * Reads one candidate revision and puts it in the editor, once unsaved changes are confirmed away. A
   * read the workflow outlived shows nothing.
   */
  static async show(revision) {
    if (SagaPackage.dirty() && !(await SagaPackage.confirm('Leave the unsaved changes of the editor?'))) {
      SagaPackage.renderRevisions();
      return;
    }
    const id = SagaPackage.workflow._id;
    SagaPackage.state = 'loading';
    SagaPackage.renderStatus(`Reading revision ${revision}…`);
    const { status, data, message } = await CyberiaSagaWorkflowService.getCandidate({ id, revision }).catch(
      (error) => ({ status: 'error', message: error.message }),
    );
    if (SagaPackage.workflow?._id !== id) return;
    if (status !== 'success') {
      SagaPackage.renderRevisions();
      return SagaPackage.fail(`Revision ${revision} cannot be read: ${message}`, () => SagaPackage.show(revision));
    }
    SagaPackage.load(data);
  }

  /**
   * Puts a package over the revision the editor holds, as unsaved changes: a package a generation made
   * but no candidate took. A save makes it a revision. With `revision`, the differences from that
   * revision show at once.
   * @param {Object} pkg
   * @param {number|null} [revision]
   */
  static async propose(pkg, revision = null) {
    SagaPackage.open(pkg);
    SagaPackage.changed({ json: pkg });
    const from = s('.saga-package-diff-from');
    if (!revision || !from?.querySelector(`option[value="${revision}"]`)) return;
    from.value = String(revision);
    await SagaPackage.diff();
  }

  /**
   * Saves the package of the approved revision as `<saga-code>.json`, exactly as the revision holds it,
   * in the canonical form of its content file. It reads the revision and writes nothing.
   */
  static async download() {
    const { approval, approved, _id: id, sagaCode } = SagaPackage.workflow ?? {};
    if (!approved) return;
    const { status, data, message } = await CyberiaSagaWorkflowService.getCandidate({
      id,
      revision: approval.revision,
    });
    if (status !== 'success') return notify(escapeHtml(message), 'error');
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([`${canonical(data.package)}\n`], { type: 'application/json' }));
    link.download = `${data.package.saga?.code || sagaCode}.json`;
    link.click();
    URL.revokeObjectURL(link.href);
  }

  static changed(content) {
    try {
      SagaPackage.current = content.json !== undefined ? content.json : JSON.parse(content.text);
    } catch {
      SagaPackage.current = null;
    }
    SagaPackage.renderState();
    SagaPackage.renderSummary();
  }

  /** Whether the editor holds changes no candidate has. */
  static dirty() {
    if (!SagaPackage.candidate) return SagaPackage.current !== null && canonical(SagaPackage.current) !== '{}';
    return SagaPackage.current === null || canonical(SagaPackage.current) !== canonical(SagaPackage.candidate.package);
  }

  static renderRevisions() {
    if (!s('.saga-package-revision')) return;
    const { candidates = [] } = SagaPackage.workflow ?? {};
    const option = ({ revision, kind, sagaCode, at }) =>
      html`<option value="${revision}" ${revision === SagaPackage.candidate?.revision ? 'selected' : ''}>
        ${revision} · ${escapeHtml(kind)} · ${escapeHtml(sagaCode || '—')} ·
        ${escapeHtml(new Date(at).toLocaleString())}
      </option>`;
    const options = [...candidates].reverse().map(option).join('');
    htmls('.saga-package-revision', options || html`<option value="">No candidate yet</option>`);
    htmls('.saga-package-diff-from', options);
    const generated = [...candidates].reverse().find(({ kind }) => kind === 'generated');
    if (generated && s('.saga-package-diff-from')) s('.saga-package-diff-from').value = String(generated.revision);
  }

  static renderState() {
    const { workflow, candidate } = SagaPackage;
    if (!workflow || !s('.saga-package-state')) return;
    s('.saga-package-identity').textContent =
      `${workflow.sagaCode || 'New saga'} · ${candidate ? `revision ${candidate.revision}` : 'no revision yet'}`;
    const dirty = SagaPackage.dirty();
    const newest = workflow.latest;
    const validation = workflow.validation?.digest === candidate?.digest ? workflow.validation : null;
    const approved = workflow.approved && newest?.digest === candidate?.digest;
    const { sources } = workflow.capabilities ?? {};
    const lock = workflow.locks?.metadata ?? '';
    const text = !candidate
      ? 'No candidate yet: write a package and validate it, or generate one with AI.'
      : lock && !dirty
        ? `Read only. ${lock}.`
        : SagaPackage.current === null
          ? 'The editor holds text that is not JSON.'
          : dirty
            ? `Unsaved changes over revision ${candidate.revision}: Save and validate makes them the newest revision.`
            : candidate.revision !== newest?.revision
              ? `Revision ${candidate.revision} is older than the newest revision ${newest?.revision}: save it to make it the newest again.`
              : approved
                ? `Revision ${candidate.revision} is valid and approved: continue to the Procedural Auto Run.`
                : validation
                  ? `Revision ${candidate.revision} has ${plural(validation.findings.length, 'blocking finding')}.`
                  : `Revision ${candidate.revision} is not validated yet.`;
    htmls('.saga-package-state', escapeHtml(text));
    htmls(
      '.saga-package-dirty',
      dirty && SagaPackage.current !== null
        ? html`<div class="studio-form-dirty" role="status">
            Unsaved changes. Save a draft, or Save and validate, to keep them as a new revision; nothing changes outside
            this workflow.
          </div>`
        : '',
    );
    const set = (selector, disabled, title = '') => {
      const button = s(selector);
      if (!button) return;
      button.disabled = disabled;
      button.title = title;
    };
    const idle = !SagaPackage.busy && SagaPackage.editable();
    set(
      '.saga-package-save',
      !idle || SagaPackage.current === null || (!dirty && candidate?.revision === newest?.revision),
    );
    set('.saga-package-reset', !dirty);
    const label = s('.saga-package-validate span');
    if (label) label.textContent = dirty ? 'Save and validate' : 'Validate';
    set(
      '.saga-package-validate',
      !idle || SagaPackage.current === null || (!dirty && candidate?.revision !== newest?.revision) || !sources,
      sources
        ? 'Validate the newest revision with no LLM: a valid package becomes the approved revision'
        : 'This host has no content source checkout',
    );
    set(
      '.saga-package-download',
      !workflow.approved,
      workflow.approved
        ? `Download revision ${workflow.approval.revision}, the approved revision`
        : 'Validate a revision first: Download JSON saves the approved revision',
    );
  }

  static renderFindings() {
    const { workflow, candidate } = SagaPackage;
    if (!s('.saga-package-findings')) return;
    const validation = workflow?.validation;
    if (!candidate || validation?.revision !== candidate.revision) {
      htmls(
        '.saga-package-findings',
        html`<h4>Validation</h4>
          <div class="studio-form-hint">
            Validate checks the newest revision with no LLM: the cyberia-content rules against the foundation, every
            other saga and the runtime contract, and every metadata gate of its completeness report. It changes nothing,
            and a valid revision becomes the approved revision.
          </div>`,
      );
      return;
    }
    const warnings = validation.warnings ?? [];
    const entries = [
      ...validation.findings.map((finding) => ({ ...finding, level: 'Blocks' })),
      ...warnings.map((finding) => ({ ...finding, level: 'Warning' })),
    ];
    htmls(
      '.saga-package-findings',
      html`<h4>
          Validation ·
          ${
            validation.ok
              ? warnings.length > 0
                ? `valid with ${plural(warnings.length, 'warning')}`
                : 'valid'
              : plural(validation.findings.length, 'blocking finding')
          }
        </h4>
        <div class="studio-form-hint">Checked ${escapeHtml(new Date(validation.checkedAt).toLocaleString())}</div>
        ${entries
          .map(
            (finding, index) =>
              html`<div class="saga-package-finding">
                <strong>${finding.level}</strong>
                <button type="button" class="saga-package-link" data-finding="${index}">
                  ${escapeHtml(finding.id)}
                </button>
                ${escapeHtml(finding.message)}
              </div>`,
          )
          .join('')}`,
    );
    for (const button of document.querySelectorAll('.saga-package-findings [data-finding]'))
      button.onclick = () => SagaPackage.focus(entries[Number(button.dataset.finding)].path);
  }

  /** The definitions of the editor by kind, each with what it names; a name of the package opens it. */
  static renderSummary() {
    if (!s('.saga-package-summary')) return;
    const pkg = SagaPackage.current;
    const definitions = Array.isArray(pkg?.definitions) ? pkg.definitions.filter((entry) => entry?.id) : [];
    if (definitions.length === 0) {
      htmls(
        '.saga-package-summary',
        html`<h4>Definitions</h4>
          <div class="studio-form-hint">No definition yet.</div>`,
      );
      return;
    }
    const own = new Set(definitions.map(({ id }) => id));
    const groups = Map.groupBy(definitions, ({ id }) => kindOf(id));
    const kinds = [...groups.keys()].sort(
      (a, b) =>
        (KIND_ORDER.includes(a) ? KIND_ORDER.indexOf(a) : KIND_ORDER.length) -
          (KIND_ORDER.includes(b) ? KIND_ORDER.indexOf(b) : KIND_ORDER.length) || a.localeCompare(b),
    );
    const link = (id) =>
      own.has(id)
        ? html`<button type="button" class="saga-package-link" data-definition="${escapeHtml(id)}">
            ${escapeHtml(id)}
          </button>`
        : html`<span class="studio-form-mono" title="Defined by the foundation or another saga"
            >${escapeHtml(id)}</span
          >`;
    htmls(
      '.saga-package-summary',
      html`<h4>Definitions · ${definitions.length}</h4>
        <div class="studio-form-hint">
          ${escapeHtml(pkg.saga?.code ?? '')} · ${plural(pkg.references?.length ?? 0, 'reference')} to the foundation
          and other sagas
        </div>
        ${kinds
          .map(
            (kind) =>
              html`<details open>
                <summary>${escapeHtml(kind)} · ${groups.get(kind).length}</summary>
                ${groups
                  .get(kind)
                  .map((definition) => {
                    const references = referencesOf(definition);
                    return html`<div class="saga-package-definition">
                      ${link(definition.id)} ${escapeHtml(definition.name ?? '')}
                      ${
                        references.length > 0
                          ? html`<div class="studio-form-hint">
                              ${Object.entries(Object.groupBy(references, ({ field }) => field))
                                .map(
                                  ([field, entries]) =>
                                    `${escapeHtml(field)}: ${entries.map(({ id }) => link(id)).join(', ')}`,
                                )
                                .join(' · ')}
                            </div>`
                          : ''
                      }
                    </div>`;
                  })
                  .join('')}
              </details>`,
          )
          .join('')}`,
    );
    for (const button of document.querySelectorAll('.saga-package-summary [data-definition]'))
      button.onclick = () => SagaPackage.focusDefinition(button.dataset.definition);
  }

  /** Shows a JSON path of the editor. */
  static async focus(path) {
    if (!SagaPackage.editor || !Array.isArray(path)) return;
    s('.saga-package')?.scrollIntoView({ block: 'start' });
    await SagaPackage.editor.scrollTo(path).catch(() => {});
  }

  /** Shows the definition of an id. */
  static focusDefinition(id) {
    const index = (SagaPackage.current?.definitions ?? []).findIndex((definition) => definition?.id === id);
    if (index >= 0) SagaPackage.focus(['definitions', index]);
  }

  static confirm(text, confirmLabel = 'Confirm') {
    return Modal.RenderConfirm({
      id: 'saga-package-confirm',
      confirmLabel,
      html: async () => html`<div class="in section-mp" style="text-align: center">${text}</div>`,
    }).then(({ status }) => status === 'confirm');
  }

  /** Runs one server operation at a time; its answer is the new workflow view. */
  /**
   * Sends one request and shows the workflow it answers. `done` is the notice, or a function of the
   * answer that gives the notice and its status.
   */
  static async operate(run, done) {
    if (SagaPackage.busy) return null;
    SagaPackage.busy = true;
    SagaPackage.renderState();
    const result = await run().catch((error) => ({ status: 'error', message: error.message }));
    SagaPackage.busy = false;
    if (result.status !== 'success') {
      notify(escapeHtml(result.message), result.code === 409 ? 'warning' : 'error');
      SagaPackage.renderState();
      return null;
    }
    const [text, status] = typeof done === 'function' ? done(result.data) : [done, 'success'];
    notify(escapeHtml(text), status);
    await SagaPackage.onChanged(result.data);
    return result.data;
  }

  static async save() {
    const view = await SagaPackage.operate(
      () =>
        CyberiaSagaWorkflowService.saveCandidate({
          id: SagaPackage.workflow._id,
          body: { package: SagaPackage.current, parent: SagaPackage.candidate?.revision ?? null },
        }),
      'Draft saved as a new revision',
    );
    if (view) SagaPackage.load({ ...view.candidates.at(-1), package: view.package });
    return view;
  }

  static async reset() {
    if (!(await SagaPackage.confirm('Drop the unsaved changes and show the revision again?', 'Reset'))) return;
    SagaPackage.load(SagaPackage.candidate);
  }

  /**
   * Validates the newest revision with no LLM. Unsaved changes first become the newest revision, so the
   * validation reads what the editor shows.
   * @returns {Promise<Object|null>} The workflow view, or null when nothing was validated.
   */
  static async validate() {
    if (SagaPackage.dirty() && !(await SagaPackage.save())) return null;
    const { _id: id, latest } = SagaPackage.workflow ?? {};
    if (!latest) return null;
    return await SagaPackage.operate(
      () => CyberiaSagaWorkflowService.validate({ id, revision: latest.revision }),
      ({ validation }) =>
        validation.ok
          ? [`Revision ${validation.revision} is valid and approved: continue to the Procedural Auto Run`, 'success']
          : [
              `Revision ${validation.revision} has ${plural(validation.findings.length, 'blocking finding')}`,
              'warning',
            ],
    );
  }

  /** Lists the differences between the editor and a revision. */
  static async diff() {
    const revision = Number(s('.saga-package-diff-from')?.value);
    if (!revision || SagaPackage.current === null) return;
    const { status, data, message } = await CyberiaSagaWorkflowService.diff({
      id: SagaPackage.workflow._id,
      body: { package: SagaPackage.current, revision },
    });
    if (status !== 'success') return notify(escapeHtml(message), 'error');
    htmls(
      '.saga-package-diff-list',
      data.total === 0
        ? html`<div class="studio-form-hint">The editor holds revision ${data.revision} exactly.</div>`
        : html`<div class="studio-form-hint">
              ${plural(data.total, 'difference')} from revision
              ${data.revision}${data.total > data.entries.length ? `; the first ${data.entries.length} show` : ''}
            </div>
            ${changeList(data.entries)}`,
    );
  }

  /** Frees the editor and its theme hook. */
  static unmount() {
    SagaPackage.editor?.destroy().catch((error) => logger.warn(`The JSON editor did not close: ${error.message}`));
    SagaPackage.editor = null;
    delete ThemeEvents['saga-package-json-editor'];
  }
}

export { SagaPackage, CHANGE_STYLE, changeList };
