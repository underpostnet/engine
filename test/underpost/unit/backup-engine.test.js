import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import crypto from 'node:crypto';
import os from 'node:os';
import nodePath from 'node:path';
import { Readable, Writable } from 'node:stream';
import fs from 'fs-extra';
import { objectStore } from '../../../packages/underpost-runtime/src/object-store.js';
import {
  BACKUP_PART_BYTES,
  backupIdFactory,
  backupKeyMaterial,
  fixedParts,
  listBackups,
  openPart,
  pruneBackups,
  readBackupManifest,
  readBackupStream,
  readVerifications,
  recordVerification,
  sealPart,
  verifyBackup,
  writeBackup,
} from '../../../packages/underpost-runtime/src/backup.js';
import {
  BackUp,
  backupPlan,
  pruneBackupMetrics,
  publishBackupMetrics,
} from '../../../packages/underpost-cli/src/server/storage/backup.js';
import Underpost from '../../../packages/underpost-cli/src/index.js';
import { privilegedCommand, shellHarness } from '../../support/shell-harness.js';
import { authorizeTestProcess } from '../support/authorized-process.js';

authorizeTestProcess();

const keyMaterial = backupKeyMaterial(crypto.randomBytes(32).toString('hex'));
const bytesOf = (size, seed = 1) => Buffer.from(Array.from({ length: size }, (_, index) => (index * seed) % 251));
const source = (buffer, chunk = 1000) => {
  const chunks = [];
  for (let index = 0; index < buffer.length; index += chunk) chunks.push(buffer.subarray(index, index + chunk));
  return Readable.from(chunks);
};
const collect = async (iterable) => {
  const chunks = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return Buffer.concat(chunks);
};

let root;
let store;
beforeEach(async () => {
  root = await fs.mkdtemp(nodePath.join(os.tmpdir(), 'backup-engine-'));
  store = objectStore(`file:${root}`);
});
afterEach(async () => fs.remove(root));

const backup = (streams, extra = {}) =>
  writeBackup({ store, deployId: 'dd-test', profile: 'dr', keyMaterial, streams, ...extra });

describe('backup parts', () => {
  it('cuts a stream into parts of the part size, whatever its chunks', async () => {
    const data = bytesOf(2500);
    const parts = [];
    for await (const part of fixedParts(source(data, 333), 1000)) parts.push(part);
    expect(parts.map((part) => part.length)).toEqual([1000, 1000, 500]);
    expect(Buffer.concat(parts).equals(data)).toBe(true);
  });

  it('seals a part to its place and key', () => {
    const sealed = sealPart({ key: keyMaterial.key, aad: 'b/s/1', bytes: Buffer.from('plain') });
    expect(openPart({ key: keyMaterial.key, aad: 'b/s/1', sealed }).toString()).toBe('plain');
    expect(() => openPart({ key: keyMaterial.key, aad: 'b/s/2', sealed })).toThrow(/does not open/);
    const other = backupKeyMaterial(crypto.randomBytes(32).toString('base64'));
    expect(() => openPart({ key: other.key, aad: 'b/s/1', sealed })).toThrow(/does not open/);
    expect(other.keyId).not.toBe(keyMaterial.keyId);
  });

  it('refuses a missing or short key', () => {
    expect(() => backupKeyMaterial('')).toThrow(/UNDERPOST_BACKUP_KEY/);
    expect(() => backupKeyMaterial('abcd')).toThrow(/32 bytes/);
  });

  it('gives ids that sort by time', () => {
    const early = backupIdFactory(new Date('2026-01-02T03:04:05.678Z'));
    expect(early).toMatch(/^20260102T030405Z-[0-9a-f]{6}$/);
    expect(backupIdFactory(new Date('2026-01-02T03:04:06Z')) > early).toBe(true);
  });
});

