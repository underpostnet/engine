'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import nodePath from 'node:path';
import os from 'node:os';
import {
  lockfileChannelProblems,
  npmChannelEnvironment,
  packageChannelFactory,
  resolveLockfile,
} from '../../../packages/underpost-cli/src/server/release/package-channel.js';

const REGISTRY = 'https://npm.example.test/';

/** An `npm` that records its directory and user configuration, and writes a lockfile with one `resolved` URL. */
const FAKE_NPM = `#!/bin/sh
pwd > "$FAKE_RECORD.cwd"
[ "$FAKE_RESOLVED" = refused ] && { echo 'npm error code E401' >&2; exit 1; }
[ -n "$npm_config_userconfig" ] && cat "$npm_config_userconfig" > "$FAKE_RECORD.npmrc"
printf '{\\n  "lockfileVersion": 3,\\n  "packages": {\\n    "": {},\\n    "node_modules/a": { "resolved": "%s" }\\n  }\\n}\\n' "$FAKE_RESOLVED" > package-lock.json
`;

describe('package channel', () => {
  it('is not configured without a registry, and the images stay in local container storage', () => {
    expect(packageChannelFactory({})).to.deep.include({ configured: false, registry: '', imageRegistry: 'localhost' });
  });

  it('names the registry, its visibility and the token variable, and never a credential', () => {
    const channel = packageChannelFactory({
      UNDERPOST_PACKAGE_REGISTRY: 'https://npm.example.test',
      UNDERPOST_PACKAGE_VISIBILITY: 'private',
      UNDERPOST_IMAGE_REGISTRY: 'registry.example.test/underpost',
    });
    expect(channel).to.deep.equal({
      configured: true,
      registry: REGISTRY,
      visibility: 'private',
      tokenEnv: 'UNDERPOST_PACKAGE_REGISTRY_TOKEN',
      imageRegistry: 'registry.example.test/underpost',
    });
    const refused = (env) => () => packageChannelFactory({ UNDERPOST_PACKAGE_VISIBILITY: 'private', ...env });
    expect(refused({ UNDERPOST_PACKAGE_REGISTRY: 'https://user:secret@npm.example.test/' })).to.throw(/credential/);
    expect(refused({ UNDERPOST_PACKAGE_REGISTRY: 'https://npm.example.test/?token=x' })).to.throw(/credential/);
    expect(refused({ UNDERPOST_PACKAGE_REGISTRY: 'http://npm.example.test/' })).to.throw(/plain HTTP/);
    expect(refused({ UNDERPOST_PACKAGE_REGISTRY: 'not a url' })).to.throw(/not a URL/);
    expect(() => packageChannelFactory({ UNDERPOST_PACKAGE_REGISTRY: REGISTRY })).to.throw(/visibility/);
    expect(
      packageChannelFactory({
        UNDERPOST_PACKAGE_REGISTRY: 'http://127.0.0.1:4873',
        UNDERPOST_PACKAGE_VISIBILITY: 'private',
      }).registry,
    ).to.equal('http://127.0.0.1:4873/');
  });

  it('gives npm a scratch user configuration that names the token variable, not the token', () => {
    const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-channel-'));
    try {
      const channel = packageChannelFactory({
        UNDERPOST_PACKAGE_REGISTRY: REGISTRY,
        UNDERPOST_PACKAGE_VISIBILITY: 'private',
      });
      const env = npmChannelEnvironment({
        channel,
        scratch,
        env: { PATH: '/bin', UNDERPOST_PACKAGE_REGISTRY_TOKEN: 'secret-token' },
      });
      const userconfig = fs.readFileSync(env.npm_config_userconfig, 'utf8');
      expect(userconfig).to.equal(
        `registry=${REGISTRY}\n//npm.example.test/:_authToken=\${UNDERPOST_PACKAGE_REGISTRY_TOKEN}\n`,
      );
      expect(userconfig).to.not.include('secret-token');
      expect(fs.statSync(env.npm_config_userconfig).mode & 0o777).to.equal(0o600);
      expect(env).to.deep.include({ npm_config_registry: REGISTRY, 'npm_config_@underpostnet:registry': REGISTRY });
      expect(() => npmChannelEnvironment({ channel: packageChannelFactory({}), scratch })).to.throw(
        /no package channel/,
      );
    } finally {
      fs.removeSync(scratch);
    }
  });

  it('resolves a lockfile through the channel in a scratch directory it removes, and refuses an unclean one', () => {
    const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-channel-lock-test-'));
    try {
      fs.outputFileSync(nodePath.join(scratch, 'bin/npm'), FAKE_NPM, { mode: 0o755 });
      const record = nodePath.join(scratch, 'record');
      const envOf = (resolved) => ({
        PATH: `${nodePath.join(scratch, 'bin')}:${process.env.PATH}`,
        FAKE_RECORD: record,
        FAKE_RESOLVED: resolved,
        UNDERPOST_PACKAGE_REGISTRY_TOKEN: 'secret-token',
      });
      const channel = packageChannelFactory({
        UNDERPOST_PACKAGE_REGISTRY: REGISTRY,
        UNDERPOST_PACKAGE_VISIBILITY: 'private',
      });
      const packageJson = { name: 'app', dependencies: { a: '^1.0.0' } };

      const { lock, text } = resolveLockfile({ packageJson, channel, env: envOf(`${REGISTRY}a/-/a-1.0.0.tgz`) });
      expect(JSON.parse(text)).to.deep.equal(lock);
      expect(lock.packages['node_modules/a'].resolved).to.equal(`${REGISTRY}a/-/a-1.0.0.tgz`);
      expect(fs.readFileSync(`${record}.npmrc`, 'utf8')).to.include('${UNDERPOST_PACKAGE_REGISTRY_TOKEN}');
      expect(fs.readFileSync(`${record}.npmrc`, 'utf8')).to.not.include('secret-token');
      expect(fs.existsSync(fs.readFileSync(`${record}.cwd`, 'utf8').trim())).to.equal(false);

      const foreign = envOf('https://registry.npmjs.org/a/-/a-1.0.0.tgz');
      expect(() => resolveLockfile({ packageJson, channel, env: foreign })).to.throw(
        /lockfile of app is not clean: node_modules\/a: resolved from registry.npmjs.org/,
      );
      expect(() => resolveLockfile({ packageJson, channel: packageChannelFactory({}), env: foreign })).to.throw(
        /no package channel/,
      );
      expect(() => resolveLockfile({ packageJson, channel, env: envOf('refused') })).to.throw(
        /npm.example.test\/ refused the read: set UNDERPOST_PACKAGE_REGISTRY_TOKEN/,
      );
      fs.removeSync(`${record}.npmrc`);
      expect(resolveLockfile({ packageJson, env: foreign }).lock.packages).to.have.property('node_modules/a');
      expect(fs.existsSync(`${record}.npmrc`)).to.equal(false);
    } finally {
      fs.removeSync(scratch);
    }
  });

  it('finds a lockfile entry from another registry or with a credential, and accepts vendored tarballs', () => {
    const lock = {
      packages: {
        '': { name: 'image' },
        'node_modules/underpost': { resolved: 'file:vendor/underpost-4.5.0.tgz' },
        'node_modules/a': { resolved: `${REGISTRY}a/-/a-1.0.0.tgz` },
        'node_modules/b': { resolved: 'https://registry.npmjs.org/b/-/b-1.0.0.tgz' },
        'node_modules/c': { resolved: 'https://user:pw@npm.example.test/c/-/c-1.0.0.tgz' },
      },
    };
    expect(lockfileChannelProblems(lock, { registry: REGISTRY })).to.deep.equal([
      'node_modules/b: resolved from registry.npmjs.org, not npm.example.test',
      'node_modules/c: resolved carries a credential',
    ]);
    expect(lockfileChannelProblems({ packages: { 'node_modules/b': lock.packages['node_modules/b'] } })).to.deep.equal(
      [],
    );
  });
});
