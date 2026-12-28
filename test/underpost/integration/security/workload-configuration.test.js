// The immutable configuration of a deployment with real Git: the runtime configuration is read from a commit, never
// from a working tree; the configuration repository becomes exactly the allowlisted projection of engine-private; a
// credential refuses the publication and pushes nothing; the sealed environment round-trips through the
// real sops and age binaries with host-only keys dropped. Fixtures are synthetic. The sops case is skipped where sops
// or age-keygen is not installed.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import childProcess from 'node:child_process';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';

const remotes = vi.hoisted(() => new Map());
vi.mock('@underpostnet/runtime/git', async (importOriginal) => {
  const original = await importOriginal();
  // The publication reads and pushes a local bare repository: no network.
  return {
    ...original,
    remoteUrlFactory: (repository) => original.remoteUrlFactory(remotes.get(repository) ?? repository),
  };
});

const { publishWorkloadConfig } = await import('../../../../packages/underpost-cli/src/server/runtime/conf.js');
const { configTreeAt, materializeConfiguration } =
  await import('../../../../packages/underpost-cli/src/server/release/workload-config.js');
const { default: Underpost } = await import('../../../../packages/underpost-cli/src/index.js');

const tooling = childProcess.spawnSync('sh', ['-c', 'command -v sops && command -v age-keygen']).status === 0;
const SECRET_VALUE = 'fixture-jwt-value-not-real';
const HOST_TOKEN = 'fixture-host-token-not-real';
const ENV_FILE = `JWT_SECRET=${SECRET_VALUE}\nGITHUB_TOKEN=${HOST_TOKEN}\nDEFAULT_DEPLOY_ID=dd-x\n`;
const OWNER = 'fixture-owner';
const SLUG = `${OWNER}/engine-x-config-private`;

const git = (cwd, ...args) => childProcess.execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
const commitAll = (cwd, message = 'change') => {
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
};
const writeTree = (root, files) => {
  for (const [path, content] of Object.entries(files)) fs.outputFileSync(nodePath.join(root, path), content);
};

