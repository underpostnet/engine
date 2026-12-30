/**
 * Git for a runtime and for the CLI: the execution boundary of every Git command, the plumbing operations (clone,
 * fetch, pull, commit, push, remote reads), the GitHub credential and the repository identity, from the environment.
 *
 * Git runs as a program with an argument vector, never through a shell, so no path, ref or
 * message reaches a parser. A remote is authenticated through its child environment only
 * (`GIT_CONFIG_COUNT`), and only when it is an HTTPS URL of a GitHub host: the GitHub credential
 * becomes an `Authorization` header scoped to that host, and the credential helpers of that host
 * are reset so no other stored account answers in its place. SSH remotes and other hosts keep
 * their own authentication. Nothing is written to a remote URL, to `.git/config` or to an argument.
 *
 * Each operation logs one trace record (see {@link traceOperation}); a failure throws a
 * {@link GitError} whose `reason` classifies it.
 * @module @underpostnet/runtime/git
 */

import fs from 'fs-extra';
import nodePath from 'node:path';
import { ShellExecError, runCommandSync } from './process.js';
import { loggerFactory, redactSensitiveText, traceOperation } from './logging.js';

const logger = loggerFactory(import.meta);

/** The hosts a GitHub credential is sent to, over HTTPS only. */
const GITHUB_HOSTS = Object.freeze(['github.com']);

const SOURCES = Object.freeze([
  ['GITHUB_TOKEN', () => process.env.GITHUB_TOKEN],
  ['GH_TOKEN', () => process.env.GH_TOKEN],
]);

/**
 * @typedef {object} GithubCredential
 * @property {string} token - Never logged.
 * @property {string} source - Where the token came from: `explicit`, `GITHUB_TOKEN`, `GH_TOKEN` or `underpost-env`.
 */

/**
 * Resolves the GitHub credential.
 * @param {object} [options]
 * @param {string} [options.token] - A token for this operation only.
 * @returns {GithubCredential|null} `null` when no source holds a token.
 */
const githubCredential = ({ token } = {}) => {
  if (`${token ?? ''}`.trim()) return { token: `${token}`.trim(), source: 'explicit' };
  for (const [source, read] of SOURCES) {
    const value = `${read() ?? ''}`.trim();
    if (value) return { token: value, source };
  }
  return null;
};

/**
 * The file and the holder of each purpose. `release-read` reads the release repositories on the control host.
 * `source-write` writes the private workload and product repositories from the root workstation. No host
 * configuration, environment or other node holds one.
 * @constant
 */
const CREDENTIAL_FILES = Object.freeze({
  'release-read': Object.freeze({ file: '/etc/underpost/secrets/github/release-read', holder: 'the control host' }),
  'source-write': Object.freeze({ file: '/etc/underpost/secrets/github/source-write', holder: 'the root workstation' }),
});

/**
 * The token of one purpose, from its root-owned file of mode 0600.
 * @param {string} purpose - A key of {@link CREDENTIAL_FILES}.
 * @param {{file?: string, uid?: number}} [params] - `uid`: the owner the file must have, root.
 * @returns {string}
 */
const credentialFileToken = (purpose, { file = CREDENTIAL_FILES[purpose]?.file, uid = 0 } = {}) => {
  const entry = CREDENTIAL_FILES[purpose];
  if (!entry)
    throw new Error(`${purpose} is no GitHub credential purpose: ${Object.keys(CREDENTIAL_FILES).join(', ')}`);
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch {
    throw new Error(`No ${purpose} credential at ${file}: ${entry.holder} alone holds it`);
  }
  if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o077) !== 0)
    throw new Error(`${file} is no regular file of uid ${uid} with mode 0600`);
  const token = fs.readFileSync(file, 'utf8').trim();
  if (!token || /\s/.test(token)) throw new Error(`${file} holds no single token`);
  return token;
};

/**
 * Whether a URL is an HTTPS URL of a GitHub host, the only transport the GitHub credential is sent over.
 * @param {string} url
 * @returns {boolean}
 */
const isGithubHttpsUrl = (url) => {
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === 'https:' && GITHUB_HOSTS.includes(hostname.toLowerCase());
  } catch {
    return false;
  }
};

/**
 * @constant REPOSITORY_DEFAULTS
 * @description Fallbacks for a tree published without repository environment.
 * The only place in the codebase allowed to name an owner or a repository.
 */
const REPOSITORY_DEFAULTS = {
  owner: 'underpostnet',
  organization: 'underpost',
  name: 'engine',
  template: 'pwa-microservices-template',
  packageSuffix: '-ghpkg',
};

