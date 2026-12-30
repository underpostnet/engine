/**
 * The key of a host path in the registries of the Express runtime: database, socket, mailer and cache.
 * @module src/runtime/express/host-key.js
 */
'use strict';

/**
 * The key of a host path: `<host><path>`.
 * @param {{host?: string, path?: string}|string} [context={ host: '', path: '' }] - A host path, or a key.
 * @returns {string}
 */
const resolveHostKeyContext = (context = { host: '', path: '' }) => {
  if (typeof context === 'string') return context;
  return `${context.host || ''}${context.path || ''}`;
};

export { resolveHostKeyContext };
