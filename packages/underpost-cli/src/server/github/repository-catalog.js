/**
 * The repository catalog: the desired state of the GitHub repositories of the ecosystem, its validation against the
 * naming resolver, and its reconciliation with the observed repositories of each owner and with the repository
 * references of a checkout. Every GitHub call here is a read: nothing creates, renames or changes a repository.
 * @module packages/underpost-cli/src/server/github/repository-catalog.js
 * @namespace RepositoryCatalog
 */

import fs from 'fs-extra';
import nodePath from 'node:path';
import { REPOSITORY_ROLES, parseRepositoryName } from '@underpostnet/runtime/repository';
import { gitOutput } from '@underpostnet/runtime/git';
import { githubRequest, repositoryMetadata } from './github-client.js';

/** The format of the desired catalog. */
const CATALOG_SCHEMA_VERSION = 2;

/** The values of each enumerated field of a record. */
const CATALOG_ENUMS = Object.freeze({
  visibility: ['public', 'private', 'internal'],
  channel: ['public', 'private', null],
  status: ['active', 'planned', 'rename-pending', 'deferred'],
  creationPolicy: ['existing', 'automation', 'manual', 'rename'],
  pushPolicy: ['canonical', 'projection', 'ci-build', 'mirror-sync', 'operator', 'operator-approved', 'none'],
  packagePublicationPolicy: ['none', 'canonical-publisher'],
});

const REQUIRED_FIELDS = Object.freeze([
  'owner',
  'name',
  'visibility',
  'role',
  'product',
  'workloadId',
  'channel',
  'canonicalSource',
  'mirrorOf',
  'creationPolicy',
  'pushPolicy',
  'packagePublicationPolicy',
  'deployConsumers',
  'status',
]);
const OPTIONAL_FIELDS = Object.freeze(['publishes', 'renamedFrom', 'requiredEnvironments', 'notes']);

/** The roles whose name gives no role: the catalog declares it. */
const DECLARED_ROLES = Object.freeze(['product-projection', 'deployment-product', 'package-projection']);

/** The roles of a source a deploy or a build reads: an active one with no consumer is reported. */
const CONSUMED_ROLES = Object.freeze([
  'workload-source',
  'private-source-channel',
  'workload-config',
  'deployment-product',
]);

/** The kinds of an `owner/name` that is no GitHub repository. */
const NON_REPOSITORY_KINDS = Object.freeze(['docker-image', 'object-store-prefix', 'npm-subpath']);

/** Actions secret names that can change a package registry. */
const PUBLISHING_SECRET = /^(NPM_TOKEN|NODE_AUTH_TOKEN|SOCKET_[A-Z_]+)$/;