/**
 * @method repositoryIdentityFactory
 * @description Resolves the repository identity this build publishes under.
 * @param {object} [overrides] - Explicit values that win over the environment.
 * @returns {{owner: string, organization: string, name: string, template: string, packageSuffix: string, deployPackage?: string}} Identity.
 */
const repositoryIdentityFactory = (overrides = {}) => ({
  ...REPOSITORY_DEFAULTS,
  ...(process.env.GITHUB_USERNAME ? { owner: process.env.GITHUB_USERNAME } : {}),
  ...(process.env.GITHUB_ORG_NAME ? { organization: process.env.GITHUB_ORG_NAME } : {}),
  ...Object.fromEntries(Object.entries(overrides).filter(([, value]) => value)),
});

/**
 * @method githubUrlFactory
 * @description Composes a github.com URL under the resolved owner.
 * @param {object} [params]
 * @param {object} [params.identity] - Identity to compose against.
 * @param {string[]} [params.segments] - Path segments after the owner.
 * @returns {string} Absolute URL, trailing slash included.
 */
const githubUrlFactory = ({ identity = repositoryIdentityFactory(), segments = [] } = {}) =>
  `https://github.com/${[identity.owner, ...segments].filter(Boolean).join('/')}/`;

/** What a failed Git command says, classified; the first match wins. */
const GIT_FAILURES = Object.freeze([
  [
    'authentication',
    /Authentication failed|could not read (Username|Password)|terminal prompts disabled|Permission denied \(publickey|Invalid username or password|returned error: 40[13]|Write access to repository not granted/i,
  ],
  ['not-found', /Repository not found|does not appear to be a git repository|returned error: 404/i],
  [
    'network',
    /Could not resolve host|Failed to connect|Connection (timed out|refused|reset)|Operation timed out|SSL|unable to access/i,
  ],
  ['protected-branch', /protected branch|GH006|pre-receive hook declined/i],
  ['stale-lease', /stale info/i],
  ['non-fast-forward', /non-fast-forward|\(fetch first\)|Not possible to fast-forward|diverg/i],
  [
    'missing-ref',
    /couldn't find remote ref|unknown revision|invalid reference|not a valid object name|did not match any/i,
  ],
  ['conflict', /CONFLICT|would be overwritten|Your local changes/i],
  ['locked', /\.lock'?: File exists|Unable to create '.*\.lock'|Another git process/i],
  ['dubious-ownership', /dubious ownership/i],
  ['not-a-repository', /not a git repository/i],
  ['destination-exists', /already exists and is not an empty directory/i],
]);

/**
 * A Git operation that failed. `reason` is one of the {@link GIT_FAILURES} classes, `timeout`, or
 * `error`; the message holds the meaningful line of what Git said, redacted.
 */
class GitError extends Error {
  constructor(message, { reason = 'error', code = -1 } = {}) {
    super(redactSensitiveText(message));
    this.name = 'GitError';
    this.reason = reason;
    this.code = code;
  }
}

const failureReason = (output) => GIT_FAILURES.find(([, pattern]) => pattern.test(output))?.[0] ?? 'error';

const meaningfulLine = (output) => {
  const lines = `${output ?? ''}`
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.find((line) => /^(error|fatal|remote: error|CONFLICT|!)/i.test(line)) ?? lines.pop() ?? 'no output';
};

/**
 * The URL a repository reference names. An `owner/repo` slug names a GitHub repository over HTTPS;
 * a URL, an scp-like SSH address and a local path stay as given, without the user info of an
 * HTTP(S) URL, so a credential embedded in a reference never travels further.
 * @param {string} reference - `owner/repo`, a clone URL, an SSH address or a path.
 * @returns {string}
 * @throws {Error} When the reference names nothing Git can reach.
 */
const remoteUrlFactory = (reference) => {
  const value = `${reference ?? ''}`.trim();
  if (/^https?:\/\//i.test(value)) return value.replace(/^(https?:\/\/)[^/@\s]*@/i, '$1');
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) || /^[^/\s:@]+@[^:\s]+:\S/.test(value)) return value;
  if (value && (nodePath.isAbsolute(value) || value.startsWith('./') || value.startsWith('../'))) return value;
  if (/^[\w.-]+\/[\w.-]+$/.test(value)) return `https://github.com/${value}`;
  throw new Error(`[git] '${value}' is not an owner/repo reference or a clone URL`);
};

/**
 * The `owner/repo` of a GitHub remote, over HTTPS or SSH.
 * @param {string} url - A remote URL.
 * @returns {string} The slug, or '' when the remote is not on GitHub.
 */
const githubSlug = (url) => {
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(
      `${url ?? ''}`.trim(),
    );
  return match ? `${match[1]}/${match[2]}` : '';
};

/** How a URL is reported: its GitHub slug, or the URL without user info. */
const remoteLabel = (url) => githubSlug(url) || redactSensitiveText(`${url ?? ''}`);

/** The host part of a remote, for the trace. */
const remoteHost = (url) => {
  const value = `${url ?? ''}`;
  try {
    return new URL(value).hostname;
  } catch {
    return /^[^@\s]+@([^:\s]+):/.exec(value)?.[1] ?? 'local';
  }
};

/** The SSH forms of a GitHub remote. */
const GITHUB_SSH_PREFIXES = Object.freeze(['git@github.com:', 'ssh://git@github.com/']);

/**
 * The variables that authenticate Git to a remote, appended after the `GIT_CONFIG_*` entries of
 * `env` so none of those is replaced. With a credential, a GitHub remote is reached over HTTPS, an
 * SSH one included, for this command only. Without a GitHub remote and a credential, they only keep
 * Git from prompting.
 * @param {string} [url] - The remote the command reaches.
 * @param {object} [options]
 * @param {string} [options.token] - A token for this operation only.
 * @param {NodeJS.ProcessEnv} [options.env] - The environment the variables extend.
 * @returns {{credential: string, variables: Object<string, string>}} `credential` names the source of the
 *   credential, or `none`.
 */
const gitAuth = (url, { token, env = process.env } = {}) => {
  const ssh = GITHUB_SSH_PREFIXES.some((prefix) => `${url ?? ''}`.startsWith(prefix));
  const credential = url && (ssh || isGithubHttpsUrl(url)) ? githubCredential({ token }) : null;
  const variables = { GIT_TERMINAL_PROMPT: '0' };
  if (!credential) return { credential: 'none', variables };
  const origin = ssh ? 'https://github.com' : new URL(url).origin;
  const offset = Number.parseInt(env.GIT_CONFIG_COUNT, 10) || 0;
  const entries = [
    ...(ssh ? GITHUB_SSH_PREFIXES.map((prefix) => [`url.${origin}/.insteadOf`, prefix]) : []),
    [`credential.${origin}.helper`, ''],
    [`http.${origin}/.extraheader`, ''],
    [
      `http.${origin}/.extraheader`,
      `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${credential.token}`).toString('base64')}`,
    ],
  ];
  entries.forEach(([key, value], index) => {
    variables[`GIT_CONFIG_KEY_${offset + index}`] = key;
    variables[`GIT_CONFIG_VALUE_${offset + index}`] = value;
  });
  variables.GIT_CONFIG_COUNT = `${offset + entries.length}`;
  return { credential: credential.source, variables };
};

/**
 * Runs Git with an argument vector through the process boundary.
 * @param {string[]} args
 * @param {object} [options]
 * @param {string} [options.cwd]
 * @param {string} [options.remote] - The remote URL the command reaches; it selects the credential.
 * @param {string} [options.token] - A token for this operation only.
 * @param {NodeJS.ProcessEnv} [options.env] - The environment of Git; this process's by default.
 * @param {string} [options.input] - Written to the stdin of Git.
 * @param {boolean} [options.allowFailure] - Return a failed result instead of throwing.
 * @param {number} [options.timeoutMs]
 * @returns {{code:number, stdout:string, stderr:string}}
 * @throws {GitError}
 */
const runGit = (args, { cwd, remote, token, env: base = process.env, input, allowFailure = false, timeoutMs } = {}) => {
  const env = { ...base, ...gitAuth(remote, { token, env: base }).variables };
  let result;
  try {
    result = runCommandSync('git', args, { cwd, env, input, timeoutMs, silentOnError: true, disableLog: true });
  } catch (error) {
    if (!(error instanceof ShellExecError)) throw error;
    throw new GitError(`git ${args[0]}: ${meaningfulLine(error.stderr || error.message)}`, {
      reason: /timeout/.test(error.stderr || error.message) ? 'timeout' : 'error',
    });
  }
  if (result.code === 0 || allowFailure) return result;
  const output = `${result.stderr}\n${result.stdout}`;
  throw new GitError(`git ${args[0]}: ${meaningfulLine(output)}`, { reason: failureReason(output), code: result.code });
};

/** The trimmed output of a Git command; '' when it fails and `allowFailure` is set. */
const gitOutput = (args, options) => {
  const result = runGit(args, options);
  return result.code === 0 ? result.stdout.trim() : '';
};

/** A branch name Git accepts, never read as an option. */
/**
 * Runs git in a repository that this process did not create, whoever owns it: `safe.directory` names only that
 * repository.
 * @param {string} cwd - The repository.
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string} The trimmed output.
 */
const safeGitOutput = (cwd, args, env) =>
  gitOutput(['-c', `safe.directory=${nodePath.resolve(cwd)}`, ...args], { cwd, env });

/**
 * {@link runGit} in a repository whatever its owner, with the output untrimmed: file contents read back exactly.
 * @param {string} cwd - The repository.
 * @param {string[]} args
 * @param {object} [options] - {@link runGit} options.
 * @returns {{code: number, stdout: string, stderr: string}}
 */
const safeRunGit = (cwd, args, options = {}) =>
  runGit(['-c', `safe.directory=${nodePath.resolve(cwd)}`, ...args], { ...options, cwd });

/**
 * Fetches exactly one revision of a repository into `dir` and checks it out detached. The credential reaches the
 * fetch only; no remote is configured.
 * @param {string} dir - An empty directory.
 * @param {string} repository - `owner/repo`, a clone URL or a path.
 * @param {string} revision - A commit, or `HEAD` for the default branch tip.
 */
const fetchRevision = (dir, repository, revision) => {
  const url = remoteUrlFactory(repository);
  safeGitOutput(dir, ['init', '-q']);
  runGit(['-c', `safe.directory=${nodePath.resolve(dir)}`, 'fetch', '-q', '--depth', '1', '--', url, revision], {
    cwd: dir,
    remote: url,
  });
  safeGitOutput(dir, ['checkout', '-q', '--detach', 'FETCH_HEAD']);
};

const refName = (name, what = 'branch') => {
  const value = `${name ?? ''}`.trim();
  if (!value || value.startsWith('-') || /\.\.|[\s~^:?*[\\]|@\{|\.lock$|\/$/.test(value))
    throw new GitError(`[git] '${value}' is not a valid ${what} name`, { reason: 'invalid-ref' });
  return value;
};

const remoteName = (name) => {
  const value = `${name ?? ''}`.trim();
  if (!/^[A-Za-z0-9][\w.-]*$/.test(value)) throw new GitError(`[git] '${value}' is not a valid remote name`);
  return value;
};

const trace = (operation, context, run) => traceOperation(logger, `git ${operation}`, context, run);

/**
 * The root of the work tree a path belongs to.
 * @param {string} [dir='.']
 * @returns {string}
 * @throws {GitError} `not-a-repository` when the path is in none.
 */
const repositoryRoot = (dir = '.') => gitOutput(['rev-parse', '--show-toplevel'], { cwd: dir });

/** The checked out branch, or '' on a detached HEAD. */
const currentBranch = (dir = '.') => gitOutput(['branch', '--show-current'], { cwd: dir });

/** The commit HEAD names, or '' before the first commit. */
const headRevision = (dir = '.') =>
  gitOutput(['rev-parse', '--verify', '-q', 'HEAD'], { cwd: dir, allowFailure: true });

/** The commit `count` first-parent steps before HEAD, or '' when the history is shorter. */
const firstParentRevision = (dir = '.', count = 1) =>
  gitOutput(['rev-parse', '--verify', '-q', `HEAD~${Math.max(1, Number.parseInt(count, 10) || 1)}^{commit}`], {
    cwd: dir,
    allowFailure: true,
  });

const configValue = (dir, key) => gitOutput(['config', '--get', key], { cwd: dir, allowFailure: true });

/**
 * The configured URL of a remote, as `.git/config` holds it.
 * @param {string} [dir='.']
 * @param {string} [remote='origin']
 * @returns {string} '' when the remote is not configured.
 */
const remoteUrl = (dir = '.', remote = 'origin') => configValue(dir, `remote.${remoteName(remote)}.url`);

/** The remote and branch the current branch tracks, each '' when not configured. */
const upstreamOf = (dir, branch) => ({
  remote: branch ? configValue(dir, `branch.${branch}.remote`) : '',
  branch: branch ? configValue(dir, `branch.${branch}.merge`).replace(/^refs\/heads\//, '') : '',
});

/** The configured remote whose URL is exactly `url`, or ''. */
const remoteFor = (dir, url) => {
  const listed = gitOutput(['config', '--get-regexp', '^remote\\..*\\.url$'], { cwd: dir, allowFailure: true });
  for (const line of listed.split('\n').filter(Boolean)) {
    const [key, ...value] = line.split(' ');
    if (value.join(' ') === url) return key.slice('remote.'.length, -'.url'.length);
  }
  return '';
};

const isEmptyDirectory = (target) => fs.statSync(target).isDirectory() && fs.readdirSync(target).length === 0;

/**
 * Clones a repository into a directory that does not exist or is empty. An existing directory is
 * replaced only when `replace` is set: the clone lands beside it first and takes its place once it
 * succeeded, so a failed clone leaves the directory as it was.
 * @param {object} params
 * @param {string} params.repository - `owner/repo`, a clone URL or a path.
 * @param {string} [params.destination] - The checkout; the repository name (`<name>.git` when bare) in `cwd` by default.
 * @param {string} [params.cwd] - Where a relative destination resolves.
 * @param {string} [params.branch] - The branch to check out instead of the default one.
 * @param {boolean} [params.bare]
 * @param {number} [params.depth] - Shallow history depth.
 * @param {string[]} [params.sparse] - Only these directories are checked out.
 * @param {boolean} [params.replace] - Replace an existing destination.
 * @param {string} [params.token] - A token for this operation only.
 * @returns {{path: string, revision: string}}
 */
const cloneRepository = ({
  repository,
  destination = '',
  cwd = process.cwd(),
  branch = '',
  bare = false,
  depth = 0,
  sparse = [],
  replace = false,
  token,
}) => {
  const url = remoteUrlFactory(repository);
  const name = nodePath.basename(url.replace(/[/:]+$/, '')).replace(/\.git$/, '');
  const target = nodePath.resolve(cwd, destination || (bare ? `${name}.git` : name));
  return trace(
    'clone',
    { repository: remoteLabel(url), path: target, remoteHost: remoteHost(url), ref: branch },
    (record) => {
      const existed = fs.existsSync(target);
      const occupied = existed && !isEmptyDirectory(target);
      if (occupied && !replace)
        throw new GitError(`[git] clone refuses ${target}: it exists; replace it explicitly`, {
          reason: 'destination-exists',
        });
      if (
        occupied &&
        (target === nodePath.parse(target).root ||
          `${process.cwd()}${nodePath.sep}`.startsWith(`${target}${nodePath.sep}`))
      )
        throw new GitError(`[git] clone refuses to replace ${target}: it is the root or holds the working directory`);
      const staging = occupied ? `${target}.clone-${process.pid}-${Date.now()}` : target;
      fs.mkdirpSync(nodePath.dirname(target));
      record.credential = gitAuth(url, { token }).credential;
      try {
        runGit(
          [
            'clone',
            '--quiet',
            ...(bare ? ['--bare'] : []),
            ...(branch ? ['--branch', refName(branch)] : []),
            ...(depth ? ['--depth', `${Number.parseInt(depth, 10)}`] : []),
            ...(sparse.length ? ['--no-checkout'] : []),
            '--',
            url,
            staging,
          ],
          { remote: url, token },
        );
        if (sparse.length) {
          runGit(['sparse-checkout', 'set', '--', ...sparse], { cwd: staging });
          runGit(['checkout', '--quiet'], { cwd: staging });
        }
      } catch (error) {
        if (staging !== target || !existed) fs.removeSync(staging);
        throw error;
      }
      if (staging !== target) {
        const previous = `${target}.replaced-${process.pid}-${Date.now()}`;
        fs.renameSync(target, previous);
        fs.renameSync(staging, target);
        fs.removeSync(previous);
        record.replaced = true;
      }
      record.to = gitOutput(['rev-parse', 'HEAD'], { cwd: target, allowFailure: true });
      return { path: target, revision: record.to };
    },
  );
};

/**
 * Fetches a remote of a checkout into its remote-tracking refs. The working tree and the branches
 * stay as they are.
 * @param {object} [params]
 * @param {string} [params.path='.']
 * @param {string} [params.remote='origin']
 * @param {string} [params.branch] - Only this branch.
 * @param {boolean} [params.prune] - Drop the tracking refs of branches the remote no longer has.
 * @param {string} [params.token]
 * @returns {{remote: string, branch: string}}
 */
const fetchRepository = ({ path: dir = '.', remote = 'origin', branch = '', prune = false, token } = {}) => {
  const name = remoteName(remote);
  const url = remoteUrl(dir, name);
  return trace(
    'fetch',
    { repository: remoteLabel(url), path: nodePath.resolve(dir), remoteHost: remoteHost(url), ref: branch },
    (record) => {
      if (!url) throw new GitError(`[git] ${dir} has no remote '${name}'`, { reason: 'missing-remote' });
      record.credential = gitAuth(url, { token }).credential;
      runGit(['fetch', '--quiet', ...(prune ? ['--prune'] : []), name, ...(branch ? [refName(branch)] : [])], {
        cwd: dir,
        remote: url,
        token,
      });
      return { remote: name, branch };
    },
  );
};

/**
 * The fetch source of a checkout: a repository it names, else the remote it tracks.
 * @returns {{url: string, source: string, branch: string}} `source` is the remote name, or the URL.
 */
const fetchSource = (dir, { repository, remote, branch }) => {
  const current = currentBranch(dir);
  const upstream = upstreamOf(dir, current);
  if (repository) {
    const url = remoteUrlFactory(repository);
    return { url, source: remoteFor(dir, url) || url, branch: refName(branch || upstream.branch || current) };
  }
  const name = remoteName(remote || upstream.remote || 'origin');
  const url = remoteUrl(dir, name);
  if (!url) throw new GitError(`[git] ${dir} has no remote '${name}': name a repository`, { reason: 'missing-remote' });
  const target = branch || (name === upstream.remote ? upstream.branch : '') || current;
  if (!target) throw new GitError(`[git] ${dir} is on no branch: name one`, { reason: 'missing-ref' });
  return { url, source: name, branch: refName(target) };
};

/**
 * Fast-forwards the current branch to a remote branch. It never merges, never rebases and never
 * replaces: a diverged history fails as `non-fast-forward`, and local changes the update would
 * overwrite fail as `conflict`, both leaving the checkout as it was.
 *
 * The source is `repository` when given, else the remote the branch tracks (`remote` overrides
 * it). The branch is `branch`, else the upstream branch, else the current branch name.
 * @param {object} [params]
 * @param {string} [params.path='.']
 * @param {string} [params.repository]
 * @param {string} [params.remote]
 * @param {string} [params.branch]
 * @param {string} [params.token]
 * @returns {{from: string, to: string, updated: boolean}}
 */
const pullRepository = ({ path: dir = '.', repository = '', remote = '', branch = '', token } = {}) =>
  trace('pull', { path: nodePath.resolve(dir) }, (record) => {
    if (!currentBranch(dir))
      throw new GitError(`[git] ${dir} is on a detached HEAD: check out the branch to update`, {
        reason: 'missing-ref',
      });
    const source = fetchSource(dir, { repository, remote, branch });
    Object.assign(record, {
      repository: remoteLabel(source.url),
      remoteHost: remoteHost(source.url),
      ref: source.branch,
      credential: gitAuth(source.url, { token }).credential,
      from: headRevision(dir),
    });
    runGit(['fetch', '--quiet', source.source, source.branch], { cwd: dir, remote: source.url, token });
    runGit(['merge', '--ff-only', '--quiet', 'FETCH_HEAD'], { cwd: dir });
    record.to = headRevision(dir);
    return { from: record.from, to: record.to, updated: record.from !== record.to };
  });

/**
 * Publishes HEAD to a branch of a remote and returns the published commit. It never forces unless
 * asked: `forceWithLease` replaces the remote branch only while it still holds what the
 * remote-tracking ref last saw, and `force` replaces it whatever it holds.
 *
 * The destination is `repository` when given (a configured remote with exactly that URL is used by
 * name, so its tracking refs follow), else `remote`, else the remote the branch tracks, else
 * `origin`. The branch is `branch`, else the current branch name.
 * @param {object} [params]
 * @param {string} [params.path='.']
 * @param {string} [params.repository]
 * @param {string} [params.remote]
 * @param {string} [params.branch]
 * @param {boolean} [params.force]
 * @param {boolean} [params.forceWithLease]
 * @param {string} [params.delete] - Delete this branch of the remote instead.
 * @param {string} [params.token]
 * @returns {{remote: string, branch: string, revision: string}} `revision` is '' for a deletion.
 */
const pushRepository = ({
  path: dir = '.',
  repository = '',
  remote = '',
  branch = '',
  force = false,
  forceWithLease = false,
  delete: deleted = '',
  token,
} = {}) =>
  trace('push', { path: nodePath.resolve(dir) }, (record) => {
    if (force && forceWithLease) throw new GitError('[git] push takes force or forceWithLease, not both');
    const current = currentBranch(dir);
    let url;
    let destination;
    if (repository) {
      url = remoteUrlFactory(repository);
      destination = remoteFor(dir, url) || url;
    } else {
      destination = remoteName(remote || upstreamOf(dir, current).remote || 'origin');
      url = remoteUrl(dir, destination);
      if (!url)
        throw new GitError(`[git] ${dir} has no remote '${destination}': name a repository`, {
          reason: 'missing-remote',
        });
    }
    if (!deleted && !branch && !current)
      throw new GitError(`[git] ${dir} is on a detached HEAD: name the branch to push`, { reason: 'missing-ref' });
    const target = refName(deleted || branch || current);
    Object.assign(record, {
      repository: remoteLabel(url),
      remoteHost: remoteHost(url),
      ref: target,
      credential: gitAuth(url, { token }).credential,
      mode: deleted ? 'delete' : force ? 'force' : forceWithLease ? 'force-with-lease' : 'fast-forward',
    });
    if (deleted) {
      runGit(['push', '--porcelain', destination, '--delete', target], { cwd: dir, remote: url, token });
      if (destination !== url)
        runGit(['update-ref', '-d', `refs/remotes/${destination}/${target}`], { cwd: dir, allowFailure: true });
      return { remote: remoteLabel(url), branch: target, revision: '' };
    }
    let lease = [];
    if (forceWithLease) {
      if (destination === url)
        throw new GitError(
          `[git] force-with-lease needs a configured remote for ${remoteLabel(url)}; its tracking ref is the lease`,
          {
            reason: 'stale-lease',
          },
        );
      const seen = gitOutput(['rev-parse', '--verify', '-q', `refs/remotes/${destination}/${target}`], {
        cwd: dir,
        allowFailure: true,
      });
      lease = [`--force-with-lease=refs/heads/${target}:${seen}`];
    }
    record.to = headRevision(dir);
    runGit(['push', '--porcelain', ...(force ? ['--force'] : []), ...lease, destination, `HEAD:refs/heads/${target}`], {
      cwd: dir,
      remote: url,
      token,
    });
    if (githubSlug(url)) record.commitUrl = `https://github.com/${githubSlug(url)}/commit/${record.to}`;
    return { remote: remoteLabel(url), branch: target, revision: record.to };
  });

