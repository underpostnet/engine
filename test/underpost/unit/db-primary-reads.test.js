import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Underpost from '../../../packages/underpost-cli/src/index.js';
import { MongoBootstrap } from '../../../packages/underpost-cli/src/server/storage/mongo-bootstrap.js';

describe('the MongoDB reads a product runs through underpost db', () => {
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-db-reads-'));
    vi.spyOn(Underpost.db, 'databasePlan').mockReturnValue([
      { provider: 'mongoose', user: 'admin', password: 'secret' },
    ]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('holds a forward to the primary and writes its endpoint, never the credentials, until it ends', async () => {
    const primary = vi.spyOn(MongoBootstrap, 'getPrimaryPodName').mockReturnValue('mongodb-1');
    let end;
    const close = vi.fn(() => end());
    vi.spyOn(Underpost.kubectl, 'portForward').mockResolvedValue({
      localPort: 40123,
      close,
      ended: new Promise((resolve) => (end = resolve)),
    });
    const endpointFile = nodePath.join(dir, 'endpoint.json');
    const held = Underpost.db.holdPrimaryForward('dd-x', { endpointFile, hosts: 'h', paths: '/' });
    await vi.waitFor(() => expect(fs.existsSync(endpointFile)).toBe(true));
    expect(JSON.parse(fs.readFileSync(endpointFile, 'utf8'))).toEqual({ host: '127.0.0.1:40123' });
    expect(fs.statSync(endpointFile).mode & 0o777).toBe(0o600);
    expect(primary).toHaveBeenCalledWith(
      expect.objectContaining({ podName: 'mongodb-0', username: 'admin', password: 'secret' }),
    );
    const listeners = process.listeners('SIGTERM');
    listeners.at(-1)();
    await held;
    expect(close).toHaveBeenCalledOnce();
    expect(fs.existsSync(endpointFile)).toBe(false);
    expect(process.listeners('SIGTERM')).toHaveLength(listeners.length - 1);
  });

  it('fails when no primary answers, and when it is not asked for one deployment', async () => {
    vi.spyOn(MongoBootstrap, 'getPrimaryPodName').mockReturnValue('');
    const endpointFile = nodePath.join(dir, 'endpoint.json');
    await expect(Underpost.db.holdPrimaryForward('dd-x', { endpointFile })).rejects.toThrow(
      /^No MongoDB primary answers in namespace /,
    );
    await expect(Underpost.db.holdPrimaryForward('dd-x,dd-y', { endpointFile })).rejects.toThrow(
      'This db operation acts on one deployment',
    );
    await expect(Underpost.db.holdPrimaryForward('dd-x', {})).rejects.toThrow('needs --endpoint-file');
    expect(fs.existsSync(endpointFile)).toBe(false);
  });

  it('captures the identity, the dbHash and the archive of one database, and removes its client pod', async () => {
    const remove = vi.fn();
    vi.spyOn(Underpost.db, 'openMongoClient').mockResolvedValue({
      pod: { remove },
      hosts: ['mongodb-0.mongodb-service:27017'],
      image: 'mongo:8',
      principal: () => 0,
    });
    vi.spyOn(Underpost.db, 'mongoReplicaSetId').mockReturnValue('a'.repeat(24));
    vi.spyOn(Underpost.db, 'mongoDbHash').mockReturnValue('b'.repeat(32));
    vi.spyOn(Underpost.db, 'mongoDumpSource').mockReturnValue(Readable.from([Buffer.from('archive')]));
    const result = await Underpost.db.snapshot('dd-x', { snapshot: 'cyberia-release', outPath: dir });
    expect(result).toEqual({
      database: 'cyberia-release',
      replicaSetId: 'a'.repeat(24),
      members: ['mongodb-0.mongodb-service:27017'],
      clientImage: 'mongo:8',
      dbHash: 'b'.repeat(32),
      archive: nodePath.join(dir, 'cyberia-release.mongodump.gz'),
    });
    expect(fs.readFileSync(result.archive, 'utf8')).toBe('archive');
    expect(remove).toHaveBeenCalledOnce();
    await expect(Underpost.db.snapshot('dd-x', { snapshot: 'cyberia-release' })).rejects.toThrow('needs --out-path');
  });
});
