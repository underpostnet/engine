/**
 * The release manifest: the one record of a package set. It binds the engine source, each package version and tarball
 * digest, the template, the image digests and the configuration digests of a run, the toolchain, and the result of
 * each compatibility check. Image and deployment records name it by its digest.
 * @module packages/underpost-cli/src/server/release/release-manifest.js
 * @namespace ReleaseManifest
 */

/** The format of a release manifest. */
const RELEASE_MANIFEST_SCHEMA = 1;

/** The fields every release manifest has. */
const RELEASE_MANIFEST_FIELDS = Object.freeze([
  'schemaVersion',
  'planId',
  'runId',
  'channel',
  'environment',
  'registry',
  'source',
  'packages',
  'template',
  'images',
  'configuration',
  'toolchain',
  'compatibility',
  'complete',
  'missing',
]);

const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/;

const parts = (version) => {
  const match = VERSION.exec(`${version}`);
  return match ? match.slice(1, 4).map(Number) : null;
};

const compare = (a, b) => a.reduce((order, value, index) => order || Math.sign(value - b[index]), 0);

/**
 * Whether a version satisfies a range: `x.y.z`, `=x.y.z`, `^x.y.z`, `~x.y.z` or `>=x.y.z`. Any other range fails
 * closed.
 * @param {string} version
 * @param {string} range
 * @returns {boolean}
 * @memberof ReleaseManifest
 */
const satisfiesRange = (version, range) => {
  const have = parts(version);
  const match = /^(\^|~|>=|=)?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(`${range}`.trim());
  if (!have || !match) return false;
  const want = parts(match[2]);
  const [operator = '='] = [match[1]];
  if (operator === '=') return compare(have, want) === 0 && `${version}` === match[2];
  if (compare(have, want) < 0) return false;
  if (operator === '>=') return true;
  if (operator === '~') return have[0] === want[0] && have[1] === want[1];
  // Caret: the first non-zero part stays.
  if (want[0] > 0) return have[0] === want[0];
  if (want[1] > 0) return have[0] === 0 && have[1] === want[1];
  return have[0] === 0 && have[1] === 0 && have[2] === want[2];
};

/**
 * The compatibility checks of a package set: each dependency and peer dependency of a set member on another member,
 * and the runtime and Builder ranges of the template, against the versions of the set.
 * @param {{packages: Record<string, {version: string, dependencies?: object, peerDependencies?: object}>,
 *   template?: {runtime?: string, builder?: string}|null}} params
 * @returns {Array<{from: string, to: string, range: string, version: string, ok: boolean}>}
 * @memberof ReleaseManifest
 */
const compatibilityChecks = ({ packages, template = null }) => {
  const versions = Object.fromEntries(Object.entries(packages).map(([name, { version }]) => [name, version]));
  const checks = [];
  for (const [from, entry] of Object.entries(packages))
    for (const [to, range] of Object.entries({ ...entry.dependencies, ...entry.peerDependencies }))
      if (versions[to] !== undefined)
        checks.push({ from, to, range, version: versions[to], ok: satisfiesRange(versions[to], range) });
  for (const [to, range] of [
    ['@underpostnet/runtime', template?.runtime],
    ['@underpostnet/pwa-builder', template?.builder],
  ])
    if (template && range && versions[to] !== undefined)
      checks.push({ from: 'template', to, range, version: versions[to], ok: satisfiesRange(versions[to], range) });
  return checks.sort((a, b) => `${a.from}>${a.to}`.localeCompare(`${b.from}>${b.to}`));
};

/**
 * The release manifest of a run. It is complete only when every package, the template and its lockfile, and every
 * image of the plan have a digest, and every compatibility check holds: a partial manifest is never a release.
 * @param {object} params
 * @param {object} params.plan - The lifecycle plan.
 * @param {string} params.runId
 * @param {Record<string, object>} params.packages - Each package: version, integrity, shasum, files, engines,
 *   dependencies and peer dependencies on the set.
 * @param {?object} params.template - Version, project schema, digest, ranges and lockfile; null when not built.
 * @param {Record<string, {name: string, digest: string}>} params.images - By deploy id.
 * @param {Record<string, {sha256: string}>} params.configuration - By deploy id.
 * @param {{node: string, npm: string}} params.toolchain
 * @returns {object}
 * @memberof ReleaseManifest
 */
