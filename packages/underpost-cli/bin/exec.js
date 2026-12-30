#! /usr/bin/env node
// The root-owned executor of a node (packages/underpost-cli/src/cli/executor.js): one request on stdin.

import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';

const engineRoot = nodePath.resolve(nodePath.dirname(fileURLToPath(import.meta.url)), '../../..');
process.chdir(engineRoot);
const { runExecutor } = await import('../src/cli/executor.js');

// The request line; the bytes after it stay in stdin, the body of an image-import request.
const readLine = (stream, limit = 1024 * 1024) =>
  new Promise((resolve, reject) => {
    let input = Buffer.alloc(0);
    const done = (rest) => {
      stream.off('readable', onReadable);
      stream.off('end', onEnd);
      stream.off('error', reject);
      if (rest?.length) stream.unshift(rest);
      resolve(input.toString('utf8'));
    };
    const onReadable = () => {
      for (let chunk = stream.read(); chunk !== null; chunk = stream.read()) {
        const end = chunk.indexOf(0x0a);
        input = Buffer.concat([input, end < 0 ? chunk : chunk.subarray(0, end + 1)]);
        if (end >= 0) return done(chunk.subarray(end + 1));
        if (input.length > limit) return done();
      }
    };
    const onEnd = () => done();
    stream.on('readable', onReadable);
    stream.on('end', onEnd);
    stream.on('error', reject);
  });

const input = await readLine(process.stdin);
process.exitCode = await runExecutor({ input, engineRoot, body: process.stdin });
