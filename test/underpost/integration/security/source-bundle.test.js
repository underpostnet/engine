'use strict';

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  bundleBasis,
  bundleCredentials,
  credentialFiles,
  fetchFromBundle,
  githubTokensOf,
  mirrorOf,
  receiveSourceBundles,
  sourceBundles,
  tokenId,
} from '../../../../packages/underpost-cli/src/server/git/source-bundle.js';
import { UNDERPOST_EDGE } from '../../../../packages/underpost-runtime/src/edge.js';

// Real Git in a scratch directory: one boundary, no network.
const git = (cwd, ...args) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.invalid',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.invalid',
    },
  }).trim();

const commit = (dir, file, text) => {
  fs.writeFileSync(nodePath.join(dir, file), text);
  git(dir, 'add', file);
  git(dir, 'commit', '-q', '-m', file);
  return git(dir, 'rev-parse', 'HEAD');
};

/** The body of a request: the files in order, in small chunks. */
async function* bodyOf(files, extra = Buffer.alloc(0)) {
  for (const file of files) {
    const bytes = fs.readFileSync(file);
    for (let at = 0; at < bytes.length; at += 512) yield bytes.subarray(at, at + 512);
  }
  if (extra.length) yield extra;
}

/** The script that a commissioned node runs. */
const commissionScript = () =>
  fs.readFileSync(
    nodePath.join(import.meta.dirname, '../../../../packages/underpost-cli/scripts/node-commission.sh'),
    'utf8',
  );

/** Runs a command with named functions of that script. */
const commissioned = (names, command, options = {}) => {
  const script = commissionScript();
  const functions = names.map(
    (name) => new RegExp(`^${name}\\(\\) \\{(?:.*\\}$|[\\s\\S]*?^\\}$)`, 'm').exec(script)[0],
  );
  return execFileSync('bash', ['--norc', '-c', ['set -euo pipefail', ...functions, command].join('\n')], options);
};