describe('a backup in the object store', () => {
  it('stores sealed parts and a manifest last, and reads every stream back whole', async () => {
    const big = bytesOf(BACKUP_PART_BYTES * 2 + 17, 7);
    const manifest = await backup(
      [
        { name: 'db-a', kind: 'mongodb', describe: { database: 'a' }, open: async () => source(big, 65536) },
        { name: 'db-b', kind: 'mongodb', open: async () => source(Buffer.from('small')) },
        { name: 'db-empty', kind: 'mongodb', open: async () => source(Buffer.alloc(0)) },
      ],
      { source: { environment: 'test' }, meta: { consistency: { pointInTime: false } } },
    );
    expect(manifest).toMatchObject({
      schemaVersion: 1,
      deployId: 'dd-test',
      profile: 'dr',
      status: 'available',
      encryption: { algorithm: 'aes-256-gcm', keyId: keyMaterial.keyId },
      totals: { streams: 3, parts: 4, plainBytes: big.length + 5 },
      meta: { consistency: { pointInTime: false } },
    });
    expect(manifest.streams[0]).toMatchObject({ name: 'db-a', database: 'a', plain: { bytes: big.length } });
    expect(manifest.streams[0].parts).toHaveLength(3);
    // Nothing the store holds is plaintext.
    const raw = fs.readFileSync(nodePath.join(root, manifest.streams[1].parts[0].key));
    expect(raw.includes(Buffer.from('small'))).toBe(false);

    const read = await readBackupManifest({ store, deployId: 'dd-test', profile: 'dr', backupId: manifest.backupId });
    expect((await collect(readBackupStream({ store, manifest: read, name: 'db-a', keyMaterial }))).equals(big)).toBe(
      true,
    );
    expect((await collect(readBackupStream({ store, manifest: read, name: 'db-empty', keyMaterial }))).length).toBe(0);
    expect(await listBackups({ store, deployId: 'dd-test', profile: 'dr' })).toMatchObject([
      { backupId: manifest.backupId, status: 'available', verified: false },
    ]);
  });

  it('records the inventory a tap reads from the plaintext', async () => {
    const tap = () => {
      let bytes = 0;
      return { write: (chunk) => (bytes += chunk.length), end: async () => ({ bytes }) };
    };
    const manifest = await backup([{ name: 's', kind: 'tree', open: async () => source(bytesOf(4000)), tap }]);
    expect(manifest.streams[0].inventory).toEqual({ bytes: 4000 });
  });

  it('never makes a failed backup available: it records the failure and removes its parts', async () => {
    const failing = async () => ({
      [Symbol.asyncIterator]: () => source(bytesOf(3000))[Symbol.asyncIterator](),
      done: async () => {
        throw new Error('mongodump exited with 1');
      },
    });
    await expect(
      backup([
        { name: 'ok', kind: 'mongodb', open: async () => source(Buffer.from('fine')) },
        { name: 'broken', kind: 'mongodb', open: failing },
      ]),
    ).rejects.toThrow(/exited with 1/);
    const [failed] = await listBackups({ store, deployId: 'dd-test', profile: 'dr' });
    expect(failed).toMatchObject({ status: 'failed', objects: 1 });
    await expect(
      readBackupManifest({ store, deployId: 'dd-test', profile: 'dr', backupId: failed.backupId }),
    ).rejects.toThrow(/failed at stream: mongodump exited with 1/);
  });

  it('refuses repeated stream names and names no object key could hold', async () => {
    const stream = { name: 'same', kind: 'mongodb', open: async () => source(Buffer.from('x')) };
    await expect(backup([stream, stream])).rejects.toThrow(/repeat/);
    await expect(backup([{ ...stream, name: 'a/b' }])).rejects.toThrow(/Invalid backup stream name/);
  });

  it('verifies lightly from the listing and deeply from every byte, and finds an altered or missing part', async () => {
    const manifest = await backup([
      { name: 'db', kind: 'mongodb', open: async () => source(bytesOf(BACKUP_PART_BYTES + 1)) },
    ]);
    expect((await verifyBackup({ store, manifest })).ok).toBe(true);
    const deep = await verifyBackup({ store, manifest, deep: true, keyMaterial });
    expect(deep).toMatchObject({ ok: true, deep: true });
    await recordVerification({ store, manifest, report: deep });
    expect(await readVerifications({ store, manifest })).toHaveLength(1);
    expect((await listBackups({ store, deployId: 'dd-test', profile: 'dr' }))[0].verified).toBe(true);

    const [first, second] = manifest.streams[0].parts;
    const file = nodePath.join(root, first.key);
    const altered = fs.readFileSync(file);
    altered[30] ^= 0xff;
    fs.writeFileSync(file, altered);
    expect((await verifyBackup({ store, manifest, deep: true, keyMaterial })).checks.at(-1).detail).toMatch(
      /is altered/,
    );

    fs.removeSync(nodePath.join(root, second.key));
    expect((await verifyBackup({ store, manifest })).checks[0]).toMatchObject({
      ok: false,
      detail: '1 of 2 part(s) missing or resized',
    });
  });

  it('refuses to read a backup with another key', async () => {
    const manifest = await backup([{ name: 'db', kind: 'mongodb', open: async () => source(Buffer.from('x')) }]);
    const other = backupKeyMaterial(crypto.randomBytes(32).toString('hex'));
    await expect(collect(readBackupStream({ store, manifest, name: 'db', keyMaterial: other }))).rejects.toThrow(
      /sealed with key/,
    );
  });
});