/**
 * The default branch of a remote repository, read from the remote itself.
 * @param {string} repository - `owner/repo`, a clone URL or a path.
 * @param {object} [options]
 * @param {string} [options.token]
 * @returns {string}
 * @throws {GitError} When the remote names none: empty, unreachable or refused.
 */
const defaultBranch = (repository, { token } = {}) => {
  const url = remoteUrlFactory(repository);
  const result = runGit(['ls-remote', '--symref', '--', url, 'HEAD'], { remote: url, token, allowFailure: true });
  const branch = /^ref:\s*refs\/heads\/(\S+)\tHEAD$/m.exec(result.stdout)?.[1];
  if (!branch)
    throw new GitError(
      `[git] cannot read the default branch of ${remoteLabel(url)}; it may be empty, unreachable, or need credentials: ${meaningfulLine(result.stderr)}`,
      { reason: result.code === 0 ? 'missing-ref' : failureReason(result.stderr) },
    );
  return branch;
};

/**
 * The commit a branch of a remote repository points at, read from the remote.
 * @param {string} repository - `owner/repo`, a clone URL or a path.
 * @param {string} branch
 * @param {object} [options]
 * @param {string} [options.token]
 * @returns {string} '' when the remote has no such branch.
 * @throws {GitError} When the remote is unreachable or refuses the read.
 */
