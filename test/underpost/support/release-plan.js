'use strict';

/**
 * The build sections of a test plan: the build node one eligible candidate gives, and the catalog resources of an image.
 * @module test/underpost/support/release-plan.js
 */

import { buildResourcesOf } from '../../../packages/underpost-runtime/src/catalog.js';

/** The operation catalog the build node of a test plan holds. */
const BUILD_CATALOG = 'e'.repeat(64);

/** The build resources of an image that declares none. */
const RESOURCES = Object.freeze(buildResourcesOf());

/**
 * The `buildNode` section of a plan that builds on `node`.
 * @param {string} [node]
 * @param {object} [overrides]
 * @returns {object}
 */
const buildNodeOf = (node = 'control', overrides = {}) => ({
  requested: 'auto',
  selected: node,
  capability: 'private-release-build',
  platform: `linux/${{ x64: 'amd64', arm64: 'arm64' }[process.arch] ?? process.arch}`,
  catalog: BUILD_CATALOG,
  cache: 'verified-local',
  candidates: [{ node, role: 'control', problems: [] }],
  ...overrides,
});

export { BUILD_CATALOG, RESOURCES, buildNodeOf };
