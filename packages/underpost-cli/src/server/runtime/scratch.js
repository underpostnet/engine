/**
 * Scratch directories for bulk files. `/tmp` is RAM on the hosts of this platform: it takes small files and secrets.
 * A tree of more than a few megabytes goes to disk here. The name holds the process id of the owner, and the directory
 * goes when its owner removes it, exits or takes a signal.
 * @module packages/underpost-cli/src/server/runtime/scratch.js
 * @namespace Scratch
 */

import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { INTERRUPT_SIGNALS } from './managed-process.js';

/** The temporary directory on disk, as systemd resolves it: `TMPDIR` replaces it. */
const bulkScratchRoot = () => process.env.TMPDIR || '/var/tmp';

const SCRATCH_NAME = /^underpost-.+\.(\d+)\.[A-Za-z0-9]{6}$/;

const held = new Set();

const removeHeld = () => {
  for (const directory of held) fs.rmSync(directory, { recursive: true, force: true });
};

const onSignal = (signal) => {
  // Another listener owns the stop: it ends its workload first, and its caller removes the directory.
  if (process.listenerCount(signal) === 1) process.exit(128 + os.constants.signals[signal]);
};

/**
 * Creates a bulk scratch directory of this process, readable by its account only.
 * @param {string} name - What it is for.
 * @returns {string} The directory: give it to {@link removeScratch}.
 * @memberof Scratch
 */
const bulkScratch = (name) => {
  const directory = fs.mkdtempSync(nodePath.join(bulkScratchRoot(), `underpost-${name}.${process.pid}.`));
  if (!held.size) {
    process.on('exit', removeHeld);
    // First, so that a listener of one use still counts.
    for (const signal of INTERRUPT_SIGNALS) process.prependListener(signal, onSignal);
  }
  held.add(directory);
  return directory;
};

/**
 * Removes a directory of {@link bulkScratch}.
 * @param {string} directory
 * @memberof Scratch
 */
const removeScratch = (directory) => {
  fs.rmSync(directory, { recursive: true, force: true });
  if (!held.delete(directory) || held.size) return;
  process.off('exit', removeHeld);
  for (const signal of INTERRUPT_SIGNALS) process.off(signal, onSignal);
};

/**
 * The process id in the name of a bulk scratch directory.
 * @param {string} name - A file name.
 * @returns {number|null} Null for another name.
 * @memberof Scratch
 */
const scratchOwner = (name) => {
  const match = SCRATCH_NAME.exec(name);
  return match ? Number(match[1]) : null;
};

export { bulkScratch, bulkScratchRoot, removeScratch, scratchOwner };
