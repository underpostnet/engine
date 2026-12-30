/**
 * The Git bundles that carry the source pair of a deployment set to a fleet node, in the body of its `deployment-set`
 * request. The sender reads each pinned commit into a mirror of its private repository and writes one bundle of that
 * commit, thin against the commit the node holds when the mirror holds it too. A node without such a commit gets the
 * pinned commit alone: no node receives the history of a repository. The node checks each bundle and fetches the commit
 * from it. No node reads GitHub for its pair, so no node needs a GitHub credential for it. The sender scans
 * every object of each bundle: a private key or a GitHub token that GitHub accepts stops the pair before any transfer.
 * @module packages/underpost-cli/src/server/git/source-bundle.js
 * @namespace SourceBundle
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import nodePath from 'node:path';
import { pathToFileURL } from 'node:url';
import { remoteUrlFactory, runGit, safeRunGit } from '@underpostnet/runtime/git';
import { storageRootsFactory } from '@underpostnet/runtime/storage';
import { ownedDirectory, receiveParts, requireFreeSpace } from '../auth/request-body.js';
import { tokenState } from '../github/github-client.js';

/** The checkouts of a deployment set, in the order of their bundles in the body. */
const SOURCE_BUNDLE_ORDER = Object.freeze(['engine', 'enginePrivate']);

/** The root-owned directory of the bundles of a `deployment-set` request on a node, one directory per request. */
const SOURCE_BUNDLE_ROOT = '/var/lib/underpost/source-bundles';

/** The free space the bundles of one request leave on their file system. */
const SOURCE_BUNDLE_FREE_RESERVE = 1024 ** 3;

/** The longest time the bundles of one request may take to arrive. */
const SOURCE_BUNDLE_DEADLINE_MS = 30 * 60 * 1000;

const COMMIT = /^[0-9a-f]{40}$/;

const refusal = (message) => Object.assign(new Error(`[source-bundle] ${message}`), { expected: true, code: 3 });

/** A Git process with no global, system or environment configuration. */
const isolatedEnv = () => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/.test(key)),
  ),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
});

/** The SHA-256 of a file, read in chunks. */
const sha256Of = (file) => {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    for (let read = fs.readSync(fd, buffer); read > 0; read = fs.readSync(fd, buffer))
      hash.update(buffer.subarray(0, read));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
};

/** A GitHub credential in a tracked file: a token assignment with a value, or a GitHub token format. */
const GITHUB_CREDENTIAL_PATTERN =
  '^[[:space:]]*(export[[:space:]]+)?(GITHUB_TOKEN|GH_TOKEN)[[:space:]]*=[[:space:]]*[^[:space:]#]|(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,}';

/** Private key material in a file: the start of a PEM or OpenSSH private key block, or an age identity. */
const PRIVATE_KEY_PATTERN = '-----BEGIN ([A-Z0-9]+ )*PRIVATE KEY-----|AGE-SECRET-KEY-1[0-9A-Z]{58}';

const TOKEN_ASSIGNMENT = /^[ \t]*(?:export[ \t]+)?(?:GITHUB_TOKEN|GH_TOKEN)[ \t]*=[ \t]*["']?([^\s"'#]+)/gm;
const TOKEN_FORMAT = /(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,}/g;
const PRIVATE_KEY_BLOCK = /-----BEGIN ((?:[A-Z0-9]+ )*)PRIVATE KEY-----[\s\S]*?-----END \1PRIVATE KEY-----/g;
const AGE_IDENTITY = /AGE-SECRET-KEY-1[0-9A-Z]{58}/;

/** The objects of one `git grep` call: far below the argument limit of a process. */
const GREP_BATCH = 2000;

/**
 * The GitHub token values of a text: the value of each token assignment and each GitHub token format.
 * @param {string} text
 * @returns {Set<string>}
 * @memberof SourceBundle
 */
const githubTokensOf = (text) =>
  new Set([...[...text.matchAll(TOKEN_ASSIGNMENT)].map((match) => match[1]), ...(text.match(TOKEN_FORMAT) ?? [])]);

/**
 * The public id of a token: the first 8 hex digits of its SHA-256. Logs and refusals name this id, never the value.
 * @param {string} token
 * @returns {string}
 * @memberof SourceBundle
 */
const tokenId = (token) => crypto.createHash('sha256').update(token).digest('hex').slice(0, 8);

/** Whether a private key block holds a key: Node reads it, it needs a passphrase, or it is an OpenSSH key. */
const isPrivateKey = (block) => {
  if (block.startsWith('-----BEGIN OPENSSH PRIVATE KEY-----')) {
    const body = block.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');
    return Buffer.from(body, 'base64').subarray(0, 15).toString('latin1') === 'openssh-key-v1\0';
  }
  try {
    crypto.createPrivateKey(block);
    return true;
  } catch (error) {
    return error.code === 'ERR_MISSING_PASSPHRASE';
  }
};

/** The object count in the pack of a bundle file: the pack follows the first empty line of the header. */
const packObjectCount = (file) => {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(1024 * 1024);
    const read = fs.readSync(fd, head, 0, head.length, 0);
    const at = head.subarray(0, read).indexOf('\n\nPACK');
    if (at < 0 || at + 14 > read) throw refusal(`${file} is no Git bundle with a pack`);
    return head.readUInt32BE(at + 10);
  } finally {
    fs.closeSync(fd);
  }
};

