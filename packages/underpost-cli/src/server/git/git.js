/**
 * Git workflows of the CLI over the Git plumbing of the runtime: replace a checkout with a remote branch, merge the
 * Dependabot branches, read history and branch relations, discard and undo changes.
 * @module packages/underpost-cli/src/server/git/git.js
 * @namespace Git
 */

import fs from 'fs-extra';
import nodePath from 'node:path';
import { loggerFactory, traceOperation } from '@underpostnet/runtime/logging';
import { shellArgumentFactory } from '@underpostnet/runtime/process';
import {
  GitError,
  cloneRepository,
  commitChanges,
  declareSafeDirectory,
  defaultBranch,
  currentBranch,
  fetchRepository,
  gitAuth,
  gitOutput,
  headRevision,
  meaningfulLine,
  pullRepository,
  refName,
  remoteHost,
  remoteLabel,
  remoteName,
  remoteUrl,
  remoteUrlFactory,
  repositoryRoot,
  runGit,
} from '@underpostnet/runtime/git';

const logger = loggerFactory(import.meta);

const trace = (operation, context, run) => traceOperation(logger, `git ${operation}`, context, run);

const isEmptyDirectory = (target) => fs.statSync(target).isDirectory() && fs.readdirSync(target).length === 0;

/**
 * The steps that point a checkout's `origin` at a repository and replace its working tree with the
 * tip of a branch: tracked changes and untracked files go, ignored files stay. Each step is an
 * argument vector with an optional `fallback`; {@link syncRepository} runs them here and
 * {@link syncScript} renders them for a host that runs plain Git.
 * @returns {Array<{args: string[], fallback?: string[]}>}
 */
