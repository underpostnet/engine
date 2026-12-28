'use strict';

/**
 * Runs a case in a scratch checkout whose route table holds the given deploy ids.
 * @module test/underpost/support/routed-checkout.js
 */

import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';

/**
 * @param {string[]} deployIds - The route table.
 * @param {Function} work - Synchronous work, in the scratch checkout.
 */
const inRoutedCheckout = (deployIds, work) => {
  const cwd = process.cwd();
  const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-routed-'));
  try {
    fs.outputFileSync(nodePath.join(root, 'engine-private/deploy/dd.routes'), deployIds.join(','));
    process.chdir(root);
    return work();
  } finally {
    process.chdir(cwd);
    fs.removeSync(root);
  }
};

export { inRoutedCheckout };