describe('the source pair of a fleet node arrives as Git bundles', () => {
  let root;
  let origins;
  let heads;
  let mirror;

  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'source-bundle-'));
    origins = {};
    heads = {};
    for (const name of ['engine', 'enginePrivate']) {
      const dir = nodePath.join(root, `origin-${name}`);
      fs.mkdirSync(dir);
      git(dir, 'init', '-q', '-b', 'main');
      heads[name] = [commit(dir, 'a.txt', `${name} a`), commit(dir, 'b.txt', `${name} b`)];
      origins[name] = dir;
    }
    const urls = { 'o/engine': origins.engine, 'o/engine-private': origins.enginePrivate };
    mirror = (checkout) =>
      mirrorOf({ ...checkout, root: nodePath.join(root, 'mirrors'), resolveUrl: (slug) => urls[slug] });
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const scratch = () => nodePath.join(root, 'scratch');

  const setOf = () => ({
    engine: { repository: 'o/engine', branch: 'main', commit: heads.engine[1] },
    enginePrivate: { repository: 'o/engine-private', branch: 'main', commit: heads.enginePrivate[1] },
  });

  /** A node checkout that holds the first commit of its origin only. */
  const nodeCheckout = (name) => {
    const dir = nodePath.join(root, `node-${name}`);
    git(root, 'clone', '-q', '--no-local', origins[name], dir);
    git(dir, 'reset', '-q', '--hard', heads[name][0]);
    git(dir, 'remote', 'remove', 'origin');
    git(dir, 'update-ref', '-d', 'refs/heads/main');
    git(dir, 'checkout', '-q', '-B', 'main', heads[name][0]);
    git(dir, 'reflog', 'expire', '--expire=now', '--all');
    git(dir, 'gc', '-q', '--prune=now');
    return dir;
  };

  it('sends the pinned commit after the branch moved, and refuses a commit the branch does not hold', async () => {
    const [first, second] = heads.engine;
    heads.engine[1] = first;
    const bundles = await sourceBundles({ set: setOf(), mirror, scratchRoot: scratch() });
    bundles.cleanup();
    expect(bundles.args.engine).toMatchObject({ commit: first, bundle: { basis: null } });
    expect(bundles.scan.engine).toMatchObject({ objects: 3, blobs: 1 });
    git(origins.engine, 'reset', '-q', '--hard', first);
    expect(() => mirror({ ...setOf().engine, commit: second })).toThrow(/o\/engine main does not hold/);
  });

  it('takes the held commit as the basis, its parent when it is the target, and none when unknown', () => {
    const gitDir = mirror(setOf().engine);
    const [first, second] = heads.engine;
    expect(bundleBasis({ gitDir, commit: second, held: first })).toBe(first);
    expect(bundleBasis({ gitDir, commit: second, held: second })).toBe(first);
    expect(bundleBasis({ gitDir, commit: second, held: 'f'.repeat(40) })).toBe(null);
    expect(bundleBasis({ gitDir, commit: second, held: 'HEAD' })).toBe(null);
    expect(bundleBasis({ gitDir, commit: first, held: first })).toBe(null);
  });

  it('takes no basis for a merge of a fork older than the held commit', () => {
    const dir = origins.engine;
    const [first, second] = heads.engine;
    git(dir, 'checkout', '-q', '-b', 'fork', first);
    commit(dir, 'c.txt', 'fork');
    git(dir, 'checkout', '-q', 'main');
    git(dir, 'merge', '-q', '--no-edit', 'fork');
    const merged = git(dir, 'rev-parse', 'HEAD');
    const gitDir = mirror({ ...setOf().engine, commit: merged });
    expect(bundleBasis({ gitDir, commit: merged, held: second })).toBe(null);
  });

  it('delivers the pinned pair with no remote and no credential on the node', async () => {
    const set = setOf();
    const bundles = await sourceBundles({ set, held: { engine: heads.engine[0] }, mirror, scratchRoot: scratch() });
    try {
      expect(bundles.args.engine.bundle.basis).toBe(heads.engine[0]);
      expect(bundles.args.enginePrivate.bundle.basis).toBe(null);
      expect(bundles.scan).toEqual({
        engine: { objects: 3, blobs: 1, tokens: 0 },
        // The commit, its tree and its two files: the first commit is not sent.
        enginePrivate: { objects: 4, blobs: 2, tokens: 0 },
      });
      const received = await receiveSourceBundles({
        args: bundles.args,
        body: bodyOf(bundles.files),
        requestId: 'req-00000001',
        root: nodePath.join(root, 'received'),
      });
      for (const name of ['engine', 'enginePrivate']) {
        const dir = nodeCheckout(name);
        fetchFromBundle({ dir, ...set[name], basis: bundles.args[name].bundle.basis, bundle: received.files[name] });
        expect(git(dir, 'rev-parse', 'refs/remotes/origin/main')).toBe(heads[name][1]);
      }
      fs.rmSync(received.dir, { recursive: true });
    } finally {
      bundles.cleanup();
    }
    expect(bundles.files.some((file) => fs.existsSync(file))).toBe(false);
  });

  it('gives a new node the pinned commit with no history, then each later pair as a thin bundle', async () => {
    const dir = nodePath.join(root, 'new-node');
    fs.mkdirSync(dir);
    git(dir, 'init', '-q', '-b', 'main');
    const take = async (held) => {
      const set = setOf();
      const bundles = await sourceBundles({ set, held: { engine: held }, mirror, scratchRoot: scratch() });
      try {
        const { basis } = bundles.args.engine.bundle;
        fetchFromBundle({ dir, ...set.engine, basis, bundle: bundles.files[0] });
        git(dir, 'checkout', '-q', '--detach', set.engine.commit);
        return basis;
      } finally {
        bundles.cleanup();
      }
    };
    const [first, second] = heads.engine;
    expect(await take()).toBe(null);
    expect(git(dir, 'log', '--format=%H')).toBe(second);
    expect(() => git(dir, 'cat-file', '-e', first)).toThrow();
    // The same pair again: its basis is the first parent, which this node lacks.
    expect(await take(second)).toBe(first);
    heads.engine[1] = commit(origins.engine, 'c.txt', 'engine c');
    expect(await take(second)).toBe(second);
    expect(git(dir, 'log', '--format=%H').split('\n')).toEqual([heads.engine[1], second]);
    expect(git(dir, 'fsck', '--connectivity-only')).toBe('');
  });

  it('checks out the first pair of a commissioned node from a bundle with no history, also on a second run', async () => {
    const set = setOf();
    const bundles = await sourceBundles({ set, mirror, scratchRoot: scratch() });
    try {
      const dir = nodePath.join(root, 'commissioned');
      const run = `checkout ${dir} ${bundles.files[0]} o/engine main ${set.engine.commit}`;
      commissioned(['refuse', 'git_at', 'clean_checkout', 'checkout'], `${run}\n${run}`);
      expect(git(dir, 'rev-parse', 'HEAD')).toBe(set.engine.commit);
      expect(git(dir, 'log', '--format=%H')).toBe(set.engine.commit);
      expect(git(dir, 'status', '--porcelain')).toBe('');
    } finally {
      bundles.cleanup();
    }
  });

  it('enrolls over the Git locks and the partial packages of an interrupted run, and keeps the data of pods', async () => {
    const set = setOf();
    const bundles = await sourceBundles({ set, mirror, scratchRoot: scratch() });
    try {
      const dir = nodePath.join(root, 'interrupted');
      const run = `checkout ${dir} ${bundles.files[0]} o/engine main ${set.engine.commit}`;
      const functions = ['refuse', 'git_at', 'clean_checkout', 'checkout'];
      commissioned(functions, run);
      for (const lock of ['index.lock', 'shallow.lock', 'refs/remotes/origin/main.lock'])
        fs.outputFileSync(nodePath.join(dir, '.git', lock), '');
      commissioned(functions, run);
      expect(git(dir, 'rev-parse', 'HEAD')).toBe(set.engine.commit);
      expect(execFileSync('find', [dir, '-name', '*.lock'], { encoding: 'utf8' })).toBe('');
    } finally {
      bundles.cleanup();
    }

    const engine = nodePath.join(root, 'engine-space');
    const received = nodePath.join(root, 'received');
    fs.outputFileSync(nodePath.join(engine, '.git/underpost-core-install/stage/partial'), '');
    fs.outputFileSync(nodePath.join(engine, 'volume/pod/data'), 'kept');
    fs.outputFileSync(nodePath.join(received, 'engine.bundle'), 'partial');
    // The owner and the fixed directories need root: the test makes its own.
    const answer = commissioned(
      ['free_of', 'space'],
      `install() { :; }\nENGINE=${engine}\nBUNDLE_DIR=${received}\nspace`,
      { encoding: 'utf8' },
    );
    expect(JSON.parse(answer)).toEqual({
      free: expect.any(Number),
      engine: { free: expect.any(Number), inodes: expect.any(Number) },
    });
    expect(fs.readdirSync(received)).toEqual([]);
    expect(fs.existsSync(nodePath.join(engine, '.git/underpost-core-install'))).toBe(false);
    expect(fs.readFileSync(nodePath.join(engine, 'volume/pod/data'), 'utf8')).toBe('kept');
    const pruned = /find "\$ENGINE" -path "\$ENGINE\/volume" -prune -o /g;
    expect(commissionScript().match(pruned)).toHaveLength(2);
  });

  it('ends the processes that hold the lock of an enrollment which lost its connection, and only those', async () => {
    const lock = nodePath.join(root, 'enroll.lock');
    const start = (command) => spawn('bash', ['--norc', '-c', command], { detached: true, stdio: 'ignore' });
    // The holder ignores TERM in its shell, and its child holds the lock too: both are of one process group.
    const holder = start(`exec 9<> ${lock}; flock 9; trap '' TERM; sleep 60 & wait; sleep 60`);
    const other = start('sleep 60');
    const ended = new Promise((resolve) => holder.once('exit', resolve));
    try {
      for (let tries = 0; tries < 100 && spawnSync('flock', ['-n', lock, 'true']).status === 0; tries += 1)
        await new Promise((resolve) => setTimeout(resolve, 20));
      const take = `LOCK=${lock}\nexclusive\necho taken`;
      const functions = ['refuse', 'step', 'group_of', 'holders_of', 'exclusive'];
      expect(commissioned(functions, take, { encoding: 'utf8', stdio: 'pipe' })).toBe('taken\n');
      await ended;
      expect(other.exitCode).toBe(null);
      expect(other.signalCode).toBe(null);
    } finally {
      for (const child of [holder, other])
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // The process group ended.
        }
    }
  }, 60_000);

  it('makes the WireGuard key pair of the node once, where the CLI reads it', () => {
    const pair = nodePath.join(root, 'wireguard', 'wg0');
    const wg = 'wg() { if [ "$1" = genkey ]; then echo "private-$RANDOM$RANDOM"; else sed s/private/public/; fi; }';
    const state = nodePath.join(root, 'state.json');
    const keys = (calls) =>
      commissioned(
        ['json_field', 'refuse', 'wireguard_key'],
        `${wg}\nWIREGUARD_PAIR=${pair}\nNODE_STATE=${state}\n${calls}`,
        {
          encoding: 'utf8',
          stdio: 'pipe',
        },
      );
    const [first, second] = keys('wireguard_key\nwireguard_key').trim().split('\n');
    expect(first).toMatch(/^public-/);
    expect(second).toBe(first);
    expect(fs.statSync(`${pair}.key`).mode & 0o777).toBe(0o600);
    expect(fs.statSync(nodePath.dirname(pair)).mode & 0o777).toBe(0o700);
    expect(commissionScript()).toContain(
      `\nWIREGUARD_PAIR=${UNDERPOST_EDGE.wireguardDir}/${UNDERPOST_EDGE.interfaceName}\n`,
    );
    // The persistent state of an NFS-root node: a new one takes a key, an enrolled one never takes another.
    fs.writeFileSync(state, JSON.stringify({ phase: 'enrolled', config: {} }));
    expect(keys('wireguard_key').trim()).toBe(first);
    fs.rmSync(`${pair}.key`);
    expect(() => keys('wireguard_key')).toThrow(/lost its WireGuard key: restore it on the NFS target/);
    expect(fs.existsSync(`${pair}.key`)).toBe(false);
    fs.writeFileSync(state, JSON.stringify({ phase: 'new', config: {} }));
    expect(keys('wireguard_key').trim()).toMatch(/^public-/);
  });

  it('stops at its next step when nobody reads it, so the commissioning key stays for the next run', () => {
    const mark = nodePath.join(root, 'key-removed');
    const steps = `step first\nsleep 0.3\nstep second\ntouch ${mark}`;
    commissioned(['step'], `(${steps}) 2>&1 | cat`, { stdio: 'pipe' });
    expect(fs.existsSync(mark)).toBe(true);
    fs.rmSync(mark);
    expect(() => commissioned(['step'], `(${steps}) 2>&1 | head -n 1`, { stdio: 'pipe' })).toThrow();
    expect(fs.existsSync(mark)).toBe(false);
    expect(commissionScript()).toMatch(/\n {2}step "[^"]+"\n {2}grep -v ' underpost:commissioning\$'/);
  });

  it('receives the enrollment archive from stdin, and refuses a bundle other than the request names', async () => {
    const bundles = await sourceBundles({ set: setOf(), mirror, scratchRoot: scratch() });
    try {
      const [sent, received] = ['sent', 'taken'].map((name) => nodePath.join(root, name));
      for (const dir of [sent, received]) fs.mkdirSync(dir);
      ['engine', 'enginePrivate'].forEach((name, at) =>
        fs.copyFileSync(bundles.files[at], nodePath.join(sent, `${name}.bundle`)),
      );
      const { engine, enginePrivate } = bundles.args;
      const receive = (request) => {
        fs.writeFileSync(nodePath.join(sent, 'enroll.json'), JSON.stringify({ bundles: request }));
        const input = execFileSync('tar', ['-c', '-C', sent, 'enroll.json', 'engine.bundle', 'enginePrivate.bundle']);
        return commissioned(['receive'], `BUNDLE_DIR=${received}\nreceive`, { input, stdio: 'pipe' });
      };
      receive({ engine: engine.bundle, enginePrivate: enginePrivate.bundle });
      expect(fs.readFileSync(nodePath.join(received, 'enginePrivate.bundle'))).toEqual(
        fs.readFileSync(bundles.files[1]),
      );
      expect(() => receive({ engine: enginePrivate.bundle, enginePrivate: engine.bundle })).toThrow(
        /engine\.bundle is not the bundle of the request/,
      );
    } finally {
      bundles.cleanup();
    }
  });

  it('refuses a thin bundle whose basis the node lacks', async () => {
    const set = setOf();
    const bundles = await sourceBundles({
      set,
      held: { engine: heads.engine[0], enginePrivate: heads.enginePrivate[0] },
      mirror,
      scratchRoot: scratch(),
    });
    try {
      const received = await receiveSourceBundles({
        args: bundles.args,
        body: bodyOf(bundles.files),
        requestId: 'req-00000002',
        root: nodePath.join(root, 'received'),
      });
      const empty = nodePath.join(root, 'empty');
      fs.mkdirSync(empty);
      git(empty, 'init', '-q', '-b', 'main');
      const { basis } = bundles.args.engine.bundle;
      expect(() => fetchFromBundle({ dir: empty, ...set.engine, basis, bundle: received.files.engine })).toThrow(
        /does not apply/,
      );
    } finally {
      bundles.cleanup();
    }
  });

  it('refuses a body longer, shorter or other than the declared bundles, and keeps no part', async () => {
    const set = setOf();
    const bundles = await sourceBundles({ set, mirror, scratchRoot: scratch() });
    const receive = (body, args = bundles.args, requestId = 'req-00000003') =>
      receiveSourceBundles({ args, body, requestId, root: nodePath.join(root, 'received') });
    try {
      await expect(receive(bodyOf(bundles.files, Buffer.from('x')))).rejects.toThrow(/is longer than/);
      await expect(receive(bodyOf(bundles.files.slice(0, 1)))).rejects.toThrow(/did not arrive|is \d+ bytes, not/);
      const wrong = {
        ...bundles.args,
        engine: { ...bundles.args.engine, bundle: { ...bundles.args.engine.bundle, sha256: '0'.repeat(64) } },
      };
      await expect(receive(bodyOf(bundles.files), wrong)).rejects.toThrow(/has sha256/);
      await expect(receive(bodyOf(bundles.files), bundles.args, '../x')).rejects.toThrow(/request id/);
      expect(fs.readdirSync(nodePath.join(root, 'received'))).toEqual([]);
    } finally {
      bundles.cleanup();
    }
  });

  it('refuses the bundles before any byte when the disk lacks the space or the inodes', async () => {
    const set = setOf();
    const bundles = await sourceBundles({ set, mirror, scratchRoot: scratch() });
    const receive = (statfs) =>
      receiveSourceBundles({
        args: bundles.args,
        body: bodyOf(bundles.files),
        requestId: 'req-00000004',
        root: nodePath.join(root, 'received'),
        statfs,
      });
    try {
      await expect(receive(() => ({ bavail: 1, bsize: 4096, ffree: 1e6 }))).rejects.toThrow(/needs \d+ and a reserve/);
      await expect(receive(() => ({ bavail: 1e9, bsize: 4096, ffree: 10 }))).rejects.toThrow(/free inodes/);
      expect(fs.readdirSync(nodePath.join(root, 'received'))).toEqual([]);
    } finally {
      bundles.cleanup();
    }
  });
});

