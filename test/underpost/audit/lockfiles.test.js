// Each tracked npm lockfile matches the manifest beside it: a private release refuses a source whose lockfile differs,
// and `npm ci` fails on it.

import { describe, expect, it } from 'vitest';
import fs from 'fs-extra';
import nodePath from 'node:path';
import { gitOutput } from '@underpostnet/runtime/git';
import {
  dependencyPolicyOf,
  lockfileProblems,
} from '../../../packages/underpost-cli/src/server/release/dependency-policy.js';

const root = nodePath.resolve(import.meta.dirname, '../../..');
const policy = dependencyPolicyOf({
  capabilities: { build: { endpoints: [{ host: 'registry.npmjs.org', category: 'npm-registry' }] } },
});
const lockfiles = gitOutput(['ls-files', '*package-lock.json'], { cwd: root }).split('\n').filter(Boolean);

describe('tracked npm lockfiles', () => {
  it('cover the engine and each package projection', () => {
    expect(lockfiles).toEqual(
      expect.arrayContaining(['package-lock.json', 'packages/underpost-runtime/package-lock.json']),
    );
  });

  it.each(lockfiles)('%s matches its manifest', (file) => {
    const lockfile = nodePath.join(root, file);
    const manifest = fs.readJsonSync(nodePath.join(nodePath.dirname(lockfile), 'package.json'));
    expect(lockfileProblems({ manifest, lock: fs.readJsonSync(lockfile), policy }).problems).toEqual([]);
  });
});
