// The migration to absolute workspace paths, as a ratchet: the counts only go down. Lower a ceiling when a
// change removes paths; a test that fails names the modules that added one.

import { expect } from 'chai';
import fs from 'fs-extra';
import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = nodePath.resolve(nodePath.dirname(fileURLToPath(import.meta.url)), '../../..');

/** A path literal that resolves from the working directory instead of the workspace root. */
const WORKSPACE_RELATIVE =
  /['"`]\.\/(engine-private|manifests|conf|public|src\/client|logs|\.underpost|deploy|package\.json|\.env)/g;

/** A change of the working directory of the process. */
const CHDIR = /\bprocess\.chdir\(|\bshellCd\(/g;

/** The count of workspace-relative path literals when the migration started. */
const RELATIVE_PATH_CEILING = 372;

/** The modules that change the working directory, and how often; no other module may. */
const CHDIR_CEILINGS = Object.freeze({
  'packages/underpost-cli/src/server/runtime/environment.js': 1,
  'packages/underpost-cli/src/server/runtime/process.js': 3,
  'packages/underpost-cli/src/server/runtime/start.js': 2,
  'src/projects/lampp/runtime/lampp.js': 1,
  // The Express entry point enters its application root once, before it reads any path.
  'src/runtime/express/server.js': 1,
});

/** The count of a pattern in each source module, without comment lines. */
const countsOf = (pattern) =>
  Object.fromEntries(
    ['bin/*.js', 'src/**/*.js']
      .flatMap((glob) => fs.globSync(glob, { cwd: ROOT }))
      .filter((file) => !file.startsWith('src/client/public/'))
      .map((file) => [
        file,
        fs
          .readFileSync(nodePath.join(ROOT, file), 'utf8')
          .split('\n')
          .filter((line) => !/^\s*(\*|\/\/)/.test(line))
          .join('\n')
          .match(pattern)?.length ?? 0,
      ])
      .filter(([, count]) => count > 0),
  );

describe('workspace path migration', () => {
  it('adds no path that resolves from the working directory', () => {
    const counts = countsOf(WORKSPACE_RELATIVE);
    const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
    expect(total, JSON.stringify(counts)).to.be.at.most(RELATIVE_PATH_CEILING);
  });

  it('changes the working directory only where it did when the migration started', () => {
    const counts = countsOf(CHDIR);
    for (const [file, count] of Object.entries(counts))
      expect(count, `${file} changes the working directory`).to.be.at.most(CHDIR_CEILINGS[file] ?? 0);
  });
});
