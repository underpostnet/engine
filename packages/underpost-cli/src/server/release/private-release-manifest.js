/**
 * The private release manifest: the one immutable record of a private production release. A signed plan pins every
 * source (control plane, shared configuration, workload source and configuration, products), the toolchain, the
 * dependency inputs and the target; the signed manifest adds every image built from it. Each document is written
 * once and signed with an SSH key (`ssh-keygen -Y`, namespace `underpost-release`); a reader verifies the digest and
 * the signature against the allowed signers before it trusts a field. A change to any input makes a new release. It
 * holds identities only: never a secret value.
 * @module packages/underpost-cli/src/server/release/private-release-manifest.js
 * @namespace PrivateReleaseManifest
 */

import crypto from 'node:crypto';
import fs from 'fs-extra';
import nodePath from 'node:path';
import { parseRepositoryName } from '@underpostnet/runtime/repository';
import { runCommandSync } from '../runtime/process.js';
import { canonicalJson } from '../runtime/canonical-json.js';
import { lifecycleRoot } from './lifecycle.js';
import { PRIVATE_ROLES } from './source-policy.js';
import { BUILD_PROFILES, dependencyPolicyProblems } from './dependency-policy.js';
import { releaseContextProblems } from './release-context.js';

/**
 * The format of a new plan and manifest: version 2 adds the build node and the build resources of each image, version 3
 * the execution contexts.
 */
const PRIVATE_RELEASE_SCHEMA = 3;

/** The capability of a node that builds the images of a release for its coordinator. */
const BUILD_NODE_CAPABILITY = 'private-release-build';

/** The one layer cache of a build: local to the build node and keyed, never shared or imported. */
const BUILD_CACHE = 'verified-local';

/** The namespace of every release signature: a signature of another purpose never verifies here. */
const SIGNATURE_NAMESPACE = 'underpost-release';

const RELEASE_ID = /^rel-\d{8}T\d{9}Z-[0-9a-f]{6}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const IMAGE_DIGEST = /^sha256:[0-9a-f]{64}$/;

/** The source sections of a plan; `products` is a list. */
const SOURCE_SECTIONS = Object.freeze(['controlPlane', 'shared', 'workload', 'workloadConfig']);

/** The fields of a plan by schema version. A signed plan of an earlier version stays readable; it builds nothing. */
const V1_FIELDS = [
  'schemaVersion',
  'kind',
  'releaseId',
  'channel',
  'environment',
  'deployId',
  'createdAt',
  'actor',
  'controlHost',
  'sources',
  'dependencies',
  'components',
  'target',
  'previousGroup',
  'visibility',
  'digest',
];
const V2_FIELDS = [...V1_FIELDS, 'buildNode'];
const PLAN_FIELDS = Object.freeze({
  1: Object.freeze(V1_FIELDS),
  2: Object.freeze(V2_FIELDS),
  3: Object.freeze([...V2_FIELDS, 'executionContexts']),
});

/** The fields of a plan of its own schema version. */
const planFieldsOf = (plan) => PLAN_FIELDS[plan?.schemaVersion] ?? PLAN_FIELDS[PRIVATE_RELEASE_SCHEMA];

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

/**
 * The id of a new release: its creation time to the millisecond and a random suffix.
 * @param {Date} [now]
 * @returns {string}
 * @memberof PrivateReleaseManifest
 */
const releaseIdFactory = (now = new Date()) =>
  `rel-${now.toISOString().replace(/[-:.]/g, '')}-${crypto.randomBytes(3).toString('hex')}`;

/**
 * The digest of a plan or a manifest: its canonical JSON without the digest itself.
 * @param {object} document
 * @returns {string}
 * @memberof PrivateReleaseManifest
 */
const documentDigest = ({ digest, ...content }) => sha256(canonicalJson(content));

/** Every source of a plan, with the path of its section. */
const sourcesOfPlan = (plan) => [
  ...SOURCE_SECTIONS.map((section) => [section, plan.sources?.[section]]),
  ...(plan.sources?.products ?? []).map((product, index) => [`products[${index}]`, product]),
  ...(plan.sources?.sites ?? []).map((site, index) => [`sites[${index}]`, site]),
];