const releaseManifestFactory = ({ plan, runId, packages, template, images, configuration, toolchain }) => {
  const checks = compatibilityChecks({ packages, template });
  const missing = [
    ...plan.packages.filter(({ name }) => !packages[name]?.integrity).map(({ name }) => `package ${name}`),
    ...(template?.digest ? [] : ['template']),
    ...(template?.digest && !template.lockfile ? ['template lockfile'] : []),
    ...plan.deploys.filter(({ deployId }) => !images[deployId]?.digest).map(({ deployId }) => `image ${deployId}`),
    ...checks
      .filter(({ ok }) => !ok)
      .map(({ from, to, range, version }) => `${from} needs ${to} ${range}, set has ${version}`),
  ];
  return {
    schemaVersion: RELEASE_MANIFEST_SCHEMA,
    planId: plan.planId,
    runId,
    channel: plan.channel,
    environment: plan.environment,
    registry: plan.registry,
    source: {
      repository: plan.source.canonical.repository,
      commit: plan.source.canonical.revision,
      identity: plan.source.identity,
      tree: plan.source.tree,
    },
    packages,
    template,
    images,
    configuration,
    toolchain,
    compatibility: checks,
    complete: missing.length === 0 && plan.source.identity === 'exact-commit',
    missing: plan.source.identity === 'exact-commit' ? missing : ['an exact source commit', ...missing],
  };
};

/**
 * The problems of a release manifest: a missing field, an unknown schema, a package without a version or a digest,
 * a failed compatibility check, or a complete manifest with something missing.
 * @param {object} manifest
 * @returns {string[]} Empty when the manifest is valid.
 * @memberof ReleaseManifest
 */
const releaseManifestProblems = (manifest) => {
  const problems = RELEASE_MANIFEST_FIELDS.filter((field) => !(field in (manifest ?? {}))).map(
    (field) => `no ${field}`,
  );
  if (problems.length > 0) return problems;
  if (manifest.schemaVersion !== RELEASE_MANIFEST_SCHEMA) problems.push(`schema ${manifest.schemaVersion} is unknown`);
  for (const [name, entry] of Object.entries(manifest.packages)) {
    if (!parts(entry.version)) problems.push(`${name}: "${entry.version}" is not a version`);
    if (!/^sha512-[A-Za-z0-9+/]+=*$/.test(`${entry.integrity}`)) problems.push(`${name}: no sha512 integrity`);
  }
  for (const [deployId, image] of Object.entries(manifest.images))
    if (!/^sha256:[0-9a-f]{64}$/.test(`${image.digest}`)) problems.push(`${deployId}: no image digest`);
  if (manifest.template && !/^sha256:[0-9a-f]{64}$/.test(`${manifest.template.digest}`))
    problems.push('template: no sha256 digest');
  if (manifest.template?.lockfile && !/^[0-9a-f]{64}$/.test(`${manifest.template.lockfile.sha256}`))
    problems.push('template: the lockfile has no sha256 digest');
  const recomputed = compatibilityChecks({ packages: manifest.packages, template: manifest.template });
  for (const { from, to, range, version } of recomputed.filter(({ ok }) => !ok))
    problems.push(`${from} needs ${to} ${range}, set has ${version}`);
  if (manifest.complete && manifest.missing.length > 0) problems.push('complete, with something missing');
  return problems;
};

export {
  RELEASE_MANIFEST_FIELDS,
  RELEASE_MANIFEST_SCHEMA,
  compatibilityChecks,
  releaseManifestFactory,
  releaseManifestProblems,
  satisfiesRange,
};
