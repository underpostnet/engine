/**
 * The `underpost github` commands: workflow dispatch, repository metadata, owner repository listings, the repository
 * catalog ({@link module:packages/underpost-cli/src/server/github/repository-catalog.js}) and the pull request checks
 * of the development lifecycle, delegated to the GitHub client
 * ({@link module:packages/underpost-cli/src/server/github/github-client.js}) and the lifecycle
 * ({@link module:packages/underpost-cli/src/server/github/development-lifecycle.js}).
 * @module packages/underpost-cli/src/cli/github.js
 * @namespace UnderpostGithub
 */

import fs from 'fs-extra';
import { dispatchWorkflow, ownerRepositories, repositoryMetadata } from '../server/github/github-client.js';
import { pullRequestFindings } from '../server/github/development-lifecycle.js';
import {
  catalogProblems,
  observedSettings,
  publicCreationPlan,
  readRepositoryCatalog,
  reconcileRepositories,
  repositoryReferences,
} from '../server/github/repository-catalog.js';
import { credentialFileToken, githubSlug, remoteUrl } from '@underpostnet/runtime/git';

/** The listing of each catalog owner: from `--observed` files when given, else from GitHub. */
const observedListings = async (catalog, files = []) => {
  const listings = files.length
    ? files.map((file) => JSON.parse(fs.readFileSync(file, 'utf8')))
    : await Promise.all(catalog.owners.map((owner) => ownerRepositories(owner)));
  const missing = catalog.owners.filter((owner) => !listings.some((listing) => listing.owner === owner));
  if (missing.length)
    throw Object.assign(new Error(`No observed listing of ${missing.join(', ')}`), { expected: true });
  return listings;
};

/** One line per finding of a reconciliation, then its totals. */
const printReconciliation = (report) => {
  for (const { owner, listed, reported, complete } of report.owners)
    console.log(
      `owner      ${owner}: listed ${listed.public}/${listed.private}/${listed.internal}, reported ` +
        `${reported.public ?? '?'}/${reported.private ?? '?'}: ${complete ? 'complete' : 'partial'}`,
    );
  const lines = [
    ...report.missing.map((slug) => `missing    ${slug}`),
    ...report.unexpected.map((slug) => `unexpected ${slug}`),
    ...report.visibility.map(
      ({ repository, desired, observed }) => `visibility ${repository}: ${observed}, not ${desired}`,
    ),
    ...report.archived.map((slug) => `archived   ${slug}`),
    ...report.renames.map(({ from, to, state }) => `rename     ${from} -> ${to}: ${state}`),
    ...report.mirrors
      .filter(({ state }) => state !== 'present')
      .map(({ mirror, state }) => `mirror     ${mirror}: ${state}`),
    ...report.unconsumed.map((slug) => `unconsumed ${slug}`),
    ...report.workflowGuards.map(
      ({ file, line, repository, state }) => `guard      ${file}:${line} ${repository}: ${state}`,
    ),
    ...report.references.map(({ file, line, repository }) => `reference  ${file}:${line} ${repository}: unregistered`),
    ...report.publication.map(
      ({ file, line, repository }) => `publisher  ${file}:${line} ${repository}: publishes, policy none`,
    ),
    ...report.historical.map(
      ({ repository, observed, archived }) =>
        `historical ${repository}: ${observed ? (archived ? 'archived' : 'present') : 'absent'}`,
    ),
    ...report.publicCreation.map(({ repository }) => `create     ${repository}: public, allowlisted`),
    ...(report.settings?.mirrorSecrets ?? [])
      .filter(({ publishing }) => publishing.length)
      .map(({ repository, publishing }) => `secret     ${repository}: ${publishing.join(', ')}`),
    ...(report.settings?.environments ?? []).map(
      ({ repository, missing, unreadable }) => `environment ${repository}: ${unreadable ?? `no ${missing.join(', ')}`}`,
    ),
    ...(report.settings?.mirrorDrift ?? [])
      .filter(({ equal }) => !equal)
      .map(({ mirror, source }) => `drift      ${mirror}: differs from ${source}`),
  ];
  for (const line of lines) console.log(line);
  console.log(`${report.problems} problems (observed ${report.observedAt})`);
};

/** `--input key=value` entries as an object; a value may hold `=`, commas and newlines. */
const inputsFactory = (entries = []) =>
  Object.fromEntries(
    entries.map((entry) => {
      const separator = entry.indexOf('=');
      if (separator < 1) throw new Error(`--input takes key=value, not '${entry}'`);
      return [entry.slice(0, separator), entry.slice(separator + 1)];
    }),
  );

/** The repository a command names, else the GitHub origin of the working directory. */
const repositoryOf = (repository) => {
  const resolved = repository || githubSlug(remoteUrl('.'));
  if (!resolved) throw new Error('Name a repository: the working directory has no GitHub origin');
  return resolved;
};

/**
 * @class UnderpostGithub
 * @memberof UnderpostGithub
 */
