/**
 * The optional packages of Core: its optional peer dependencies. A module of Core imports with none of them installed;
 * a feature loads the ones it needs through this module.
 * @module packages/underpost-cli/src/server/runtime/provider.js
 * @namespace Provider
 */

import { providerFactory } from '@underpostnet/runtime/provider';

const { importProvider, providerRange, requireProvider } = providerFactory({
  root: new URL('../../../', import.meta.url).href,
});

export { importProvider, providerRange, requireProvider };
