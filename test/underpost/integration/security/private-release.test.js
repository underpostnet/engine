// The private release with real Git and real SSH signatures: plans pin exact commits of private repositories only,
// acquisition never falls back to another remote, the control plane and workload commits are two identities, a signed
// bundle carries the control plane, a tampered document or bundle is refused, and transfers are journaled. Remotes are
// local bare repositories reached through the URL seam; the policy still judges the GitHub URL of each slug.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import childProcess from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import http from 'node:http';
import net from 'node:net';
import {
  acquireRelease,
  acquireRevision,
  confirmReleaseImage,
  createSourceBundle,
  hostCheckoutProblems,
  missingTransfers,
  readManifest,
  prepareDependencies,
  readPlan,
  releaseBuildPlans,
  releaseReadProblems,
  releaseReadScope,
  resolvePlanSources,
  savePlan,
  transferRelease,
  verifySourceBundle,
} from '../../../../packages/underpost-cli/src/server/release/private-release.js';
import { credentialFileToken } from '@underpostnet/runtime/git';
import { runCommandSync } from '@underpostnet/runtime/process';
import {
  planProblems,
  privateReleasePlanFactory,
  releaseIdFactory,
  sealManifest,
  signReleaseFile,
  verifyReleaseFile,
  writeOnce,
} from '../../../../packages/underpost-cli/src/server/release/private-release-manifest.js';
import { sourceRemoteProblems } from '../../../../packages/underpost-cli/src/server/release/source-policy.js';
import { ReleaseWorkspace } from '../../../../packages/underpost-cli/src/server/release/release-workspace.js';
import { dependencyPolicyOf } from '../../../../packages/underpost-cli/src/server/release/dependency-policy.js';
import { startEgressProxy } from '../../../../packages/underpost-cli/src/server/release/egress-proxy.js';
import {
  buildRelease,
  executeBuild,
  releaseBuildAction,
  releaseDependencies,
  sealBuild,
} from '../../../../packages/underpost-cli/src/server/release/release-build.js';
import { builderHostFactory } from '../../support/builder-host.js';
import { BUILD_CATALOG, RESOURCES, buildNodeOf } from '../../support/release-plan.js';

const POLICY = dependencyPolicyOf({
  capabilities: { build: { endpoints: [{ host: 'registry.npmjs.org', category: 'npm-registry' }] } },
});

const OWNER = 'fixture';
const git = (cwd, ...args) => childProcess.execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
const sha = (c) => c.repeat(64);

