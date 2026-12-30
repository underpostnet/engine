/**
 * The one publisher of a private projection: the configuration of a workload, or its source. It writes one branch of
 * an existing private repository (its role's default, or a named branch channel), in a scratch repository and index, so no checkout, index or
 * local ref of the operator changes. The new commit has the observed remote head as its parent and is pushed as a
 * plain fast-forward of that one ref: a remote that moved rejects it. The receipt names paths, commits, digests and
 * workflow risks, never a value.
 * @module packages/underpost-cli/src/server/release/projection-publisher.js
 * @namespace ProjectionPublisher
 */

import crypto from 'node:crypto';
import fs from 'fs-extra';
import nodePath from 'node:path';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { branchHead, gitIdentity, gitOutput, remoteUrlFactory, runGit } from '@underpostnet/runtime/git';
import { publicationBranch } from '@underpostnet/runtime/repository';
import { assertPrivateDestination } from '../github/repository-catalog.js';
import { repositoryMetadata } from '../github/github-client.js';
import { pushWorkflows } from '../github/workflow-audit.js';
import { configProblemsSummary } from '../runtime/config-guard.js';
import { bulkScratch, removeScratch } from '../runtime/scratch.js';

const logger = loggerFactory(import.meta);

/** `--expect-head` of a first publication: the branch must not exist. */
const EMPTY_HEAD = 'empty';

/**
 * The expected head an operator gives: a full commit, `empty`, or nothing.
 * @param {string} [value]
 * @returns {string|undefined} '' for `empty`.
 * @memberof ProjectionPublisher
 */
const expectedHeadOf = (value) => {
  if (value === undefined) return undefined;
  if (value === EMPTY_HEAD) return '';
  if (!/^[0-9a-f]{40}$/.test(`${value}`)) throw new Error(`--expect-head takes a full commit or ${EMPTY_HEAD}`);
  return value;
};

const moved = (repository, from, to, when) =>
  new Error(`${repository} moved from ${from || '(empty)'} to ${to || '(empty)'} ${when}: review a new dry run`);

/**
 * Publishes a projection to one branch of an existing private repository.
 * @param {object} params
 * @param {string} params.repository - `owner/name`.
 * @param {string} params.role - The catalog role of the destination.
 * @param {{repository: string, commit: string}} params.source - What the projection is generated from.
 * @param {Array<{path: string, content: string}>} [params.files] - The projection, path by path.
 * @param {string} [params.directory] - Or a directory holding it; `.git` and `node_modules` never enter.
 * @param {string[]} [params.force] - Paths staged past every ignore rule.
 * @param {(tree: {tree: string, paths: string[]}) => Promise<{problems: object[], scan?: object}>} params.check -
 *   Refuses the projection: credential paths, credential content, scanner findings.
 * @param {string} params.subject - The commit subject.
 * @param {string} [params.branch] - The branch channel; the default branch of the role otherwise.
 * @param {boolean} [params.dryRun] - Stage, check and report; push nothing.
 * @param {string} [params.expectHead] - The remote head of the reviewed dry run, or `empty`.
 * @param {string} [params.token] - The GitHub credential of every read and write of the destination; the ambient one
 *   otherwise.
 * @param {Function} [params.metadata] - Reads the live repository metadata.
 * @returns {Promise<object>} The receipt. `newHead` is the head of the branch after the publication, changed or not.
 * @memberof ProjectionPublisher
 */
