'use strict';

import { expect } from 'chai';
import dotenv from 'dotenv';
import fs from 'fs-extra';
import nodePath from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import {
  CONTAINER_STATE_SCHEMA,
  containerStateLocation,
  containerStateStore as store,
  renderEnv,
} from '@underpostnet/runtime/state';

const AWAIT = 'await-deploy';

// The earlier CLI stage of an image reads and writes only the legacy `.state`, with no schema key.
const legacyCli = (path) => ({
  get: (key) => (fs.existsSync(path) ? dotenv.parse(fs.readFileSync(path))[key] : undefined),
  set: (key, value) => {
    const values = fs.existsSync(path) ? dotenv.parse(fs.readFileSync(path)) : {};
    fs.outputFileSync(
      path,
      Object.entries({ ...values, [key]: value })
        .map(([k, v]) => `${k}=${v}\n`)
        .join(''),
    );
  },
  delete: (key) => {
    const values = fs.existsSync(path) ? dotenv.parse(fs.readFileSync(path)) : {};
    delete values[key];
    fs.outputFileSync(
      path,
      Object.entries(values)
        .map(([k, v]) => `${k}=${v}\n`)
        .join(''),
    );
  },
});

describe('container state contract and bridge', () => {
  let scratch;
  const saved = {};

  beforeEach(() => {
    scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-container-state-'));
    for (const key of ['UNDERPOST_LEGACY_STATE_FILE', 'UNDERPOST_CONTAINER_STATE_FILE', 'XDG_STATE_HOME', AWAIT])
      saved[key] = process.env[key];
    process.env.XDG_STATE_HOME = nodePath.join(scratch, 'state');
    delete process.env[AWAIT];
  });
  afterEach(() => {
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    fs.removeSync(scratch);
  });

  describe('with a legacy store (an image with a global installation)', () => {
    let legacy;
    beforeEach(() => {
      process.env.UNDERPOST_LEGACY_STATE_FILE = nodePath.join(scratch, 'global/.state');
      legacy = legacyCli(containerStateLocation().legacy);
    });

    it('an earlier stage sets the latch and this stage reads it, then clears it for both', () => {
      legacy.set(AWAIT, 'now');
      expect(store.get(AWAIT, undefined, { disableLog: true })).to.equal('now');
      store.delete(AWAIT);
      expect(legacy.get(AWAIT)).to.equal(undefined);
    });

    it('this stage sets the latch and an earlier stage reads it, then clears it for both', () => {
      store.set(AWAIT, 'now');
      expect(legacy.get(AWAIT)).to.equal('now');
      legacy.delete(AWAIT);
      // The state root copy still holds the latch; the legacy store decides while it exists: no wait hangs.
      expect(dotenv.parse(fs.readFileSync(containerStateLocation().path))[AWAIT]).to.equal('now');
      expect(store.get(AWAIT, undefined, { disableLog: true })).to.equal(undefined);
    });

    it('keeps a versioned copy in the state root that equals the legacy store after each write', () => {
      store.set('container-status', 'dd-test-development-running-deployment');
      const copy = dotenv.parse(fs.readFileSync(containerStateLocation().path));
      expect(copy).to.deep.equal({
        'container-state-schema': CONTAINER_STATE_SCHEMA,
        'container-status': 'dd-test-development-running-deployment',
      });
      expect(fs.statSync(containerStateLocation().path).mode & 0o777).to.equal(0o600);
      expect(store.list(undefined, undefined, { disableLog: true })).to.deep.equal({
        'container-status': 'dd-test-development-running-deployment',
      });
    });

    it('keeps working when the state root copy cannot be written', () => {
      fs.outputFileSync(nodePath.join(scratch, 'state'), 'not a directory');
      store.set(AWAIT, 'now');
      expect(legacy.get(AWAIT)).to.equal('now');
    });

    it('empties both stores', () => {
      store.set(AWAIT, 'now');
      store.clean();
      expect(fs.existsSync(containerStateLocation().legacy)).to.equal(false);
      expect(fs.existsSync(containerStateLocation().path)).to.equal(false);
    });
  });

  // A child process with no npm on its PATH: no global installation, so no legacy store.
  describe('without a legacy store (an image that starts its own entry point)', () => {
    const MODULE = new URL('../src/state.js', import.meta.url).href;
    const child = (body) => {
      fs.mkdirpSync(nodePath.join(scratch, 'bin'));
      if (!fs.existsSync(nodePath.join(scratch, 'bin/node')))
        fs.symlinkSync(process.execPath, nodePath.join(scratch, 'bin/node'));
      const result = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const { containerStateStore: store, containerStateLocation } = await import(${JSON.stringify(MODULE)});\n${body}`,
        ],
        {
          encoding: 'utf8',
          env: { HOME: scratch, PATH: nodePath.join(scratch, 'bin'), XDG_STATE_HOME: nodePath.join(scratch, 'state') },
        },
      );
      return { ...result, path: nodePath.join(scratch, 'state/underpost/container-state.env') };
    };

    it('uses the state root store only, with its schema', () => {
      const { stdout, status, path } = child(
        "store.set('await-deploy', 'now'); console.log(JSON.stringify([containerStateLocation().legacy, store.get('await-deploy', undefined, { disableLog: true })]));",
      );
      expect(status).to.equal(0);
      expect(JSON.parse(stdout.trim().split('\n').pop())).to.deep.equal(['', 'now']);
      expect(fs.readFileSync(path, 'utf8')).to.include('container-state-schema=2');
    });

    it('refuses a store of a newer schema', () => {
      fs.outputFileSync(nodePath.join(scratch, 'state/underpost/container-state.env'), 'container-state-schema=3\n');
      const { status, stderr } = child("store.get('await-deploy', undefined, { disableLog: true });");
      expect(status).to.not.equal(0);
      expect(stderr).to.match(/schema 3/);
    });

    it('stops a write the state root refuses', () => {
      fs.outputFileSync(nodePath.join(scratch, 'state'), 'not a directory');
      expect(child("store.set('await-deploy', 'now');").status).to.not.equal(0);
    });
  });

  it('loses no update when several processes write the store at once', async () => {
    const MODULE = new URL('../src/state.js', import.meta.url).href;
    const file = nodePath.join(scratch, 'concurrent/container-state.env');
    const writer = (id) =>
      new Promise((resolve) => {
        const child = spawn(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `const { containerStateStore } = await import(${JSON.stringify(MODULE)});` +
              `for (let n = 0; n < 15; n++) containerStateStore.set('k-${id}-' + n, 'v');`,
          ],
          {
            env: { ...process.env, UNDERPOST_CONTAINER_STATE_FILE: file, UNDERPOST_LEGACY_STATE_FILE: '' },
            stdio: 'ignore',
          },
        );
        child.on('exit', resolve);
      });
    const codes = await Promise.all([0, 1, 2, 3].map(writer));
    expect(codes).to.deep.equal([0, 0, 0, 0]);
    const keys = Object.keys(dotenv.parse(fs.readFileSync(file))).filter((key) => key.startsWith('k-'));
    expect(keys).to.have.length(60);
    expect(fs.existsSync(`${file}.lock`)).to.equal(false);
  }, 60000);

  it('keeps the last complete store when a writer dies during its write', () => {
    const MODULE = new URL('../src/state.js', import.meta.url).href;
    const file = nodePath.join(scratch, 'killed/container-state.env');
    process.env.UNDERPOST_CONTAINER_STATE_FILE = file;
    store.set(AWAIT, 'before');
    const { signal } = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const fs = (await import('node:fs')).default;` +
          // The first rename takes the lock; the second one replaces the store.
          `let renames = 0; const rename = fs.renameSync;` +
          `fs.renameSync = (...args) => (++renames === 2 ? process.kill(process.pid, 'SIGKILL') : rename(...args));` +
          `const { containerStateStore } = await import(${JSON.stringify(MODULE)});` +
          `containerStateStore.set('await-deploy', 'during');`,
      ],
      { env: { ...process.env, UNDERPOST_CONTAINER_STATE_FILE: file, UNDERPOST_LEGACY_STATE_FILE: '' } },
    );
    expect(signal).to.equal('SIGKILL');
    expect(fs.existsSync(`${file}.lock`)).to.equal(true);
    expect(dotenv.parse(fs.readFileSync(file))[AWAIT]).to.equal('before');
    store.set(AWAIT, 'after');
    expect(store.get(AWAIT, undefined, { disableLog: true })).to.equal('after');
    expect(fs.readdirSync(nodePath.dirname(file)).filter((name) => name.endsWith('.tmp'))).to.have.length.at.most(1);
  });

  it('removes a stale lock that a killed writer left', () => {
    const file = nodePath.join(scratch, 'stale/container-state.env');
    fs.mkdirpSync(`${file}.lock`);
    fs.writeFileSync(`${file}.lock/owner`, '999999');
    process.env.UNDERPOST_CONTAINER_STATE_FILE = file;
    store.set(AWAIT, 'now');
    expect(store.get(AWAIT, undefined, { disableLog: true })).to.equal('now');
  });
});

describe('dotenv text of a store', () => {
  it('parses back to each value: a multi-line key, a comment sign, quotes and edge spaces', () => {
    const values = {
      PLAIN: 'plain',
      KEY: '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA+/=\n-----END OPENSSH PRIVATE KEY-----\n',
      HASH: 'a#b',
      EDGE: ' pad ',
      APOSTROPHE: "it's",
      BOTH: 'say "x"\nline',
      EMPTY: '',
    };
    const text = renderEnv(values);
    expect(dotenv.parse(text)).to.deep.equal(values);
    expect(text.split('\n')[0]).to.equal('PLAIN=plain');
  });

  it('refuses a value that no dotenv quote keeps', () => {
    expect(() => renderEnv({ ALL: 'a\'b"c`d\ne' })).to.throw(/ALL has a value that no dotenv quote keeps/);
  });
});