describe('the private release', () => {
  const saved = {};
  let root;
  let remotes;
  let key;
  let allowedSigners;

  /** A private repository with one commit, as a local bare remote; returns the commit. */
  const repository = (name, files, message = 'source') => {
    const work = nodePath.join(root, 'work', name);
    fs.mkdirpSync(work);
    git(work, 'init', '-q', '-b', 'main');
    for (const [path, content] of Object.entries(files)) fs.outputFileSync(nodePath.join(work, path), content);
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', message);
    const bare = nodePath.join(remotes, `${name}.git`);
    git(root, 'clone', '-q', '--bare', work, bare);
    return git(work, 'rev-parse', 'HEAD');
  };
  const resolveUrl = (slug) => nodePath.join(remotes, `${slug.split('/')[1]}.git`);

  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-private-release-'));
    remotes = nodePath.join(root, 'remotes');
    for (const name of ['GIT_CONFIG_GLOBAL', 'XDG_STATE_HOME']) saved[name] = process.env[name];
    process.env.GIT_CONFIG_GLOBAL = nodePath.join(root, 'gitconfig');
    fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n\tname = fixture\n\temail = fixture@example.invalid\n');
    process.env.XDG_STATE_HOME = nodePath.join(root, 'state');
    key = nodePath.join(root, 'operator');
    childProcess.execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'operator', '-f', key]);
    allowedSigners = nodePath.join(root, 'allowed_signers');
    fs.writeFileSync(
      allowedSigners,
      `operator namespaces="underpost-release" ${fs.readFileSync(`${key}.pub`, 'utf8').trim()}\n`,
    );
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    fs.removeSync(root);
  });

  it('signs a release file and refuses a tampered file, an unknown signer and another namespace', () => {
    const file = nodePath.join(root, 'doc.json');
    fs.writeFileSync(file, '{"a":1}\n');
    signReleaseFile({ file, key });
    expect(verifyReleaseFile({ file, allowedSigners })).toBe('operator');
    expect(() => signReleaseFile({ file, key })).toThrow(/signed already/);
    fs.writeFileSync(file, '{"a":2}\n');
    expect(() => verifyReleaseFile({ file, allowedSigners })).toThrow(/does not verify|No allowed signer/);
    const stranger = nodePath.join(root, 'stranger');
    childProcess.execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', stranger]);
    const other = nodePath.join(root, 'other.json');
    fs.writeFileSync(other, '{}\n');
    signReleaseFile({ file: other, key: stranger });
    expect(() => verifyReleaseFile({ file: other, allowedSigners })).toThrow(/No allowed signer/);
    const foreign = nodePath.join(root, 'foreign.json');
    fs.writeFileSync(foreign, '{}\n');
    childProcess.execFileSync('ssh-keygen', ['-q', '-Y', 'sign', '-n', 'git', '-f', key, foreign]);
    expect(() => verifyReleaseFile({ file: foreign, allowedSigners })).toThrow();
  });

  it('acquires an exact commit and tree from a private remote, and refuses a public or unknown one before any fetch', () => {
    const commit = repository('engine-x-private', { 'a.txt': 'a\n' });
    const gitDir = nodePath.join(root, 'acquired', 'workload.git');
    const policy = { repositories: [`${OWNER}/engine-x-private`] };
    const found = acquireRevision({
      gitDir,
      repository: `${OWNER}/engine-x-private`,
      commit: 'main',
      policy,
      resolveUrl,
    });
    expect(found.commit).toBe(commit);
    expect(found.tree).toBe(git(nodePath.join(root, 'work', 'engine-x-private'), 'rev-parse', 'HEAD^{tree}'));
    let fetched = 0;
    const counting = (slug) => {
      fetched += 1;
      return resolveUrl(slug);
    };
    for (const [slug, cls] of [
      [`${OWNER}/engine`, /\(public\)/],
      [`${OWNER}/engine-y-private`, /\(unknown\)/],
    ])
      expect(() =>
        acquireRevision({
          gitDir: nodePath.join(root, 'no.git'),
          repository: slug,
          commit,
          policy,
          resolveUrl: counting,
        }),
      ).toThrow(cls);
    expect(fetched).toBe(0);
    expect(fs.existsSync(nodePath.join(root, 'no.git'))).toBe(false);
  });

  it('reads GitHub with the release read credential only, never with the token of the environment', () => {
    const saved = { GITHUB_TOKEN: process.env.GITHUB_TOKEN, GH_TOKEN: process.env.GH_TOKEN };
    process.env.GITHUB_TOKEN = 'environment-token';
    process.env.GH_TOKEN = 'environment-token';
    try {
      expect(() =>
        acquireRevision({
          gitDir: nodePath.join(root, 'github.git'),
          repository: `${OWNER}/engine-x-private`,
          commit: 'main',
          policy: { repositories: [`${OWNER}/engine-x-private`] },
          resolveUrl: (slug) => `https://github.com/${slug}`,
        }),
      ).toThrow(/release read credential only/);
      expect(fs.existsSync(nodePath.join(root, 'github.git'))).toBe(false);
    } finally {
      for (const [name, value] of Object.entries(saved))
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
  });

  it('takes each GitHub credential from one root-owned file of mode 0600, and scopes the release read to the release', () => {
    const file = nodePath.join(root, 'release-read');
    const uid = process.getuid();
    const token = (options) => credentialFileToken('release-read', options);
    expect(() => token({ file, uid })).toThrow(/control host alone holds it/);
    expect(() => credentialFileToken('source-write', { file, uid })).toThrow(/root workstation alone holds it/);
    expect(() => credentialFileToken('release-write', { file, uid })).toThrow(/no GitHub credential purpose/);
    fs.writeFileSync(file, 'read-token\n', { mode: 0o600 });
    expect(token({ file, uid })).toBe('read-token');
    expect(() => token({ file, uid: uid + 1 })).toThrow(/no regular file of uid/);
    fs.chmodSync(file, 0o640);
    expect(() => token({ file, uid })).toThrow(/mode 0600/);
    fs.chmodSync(file, 0o600);
    fs.writeFileSync(file, 'two tokens\n');
    expect(() => token({ file, uid })).toThrow(/no single token/);
    const link = nodePath.join(root, 'link');
    fs.writeFileSync(file, 'read-token\n');
    fs.symlinkSync(file, link);
    expect(() => token({ file: link, uid })).toThrow(/no regular file/);
    const scope = releaseReadScope({
      deployId: 'dd-x',
      owner: OWNER,
      products: [{ name: 'product-a', repository: `${OWNER}/product-a` }],
    });
    expect(scope).toContain(`${OWNER}/product-a-private`);
    expect(scope).toContain(`${OWNER}/engine-control-private`);
    expect(scope.every((slug) => slug.endsWith('-private'))).toBe(true);
  });

  it('fits a release read credential to the private repositories of the release, and names each misfit', async () => {
    const scope = [`${OWNER}/engine-control-private`, `${OWNER}/product-a-private`];
    const repositories = {
      [`${OWNER}/engine-control-private`]: { full_name: `${OWNER}/engine-control-private`, private: true },
      [`${OWNER}/product-a-private`]: { full_name: `${OWNER}/product-a-private`, private: true },
    };
    const github =
      (listed, known = repositories) =>
      async (method, route, { token }) => {
        expect([method, token]).toEqual(['GET', `github_pat_${'a'.repeat(30)}`]);
        if (route.startsWith('/user/repos')) return { data: listed };
        const slug = route.slice('/repos/'.length);
        if (!known[slug]) throw Object.assign(new Error('not found'), { status: 404 });
        return { data: known[slug] };
      };
    const token = `github_pat_${'a'.repeat(30)}`;
    expect(await releaseReadProblems({ token, scope, request: github(Object.values(repositories)) })).toEqual([]);
    const other = { full_name: `${OWNER}/engine-core-private`, private: true };
    const open = { full_name: `${OWNER}/public-docs`, private: false };
    expect(
      await releaseReadProblems({ token, scope, request: github([...Object.values(repositories), other, open]) }),
    ).toEqual([`the release read credential also reads ${OWNER}/engine-core-private`]);
    const missing = { [`${OWNER}/engine-control-private`]: repositories[`${OWNER}/engine-control-private`] };
    expect(await releaseReadProblems({ token, scope, request: github([], missing) })).toEqual([
      `the release read credential cannot read ${OWNER}/product-a-private (404)`,
    ]);
    const classic = await releaseReadProblems({
      token: 'ghp_x',
      scope: [],
      request: async () => ({ data: [] }),
    });
    expect(classic).toEqual(['the release read credential is no fine-grained token']);
  });

  it('finds every public or unknown remote of a checkout: fetch, push, insteadOf and submodule URLs', () => {
    const checkout = nodePath.join(root, 'checkout');
    fs.mkdirpSync(checkout);
    git(checkout, 'init', '-q');
    git(checkout, 'remote', 'add', 'origin', `https://github.com/${OWNER}/engine-control-private.git`);
    fs.writeFileSync(
      nodePath.join(checkout, '.gitmodules'),
      '[submodule "lib"]\n\tpath = lib\n\turl = https://github.com/fixture/engine.git\n',
    );
    git(checkout, 'add', '.gitmodules');
    git(checkout, 'commit', '-q', '-m', 'modules');
    const policy = { repositories: [`${OWNER}/engine-control-private`] };
    const problems = () => sourceRemoteProblems({ checkouts: [{ name: 'control plane', dir: checkout }], ...policy });
    expect(problems().map(({ direction, class: cls }) => `${direction}:${cls}`)).toEqual(['submodule:public']);
    git(checkout, 'rm', '-q', '.gitmodules');
    git(checkout, 'commit', '-q', '-m', 'no modules');
    expect(problems()).toEqual([]);
    git(checkout, 'remote', 'set-url', '--push', 'origin', 'https://github.com/fixture/engine.git');
    expect(problems().map(({ direction }) => direction)).toEqual(['push']);
    git(checkout, 'remote', 'set-url', '--push', 'origin', `https://github.com/${OWNER}/engine-control-private.git`);
    git(
      checkout,
      'config',
      `url.https://github.com/${OWNER}/engine.insteadOf`,
      `https://github.com/${OWNER}/engine-control-private`,
    );
    expect(problems().map(({ class: cls }) => cls)).toContain('public');
    const bare = nodePath.join(root, 'bare');
    fs.mkdirpSync(bare);
    git(bare, 'init', '-q');
    expect(sourceRemoteProblems({ checkouts: [{ name: 'bare', dir: bare }], ...policy })[0].reason).toMatch(
      /no remote/,
    );
  });

  it('carries the control plane in a signed bundle and refuses a tampered one', () => {
    const commit = repository('engine-control-private', { 'bin/index.js': 'cli\n' });
    const out = nodePath.join(root, 'control.bundle');
    const written = createSourceBundle({ repository: `${OWNER}/engine-control-private`, commit, out, key, resolveUrl });
    expect(written.commit).toBe(commit);
    const source = { repository: `${OWNER}/engine-control-private`, commit, tree: written.tree };
    const found = verifySourceBundle({ bundle: out, allowedSigners, gitDir: nodePath.join(root, 'cp.git'), source });
    expect(found).toMatchObject({
      commit,
      tree: written.tree,
      bundle: { bundle: { sha256: written.sha256, signer: 'operator' } },
    });
    expect(() =>
      verifySourceBundle({
        bundle: out,
        allowedSigners,
        gitDir: nodePath.join(root, 'cp2.git'),
        source: { ...source, commit: 'f'.repeat(40) },
      }),
    ).toThrow(/holds no commit/);
    fs.appendFileSync(out, 'tampered');
    expect(() =>
      verifySourceBundle({ bundle: out, allowedSigners, gitDir: nodePath.join(root, 'cp3.git'), source }),
    ).toThrow(/does not verify|No allowed signer/);
  });

  it('pins two distinct control-plane and workload identities and the products the lock pins', async () => {
    const engineCommit = 'e'.repeat(40);
    repository(
      'engine-control-private',
      { 'package-lock.json': '{"lockfileVersion":3}\n' },
      `Update engine-control-private\n\nUnderpost-Source: engine@${engineCommit}\nUnderpost-Generator: engine@${engineCommit}\nUnderpost-Role: control-plane-source`,
    );
    repository('engine-private', { 'conf/.keep': '' });
    repository(
      'engine-x-private',
      { 'a.txt': 'workload\n', 'package.json': '{"name":"x"}\n', 'package-lock.json': '{"name":"x"}\n' },
      `Update\n\nUnderpost-Generator: engine@${'1'.repeat(40)}`,
    );
    repository('engine-x-config-private', {
      'conf/dd-x/conf.server.json': '{"www.x.test":{"/":{}}}\n',
      'conf/dd-x/package.json': '{"name":"engine"}\n',
    });
    const first = repository('product-a-private', { 'v.txt': '1\n' });
    const work = nodePath.join(root, 'work', 'product-a-private');
    fs.writeFileSync(nodePath.join(work, 'v.txt'), '2\n');
    git(work, 'commit', '-q', '-am', 'head');
    git(work, 'push', '-q', nodePath.join(remotes, 'product-a-private.git'), 'HEAD:main');
    const onMaster = repository('product-m-private', { 'm.txt': 'm\n' });
    git(root, '--git-dir', nodePath.join(remotes, 'product-m-private.git'), 'branch', '-m', 'main', 'master');
    repository('deployment-private', {
      'underpost.lock.json': JSON.stringify({
        lockVersion: 2,
        sources: {
          'product-a': { repository: `${OWNER}/product-a`, revision: first },
          'product-m': { repository: `${OWNER}/product-m`, revision: onMaster },
        },
      }),
    });
    const metadata = async (slug) => ({ repository: slug, visibility: 'private', archived: false });
    const products = [
      { name: 'product-a', repository: `${OWNER}/product-a` },
      { name: 'product-m', repository: `${OWNER}/product-m` },
      { name: 'deployment', repository: `${OWNER}/deployment` },
    ];
    const resolved = await resolvePlanSources({
      deployId: 'dd-x',
      owner: OWNER,
      releaseRepositories: products,
      metadata,
      resolveUrl,
    });
    expect(resolved.serverConfig).toEqual({ 'www.x.test': { '/': {} } });
    expect(resolved.sources.products.find(({ name }) => name === 'product-m')).toMatchObject({
      repository: `${OWNER}/product-m-private`,
      commit: onMaster,
      lockedBy: 'deployment',
    });
    repository('product-n-private', { 'n.txt': 'n\n' });
    git(root, '--git-dir', nodePath.join(remotes, 'product-n-private.git'), 'branch', '-m', 'main', 'master');
    await expect(
      resolvePlanSources({
        deployId: 'dd-x',
        owner: OWNER,
        releaseRepositories: [...products, { name: 'product-n', repository: `${OWNER}/product-n` }],
        metadata,
        resolveUrl,
      }),
    ).rejects.toThrow(/product-n-private has no main branch, and the deployment lock pins no revision of it/);
    const { controlPlane, workload } = resolved.sources;
    expect(controlPlane.commit).not.toBe(workload.commit);
    expect(controlPlane.lineage).toEqual({ repository: 'engine', commit: engineCommit });
    expect(resolved.sources.products.find(({ name }) => name === 'product-a')).toMatchObject({
      repository: `${OWNER}/product-a-private`,
      commit: first,
      lockedBy: 'deployment',
    });
    expect(resolved.lockfiles.map(({ path }) => path)).toEqual([
      'controlPlane/package-lock.json',
      'workload/package-lock.json',
    ]);
    // The build of the workload source writes its lockfile: the configuration repository holds none.
    expect(resolved.installation).toEqual({ manifest: '{"name":"x"}\n', lockfile: '{"name":"x"}\n' });
    expect(resolved.visibility.every(({ visibility }) => visibility === 'private')).toBe(true);
    await expect(
      resolvePlanSources({
        deployId: 'dd-x',
        owner: OWNER,
        releaseRepositories: [],
        metadata: async (slug) => ({
          repository: slug,
          visibility: slug.endsWith('engine-private') ? 'public' : 'private',
        }),
        resolveUrl,
      }),
    ).rejects.toThrow(/is public/);
    expect(controlPlane.branch).toBe('main');
    for (const name of ['engine-control-private', 'engine-private', 'engine-x-private', 'engine-x-config-private'])
      git(root, '--git-dir', nodePath.join(remotes, `${name}.git`), 'branch', '-m', 'main', 'release-x');
    const channel = await resolvePlanSources({
      deployId: 'dd-x',
      owner: OWNER,
      branch: 'release-x',
      releaseRepositories: products,
      metadata,
      resolveUrl,
    });
    expect(channel.sources.controlPlane).toMatchObject({ commit: controlPlane.commit, branch: 'release-x' });
    expect(channel.sources.shared.branch).toBe('release-x');
    expect(channel.sources.products.find(({ name }) => name === 'product-m')).not.toHaveProperty('branch');
    await expect(
      resolvePlanSources({ deployId: 'dd-x', owner: OWNER, releaseRepositories: products, metadata, resolveUrl }),
    ).rejects.toThrow(/engine-control-private has no main branch/);
  });

  it('pins, acquires and stages the repositories an image serves, and refuses a public one', async () => {
    for (const name of ['engine-control-private', 'engine-private', 'engine-x-private'])
      repository(name, { [`${name}.txt`]: `${name}\n` });
    const site = { client: null, runtime: 'static', repository: { repo: `${OWNER}/my_site` } };
    repository('engine-x-config-private', {
      'conf/dd-x/conf.server.json': JSON.stringify({
        'www.x.test': { '/': site },
        'x.test': { '/': { runtime: 'static', redirect: 'https://www.x.test' } },
      }),
    });
    const commit = repository('my_site', { 'index.html': 'home\n', 'package-lock.json': '{"lockfileVersion":3}\n' });
    const engine = nodePath.join(root, 'engine');
    git(root, 'clone', '-q', nodePath.join(remotes, 'engine-control-private.git'), engine);
    git(root, 'clone', '-q', nodePath.join(remotes, 'engine-private.git'), nodePath.join(engine, 'engine-private'));
    for (const [checkout, name] of [
      [engine, 'engine-control-private'],
      [nodePath.join(engine, 'engine-private'), 'engine-private'],
    ])
      git(checkout, 'remote', 'set-url', 'origin', `https://github.com/${OWNER}/${name}`);
    const live =
      (visibility = 'private') =>
      async (slug) => ({
        repository: slug,
        visibility: slug.endsWith('my_site') ? visibility : 'private',
        archived: false,
        defaultBranch: 'main',
      });
    const params = { deployId: 'dd-x', owner: OWNER, releaseRepositories: [], routes: true, resolveUrl };
    await expect(resolvePlanSources({ ...params, metadata: live('public') })).rejects.toThrow(/my_site is public/);
    const resolved = await resolvePlanSources({ ...params, metadata: live() });
    expect(resolved.sources.sites).toMatchObject([{ name: 'site-my-site', repository: `${OWNER}/my_site`, commit }]);
    expect(resolved.lockfiles, 'a site installs no package').toEqual([]);
    const planned = (sources, visibility = resolved.visibility) =>
      privateReleasePlanFactory({
        releaseId: releaseIdFactory(),
        deployId: 'dd-x',
        actor: 'operator',
        controlHost: 'control',
        sources,
        dependencies: { profile: 'connected', policy: POLICY, toolchain: {}, lockfiles: [] },
        components: [
          {
            component: 'engine',
            repository: 'underpost/engine-x',
            source: 'workload',
            with: ['workloadConfig'],
            routes: resolved.routes,
            resources: RESOURCES,
          },
        ],
        target: { namespace: 'apps', nodes: ['worker-1'] },
        previousGroup: '',
        visibility,
        buildNode: buildNodeOf('control'),
        executionContexts: [],
      });
    const plan = planned(resolved.sources);
    expect(planProblems(plan)).toEqual([]);
    const unlisted = planned(
      resolved.sources,
      resolved.visibility.filter(({ repository: slug }) => !slug.endsWith('my_site')),
    );
    expect(planProblems(unlisted)).toEqual([`sites[0]: ${OWNER}/my_site is no private repository`]);
    const { directory, plan: planFile } = savePlan({ plan });
    signReleaseFile({ file: planFile, key });
    const { sources } = acquireRelease({ releaseId: plan.releaseId, allowedSigners, engineRoot: engine, resolveUrl });
    expect(sources.at(-1)).toMatchObject({ name: 'site-my-site', commit });
    const [build] = releaseBuildPlans({ plan, directory, engineRoot: engine });
    expect(build.sources.at(-1)).toMatchObject({ at: 'sites/site-my-site', repository: `${OWNER}/my_site`, commit });
    expect(JSON.parse(build.files['sites/routes.json'])).toEqual(resolved.routes);
    expect(build.sources.find(({ at }) => at === 'workloadConfig')).toMatchObject({
      repository: resolved.sources.workloadConfig.repository,
      commit: resolved.sources.workloadConfig.commit,
    });
    expect(build.buildArgs).toMatchObject({ WORKLOAD_DEPLOY_ID: 'dd-x' });
    expect(build.buildArgs).not.toHaveProperty('NODE_VERSION');
  });

  it('reads a signed plan and manifest, refuses an unsigned or changed one, and journals each transfer', async () => {
    const commit = (c) => c.repeat(40);
    const source = (repository, c) => ({ repository, commit: commit(c), tree: commit('b') });
    const plan = privateReleasePlanFactory({
      releaseId: releaseIdFactory(),
      deployId: 'dd-x',
      actor: 'operator',
      controlHost: 'control',
      sources: {
        controlPlane: { ...source(`${OWNER}/engine-control-private`, 'a'), transport: 'git', lineage: null },
        shared: source(`${OWNER}/engine-private`, 'c'),
        workload: source(`${OWNER}/engine-x-private`, 'd'),
        workloadConfig: source(`${OWNER}/engine-x-config-private`, '4'),
        products: [],
      },
      dependencies: { profile: 'connected', policy: POLICY, toolchain: {}, lockfiles: [] },
      components: [{ component: 'engine', repository: 'underpost/engine-x', source: 'workload', resources: RESOURCES }],
      target: { namespace: 'apps', nodes: ['worker-1', 'worker-2'] },
      previousGroup: '',
      visibility: [],
      buildNode: buildNodeOf('control'),
      executionContexts: [],
    });
    const { directory, plan: planFile } = savePlan({ plan });
    expect(() => readPlan({ releaseId: plan.releaseId, allowedSigners })).toThrow(/no signature/);
    signReleaseFile({ file: planFile, key });
    expect(readPlan({ releaseId: plan.releaseId, allowedSigners }).signer).toBe('operator');
    expect(() => savePlan({ plan })).toThrow(/EEXIST/);
    const archive = nodePath.join(directory, 'images', 'engine.oci.tar');
    fs.outputFileSync(archive, 'archive');
    const archiveSha = childProcess.execFileSync('sha256sum', [archive], { encoding: 'utf8' }).split(' ')[0];
    const manifest = sealManifest({
      plan,
      images: {
        engine: {
          repository: 'underpost/engine-x',
          reference: `localhost/engine-x@sha256:${sha('1')}`,
          digest: `sha256:${sha('1')}`,
          platform: 'linux/amd64',
          context: { sha256: sha('2') },
          archive: { path: 'images/engine.oci.tar', sha256: archiveSha, size: fs.statSync(archive).size },
          sbom: { sha256: sha('4') },
          provenance: { sha256: sha('5') },
        },
      },
      build: {
        profile: 'connected',
        policy: POLICY.revision,
        network: 'underpost-release',
        egress: null,
        resolved: { releaseId: plan.releaseId, baseImages: [], lockfiles: [] },
      },
    });
    const manifestFile = nodePath.join(directory, 'manifest.json');
    writeOnce(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
    signReleaseFile({ file: manifestFile, key });
    const read = readManifest({ releaseId: plan.releaseId, allowedSigners });
    expect(read.manifest.digest).toBe(manifest.digest);
    expect(missingTransfers(read)).toEqual(['engine/worker-1', 'engine/worker-2']);

    const imported = [];
    let fail = 'worker-2';
    const approvalDigest = 'f'.repeat(64);
    const sendImage = async ({ node, args, archive: file }) => {
      if (node === fail) throw new Error(`${node} refused engine`);
      expect(args).toEqual({
        releaseId: plan.releaseId,
        deployId: plan.deployId,
        approvalDigest,
        component: 'engine',
        reference: `localhost/engine-x@sha256:${sha('1')}`,
        digest: `sha256:${sha('1')}`,
        sha256: archiveSha,
        size: fs.statSync(archive).size,
        platform: 'linux/amd64',
        vm: '',
      });
      expect(file).toBe(archive);
      imported.push(node);
      return { ...args, nodeId: node, requestId: `req-${node}` };
    };
    const transfer = () => transferRelease({ releaseId: plan.releaseId, allowedSigners, approvalDigest, sendImage });
    await expect(transfer()).rejects.toThrow(/worker-2 refused engine/);
    expect(missingTransfers(read)).toEqual(['engine/worker-2']);
    fail = '';
    await transfer();
    expect(imported).toEqual(['worker-1', 'worker-2']);
    expect(missingTransfers(read)).toEqual([]);

    const confirm = (send) =>
      confirmReleaseImage({
        manifest: read.manifest,
        directory,
        component: 'engine',
        nodes: ['worker-1', 'worker-2'],
        approvalDigest,
        sendImage: send,
      });
    expect(await confirm(sendImage)).toEqual([
      { node: 'worker-1', digest: `sha256:${sha('1')}` },
      { node: 'worker-2', digest: `sha256:${sha('1')}` },
    ]);
    const other = async (request) => ({ ...(await sendImage(request)), nodeId: 'worker-9' });
    await expect(confirm(other)).rejects.toThrow('worker-1 sent no receipt of engine');

    fs.appendFileSync(archive, 'changed');
    await expect(transfer()).rejects.toThrow(/differs from the manifest/);
    fs.chmodSync(manifestFile, 0o600);
    fs.writeFileSync(manifestFile, JSON.stringify({ ...manifest, target: { ...manifest.target, nodes: ['other'] } }));
    expect(() => readManifest({ releaseId: plan.releaseId, allowedSigners })).toThrow(
      /does not verify|No allowed signer/,
    );
  });

  it('refuses a control host whose checkouts differ from the plan or read a public remote', () => {
    const engine = nodePath.join(root, 'engine');
    fs.mkdirpSync(engine);
    git(engine, 'init', '-q');
    fs.writeFileSync(nodePath.join(engine, 'package.json'), '{}\n');
    const cronJob = nodePath.join(engine, 'manifests/cronjobs/dd-cron/dd-cron-backup.yaml');
    const deployment = nodePath.join(engine, 'manifests/deployment/dd-x/deployment.yaml');
    for (const file of [cronJob, deployment]) fs.outputFileSync(file, 'one\n');
    git(engine, 'add', '-A');
    git(engine, 'commit', '-q', '-m', 'cp');
    git(engine, 'remote', 'add', 'origin', `https://github.com/${OWNER}/engine-control-private`);
    const shared = nodePath.join(engine, 'engine-private');
    fs.mkdirpSync(shared);
    git(shared, 'init', '-q');
    const generated = [
      'conf/dd-x/build/production/deployment.yaml',
      'conf/dd-x/instances/x-server/build/production/deployment.yaml',
      'conf/dd-x/client-bundle.json',
    ];
    const authored = ['conf/dd-x/instances/x-server/env/production.env', 'conf/dd-y/build/production/deployment.yaml'];
    for (const path of [...generated, ...authored]) fs.outputFileSync(nodePath.join(shared, path), 'one\n');
    git(shared, 'add', '-A');
    git(shared, 'commit', '-q', '-m', 'conf');
    git(shared, 'remote', 'add', 'origin', `https://github.com/${OWNER}/engine-private`);
    const head = (dir) => ({ commit: git(dir, 'rev-parse', 'HEAD'), tree: git(dir, 'rev-parse', 'HEAD^{tree}') });
    const plan = {
      deployId: 'dd-x',
      sources: {
        controlPlane: { repository: `${OWNER}/engine-control-private`, ...head(engine) },
        shared: { repository: `${OWNER}/engine-private`, ...head(shared) },
        products: [],
      },
      visibility: [{ repository: `${OWNER}/engine-control-private` }, { repository: `${OWNER}/engine-private` }],
    };
    const directory = nodePath.join(root, 'release');
    expect(hostCheckoutProblems({ plan, engineRoot: engine, directory })).toEqual([]);
    fs.writeFileSync(nodePath.join(engine, 'package.json'), '{"dependencies":{}}\n');
    expect(hostCheckoutProblems({ plan, engineRoot: engine, directory })).toEqual([]);
    // The fleet sync renders the CronJob manifests for the node; every other change of the runner refuses the host.
    fs.writeFileSync(cronJob, 'two\n');
    expect(hostCheckoutProblems({ plan, engineRoot: engine, directory })).toEqual([]);
    fs.writeFileSync(deployment, 'two\n');
    expect(hostCheckoutProblems({ plan, engineRoot: engine, directory })).toEqual([
      'control plane has uncommitted changes: manifests/deployment/dd-x/deployment.yaml',
    ]);
    fs.writeFileSync(deployment, 'one\n');
    // A deploy renders these files itself; every other change of the shared configuration refuses the host.
    for (const path of generated) fs.writeFileSync(nodePath.join(shared, path), 'two\n');
    expect(hostCheckoutProblems({ plan, engineRoot: engine, directory })).toEqual([]);
    for (const path of authored) {
      fs.writeFileSync(nodePath.join(shared, path), 'two\n');
      expect(hostCheckoutProblems({ plan, engineRoot: engine, directory })).toEqual([
        `engine-private has uncommitted changes: ${path}`,
      ]);
      fs.writeFileSync(nodePath.join(shared, path), 'one\n');
    }
    git(engine, 'remote', 'set-url', 'origin', 'https://github.com/underpostnet/engine');
    expect(hostCheckoutProblems({ plan, engineRoot: engine, directory }).join()).toMatch(/\(public\)/);
    git(engine, 'remote', 'set-url', 'origin', `https://github.com/${OWNER}/engine-control-private`);
    git(engine, 'commit', '-q', '--allow-empty', '-m', 'moved');
    expect(hostCheckoutProblems({ plan, engineRoot: engine, directory }).join()).toMatch(/does not stand at/);
  });

  it('acquires every source into the release and makes a detached checkout of each product, changing no runner', async () => {
    const engine = nodePath.join(root, 'engine');
    for (const name of ['engine-control-private', 'engine-private', 'engine-x-config-private'])
      repository(name, { [`${name}.txt`]: `${name}\n` });
    const lock = (spec) => JSON.stringify({ lockfileVersion: 3, packages: { '': { dependencies: { a: spec } } } });
    repository('engine-x-private', {
      Dockerfile: 'FROM rockylinux/rockylinux:9\nRUN npm ci\n',
      'package.json': JSON.stringify({ dependencies: { a: '^1.0.0' } }),
      'package-lock.json': lock('^2.0.0'),
    });
    const product = repository('product-a-private', { 'v.txt': '1\n' });
    git(root, 'clone', '-q', nodePath.join(remotes, 'engine-control-private.git'), engine);
    git(engine, 'remote', 'set-url', 'origin', `https://github.com/${OWNER}/engine-control-private`);
    git(root, 'clone', '-q', nodePath.join(remotes, 'engine-private.git'), nodePath.join(engine, 'engine-private'));
    git(
      nodePath.join(engine, 'engine-private'),
      'remote',
      'set-url',
      'origin',
      `https://github.com/${OWNER}/engine-private`,
    );
    const resolved = await resolvePlanSources({
      deployId: 'dd-x',
      owner: OWNER,
      releaseRepositories: [{ name: 'product-a', repository: `${OWNER}/product-a` }],
      metadata: async (slug) => ({ repository: slug, visibility: 'private', archived: false }),
      resolveUrl,
    });
    const plan = privateReleasePlanFactory({
      releaseId: releaseIdFactory(),
      deployId: 'dd-x',
      actor: 'operator',
      controlHost: 'control',
      sources: resolved.sources,
      dependencies: { profile: 'connected', policy: POLICY, toolchain: {}, lockfiles: resolved.lockfiles },
      components: [{ component: 'engine', repository: 'underpost/engine-x', source: 'workload', resources: RESOURCES }],
      target: { namespace: 'apps', nodes: ['worker-1'] },
      previousGroup: '',
      visibility: resolved.visibility,
      buildNode: buildNodeOf('control'),
      executionContexts: [],
    });
    const { directory, plan: planFile } = savePlan({ plan });
    signReleaseFile({ file: planFile, key });
    const before = git(engine, 'status', '--porcelain');
    const acquired = acquireRelease({ releaseId: plan.releaseId, allowedSigners, engineRoot: engine, resolveUrl });
    expect(acquired.sources.map(({ name }) => name)).toEqual([
      'controlPlane',
      'shared',
      'workload',
      'workloadConfig',
      'product-a',
    ]);
    const checkout = nodePath.join(directory, 'checkouts', 'product-a');
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(product);
    expect(fs.readFileSync(nodePath.join(checkout, 'v.txt'), 'utf8')).toBe('1\n');
    expect(git(checkout, 'remote', 'get-url', 'origin')).toBe(`https://github.com/${OWNER}/product-a-private`);
    expect(git(engine, 'status', '--porcelain')).toBe(before);
    expect(fs.existsSync(nodePath.join(engine, 'product-a'))).toBe(false);
    expect(hostCheckoutProblems({ plan, engineRoot: engine, directory })).toEqual([]);
    git(checkout, 'checkout', '-q', '--detach', 'HEAD~0');
    fs.writeFileSync(nodePath.join(checkout, 'generated.txt'), 'built\n');
    expect(hostCheckoutProblems({ plan, engineRoot: engine, directory })).toEqual([]);
    const store = nodePath.join(root, 'store');
    const workspace = ReleaseWorkspace.materialize({
      root: store,
      releaseId: 'v1-a',
      record: { sourceRepository: `${OWNER}/product-a-private`, sourceRevision: product },
      repository: checkout,
    });
    expect(fs.readFileSync(nodePath.join(workspace.sourceDir, 'v.txt'), 'utf8')).toBe('1\n');
    workspace.cleanup();

    const pulled = [];
    await expect(
      prepareDependencies({
        releaseId: plan.releaseId,
        allowedSigners,
        engineRoot: engine,
        resolveBase: ({ image }) => pulled.push(image),
        openEgress: () => pulled.push('egress'),
      }),
    ).rejects.toThrow(/workload\/package-lock.json: the lockfile dependencies differ from the manifest/);
    expect(pulled).toEqual([]);
    expect(fs.existsSync(nodePath.join(directory, 'dependencies.json'))).toBe(false);
  });

  /** An approved release of one component whose sources are acquired, built on `buildNode`. */
  const acquiredRelease = async (buildNode = 'control') => {
    const engine = nodePath.join(root, 'engine');
    for (const name of ['engine-control-private', 'engine-private', 'engine-x-config-private'])
      repository(name, { [`${name}.txt`]: `${name}\n` });
    repository('engine-x-private', {
      Dockerfile: 'FROM rockylinux/rockylinux:9\nRUN npm ci\n',
      'package.json': JSON.stringify({ dependencies: { a: '^1.0.0' } }),
      'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { '': { dependencies: { a: '^1.0.0' } } } }),
    });
    git(root, 'clone', '-q', nodePath.join(remotes, 'engine-control-private.git'), engine);
    git(engine, 'remote', 'set-url', 'origin', `https://github.com/${OWNER}/engine-control-private`);
    git(root, 'clone', '-q', nodePath.join(remotes, 'engine-private.git'), nodePath.join(engine, 'engine-private'));
    git(
      nodePath.join(engine, 'engine-private'),
      'remote',
      'set-url',
      'origin',
      `https://github.com/${OWNER}/engine-private`,
    );
    const resolved = await resolvePlanSources({
      deployId: 'dd-x',
      owner: OWNER,
      releaseRepositories: [],
      metadata: async (slug) => ({ repository: slug, visibility: 'private', archived: false }),
      resolveUrl,
    });
    const policy = dependencyPolicyOf({
      capabilities: {
        build: {
          endpoints: [
            { host: 'nodejs.org', category: 'tool-archive' },
            { host: 'registry.npmjs.org', category: 'npm-registry' },
          ],
        },
      },
      artifacts: {
        files: {
          [`node-linux-${process.arch}`]: {
            version: '24.15.0',
            url: 'https://nodejs.org/dist/n.tar.xz',
            sha256: sha('a'),
          },
        },
      },
    });
    const plan = privateReleasePlanFactory({
      releaseId: releaseIdFactory(),
      deployId: 'dd-x',
      actor: 'operator',
      controlHost: 'control',
      sources: resolved.sources,
      dependencies: { profile: 'connected', policy, toolchain: {}, lockfiles: resolved.lockfiles },
      components: [{ component: 'engine', repository: 'underpost/engine-x', source: 'workload', resources: RESOURCES }],
      target: { namespace: 'apps', nodes: ['worker-1'] },
      previousGroup: '',
      visibility: resolved.visibility,
      buildNode: buildNodeOf(buildNode),
      executionContexts: [],
    });
    const { directory, plan: planFile } = savePlan({ plan });
    signReleaseFile({ file: planFile, key });
    acquireRelease({ releaseId: plan.releaseId, allowedSigners, engineRoot: engine, resolveUrl });
    return { engine, plan, policy, directory };
  };

  it('pulls the base images in the namespace of the builder with no credential, and records the dependencies once', async () => {
    const { engine, plan, policy, directory } = await acquiredRelease();
    const previous = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = 'ghp_fixture';
    const pulled = [];
    const opened = [];
    const builder = { account: 'builder', uid: 990, gid: 990, home: '/b/home', root: '/b' };
    const openEgress = async (egress) => {
      opened.push(egress);
      return {
        namespace: 'ns:/proc/4242/ns/net',
        proxyUrl: 'http://127.0.0.1:3128',
        close: async () => opened.push('closed'),
      };
    };
    try {
      await expect(
        prepareDependencies({
          releaseId: plan.releaseId,
          allowedSigners,
          engineRoot: engine,
          builder,
          openEgress,
          resolveBase: () => {
            const refused = { method: 'CONNECT', host: 'blobs.registry.invalid', port: 443, allowed: false };
            fs.appendFileSync(nodePath.join(directory, 'egress.jsonl'), `${JSON.stringify(refused)}\n`);
            throw Object.assign(new Error('exit=125'), { stderr: 'Trying to pull\nError: copying blob: Forbidden\n' });
          },
        }),
      ).rejects.toThrow(
        'rockylinux/rockylinux:9 did not pull: Error: copying blob: Forbidden; ' +
          'the egress proxy refused blobs.registry.invalid',
      );
      expect(fs.existsSync(nodePath.join(directory, 'dependencies.json'))).toBe(false);
      const dependencies = await prepareDependencies({
        releaseId: plan.releaseId,
        allowedSigners,
        engineRoot: engine,
        builder,
        openEgress,
        run: (command, args, options) => {
          if (command !== 'runuser') return runCommandSync(command, args, options);
          pulled.push(args.slice(args.indexOf('PATH=/usr/local/bin:/usr/bin:/bin') + 1));
          return { code: 0, stdout: '', stderr: '' };
        },
        resolveBase: ({ image, env, run }) => {
          run('podman', ['pull', image], { env });
          return {
            image,
            qualified: `docker.io/${image}`,
            id: 'i'.repeat(64),
            repoDigest: `docker.io/${image}@sha256:${sha('d')}`,
          };
        },
      });
      const [argv] = pulled;
      const command = argv.indexOf('podman');
      expect(pulled).toHaveLength(1);
      expect(argv.slice(0, command)).toContain('HTTPS_PROXY=http://127.0.0.1:3128');
      expect(argv.join(' ')).not.toContain('ghp_fixture');
      expect(argv.slice(command)).toEqual([
        ...['podman', 'unshare', 'nsenter', '--net=/proc/4242/ns/net'],
        ...['podman', 'pull', 'rockylinux/rockylinux:9'],
      ]);
      const log = nodePath.join(directory, 'egress.jsonl');
      expect(opened).toEqual([{ builder, policy, log }, 'closed', { builder, policy, log }, 'closed']);
      expect(dependencies).toMatchObject({
        releaseId: plan.releaseId,
        profile: 'connected',
        policy: policy.revision,
        baseImages: [
          { image: 'rockylinux/rockylinux:9', repoDigest: `docker.io/rockylinux/rockylinux:9@sha256:${sha('d')}` },
        ],
        artifacts: [{ id: `node-linux-${process.arch}`, version: '24.15.0' }],
        lockfiles: [{ path: 'workload/package-lock.json', ecosystem: 'npm', packages: 0 }],
      });
      expect(dependencies.limitations.map(({ id }) => id)).toContain('staged-cli-dependencies');
      const again = await prepareDependencies({
        releaseId: plan.releaseId,
        allowedSigners,
        engineRoot: engine,
        resolveBase: () => {
          throw new Error('resolved twice');
        },
      });
      expect(again).toEqual(dependencies);
    } finally {
      if (previous === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = previous;
    }
    expect(fs.existsSync(nodePath.join(directory, 'dependencies.json'))).toBe(true);
  });

  /**
   * A builder host fit to build: the rootless builder, its egress, a runner that answers its Podman commands, the
   * capacity and the lock of the node, and the `gitleaks` of the build stage on the PATH.
   */
  const builderFixture = () => {
    const owner = nodePath.join(root, 'builder');
    const builder = {
      account: 'underpost-builder',
      // The builder is never root, also where root runs the suite.
      uid: process.getuid() || 1000,
      gid: process.getgid() || 1000,
      home: nodePath.join(owner, 'home'),
      root: owner,
    };
    for (const area of ['input', 'output', 'cache']) fs.mkdirpSync(nodePath.join(owner, area));
    const openEgress = async () => ({
      network: 'underpost-release',
      namespace: 'ns:/proc/4242/ns/net',
      proxyUrl: 'http://127.0.0.1:3128',
      close: async () => {},
    });
    const base = 'b'.repeat(64);
    const architecture = buildNodeOf().platform.split('/')[1];
    /** An OCI archive with one layer and its configuration, as `podman save` writes it. */
    const saveImage = (archive) => {
      const work = fs.mkdtempSync(nodePath.join(root, 'oci-'));
      const blob = (content) => {
        const digest = crypto.createHash('sha256').update(content).digest('hex');
        fs.outputFileSync(nodePath.join(work, 'blobs/sha256', digest), content);
        return { digest: `sha256:${digest}`, size: content.length };
      };
      fs.outputFileSync(nodePath.join(work, 'layer/usr/bin/app'), 'app\n');
      const layer = childProcess.execFileSync('tar', ['-cz', '-C', nodePath.join(work, 'layer'), 'usr']);
      const config = { os: 'linux', architecture, config: { Env: ['PATH=/bin'] }, history: [] };
      const manifest = {
        config: blob(Buffer.from(JSON.stringify(config))),
        layers: [{ mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', ...blob(layer) }],
      };
      fs.writeJsonSync(nodePath.join(work, 'index.json'), { manifests: [blob(Buffer.from(JSON.stringify(manifest)))] });
      childProcess.execFileSync('tar', ['-cf', archive, '-C', work, 'index.json', 'blobs']);
    };
    const host = { commands: [], packages: true };
    const answer = (stdout = '') => ({ code: 0, stdout, stderr: '' });
    const run = builderHostFactory({
      builder,
      asBuilder: (argv) => {
        const command = argv.join(' ');
        if (argv.includes('info') || argv[0] === 'node') return undefined;
        host.commands.push(command);
        if (argv[1] === 'save') saveImage(argv[argv.indexOf('-o') + 1]);
        if (argv[0] === 'bash') {
          const target = argv[argv.indexOf('export') + 2];
          expect(fs.existsSync(target)).toBe(false);
          if (host.packages) fs.outputFileSync(nodePath.join(target, 'var/lib/rpm/rpmdb.sqlite'), 'db');
          else fs.mkdirpSync(target);
        }
        if (command.includes('{{.Id}}')) return answer(`${base}\n`);
        if (command.includes('{{.Digest}}')) return answer(`sha256:${sha('d')}\n`);
        if (argv[1] === 'create') return answer('container-1\n');
        return answer();
      },
      fallback: (command, args, options) =>
        command === 'rpm' ? answer('bash\t5.1\tx86_64\n') : runCommandSync(command, args, options),
    });
    const capacity = {
      platform: buildNodeOf().platform,
      cpus: 8,
      availableMemoryBytes: 64 * 1024 ** 3,
      reserveBytes: 1024 ** 3,
      freeBytes: 200 * 1024 ** 3,
      diskReserveBytes: 30 * 1024 ** 3,
    };
    const lock = { held: false };
    const steps = {
      builder,
      openEgress,
      run,
      capacityOf: () => capacity,
      acquireLock: async () => (lock.held ? null : { release: () => {} }),
      resolveBase: ({ image }) => ({ image, qualified: image, id: base, repoDigest: `${image}@sha256:${sha('d')}` }),
    };
    const path = process.env.PATH;
    const tools = nodePath.join(root, 'tools');
    fs.outputFileSync(
      nodePath.join(tools, 'gitleaks'),
      '#!/bin/sh\n[ "$1" = version ] && echo 8.30.1 && exit\nwhile [ "$1" != --report-path ]; do shift; done\necho "[]" > "$2"\n',
      { mode: 0o755 },
    );
    /** Runs `work` with the gitleaks of the build stage, and collects what it prints. */
    const withTools = async (work) => {
      process.env.PATH = `${tools}:${path}`;
      host.output = '';
      const write = vi.spyOn(console._stdout, 'write').mockImplementation((chunk) => {
        host.output += chunk;
        return true;
      });
      try {
        return await work();
      } finally {
        write.mockRestore();
        process.env.PATH = path;
      }
    };
    return { owner, host, lock, capacity, steps, withTools };
  };

  it('builds each image as the builder on its build node, names every step, and signs a manifest it checked', async () => {
    const { engine, plan, directory } = await acquiredRelease();
    const { owner, host, lock, capacity, steps, withTools } = builderFixture();
    const { builder, openEgress, run, capacityOf, acquireLock, resolveBase } = steps;
    const ids = { releaseId: plan.releaseId, allowedSigners };
    await prepareDependencies({ ...ids, engineRoot: engine, builder, openEgress, resolveBase });
    const execute = () =>
      executeBuild({
        ...ids,
        node: 'control',
        engineRoot: engine,
        builder,
        catalog: BUILD_CATALOG,
        openEgress,
        acquireLock,
        capacityOf,
        run,
      });
    const authorization = { actor: 'root-workstation', executor: { account: 'private-release-runner' } };
    const seal = { engineRoot: engine, key, version: '0.0.0', authorization, run };
    const build = () => buildRelease({ ...ids, node: 'control', execute, ...seal });

    await withTools(async () => {
      lock.held = true;
      await expect(build()).rejects.toThrow('Another image build runs on control: one build at a time');
      lock.held = false;
      capacity.availableMemoryBytes = RESOURCES.memoryBytes;
      await expect(build()).rejects.toThrow(/engine cannot start on control: the node has .* above its/);
      capacity.availableMemoryBytes = 64 * 1024 ** 3;
      host.packages = false;
      await expect(build()).rejects.toThrow('engine: the image gives no package record for its SBOM');
      expect(fs.existsSync(nodePath.join(directory, 'manifest.json'))).toBe(false);
      host.packages = true;
      host.commands.length = 0;
      await execute();
    });
    const steps_ = ['staging the sources', 'building the image', 'checking the configuration', 'recording the SBOM'];
    const at = [...steps_, 'done, sha256:'].map((step) => host.output.indexOf(step));
    expect(at.every((index) => index >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(host.output).toMatch(/Image 1 of 1, engine, \d+s: building the image/);
    const built = host.commands.find((command) => command.startsWith('podman build '));
    expect(built).toContain('--network ns:/proc/4242/ns/net');
    expect(built).toContain('--build-arg HTTPS_PROXY=http://127.0.0.1:3128');
    expect(built).toContain(`--memory ${RESOURCES.memoryBytes} --cpu-period 100000 --cpu-quota 200000`);
    // The layer cache of the key stays: the build removes its release image alone.
    expect(host.commands).not.toContain('podman image prune --force');
    expect(host.commands.at(-1)).toBe(`podman rmi --force --no-prune localhost/engine-x:${plan.releaseId}`);
    for (const area of ['input', 'output']) expect(fs.readdirSync(nodePath.join(owner, area))).toEqual([]);

    // The coordinator checks each archive itself: a changed byte or a changed receipt seals nothing.
    const archive = nodePath.join(directory, 'images', 'engine.oci.tar');
    const receipts = nodePath.join(directory, 'images', 'receipts.json');
    const bytes = fs.readFileSync(archive);
    const receipt = fs.readFileSync(receipts, 'utf8');
    fs.appendFileSync(archive, 'x');
    expect(() => sealBuild({ ...ids, ...seal })).toThrow(/engine: the archive size differs/);
    fs.writeFileSync(archive, bytes);
    const changed = JSON.parse(receipt);
    changed.components[0].digest = `sha256:${sha('9')}`;
    changed.components[0].materials[0].tree = '0'.repeat(40);
    fs.writeFileSync(receipts, JSON.stringify(changed));
    expect(() => sealBuild({ ...ids, ...seal })).toThrow(
      /the archive is sha256:.*a source tree differs.*the SBOM names/,
    );
    fs.writeFileSync(receipts, receipt);

    const manifest = await buildRelease({ ...ids, node: 'control', execute, ...seal });
    expect(manifest.images.engine).toMatchObject({
      repository: 'underpost/engine-x',
      platform: buildNodeOf().platform,
      archive: { path: 'images/engine.oci.tar' },
      build: { node: 'control', resources: RESOURCES },
    });
    expect(manifest.build).toMatchObject({ authorization, network: 'underpost-release', node: 'control' });
    const read = readManifest(ids);
    expect(read.manifest.digest).toBe(manifest.digest);
    const sbom = fs.readJsonSync(read.manifest.images.engine.sbom.path);
    expect(sbom.components.map(({ purl }) => purl)).toContain('pkg:rpm/bash@5.1?arch=x86_64');
    const provenance = fs.readJsonSync(read.manifest.images.engine.provenance.path);
    expect(JSON.stringify(provenance)).toContain('https://underpost.net/builder/node/control');
    await expect(build()).rejects.toThrow('a release builds once');
  });

  it('reclaims release artifacts before an image that does not fit, and resumes a stopped build after its checked images', async () => {
    const { engine, plan, directory } = await acquiredRelease();
    const { host, capacity, steps, withTools } = builderFixture();
    const { builder, openEgress, run, acquireLock, resolveBase } = steps;
    const ids = { releaseId: plan.releaseId, allowedSigners };
    await prepareDependencies({ ...ids, engineRoot: engine, builder, openEgress, resolveBase });
    const reclaims = [];
    const execute = (capacityOf) =>
      executeBuild({
        ...ids,
        node: 'control',
        engineRoot: engine,
        builder,
        catalog: BUILD_CATALOG,
        openEgress,
        acquireLock,
        capacityOf,
        reclaim: () => {
          reclaims.push(plan.releaseId);
          return [{ releaseId: 'rel-old', bytes: 1024 ** 3, result: 'removed' }];
        },
        run,
      });
    const receipts = nodePath.join(directory, 'images', 'receipts.json');
    const archive = nodePath.join(directory, 'images', 'engine.oci.tar');
    const builds = () => host.commands.filter((command) => command.startsWith('podman build ')).length;

    await withTools(async () => {
      // 5 GiB above the reserve: the layer cache prune and the reclaim run, and the image still does not start.
      await expect(execute(() => ({ ...capacity, freeBytes: 35 * 1024 ** 3 }))).rejects.toThrow(
        'engine cannot start on control: the builder store has 5120 MB above its 30720 MB reserve, the build needs 10240 MB',
      );
      expect(reclaims).toEqual([plan.releaseId]);
      expect(host.commands).toContain('podman image prune --force');
      expect(host.output).toContain('removed the archives and sources of rel-old: 1024 MB');
      await execute(() => capacity);
      expect(reclaims).toHaveLength(1);
      expect(builds()).toBe(1);
      const first = fs.readJsonSync(receipts);
      expect(fs.readJsonSync(nodePath.join(directory, 'images', 'engine.json'))).toEqual({
        planDigest: plan.digest,
        component: first.components[0],
      });

      // A build that stopped after the image left its record and archive, and no receipts.
      fs.removeSync(receipts);
      await execute(() => capacity);
      expect(builds()).toBe(1);
      expect(host.output).toMatch(/Image 1 of 1, engine, \d+s: built by an earlier attempt, sha256:/);
      expect(fs.readJsonSync(receipts).components).toEqual(first.components);

      // An archive that changed is built again.
      fs.removeSync(receipts);
      fs.appendFileSync(archive, 'x');
      await execute(() => capacity);
      expect(builds()).toBe(2);
    });
  });

  it('builds on another node from a signed handoff, and seals on the coordinator what it fetched', async () => {
    const { engine, plan, directory } = await acquiredRelease('build-1');
    const { steps, withTools } = builderFixture();
    const { builder, openEgress, run, capacityOf, acquireLock, resolveBase } = steps;
    const coordinator = process.env.XDG_STATE_HOME;
    const buildNodeState = nodePath.join(root, 'build-1-state');
    const approvals = [];
    /** One request of the coordinator, answered by the build node in its own lifecycle store. */
    const answer = async (node, args, { body = [], output } = {}) => {
      process.env.XDG_STATE_HOME = buildNodeState;
      try {
        return await releaseBuildAction({
          args,
          body: (async function* () {
            for (const file of body) yield* fs.createReadStream(file);
          })(),
          node,
          catalog: BUILD_CATALOG,
          allowedSigners,
          checkApproval: (read) => approvals.push(read.approvedBy),
          steps: {
            dependencies: (releaseId) =>
              prepareDependencies({ releaseId, allowedSigners, engineRoot: engine, builder, openEgress, resolveBase }),
            build: (releaseId) =>
              executeBuild({
                releaseId,
                node,
                allowedSigners,
                engineRoot: engine,
                builder,
                catalog: BUILD_CATALOG,
                openEgress,
                acquireLock,
                capacityOf,
                run,
              }),
          },
          ...(output ? { output } : {}),
          run,
        });
      } finally {
        process.env.XDG_STATE_HOME = coordinator;
      }
    };
    const stages = [];
    /** The link to `node`; `alter` changes the files of a handoff on the way. */
    const linkOf = (node, alter = (files) => files) => ({
      request: async (args, options = {}) => {
        stages.push(args.stage);
        return JSON.stringify(await answer(node, args, { ...options, body: alter(options.body ?? []) }));
      },
      fetch: async (args, out) => {
        stages.push(`fetch ${args.file}`);
        const output = fs.createWriteStream(out, { flags: 'wx' });
        await answer(node, args, { output });
        await new Promise((resolve) => output.end(resolve));
      },
    });
    const ids = { releaseId: plan.releaseId, allowedSigners };
    const prepare = () => {
      throw new Error('the coordinator resolves no dependency of another build node');
    };
    await expect(releaseDependencies({ ...ids, node: 'control', prepare, link: linkOf('build-2') })).rejects.toThrow(
      /cannot build on build-2: the plan builds on build-1, not build-2/,
    );
    const changedPack = (files) => {
      const copy = nodePath.join(root, 'changed.pack');
      const bytes = fs.readFileSync(files.at(-1));
      bytes[bytes.length - 1] ^= 1;
      fs.writeFileSync(copy, bytes);
      return [...files.slice(0, -1), copy];
    };
    await expect(
      releaseDependencies({ ...ids, node: 'control', prepare, link: linkOf('build-1', changedPack) }),
    ).rejects.toThrow(/source:workloadConfig has sha256 [0-9a-f]{64}, not [0-9a-f]{64}/);
    const handedOff = nodePath.join(buildNodeState, nodePath.relative(coordinator, directory));
    expect(fs.existsSync(handedOff)).toBe(false);
    expect(stages).toEqual(['handoff', 'handoff']);
    stages.length = 0;
    const resolved = await withTools(() =>
      releaseDependencies({ ...ids, node: 'control', prepare, link: linkOf('build-1') }),
    );
    expect(approvals).toEqual(['operator']);
    expect(resolved.baseImages).toHaveLength(1);
    expect(fs.readJsonSync(nodePath.join(directory, 'dependencies.json'))).toEqual(resolved);
    expect(fs.readJsonSync(nodePath.join(handedOff, 'acquired.json'))).toMatchObject({
      host: 'build-1',
      from: 'control',
    });
    expect(fs.existsSync(nodePath.join(handedOff, 'checkouts'))).toBe(false);

    const authorization = { actor: 'root-workstation' };
    const execute = () => {
      throw new Error('the coordinator builds no image of another build node');
    };
    const manifest = await withTools(() =>
      buildRelease({
        ...ids,
        node: 'control',
        execute,
        link: linkOf('build-1'),
        engineRoot: engine,
        key,
        version: '0.0.0',
        authorization,
        run,
      }),
    );
    expect(stages).toEqual([
      'handoff',
      'dependencies',
      'fetch dependencies.json',
      'build',
      'fetch images/receipts.json',
      'fetch images/builder-report.json',
      'fetch images/engine.oci.tar',
      'clean',
    ]);
    expect(manifest.build).toMatchObject({ node: 'build-1', authorization });
    expect(manifest.images.engine.build.node).toBe('build-1');
    expect(fs.existsSync(handedOff)).toBe(false);
    expect(readManifest(ids).manifest.digest).toBe(manifest.digest);
  });

  it('lets reads reach the policy hosts only, and logs every request', async () => {
    const upstream = http.createServer((request, response) => response.end(`${request.method} ${request.url}`));
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const { port } = upstream.address();
    const log = nodePath.join(root, 'egress.jsonl');
    const proxy = await startEgressProxy({ policy: { endpoints: [{ host: 'localhost' }] }, log });
    const request = (method, url) =>
      new Promise((resolve, reject) => {
        const target = new URL(proxy.url);
        const sent = http.request({ host: target.hostname, port: target.port, method, path: url }, (answer) => {
          let body = '';
          answer.on('data', (chunk) => (body += chunk));
          answer.on('end', () => resolve({ status: answer.statusCode, body }));
        });
        sent.on('error', reject);
        sent.end();
      });
    const connect = (authority) =>
      new Promise((resolve) => {
        const target = new URL(proxy.url);
        const socket = net.connect(Number(target.port), target.hostname, () =>
          socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`),
        );
        socket.once('data', (chunk) => {
          resolve(`${chunk}`.split('\r\n')[0]);
          socket.destroy();
        });
      });
    try {
      expect(await request('GET', `http://localhost:${port}/pkg`)).toEqual({ status: 200, body: 'GET /pkg' });
      expect((await request('POST', `http://localhost:${port}/publish`)).status).toBe(403);
      expect((await request('GET', `http://example.invalid:${port}/`)).status).toBe(403);
      expect(await connect('registry.evil.invalid:443')).toBe('HTTP/1.1 403 Forbidden');
      expect(await connect('localhost:8443')).toBe('HTTP/1.1 403 Forbidden');
    } finally {
      await proxy.close();
      await new Promise((resolve) => upstream.close(resolve));
    }
    const entries = fs
      .readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(entries.map(({ method, host, allowed }) => `${method} ${host} ${allowed}`)).toEqual([
      'GET localhost true',
      'POST localhost false',
      'GET example.invalid false',
      'CONNECT registry.evil.invalid false',
      'CONNECT localhost false',
    ]);
  });
});