const publishProjection = async ({
  repository,
  role,
  source,
  files,
  directory,
  force = [],
  check,
  subject,
  branch: channel,
  dryRun = false,
  expectHead,
  token,
  metadata = (slug) => repositoryMetadata(slug, { token }),
}) => {
  await assertPrivateDestination({ slug: repository, role, metadata });
  const branch = publicationBranch(role, channel);
  const expected = expectedHeadOf(expectHead);
  const url = remoteUrlFactory(repository);
  const remote = branchHead(url, branch, { token });
  if (expected !== undefined && expected !== remote) throw moved(repository, expected, remote, 'since the dry run');
  if (!remote && expected !== '' && !dryRun)
    throw new Error(`${repository} has no ${branch} branch: a first publication needs --expect-head ${EMPTY_HEAD}`);

  const scratch = bulkScratch('projection');
  try {
    const gitDir = nodePath.join(scratch, 'repo.git');
    const tree = nodePath.join(scratch, 'tree');
    const env = { ...process.env, GIT_INDEX_FILE: nodePath.join(scratch, 'index') };
    const git = (args, options = {}) =>
      runGit([`--git-dir=${gitDir}`, `--work-tree=${tree}`, ...args], { cwd: scratch, env, ...options });
    runGit(['init', '-q', '--bare', gitDir]);
    if (remote) {
      git(['fetch', '--quiet', '--no-tags', '--', url, `refs/heads/${branch}`], { remote: url, token });
      const fetched = git(['rev-parse', 'FETCH_HEAD']).stdout.trim();
      if (fetched !== remote) throw moved(repository, remote, fetched, 'during the publication');
    }
    fs.mkdirpSync(tree);
    if (directory)
      fs.copySync(directory, tree, {
        filter: (src) => {
          const entries = nodePath.relative(directory, src).split(nodePath.sep);
          return !entries.includes('.git') && !entries.includes('node_modules');
        },
      });
    for (const { path, content } of files ?? []) fs.outputFileSync(nodePath.join(tree, path), content);
    git(['add', '-A', '.']);
    for (const path of force.filter((entry) => fs.existsSync(nodePath.join(tree, entry))))
      git(['add', '-A', '-f', '--', path]);
    const treeId = git(['write-tree']).stdout.trim();
    const paths = git(['ls-files', '-z']).stdout.split('\0').filter(Boolean);
    const lists = { A: [], M: [], D: [], T: [] };
    const nameStatus = remote
      ? git(['diff-index', '--cached', '--name-status', '--no-renames', remote]).stdout
      : paths.map((path) => `A\t${path}`).join('\n');
    for (const line of nameStatus.split('\n').filter(Boolean))
      lists[line.slice(0, 1)]?.push(line.slice(line.indexOf('\t') + 1));
    const checked = await check({ tree, paths });
    const workflows = pushWorkflows({
      files: paths
        .filter((path) => path.startsWith('.github/workflows/'))
        .map((path) => ({ path, content: fs.readFileSync(nodePath.join(tree, path), 'utf8') })),
      repository,
      branch,
    });
    const receipt = {
      repository,
      branch,
      channel: 'private',
      role,
      source,
      generator: { repository: 'engine', commit: gitOutput(['rev-parse', 'HEAD'], { cwd: process.cwd() }) },
      remoteHead: remote,
      expectedHead: expected ?? remote,
      tree: treeId,
      files: paths.length,
      // The SHA-256 of the projected paths in Git order, one per line: the inventory the tree holds.
      pathsDigest: crypto.createHash('sha256').update(paths.join('\n')).digest('hex'),
      added: lists.A,
      modified: [...lists.M, ...lists.T],
      removed: lists.D,
      ...(checked.scan ? { scan: checked.scan } : {}),
      workflows: workflows.filter(({ risk }) => risk !== 'none'),
    };
    if (checked.problems.length)
      throw new Error(`Refusing to publish ${repository}: ${configProblemsSummary(checked.problems)}`);
    const changed = receipt.added.length + receipt.modified.length + receipt.removed.length > 0 || !remote;
    if (dryRun || !changed) {
      Object.assign(receipt, dryRun ? { result: 'dry-run' } : { newHead: remote, result: 'unchanged' });
      logger.info('Projection publication', {
        repository,
        branch,
        result: receipt.result,
        files: receipt.files,
        ...(dryRun ? { expectHead: remote || EMPTY_HEAD } : {}),
      });
      return receipt;
    }
    const writers = receipt.workflows.filter(({ risk }) => risk === 'external-write');
    if (writers.length)
      throw new Error(
        `A push to ${repository} ${branch} starts ${writers.map(({ file }) => file).join(', ')}, which write outside ` +
          'the repository: change the workflow or its guard first',
      );
    const identity = gitIdentity().flatMap(([key, value]) => ['-c', `${key}=${value}`]);
    const message = [
      subject,
      '',
      `Underpost-Source: ${source.repository}@${source.commit}`,
      `Underpost-Generator: engine@${receipt.generator.commit}`,
      `Underpost-Role: ${role}`,
    ].join('\n');
    const commit = runGit(
      [...identity, `--git-dir=${gitDir}`, 'commit-tree', treeId, ...(remote ? ['-p', remote] : []), '-F', '-'],
      { cwd: scratch, input: message },
    ).stdout.trim();
    git(['push', '--porcelain', '--no-follow-tags', '--', url, `${commit}:refs/heads/${branch}`], {
      remote: url,
      token,
    });
    const after = branchHead(url, branch, { token });
    if (after !== commit) throw new Error(`${repository} ${branch} reads ${after || '(empty)'} after the push`);
    Object.assign(receipt, { newHead: commit, fastForward: true, result: 'published' });
    logger.info('Projection publication', { repository, branch, result: receipt.result, newHead: commit });
    return receipt;
  } finally {
    removeScratch(scratch);
  }
};

