/**
 * The body of an executor request: the bytes after the request line. The signed arguments declare each part of the
 * body by size and SHA-256; the executor writes each part to a new file of a root-owned directory, checks both, and
 * refuses a body that is late, short, long or different.
 * @module packages/underpost-cli/src/server/auth/request-body.js
 * @namespace RequestBody
 */

import crypto from 'node:crypto';
import fs from 'node:fs';

const refusal = (message) => Object.assign(new Error(`[request-body] ${message}`), { expected: true, code: 3 });

/**
 * A directory of `uid` with mode 0700 that is no symlink; made when absent.
 * @param {string} dir
 * @param {number} uid
 * @returns {string}
 * @memberof RequestBody
 */
const ownedDirectory = (dir, uid) => {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0)
    throw refusal(`${dir} is no directory of uid ${uid} with mode 0700`);
  return dir;
};

/**
 * The chunks of `body` while the deadline holds; a stalled or slow transfer is refused.
 * @param {AsyncIterable<Buffer>|Iterable<Buffer>} body
 * @param {number} deadlineMs
 * @param {string} label - What the body carries, for the refusal.
 * @memberof RequestBody
 */
async function* chunksWithin(body, deadlineMs, label) {
  const iterator = body[Symbol.asyncIterator]?.() ?? body[Symbol.iterator]();
  const end = Date.now() + deadlineMs;
  let timer;
  try {
    while (true) {
      const late = new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(refusal(`${label} did not arrive in ${deadlineMs} ms`)),
          Math.max(0, end - Date.now()),
        );
      });
      const step = await Promise.race([iterator.next(), late]);
      clearTimeout(timer);
      if (step.done) return;
      yield step.value;
    }
  } finally {
    clearTimeout(timer);
    await iterator.return?.();
  }
}

/**
 * The whole of a small body, whose SHA-256 the signed arguments name.
 * @param {{body: AsyncIterable<Buffer>|Iterable<Buffer>, sha256: string, limit: number, label: string,
 *   deadlineMs?: number}} params - `limit`: the most bytes; `label`: what the body carries, for the refusal.
 * @returns {Promise<Buffer>}
 * @memberof RequestBody
 */
const readBody = async ({ body, sha256, limit, label, deadlineMs = 30 * 1000 }) => {
  const chunks = [];
  let size = 0;
  for await (const chunk of chunksWithin(body, deadlineMs, label)) {
    size += chunk.length;
    if (size > limit) throw refusal(`${label} is longer than ${limit} bytes`);
    chunks.push(chunk);
  }
  const data = Buffer.concat(chunks);
  if (crypto.createHash('sha256').update(data).digest('hex') !== sha256)
    throw refusal(`the body is not ${label} of the request`);
  return data;
};

/**
 * Writes the parts of a body in order, each to a new file (exclusive create, no symlink followed), and checks the
 * size and SHA-256 of each. A byte after the last part is refused. On a refusal the caller removes the files.
 * @param {{body: AsyncIterable<Buffer>|Iterable<Buffer>, parts: Array<{file: string, size: number, sha256: string,
 *   label: string}>, deadlineMs: number}} params
 * @returns {Promise<void>}
 * @memberof RequestBody
 */
const receiveParts = async ({ body, parts, deadlineMs }) => {
  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;
  const label = parts.map((part) => part.label).join(' and ');
  let index = 0;
  let fd = null;
  let hash = null;
  let bytes = 0;
  const open = () => {
    fd = fs.openSync(parts[index].file, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
    hash = crypto.createHash('sha256');
    bytes = 0;
  };
  const close = () => {
    const part = parts[index];
    fs.closeSync(fd);
    fd = null;
    const held = hash.digest('hex');
    if (held !== part.sha256) throw refusal(`${part.label} has sha256 ${held}, not ${part.sha256}`);
    index += 1;
  };
  try {
    if (parts.length) open();
    for await (const received of chunksWithin(body, deadlineMs, label)) {
      let chunk = received;
      while (chunk.length) {
        if (index >= parts.length)
          throw refusal(`${parts.at(-1)?.label ?? 'the body'} is longer than ${parts.at(-1)?.size ?? 0} bytes`);
        const take = Math.min(chunk.length, parts[index].size - bytes);
        const piece = chunk.subarray(0, take);
        hash.update(piece);
        for (let offset = 0; offset < piece.length;) offset += fs.writeSync(fd, piece, offset);
        bytes += take;
        chunk = chunk.subarray(take);
        if (bytes === parts[index].size) {
          close();
          if (index < parts.length) open();
        }
      }
    }
    if (index < parts.length) throw refusal(`${parts[index].label} is ${bytes} bytes, not ${parts[index].size}`);
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
};

/**
 * Whether a file system holds `bytes` and a reserve; refuses before a write.
 * @param {{dir: string, bytes: number, reserve: number, label: string, statfs?: Function}} params
 * @memberof RequestBody
 */
const requireFreeSpace = ({ dir, bytes, reserve, label, statfs = fs.statfsSync }) => {
  const { bavail, bsize, ffree } = statfs(dir);
  if (bavail * bsize < bytes + reserve)
    throw refusal(`${dir} has ${bavail * bsize} bytes free: ${label} needs ${bytes} and a reserve of ${reserve}`);
  if (ffree !== undefined && ffree < 1024) throw refusal(`${dir} has ${ffree} free inodes: ${label} needs 1024`);
};

export { ownedDirectory, readBody, receiveParts, requireFreeSpace };