describe('a source pair that holds a GitHub credential is never sent', () => {
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'source-credential-'));
    git(dir, 'init', '-q', '-b', 'main');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('names each tracked file with a token value or a GitHub token format, never an empty key', () => {
    fs.writeFileSync(nodePath.join(dir, 'empty.env'), 'GITHUB_TOKEN=\nGH_TOKEN= # none\nGITHUB_USERNAME=o\n');
    fs.writeFileSync(nodePath.join(dir, 'set.env'), 'export GITHUB_TOKEN=value\n');
    fs.writeFileSync(nodePath.join(dir, 'format.yaml'), `token: ghp_${'a'.repeat(36)}\n`);
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'fixture');
    expect(credentialFiles({ dir })).toEqual(['format.yaml', 'set.env']);
  });

  it('throws when it cannot read the commit, so a caller never takes an unread pair as clean', () => {
    fs.writeFileSync(nodePath.join(dir, 'a.txt'), 'a\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'fixture');
    expect(() => credentialFiles({ dir, commit: 'f'.repeat(40) })).toThrow(/git grep cannot read/);
  });
});

describe('a bundle carries no private key and no GitHub token that GitHub accepts', () => {
  const LIVE = `ghp_${'L1ve'.repeat(9)}`;
  const REVOKED = `ghp_${'R3vk'.repeat(9)}`;
  /** GitHub stand-in: only LIVE is accepted; each asked token is recorded. */
  const asked = [];
  const state = async (token) => {
    asked.push(token);
    return { accepted: token === LIVE, status: token === LIVE ? 200 : 401, login: '' };
  };
  let root;
  let origin;
  let mirror;

  beforeEach(() => {
    asked.length = 0;
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'source-scan-'));
    origin = nodePath.join(root, 'origin');
    fs.mkdirSync(origin);
    git(origin, 'init', '-q', '-b', 'main');
    mirror = (checkout) => mirrorOf({ ...checkout, root: nodePath.join(root, 'mirrors'), resolveUrl: () => origin });
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  /** The deployment set of the origin head, for both checkouts. */
  const setOf = () => {
    const commit = git(origin, 'rev-parse', 'HEAD');
    return {
      engine: { repository: 'o/engine', branch: 'main', commit },
      enginePrivate: { repository: 'o/engine-private', branch: 'main', commit },
    };
  };
  const send = (held = {}) =>
    sourceBundles({ set: setOf(), held, mirror, scratchRoot: nodePath.join(root, 'scratch'), state });

  it('reads the tokens of each commit it sends, not only of the head, and refuses one that GitHub accepts', async () => {
    const before = commit(origin, 'a.txt', 'a\n');
    commit(origin, '.env', `GITHUB_TOKEN=${LIVE}\n`);
    const clean = commit(origin, '.env', 'GITHUB_TOKEN=\n');
    expect(credentialFiles({ dir: origin })).toEqual([]);
    const refused = await send({ engine: before, enginePrivate: before }).catch((error) => error);
    expect(refused.message).toContain(`token ${tokenId(LIVE)}, which GitHub accepts, in o/engine:.env`);
    expect(refused.message).not.toContain(LIVE);
    expect(fs.readdirSync(nodePath.join(root, 'scratch'))).toEqual([]);
    // A node that holds the clean commit, or no commit at all, receives no object of the history.
    commit(origin, 'b.txt', 'b\n');
    for (const held of [{ engine: clean, enginePrivate: clean }, {}]) {
      const bundles = await send(held);
      bundles.cleanup();
      expect(bundles.scan.engine.tokens).toBe(0);
    }
  });

  it('sends a commit with a token that GitHub rejects, and asks GitHub once per token', async () => {
    const before = commit(origin, 'a.txt', 'a\n');
    commit(origin, '.env', `GITHUB_TOKEN=${REVOKED}\n`);
    commit(origin, '.env', 'GITHUB_TOKEN=\nNEXT=value\n');
    const bundles = await send({ engine: before, enginePrivate: before });
    bundles.cleanup();
    expect(bundles.scan.engine).toEqual({ objects: 6, blobs: 2, tokens: 1 });
    expect(asked).toEqual([REVOKED]);
  });

  it('refuses a private key in any object, and sends text that only names one', async () => {
    // Joined at run time: a literal key header in this file fails the gitleaks scan of the control plane.
    const marker = (edge) => ['-----', edge, ' PRIVATE KEY-----'].join('');
    commit(origin, 'test.js', `const fixture = '${marker('BEGIN')}\\nnot a key\\n${marker('END')}';\n`);
    const bundles = await send();
    bundles.cleanup();
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    const before = git(origin, 'rev-parse', 'HEAD');
    const held = commit(origin, 'tls.key', pem);
    const ofHead = await send().catch((error) => error);
    commit(origin, 'tls.key', 'rotated\n');
    const ofRange = await send({ engine: before, enginePrivate: before }).catch((error) => error);
    for (const refused of [ofHead, ofRange]) {
      expect(refused.message).toContain('the bundle of o/engine carries a private key in tls.key');
      expect(refused.message).not.toContain('PRIVATE KEY-----');
    }
    // A new node receives no history, so no copy of the key.
    (await send()).cleanup();
    // A node that already holds the key receives no copy of it.
    const thin = await send({ engine: held, enginePrivate: held });
    thin.cleanup();
  });

  it('refuses a bundle whose pack holds other objects than the scan read', async () => {
    const first = commit(origin, 'a.txt', 'a\n');
    commit(origin, 'b.txt', 'b\n');
    const bundles = await send({ engine: first, enginePrivate: first });
    try {
      const gitDir = mirror(setOf().engine);
      expect(() => bundleCredentials({ gitDir, branch: 'main', basis: null, file: bundles.files[0] })).toThrow(
        /holds 3 objects, but the scan read 6/,
      );
    } finally {
      bundles.cleanup();
    }
  });

  it('takes the value of a token assignment from its own line only', () => {
    expect([...githubTokensOf('GITHUB_TOKEN=\nNEXT=value\nexport GH_TOKEN="abc"\n')]).toEqual(['abc']);
    expect([...githubTokensOf(`url: x?t=${LIVE}\n`)]).toEqual([LIVE]);
  });
});