/** A token or a credential-bearing URL. */
const CREDENTIAL = /https?:\/\/[^\s/@"]+@|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/;

const slugOf = ({ owner, name }) => `${owner}/${name}`;

/**
 * Reads a desired catalog file.
 * @param {string} file
 * @returns {object}
 * @throws {Error} When the file is missing or is no JSON.
 * @memberof RepositoryCatalog
 */
const readRepositoryCatalog = (file) => {
  if (!file) throw Object.assign(new Error('Give the desired catalog with --catalog <file>'), { expected: true });
  const path = nodePath.resolve(file);
  if (!fs.existsSync(path)) throw Object.assign(new Error(`No repository catalog at ${path}`), { expected: true });
  const text = fs.readFileSync(path, 'utf8');
  return Object.assign(JSON.parse(text), { [Symbol.for('text')]: text });
};

/**
 * The problems of a desired catalog: its format, each record against the enumerations and the naming resolver, the
 * creation, publication and mirror policies, and credentials anywhere in it. The first owner is the canonical one: only
 * its repositories publish packages.
 * @param {object} catalog - A {@link readRepositoryCatalog} output.
 * @returns {string[]} Empty when the catalog is valid.
 * @memberof RepositoryCatalog
 */
const catalogProblems = (catalog) => {
  const problems = [];
  if (catalog.schemaVersion !== CATALOG_SCHEMA_VERSION)
    problems.push(`schemaVersion ${catalog.schemaVersion} is not ${CATALOG_SCHEMA_VERSION}`);
  if (CREDENTIAL.test(catalog[Symbol.for('text')] ?? JSON.stringify(catalog)))
    problems.push('the catalog holds a credential or a credential-bearing URL');
  const owners = catalog.owners ?? [];
  const records = catalog.repositories ?? [];
  const bySlug = new Map();
  for (const record of records) {
    const slug = slugOf(record);
    const problem = (text) => problems.push(`${slug}: ${text}`);
    if (bySlug.has(slug)) problem('is listed twice');
    bySlug.set(slug, record);
    for (const field of REQUIRED_FIELDS) if (!Object.hasOwn(record, field)) problem(`has no ${field}`);
    for (const field of Object.keys(record))
      if (!REQUIRED_FIELDS.includes(field) && !OPTIONAL_FIELDS.includes(field))
        problem(`has an unknown field ${field}`);
    for (const [field, values] of Object.entries(CATALOG_ENUMS))
      if (Object.hasOwn(record, field) && !values.includes(record[field]))
        problem(`${field} "${record[field]}" is not one of ${values.join(', ')}`);
    if (!owners.includes(record.owner)) problem(`owner ${record.owner} is not a catalog owner`);
    if (!Object.hasOwn(REPOSITORY_ROLES, record.role)) problem(`role "${record.role}" is unknown`);
    if (!Array.isArray(record.deployConsumers)) problem('deployConsumers is not a list');
  }
  for (const record of records) {
    const slug = slugOf(record);
    const problem = (text) => problems.push(`${slug}: ${text}`);
    let parsed;
    try {
      parsed = parseRepositoryName(record.name);
    } catch (error) {
      problem(error.message);
      continue;
    }
    if (record.role === 'organization-mirror') {
      const source = bySlug.get(record.mirrorOf);
      if (!source) problem(`mirrors ${record.mirrorOf}, which the catalog does not list`);
      else if (source.name !== record.name || source.owner === record.owner)
        problem('a mirror keeps the name of its source under another owner');
      if ((record.publishes ?? []).some((name) => !name.startsWith(`@${record.owner}/`)))
        problem(`a mirror publishes the scope @${record.owner} only`);
      if (record.pushPolicy !== 'mirror-sync') problem('a mirror is written by the mirror sync only');
    } else {
      if (record.mirrorOf !== null) problem('only an organization-mirror names mirrorOf');
      if (parsed.role && parsed.role !== record.role) problem(`its name is a ${parsed.role} name, not ${record.role}`);
      if (!parsed.role && !DECLARED_ROLES.includes(record.role))
        problem(`a ${record.role} repository has an engine-family or -private name`);
      if (Object.hasOwn(parsed, 'id')) {
        const workloadId = parsed.id ? `dd-${parsed.id}` : null;
        if (record.workloadId !== workloadId)
          problem(`workloadId is ${record.workloadId}, its name gives ${workloadId}`);
      }
      if (parsed.channel === 'private' && record.channel !== 'private')
        problem('a -private name is the private channel');
    }
    if (
      ['workload-source', 'product-projection', 'deployment-product'].includes(record.role) &&
      record.channel !== 'public'
    )
      problem(`a ${record.role} repository is the public channel`);
    if (record.role === 'workload-config' && record.channel !== null) problem('configuration has no source channel');
    if (record.canonicalSource !== null && !bySlug.has(record.canonicalSource))
      problem(`canonicalSource ${record.canonicalSource} is not in the catalog`);
    if (record.visibility !== 'public' && record.creationPolicy === 'automation')
      problem('only a public repository may be created by automation');
    if (record.creationPolicy === 'rename' && !record.renamedFrom) problem('a rename destination names renamedFrom');
    if (record.renamedFrom && record.creationPolicy !== 'rename') problem('renamedFrom needs creationPolicy rename');
    if (record.status === 'planned' && !['automation', 'manual'].includes(record.creationPolicy))
      problem('a planned repository is created by automation or by the operator');
    if (record.status === 'rename-pending' && record.creationPolicy !== 'rename')
      problem('a rename-pending repository has creationPolicy rename');
    if (record.packagePublicationPolicy === 'canonical-publisher') {
      if (record.owner !== owners[0] && record.role !== 'organization-mirror')
        problem(`only a repository of ${owners[0]} or a mirror publishes packages`);
      if (!record.publishes?.length) problem('a publisher names the packages it publishes');
    } else if (record.publishes?.length) problem('publishes needs packagePublicationPolicy canonical-publisher');
  }
  const publishers = new Map();
  for (const record of records)
    for (const name of record.publishes ?? []) publishers.set(name, [...(publishers.get(name) ?? []), slugOf(record)]);
  for (const [name, slugs] of publishers)
    if (slugs.length > 1) problems.push(`${name}: one canonical publisher, not ${slugs.join(' and ')}`);
  for (const { name, kind } of catalog.nonRepositoryReferences ?? []) {
    if (!NON_REPOSITORY_KINDS.includes(kind))
      problems.push(`${name}: kind "${kind}" is not one of ${NON_REPOSITORY_KINDS.join(', ')}`);
    if (bySlug.has(name)) problems.push(`${name}: is a managed repository, not a ${kind}`);
  }
  const listed = [...(catalog.historical ?? []), ...(catalog.unmanaged ?? [])];
  for (const slug of listed) {
    if (bySlug.has(slug)) problems.push(`${slug}: is both managed and historical or unmanaged`);
    if (listed.indexOf(slug) !== listed.lastIndexOf(slug)) problems.push(`${slug}: is listed twice`);
  }
  return [...new Set(problems)];
};

/** The repository slugs a text names, with the line of each. */
const SLUG_PATTERNS = Object.freeze([
  /github\.com[/:](underpostnet|underpost)\/([A-Za-z0-9._-]+?)(?:\.git)?(?=$|[/\s"'`),;#?\]]|[.:](?:\s|$))/g,
  /(?<![\w/.@-])(underpostnet|underpost)\/([A-Za-z0-9._-]+?)(?:\.git)?(?=$|[\s"'`),;#?\]]|[.:](?:\s|$))/g,
]);
const REPOSITORY_NAME = /^[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*$/;

/** Tracked files whose repository names are history or fixtures, never a live reference. */
const UNSCANNED = [
  /(^|\/)test\//,
  /(^|\/)package-lock\.json$/,
  /^CHANGELOG\.md$/,
  /\/docs\/underpost\/(lab-notes|engineering-journal|adr)\//,
  /\.(png|jpe?g|gif|webp|ico|svg|woff2?|ttf|gz|tgz|zip|wav|mp3|ogg|pdf)$/,
];

/**
 * Every `owner/name` reference of the tracked files of a checkout, for the two owners of the ecosystem. A name with a
 * placeholder, an npm scope, an image tag or a path is no repository reference.
 * @param {string} root - A Git checkout.
 * @returns {Array<{file: string, line: number, repository: string, guard: boolean, publishing?: boolean}>} `guard`
 *   marks a `github.repository == '<slug>'` condition; `publishing` marks a workflow that runs `npm publish`.
 * @memberof RepositoryCatalog
 */
const repositoryReferences = (root) => {
  const references = [];
  const files = gitOutput(['ls-files', '-z'], { cwd: root }).split('\0').filter(Boolean);
  for (const file of files) {
    if (UNSCANNED.some((pattern) => pattern.test(file))) continue;
    const path = nodePath.join(root, file);
    if (!fs.statSync(path, { throwIfNoEntry: false })?.isFile()) continue;
    const content = fs.readFileSync(path, 'utf8');
    const publishing = file.startsWith('.github/workflows/') && /\bnpm publish\b/.test(content);
    const lines = content.split('\n');
    lines.forEach((text, index) => {
      const seen = new Set();
      for (const pattern of SLUG_PATTERNS)
        for (const [, owner, name] of text.matchAll(pattern)) {
          if (!REPOSITORY_NAME.test(name) || seen.has(`${owner}/${name}`)) continue;
          seen.add(`${owner}/${name}`);
          references.push({
            file,
            line: index + 1,
            repository: `${owner}/${name}`,
            guard: text.includes(`github.repository == '${owner}/${name}'`),
            ...(publishing ? { publishing: true } : {}),
          });
        }
    });
  }
  return references;
};

/**
 * The reconciliation of the desired catalog with the observed state: what is missing, unexpected, of another
 * visibility or archived; each rename and the name it waits for; each mirror without its source; each source no
 * deploy reads; each workflow guard and reference to a repository the catalog does not list; every private repository
 * as existing, rename destination or missing; and the public creation plan. Settings, when observed, add mirror
 * publishing secrets, missing environments and mirror drift. A pending rename is a plan, not a problem.
 * @param {object} params
 * @param {object} params.catalog - A valid desired catalog.
 * @param {object[]} params.observed - `ownerRepositories` outputs, one per catalog owner.
 * @param {object[]} [params.references] - {@link repositoryReferences} output.
 * @param {object} [params.settings] - {@link observedSettings} output.
 * @returns {object}
 * @memberof RepositoryCatalog
 */
const reconcileRepositories = ({ catalog, observed, references = [], settings = null }) => {
  const records = catalog.repositories;
  const desired = new Map(records.map((record) => [slugOf(record), record]));
  const present = new Map(observed.flatMap(({ repositories }) => repositories.map((r) => [r.repository, r])));
  const renamedFrom = new Map(records.filter((r) => r.renamedFrom).map((r) => [r.renamedFrom, slugOf(r)]));
  const unmanaged = new Set([...(catalog.historical ?? []), ...(catalog.unmanaged ?? [])]);
  const known = new Set([...desired.keys(), ...renamedFrom.keys(), ...unmanaged]);
  const expectPresent = (record) => record.status === 'active';
  const nonRepositories = new Set((catalog.nonRepositoryReferences ?? []).map(({ name }) => name));

  const renames = records
    .filter((record) => record.renamedFrom)
    .map((record) => {
      const to = slugOf(record);
      const from = record.renamedFrom;
      const state = present.has(from) ? (present.has(to) ? 'blocked' : 'pending') : present.has(to) ? 'done' : 'lost';
      return { from, to, state };
    });
  const collisions = renames
    .filter(({ to }) => renamedFrom.has(to) && present.has(to))
    .map(({ from, to }) => ({ repository: to, heldBy: renamedFrom.get(to), waitingFor: from }));

  const report = {
    observedAt: observed.map(({ observedAt }) => observedAt).sort()[0] ?? null,
    owners: observed.map(({ owner, ownerType, credential, listed, reported, pages, complete }) => ({
      owner,
      ownerType,
      principal: credential?.login ?? null,
      listed,
      reported,
      pages,
      complete,
    })),
    missing: records
      .filter((record) => expectPresent(record) && !present.has(slugOf(record)))
      .map((record) => slugOf(record)),
    unexpected: [...present.keys()].filter((slug) => !known.has(slug)),
    visibility: records
      .filter((record) => present.has(slugOf(record)) && present.get(slugOf(record)).visibility !== record.visibility)
      .map((record) => ({
        repository: slugOf(record),
        desired: record.visibility,
        observed: present.get(slugOf(record)).visibility,
      })),
    archived: records
      .filter((record) => record.status === 'active' && present.get(slugOf(record))?.archived)
      .map((record) => slugOf(record)),
    defaultBranch: records
      .filter((record) => present.has(slugOf(record)) && !present.get(slugOf(record)).defaultBranch)
      .map((record) => slugOf(record)),
    renames,
    collisions,
    mirrors: records
      .filter((record) => record.role === 'organization-mirror')
      .map((record) => ({
        mirror: slugOf(record),
        source: record.mirrorOf,
        state: !present.has(record.mirrorOf) ? 'no-source' : !present.has(slugOf(record)) ? 'no-mirror' : 'present',
      })),
    unconsumed: records
      .filter(
        (record) =>
          record.status === 'active' && CONSUMED_ROLES.includes(record.role) && record.deployConsumers.length === 0,
      )
      .map((record) => slugOf(record)),
    workflowGuards: references
      .filter(({ guard, repository }) => guard && (!known.has(repository) || !present.has(repository)))
      .map(({ file, line, repository }) => ({
        file,
        line,
        repository,
        state: known.has(repository) ? 'absent' : 'unregistered',
      })),
    references: references
      .filter(({ guard, repository }) => !guard && !known.has(repository) && !nonRepositories.has(repository))
      .map(({ file, line, repository }) => ({ file, line, repository })),
    privateRepositories: records
      .filter((record) => record.visibility !== 'public')
      .map((record) => ({
        repository: slugOf(record),
        kind:
          record.creationPolicy === 'rename'
            ? 'rename-destination'
            : present.has(slugOf(record))
              ? 'existing'
              : 'missing',
        ...(record.renamedFrom ? { renamedFrom: record.renamedFrom } : {}),
        status: record.status,
      })),
    publication: references
      .filter(({ guard, publishing, repository }) => guard && publishing)
      .filter(({ repository }) => desired.get(repository)?.packagePublicationPolicy !== 'canonical-publisher')
      .map(({ file, line, repository }) => ({ file, line, repository })),
    historical: (catalog.historical ?? []).map((slug) => ({
      repository: slug,
      observed: present.has(slug),
      archived: present.get(slug)?.archived ?? false,
    })),
    publicCreation: publicCreationPlan({ catalog, observed }),
    settings,
  };
  report.problems =
    report.missing.length +
    report.unexpected.length +
    report.visibility.length +
    report.archived.length +
    report.renames.filter(({ state }) => state === 'lost').length +
    report.mirrors.filter(({ mirror, state }) => state !== 'present' && desired.get(mirror).status === 'active')
      .length +
    report.workflowGuards.length +
    report.references.length +
    report.publication.length +
    report.owners.filter(({ complete }) => !complete).length +
    (settings?.problems ?? 0);
  return report;
};

/**
 * The public repositories automation may create: allowlisted in the catalog (public, `creationPolicy` automation,
 * status planned), absent from the observed state, and for a mirror, with its source present. A plan only; a private
 * repository is never in it.
 * @param {{catalog: object, observed: object[]}} params
 * @returns {Array<{repository: string, owner: string, name: string, role: string, canonicalSource: string|null}>}
 * @memberof RepositoryCatalog
 */
const publicCreationPlan = ({ catalog, observed }) => {
  const present = new Set(observed.flatMap(({ repositories }) => repositories.map(({ repository }) => repository)));
  return catalog.repositories
    .filter(
      (record) =>
        record.visibility === 'public' &&
        record.creationPolicy === 'automation' &&
        record.status === 'planned' &&
        !present.has(slugOf(record)) &&
        (!record.mirrorOf || present.has(record.mirrorOf)),
    )
    .map(({ owner, name, role, canonicalSource }) => ({
      repository: `${owner}/${name}`,
      owner,
      name,
      role,
      canonicalSource,
    }));
};

/** A read that a missing permission or repository answers with a reason, not an error. */
const readOrReason = async (route, token) => {
  try {
    return { data: (await githubRequest('GET', route, { token })).data };
  } catch (error) {
    if (['forbidden', 'not-found'].includes(error.reason)) return { reason: error.reason };
    throw error;
  }
};

/**
 * The settings the reconciliation reads per repository, names only: the publishing secrets of each mirror that
 * publishes no package, the environments each record requires, and the default-branch head of each mirror and its source.
 * @param {{catalog: object, observed: object[], token?: string}} params
 * @returns {Promise<{mirrorSecrets: object[], environments: object[], mirrorDrift: object[], problems: number}>}
 * @memberof RepositoryCatalog
 */
const observedSettings = async ({ catalog, observed, token }) => {
  const present = new Map(observed.flatMap(({ repositories }) => repositories.map((r) => [r.repository, r])));
  const head = async (slug) => {
    const branch = present.get(slug)?.defaultBranch;
    if (!branch) return null;
    const { data } = await readOrReason(`/repos/${slug}/commits/${encodeURIComponent(branch)}`, token);
    return data?.sha ?? null;
  };
  const mirrorSecrets = [];
  const mirrorDrift = [];
  const environments = [];
  for (const record of catalog.repositories) {
    const slug = slugOf(record);
    if (!present.has(slug)) continue;
    if (record.role === 'organization-mirror') {
      if (record.packagePublicationPolicy === 'none') {
        const { data, reason } = await readOrReason(`/repos/${slug}/actions/secrets`, token);
        const names = (data?.secrets ?? []).map(({ name }) => name).filter((name) => PUBLISHING_SECRET.test(name));
        mirrorSecrets.push({ repository: slug, publishing: names, ...(reason ? { unreadable: reason } : {}) });
      }
      const [mirror, source] = await Promise.all([head(slug), head(record.mirrorOf)]);
      mirrorDrift.push({
        mirror: slug,
        source: record.mirrorOf,
        mirrorHead: mirror,
        sourceHead: source,
        equal: mirror === source,
      });
    }
    if (record.requiredEnvironments?.length) {
      const { data, reason } = await readOrReason(`/repos/${slug}/environments`, token);
      const names = new Set((data?.environments ?? []).map(({ name }) => name));
      const missing = record.requiredEnvironments.filter((name) => !names.has(name));
      if (missing.length || reason)
        environments.push({ repository: slug, missing, ...(reason ? { unreadable: reason } : {}) });
    }
  }
  return {
    mirrorSecrets,
    environments,
    mirrorDrift,
    problems:
      mirrorSecrets.filter(({ publishing }) => publishing.length).length +
      environments.length +
      mirrorDrift.filter(({ equal }) => !equal).length,
  };
};

/**
 * Refuses a repository that is not an existing, private, unarchived one that answers under exactly its name. A read:
 * the operator alone creates, renames, archives or changes the visibility of a private repository.
 * @param {object} params
 * @param {string} params.slug - `owner/name`.
 * @param {(slug: string) => Promise<{repository: string, visibility: string, archived: boolean, defaultBranch: string}>}
 *   [params.metadata]
 * @returns {Promise<{repository: string, visibility: string, archived: boolean, defaultBranch: string}>}
 * @memberof RepositoryCatalog
 */
const assertPrivateRepository = async ({ slug, metadata = repositoryMetadata }) => {
  let live;
  try {
    live = await metadata(slug);
  } catch (error) {
    throw new Error(
      `${slug} is not reachable (${error.message}): the operator creates private repositories, and the token of this operation must read them (release-read for a private release, source-write for a publication)`,
    );
  }
  if (`${live.repository}`.toLowerCase() !== `${slug}`.toLowerCase())
    throw new Error(`${slug} answers as ${live.repository}: the operator manages repository names`);
  if (live.visibility !== 'private' || live.archived)
    throw new Error(
      `${slug} is ${live.archived ? 'archived' : live.visibility}: the private channel uses private repositories only`,
    );
  return live;
};

/**
 * Refuses a private-channel repository (a publication destination or a release source) whose name does not give its
 * role, or that {@link assertPrivateRepository} refuses.
 * @param {{slug: string, role: string, metadata?: Function}} params - `role`: the role the publication writes, e.g.
 *   `workload-config`.
 * @returns {Promise<{repository: string, visibility: string, archived: boolean, defaultBranch: string}>}
 * @memberof RepositoryCatalog
 */
const assertPrivateDestination = async ({ slug, role, metadata }) => {
  const [owner, name] = `${slug}`.split('/');
  if (!owner || !name || parseRepositoryName(name).role !== role)
    throw new Error(`${slug} is not a ${role} repository`);
  return assertPrivateRepository({ slug, metadata });
};

export {
  CATALOG_ENUMS,
  assertPrivateDestination,
  assertPrivateRepository,
  CATALOG_SCHEMA_VERSION,
  catalogProblems,
  observedSettings,
  publicCreationPlan,
  readRepositoryCatalog,
  reconcileRepositories,
  repositoryReferences,
};