const branchHead = (repository, branch, { token } = {}) => {
  const url = remoteUrlFactory(repository);
  const { stdout } = runGit(['ls-remote', '--', url, `refs/heads/${refName(branch)}`], { remote: url, token });
  return /^([0-9a-f]{40})\t/m.exec(stdout)?.[1] ?? '';
};

/**
 * Whether a remote repository answers with at least one ref.
 * @param {string} repository
 * @returns {boolean}
 */
const isReachable = (repository) => {
  let url;
  try {
    url = remoteUrlFactory(repository);
  } catch {
    return false;
  }
  return /^[0-9a-f]{40}\t/m.test(runGit(['ls-remote', '--', url, 'HEAD'], { remote: url, allowFailure: true }).stdout);
};

/**
 * The commit a branch of a checkout's remote points at, read from the remote, so a push that left no
 * remote-tracking ref still counts.
 * @param {object} params
 * @param {string} [params.path='.']
 * @param {string} params.branch
 * @param {string} [params.remote='origin']
 * @returns {string} '' when the remote is unreachable or has no such branch.
 */
const remoteHead = ({ path: dir = '.', branch, remote = 'origin' }) => {
  const url = remoteUrl(dir, remote);
  if (!url) return '';
  const { stdout } = runGit(['ls-remote', '--', remote, `refs/heads/${refName(branch)}`], {
    cwd: dir,
    remote: url,
    allowFailure: true,
  });
  return /^([0-9a-f]{40})\t/m.exec(stdout)?.[1] ?? '';
};

