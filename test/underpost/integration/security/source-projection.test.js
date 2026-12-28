// The private projection publisher with real Git: the destination is the existing private repository the catalog
// role names, written on its catalogued branch only; the branch tip becomes exactly the projection, stale paths
// removed, with the observed head as parent; a dry run changes nothing; a moved remote rejects the plain
// fast-forward push; a workflow that a push would start with external writes refuses the publication. The remote is
// a local bare repository; fixtures are synthetic.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import childProcess from 'node:child_process';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';

const remotes = vi.hoisted(() => new Map());
// The credential of each Git call that reaches the remote: [command, token].
const remoteCalls = vi.hoisted(() => []);
vi.mock('@underpostnet/runtime/git', async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    remoteUrlFactory: (repository) => original.remoteUrlFactory(remotes.get(repository) ?? repository),
    branchHead: (repository, branch, options = {}) => {
      remoteCalls.push(['ls-remote', options.token]);
      return original.branchHead(repository, branch, options);
    },
    runGit: (args, options = {}) => {
      if (options.remote) remoteCalls.push([args.find((arg) => ['fetch', 'push'].includes(arg)), options.token]);
      return original.runGit(args, options);
    },
  };
});
vi.mock('../../../../packages/underpost-cli/src/server/github/github-client.js', async (importOriginal) => ({
  ...(await importOriginal()),
  repositoryMetadata: async (slug, { token } = {}) => {
    remoteCalls.push(['metadata', token]);
    return { repository: slug, visibility: 'private', archived: false, defaultBranch: 'other' };
  },
}));

const { updatePrivateEngineSourceRepo } = await import('../../../../packages/underpost-cli/src/server/runtime/conf.js');
const { assertPrivateDestination } =
  await import('../../../../packages/underpost-cli/src/server/github/repository-catalog.js');
const { projectionTrailers } =
  await import('../../../../packages/underpost-cli/src/server/release/projection-publisher.js');

const OWNER = 'fixture-owner';
const SLUG = `${OWNER}/engine-x-private`;
const WRITER = [
  'on:',
  '  push:',
  "    branches: ['main']",
  'jobs:',
  '  upload:',
  "    if: github.repository == 'fixture-owner/engine-x-private'",
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: echo ${{ secrets.FIXTURE }}',
  '',
].join('\n');

const git = (cwd, ...args) => childProcess.execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
const writeTree = (root, files) => {
  for (const [path, content] of Object.entries(files)) fs.outputFileSync(nodePath.join(root, path), content);
};
const commitAll = (cwd, message) => {
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
};
const tipFiles = (remote) => git(remote, 'ls-tree', '-r', '--name-only', 'main').split('\n').filter(Boolean);
const refs = (remote) => git(remote, 'for-each-ref', '--format=%(refname)').split('\n').filter(Boolean);