/**
 * The credential material of a bundle: each GitHub token value and each private key in the blobs it carries. The scan
 * reads the objects the bundle was written from, and their count must equal the object count of its pack. The result
 * holds token values: a caller names {@link tokenId} only.
 * @param {{gitDir: string, branch: string, basis: string|null, file: string}} params
 * @returns {{objects: number, blobs: number, findings: Array<{path: string, kind: string, token?: string}>}}
 * @memberof SourceBundle
 */
const bundleCredentials = ({ gitDir, branch, basis, file }) => {
  const env = isolatedEnv();
  const git = (args, options = {}) => runGit([`--git-dir=${gitDir}`, ...args], { env, ...options });
  const listed = git(['rev-list', '--objects', `refs/heads/${branch}`, ...(basis ? [`^${basis}`] : [])])
    .stdout.split('\n')
    .filter(Boolean);
  const packed = packObjectCount(file);
  if (listed.length !== packed)
    throw refusal(`${file} holds ${packed} objects, but the scan read ${listed.length}: it is not sent`);
  const paths = new Map(
    listed.map((line) => {
      const at = line.indexOf(' ');
      return at < 0 ? [line, ''] : [line.slice(0, at), line.slice(at + 1)];
    }),
  );
  const blobs = git(['cat-file', '--batch-check=%(objecttype) %(objectname)'], {
    input: `${[...paths.keys()].join('\n')}\n`,
  })
    .stdout.split('\n')
    .filter((line) => line.startsWith('blob '))
    .map((line) => line.slice(5));
  const findings = [];
  for (let at = 0; at < blobs.length; at += GREP_BATCH) {
    const found = git(
      [
        'grep',
        '-l',
        '-I',
        '-E',
        '-e',
        GITHUB_CREDENTIAL_PATTERN,
        '-e',
        PRIVATE_KEY_PATTERN,
        ...blobs.slice(at, at + GREP_BATCH),
      ],
      { allowFailure: true },
    );
    // git grep exits 1 when nothing matches; any other failure leaves the answer unknown.
    if (found.code > 1) throw new Error(`[source-bundle] git grep cannot read ${gitDir}: ${found.stderr}`.trim());
    for (const oid of found.stdout.split('\n').filter(Boolean)) {
      const text = git(['cat-file', 'blob', oid]).stdout;
      const path = paths.get(oid) || oid;
      for (const token of githubTokensOf(text)) findings.push({ path, kind: 'github-token', token });
      const keys = [...text.matchAll(PRIVATE_KEY_BLOCK)].filter(([block]) => isPrivateKey(block));
      if (keys.length || AGE_IDENTITY.test(text)) findings.push({ path, kind: 'private-key' });
    }
  }
  return { objects: listed.length, blobs: blobs.length, findings };
};

/**
 * The tracked files of a commit of a checkout that hold a GitHub credential, whoever owns the checkout. A pair that
 * holds one is never sent: each node would receive the credential. Names only, never a value. A read error throws.
 * @param {{dir: string, commit?: string}} params
 * @returns {string[]}
 * @memberof SourceBundle
 */
