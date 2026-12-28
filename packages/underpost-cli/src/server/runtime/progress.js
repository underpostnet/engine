/**
 * The progress of long work for the operator who waits for it: a tick while the work runs, and a status line when its
 * output goes quiet, so a silent step never looks like a stopped one.
 * @module packages/underpost-cli/src/server/runtime/progress.js
 * @namespace Progress
 */

import { setTimeout as delay } from 'node:timers/promises';

/** The time without output after which a status line marks the work as quiet. */
const QUIET_MS = 5 * 60 * 1000;
/** The time without output after which a status line prints, and the time between two of them. */
const STATUS_MS = 10 * 1000;
const STATUS_LINE_LENGTH = 140;

/**
 * A duration as `12s`, `4m 10s` or `1h 4m`.
 * @param {number} ms
 * @returns {string}
 * @memberof Progress
 */
const durationText = (ms) => {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m ${seconds % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
};

/**
 * The result of some work, with a tick at each interval until the work ends.
 * @param {Promise<*>} work
 * @param {() => (void|Promise<void>)} tick
 * @param {number} everyMs
 * @returns {Promise<*>}
 * @memberof Progress
 */
const watched = async (work, tick, everyMs) => {
  const stop = new AbortController();
  const ticks = (async () => {
    for (;;) {
      await delay(everyMs, undefined, { signal: stop.signal });
      await tick();
    }
  })().catch(() => {});
  try {
    return await work;
  } finally {
    stop.abort();
    await ticks;
  }
};

/** The last line of a chunk of output that holds text, with no terminal control sequence. */
const lastLineOf = (text) =>
  `${text}`
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
    .split(/[\r\n]+/)
    .map((line) => line.trim().replace(/\s+/g, ' '))
    .filter(Boolean)
    .at(-1)
    ?.slice(0, STATUS_LINE_LENGTH) ?? '';

/**
 * Runs work that streams its output, and copies the output as it arrives. While no output arrives, it shows one status
 * line per interval: the time the work runs, the age of the last output and its last line.
 * @param {object} params
 * @param {string} params.label - What runs, such as `build on node-1`.
 * @param {(stream: (name: string, text: string) => void) => Promise<*>} params.work - Starts the work with the writer
 *   of its output: `name` is `stdout` or `stderr`.
 * @param {(name: string, text: string) => void} [params.write] - Copies the output.
 * @param {(text: string) => void} [params.show] - Prints a status line: stderr, so a captured stdout stays clean.
 * @param {number} [params.everyMs]
 * @returns {Promise<*>} The result of the work.
 * @memberof Progress
 */
const withOutputStatus = async ({
  label,
  work,
  write = (name, text) => process[name].write(text),
  show = (text) => process.stderr.write(text),
  everyMs = STATUS_MS,
}) => {
  const startedAt = Date.now();
  let outputAt = 0;
  let shownAt = startedAt;
  let last = '';
  let lineOpen = false;
  const running = work((name, text) => {
    if (!text) return;
    write(name, text);
    outputAt = Date.now();
    last = lastLineOf(text) || last;
    lineOpen = !`${text}`.endsWith('\n');
  });
  const tick = () => {
    const now = Date.now();
    if (now - Math.max(outputAt, shownAt) < everyMs) return;
    shownAt = now;
    const age = now - (outputAt || startedAt);
    const output = outputAt
      ? `${age >= QUIET_MS ? 'QUIET, ' : ''}last output ${durationText(age)} ago: ${last}`
      : 'no output yet';
    show(`${lineOpen ? '\n' : ''}[status] ${label}  running ${durationText(now - startedAt)}  ${output}\n`);
    lineOpen = false;
  };
  return watched(running, tick, Math.ceil(everyMs / 4));
};

export { QUIET_MS, durationText, watched, withOutputStatus };
