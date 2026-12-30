/**
 * The output of the commands that list resources: one contract for people, scripts and nodes. Each row is an object
 * whose `state` is `inactive` when nothing uses the resource.
 * @module packages/underpost-cli/src/server/runtime/list-output.js
 * @namespace ListOutput
 */

const refusal = (message) => Object.assign(new Error(message), { expected: true });

/** The text of a value: a list joins with commas, and an absent value is `-`, so no column is ever empty. */
const textOf = (value) => (Array.isArray(value) ? value.join(',') : `${value ?? ''}`) || '-';

/**
 * Aligned plain text: one line for the heads and one for each row.
 * @param {string[]} heads
 * @param {string[][]} rows - Cells of text, in the order of `heads`.
 * @returns {string}
 * @memberof ListOutput
 */
const textTable = (heads, rows) => {
  const widths = heads.map((head, i) => Math.max(head.length, ...rows.map((row) => row[i].length)));
  return [heads, ...rows]
    .map((cells) =>
      cells
        .map((cell, i) => cell.padEnd(widths[i]))
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
};

/**
 * The rows `--active` and `--inactive` select; neither, or both, selects every row.
 * @param {object[]} rows
 * @param {{active?: boolean, inactive?: boolean}} [options]
 * @returns {object[]}
 * @memberof ListOutput
 */
const rowsInState = (rows, { active = false, inactive = false } = {}) =>
  active === inactive ? rows : rows.filter(({ state }) => (state === 'inactive') === inactive);

/** The fields `--field` names; refuses an unknown one. */
const fieldNames = ({ columns, fields = [], field = '' }) => {
  const known = [...Object.keys(columns), ...fields];
  const names = field
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  const unknown = names.filter((name) => !known.includes(name));
  if (unknown.length) throw refusal(`--field ${unknown.join(',')}: the fields are ${known.join(', ')}`);
  return names;
};

/**
 * The text of a list: aligned columns by default; with `json` one document; with `field` the raw values of the named
 * fields, separated by tabs, each distinct line once and with no head, for a loop or a pipe.
 * @param {object[]} rows
 * @param {object} params
 * @param {Object<string, string>} params.columns - The default columns: the head of each field.
 * @param {string[]} [params.fields] - Fields that only `field` and `json` give.
 * @param {Object<string, Function>} [params.format] - How a column shows its raw value to a person.
 * @param {string} [params.field] - Comma-separated fields.
 * @param {boolean} [params.json]
 * @returns {string}
 * @memberof ListOutput
 */
const listText = (rows, { columns, fields = [], format = {}, field = '', json = false }) => {
  if (json) return JSON.stringify(rows, null, 2);
  if (field) {
    const names = fieldNames({ columns, fields, field });
    return [...new Set(rows.map((row) => names.map((name) => textOf(row[name])).join('\t')))].join('\n');
  }
  if (!rows.length) return '';
  return textTable(
    Object.values(columns),
    rows.map((row) => Object.keys(columns).map((name) => textOf(format[name]?.(row[name]) ?? row[name]))),
  );
};

/**
 * The printer of a list ({@link listText}), or with `table` of a bordered table. Make it before the operation that
 * gives the rows: it refuses an unknown field at once. An empty list writes its notice to stderr.
 * @param {object} params - The parameters of {@link listText}, and `table`.
 * @returns {(rows: object[]) => void}
 * @throws {Error} When `field` names an unknown field.
 * @memberof ListOutput
 */
const listPrinter = ({ table = false, ...params }) => {
  fieldNames(params);
  return (rows) => {
    if (!rows.length && !params.json) return console.error('No match.');
    const { columns, format = {} } = params;
    if (table && !params.json && !params.field)
      return console.table(
        rows.map((row) =>
          Object.fromEntries(
            Object.entries(columns).map(([name, head]) => [head, textOf(format[name]?.(row[name]) ?? row[name])]),
          ),
        ),
      );
    console.log(listText(rows, params));
  };
};

export { listText, listPrinter, rowsInState, textTable };