/**
 * Commits the staged changes. The index is never changed.
 * @param {object} params
 * @param {string} [params.path='.']
 * @param {string} [params.message] - Required unless `amend`.
 * @param {boolean} [params.empty] - Commit with nothing staged.
 * @param {boolean} [params.amend] - Amend the last commit, keeping its message.
 * @returns {{revision: string}}
 */
const commitChanges = ({ path: dir = '.', message = '', empty = false, amend = false }) =>
  trace('commit', { path: nodePath.resolve(dir), mode: amend ? 'amend' : empty ? 'empty' : 'staged' }, (record) => {
    if (!amend && !`${message}`.trim()) throw new GitError('[git] a commit needs a message');
    runGit(
      [
        'commit',
        '--quiet',
        ...(empty ? ['--allow-empty'] : []),
        ...(amend ? ['--amend', '--no-edit'] : ['--file', '-']),
      ],
      { cwd: dir, ...(amend ? {} : { input: message }) },
    );
    record.to = headRevision(dir);
    return { revision: record.to };
  });

/**
 * Declares a path safe for Git once: a document root chowned to a web server user is refused
 * until it is.
 * @param {string} dir - The repository; a relative path resolves against the working directory.
 */
const declareSafeDirectory = (dir) => {
  const target = nodePath.resolve(dir);
  const declared = gitOutput(['config', '--global', '--get-all', 'safe.directory'], { allowFailure: true });
  if (declared.split('\n').some((entry) => entry.trim() === target)) return;
  runGit(['config', '--global', '--add', 'safe.directory', target]);
};