const syncSteps = ({ url, branch }) => [
  { args: ['remote', 'set-url', 'origin', url], fallback: ['remote', 'add', 'origin', url] },
  { args: ['fetch', '--quiet', '--force', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`] },
  { args: ['checkout', '--quiet', '--force', '-B', branch, '--track', `refs/remotes/origin/${branch}`] },
  { args: ['clean', '--quiet', '-f', '-d'] },
];

/** What replacing a checkout with `target` discards: commits no longer on the branch, changes and untracked files. */
const syncLoss = (dir, target) => {
  const head = headRevision(dir);
  const status = runGit(['status', '--porcelain', '--untracked-files=all'], { cwd: dir })
    .stdout.split('\n')
    .filter(Boolean);
  return {
    commits: head
      ? Number(gitOutput(['rev-list', '--count', `${target}..HEAD`], { cwd: dir, allowFailure: true }) || 0)
      : 0,
    changed: status.filter((line) => !line.startsWith('??')).length,
    untracked: status.filter((line) => line.startsWith('??')).length,
  };
};

/**
 * Brings a managed checkout to the tip of a repository branch, whatever state it is in: clones it
 * when the path holds no checkout, and otherwise replaces the working tree. A managed checkout is a
 * projection of its remote, never a place work is authored; for a working repository use
 * {@link pullRepository}.
 *
 * What the replacement discards is reported before it happens (`dryRun` stops there): the commits
 * of the checked out branch the target does not hold, changed tracked files and untracked files.
 * Ignored files stay. The checkout is verified to stand at the fetched tip afterwards.
 * @param {object} params
 * @param {string} params.path
 * @param {string} params.repository
 * @param {string} [params.branch] - The default branch of the repository otherwise.
 * @param {boolean} [params.dryRun]
 * @param {string} [params.token]
 * @returns {{action: 'cloned'|'replaced'|'planned', branch: string, revision: string, discarded?: object}}
 * @memberof Git
 */
const syncRepository = ({ path: dir, repository, branch = '', dryRun = false, token }) => {
  const url = remoteUrlFactory(repository);
  const target = nodePath.resolve(dir);
  return trace('sync', { repository: remoteLabel(url), path: target, remoteHost: remoteHost(url) }, (record) => {
    record.credential = gitAuth(url, { token }).credential;
    record.ref = refName(branch || defaultBranch(url, { token }));
    if (!fs.existsSync(nodePath.join(target, '.git'))) {
      if (fs.existsSync(target) && !isEmptyDirectory(target))
        throw new GitError(`[git] sync refuses ${target}: it holds files but no checkout`, {
          reason: 'not-a-repository',
        });
      if (dryRun) return { action: 'planned', branch: record.ref, revision: '', discarded: null };
      const { revision } = cloneRepository({ repository: url, destination: target, branch: record.ref, token });
      record.to = revision;
      return { action: 'cloned', branch: record.ref, revision };
    }
    // Git refuses a checkout another user owns; a sync trusts the checkout it replaces.
    if ([target, nodePath.join(target, '.git')].some((entry) => fs.statSync(entry).uid !== process.getuid()))
      declareSafeDirectory(target);
    record.from = headRevision(target);
    if (dryRun) {
      runGit(['fetch', '--quiet', '--', url, `refs/heads/${record.ref}`], { cwd: target, remote: url, token });
      record.discarded = syncLoss(target, 'FETCH_HEAD');
      return {
        action: 'planned',
        branch: record.ref,
        revision: gitOutput(['rev-parse', 'FETCH_HEAD'], { cwd: target }),
        discarded: record.discarded,
      };
    }
    const [setOrigin, fetch, ...replace] = syncSteps({ url, branch: record.ref });
    for (const step of [setOrigin, fetch]) runStep(step, { cwd: target, remote: url, token });
    const tip = `refs/remotes/origin/${record.ref}`;
    record.discarded = syncLoss(target, tip);
    if (record.discarded.commits || record.discarded.changed || record.discarded.untracked)
      logger.warn('git sync discards', { path: target, ...record.discarded });
    for (const step of replace) runStep(step, { cwd: target });
    record.to = headRevision(target);
    const expected = gitOutput(['rev-parse', tip], { cwd: target });
    if (record.to !== expected) throw new GitError(`[git] ${target} stands at ${record.to}, not ${expected}`);
    return { action: 'replaced', branch: record.ref, revision: record.to, discarded: record.discarded };
  });
};

const runStep = ({ args, fallback }, options) => {
  const result = runGit(args, { ...options, allowFailure: Boolean(fallback) });
  if (result.code !== 0) runGit(fallback, options);
};

/**
 * Merges every `dependabot/*` branch of a remote into a branch of the checkout, one at a time, with Git
 * alone: nothing is pushed and no branch of the remote is deleted.
 *
 * Local changes are stashed first, untracked files included. A merge that fails is aborted before the
 * next one starts. A merged branch that also exists locally is deleted. The original branch, or the
 * detached commit, and the stash come back on every path, failures included; a stash that does not
 * come back stays in the stash list, and the result names it.
 * @param {object} [params]
 * @param {string} [params.path='.'] - The repository, or a directory inside it.
 * @param {string} [params.base] - The branch to merge into; the default branch of the remote by default.
 * @param {string} [params.remote='origin']
 * @param {string} [params.token]
 * @returns {{root: string, base: string, branches: Array<{branch: string, status: 'ok'|'failed', reason?: string}>,
 *   restored: boolean, ok: boolean, error?: string, stash?: string}} `ok` is false when a merge or a step
 *   failed, or the checkout did not come back.
 * @memberof Git
 */
const mergeDependabot = ({ path: dir = '.', base = '', remote = 'origin', token } = {}) => {
  const root = repositoryRoot(dir);
  const name = remoteName(remote);
  const url = remoteUrl(root, name);
  const git = (args) => runGit(args, { cwd: root, allowFailure: true });
  return trace(
    'merge-dependabot',
    { repository: remoteLabel(url), path: root, remoteHost: remoteHost(url) },
    (record) => {
      fetchRepository({ path: root, remote: name, prune: true, token });
      record.ref = refName(base || defaultBranch(url, { token }));
      const result = { root, base: record.ref, branches: [], restored: true };
      const branches = gitOutput(['for-each-ref', '--format=%(refname:lstrip=3)', `refs/remotes/${name}/dependabot/`], {
        cwd: root,
      })
        .split('\n')
        .filter(Boolean);
      if (branches.length) {
        const original = currentBranch(root) || headRevision(root);
        const label = `underpost-merge-dependabot-${Date.now()}`;
        runGit(['stash', 'push', '--quiet', '--include-untracked', '--message', label], { cwd: root });
        const stash = gitOutput(['stash', 'list', '--format=%gd %s'], { cwd: root })
          .split('\n')
          .find((line) => line.endsWith(label))
          ?.split(' ')[0];
        try {
          runGit(['checkout', '--quiet', record.ref], { cwd: root });
          runGit(['merge', '--quiet', '--ff-only', `refs/remotes/${name}/${record.ref}`], { cwd: root });
          for (const branch of branches) {
            const merge = git(['merge', '--no-edit', `${name}/${branch}`]);
            if (merge.code === 0) {
              result.branches.push({ branch, status: 'ok' });
              if (git(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).code === 0)
                git(['branch', '--quiet', '-D', branch]);
              continue;
            }
            result.branches.push({
              branch,
              status: 'failed',
              reason: meaningfulLine(`${merge.stdout}\n${merge.stderr}`),
            });
            if (git(['rev-parse', '--quiet', '--verify', 'MERGE_HEAD']).code === 0)
              runGit(['merge', '--abort'], { cwd: root });
          }
        } catch (error) {
          result.error = error.message;
        }
        if (original !== record.ref) result.restored = git(['checkout', '--quiet', original]).code === 0;
        if (result.restored && stash) result.restored = git(['stash', 'pop', '--quiet', stash]).code === 0;
        if (stash && !result.restored) result.stash = stash;
      }
      result.ok = !result.error && result.restored && result.branches.every(({ status }) => status === 'ok');
      record.merged = result.branches.filter(({ status }) => status === 'ok').length;
      record.failed = result.branches.length - record.merged;
      return result;
    },
  );
};

/**
 * The shell command that runs the {@link syncSteps} on a host with plain Git, where no Underpost of
 * a known version runs: the authentication variables live in a subshell no later step inherits.
 * The variables carry the GitHub credential when one resolves, so the command is a secret.
 * @param {object} params
 * @param {string} params.repository
 * @param {string} params.path - The checkout on that host.
 * @param {string} params.branch
 * @returns {string}
 * @memberof Git
 */
const syncScript = ({ repository, path: dir, branch }) => {
  const url = remoteUrlFactory(repository);
  const git = `git -C ${shellArgumentFactory(dir)}`;
  const render = (args) => `${git} ${args.map(shellArgumentFactory).join(' ')}`;
  const variables = Object.entries(gitAuth(url, { env: {} }).variables)
    .map(([key, value]) => `${key}=${shellArgumentFactory(value)}`)
    .join(' ');
  const steps = syncSteps({ url, branch: refName(branch) }).map(({ args, fallback }) =>
    fallback ? `{ ${render(args)} || ${render(fallback)}; }` : render(args),
  );
  return `( export ${variables} && ${steps.join(' && ')} )`;
};

/**
 * The staged, unstaged and untracked changes of a work tree; ignored files only with `ignored`.
 * @param {string} root - The repository root.
 * @param {object} [options]
 * @param {string} [options.scope='.'] - Only changes under this path of the root.
 * @param {boolean} [options.ignored]
 * @returns {Array<{status: string, path: string, from?: string}>} `from` is the source of a rename or a copy.
 * @memberof Git
 */
const workingTreeChanges = (root, { scope = '.', ignored = false } = {}) => {
  // Untrimmed: the first record may begin with the space of an unstaged status.
  const fields = runGit(
    ['status', '--porcelain=v1', '-z', '--untracked-files=all', ...(ignored ? ['--ignored'] : []), '--', scope],
    { cwd: root },
  ).stdout.split('\0');
  const entries = [];
  // A rename or a copy is followed by the field of its source path.
  for (let index = 0; index < fields.length; index++) {
    if (!fields[index]) continue;
    const entry = { status: fields[index].slice(0, 2), path: fields[index].slice(3) };
    if (/[RC]/.test(entry.status)) entry.from = fields[++index];
    entries.push(entry);
  }
  return entries;
};

/**
 * Discards the changes under a path of a work tree: staged and unstaged changes of tracked files,
 * and untracked files; ignored files only with `ignored`. Without `force` nothing changes and the
 * result is the plan. The repository root and the scope inside it are reported with every path.
 * @param {object} params
 * @param {string} params.path - A repository root, or a directory inside one.
 * @param {boolean} [params.force] - Discard; otherwise only report.
 * @param {boolean} [params.ignored] - Discard ignored files too.
 * @param {boolean} [params.root] - Refuse a path that is not the root of its repository.
 * @returns {{root: string, scope: string, entries: Array<{status: string, path: string}>, discarded: boolean}}
 * @memberof Git
 */
const discardChanges = ({ path: target, force = false, ignored = false, root: atRoot = false }) => {
  const dir = nodePath.resolve(`${target ?? ''}`.trim());
  return trace('discard', { path: dir }, (record) => {
    if (!fs.existsSync(dir))
      throw new GitError(`[git] discard refuses ${dir}: it does not exist`, { reason: 'not-a-repository' });
    const root = repositoryRoot(dir);
    const scope = nodePath.relative(root, fs.realpathSync(dir)) || '.';
    if (atRoot && scope !== '.')
      throw new GitError(`[git] discard refuses ${dir}: the repository root is ${root}`, {
        reason: 'not-a-repository',
      });
    const status = () => workingTreeChanges(root, { scope, ignored });
    const entries = status();
    Object.assign(record, { root, scope, entries: entries.length, dryRun: !force });
    if (!force || entries.length === 0) return { root, scope, entries, discarded: false };
    runGit(['reset', '--quiet', '--', scope], { cwd: root });
    if (gitOutput(['diff', '--name-only', '--', scope], { cwd: root }))
      runGit(['checkout', '--quiet', '--', scope], { cwd: root });
    runGit(['clean', '--quiet', '-f', '-d', ...(ignored ? ['-x'] : []), '--', scope], { cwd: root });
    const left = status();
    if (left.length)
      throw new GitError(`[git] ${root} still holds ${left.length} changes under ${scope}`, { reason: 'conflict' });
    return { root, scope, entries, discarded: true };
  });
};

/**
 * Moves the current branch back by `count` commits, keeping their changes staged.
 * @param {object} params
 * @param {string} [params.path='.']
 * @param {number} [params.count=1]
 * @returns {{from: string, to: string}}
 * @memberof Git
 */
const undoCommits = ({ path: dir = '.', count = 1 }) =>
  trace('undo', { path: nodePath.resolve(dir), commits: count }, (record) => {
    const commits = Number.parseInt(count, 10);
    if (!(commits > 0)) throw new GitError(`[git] '${count}' is not a number of commits`);
    record.from = headRevision(dir);
    runGit(['reset', '--quiet', '--soft', `HEAD~${commits}`], { cwd: dir });
    record.to = headRevision(dir);
    return { from: record.from, to: record.to };
  });

/**
 * The latest commits, newest first.
 * @param {object} [params]
 * @param {string} [params.path='.']
 * @param {number} [params.count] - Every commit when not set.
 * @param {number} [params.skip]
 * @param {string} [params.since] - Only the commits of HEAD this commit does not hold.
 * @returns {Array<{revision: string, shortRevision: string, subject: string, date: string}>}
 * @memberof Git
 */
const commitHistory = ({ path: dir = '.', count = 0, skip = 0, since = '' } = {}) =>
  gitOutput(
    [
      'log',
      '-z',
      '--format=%H%x1f%h%x1f%s%x1f%ci',
      ...(count ? ['-n', `${Number.parseInt(count, 10)}`] : []),
      ...(skip ? [`--skip=${Number.parseInt(skip, 10)}`] : []),
      ...(since ? [`${refName(since, 'revision')}..HEAD`, '--'] : []),
    ],
    { cwd: dir, allowFailure: true },
  )
    .split('\0')
    .filter(Boolean)
    .map((record) => {
      const [revision, shortRevision, subject, date] = record.split('\x1f');
      return { revision, shortRevision, subject, date };
    });

/**
 * The commits of HEAD that no branch of a remote holds, after fetching it, so a branch the remote
 * does not have yet counts from where it forks.
 * @param {object} [params]
 * @param {string} [params.path='.']
 * @param {string} [params.remote='origin']
 * @returns {{count: number, branch: string, error?: string}} `error` tells why the remote could not be compared.
 * @memberof Git
 */
const unpushedCommits = ({ path: dir = '.', remote = 'origin' } = {}) => {
  const branch = currentBranch(dir);
  if (!branch) return { count: 0, branch, error: 'detached HEAD' };
  try {
    fetchRepository({ path: dir, remote, prune: true });
  } catch (error) {
    return { count: 0, branch, error: error.message };
  }
  const count = Number(
    gitOutput(['rev-list', '--count', 'HEAD', '--not', `--remotes=${remoteName(remote)}`], { cwd: dir }),
  );
  return { count, branch };
};

/**
 * Whether a commit is an ancestor of another, or the same commit.
 * @param {string} dir
 * @param {string} ancestor
 * @param {string} [descendant='HEAD']
 * @returns {boolean} false too when either commit is unknown.
 * @memberof Git
 */
const isAncestor = (dir, ancestor, descendant = 'HEAD') =>
  runGit(['merge-base', '--is-ancestor', refName(ancestor, 'revision'), refName(descendant, 'revision')], {
    cwd: dir,
    allowFailure: true,
  }).code === 0;

/**
 * The best common ancestor of two commits.
 * @param {string} dir
 * @param {string} first
 * @param {string} second
 * @returns {string} '' when they share no history.
 * @memberof Git
 */
const mergeBase = (dir, first, second) =>
  gitOutput(['merge-base', refName(first, 'revision'), refName(second, 'revision')], {
    cwd: dir,
    allowFailure: true,
  });

/**
 * How HEAD stands against another ref, from the commits each holds that the other does not.
 * @param {string} dir
 * @param {string} ref - A remote-tracking ref, e.g. `refs/remotes/origin/feat/x`.
 * @returns {{relation: 'missing'|'equal'|'ahead'|'behind'|'diverged', ahead: number, behind: number}}
 * @memberof Git
 */
const branchRelation = (dir, ref) => {
  const target = refName(ref, 'ref');
  if (!gitOutput(['rev-parse', '--verify', '-q', `${target}^{commit}`], { cwd: dir, allowFailure: true }))
    return { relation: 'missing', ahead: 0, behind: 0 };
  const [ahead, behind] = gitOutput(['rev-list', '--left-right', '--count', `HEAD...${target}`], { cwd: dir })
    .split(/\s+/)
    .map(Number);
  const relation = ahead && behind ? 'diverged' : ahead ? 'ahead' : behind ? 'behind' : 'equal';
  return { relation, ahead, behind };
};

/**
 * The paths of the index under a directory, absolute.
 * @param {string} [dir='.']
 * @returns {string[]}
 * @memberof Git
 */
const trackedFiles = (dir = '.') => {
  const root = repositoryRoot(dir);
  return gitOutput(['ls-files', '--cached', '--full-name', '-z', '--', '.'], { cwd: dir })
    .split('\0')
    .filter(Boolean)
    .map((file) => nodePath.resolve(root, file));
};

export {
  branchRelation,
  commitHistory,
  discardChanges,
  isAncestor,
  mergeBase,
  mergeDependabot,
  syncRepository,
  syncScript,
  trackedFiles,
  undoCommits,
  unpushedCommits,
  workingTreeChanges,
};
