'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PACKAGE = fs.readJsonSync(new URL('../package.json', import.meta.url));
const run = (args) =>
  spawnSync(process.execPath, [new URL('../bin/index.js', import.meta.url).pathname, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
  });

describe('underpost package', () => {
  it('prints its version and help', () => {
    expect(run(['--version']).stdout.trim()).to.equal(`v${PACKAGE.version}`);
    const help = run(['--help']);
    expect(help.status).to.equal(0);
    expect(help.stdout).to.match(/Usage: underpost/);
  });

  it('resolves each exported subpath to a module of this package', () => {
    for (const [subpath, file] of Object.entries(PACKAGE.exports)) {
      expect(file, subpath).to.match(/^\.\/src\/.+\.js$/);
      expect(fs.existsSync(new URL(`../${file}`, import.meta.url)), subpath).to.equal(true);
    }
  });

  it('exports no other path', () => {
    const { stderr, status } = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', "await import('underpost/src/server/runtime/process.js')"],
      { cwd: ROOT, encoding: 'utf8' },
    );
    expect(status).to.not.equal(0);
    expect(stderr).to.include('ERR_PACKAGE_PATH_NOT_EXPORTED');
  });

  it('declares every optional provider as an optional peer, and no file dependency', () => {
    expect(Object.keys(PACKAGE.peerDependencies).sort()).to.deep.equal(
      Object.keys(PACKAGE.peerDependenciesMeta).sort(),
    );
    for (const meta of Object.values(PACKAGE.peerDependenciesMeta)) expect(meta).to.deep.equal({ optional: true });
    const specs = { ...PACKAGE.dependencies, ...PACKAGE.peerDependencies };
    expect(Object.values(specs).filter((spec) => /^(file|link|workspace):/.test(spec))).to.deep.equal([]);
  });

  it('ships its program, scripts, manifest templates, README and license only', () => {
    expect(PACKAGE.files).to.deep.equal([
      'bin/',
      'src/',
      'scripts/',
      'manifests/',
      'baremetal/',
      'underpost.baremetal.config.example.json',
      'README.md',
      'LICENSE',
    ]);
  });
});