/**
 * Points `origin` at a repository, keeping SSH when a GitHub origin uses SSH, and HTTPS otherwise.
 * An origin that already names the repository stays as it is.
 * @param {object} params
 * @param {string} [params.path='.']
 * @param {string} params.repository - `owner/repo` or a GitHub URL.
 */
const setOrigin = ({ path: dir = '.', repository }) => {
  const slug = githubSlug(remoteUrlFactory(repository));
  if (!slug) throw new GitError(`[git] '${repository}' names no GitHub repository`);
  const current = remoteUrl(dir);
  if (githubSlug(current) === slug) return;
  const url = current.startsWith('git@github.com:') ? `git@github.com:${slug}.git` : `https://github.com/${slug}.git`;
  runGit(['remote', current ? 'set-url' : 'add', 'origin', url], { cwd: dir });
  logger.info('git origin', { path: dir, repository: slug });
};

/**
 * The commit identity of this host: `user.name` from the repository owner, `user.email` from `GITHUB_EMAIL`.
 * @returns {Array<[string, string]>} Set `git config` entries.
 */
const gitIdentity = () =>
  Object.entries({
    'user.name': repositoryIdentityFactory().owner,
    'user.email': process.env.GITHUB_EMAIL,
  }).filter(([, value]) => value);

/**
 * Initializes a git repository at a path, or keeps the one there, and sets the commit identity and `origin`.
 * @param {{path: string, origin?: string}} options - The repository path, and `owner/repo` or a clone URL.
 * @returns {void}
 */
