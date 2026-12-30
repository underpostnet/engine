'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  contentDigest,
  storageRootsFactory,
  storageScopeFactory,
  writeStorageFile,
} from '../../../src/server/runtime/storage-roots.js';
import { containerStateLocation } from '../../../src/server/runtime/container-state.js';

const ROOT = fs.realpathSync(nodePath.resolve(import.meta.dirname, '../../..'));

describe('storage roots', () => {
  let scratch;
  const saved = {};
  const keys = ['XDG_STATE_HOME', 'XDG_DATA_HOME', 'SUDO_USER', 'SUDO_UID', 'SUDO_GID', 'UNDERPOST_CONFIG_DIR'];

  beforeEach(() => {
    scratch = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-roots-')));
    for (const key of keys) saved[key] = process.env[key];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of keys)
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    fs.removeSync(scratch);
  });

  it('takes each root from its XDG base directory, and ignores a relative one', () => {
    process.env.XDG_STATE_HOME = nodePath.join(scratch, 'state');
    process.env.XDG_DATA_HOME = 'relative';
    expect(storageRootsFactory()).to.deep.include({
      stateRoot: nodePath.join(scratch, 'state/underpost'),
      logRoot: nodePath.join(scratch, 'state/underpost/logs'),
      dataRoot: nodePath.join(storageScopeFactory().home, '.local/share/underpost'),
      tlsRoot: nodePath.join(storageScopeFactory().home, '.local/share/underpost/tls'),
    });
  });

  it('keeps the roots of the sudo caller under sudo, never the roots of root', () => {
    // A real account of the user database, whoever runs the suite.
    const [, , uid, gid, , home] = execFileSync('getent', ['passwd', 'nobody'], { encoding: 'utf8' }).trim().split(':');
    vi.spyOn(os, 'userInfo').mockReturnValue({ username: 'root', uid: 0, gid: 0, homedir: '/root', shell: '' });
    Object.assign(process.env, { SUDO_USER: 'nobody', SUDO_UID: uid, SUDO_GID: gid });
    delete process.env.XDG_STATE_HOME;
    expect(storageScopeFactory()).to.deep.include({ user: 'nobody', uid: Number(uid), home, elevated: true });
    expect(storageRootsFactory().stateRoot).to.equal(nodePath.join(home, '.local/state/underpost'));
    Object.assign(process.env, { SUDO_USER: 'no-such-user-underpost', SUDO_UID: '64999' });
    expect(() => storageScopeFactory()).to.throw(/home of SUDO_USER no-such-user-underpost is unknown/);
  });

  it('writes a storage file owner-only, through a new owner-only directory', () => {
    const file = nodePath.join(scratch, 'a/b/store.env');
    writeStorageFile(file, 'A=1');
    expect(fs.readFileSync(file, 'utf8')).to.equal('A=1');
    expect(fs.statSync(file).mode & 0o777).to.equal(0o600);
    expect(fs.statSync(nodePath.join(scratch, 'a')).mode & 0o777).to.equal(0o700);
    expect(fs.readdirSync(nodePath.dirname(file))).to.deep.equal(['store.env']);
  });

  it('digests a tree by its paths and contents', () => {
    const a = nodePath.join(scratch, 'a');
    fs.outputFileSync(nodePath.join(a, 'x/key.pem'), 'k');
    const b = nodePath.join(scratch, 'b');
    fs.copySync(a, b);
    expect(contentDigest(a))
      .to.equal(contentDigest(b))
      .and.match(/^[0-9a-f]{64}$/);
    fs.outputFileSync(nodePath.join(b, 'x/key.pem'), 'changed');
    expect(contentDigest(a)).to.not.equal(contentDigest(b));
    const before = contentDigest(a);
    fs.moveSync(nodePath.join(a, 'x/key.pem'), nodePath.join(a, 'x/other.pem'));
    expect(contentDigest(a)).to.not.equal(before);
  });

  it('keeps the container state in the state root, bridged to the legacy store of a host configuration root', () => {
    process.env.UNDERPOST_CONFIG_DIR = nodePath.join(scratch, 'etc');
    expect(containerStateLocation()).to.deep.equal({
      path: nodePath.join(storageRootsFactory().stateRoot, 'container-state.env'),
      legacy: nodePath.join(scratch, 'etc/.state'),
    });
    // npm is not on this PATH: no global installation.
    fs.mkdirpSync(nodePath.join(scratch, 'bin'));
    fs.symlinkSync(process.execPath, nodePath.join(scratch, 'bin/node'));
    const location = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const m = await import(${JSON.stringify(`${ROOT}/src/server/runtime/container-state.js`)});` +
          'console.log(JSON.stringify(m.containerStateLocation()));',
      ],
      {
        encoding: 'utf8',
        env: { HOME: scratch, PATH: nodePath.join(scratch, 'bin'), XDG_STATE_HOME: nodePath.join(scratch, 's') },
      },
    );
    expect(JSON.parse(location)).to.deep.equal({
      path: nodePath.join(scratch, 's/underpost/container-state.env'),
      legacy: '',
    });
  });
});