describe('the restore drill of a backup', () => {
  const PRODUCTION = /mongodb-service|27017|--drop|--username|MONGO_/;
  let sent;
  let pod;
  let start;
  beforeEach(() => {
    sent = [];
    pod = { name: 'underpost-db-drill-dd-test', namespace: 'data', remove: vi.fn() };
    start = vi.spyOn(Underpost.kubectl, 'startClientPod').mockResolvedValue(pod);
    vi.spyOn(Underpost.db, 'providerPods').mockReturnValue([{ NAME: 'mongodb-0', NODE: 'node-a' }]);
    vi.spyOn(Underpost.namespace, 'nodeScheduling').mockImplementation((nodes, mode) => ({ nodes, mode }));
    vi.spyOn(Underpost.kubectl, 'exec').mockImplementation((request) => {
      sent.push(request);
      return JSON.stringify({ namespaces: { 'app.users': { documents: 2, indexes: 1, valid: true } } });
    });
  });
  afterEach(() => vi.restoreAllMocks());

  const drill = async (exited) => {
    vi.spyOn(Underpost.kubectl, 'execStream').mockImplementation((request) => {
      sent.push(request);
      const stdin = new Writable({ write: (chunk, encoding, done) => done() });
      return { stdin, exited: exited(), child: { kill: () => {} } };
    });
    const inventory = { namespaces: { 'app.users': { kind: 'collection', documents: 2, indexes: 1 } } };
    const manifest = await backup(
      [
        {
          name: 'mongodb-app',
          kind: 'mongodb',
          open: async () => source(Buffer.from('archive')),
          tap: () => ({ write: () => {}, end: async () => inventory }),
        },
      ],
      { source: { mongodb: { clientImage: 'mongo@sha256:abc' } } },
    );
    return Underpost.db.restoreDrill({ deployId: 'dd-test', namespace: 'data', store, manifest, keyMaterial });
  };

  it('restores into the scratch mongod of its own pod, with no credential and no address of production', async () => {
    expect(await drill(async () => {})).toMatchObject({ ok: true, namespaces: 1, defects: [] });
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0][0]).toMatchObject({
      name: pod.name,
      namespace: 'data',
      scheduling: { nodes: ['node-a'], mode: 'preferred' },
    });
    expect(start.mock.calls[0][0]).not.toHaveProperty('secretEnv');
    expect(sent.map(({ command }) => command.match(/mongod |mongorestore|mongosh/)?.[0])).toEqual([
      'mongod ',
      'mongorestore',
      'mongosh',
    ]);
    for (const { podName, command } of sent) {
      expect(podName).toBe(pod.name);
      expect(command).toMatch(/127\.0\.0\.1/);
      expect(command).not.toMatch(PRODUCTION);
    }
    expect(pod.remove).toHaveBeenCalledTimes(1);
  });

  it('removes its pod when the restore fails', async () => {
    await expect(drill(() => Promise.reject(new Error('mongorestore failed')))).rejects.toThrow('mongorestore failed');
    expect(pod.remove).toHaveBeenCalledTimes(1);
  });
});

