// The staged image build with real Git and tar: a source at an exact commit becomes a context with no .git and no
// environment file, and the checkout it reads is unchanged; credential paths, forbidden Dockerfile instructions, layer paths and image configuration are found by name and rule only; the SBOM and the provenance name
// the image digest. Fixtures are synthetic; no image is built.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import childProcess from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import {
  baseImagesOf,
  configProblems,
  contextProblems,
  dockerfileProblems,
  filesUnder,
  archiveCheck,
  archiveLayers,
  layerProblems,
  lockfileDependencies,
  materializeSource,
  provenanceOf,
  sbomOf,
  stageBuildContext,
} from '../../../../packages/underpost-cli/src/server/release/image-build.js';

const git = (cwd, ...args) => childProcess.execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
const TOKEN = `ghp_${'F1x7'.repeat(9)}`;
const DIGEST = `sha256:${'d'.repeat(64)}`;

describe('the staged image build', () => {
  const previous = process.env.GIT_CONFIG_GLOBAL;
  let root;
  let checkout;
  let commit;

  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-staged-build-'));
    process.env.GIT_CONFIG_GLOBAL = nodePath.join(root, 'gitconfig');
    fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n\tname = fixture\n\temail = fixture@example.invalid\n');
    checkout = nodePath.join(root, 'product');
    fs.mkdirpSync(checkout);
    git(checkout, 'init', '-q');
    fs.outputFileSync(nodePath.join(checkout, 'src/index.js'), 'export default 1;\n');
    fs.outputFileSync(nodePath.join(checkout, '.env.example'), 'KEY=placeholder\n');
    fs.outputFileSync(nodePath.join(checkout, 'conf/app/.env.production'), 'KEY=placeholder\n');
    fs.outputJsonSync(nodePath.join(checkout, 'package-lock.json'), { packages: {} });
    git(checkout, 'add', '-A');
    git(checkout, 'commit', '-q', '-m', 'source');
    commit = git(checkout, 'rev-parse', 'HEAD');
    fs.outputFileSync(nodePath.join(checkout, 'src/uncommitted.js'), 'never staged\n');
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previous;
    fs.removeSync(root);
  });

  it('writes the exact commit without .git or environment files, and leaves the checkout as it is', () => {
    const before = git(checkout, 'status', '--porcelain');
    const target = nodePath.join(root, 'context', 'product');
    const record = materializeSource({ repository: 'fixture/product', commit, checkout, target });
    expect(record).toEqual({
      repository: 'fixture/product',
      commit,
      tree: git(checkout, 'rev-parse', `${commit}^{tree}`),
      excluded: ['.env.example', 'conf/app/.env.production'],
    });
    expect(filesUnder(target)).toEqual(['package-lock.json', 'src/index.js']);
    expect(git(checkout, 'status', '--porcelain')).toBe(before);
    expect(contextProblems(nodePath.join(root, 'context'))).toEqual([]);
    expect(lockfileDependencies(nodePath.join(root, 'context'))).toMatchObject([
      { uri: 'file:product/package-lock.json', digest: { sha256: expect.stringMatching(/^[0-9a-f]{64}$/) } },
    ]);
    expect(() => materializeSource({ repository: 'fixture/product', commit, checkout, target })).toThrow('exists');
    expect(() => materializeSource({ repository: 'fixture/product', commit: 'main', checkout, target })).toThrow(
      'no exact commit',
    );
  });

  it('finds credential paths and links out of the context', () => {
    const context = nodePath.join(root, 'context');
    fs.outputFileSync(nodePath.join(context, 'app/.env'), 'KEY=x\n');
    fs.outputFileSync(nodePath.join(context, 'deploy/id_rsa'), 'x\n');
    fs.outputFileSync(nodePath.join(context, '.git/config'), '[core]\n');
    fs.ensureSymlinkSync('/etc/hostname', nodePath.join(context, 'src/host'));
    fs.ensureSymlinkSync(nodePath.join(context, 'app'), nodePath.join(context, 'src/app'));
    expect(contextProblems(context)).toEqual([
      { path: '.git/config', rule: 'forbidden-path' },
      { path: 'app/.env', rule: 'forbidden-path' },
      { path: 'deploy/id_rsa', rule: 'forbidden-path' },
      { path: 'src/host', rule: 'link-outside-context' },
    ]);
  });

  it('stages source code that names credentials, scanned with the rules of the platform and not of the source', async () => {
    fs.outputFileSync(nodePath.join(checkout, 'Dockerfile'), 'FROM rockylinux/rockylinux:9\nCOPY . .\n');
    fs.outputFileSync(nodePath.join(checkout, 'src/login.js'), 'const password = request.body.password;\n');
    fs.outputFileSync(nodePath.join(checkout, '.gitleaks.toml'), 'title = "rules of the source"\n');
    git(checkout, 'add', '-A');
    git(checkout, 'commit', '-q', '-m', 'login');
    const sources = [{ at: '.', repository: 'fixture/product', commit: git(checkout, 'rev-parse', 'HEAD'), checkout }];
    const scans = [];
    const stage = (findings) => {
      const work = fs.mkdtempSync(nodePath.join(root, 'work-'));
      return stageBuildContext({
        sources,
        work,
        scanConfig: '/platform/.gitleaks.toml',
        scan: async (directory, { config }) => {
          scans.push({ directory: nodePath.relative(work, directory), config });
          return { tool: 'gitleaks', config, findings };
        },
      });
    };
    expect(filesUnder((await stage(0)).context)).toContain('src/login.js');
    await expect(stage(1)).rejects.toThrow('The build context is not clean: 1 gitleaks findings');
    expect(scans).toEqual(Array(2).fill({ directory: 'context', config: '/platform/.gitleaks.toml' }));
  });

  it('refuses a Dockerfile that clones, calls GitHub or mounts a build secret; each staged Dockerfile of the runtimes does none', () => {
    const dockerfiles = fs.globSync('src/runtime/*/Dockerfile.staged');
    expect(dockerfiles).toContain('src/runtime/express/Dockerfile.staged');
    for (const file of dockerfiles) {
      const staged = fs.readFileSync(file, 'utf8');
      expect(dockerfileProblems(staged), file).toEqual([]);
      expect(baseImagesOf(staged), file).toEqual(['rockylinux/rockylinux:9']);
    }
    expect(
      dockerfileProblems(
        'FROM a AS b\nARG GITHUB_TOKEN\nRUN --mount=type=secret,id=t git clone x\nRUN gh api /repos\n',
      ),
    ).toEqual(['clone', 'github', 'build-secret', 'credential-argument']);
    expect(baseImagesOf('FROM golang:1.26 AS builder\nFROM builder AS test\nFROM rockylinux/rockylinux:9\n')).toEqual([
      'golang:1.26',
      'rockylinux/rockylinux:9',
    ]);
  });

  it('takes the public certificates of the OS packages in a layer, and no other certificate', () => {
    const paths = [
      'etc/pki/ca-trust/extracted/pem/directory-hash/Certainly_Root_R1.pem',
      'etc/pki/tls/cert.pem',
      'etc/ssl/cert.pem',
      'etc/ssl1.1/cert.pem',
      'usr/share/gnupg/sks-keyservers.netCA.pem',
    ];
    expect(layerProblems([{ digest: 'sha256:1', paths }])).toEqual([]);
    for (const path of ['etc/pki/tls/private/server.key', 'etc/pki/tls/certs/server.pem', 'home/dd/engine/cert.pem'])
      expect(layerProblems([{ digest: 'sha256:1', paths: [path] }])).toEqual([{ layer: 'sha256:1', path }]);
  });

  it('checks an exported image from its archive alone: its layers, its platform and its configuration', () => {
    const blobs = nodePath.join(root, 'oci/blobs/sha256');
    const digestOf = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const store = (file) => {
      const digest = digestOf(file);
      fs.moveSync(file, nodePath.join(blobs, digest));
      return `sha256:${digest}`;
    };
    fs.mkdirpSync(blobs);
    const layer = nodePath.join(root, 'layer.tar');
    childProcess.execFileSync('tar', ['-cf', layer, '-C', checkout, 'src/index.js']);
    const layerDigest = store(layer);
    const config = nodePath.join(root, 'config.json');
    fs.writeJsonSync(config, {
      os: 'linux',
      architecture: 'amd64',
      config: { Env: ['NODE_ENV=production', 'DEPLOY_TOKEN=x'] },
      history: [{ created_by: 'COPY . /home/dd/engine' }],
    });
    const manifest = nodePath.join(root, 'manifest.json');
    fs.writeJsonSync(manifest, {
      config: { digest: store(config) },
      layers: [{ digest: layerDigest, mediaType: 'application/vnd.oci.image.layer.v1.tar' }],
    });
    const digest = store(manifest);
    fs.writeJsonSync(nodePath.join(root, 'oci/index.json'), { manifests: [{ digest }] });
    const archive = nodePath.join(root, 'image.oci.tar');
    childProcess.execFileSync('tar', ['-cf', archive, '-C', nodePath.join(root, 'oci'), 'blobs', 'index.json']);
    expect(archiveLayers({ archive })).toEqual([{ digest: layerDigest, paths: ['src/index.js'] }]);
    const check = archiveCheck({ archive });
    expect(check).toMatchObject({ digest, platform: 'linux/amd64', layers: 1 });
    expect(check.problems).toEqual(['env DEPLOY_TOKEN: credential-name', 'env DEPLOY_TOKEN: sensitive-literal']);
  });

  it('finds forbidden paths in any layer, a deleted one included, and credentials in the image configuration', () => {
    expect(
      layerProblems([
        { digest: 'sha256:1', paths: ['home/dd/engine/', 'home/dd/engine/.env', 'usr/bin/node'] },
        { digest: 'sha256:2', paths: ['home/dd/engine/.wh..git-credentials', 'root/.ssh/id_ed25519'] },
      ]),
    ).toEqual([
      { layer: 'sha256:1', path: 'home/dd/engine/.env' },
      { layer: 'sha256:2', path: 'home/dd/engine/.git-credentials' },
      { layer: 'sha256:2', path: 'root/.ssh/id_ed25519' },
    ]);
    const problems = configProblems({
      Config: { Env: ['NODE_ENV=production', 'GITHUB_TOKEN=', `PATH=/bin`, `X=${TOKEN}`], Labels: { a: 'b' } },
      History: [{ created_by: 'RUN --mount=type=secret,id=t true' }, { created_by: 'COPY . .' }],
    });
    expect(problems).toEqual([
      { where: 'env GITHUB_TOKEN', rule: 'credential-name' },
      { where: 'env X', rule: 'provider-token' },
      { where: 'history 0', rule: 'build-secret' },
    ]);
    expect(JSON.stringify(problems)).not.toContain(TOKEN);
  });

  it('describes the image in a CycloneDX SBOM and an in-toto SLSA statement whose subject is its digest', () => {
    const rootfs = nodePath.join(root, 'rootfs');
    fs.outputJsonSync(nodePath.join(rootfs, 'home/dd/engine/package-lock.json'), {
      packages: { '': { name: 'engine' }, 'node_modules/left-pad': { version: '1.3.0' } },
    });
    fs.outputJsonSync(nodePath.join(rootfs, 'usr/local/lib/node_modules/underpost/package.json'), {
      name: 'underpost',
      version: '5.0.0',
    });
    const run = (command, args) => {
      expect([command, args[0], args[1]]).toEqual(['rpm', '--root', rootfs]);
      return { code: 0, stdout: 'bash\t5.1.8-9.el9\tx86_64\n' };
    };
    const sbom = sbomOf({ rootfs, subject: { name: 'underpost/fixture', digest: DIGEST }, run });
    expect(sbom).toMatchObject({ bomFormat: 'CycloneDX', specVersion: '1.5' });
    expect(sbom.metadata.component).toEqual({ type: 'container', name: 'underpost/fixture', version: DIGEST });
    expect(sbom.components.map(({ purl }) => purl)).toEqual([
      'pkg:npm/left-pad@1.3.0',
      'pkg:npm/underpost@5.0.0',
      'pkg:rpm/bash@5.1.8-9.el9?arch=x86_64',
    ]);
    const alpine = nodePath.join(root, 'alpine');
    fs.outputFileSync(
      nodePath.join(alpine, 'lib/apk/db/installed'),
      'C:Q1x=\nP:busybox\nV:1.37.0-r12\nA:x86_64\n\nC:Q1y=\nP:musl\nV:1.2.5-r9\nA:x86_64\n\n',
    );
    const none = () => ({ code: 1, stdout: '' });
    expect(
      sbomOf({ rootfs: alpine, subject: { name: 'underpost/fixture', digest: DIGEST }, run: none }).components.map(
        ({ purl }) => purl,
      ),
    ).toEqual(['pkg:apk/alpine/busybox@1.37.0-r12?arch=x86_64', 'pkg:apk/alpine/musl@1.2.5-r9?arch=x86_64']);
    const statement = provenanceOf({
      subject: { name: 'underpost/fixture', digest: DIGEST },
      externalParameters: { image: 'underpost/fixture', revision: commit },
      dependencies: [
        { name: 'product', uri: `git+https://github.com/fixture/product@${commit}`, digest: { gitCommit: commit } },
      ],
      builder: { id: 'https://underpost.net/builder/control-host/fixture', version: {} },
      metadata: { invocationId: 'dep-x/1', startedOn: '', finishedOn: '' },
    });
    expect(statement).toMatchObject({
      _type: 'https://in-toto.io/Statement/v1',
      predicateType: 'https://slsa.dev/provenance/v1',
      subject: [{ name: 'underpost/fixture', digest: { sha256: 'd'.repeat(64) } }],
    });
    expect(statement.predicate.buildDefinition.internalParameters.buildSecrets).toEqual([]);
    expect(JSON.stringify(statement)).not.toMatch(/SLSA_LEVEL|slsa_level|"level"/i);
  });
});