const credentialFiles = ({ dir, commit = 'HEAD' }) => {
  const found = safeRunGit(dir, ['grep', '-l', '-I', '-E', GITHUB_CREDENTIAL_PATTERN, commit, '--', '.'], {
    env: isolatedEnv(),
    allowFailure: true,
  });
  // git grep exits 1 when nothing matches; any other failure leaves the answer unknown.
  if (found.code > 1)
    throw new Error(`[source-bundle] git grep cannot read ${dir} at ${commit}: ${found.stderr}`.trim());
  return `${found.stdout ?? ''}`
    .split('\n')
    .filter(Boolean)
    .map((line) => line.slice(line.indexOf(':') + 1))
    .sort();
};

/**
 * The mirror of a repository on the sender: a bare repository in the cache root, fetched from the private remote with
 * the credential of the sender. Its branch then stands at the pinned commit, which the remote branch must hold: a
 * signed plan keeps its pair after the channel moved.
 * @param {{repository: string, branch: string, commit: string, root?: string, resolveUrl?: Function}} checkout
 * @returns {string} The Git directory.
 * @memberof SourceBundle
 */
const mirrorOf = ({
  repository,
  branch,
  commit,
  root = nodePath.join(storageRootsFactory().cacheRoot, 'source-mirrors'),
  resolveUrl = remoteUrlFactory,
}) => {
  const gitDir = nodePath.join(root, `${repository.replace('/', '__')}.git`);
  const env = isolatedEnv();
  if (!fs.existsSync(gitDir)) {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    runGit(['init', '-q', '--bare', gitDir], { env });
  }
  const url = resolveUrl(repository);
  runGit(
    [`--git-dir=${gitDir}`, 'fetch', '--quiet', '--no-tags', '--', url, `+refs/heads/${branch}:refs/heads/${branch}`],
    {
      env,
      remote: url,
    },
  );
  const ref = `refs/heads/${branch}`;
  if (
    runGit([`--git-dir=${gitDir}`, 'merge-base', '--is-ancestor', commit, ref], { env, allowFailure: true }).code !== 0
  )
    throw refusal(`${repository} ${branch} does not hold ${commit}`);
  runGit([`--git-dir=${gitDir}`, 'update-ref', ref, commit], { env });
  return gitDir;
};

/**
 * Whether a commit of a mirror holds a file.
 * @param {{gitDir: string, commit: string, path: string}} params
 * @returns {boolean}
 * @memberof SourceBundle
 */
const commitHolds = ({ gitDir, commit, path }) =>
  runGit([`--git-dir=${gitDir}`, 'cat-file', '-e', `${commit}:${path}`], { env: isolatedEnv(), allowFailure: true })
    .code === 0;

/**
 * The basis of a thin bundle: the commit the node holds when the mirror holds it as an ancestor of the pinned commit.
 * A node that holds the pinned commit takes its first parent, so the bundle is never empty. A merge of an older fork
 * needs more commits than the basis, which a node without history lacks: it has no basis.
 * @param {{gitDir: string, commit: string, held: string}} params
 * @returns {string|null} Null for a bundle of the pinned commit alone.
 * @memberof SourceBundle
 */
const bundleBasis = ({ gitDir, commit, held }) => {
  const env = isolatedEnv();
  const git = (args) => runGit([`--git-dir=${gitDir}`, ...args], { env, allowFailure: true });
  let basis = COMMIT.test(`${held ?? ''}`) ? held : '';
  if (basis === commit) basis = git(['rev-parse', '-q', '--verify', `${commit}^1`]).stdout.trim();
  if (!COMMIT.test(basis)) return null;
  if (git(['cat-file', '-e', `${basis}^{commit}`]).code !== 0) return null;
  if (git(['merge-base', '--is-ancestor', basis, commit]).code !== 0) return null;
  const boundary = git(['rev-list', '--boundary', commit, `^${basis}`]).stdout.match(/^-.*$/gm);
  return boundary?.length === 1 && boundary[0] === `-${basis}` ? basis : null;
};