describe('the immutable configuration of a deployment', () => {
  const cwd = process.cwd();
  const previous = {
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    SOPS_AGE_KEY_FILE: process.env.SOPS_AGE_KEY_FILE,
  };
  let root;
  let engine;
  let enginePrivate;
  let remote;
  let checkout;

  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-workload-config-'));
    process.env.GIT_CONFIG_GLOBAL = nodePath.join(root, 'gitconfig');
    fs.writeFileSync(
      process.env.GIT_CONFIG_GLOBAL,
      '[user]\n\tname = fixture\n\temail = fixture@example.invalid\n[init]\n\tdefaultBranch = main\n',
    );
    engine = nodePath.join(root, 'engine');
    enginePrivate = nodePath.join(engine, 'engine-private');
    fs.mkdirpSync(enginePrivate);
    git(enginePrivate, 'init', '-q');
    writeTree(enginePrivate, {
      'conf/dd-x/conf.server.json': '{\n  "db": { "password": "env:DB_PASSWORD" }\n}\n',
      'conf/dd-x/conf.client.json': '{}\n',
      'conf/dd-x/package.json': '{ "name": "dd-x" }\n',
      'conf/dd-x/.env.production': ENV_FILE,
      'conf/dd-x/build/production/deployment.yaml': 'kind: Deployment\n',
      'conf/dd-x/docker-compose/x/compose.env': `JWT_SECRET=${SECRET_VALUE}\n`,
      'conf/dd-core/conf.server.json': '{}\n',
      'deploy/id_rsa': 'fixture-key-material\n',
    });
    commitAll(enginePrivate, 'seed');
    // The engine checkout that runs a publication: its commit is the generator of the projection.
    fs.writeFileSync(nodePath.join(engine, '.gitignore'), 'engine-private/\n');
    git(engine, 'init', '-q');
    commitAll(engine, 'engine');
    remote = nodePath.join(root, 'remote.git');
    git(root, 'init', '-q', '--bare', '--initial-branch=main', remote);
    checkout = nodePath.join(root, 'engine-x-config-private');
    git(root, 'clone', '-q', remote, checkout);
    writeTree(checkout, {
      'conf/dd-x/conf.server.json': '{}\n',
      'conf/dd-x/.env.production': ENV_FILE,
      'deploy/id_rsa': 'old\n',
    });
    commitAll(checkout, 'legacy');
    git(checkout, 'push', '-q', 'origin', 'HEAD:main');
    remotes.set(SLUG, remote);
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

  const live =
    (overrides = {}) =>
    async () => ({ repository: SLUG, visibility: 'private', archived: false, ...overrides });

  it('reads the runtime files of the deploy from a commit, never from the working tree', () => {
    const commit = git(enginePrivate, 'rev-parse', 'HEAD');
    fs.writeFileSync(nodePath.join(enginePrivate, 'conf/dd-x/conf.client.json'), '{"uncommitted":true}\n');
    const files = configTreeAt({ checkout: enginePrivate, commit, deployId: 'dd-x' });
    expect(files.map(({ path }) => path)).to.deep.equal([
      'conf/dd-x/conf.client.json',
      'conf/dd-x/conf.server.json',
      'conf/dd-x/package.json',
    ]);
    expect(files[0].content).to.equal('{}\n');
  });

  it('previews a publication: the allowlisted projection, the credential files removed, nothing pushed', async () => {
    const before = git(remote, 'rev-parse', 'main');
    const receipt = await publishWorkloadConfig('dd-x', { dryRun: true, owner: OWNER, metadata: live() });
    expect(receipt.result).to.equal('dry-run');
    expect(receipt.source).to.deep.equal({
      repository: 'engine-private',
      commit: git(enginePrivate, 'rev-parse', 'HEAD'),
    });
    expect(receipt.remoteHead).to.equal(before);
    expect(receipt).to.deep.include({
      files: 3,
      added: ['conf/dd-x/conf.client.json', 'conf/dd-x/package.json'],
      modified: ['conf/dd-x/conf.server.json'],
      removed: ['conf/dd-x/.env.production', 'deploy/id_rsa'],
    });
    expect(git(remote, 'rev-parse', 'main')).to.equal(before);
    expect(JSON.stringify(receipt)).to.not.include(SECRET_VALUE);
  });

  it('publishes exactly the projection to the validated destination', async () => {
    const before = git(remote, 'rev-parse', 'main');
    const receipt = await publishWorkloadConfig('dd-x', { owner: OWNER, metadata: live(), expectHead: before });
    expect(receipt).to.include({ result: 'published', role: 'workload-config', branch: 'main', fastForward: true });
    expect(git(remote, 'rev-parse', 'main^')).to.equal(before);
    expect(git(remote, 'ls-tree', '-r', '--name-only', 'main').split('\n')).to.deep.equal([
      'conf/dd-x/conf.client.json',
      'conf/dd-x/conf.server.json',
      'conf/dd-x/package.json',
    ]);
    expect(receipt.newHead).to.equal(git(remote, 'rev-parse', 'main'));
    expect((await publishWorkloadConfig('dd-x', { owner: OWNER, metadata: live() })).result).to.equal('unchanged');
  });

  it('refuses a renamed, public or archived destination before reading it', async () => {
    for (const [overrides, message] of [
      [{ repository: `${OWNER}/engine-x-private` }, 'answers as'],
      [{ visibility: 'public' }, 'is public'],
      [{ archived: true }, 'is archived'],
    ])
      await expect(publishWorkloadConfig('dd-x', { owner: OWNER, metadata: live(overrides) })).rejects.toThrow(message);
    expect(git(remote, 'log', '--oneline', 'main').split('\n')).to.have.length(1);
  });

  it('refuses a remote that moved since the dry run, and leaves a local checkout of the repository alone', async () => {
    await expect(
      publishWorkloadConfig('dd-x', { owner: OWNER, metadata: live(), expectHead: 'e'.repeat(40) }),
    ).rejects.toThrow('since the dry run: review a new dry run');
    writeTree(checkout, { 'local.txt': 'work\n' });
    await publishWorkloadConfig('dd-x', { owner: OWNER, metadata: live() });
    expect(git(checkout, 'status', '--porcelain')).to.equal('?? local.txt');
  });

  it('refuses a credential in a runtime file and pushes nothing', async () => {
    const before = git(remote, 'rev-parse', 'main');
    fs.writeFileSync(
      nodePath.join(enginePrivate, 'conf/dd-x/conf.client.json'),
      '{ "apiSecret": "fixture-literal-value" }\n',
    );
    commitAll(enginePrivate, 'leak');
    await expect(publishWorkloadConfig('dd-x', { owner: OWNER, metadata: live() })).rejects.toThrow(
      'conf/dd-x/conf.client.json:1 runtime sensitive-literal',
    );
    expect(git(remote, 'rev-parse', 'main')).to.equal(before);
  });

  it('refuses a bundle for an image that holds its client, before it fetches', () => {
    const fetch = () => {
      throw new Error('fetched');
    };
    expect(() =>
      materializeConfiguration({
        deployId: 'dd-x',
        env: 'production',
        namespace: 'apps',
        config: { repository: SLUG, url: 'unused', commit: 'a'.repeat(40) },
        engine: { root: 'unused', commit: 'b'.repeat(40) },
        bundle: `v1-abc/client-1@sha256:${'d'.repeat(64)}`,
        client: 'image',
        scratch: 'unused',
        secrets: {},
        fetch,
      }),
    ).to.throw('The image of dd-x holds its client: record no bundle');
  });

  it('materializes the configuration at an exact commit into immutable objects, by stdin only', async () => {
    await publishWorkloadConfig('dd-x', { owner: OWNER, metadata: live() });
    const created = [];
    const run = (args, input) => {
      if (args[0] === 'create') {
        created.push({ args, manifest: JSON.parse(input) });
        return { code: 0, stdout: 'ok', stderr: '' };
      }
      const manifest = created.find(({ manifest: m }) => m.metadata.name === args[2]).manifest;
      const annotation = manifest.kind === 'Secret' ? 'underpost.net/secret-revision' : 'underpost.net/config-digest';
      return { code: 0, stdout: `uid-${manifest.kind}|true|${manifest.metadata.annotations[annotation]}`, stderr: '' };
    };
    const secrets = {
      workloadRevision: ({ commit, consumer = 'dd-x' }) => ({
        store: 'sops',
        consumer,
        reference: consumer === 'data-release' ? 'releases/dd-x' : 'workloads/dd-x',
        name: consumer === 'data-release' ? 'dd-x-production-data-release' : 'dd-x-production-env',
        path: 'secrets/production/workloads/dd-x.enc.yaml',
        commit,
        revision: consumer === 'data-release' ? '9'.repeat(40) : 'e'.repeat(40),
        recipients: { path: 'secrets/.sops.yaml', revision: 'f'.repeat(40) },
      }),
      readWorkload: ({ version }) =>
        version.consumer === 'data-release'
          ? { 'conf__dd-x__.env.production': `DB_PASSWORD=${SECRET_VALUE}\n` }
          : { 'conf__dd-x__.env.production': `JWT_SECRET=${SECRET_VALUE}\n` },
    };
    const bundle = `v1-abc/client-1@sha256:${'d'.repeat(64)}`;
    const section = materializeConfiguration({
      deployId: 'dd-x',
      env: 'production',
      namespace: 'apps',
      config: { repository: SLUG, url: remote, commit: git(remote, 'rev-parse', 'main') },
      engine: { root: enginePrivate, commit: git(enginePrivate, 'rev-parse', 'HEAD') },
      bundle,
      releaseNamespace: 'releases',
      scratch: nodePath.join(root, 'scratch'),
      secrets,
      fetch: (directory, url, commit) => {
        fs.mkdirpSync(directory);
        git(directory, 'init', '-q');
        git(directory, 'fetch', '-q', '--depth', '1', '--', url, commit);
        git(directory, 'checkout', '-q', '--detach', 'FETCH_HEAD');
      },
      run,
    });
    expect(section.source).to.deep.equal({ repository: SLUG, commit: git(remote, 'rev-parse', 'main') });
    expect(section.configMap.uid).to.equal('uid-ConfigMap');
    expect(section.secret).to.include({ uid: 'uid-Secret', revision: 'e'.repeat(40), store: 'sops' });
    expect(section.secret.recipients).to.deep.equal({ path: 'secrets/.sops.yaml', revision: 'f'.repeat(40) });
    expect(section.files.map(({ path }) => path)).to.include('conf/dd-x/client-bundle.json');
    expect(created.map(({ manifest }) => [manifest.kind, manifest.metadata.name, manifest.immutable])).to.deep.equal([
      ['Secret', `dd-x-production-env-${'e'.repeat(16)}`, true],
      ['ConfigMap', section.configMap.name, true],
      ['Secret', `dd-x-production-data-release-${'9'.repeat(16)}`, true],
    ]);
    expect(created.map(({ args }) => args.join(' '))).to.deep.equal([
      'create -f - -n apps -o name',
      'create -f - -n apps -o name',
      'create -f - -n releases -o name',
    ]);
    expect(section.release).to.deep.include({ namespace: 'releases' });
    expect(section.release.secret).to.include({ revision: '9'.repeat(40), consumer: 'data-release' });
    expect(section.release.secret.keys).to.deep.equal(['DB_PASSWORD']);
    expect(JSON.stringify(section)).to.not.include(SECRET_VALUE);
  });

  describe.skipIf(!tooling)('with sops and age', () => {
    beforeEach(() => {
      const key = nodePath.join(root, 'keys.txt');
      childProcess.execFileSync('age-keygen', ['-o', key], { stdio: 'ignore' });
      fs.chmodSync(key, 0o600);
      process.env.SOPS_AGE_KEY_FILE = key;
      const recipient = /public key: (age1\S+)/.exec(fs.readFileSync(key, 'utf8'))[1];
      fs.outputFileSync(
        nodePath.join(enginePrivate, 'secrets/.sops.yaml'),
        `creation_rules:\n  - path_regex: .*\\.enc\\.yaml$\n    encrypted_regex: '^(data|stringData)$'\n    age: ${recipient}\n`,
      );
      vi.spyOn(Underpost.wireguard, 'localRole').mockReturnValue('');
    });
    afterEach(() => vi.restoreAllMocks());

    it('seals the environment of each consumer without host-only keys and reads one committed version back', async () => {
      const report = await Underpost.secret.sealWorkload({ deployId: 'dd-x', env: 'production' });
      const [workload, release] = report.consumers;
      expect(report.consumers.map(({ consumer, kind, reference }) => [consumer, kind, reference])).to.deep.equal([
        ['dd-x', 'workload', 'workloads/dd-x'],
        ['data-release', 'release', 'releases/dd-x'],
      ]);
      expect(workload.files).to.deep.equal(['conf/dd-x/.env.production']);
      expect(workload.dropped).to.deep.equal({ 'conf/dd-x/.env.production': ['GITHUB_TOKEN'] });
      expect(release.kept).to.deep.equal({ 'conf/dd-x/.env.production': ['DEFAULT_DEPLOY_ID'] });
      expect(release.dropped).to.deep.equal({ 'conf/dd-x/.env.production': ['JWT_SECRET', 'GITHUB_TOKEN'] });
      const sealed = fs.readFileSync(workload.path, 'utf8');
      expect(sealed).to.not.include(SECRET_VALUE);
      expect(fs.readFileSync(release.path, 'utf8')).to.not.include(SECRET_VALUE);
      expect(() =>
        Underpost.secret.workloadRevision({
          deployId: 'dd-x',
          env: 'production',
          commit: git(enginePrivate, 'rev-parse', 'HEAD'),
        }),
      ).to.throw('holds no sealed environment');
      const commit = commitAll(enginePrivate, 'seal');
      const version = Underpost.secret.workloadRevision({ deployId: 'dd-x', env: 'production', commit });
      expect(version).to.include({
        store: 'sops',
        reference: 'workloads/dd-x',
        path: 'secrets/production/workloads/dd-x.enc.yaml',
      });
      expect(version.revision).to.equal(git(enginePrivate, 'rev-parse', `${commit}:${version.path}`));
      expect(version.recipients).to.deep.equal({
        path: 'secrets/.sops.yaml',
        revision: git(enginePrivate, 'rev-parse', `${commit}:secrets/.sops.yaml`),
      });
      const data = Underpost.secret.readWorkload({ deployId: 'dd-x', env: 'production', version });
      expect(Object.keys(data)).to.deep.equal(['conf__dd-x__.env.production']);
      expect(data['conf__dd-x__.env.production']).to.include(`JWT_SECRET=${SECRET_VALUE}`);
      expect(data['conf__dd-x__.env.production']).to.not.include(HOST_TOKEN);
      const releaseVersion = Underpost.secret.workloadRevision({
        deployId: 'dd-x',
        env: 'production',
        commit,
        consumer: 'data-release',
      });
      expect(releaseVersion).to.include({
        consumer: 'data-release',
        reference: 'releases/dd-x',
        name: 'dd-x-production-data-release',
      });
      const released = Underpost.secret.readWorkload({ deployId: 'dd-x', env: 'production', version: releaseVersion });
      expect(released).to.deep.equal({ 'conf__dd-x__.env.production': 'DEFAULT_DEPLOY_ID=dd-x\n' });

      // A recipient the policy adds later is not one the committed manifest is sealed to.
      const extra = nodePath.join(root, 'extra.txt');
      childProcess.execFileSync('age-keygen', ['-o', extra], { stdio: 'ignore' });
      const added = /public key: (age1\S+)/.exec(fs.readFileSync(extra, 'utf8'))[1];
      const policy = nodePath.join(enginePrivate, 'secrets/.sops.yaml');
      fs.writeFileSync(policy, fs.readFileSync(policy, 'utf8').replace(/age: (\S+)/, `age: $1,${added}`));
      const later = Underpost.secret.workloadRevision({
        deployId: 'dd-x',
        env: 'production',
        commit: commitAll(enginePrivate, 'policy'),
      });
      expect(later.revision).to.equal(version.revision);
      expect(() => Underpost.secret.readWorkload({ deployId: 'dd-x', env: 'production', version: later })).to.throw(
        'is not sealed to 1 recipients of the policy of its commit',
      );
    });

    it('seals each instance as its own consumer, and refuses a runtime the catalog lists no keys for', async () => {
      writeTree(enginePrivate, {
        'conf/dd-x/conf.instances.json': JSON.stringify([
          { id: 'game', runtime: 'x-game', host: 'g.example', path: '/' },
        ]),
        'conf/dd-x/instances/game/env/production.env': 'PORT=1\n',
      });
      const report = await Underpost.secret.sealWorkload({ deployId: 'dd-x', env: 'production', dryRun: true });
      expect(report.consumers.map(({ consumer }) => consumer)).to.deep.equal(['dd-x', 'game', 'data-release']);
      expect(report.consumers[1]).to.include({
        kind: 'instance',
        reference: 'workloads/dd-x-game',
        path: './engine-private/secrets/production/workloads/dd-x-game.enc.yaml',
      });
      expect(report.consumers[1].files).to.deep.equal(['conf/dd-x/instances/game/env/production.env']);
      expect(report.consumers[1].problems).to.deep.equal(['the catalog lists no keys for runtime x-game']);
      await expect(Underpost.secret.sealWorkload({ deployId: 'dd-x', env: 'production' })).rejects.toThrow(
        'game: the catalog lists no keys for runtime x-game',
      );
    });

    it('refuses to seal an unclassified key, and reports it in a dry run', async () => {
      fs.appendFileSync(nodePath.join(enginePrivate, 'conf/dd-x/.env.production'), 'FIXTURE_UNKNOWN_SETTING=1\n');
      const report = await Underpost.secret.sealWorkload({ deployId: 'dd-x', env: 'production', dryRun: true });
      for (const consumer of report.consumers)
        expect(consumer.unclassified).to.deep.equal({ 'conf/dd-x/.env.production': ['FIXTURE_UNKNOWN_SETTING'] });
      await expect(Underpost.secret.sealWorkload({ deployId: 'dd-x', env: 'production' })).rejects.toThrow(
        'dd-x: unclassified keys (conf/dd-x/.env.production: FIXTURE_UNKNOWN_SETTING)',
      );
      expect(fs.existsSync(nodePath.join(enginePrivate, 'secrets/production/workloads/dd-x.enc.yaml'))).to.equal(false);
    });

    it('seals the endpoint layer of app apply: each endpoint names its Service in the namespace where it runs', async () => {
      writeTree(enginePrivate, { 'conf/dd-x/.env.production.oci': 'IPFS_API_URL=http://ipfs-cluster:5001\n' });
      const report = await Underpost.secret.sealWorkload({ deployId: 'dd-x', env: 'production' });
      const [workload] = report.consumers;
      expect(workload.files).to.deep.equal(['conf/dd-x/.env.production', 'conf/dd-x/.env.production.oci']);
      expect(workload.endpoints).toEqual([
        {
          directory: 'conf/dd-x',
          key: 'IPFS_API_URL',
          resource: 'ipfs',
          from: ['ipfs-cluster'],
          to: [expect.stringMatching(/^ipfs-cluster\.[a-z0-9-]+\.svc\.cluster\.local$/)],
        },
      ]);
      const commit = commitAll(enginePrivate, 'seal');
      const version = Underpost.secret.workloadRevision({ deployId: 'dd-x', env: 'production', commit });
      const data = Underpost.secret.readWorkload({ deployId: 'dd-x', env: 'production', version });
      // The overlay a pod reads last carries the layer once; its base keeps its own values.
      expect(data['conf__dd-x__.env.production.oci']).to.match(
        /^IPFS_API_URL=http:\/\/ipfs-cluster\.[a-z0-9-]+\.svc\.cluster\.local:5001\n$/,
      );
      expect(data['conf__dd-x__.env.production']).to.not.include('IPFS_API_URL');
    });
  });
});
