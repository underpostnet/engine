#! /usr/bin/env node
// Sends one signed request to the executor of a node (packages/underpost-cli/src/server/auth/request-client.js).
// It imports no package, so a CI runner runs it from a checkout without an install:
//   node packages/underpost-cli/bin/request.js --host <host> --port <port> --user <user> --key <file> \
//     --known-hosts <file> --action <action> --args '<json>'

import { parseArgs } from 'node:util';
import { sendRequest } from '../src/server/auth/request-client.js';

const { values } = parseArgs({
  options: {
    host: { type: 'string' },
    port: { type: 'string', default: '22' },
    user: { type: 'string' },
    key: { type: 'string' },
    'known-hosts': { type: 'string' },
    action: { type: 'string' },
    args: { type: 'string', default: '{}' },
  },
  strict: true,
});
for (const name of ['host', 'user', 'key', 'known-hosts', 'action'])
  if (!values[name]) {
    console.error(`request: --${name} is required`);
    process.exit(2);
  }
try {
  const result = await sendRequest({
    connection: {
      host: values.host,
      port: Number(values.port),
      user: values.user,
      keyPath: values.key,
      knownHosts: values['known-hosts'],
    },
    action: values.action,
    args: JSON.parse(values.args),
    stream: true,
  });
  process.exitCode = result.code;
} catch (error) {
  console.error(error.message);
  process.exitCode = error.expected ? 3 : 1;
}
