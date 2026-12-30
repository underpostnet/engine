/**
 * The clipboard of the desktop session through its system tool: `wl-copy` on Wayland, `xclip` or `xsel` on X11,
 * `pbcopy` on macOS.
 * @module packages/underpost-cli/src/server/ops/clipboard.js
 * @namespace UnderpostClipboard
 */
'use strict';

import { loggerFactory } from '@underpostnet/runtime/logging';
import { runCommandSync } from '@underpostnet/runtime/process';

const logger = loggerFactory(import.meta);

/** The clipboard tools, in the order they are tried, with their arguments. */
const CLIPBOARD_TOOLS = Object.freeze([
  ['wl-copy', []],
  ['xclip', ['-selection', 'clipboard']],
  ['xsel', ['--clipboard', '--input']],
  ['pbcopy', []],
]);

/**
 * Copies text to the clipboard with the first tool that accepts it.
 * @param {string} data - The text.
 * @returns {boolean} True when a tool copied it.
 * @memberof UnderpostClipboard
 */
const pbcopy = (data) => {
  const content = `${data || '🦄'}`;
  for (const [tool, args] of CLIPBOARD_TOOLS) {
    try {
      runCommandSync(tool, args, { input: content, disableLog: true, timeoutMs: 5000 });
    } catch {
      // The tool is absent here, or it has no session to write to.
      continue;
    }
    logger.info('copied to clipboard', { characters: content.length, tool });
    return true;
  }
  logger.warn('No clipboard tool copied the text: install wl-clipboard, xclip or xsel');
  return false;
};

export { CLIPBOARD_TOOLS, pbcopy };
