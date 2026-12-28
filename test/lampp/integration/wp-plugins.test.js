'use strict';

import { expect } from 'chai';
import crypto from 'node:crypto';
import fs from 'fs-extra';
import nodePath from 'node:path';
import os from 'node:os';
import { WpService } from '../../../src/projects/lampp/runtime/wp.js';

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

// A stub WP-CLI records its arguments; its answers come from the environment.
describe('WordPress plugins install at their pinned version, and a required one fails closed', () => {
  let scratch, out, wp, root;
  const plugin = (overrides = {}) => ({ slug: 'guard', version: '1.2.3', sha256: sha256('zip'), ...overrides });
  const calls = () => fs.readFileSync(out, 'utf8').trim().split('\n');
  const install = (entry, env = {}) => {
    Object.assign(process.env, { STUB_VERSION: '1.2.3', STUB_INSTALL: '0', STUB_ACTIVE: '0', ...env });
    return WpService.installPlugin({ siteRoot: '/srv/site', host: 'site.test', plugin: entry }, wp, { root });
  };

  beforeEach(() => {
    scratch = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-wp-plugins-')));
    out = nodePath.join(scratch, 'out');
    root = nodePath.join(scratch, 'artifacts');
    fs.mkdirpSync(nodePath.join(root, 'plugins'));
    fs.writeFileSync(nodePath.join(root, 'plugins', 'guard.1.2.3.zip'), 'zip');
    wp = nodePath.join(scratch, 'wp');
    fs.writeFileSync(
      wp,
      [
        '#!/bin/sh',
        'echo "$*" >> "$STUB_OUT"',
        'case "$3 $4" in',
        '  "plugin install") exit "$STUB_INSTALL" ;;',
        '  "plugin get") echo "$STUB_VERSION" ;;',
        '  "plugin is-active") exit "$STUB_ACTIVE" ;;',
        'esac',
      ].join('\n'),
      { mode: 0o755 },
    );
    process.env.STUB_OUT = out;
  });

  afterEach(() => {
    for (const key of ['STUB_OUT', 'STUB_VERSION', 'STUB_INSTALL', 'STUB_ACTIVE']) delete process.env[key];
    fs.removeSync(scratch);
  });

  it('installs the verified archive, checks version and activation, then turns on auto-updates', () => {
    expect(install(plugin({ required: true }))).to.equal(true);
    expect(calls()).to.deep.equal([
      `--allow-root --path=/srv/site plugin install ${nodePath.join(root, 'plugins', 'guard.1.2.3.zip')} --activate --force`,
      '--allow-root --path=/srv/site plugin get guard --field=version',
      '--allow-root --path=/srv/site plugin is-active guard',
      '--allow-root --path=/srv/site plugin auto-updates enable guard',
    ]);
  });

  it('stops the install when a required plugin fails at any step', () => {
    expect(() => install(plugin({ required: true }), { STUB_INSTALL: '1' })).to.throw(/did not install/);
    expect(() => install(plugin({ required: true }), { STUB_VERSION: '9.9.9' })).to.throw(/pinned version/);
    expect(() => install(plugin({ required: true }), { STUB_ACTIVE: '1' })).to.throw(/not active/);
    expect(() => install(plugin({ required: true, sha256: sha256('other') }))).to.throw(/pinned SHA-256/);
  });

  it('skips an optional plugin that fails, with no auto-update step', () => {
    expect(install(plugin({ required: false }), { STUB_INSTALL: '1' })).to.equal(false);
    expect(calls().some((line) => line.includes('auto-updates'))).to.equal(false);
  });
});
