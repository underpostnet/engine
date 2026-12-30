import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { defineConfig } from 'vitest/config';
import {
  UNDERPOST_TESTING,
  coverageIncludeFactory,
  coverageReportKey,
  coverageThresholdFactory,
  coverageWatermarksFactory,
  testFootprintFactory,
  testProjectsFactory,
  vitestProjectSelector,
} from './packages/underpost-cli/src/server/build/testing.js';
import { loadProductContexts } from './packages/underpost-cli/src/server/build/catalog.js';

const allureResultsDirectory = process.env[UNDERPOST_TESTING.allureResultsEnvKey];
const batchReport = process.env[UNDERPOST_TESTING.batchReportEnvKey];
const batchResults = process.env[UNDERPOST_TESTING.batchResultsEnvKey];
const footprint = testFootprintFactory(process.env[UNDERPOST_TESTING.footprintEnvKey]);
const coverageThreshold = coverageThresholdFactory(process.env);
const productContexts = await loadProductContexts();
const coverageInclude = coverageIncludeFactory(process.argv, productContexts);
const coverageReportDirectory = coverageReportKey(vitestProjectSelector(process.argv));

// The storage roots of a run: no test reads or writes the XDG directories of the operator.
const storageRoots = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-test-roots-'));
process.on('exit', () => fs.rmSync(storageRoots, { recursive: true, force: true }));
const storageEnv = {
  ...Object.fromEntries(
    ['XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME'].map((key) => [
      key,
      nodePath.join(storageRoots, key.toLowerCase()),
    ]),
  ),
  // The host configuration store of a run: a test and each child it starts read no store of the host.
  UNDERPOST_CONFIG_DIR: nodePath.join(storageRoots, 'host-config'),
  // On Linux, Playwright finds its installed browser through XDG_CACHE_HOME: a run uses the browser of the operator.
  ...(process.platform === 'linux' && {
    PLAYWRIGHT_BROWSERS_PATH:
      process.env.PLAYWRIGHT_BROWSERS_PATH ||
      nodePath.join(process.env.XDG_CACHE_HOME || nodePath.join(os.homedir(), '.cache'), 'ms-playwright'),
  }),
};

// Spread into every tier: a Vitest project inherits nothing from the root
// `test` block, and only `coverage` and `reporters` are read from it.
const projectDefaults = {
  env: storageEnv,
  // Mocha's `describe`/`it` and the hooks stay global, so the suites read the
  // same either side of the migration and carry no runner import.
  globals: true,
  environment: 'node',
  // A tier is only meaningful if its failures are attributable to it, and a
  // suite that reads `dd.routes` or binds a fixed port cannot share a worker
  // with another doing the same.
  fileParallelism: false,
  ...(allureResultsDirectory ? { setupFiles: ['allure-vitest/setup'] } : {}),
};

export default defineConfig({
  test: {
    ...footprint.vitest,
    reporters: [
      'default',
      ...(allureResultsDirectory ? [['allure-vitest/reporter', { resultsDir: allureResultsDirectory }]] : []),
      // A batch of `node bin test`: the runner merges every blob of the run at the end.
      ...(batchReport ? [['blob', { outputFile: batchReport }]] : []),
      // The failure report of the runner reads these results.
      ...(batchResults ? [['json', { outputFile: batchResults }]] : []),
    ],
    coverage: {
      provider: 'v8',
      reportsDirectory: UNDERPOST_TESTING.coverageDirectory,
      // `lcovonly` is what Coveralls ingests, `json` is what a merged multi-job
      // report is assembled from, `text` is what a local run reads, and `html` is
      // what a deploy publishes — under the selection's own directory, so the
      // report a deploy declares is the run it names and never the last run made.
      reporter: ['text', 'lcovonly', 'json', ['html', { subdir: coverageReportDirectory }]],
      // The directory holds one report per selection, so a run must not empty it; the
      // runner (`packages/underpost-cli/src/cli/test.js`) clears its own selection's report before it starts.
      clean: false,
      // Written even when the run fails: the coverage workflows upload the report
      // from a job the threshold step is meant to fail, and without it the badge
      // freezes at the last passing build instead of moving with the tree.
      reportOnFailure: true,
      // The tiers in the selection decide what is measured, so a partial run
      // reports the slice it drives and the whole run reports the whole of it —
      // rather than every module the CLI barrel drags into a worker on import.
      include: coverageInclude,
      // Only the suites themselves: an `include` whitelist already keeps
      // dependencies, bundles and generated assets out, and a directory pattern
      // here is not anchored to the root — `test/**` also excluded the API
      // surfaces named `test`, so the tier covering them reported nothing.
      exclude: ['**/*.{test,spec}.js'],
      // Absent unless the run opted in, so a single-tier run reports its slice
      // instead of failing against a number it never measured.
      ...(coverageThreshold === null ? {} : { thresholds: { lines: coverageThreshold } }),
      watermarks: coverageWatermarksFactory(coverageThreshold),
    },
    projects: testProjectsFactory(projectDefaults, productContexts, footprint),
  },
});
