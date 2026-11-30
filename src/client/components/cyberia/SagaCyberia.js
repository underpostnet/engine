/**
 * The saga marks of the Cyberia Studio: one color per saga, the badge that names a saga, the
 * card and context panel badges, and the table column of the sagas each row belongs to (see
 * `src/projects/cyberia/saga/saga-associations.js`).
 *
 * @module src/client/components/cyberia/SagaCyberia.js
 */
import { CyberiaSagaService } from '../../services/cyberia-saga/CyberiaSagaService.js';
import { SAGA_FILTER_KEY } from './SharedDefaultsCyberia.js';

/** The badge color each saga package names, by saga code. */
const colors = new Map();
let loading = null;

/** The color of a saga whose package names none: a hue its code fixes, as `#rrggbb`. */
const codeHue = (code) => {
  let hue = 0;
  for (const char of code) hue = (hue * 31 + char.codePointAt(0)) % 360;
  const channel = (n) => {
    const k = (n + hue / 30) % 12;
    return Math.round((0.4 - 0.24 * Math.max(-1, Math.min(k - 3, 9 - k, 1))) * 255)
      .toString(16)
      .padStart(2, '0');
  };
  return `#${channel(0)}${channel(8)}${channel(4)}`;
};

/** The color of a saga, the same wherever it shows: the badge color of its package, else its code hue. */
export const sagaColor = (code) => colors.get(code) || codeHue(code);

/**
 * Takes badge colors, `{ [code]: '#rrggbb' }`, and repaints each shown badge of a saga whose color changed;
 * an empty color gives the saga the hue of its code again.
 * @param {Object<string,string>} entries
 */
export const setSagaColors = (entries) => {
  for (const [code, color = ''] of Object.entries(entries)) {
    if ((colors.get(code) ?? '') === color) continue;
    if (color) colors.set(code, color);
    else colors.delete(code);
    for (const node of document.querySelectorAll(`[data-saga="${CSS.escape(code)}"]`))
      node.style.background = sagaColor(code);
  }
};

/** Reads the badge colors of the host once; the badges shown meanwhile repaint when they land. */
const loadSagaColors = () =>
  (loading ??= CyberiaSagaService.getColors()
    .then(({ status, data }) => status === 'success' && setSagaColors(data))
    .catch(() => {}));

const sagaTitle = (code) => `Belongs to the saga ${code}`;

/** A badge that names a saga in its color; the theme styles `.saga-badge`. */
export const sagaBadge = (code) => {
  loadSagaColors();
  const badge = document.createElement('span');
  badge.className = 'saga-badge';
  badge.textContent = code;
  badge.title = sagaTitle(code);
  badge.dataset.saga = code;
  badge.style.background = sagaColor(code);
  return badge;
};

/** The badges of the sagas a card belongs to, as markup; empty when no saga holds it. */
export const sagaBadgeList = (codes = []) =>
  codes.length === 0
    ? ''
    : html`<div class="saga-badge-list">${codes.map((code) => sagaBadge(code).outerHTML).join('')}</div>`;

/** The context panel badges of the sagas a target belongs to. */
export const sagaBadges = (codes) => {
  loadSagaColors();
  return codes.map((code) => ({
    label: code,
    title: sagaTitle(code),
    color: sagaColor(code),
    dataset: { saga: code },
  }));
};

/**
 * A table column of the sagas each row belongs to; empty for a row no saga holds. Its filter takes
 * comma-separated saga codes, each matching the codes that contain it; the server resolves it.
 * @param {'items'|'maps'} family - What the rows are.
 * @param {(row: Object) => string} keyOf - The item label or map code of a row.
 * @returns {Object} AG Grid column definition.
 */
export const sagaColumn = (family, keyOf) => {
  const codes = CyberiaSagaService.getSources()
    .then(({ status, data }) => (status === 'success' ? data[family] : {}))
    .catch(() => ({}));
  return {
    field: SAGA_FILTER_KEY,
    headerName: 'Sagas',
    minWidth: 240,
    editable: false,
    sortable: false,
    filter: 'agTextColumnFilter',
    // The server resolves which rows belong to the sagas; every row it answers passes here.
    filterParams: {
      filterOptions: [{ displayKey: 'sagas', displayName: 'Sagas', predicate: () => true, numberOfInputs: 1 }],
      maxNumConditions: 1,
      filterPlaceholder: 'saga-a, saga-b',
    },
    cellRenderer: class {
      init(params) {
        this.gui = document.createElement('span');
        this.gui.style.cssText = 'display: inline-flex; flex-wrap: wrap; gap: 4px;';
        codes.then((byKey) => this.gui.append(...(byKey[keyOf(params.data ?? {})] ?? []).map(sagaBadge)));
      }
      getGui() {
        return this.gui;
      }
      refresh() {
        return false;
      }
    },
  };
};
