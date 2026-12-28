/**
 * The system clipboard of an operator command.
 * @module src/server/ops/clipboard.js
 * @namespace Clipboard
 */
'use strict';

import clipboard from 'clipboardy';
import { loggerFactory } from '@underpost/runtime/logging';

const logger = loggerFactory(import.meta);

/**
 * Copies text to the system clipboard. Logs only its length: the text is often a password or a command with one.
 * @param {string} [data='🦄'] - The text.
 * @returns {void}
 * @memberof Clipboard
 */
const pbcopy = (data) => {
  const content = data || '🦄';
  clipboard.writeSync(content);
  logger.info(`copied to clipboard`, { characters: `${content}`.length });
};

export { pbcopy };
