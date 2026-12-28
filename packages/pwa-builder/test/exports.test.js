'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import { builtinModules } from 'node:module';
import nodePath from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PACKAGE = fs.readJsonSync(new URL('../package.json', import.meta.url));
const SOURCE = new URL('../src/', import.meta.url);

describe('@underpostnet/pwa-builder public API', () => {
  it('loads every exported subpath by its package name', async () => {
    for (const subpath of Object.keys(PACKAGE.exports)) {
      const module = await import(`@underpostnet/pwa-builder/${subpath.slice(2)}`);
      expect(Object.keys(module), subpath).to.not.be.empty;
    }
  });

  it('exports no other path', () => {
    const { stderr, status } = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', "await import('@underpostnet/pwa-builder/src/ssr.js')"],
      { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' },
    );
    expect(status).to.not.equal(0);
    expect(stderr).to.include('ERR_PACKAGE_PATH_NOT_EXPORTED');
  });

  it('imports only its own modules, Node built-ins and its declared dependencies', () => {
    const allowed = new Set([
      ...builtinModules,
      ...Object.keys(PACKAGE.dependencies),
      ...Object.keys(PACKAGE.peerDependencies),
    ]);
    const offenders = [];
    for (const name of fs.readdirSync(SOURCE)) {
      const text = fs.readFileSync(new URL(name, SOURCE), 'utf8');
      for (const [, specifier] of text.matchAll(/(?:from|import\()\s*'([^']+)'/g)) {
        if (specifier.startsWith('./')) {
          if (!fs.existsSync(nodePath.join(SOURCE.pathname, specifier))) offenders.push(`${name}: ${specifier}`);
          continue;
        }
        const bare = specifier.replace(/^node:/, '');
        const pkg = bare.startsWith('@') ? bare.split('/').slice(0, 2).join('/') : bare.split('/')[0];
        if (!allowed.has(pkg) && !allowed.has(bare)) offenders.push(`${name}: ${specifier}`);
      }
    }
    expect(offenders).to.deep.equal([]);
  });

  it('ships its binary, source, README and license only', () => {
    expect(PACKAGE.files).to.deep.equal(['bin/', 'src/', 'README.md', 'LICENSE']);
    expect(PACKAGE.bin).to.deep.equal({ 'pwa-builder': 'bin/pwa-builder.js' });
  });
});
