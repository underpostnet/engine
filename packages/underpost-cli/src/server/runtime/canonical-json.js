/**
 * The canonical JSON of a value: object keys sorted at every level, so one value has one text and one digest. It
 * imports nothing, so a client without the packages of the engine (a CI runner, a job image) computes the same text.
 * @module packages/underpost-cli/src/server/runtime/canonical-json.js
 * @namespace CanonicalJson
 */

/**
 * @param {*} value
 * @returns {string}
 * @memberof CanonicalJson
 */
const canonicalJson = (value) =>
  JSON.stringify(value, (key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
      : item,
  );

export { canonicalJson };
