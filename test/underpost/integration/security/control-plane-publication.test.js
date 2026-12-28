// The private control-plane publication with real Git: one reviewed, committed engine commit reaches one named branch
// of engine-control-private, with no public repository, merge or pull request. The receipt pins the source commit and
// tree and the projection; `.github` never enters; an unchanged source publishes nothing. The remote is a local bare
// repository; fixtures are synthetic.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import childProcess from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';

const remotes = vi.hoisted(() => new Map());
vi.mock('@underpostnet/runtime/git', async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    remoteUrlFactory: (repository) => original.remoteUrlFactory(remotes.get(repository) ?? repository),
  };
});

const { CONTROL_PLANE_PROJECTION, publishControlPlaneSource } =
  await import('../../../../packages/underpost-cli/src/server/release/private-release.js');
const { projectionTrailers } =
  await import('../../../../packages/underpost-cli/src/server/release/projection-publisher.js');
const { receiptFileOf } = await import('../../../../packages/underpost-cli/src/cli/private-release.js');

const OWNER = 'fixture-owner';
const SLUG = `${OWNER}/engine-control-private`;
const BRANCH = 'release/fixture';

const git = (cwd, ...args) => childProcess.execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
const writeTree = (root, files) => {
  for (const [path, content] of Object.entries(files)) fs.outputFileSync(nodePath.join(root, path), content);
};
const commitAll = (cwd, message) => {
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
};