describe('the backup list', () => {
  it('gives the result of the last verification, and the newest good backup as the restore point', async () => {
    vi.stubEnv('UNDERPOST_OBJECT_STORE', `file:${root}`);
    // The results of the verifications of each backup, oldest first; a backup with no manifest failed.
    const history = [[true], [false, true], [true, false], [], null];
    const ids = history.map((_, day) => backupIdFactory(new Date(Date.UTC(2026, 0, day + 1))));
    for (const [day, results] of history.entries()) {
      const prefix = `underpost/backups/dd-test/dr/${ids[day]}/`;
      await store.put(`${prefix}${results ? 'manifest' : 'failure'}.json`, Buffer.from('{}'));
      for (const [second, ok] of (results ?? []).entries())
        await store.put(`${prefix}verifications/2026010${second + 1}T000000000Z.json`, Buffer.from(`{"ok":${ok}}`));
    }
    const printed = vi.spyOn(console, 'log').mockImplementation(() => {});
    await Underpost.db.callback('dd-test', { list: true, field: 'id,state,verification' });
    expect(printed.mock.calls.at(-1)[0].split('\n')).toEqual([
      `${ids[4]}\tfailed\t-`,
      `${ids[3]}\tavailable\t-`,
      `${ids[2]}\tavailable\tfailed`,
      `${ids[1]}\tavailable\tpassed`,
      `${ids[0]}\tavailable\tpassed`,
    ]);
    await Underpost.db.callback('dd-test', { list: true, restorePoint: true, field: 'id' });
    expect(printed.mock.calls.at(-1)[0]).toBe(ids[1]);
    printed.mockRestore();
    // A release group records a backup that passed its last verification only.
    expect((await Underpost.db.restorePointOf('dd-test', ids[0]))?.verification).toBe('passed');
    for (const id of [ids[2], ids[3], ids[4], 'rel-x'])
      expect(await Underpost.db.restorePointOf('dd-test', id)).toBe(null);
    expect(await Underpost.db.restorePointOf('dd-other', ids[1])).toBe(null);
    await expect(Underpost.db.callback('dd-test', { list: true, field: 'name' })).rejects.toThrow('the fields are');
    await expect(Underpost.db.callback('', { list: true })).rejects.toThrow('or give --all');
    vi.unstubAllEnvs();
  });
});

describe('retention', () => {
  const writeAt = async (iso, status = 'available') => {
    const backupId = backupIdFactory(new Date(iso));
    const prefix = `underpost/backups/dd-test/dr/${backupId}/`;
    await store.put(`${prefix}parts/db/000001`, Buffer.from('p'));
    if (status === 'available') await store.put(`${prefix}manifest.json`, Buffer.from('{}'));
    if (status === 'failed') await store.put(`${prefix}failure.json`, Buffer.from('{}'));
    return backupId;
  };

  it('keeps the newest backups and young unfinished ones, and removes the rest manifest first', async () => {
    const now = Date.parse('2026-10-29T12:00:00Z');
    const kept = [await writeAt('2026-10-29T10:00:00Z'), await writeAt('2026-10-28T10:00:00Z')];
    const old = await writeAt('2026-09-01T10:00:00Z');
    const recentButBeyondKeep = await writeAt('2026-10-27T10:00:00Z');
    const failed = await writeAt('2026-10-27T09:00:00Z', 'failed');
    const writing = await writeAt('2026-10-29T11:59:00Z', 'incomplete');
    const protectedOld = await writeAt('2026-08-01T10:00:00Z');

    const dryRun = await pruneBackups({
      store,
      deployId: 'dd-test',
      profile: 'dr',
      keep: 2,
      maxAgeDays: 30,
      graceHours: 24,
      protect: new Set([protectedOld]),
      dryRun: true,
      now,
    });
    expect(dryRun.removed.map(({ backupId }) => backupId).sort()).toEqual([failed, old].sort());
    expect((await listBackups({ store, deployId: 'dd-test', profile: 'dr' })).length).toBe(7);

    await pruneBackups({
      store,
      deployId: 'dd-test',
      profile: 'dr',
      keep: 2,
      maxAgeDays: 30,
      graceHours: 24,
      protect: new Set([protectedOld]),
      now,
    });
    expect(
      (await listBackups({ store, deployId: 'dd-test', profile: 'dr' })).map(({ backupId }) => backupId).sort(),
    ).toEqual([...kept, recentButBeyondKeep, writing, protectedOld].sort());
  });
});