/** A bare repository in `root` that holds the head of a branch of a mirror, with no history. */
const snapshotOf = ({ gitDir, branch, root }) => {
  const env = isolatedEnv();
  const snapshot = nodePath.join(root, `${nodePath.basename(gitDir, '.git')}-snapshot.git`);
  const ref = `refs/heads/${branch}`;
  runGit(['init', '-q', '--bare', snapshot], { env });
  runGit(
    [
      `--git-dir=${snapshot}`,
      'fetch',
      '-q',
      '--no-tags',
      '--depth',
      '1',
      '--',
      pathToFileURL(gitDir).href,
      `+${ref}:${ref}`,
    ],
    { env },
  );
  return snapshot;
};

/**
 * Writes the bundles of a deployment set for one node, in {@link SOURCE_BUNDLE_ORDER}, and the checkout arguments that
 * declare them: size, SHA-256 and basis. Each bundle is scanned ({@link bundleCredentials}): a private key, or a GitHub
 * token that GitHub does not reject, refuses the pair. `cleanup` removes the files.
 * @param {{set: {engine: object, enginePrivate: object}, held?: {engine?: string, enginePrivate?: string},
 *   mirror?: Function, scratchRoot?: string, state?: Function}} params - `held`: the commits the node reports;
 *   `mirror`: {@link mirrorOf}; `scratchRoot`: a disk directory, since a bundle can take hundreds of megabytes;
 *   `state`: what GitHub answers for a token ({@link GithubClient.tokenState}).
 * @returns {Promise<{args: {engine: object, enginePrivate: object}, files: string[],
 *   scan: Object<string, {objects: number, blobs: number, tokens: number}>, cleanup: Function}>}
 * @memberof SourceBundle
 */