describe('the private control-plane publication', () => {
  const cwd = process.cwd();
  const previous = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GITHUB_USERNAME: process.env.GITHUB_USERNAME };
  let root;
  let remote;
  let engine;
  let head;

  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-control-plane-test-'));
    process.env.GIT_CONFIG_GLOBAL = nodePath.join(root, 'gitconfig');
    process.env.GITHUB_USERNAME = OWNER;
    fs.writeFileSync(
      process.env.GIT_CONFIG_GLOBAL,
      '[user]\n\tname = fixture\n\temail = fixture@example.invalid\n[init]\n\tdefaultBranch = main\n',
    );
    remote = nodePath.join(root, 'remote.git');
    git(root, 'init', '-q', '--bare', '--initial-branch=main', remote);
    remotes.set(SLUG, remote);
    engine = nodePath.join(root, 'engine');
    fs.mkdirpSync(engine);
    git(engine, 'init', '-q');
    writeTree(engine, {
      'README.md': 'engine\n',
      'src/index.js': 'export default 1;\n',
      '.github/workflows/publish.yml': 'on: push\n',
    });
    head = commitAll(engine, 'a local commit that no public repository holds');
    process.chdir(engine);
  });

  afterEach(() => {
    process.chdir(cwd);
    remotes.clear();
    fs.removeSync(root);
    for (const [key, value] of Object.entries(previous))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });

  const metadata =
    (overrides = {}) =>
    async () => ({ repository: SLUG, visibility: 'private', archived: false, defaultBranch: 'main', ...overrides });
  const clean = async () => ({ tool: 'fixture-scan', config: 'fixture', findings: 0 });
  const publish = (options = {}) =>
    publishControlPlaneSource({
      engineRoot: engine,
      owner: OWNER,
      branch: BRANCH,
      sourceCommit: head,
      metadata: metadata(),
      scan: clean,
      ...options,
    });

  it('needs a named branch, the reviewed commit at HEAD and a clean checkout', async () => {
    await expect(publish({ branch: undefined })).rejects.toThrow('takes --branch <branch>: it never infers a branch');
    await expect(publish({ sourceCommit: undefined })).rejects.toThrow('A publication takes --source-commit');
    await expect(publish({ sourceCommit: '0'.repeat(40) })).rejects.toThrow(
      `is at ${head}, not the reviewed --source-commit ${'0'.repeat(40)}`,
    );
    fs.writeFileSync(nodePath.join(engine, 'README.md'), 'changed\n');
    await expect(publish({ expectHead: 'empty' })).rejects.toThrow('publishes committed source only');
    expect(git(remote, 'for-each-ref', '--format=%(refname)')).toBe('');
  });

  it('publishes a commit no public repository holds to the named private branch, with its receipt', async () => {
    const dry = await publish({ dryRun: true, sourceCommit: undefined });
    expect(dry).toMatchObject({
      repository: SLUG,
      branch: BRANCH,
      channel: 'private',
      result: 'dry-run',
      remoteHead: '',
      source: { repository: 'engine', commit: head, tree: git(engine, 'rev-parse', 'HEAD^{tree}') },
      schema: 1,
      files: 2,
      pathsDigest: crypto.createHash('sha256').update('README.md\nsrc/index.js').digest('hex'),
      projection: {
        algorithm: 'git-archive-exclude',
        version: 1,
        excluded: ['.github'],
        excludedPaths: ['.github/workflows/publish.yml'],
      },
    });
    expect(CONTROL_PLANE_PROJECTION.excluded).toEqual(['.github']);
    expect(git(remote, 'for-each-ref', '--format=%(refname)')).toBe('');

    const published = await publish({ expectHead: 'empty' });
    expect(published).toMatchObject({ result: 'published', fastForward: true });
    expect(git(remote, 'rev-parse', `refs/heads/${BRANCH}`)).toBe(published.newHead);
    expect(git(remote, 'ls-tree', '-r', '--name-only', BRANCH).split('\n')).toEqual(['README.md', 'src/index.js']);
    expect(git(remote, 'rev-parse', `${BRANCH}^{tree}`)).toBe(published.tree);
    expect(projectionTrailers(git(remote, 'log', '-1', '--format=%B', BRANCH)).source).toBe(`engine@${head}`);
    expect(git(remote, 'for-each-ref', '--format=%(refname)')).toBe(`refs/heads/${BRANCH}`);

    const again = await publish({ expectHead: published.newHead });
    expect(again).toMatchObject({ result: 'unchanged', newHead: published.newHead });
    expect(git(remote, 'rev-parse', `refs/heads/${BRANCH}`)).toBe(published.newHead);
  });

  it('refuses a destination that is not private, and a head that moved since the dry run', async () => {
    await expect(publish({ expectHead: 'empty', metadata: metadata({ visibility: 'public' }) })).rejects.toThrow(
      'is public',
    );
    await publish({ expectHead: 'empty' });
    await expect(publish({ expectHead: 'empty' })).rejects.toThrow('moved from (empty)');
  });

  it('refuses another owner, an archived destination, a branch that is no ref name, and the head of another branch', async () => {
    await expect(
      publish({ expectHead: 'empty', metadata: metadata({ repository: 'someone-else/engine-control-private' }) }),
    ).rejects.toThrow('answers as someone-else/engine-control-private');
    await expect(publish({ expectHead: 'empty', metadata: metadata({ archived: true }) })).rejects.toThrow(
      'is archived',
    );
    await expect(publish({ expectHead: 'empty', branch: 'release/../main' })).rejects.toThrow(
      'is not a valid branch name',
    );
    const published = await publish({ expectHead: 'empty' });
    await expect(publish({ expectHead: published.newHead, branch: 'release/other' })).rejects.toThrow(
      `moved from ${published.newHead}`,
    );
    expect(git(remote, 'for-each-ref', '--format=%(refname)')).toBe(`refs/heads/${BRANCH}`);
  });

  it('makes the receipt directory for root only and refuses an existing receipt, before any push', () => {
    const file = nodePath.join(os.tmpdir(), `underpost-receipts-${crypto.randomUUID()}`, 'control-plane.json');
    try {
      expect(receiptFileOf(file)).toBe(file);
      expect(fs.statSync(nodePath.dirname(file)).mode & 0o777).toBe(0o700);
      fs.writeFileSync(file, '{}\n');
      expect(() => receiptFileOf(file)).toThrow(/exists: give a new receipt file/);
    } finally {
      fs.rmSync(nodePath.dirname(file), { recursive: true, force: true });
    }
  });
});