/**
 * A plan of a private release, with its digest. The caller resolves each value; the factory only shapes and seals it.
 * @param {object} params
 * @param {string} params.releaseId
 * @param {string} params.deployId
 * @param {string} params.actor
 * @param {string} params.controlHost
 * @param {object} params.sources - `controlPlane`, `shared`, `workload`, `workloadConfig` (each `repository`, `commit`,
 *   `tree`, with `transport` and `lineage` for the control plane), `products` (each also `name`) and, for an image
 *   that serves its routes, `sites` (each also `name`).
 * @param {object} params.dependencies - The build profile, the dependency policy, the toolchain and the digest of each
 *   lockfile.
 * @param {Array<object>} params.components - Each image the release builds: `component`, `repository`, `source` and
 *   its build `resources`.
 * @param {object} params.target - `namespace`, `workloadNodes` (they run the pods) and `nodes` (they take the images).
 * @param {string} params.previousGroup - The previous verified release group, '' for the first release.
 * @param {Array<object>} params.visibility - The live visibility of each repository when the plan was made.
 * @param {object} params.buildNode - The node that builds the images, how it was chosen and every candidate.
 * @param {object[]} params.executionContexts - The environments of its product host operations; [] when it has none.
 * @param {Date} [params.now]
 * @returns {object}
 * @memberof PrivateReleaseManifest
 */
const privateReleasePlanFactory = ({
  releaseId,
  deployId,
  actor,
  controlHost,
  sources,
  dependencies,
  components,
  target,
  previousGroup,
  visibility,
  buildNode,
  executionContexts,
  now = new Date(),
}) => {
  const plan = {
    schemaVersion: PRIVATE_RELEASE_SCHEMA,
    kind: 'plan',
    releaseId,
    channel: 'private',
    environment: 'production',
    deployId,
    createdAt: now.toISOString(),
    actor,
    controlHost,
    sources,
    dependencies,
    components,
    target,
    previousGroup,
    visibility,
    buildNode,
    executionContexts,
  };
  return { ...plan, digest: documentDigest(plan) };
};

const NODE_NAME = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;

/** The resources a plan gives one image build: whole numbers, CPUs above zero. */
const resourceProblems = (component, resources) => {
  const { memoryBytes, cpus, diskBytes, timeoutMs } = resources ?? {};
  const problems = [];
  for (const [name, value] of Object.entries({ memoryBytes, diskBytes, timeoutMs }))
    if (!Number.isInteger(value) || value < 1) problems.push(`${component}: no resources.${name}`);
  if (!(Number(cpus) > 0)) problems.push(`${component}: no resources.cpus`);
  return problems;
};

/**
 * What makes the build of a plan invalid: a build node that is not an eligible candidate it recorded, that another
 * node was asked for, an unknown capability, platform or cache, no operation catalog, or an image without resources.
 * @param {object} plan
 * @returns {string[]}
 * @memberof PrivateReleaseManifest
 */
const buildPlanProblems = ({ buildNode, components }) => {
  const problems = [];
  const { requested, selected, capability, platform, catalog, cache, candidates } = buildNode ?? {};
  if (typeof selected !== 'string' || !NODE_NAME.test(selected)) problems.push('buildNode: no selected node');
  if (requested !== 'auto' && requested !== selected)
    problems.push(`buildNode: ${requested} was asked, not ${selected}`);
  if (capability !== BUILD_NODE_CAPABILITY) problems.push(`buildNode: capability ${capability} is unknown`);
  if (!/^linux\/(amd64|arm64)$/.test(`${platform}`)) problems.push(`buildNode: platform ${platform} is unknown`);
  if (!SHA256.test(`${catalog}`)) problems.push('buildNode: no operation catalog digest');
  if (cache !== BUILD_CACHE) problems.push(`buildNode: cache ${cache} is not ${BUILD_CACHE}`);
  if (!(candidates ?? []).some(({ node, problems: refused }) => node === selected && !refused?.length))
    problems.push(`buildNode: ${selected} is no eligible candidate of the plan`);
  for (const { component, resources } of components ?? []) problems.push(...resourceProblems(component, resources));
  return problems;
};

/**
 * What makes a plan invalid: a missing field, an unknown schema, a public channel, a source that is not an exact
 * commit and tree of a private repository, an unknown build profile, an invalid dependency policy, a lockfile without
 * a digest, a build that {@link buildPlanProblems} refuses, an execution context that does not follow from the plan, or
 * a digest that does not match.
 * @param {object} plan
 * @returns {string[]} Empty when the plan is valid.
 * @memberof PrivateReleaseManifest
 */