/**
 * The source an existing projection commit records: its `Underpost-Source` and `Underpost-Generator` trailers.
 * @param {string} message - A commit message.
 * @returns {{source: string, generator: string}} '' for an absent trailer.
 * @memberof ProjectionPublisher
 */
const projectionTrailers = (message) => ({
  source: /^Underpost-Source: (\S+)$/m.exec(`${message}`)?.[1] ?? '',
  generator: /^Underpost-Generator: engine@([0-9a-f]{40})$/m.exec(`${message}`)?.[1] ?? '',
});

/**
 * The projection a private repository serves at the tip of its catalogued branch: its exact commit and tree and the
 * provenance its trailers record. Read with `ls-remote` and one fetch into a scratch repository.
 * @param {{repository: string, role: string, branch?: string}} params - `branch`: the branch channel.
 * @returns {{repository: string, branch: string, commit: string, tree: string, source: string, generator: string}}
 * @throws {Error} When the branch is empty or the tip records no provenance.
 * @memberof ProjectionPublisher
 */
const readProjection = ({ repository, role, branch: channel }) => {
  const branch = publicationBranch(role, channel);
  const url = remoteUrlFactory(repository);
  const commit = branchHead(url, branch);
  if (!commit) throw new Error(`${repository} has no ${branch} branch: publish its projection first`);
  const scratch = bulkScratch('projection');
  try {
    const gitDir = nodePath.join(scratch, 'repo.git');
    runGit(['init', '-q', '--bare', gitDir]);
    runGit(
      [`--git-dir=${gitDir}`, 'fetch', '--quiet', '--no-tags', '--depth', '1', '--', url, `refs/heads/${branch}`],
      {
        remote: url,
      },
    );
    const [fetched, tree] = gitOutput([`--git-dir=${gitDir}`, 'log', '-1', '--format=%H %T', 'FETCH_HEAD']).split(' ');
    if (fetched !== commit) throw moved(repository, commit, fetched, 'while it was read');
    const trailers = projectionTrailers(gitOutput([`--git-dir=${gitDir}`, 'log', '-1', '--format=%B', 'FETCH_HEAD']));
    if (!trailers.generator)
      throw new Error(
        `${repository}@${commit.slice(0, 12)} records no Underpost-Generator: publish its projection again`,
      );
    return { repository, branch, commit, tree, ...trailers };
  } finally {
    removeScratch(scratch);
  }
};

export { EMPTY_HEAD, expectedHeadOf, projectionTrailers, publishProjection, readProjection };