const initLocalRepo = ({ path: repoPath, origin }) => {
  const dir = nodePath.resolve(repoPath);
  // The web server user owns a document root; git refuses another owner's tree until it is declared safe.
  declareSafeDirectory(dir);
  if (!fs.existsSync(`${dir}/.git`)) {
    fs.mkdirpSync(dir);
    runGit(['init', '--quiet', dir]);
  }
  for (const [key, value] of gitIdentity()) runGit(['config', key, value], { cwd: dir });
  runGit(['config', 'core.filemode', 'false'], { cwd: dir });
  if (!origin) return;
  const url = remoteUrlFactory(origin);
  const current = remoteUrl(dir);
  if (current !== url) runGit(['remote', current ? 'set-url' : 'add', 'origin', url], { cwd: dir });
};

export {
  CREDENTIAL_FILES,
  GITHUB_HOSTS,
  GitError,
  REPOSITORY_DEFAULTS,
  branchHead,
  cloneRepository,
  commitChanges,
  credentialFileToken,
  currentBranch,
  declareSafeDirectory,
  defaultBranch,
  fetchRepository,
  fetchRevision,
  firstParentRevision,
  gitAuth,
  gitIdentity,
  gitOutput,
  githubCredential,
  githubSlug,
  githubUrlFactory,
  headRevision,
  initLocalRepo,
  isGithubHttpsUrl,
  isReachable,
  meaningfulLine,
  pullRepository,
  pushRepository,
  refName,
  remoteHead,
  remoteHost,
  remoteLabel,
  remoteName,
  remoteUrl,
  remoteUrlFactory,
  repositoryIdentityFactory,
  repositoryRoot,
  runGit,
  safeGitOutput,
  safeRunGit,
  setOrigin,
};