describe('the private projection publisher', () => {
  const cwd = process.cwd();
  const previous = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GITHUB_USERNAME: process.env.GITHUB_USERNAME };
  let root;
  let remote;
  let template;
  let engine;
  let legacyHead;

  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-source-projection-'));
    process.env.GIT_CONFIG_GLOBAL = nodePath.join(root, 'gitconfig');
    process.env.GITHUB_USERNAME = OWNER;
    fs.writeFileSync(
      process.env.GIT_CONFIG_GLOBAL,
      '[user]\n\tname = fixture\n\temail = fixture@example.invalid\n[init]\n\tdefaultBranch = main\n',
    );
    remote = nodePath.join(root, 'remote.git');
    git(root, 'init', '-q', '--bare', '--initial-branch=main', remote);
    remotes.set(SLUG, remote);
    // The repository carried configuration before: its content gives it no role.
    const legacy = nodePath.join(root, 'legacy');
    git(root, 'clone', '-q', remote, legacy);
    writeTree(legacy, { 'conf/dd-x/conf.server.json': '{}\n', 'conf/dd-x/.env.production': 'JWT_SECRET=old\n' });
    legacyHead = commitAll(legacy, 'legacy configuration');
    git(legacy, 'push', '-q', 'origin', 'HEAD:main', 'HEAD:refs/heads/other');

    template = nodePath.join(root, 'template');
    writeTree(template, {
      'package.json': '{ "name": "engine-x" }\n',
      'src/index.js': 'export default 1;\n',
      '.gitignore': 'build-output/\n',
      'build-output/bundle.js': 'ignored\n',
      'node_modules/dep/index.js': 'never copied\n',
    });
    engine = nodePath.join(root, 'engine');
    fs.mkdirpSync(engine);
    git(engine, 'init', '-q');
    writeTree(engine, { 'README.md': 'engine\n' });
    commitAll(engine, 'engine');
    process.chdir(engine);
  });

  afterEach(() => {
    process.chdir(cwd);
    remotes.clear();
    remoteCalls.length = 0;
    fs.removeSync(root);
    for (const [key, value] of Object.entries(previous))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });

  const metadata =
    (overrides = {}) =>
    async () => ({
      repository: SLUG,
      visibility: 'private',
      archived: false,
      defaultBranch: 'other',
      ...overrides,
    });
  const clean = async () => ({ tool: 'fixture-scan', config: 'fixture', findings: 0 });
  const publish = (options = {}) =>
    updatePrivateEngineSourceRepo('dd-x', { templatePath: template, metadata: metadata(), scan: clean, ...options });

  it('reports the replacement in a dry run and changes no ref, checkout or file outside its scratch tree', async () => {
    const before = { refs: refs(remote), engine: git(engine, 'status', '--porcelain'), entries: fs.readdirSync(root) };
    const receipt = await publish({ dryRun: true });
    expect(receipt).to.include({
      repository: SLUG,
      branch: 'main',
      channel: 'private',
      role: 'private-source-channel',
      remoteHead: legacyHead,
      expectedHead: legacyHead,
      result: 'dry-run',
    });
    expect(receipt.added).to.deep.equal(['.gitignore', 'package.json', 'src/index.js']);
    expect(receipt.removed).to.deep.equal(['conf/dd-x/.env.production', 'conf/dd-x/conf.server.json']);
    expect(receipt.files).to.equal(3);
    expect(receipt.tree).to.match(/^[0-9a-f]{40}$/);
    expect(receipt.source).to.deep.equal({ repository: 'engine', commit: git(engine, 'rev-parse', 'HEAD') });
    expect(receipt.scan).to.deep.equal({ tool: 'fixture-scan', config: 'fixture', findings: 0 });
    expect({
      refs: refs(remote),
      engine: git(engine, 'status', '--porcelain'),
      entries: fs.readdirSync(root),
    }).to.deep.equal(before);
    expect(git(remote, 'rev-parse', 'main')).to.equal(legacyHead);
  });

  it('writes the catalogued branch only, as a fast-forward of the observed head, with its provenance', async () => {
    const receipt = await publish({ expectHead: legacyHead });
    expect(receipt).to.include({ result: 'published', fastForward: true, branch: 'main' });
    expect(git(remote, 'rev-parse', 'main')).to.equal(receipt.newHead);
    expect(git(remote, 'rev-parse', 'main^')).to.equal(legacyHead);
    expect(git(remote, 'rev-parse', 'refs/heads/other')).to.equal(legacyHead);
    expect(refs(remote)).to.deep.equal(['refs/heads/main', 'refs/heads/other']);
    expect(tipFiles(remote)).to.deep.equal(['.gitignore', 'package.json', 'src/index.js']);
    expect(git(remote, 'rev-parse', 'main^{tree}')).to.equal(receipt.tree);
    expect(projectionTrailers(git(remote, 'log', '-1', '--format=%B', 'main'))).to.deep.equal({
      source: `engine@${git(engine, 'rev-parse', 'HEAD')}`,
      generator: git(engine, 'rev-parse', 'HEAD'),
    });
    expect((await publish()).result).to.equal('unchanged');
  });

  it('refuses a remote that moved since the reviewed dry run, and an expected head that is no commit', async () => {
    await expect(publish({ expectHead: 'f'.repeat(40) })).rejects.toThrow('since the dry run: review a new dry run');
    await expect(publish({ expectHead: 'main' })).rejects.toThrow('--expect-head takes a full commit or empty');
    expect(git(remote, 'rev-parse', 'main')).to.equal(legacyHead);
  });

  it('rejects the plain push over a remote that moved during the publication', async () => {
    const racer = nodePath.join(root, 'racer');
    git(root, 'clone', '-q', remote, racer);
    const scan = async () => {
      writeTree(racer, { 'conf/dd-x/conf.client.json': '{}\n' });
      commitAll(racer, 'concurrent');
      git(racer, 'push', '-q', 'origin', 'HEAD:main');
      return clean();
    };
    await expect(publish({ scan })).rejects.toThrow();
    expect(git(remote, 'log', '-1', '--format=%s', 'main')).to.equal('concurrent');
  });

  it('publishes to an empty branch only with an explicit empty expected head', async () => {
    git(remote, 'update-ref', '-d', 'refs/heads/main');
    expect(await publish({ dryRun: true })).to.include({ remoteHead: '', result: 'dry-run' });
    expect(refs(remote)).to.deep.equal(['refs/heads/other']);
    await expect(publish()).rejects.toThrow('a first publication needs --expect-head empty');
    const receipt = await publish({ expectHead: 'empty' });
    expect(receipt).to.include({ remoteHead: '', result: 'published' });
    expect(git(remote, 'rev-list', '--count', 'main')).to.equal('1');
  });

  it('writes a named branch channel only, and refuses an invalid branch name', async () => {
    await expect(publish({ branch: 'other', expectHead: 'f'.repeat(40) })).rejects.toThrow('since the dry run');
    const receipt = await publish({ branch: 'other', expectHead: legacyHead });
    expect(receipt).to.include({ branch: 'other', result: 'published' });
    expect(git(remote, 'rev-parse', 'other^')).to.equal(legacyHead);
    expect(git(remote, 'rev-parse', 'main')).to.equal(legacyHead);
    await expect(publish({ branch: 'release-x', dryRun: true })).resolves.to.include({ remoteHead: '' });
    await expect(publish({ branch: 'a..b', dryRun: true })).rejects.toThrow('not a valid branch name');
    expect(refs(remote)).to.deep.equal(['refs/heads/main', 'refs/heads/other']);
  });

  it('refuses credential paths and scanner findings in the projection', async () => {
    writeTree(template, { 'deploy/.env.production': 'JWT_SECRET=fixture\n' });
    await expect(publish()).rejects.toThrow('deploy/.env.production secret credential-path');
    fs.removeSync(nodePath.join(template, 'deploy'));
    await expect(publish({ scan: async () => ({ tool: 'fixture-scan', findings: 2 }) })).rejects.toThrow(
      '2 gitleaks findings',
    );
    expect(git(remote, 'rev-parse', 'main')).to.equal(legacyHead);
  });

  it('lists the workflows a push would start, and refuses one that writes outside the repository', async () => {
    writeTree(template, { '.github/workflows/upload.yml': WRITER });
    const receipt = await publish({ dryRun: true });
    expect(receipt.workflows).to.deep.equal([
      {
        file: 'upload.yml',
        trigger: 'push',
        risk: 'external-write',
        jobs: ['upload'],
        indicators: ['default-permissions', 'secrets'],
      },
    ]);
    await expect(publish()).rejects.toThrow('starts upload.yml, which write outside the repository');
    expect(git(remote, 'rev-parse', 'main')).to.equal(legacyHead);
    writeTree(template, {
      '.github/workflows/upload.yml': WRITER.replace("'fixture-owner/engine-x-private'", "'fixture-owner/engine-x'"),
    });
    expect((await publish({ dryRun: true })).workflows).to.deep.equal([]);
  });

  it('sends the credential of the publication to each read and write of the destination', async () => {
    const receipt = await publish({ token: 'fixture-token', metadata: undefined });
    expect(receipt.result).toBe('published');
    expect(remoteCalls).toEqual([
      ['metadata', 'fixture-token'],
      ['ls-remote', 'fixture-token'],
      ['fetch', 'fixture-token'],
      ['push', 'fixture-token'],
      ['ls-remote', 'fixture-token'],
    ]);
  });

  it('refuses a destination that is public, archived, renamed or of another role', async () => {
    await expect(publish({ metadata: metadata({ visibility: 'public' }) })).rejects.toThrow('is public');
    await expect(publish({ metadata: metadata({ archived: true }) })).rejects.toThrow('is archived');
    await expect(publish({ metadata: metadata({ repository: `${OWNER}/engine-y-private` }) })).rejects.toThrow(
      'answers as fixture-owner/engine-y-private',
    );
    await expect(
      assertPrivateDestination({ slug: `${OWNER}/engine-x-config-private`, role: 'private-source-channel' }),
    ).rejects.toThrow('is not a private-source-channel repository');
    await expect(
      assertPrivateDestination({
        slug: SLUG,
        role: 'private-source-channel',
        metadata: async () => {
          throw new Error('Not Found');
        },
      }),
    ).rejects.toThrow('the operator creates private repositories');
  });
});