const sourceBundles = async ({
  set,
  held = {},
  mirror = mirrorOf,
  scratchRoot = nodePath.join(storageRootsFactory().cacheRoot, 'source-bundles'),
  state = tokenState,
}) => {
  fs.mkdirSync(scratchRoot, { recursive: true, mode: 0o700 });
  const scratch = fs.mkdtempSync(nodePath.join(scratchRoot, 'bundle-'));
  const cleanup = () => fs.rmSync(scratch, { recursive: true, force: true });
  try {
    const args = {};
    const files = [];
    const scan = {};
    const tokens = new Map();
    for (const name of SOURCE_BUNDLE_ORDER) {
      const { repository, branch, commit } = set[name];
      const mirrored = mirror({ repository, branch, commit });
      const basis = bundleBasis({ gitDir: mirrored, commit, held: held[name] });
      const gitDir = basis ? mirrored : snapshotOf({ gitDir: mirrored, branch, root: scratch });
      const file = nodePath.join(scratch, `${name}.bundle`);
      runGit(
        [
          `--git-dir=${gitDir}`,
          'bundle',
          'create',
          '-q',
          file,
          `refs/heads/${branch}`,
          ...(basis ? [`^${basis}`] : []),
        ],
        { env: isolatedEnv() },
      );
      args[name] = {
        repository,
        branch,
        commit,
        bundle: { size: fs.statSync(file).size, sha256: sha256Of(file), basis },
      };
      files.push(file);
      const { objects, blobs, findings } = bundleCredentials({ gitDir, branch, basis, file });
      const keys = [...new Set(findings.filter(({ kind }) => kind === 'private-key').map(({ path }) => path))];
      if (keys.length) throw refusal(`the bundle of ${repository} carries a private key in ${keys.join(', ')}`);
      const found = findings.filter(({ kind }) => kind === 'github-token');
      for (const { token, path } of found) tokens.set(token, [...(tokens.get(token) ?? []), `${repository}:${path}`]);
      scan[name] = { objects, blobs, tokens: new Set(found.map(({ token }) => token)).size };
    }
    for (const [token, places] of tokens) {
      if (!(await state(token)).accepted) continue;
      const named = [...new Set(places)];
      const more = named.length > 5 ? ` and ${named.length - 5} more` : '';
      throw refusal(
        `the bundles carry token ${tokenId(token)}, which GitHub accepts, in ${named.slice(0, 5).join(', ')}${more}: ` +
          'revoke it at GitHub, then send again',
      );
    }
    return { args, files, scan, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
};

/**
 * Receives the bundles of a `deployment-set` request on a node into a new root-owned directory of the request: the
 * free space checked first, each bundle checked by size and SHA-256. On a refusal the directory is removed; else the
 * caller removes it.
 * @param {{args: object, body: AsyncIterable<Buffer>, requestId: string, root?: string, uid?: number,
 *   deadlineMs?: number, statfs?: Function}} params
 * @returns {Promise<{dir: string, files: Object<string, string>}>} The bundle file of each checkout.
 * @memberof SourceBundle
 */
const receiveSourceBundles = async ({
  args,
  body,
  requestId,
  root = SOURCE_BUNDLE_ROOT,
  uid = process.getuid(),
  deadlineMs = SOURCE_BUNDLE_DEADLINE_MS,
  statfs,
}) => {
  if (!/^[A-Za-z0-9-]{8,64}$/.test(`${requestId}`)) throw refusal(`request id ${requestId} is invalid`);
  const dir = nodePath.join(ownedDirectory(root, uid), requestId);
  fs.mkdirSync(dir, { mode: 0o700 });
  const files = Object.fromEntries(SOURCE_BUNDLE_ORDER.map((name) => [name, nodePath.join(dir, `${name}.bundle`)]));
  const bytes = SOURCE_BUNDLE_ORDER.reduce((total, name) => total + args[name].bundle.size, 0);
  try {
    requireFreeSpace({ dir, bytes, reserve: SOURCE_BUNDLE_FREE_RESERVE, label: 'the source bundles', statfs });
    await receiveParts({
      body,
      parts: SOURCE_BUNDLE_ORDER.map((name) => ({
        file: files[name],
        size: args[name].bundle.size,
        sha256: args[name].bundle.sha256,
        label: `the bundle of ${args[name].repository}`,
      })),
      deadlineMs,
    });
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return { dir, files };
};

/** Makes a commit a shallow boundary of a checkout: Git then takes the commit without its parents. */
const markShallow = ({ dir, commit, env }) => {
  const file = nodePath.resolve(dir, runGit(['rev-parse', '--git-path', 'shallow'], { cwd: dir, env }).stdout.trim());
  const marked = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n') : [];
  if (!marked.includes(commit)) fs.appendFileSync(file, `${commit}\n`);
};

/**
 * Fetches the pinned commit of one checkout from its bundle: Git checks the bundle and its basis, and the branch of the
 * bundle must stand at the commit. A checkout that holds the commit takes nothing from the bundle, whose basis it can
 * lack. The checkout itself does not change.
 * @param {{dir: string, repository: string, branch: string, commit: string, basis: string|null, bundle: string}}
 *   params - `dir`: the checkout; `basis`: null for a bundle of the commit alone; `bundle`: the received file.
 * @memberof SourceBundle
 */
const fetchFromBundle = ({ dir, repository, branch, commit, basis, bundle }) => {
  const env = isolatedEnv();
  if (runGit(['cat-file', '-e', `${commit}^{commit}`], { cwd: dir, env, allowFailure: true }).code === 0) {
    runGit(['update-ref', `refs/remotes/origin/${branch}`, commit], { cwd: dir, env });
    return;
  }
  if (runGit(['bundle', 'verify', '-q', bundle], { cwd: dir, env, allowFailure: true }).code !== 0)
    throw refusal(`the bundle of ${repository} does not apply to ${dir}: its basis is missing or it is damaged`);
  if (!basis) markShallow({ dir, commit, env });
  runGit(['fetch', '--quiet', '--no-tags', '--force', bundle, `+refs/heads/${branch}:refs/remotes/origin/${branch}`], {
    cwd: dir,
    env,
  });
  const held = runGit(['rev-parse', `refs/remotes/origin/${branch}`], { cwd: dir, env }).stdout.trim();
  if (held !== commit) throw refusal(`the bundle of ${repository} gives ${branch} at ${held}, not at ${commit}`);
};

export {
  GITHUB_CREDENTIAL_PATTERN,
  PRIVATE_KEY_PATTERN,
  SOURCE_BUNDLE_DEADLINE_MS,
  SOURCE_BUNDLE_FREE_RESERVE,
  SOURCE_BUNDLE_ORDER,
  SOURCE_BUNDLE_ROOT,
  bundleBasis,
  bundleCredentials,
  commitHolds,
  credentialFiles,
  fetchFromBundle,
  githubTokensOf,
  mirrorOf,
  receiveSourceBundles,
  sourceBundles,
  tokenId,
};