const planProblems = (plan) => {
  if (!Object.hasOwn(PLAN_FIELDS, `${plan?.schemaVersion}`)) return [`schema ${plan?.schemaVersion} is unknown`];
  const missing = planFieldsOf(plan)
    .filter((field) => !(field in plan))
    .map((field) => `no ${field}`);
  if (missing.length) return missing;
  const problems = [];
  if (plan.schemaVersion >= 2) problems.push(...buildPlanProblems(plan));
  if (plan.schemaVersion >= 3) problems.push(...releaseContextProblems(plan));
  if (plan.kind !== 'plan') problems.push(`kind ${plan.kind} is no plan`);
  if (!RELEASE_ID.test(`${plan.releaseId}`)) problems.push(`release id ${plan.releaseId} is invalid`);
  if (plan.channel !== 'private') problems.push(`channel ${plan.channel} is not private`);
  if (plan.environment !== 'production') problems.push(`environment ${plan.environment} is not production`);
  for (const [section, source] of sourcesOfPlan(plan)) {
    if (!source) {
      problems.push(`no ${section} source`);
      continue;
    }
    let role = '';
    try {
      role = parseRepositoryName(`${source.repository}`).role ?? '';
    } catch {
      role = '';
    }
    // The name of a site repository gives no role: its recorded visibility says it is private.
    const listed = plan.visibility.some(({ repository }) => repository === source.repository);
    if (section.startsWith('sites[') ? !listed : !PRIVATE_ROLES.includes(role))
      problems.push(`${section}: ${source.repository} is no private repository`);
    if (!COMMIT.test(`${source.commit}`)) problems.push(`${section}: no exact commit`);
    if (!COMMIT.test(`${source.tree}`)) problems.push(`${section}: no exact tree`);
  }
  const controlPlane = plan.sources?.controlPlane;
  if (controlPlane && parseRepositoryName(`${controlPlane.repository}`).role !== 'control-plane-source')
    problems.push(`controlPlane: ${controlPlane.repository} is no control-plane source`);
  if (controlPlane && !['git', 'bundle'].includes(controlPlane.transport))
    problems.push(`controlPlane: transport ${controlPlane.transport} is unknown`);
  if (!BUILD_PROFILES.includes(plan.dependencies?.profile))
    problems.push(`build profile ${plan.dependencies?.profile} is not one of ${BUILD_PROFILES.join(', ')}`);
  problems.push(...dependencyPolicyProblems(plan.dependencies?.policy));
  for (const lockfile of plan.dependencies?.lockfiles ?? [])
    if (!SHA256.test(`${lockfile.sha256}`)) problems.push(`lockfile ${lockfile.path} has no sha256`);
  for (const entry of plan.visibility)
    if (entry.visibility !== 'private') problems.push(`${entry.repository} is ${entry.visibility}`);
  if (!plan.components.length) problems.push('no component');
  if (!plan.target?.nodes?.length) problems.push('no workload node');
  if (plan.digest !== documentDigest(plan)) problems.push('the plan does not match its digest');
  return problems;
};

/**
 * The manifest of a release: its plan, bound by digest, how it was built and every image built from it. Refuses a
 * plan with a problem, a build of another profile or policy, and an image without its digest, SBOM, provenance and
 * build context.
 * @param {{plan: object, images: Object<string, object>, build: object, now?: Date}} params - `images`: by component.
 *   `build`: the profile, the policy revision, the network, the egress log digest and the resolved dependencies.
 * @returns {object}
 * @memberof PrivateReleaseManifest
 */
const sealManifest = ({ plan, images, build, now = new Date() }) => {
  const problems = planProblems(plan);
  if (problems.length) throw new Error(`Plan ${plan?.releaseId} is invalid: ${problems.join('; ')}`);
  const { digest, kind, createdAt, ...fields } = plan;
  const manifest = {
    ...fields,
    kind: 'manifest',
    plannedAt: createdAt,
    sealedAt: now.toISOString(),
    planDigest: digest,
    build,
    images,
  };
  const sealed = { ...manifest, digest: documentDigest(manifest) };
  const found = manifestProblems(sealed, plan);
  if (found.length) throw new Error(`Manifest ${plan.releaseId} is invalid: ${found.join('; ')}`);
  return sealed;
};

/**
 * What makes a manifest invalid against its plan: a field that differs from the plan, a build of another profile or
 * policy or with no resolved dependencies, a component without an image, an image without its digest, platform,
 * context, archive, SBOM or provenance, or a digest that does not match.
 * @param {object} manifest
 * @param {object} plan - The signed plan it names.
 * @returns {string[]} Empty when the manifest is valid.
 * @memberof PrivateReleaseManifest
 */
const manifestProblems = (manifest, plan) => {
  const problems = [];
  if (manifest?.kind !== 'manifest') return [`kind ${manifest?.kind} is no manifest`];
  if (manifest.planDigest !== plan.digest) problems.push('the manifest names another plan');
  if (manifest.build?.profile !== plan.dependencies?.profile)
    problems.push('the manifest was built in another profile');
  if (manifest.build?.policy !== plan.dependencies?.policy?.revision)
    problems.push('the manifest was built under another dependency policy');
  if (manifest.build?.resolved?.releaseId !== plan.releaseId)
    problems.push('the manifest records no resolved dependencies');
  for (const field of planFieldsOf(plan).filter((name) => !['kind', 'createdAt', 'digest'].includes(name)))
    if (canonicalJson(manifest[field]) !== canonicalJson(plan[field])) problems.push(`${field} differs from the plan`);
  for (const { component } of plan.components) {
    const image = manifest.images?.[component];
    if (!image) {
      problems.push(`${component} has no image`);
      continue;
    }
    if (!IMAGE_DIGEST.test(`${image.digest}`)) problems.push(`${component}: no image digest`);
    if (!image.platform) problems.push(`${component}: no platform`);
    for (const field of ['context', 'archive', 'sbom', 'provenance'])
      if (!SHA256.test(`${image[field]?.sha256}`)) problems.push(`${component}: no ${field} sha256`);
    if (!Number.isInteger(image.archive?.size) || image.archive.size < 1)
      problems.push(`${component}: no archive size`);
  }
  if (manifest.digest !== documentDigest(manifest)) problems.push('the manifest does not match its digest');
  return problems;
};

