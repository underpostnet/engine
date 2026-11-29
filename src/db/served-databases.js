/**
 * The databases each context serves: the identity of the content data a running host reads.
 *
 * @module src/db/served-databases.js
 * @namespace ServedDatabases
 */

/** The databases the partitions of each context serve, by `<host><path>`. */
const servedDatabases = new Map();

/**
 * Records the databases the partitions of a context serve; none when each serves its own database.
 * @param {string} contextKey - `<host><path>`.
 * @param {string} signature - `<partition>=<database>` pairs, or `''`.
 * @memberof ServedDatabases
 */
export const recordServedDatabases = (contextKey, signature) => {
  if (signature) servedDatabases.set(contextKey, signature);
  else servedDatabases.delete(contextKey);
};

/**
 * The signature of the databases the partitions of a context serve in place of their own.
 * @param {Object<string,string>} served - The database each partition serves.
 * @param {Object<string,{name:string}>} partitions - The partitions with their own databases.
 * @returns {string} `<partition>=<database>` pairs, sorted; `''` when each serves its own database.
 * @memberof ServedDatabases
 */
export const servedSignature = (served, partitions) =>
  Object.entries(served)
    .filter(([name, database]) => database !== partitions[name]?.name)
    .map(([name, database]) => `${name}=${database}`)
    .sort()
    .join(',');

/**
 * The content data of a served signature: `base` while each partition serves its own database.
 * @param {string} signature - {@link servedSignature}.
 * @returns {string}
 * @memberof ServedDatabases
 */
export const dataKeyOf = (signature) => (signature ? `served@${signature}` : 'base');

/**
 * The content data a context reads. A rebind, a rollback included, reads data of its own; the
 * partitions' own databases never share data with a bound database.
 * @param {string} contextKey - `<host><path>`.
 * @returns {string}
 * @memberof ServedDatabases
 */
export const contentDataKey = (contextKey) => dataKeyOf(servedDatabases.get(contextKey) ?? '');