describe('backup metrics', () => {
  it('writes one textfile per outcome', async () => {
    const manifest = { totals: { bytes: 10, plainBytes: 30, parts: 2 }, durationMs: 4000 };
    expect(
      publishBackupMetrics({ deployId: 'dd-test', profile: 'dr', kind: 'export', manifest, directory: root }),
    ).toBe(true);
    expect(
      publishBackupMetrics({
        deployId: 'dd-test',
        profile: 'dr',
        kind: 'verify',
        report: { ok: false, durationMs: 1000 },
        directory: root,
      }),
    ).toBe(true);
    const exported = fs.readFileSync(nodePath.join(root, 'underpost_backup_dd_test_dr_export.prom'), 'utf8');
    expect(exported).toMatch(/underpost_backup_last_success_timestamp_seconds\{deploy_id="dd-test",profile="dr"\} \d+/);
    expect(exported).toContain('underpost_backup_last_bytes{deploy_id="dd-test",profile="dr"} 10');
    expect(fs.readFileSync(nodePath.join(root, 'underpost_backup_dd_test_dr_verify.prom'), 'utf8')).toContain(
      'underpost_backup_last_verification_ok{deploy_id="dd-test",profile="dr"} 0',
    );
  });

  it('removes each file of a deployment the backup job does not run, and nothing else', () => {
    for (const deployId of ['dd-core', 'dd-core-old', 'dd-retired'])
      publishBackupMetrics({ deployId, profile: 'dr', kind: 'failure', directory: root });
    const manifest = { totals: { bytes: 10, plainBytes: 30, parts: 2 }, durationMs: 4000 };
    publishBackupMetrics({ deployId: 'dd-retired', profile: 'dr', kind: 'export', manifest, directory: root });
    fs.writeFileSync(nodePath.join(root, 'vultr_bandwidth.prom'), 'vultr_bandwidth_used 1\n');
    const harness = shellHarness();
    try {
      expect(pruneBackupMetrics({ deployIds: ['dd-core'], directory: root })).toEqual(['dd-core-old', 'dd-retired']);
      expect(
        harness.calls.map((call) => /^rm -rf -- .*\/([^/']+\.prom)'?$/.exec(privilegedCommand(call))?.[1]).sort(),
      ).toEqual([
        'underpost_backup_dd_core_old_dr_failure.prom',
        'underpost_backup_dd_retired_dr_export.prom',
        'underpost_backup_dd_retired_dr_failure.prom',
      ]);
    } finally {
      harness.restore();
    }
  });

  it('runs no command when every file belongs to the backup job, or the host has no collector', () => {
    publishBackupMetrics({ deployId: 'dd-core', profile: 'dr', kind: 'failure', directory: root });
    const harness = shellHarness();
    try {
      expect(pruneBackupMetrics({ deployIds: ['dd-core'], directory: root })).toEqual([]);
      expect(pruneBackupMetrics({ deployIds: [], directory: nodePath.join(root, 'absent') })).toEqual([]);
      expect(harness.calls).toHaveLength(0);
    } finally {
      harness.restore();
    }
  });
});

describe('scheduled backup job', () => {
  const cwd = process.cwd();
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-backup-job-'));
    process.chdir(root);
    vi.spyOn(Underpost.host, 'read').mockReturnValue({});
    vi.spyOn(Underpost.ssh, 'fleetTarget').mockReturnValue({ node: 'control-a', host: '192.0.2.10', port: 22 });
  });

  afterEach(() => {
    process.chdir(cwd);
    vi.restoreAllMocks();
    fs.removeSync(root);
  });

  const argvOf = (runner) => runner.mock.calls.map(([request]) => request.args.argv.join(' '));

  it('sends each deployment export to the executor of the host, keeps going after one fails, then fails', async () => {
    const runner = vi.spyOn(Underpost.ssh, 'runRequest').mockImplementation(async ({ args }) => {
      if (args.argv.includes('dd-a')) throw new Error('unreachable');
    });
    await expect(BackUp.callback('dd-a, dd-b,')).rejects.toThrow('[backup] dd-a failed: unreachable');
    // No cluster flag: the deploy id selects the cluster on the control node.
    expect(argvOf(runner)).toEqual(['db dd-a --export --prune', 'db dd-b --export --prune']);
    // The control node of the node documents, never an ambient DEFAULT_SSH_HOST.
    expect(Underpost.ssh.fleetTarget).toHaveBeenCalledWith('control');
    expect(runner.mock.calls[0][0]).toMatchObject({ action: 'cli', remote: true, host: '192.0.2.10', port: 22 });
  });

  it('targets the one control node of the node documents, and refuses none or several', () => {
    Underpost.ssh.fleetTarget.mockRestore();
    const hub = '203.0.113.10';
    const peer = (id, managementHost) => ({ id, address: '10.0.0.2', managementHost, publicKey: `${id}Key=` });
    const write = (path, value) => fs.outputJsonSync(nodePath.join(root, 'engine-private/deploy', path), value);
    const topology = (peers) =>
      write('conf.wireguard.json', {
        [hub]: { interfaceName: 'wg0', listenPort: 51820, address: '10.0.0.1/24', publicKey: 'hubKey=', peers },
      });
    expect(() => Underpost.ssh.fleetTarget('control')).toThrow('the node documents name no control node');
    topology([peer('control-a', '198.51.100.2'), peer('control-b', '198.51.100.3')]);
    write('nodes/hub-node.json', { role: 'hub', hubHost: hub });
    write('nodes/control-a.json', { role: 'control', hubHost: hub, peerId: 'control-a' });
    expect(Underpost.ssh.fleetTarget('control')).toEqual({ node: 'control-a', host: '198.51.100.2', port: 22 });
    write('nodes/control-b.json', { role: 'control', hubHost: hub, peerId: 'control-b' });
    expect(() => Underpost.ssh.fleetTarget('control')).toThrow('the node documents name 2 control nodes');
  });

  it('refuses an id that is no deployment, and sends nothing', async () => {
    const runner = vi.spyOn(Underpost.ssh, 'runRequest').mockResolvedValue(undefined);
    await expect(BackUp.callback('dd')).rejects.toThrow('"dd" is no deploy id');
    expect(runner).not.toHaveBeenCalled();
  });

  it('plans each routed deployment that declares a database, also one of a further cluster, and says why it skips', () => {
    const write = (path, value) => fs.outputJsonSync(nodePath.join(root, 'engine-private', path), value);
    const conf = (id, route) => write(`conf/${id}/conf.server.json`, { 'www.example.com': { '/': route } });
    fs.outputFileSync(nodePath.join(root, 'engine-private/deploy/dd.routes'), 'dd-a,dd-static,dd-lab,dd-lost');
    write('deploy/conf.hypervisor.json', {
      clusters: { 'lxd-a': { type: 'lxd-k3s', fingerprint: '7a1c2a3b-0000-4111-8222-000011112222' } },
      hypervisors: { 'hv-a': { cluster: 'lxd-a', vmSubnet: '10.251.1.0/24' } },
      machines: { 'k3s-control': { hypervisor: 'hv-a', role: 'server', address: '10.251.1.10' } },
    });
    write('deploy/conf.cluster.json', {
      environments: { production: { profile: 'legacy', clusters: { 'lxd-a': { deployIds: ['dd-lab'] } } } },
    });
    conf('dd-a', { db: { provider: 'mongoose', name: 'a' } });
    conf('dd-static', { runtime: 'static' });
    conf('dd-lab', { db: { provider: 'mariadb', name: 'lab' } });
    expect(Underpost.namespace.deployments()).not.toContain('dd-lab');
    const reason = 'its server configuration declares no database';
    expect(backupPlan()).toEqual([
      { deployId: 'dd-a', skipped: '' },
      { deployId: 'dd-static', skipped: reason },
      { deployId: 'dd-lab', skipped: '' },
      { deployId: 'dd-lost', skipped: '' },
    ]);
    expect(Underpost.cron.getRelatedDeployIdList('backup')).toBe('dd-a,dd-lab,dd-lost');
  });
});