/** The directory of a release in the lifecycle store. */
const releaseDirectory = (deployId, releaseId) => {
  if (!RELEASE_ID.test(`${releaseId}`)) throw new Error(`Invalid release id "${releaseId}"`);
  return nodePath.join(lifecycleRoot(), 'releases', deployId, 'production', releaseId);
};

/**
 * Writes a release file once: a release never changes a file it wrote.
 * @param {string} path
 * @param {string} content
 * @memberof PrivateReleaseManifest
 */
const writeOnce = (path, content) => {
  fs.mkdirpSync(nodePath.dirname(path), { mode: 0o700 });
  fs.writeFileSync(path, content, { flag: 'wx', mode: 0o600 });
};

/**
 * Signs a file with an SSH key: `<file>.sig`. With an agent, `key` is the public key.
 * @param {{file: string, key: string, namespace?: string, run?: Function}} params - `namespace`: the release namespace
 *   by default.
 * @returns {string} The signature path.
 * @memberof PrivateReleaseManifest
 */
const signReleaseFile = ({ file, key, namespace = SIGNATURE_NAMESPACE, run = runCommandSync }) => {
  if (fs.existsSync(`${file}.sig`)) throw new Error(`${file} is signed already`);
  run('ssh-keygen', ['-q', '-Y', 'sign', '-n', namespace, '-f', key, file], { disableLog: true });
  return `${file}.sig`;
};

/**
 * Verifies the SSH signature of a file against the allowed signers, and returns the principal that signed.
 * @param {{file: string, allowedSigners: string, namespace?: string, run?: Function}} params - `namespace`: the release
 *   namespace by default.
 * @returns {string}
 * @throws {Error} When the file has no signature, or no allowed signer made it.
 * @memberof PrivateReleaseManifest
 */
const verifyReleaseFile = ({ file, allowedSigners, namespace = SIGNATURE_NAMESPACE, run = runCommandSync }) => {
  const signature = `${file}.sig`;
  if (!fs.existsSync(signature)) throw new Error(`${nodePath.basename(file)} has no signature`);
  if (!fs.existsSync(allowedSigners)) throw new Error(`No allowed signers at ${allowedSigners}`);
  const found = run('ssh-keygen', ['-Y', 'find-principals', '-s', signature, '-f', allowedSigners], {
    disableLog: true,
    silentOnError: true,
  });
  const [principal] = `${found.stdout}`.split('\n').filter(Boolean);
  if (found.code !== 0 || !principal) throw new Error(`No allowed signer signed ${nodePath.basename(file)}`);
  const verified = run(
    'ssh-keygen',
    ['-Y', 'verify', '-f', allowedSigners, '-I', principal, '-n', namespace, '-s', signature],
    { disableLog: true, silentOnError: true, input: fs.readFileSync(file) },
  );
  if (verified.code !== 0) throw new Error(`The signature of ${nodePath.basename(file)} does not verify`);
  return principal;
};

/**
 * Reads a signed release document: it refuses a document whose digest, signature or content does not hold.
 * @param {{file: string, allowedSigners: string, problems: (document: object) => string[], run?: Function}} params
 * @returns {{document: object, signer: string}}
 * @memberof PrivateReleaseManifest
 */
const readSignedDocument = ({ file, allowedSigners, problems, run }) => {
  const signer = verifyReleaseFile({ file, allowedSigners, run });
  const document = fs.readJsonSync(file);
  const found = problems(document);
  if (found.length) throw new Error(`${nodePath.basename(file)} is invalid: ${found.join('; ')}`);
  return { document, signer };
};

export {
  BUILD_CACHE,
  BUILD_NODE_CAPABILITY,
  PLAN_FIELDS,
  PRIVATE_RELEASE_SCHEMA,
  RELEASE_ID,
  SIGNATURE_NAMESPACE,
  documentDigest,
  manifestProblems,
  planProblems,
  privateReleasePlanFactory,
  readSignedDocument,
  releaseDirectory,
  releaseIdFactory,
  sealManifest,
  signReleaseFile,
  sourcesOfPlan,
  verifyReleaseFile,
  writeOnce,
};
