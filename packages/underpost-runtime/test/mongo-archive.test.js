import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { describe, it } from 'vitest';
import { expect } from 'chai';
import { MONGO_ARCHIVE_MAGIC, inspectMongoArchive, mongoArchiveTap } from '../src/mongo-archive.js';

/** A BSON document of string, boolean and int32 fields, encoded by hand: the test needs no codec. */
const bsonDocument = (fields) => {
  const elements = Object.entries(fields).map(([key, value]) => {
    const name = Buffer.from(`${key}\0`);
    if (typeof value === 'string') {
      const text = Buffer.from(`${value}\0`);
      const size = Buffer.alloc(4);
      size.writeInt32LE(text.length);
      return Buffer.concat([Buffer.from([0x02]), name, size, text]);
    }
    if (typeof value === 'boolean') return Buffer.concat([Buffer.from([0x08]), name, Buffer.from([value ? 1 : 0])]);
    const number = Buffer.alloc(4);
    number.writeInt32LE(value);
    return Buffer.concat([Buffer.from([0x10]), name, number]);
  });
  const body = Buffer.concat([...elements, Buffer.from([0])]);
  const size = Buffer.alloc(4);
  size.writeInt32LE(body.length + 4);
  return Buffer.concat([size, body]);
};

const TERMINATOR = Buffer.from([0xff, 0xff, 0xff, 0xff]);

/** One collection `app.items` with two documents and the `_id_` index. */
const archive = () => {
  const magic = Buffer.alloc(4);
  magic.writeUInt32LE(MONGO_ARCHIVE_MAGIC);
  const metadata = JSON.stringify({ indexes: [{ v: 2, key: { _id: 1 }, name: '_id_' }] });
  return Buffer.concat([
    magic,
    bsonDocument({ tool_version: '100.9.4', server_version: '8.0.0' }),
    bsonDocument({ db: 'app', collection: 'items', metadata, type: 'collection' }),
    TERMINATOR,
    bsonDocument({ db: 'app', collection: 'items', EOF: false }),
    bsonDocument({ _id: 1 }),
    bsonDocument({ _id: 2 }),
    TERMINATOR,
    bsonDocument({ db: 'app', collection: 'items', EOF: true }),
    TERMINATOR,
  ]);
};

const INVENTORY = {
  toolVersion: '100.9.4',
  serverVersion: '8.0.0',
  namespaces: { 'app.items': { documents: 2, indexes: 1, kind: 'collection' } },
};

const provider = await import('bson').then(
  () => true,
  () => false,
);

describe('mongo-archive', () => {
  it('refuses an empty stream and a stream that is not an archive, before it loads a codec', async () => {
    for (const [bytes, message] of [
      [Buffer.alloc(0), 'it is empty'],
      [Buffer.from('not an archive'), 'is not a mongodump archive'],
    ]) {
      const error = await inspectMongoArchive(Readable.from([bytes])).catch((caught) => caught);
      expect(error.message).to.include(message);
    }
  });

  it.runIf(provider)('inventories a plain and a gzip archive, in one chunk or byte by byte', async () => {
    const bytes = archive();
    expect(await inspectMongoArchive(Readable.from([bytes]))).to.deep.equal(INVENTORY);
    expect(await inspectMongoArchive(Readable.from([zlib.gzipSync(bytes)]))).to.deep.equal(INVENTORY);
    const tap = mongoArchiveTap();
    for (const byte of bytes) tap.write(Buffer.from([byte]));
    expect(await tap.end()).to.deep.equal(INVENTORY);
  });

  it.skipIf(provider)('names the data services provider when bson is absent', async () => {
    const error = await inspectMongoArchive(Readable.from([archive()])).catch((caught) => caught);
    expect(error.message).to.include('npm install mongoose bson');
    expect(error).to.include({ code: 'ERR_UNDERPOST_PROVIDER', expected: true });
  });
});
