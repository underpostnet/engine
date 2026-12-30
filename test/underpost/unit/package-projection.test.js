'use strict';

import { expect } from 'chai';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'fs-extra';
import nodePath from 'node:path';
import os from 'node:os';
import {
  PACKAGE_PROJECTIONS,
  exportPackageProjection,
  projectionRepository,
} from '../../../src/server/release/package-projection.js';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

describe('package projections', () => {
  it('distributes Core, Runtime and Builder from their workspaces to their own repositories', () => {
    expect(PACKAGE_PROJECTIONS.map(({ id, path }) => [id, path])).to.deep.equal([
      ['underpost', 'packages/underpost-cli'],
      ['underpost-runtime', 'packages/underpost-runtime'],
      ['pwa-builder', 'packages/pwa-builder'],
    ]);
    expect(projectionRepository('underpost-runtime', 'private')).to.equal('underpostnet/underpost-runtime-private');
    expect(projectionRepository('underpost', 'private')).to.equal('underpostnet/underpost-private');
    expect(projectionRepository('pwa-builder', 'public')).to.equal('underpostnet/pwa-builder');
  });

  describe('preview export', () => {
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

    it('copies the workspace only, records its source and tarball, and leaves no remote and no commit', () => {
      const result = exportPackageProjection({ root: checkout, out, projection, toolVersion: 'v0' });
      expect(fs.readdirSync(out).sort()).to.deep.equal([
        '.git',
        'export.json',
        'index.js',
        'package-lock.json',
        'package.json',
        'test',
      ]);
      expect(result.export).to.deep.include({ schemaVersion: 1, preview: true });
      expect(result.export.source).to.deep.equal({
        repository: '',
        commit: git(checkout, 'rev-parse', 'HEAD'),
        uncommittedChanges: false,
        path: 'packages/demo',
      });
      expect(result.export.repository).to.deep.equal({
        public: 'underpostnet/demo',
        private: 'underpostnet/demo-private',
      });
      expect(result.export.tarball.files).to.deep.equal(['index.js', 'package.json']);
      expect(result.export.lockfile.sha256).to.match(/^[0-9a-f]{64}$/);
      expect(result.export.files.map(({ path }) => path)).to.deep.equal([
        'index.js',
        'package-lock.json',
        'package.json',
        'test/demo.test.js',
      ]);
      expect(git(out, 'remote')).to.equal('');
      expect(git(out, 'branch', '--show-current')).to.equal('main');
      expect(spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: out }).status).to.not.equal(0);
      expect(git(out, 'config', 'underpost.projection')).to.match(/^preview of packages\/demo at [0-9a-f]{40}$/);
    });

    it('records a workspace change that is not committed', () => {
      fs.outputFileSync(nodePath.join(checkout, projection.path, 'index.js'), 'export default 2;\n');
      expect(exportPackageProjection({ root: checkout, out, projection }).export.source.uncommittedChanges).to.equal(
        true,
      );
    });

    it('refuses a preview inside the checkout, a directory that is not empty, and a missing workspace', () => {
      expect(() => exportPackageProjection({ root: checkout, out: nodePath.join(checkout, 'x'), projection })).to.throw(
        /inside the checkout/,
      );
      fs.outputFileSync(nodePath.join(out, 'kept'), '');
      expect(() => exportPackageProjection({ root: checkout, out, projection })).to.throw(/not empty/);
      expect(() =>
        exportPackageProjection({
          root: checkout,
          out: `${out}-2`,
          projection: { ...projection, path: 'packages/none' },
        }),
      ).to.throw(/not a workspace/);
    });
  });

  it('locks the runtime package alone, as its projection resolves it', () => {
    const lock = fs.readJsonSync(new URL('../../../packages/underpost-runtime/package-lock.json', import.meta.url));
    const manifest = fs.readJsonSync(new URL('../../../packages/underpost-runtime/package.json', import.meta.url));
    expect(lock.packages[''].dependencies).to.deep.equal(manifest.dependencies);
    expect(lock.packages[''].devDependencies).to.deep.equal(manifest.devDependencies);
    expect(Object.keys(lock.packages).filter((path) => path.includes('@underpost/'))).to.deep.equal([]);
  });

  it('depends on each workspace package by its folder, so the packed CLI resolves it without a registry', () => {
    const root = fs.readJsonSync(new URL('../../../package.json', import.meta.url));
    for (const path of root.workspaces) {
      const { name } = fs.readJsonSync(new URL(`../../../${path}/package.json`, import.meta.url));
      expect(root.dependencies[name], name).to.equal(`file:${path}`);
    }
    expect(root.bundleDependencies).to.equal(undefined);
    const ignored = fs.readFileSync(new URL('../../../.npmignore', import.meta.url), 'utf8').split('\n');
    expect(ignored).to.include('packages/*/node_modules');
    expect(ignored).to.not.include('/packages');
  });

});
