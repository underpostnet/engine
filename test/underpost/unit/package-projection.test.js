'use strict';

import crypto from 'node:crypto';
import { expect } from 'chai';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'fs-extra';
import nodePath from 'node:path';
import os from 'node:os';
import {
  PACKAGE_PROJECTIONS,
  alignReleaseSet,
  REPOSITORY_FILES,
  exportPackageProjection,
  projectionRepository,
  releaseSetProblems,
} from '../../../packages/underpost-cli/src/server/release/package-projection.js';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

describe('package projections', () => {
  it('distributes Core, Runtime and Builder from one repository, each from the directory of its workspace', () => {
    expect(PACKAGE_PROJECTIONS.map(({ id, path }) => [id, path])).to.deep.equal([
      ['underpost', 'packages/underpost-cli'],
      ['underpost-runtime', 'packages/underpost-runtime'],
      ['pwa-builder', 'packages/pwa-builder'],
    ]);
    expect(projectionRepository('underpost-runtime', 'private')).to.equal('underpostnet/underpost-private');
    expect(projectionRepository('underpost', 'public')).to.equal('underpostnet/underpost');
    expect(projectionRepository('pwa-builder', 'public')).to.equal('underpostnet/underpost');
    for (const { path } of PACKAGE_PROJECTIONS)
      expect(fs.readJsonSync(new URL(`../../../${path}/package.json`, import.meta.url)).repository).to.deep.equal({
        type: 'git',
        url: 'git+https://github.com/underpostnet/underpost.git',
        directory: path,
      });
  });

  it('reports each package off the release-set version and each internal range that is not ^<version>', () => {
    const root = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-release-set-')));
    try {
      const write = (path, manifest) => fs.outputJsonSync(nodePath.join(root, path, 'package.json'), manifest);
      write('.', {
        name: 'engine',
        version: '4.5.0',
        private: true,
        dependencies: { '@underpostnet/runtime': '^4.5.0' },
      });
      write('packages/underpost-cli', {
        name: 'underpost',
        version: '4.5.0',
        dependencies: { '@underpostnet/runtime': '^0.1.0' },
        peerDependencies: { '@underpostnet/pwa-builder': '^4.5.0', express: '^5' },
      });
      write('packages/underpost-runtime', { name: '@underpostnet/runtime', version: '4.5.0' });
      write('packages/pwa-builder', { name: '@underpostnet/pwa-builder', version: '0.1.0' });
      expect(releaseSetProblems(root)).to.deep.equal([
        'underpost dependencies @underpostnet/runtime is ^0.1.0, not ^4.5.0',
        '@underpostnet/pwa-builder is 0.1.0, not the release-set version 4.5.0',
      ]);
    } finally {
      fs.removeSync(root);
    }
  });

  it('aligns each version, range and workspace lock entry with the root version, and nothing else', () => {
    const root = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-release-set-')));
    const file = (path) => nodePath.join(root, path);
    const write = (path, document) => fs.outputFileSync(file(path), `${JSON.stringify(document, null, 2)}\n`);
    // The registry package `entities` has the version of the release set: no edit reaches it.
    const entities = { version: '4.5.0', resolved: 'https://registry.npmjs.org/entities/-/entities-4.5.0.tgz' };
    const ranged = (range) => ({ dependencies: { '@underpostnet/runtime': range, entities: '^4.5.0' } });
    const tree = (root, version) => {
      const range = `^${version}`;
      const cli = { version, ...ranged(range), peerDependencies: { '@underpostnet/pwa-builder': range } };
      return {
        'package.json': { name: 'engine', version: root, ...ranged(range) },
        'package-lock.json': {
          version: root,
          packages: {
            '': { version: root, ...ranged(range) },
            'node_modules/entities': entities,
            'packages/pwa-builder': { version },
            'packages/underpost-cli': cli,
            'packages/underpost-runtime': { version },
          },
        },
        'packages/pwa-builder/package.json': { name: '@underpostnet/pwa-builder', version },
        'packages/pwa-builder/package-lock.json': {
          version,
          packages: { '': { version }, 'node_modules/entities': entities },
        },
        'packages/underpost-cli/package.json': { name: 'underpost', ...cli },
        'packages/underpost-runtime/package.json': { name: '@underpostnet/runtime', version },
      };
    };
    const read = () => Object.fromEntries(Object.keys(tree('', '')).map((path) => [path, fs.readJsonSync(file(path))]));
    try {
      for (const [path, document] of Object.entries(tree('4.5.0', '4.5.0'))) write(path, document);
      const changed = alignReleaseSet({ root, version: '5.0.0', dryRun: true });
      expect(changed).to.have.members(Object.keys(tree('', '')));
      expect(read()).to.deep.equal(tree('4.5.0', '4.5.0'));
      expect(() => alignReleaseSet({ root, version: '5.0.0' })).to.throw('[release] the release set is not 5.0.0: ');

      for (const [path, document] of Object.entries(tree('5.0.0', '4.5.0'))) write(path, document);
      expect(alignReleaseSet({ root, version: '5.0.0' })).to.deep.equal(changed);
      expect(read()).to.deep.equal(tree('5.0.0', '5.0.0'));
      expect(alignReleaseSet({ root, version: '5.0.0' })).to.deep.equal([]);
    } finally {
      fs.removeSync(root);
    }
  });

  describe('repository export', () => {
    let scratch, checkout, out;
    const projection = { id: 'demo', path: 'packages/demo', repository: 'underpostnet/demo' };

    beforeEach(() => {
      scratch = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-projection-')));
      checkout = nodePath.join(scratch, 'engine');
      out = nodePath.join(scratch, 'preview');
      const workspace = nodePath.join(checkout, projection.path);
      fs.outputJsonSync(nodePath.join(workspace, 'package.json'), {
        name: 'demo',
        version: '1.2.3',
        files: ['index.js'],
      });
      fs.outputJsonSync(nodePath.join(workspace, 'package-lock.json'), { lockfileVersion: 3, packages: {} });
      fs.outputFileSync(nodePath.join(workspace, 'index.js'), 'export default 1;\n');
      fs.outputFileSync(nodePath.join(workspace, 'test/demo.test.js'), '// test\n');
      fs.outputFileSync(nodePath.join(checkout, 'other.js'), '// outside the workspace\n');
      git(checkout, 'init', '--quiet', '--initial-branch=main');
      git(checkout, 'config', 'user.name', 'fixture');
      git(checkout, 'config', 'user.email', 'fixture@example.invalid');
      git(checkout, 'add', '-A');
      git(checkout, 'commit', '--quiet', '-m', 'fixture');
    });
    afterEach(() => fs.removeSync(scratch));

    it('copies the workspaces of the repository at their directories, records the source and each tarball', () => {
      const result = exportPackageProjection({ root: checkout, out, projections: [projection], toolVersion: 'v0' });
      expect(fs.readdirSync(out).sort()).to.deep.equal([
        '.git',
        '.gitignore',
        'README.md',
        'export.json',
        'package-lock.json',
        'package.json',
        'packages',
      ]);
      expect(fs.readJsonSync(nodePath.join(out, 'package.json'))).to.deep.equal({
        name: 'underpostnet-demo',
        private: true,
        workspaces: ['packages/demo'],
        repository: { type: 'git', url: 'git+https://github.com/underpostnet/demo.git' },
        scripts: { test: 'npm test --workspaces --if-present' },
      });
      expect(fs.readJsonSync(nodePath.join(out, 'package-lock.json')).packages).to.include.keys('', 'packages/demo');
      expect(fs.readFileSync(nodePath.join(out, 'README.md'), 'utf8')).to.include('| `demo` |');
      expect(result.export).to.deep.include({ schemaVersion: 2, preview: true });
      expect(result.export.source).to.deep.equal({
        repository: '',
        commit: git(checkout, 'rev-parse', 'HEAD'),
        uncommittedChanges: false,
        identity: 'exact-commit',
        tree: crypto.createHash('sha256').update(JSON.stringify(result.export.files)).digest('hex'),
        paths: ['packages/demo'],
      });
      expect(result.export.repository).to.deep.equal({
        public: 'underpostnet/demo',
        private: 'underpostnet/demo-private',
      });
      const [demo] = result.export.packages;
      expect(demo).to.deep.include({ name: 'demo', version: '1.2.3', path: 'packages/demo' });
      expect(demo.tarball.files).to.deep.equal(['index.js', 'package.json']);
      expect(demo.lockfile.sha256).to.match(/^[0-9a-f]{64}$/);
      expect(result.export.files.map(({ path }) => path)).to.deep.equal([
        '.gitignore',
        'README.md',
        'package-lock.json',
        'package.json',
        'packages/demo/index.js',
        'packages/demo/package-lock.json',
        'packages/demo/package.json',
        'packages/demo/test/demo.test.js',
      ]);
      expect(git(out, 'remote')).to.equal('');
      expect(git(out, 'branch', '--show-current')).to.equal('main');
      expect(spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: out }).status).to.not.equal(0);
      expect(git(out, 'config', 'underpost.projection')).to.match(/^underpostnet\/demo at [0-9a-f]{40}$/);
    });

    it('names the run that publishes the tree, and is a preview without one', () => {
      const run = { id: '7', url: 'https://github.com/underpostnet/engine/actions/runs/7' };
      const published = exportPackageProjection({ root: checkout, out, projections: [projection], run });
      expect(published.export).to.deep.include({ preview: false, run });
    });

    it('carries the files its repository declares, each one from the checkout', () => {
      for (const files of Object.values(REPOSITORY_FILES))
        for (const file of files) fs.outputFileSync(nodePath.join(checkout, file), `${file}\n`);
      const [repository, files] = Object.entries(REPOSITORY_FILES)[0];
      exportPackageProjection({ root: checkout, out, projections: [{ ...projection, repository }] });
      for (const file of files) expect(fs.readFileSync(nodePath.join(out, file), 'utf8')).to.equal(`${file}\n`);
    });

    it('places every package of one repository at its own directory, and refuses packages of two repositories', () => {
      const other = { id: 'other', path: 'packages/other', repository: 'underpostnet/demo' };
      fs.outputJsonSync(nodePath.join(checkout, other.path, 'package.json'), { name: 'other', version: '0.1.0' });
      const result = exportPackageProjection({ root: checkout, out, projections: [projection, other] });
      expect(fs.readJsonSync(nodePath.join(out, 'package.json')).workspaces).to.deep.equal([
        'packages/demo',
        'packages/other',
      ]);
      expect(result.export.packages.map(({ name, path }) => [name, path])).to.deep.equal([
        ['demo', 'packages/demo'],
        ['other', 'packages/other'],
      ]);
      expect(() =>
        exportPackageProjection({
          root: checkout,
          out: `${out}-2`,
          projections: [projection, { ...other, repository: 'underpostnet/other' }],
        }),
      ).to.throw(/one repository/);
    });

    it('records a workspace change that is not committed', () => {
      fs.outputFileSync(nodePath.join(checkout, projection.path, 'index.js'), 'export default 2;\n');
      const { source } = exportPackageProjection({ root: checkout, out, projections: [projection] }).export;
      expect(source).to.include({ uncommittedChanges: true, identity: 'local-dirty' });
    });

    it('refuses a preview inside the checkout, a directory that is not empty, and a missing workspace', () => {
      const projections = [projection];
      expect(() =>
        exportPackageProjection({ root: checkout, out: nodePath.join(checkout, 'x'), projections }),
      ).to.throw(/inside the checkout/);
      fs.outputFileSync(nodePath.join(out, 'kept'), '');
      expect(() => exportPackageProjection({ root: checkout, out, projections })).to.throw(/not empty/);
      expect(() =>
        exportPackageProjection({
          root: checkout,
          out: `${out}-2`,
          projections: [{ ...projection, path: 'packages/none' }],
        }),
      ).to.throw(/not a workspace/);
    });
  });

  it('locks the runtime package alone, as its projection resolves it', () => {
    const lock = fs.readJsonSync(new URL('../../../packages/underpost-runtime/package-lock.json', import.meta.url));
    const manifest = fs.readJsonSync(new URL('../../../packages/underpost-runtime/package.json', import.meta.url));
    expect(lock.packages[''].dependencies).to.deep.equal(manifest.dependencies);
    expect(lock.packages[''].devDependencies).to.deep.equal(manifest.devDependencies);
    expect(Object.keys(lock.packages).filter((path) => path.includes('@underpostnet/'))).to.deep.equal([]);
  });

  it('depends on each workspace package by a SemVer range its version satisfies, and on no file path', () => {
    const read = (path) => fs.readJsonSync(new URL(`../../../${path}`, import.meta.url));
    const root = read('package.json');
    const workspaces = Object.fromEntries(
      root.workspaces.map((path) => read(`${path}/package.json`)).map(({ name, version }) => [name, version]),
    );
    for (const [name, version] of Object.entries(workspaces))
      expect(root.dependencies[name], name).to.equal(`^${version}`);
    for (const path of root.workspaces) {
      const manifest = read(`${path}/package.json`);
      const specs = { ...manifest.dependencies, ...manifest.peerDependencies, ...manifest.optionalDependencies };
      expect(
        Object.values(specs).filter((spec) => /^(file|link|workspace):/.test(spec)),
        path,
      ).to.deep.equal([]);
      for (const [name, spec] of Object.entries(specs).filter(([name]) => workspaces[name]))
        expect(spec, `${path}: ${name}`).to.equal(`^${workspaces[name]}`);
    }
  });
});