class UnderpostGithub {
  static API = {
    /**
     * `underpost github dispatch`: dispatches a workflow and prints the run GitHub created.
     * @param {string} repository
     * @param {string} workflow
     * @param {object} [options] - `ref`, `input` (`key=value` entries).
     * @memberof UnderpostGithub
     */
    async dispatch(repository, workflow, options = {}) {
      const run = await dispatchWorkflow({
        repository,
        workflow,
        ref: options.ref,
        inputs: inputsFactory(options.input),
      });
      console.log(
        run.runId
          ? `Run ${run.runId} created on ${run.ref}: ${run.url}`
          : `Dispatch accepted on ${run.ref}: ${run.url}`,
      );
      return run;
    },

    /**
     * `underpost github repo`: prints the metadata of a repository.
     * @param {string} [repository]
     * @memberof UnderpostGithub
     */
    async repo(repository) {
      const metadata = await repositoryMetadata(repositoryOf(repository));
      console.log(JSON.stringify(metadata, null, 2));
      return metadata;
    },

    /**
     * `underpost github repos observed`: lists every repository of an owner that the credential can read, and
     * whether the listing holds them all.
     * @param {string} owner - A user or organization login.
     * @param {object} [options] - `json`: print the listing as one JSON document; `credential`: the purpose of the
     *   credential file to read with, instead of `GITHUB_TOKEN`.
     * @memberof UnderpostGithub
     */
    async reposObserved(owner, options = {}) {
      const listing = await ownerRepositories(
        owner,
        options.credential ? { token: credentialFileToken(options.credential) } : {},
      );
      if (options.json) {
        console.log(JSON.stringify(listing, null, 2));
        return listing;
      }
      for (const { visibility, archived, name } of listing.repositories)
        console.log(`${visibility.padEnd(8)}  ${archived ? 'archived' : 'active  '}  ${name}`);
      const { listed, reported } = listing;
      console.log(
        `${listing.owner} (${listing.ownerType}): listed ${listed.public} public, ${listed.private} private, ` +
          `${listed.internal} internal; GitHub reports ${reported.public ?? '?'} public, ${reported.private ?? '?'} private: ` +
          `${listing.complete ? 'complete' : 'partial'}`,
      );
      return listing;
    },

    /**
     * `underpost github repos validate`: checks the desired catalog against its schema, the naming resolver and the
     * creation, publication and mirror policies. Exits non-zero on a problem.
     * @param {object} options - `catalog`: the catalog file; `json`.
     * @memberof UnderpostGithub
     */
    reposValidate(options = {}) {
      const catalog = readRepositoryCatalog(options.catalog);
      const problems = catalogProblems(catalog);
      if (options.json) console.log(JSON.stringify({ records: catalog.repositories.length, problems }, null, 2));
      else {
        for (const problem of problems) console.log(`problem  ${problem}`);
        console.log(`${catalog.repositories.length} records, ${problems.length} problems`);
      }
      if (problems.length) process.exitCode = 1;
      return problems;
    },

    /**
     * `underpost github repos reconcile`: compares the desired catalog with the observed repositories of its owners
     * and with the repository references of the working directory. Reads only. Exits non-zero on a problem.
     * @param {object} options - `catalog`; `observed`: listing files instead of a live listing; `settings`: also read
     *   mirror secret names, environments and mirror heads; `json`.
     * @memberof UnderpostGithub
     */
    async reposReconcile(options = {}) {
      const catalog = readRepositoryCatalog(options.catalog);
      const invalid = catalogProblems(catalog);
      if (invalid.length)
        throw Object.assign(new Error(`The catalog is invalid: ${invalid.join('; ')}`), { expected: true });
      const observed = await observedListings(catalog, options.observed);
      const settings = options.settings ? await observedSettings({ catalog, observed }) : null;
      const report = reconcileRepositories({
        catalog,
        observed,
        references: repositoryReferences(process.cwd()),
        settings,
      });
      if (options.json) console.log(JSON.stringify(report, null, 2));
      else printReconciliation(report);
      if (report.problems) process.exitCode = 1;
      return report;
    },

    /**
     * `underpost github repos plan --create-public`: the public repositories the catalog allowlists for creation and
     * the observed state lacks. A plan only: this command creates nothing.
     * @param {object} options - `catalog`; `observed`; `createPublic`; `json`.
     * @memberof UnderpostGithub
     */
    async reposPlan(options = {}) {
      if (!options.createPublic) throw Object.assign(new Error('Name the plan: --create-public'), { expected: true });
      const catalog = readRepositoryCatalog(options.catalog);
      const plan = publicCreationPlan({ catalog, observed: await observedListings(catalog, options.observed) });
      if (options.json) console.log(JSON.stringify({ createPublic: plan }, null, 2));
      else {
        for (const { repository, role, canonicalSource } of plan)
          console.log(`create public ${repository} (${role}${canonicalSource ? ` of ${canonicalSource}` : ''})`);
        console.log(`${plan.length} public repositories to create; nothing was created`);
      }
      return plan;
    },

    /**
     * `underpost github pr-check`: prints each protocol check of a pull request, ok or failed, and
     * exits non-zero when one fails.
     * @param {object} options - `branch`, `title`, `body`.
     * @memberof UnderpostGithub
     */
    prCheck(options = {}) {
      const findings = pullRequestFindings({ branch: options.branch, title: options.title, body: options.body });
      for (const { check, ok, detail } of findings)
        console.log(`${ok ? 'ok' : 'failed'}  ${check.padEnd(6)}  ${detail}`);
      if (findings.some(({ ok }) => !ok)) process.exitCode = 1;
      return findings;
    },
  };
}

export default UnderpostGithub;
