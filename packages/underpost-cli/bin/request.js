#! /usr/bin/env node
// Asks the control node to plan one private release: the only request a CD workflow sends. The log of a runner is
// public, so it prints the result, the request id and the release id, never a word the host or ssh wrote.
// It imports no package, so a runner starts it from a checkout without an install:
//   node packages/underpost-cli/bin/request.js --host <host> --port <port> --user <user> --key <file> \
//     --known-hosts <file> --deploy-id <dd-id> --branch <release channel>

import { parseArgs } from 'node:util';
import { argumentDigestOf } from '../src/server/auth/executor-actions.js';
import { sendRequest } from '../src/server/auth/request-client.js';

const { values } = parseArgs({
  options: Object.fromEntries(
    ['host', 'port', 'user', 'key', 'known-hosts', 'deploy-id', 'branch'].map((name) => [name, { type: 'string' }]),
  ),
  strict: true,
});
const missing = ['host', 'user', 'key', 'known-hosts', 'deploy-id', 'branch'].filter((name) => !values[name]);
if (missing.length) {
  console.error(`request: ${missing.map((name) => `--${name}`).join(', ')} required`);
  process.exit(2);
}

const args = {
  stage: 'plan',
  releaseId: '',
  deployId: values['deploy-id'],
  environment: 'production',
  workloadNodes: [],
  branch: values.branch,
  approvalDigest: '',
  signature: '',
  buildNode: 'auto',
};
const connection = {
  host: values.host,
  port: Number(values.port || 22),
  user: values.user,
  keyPath: values.key,
  knownHosts: values['known-hosts'],
};
const failure = (detail) => {
  console.error(
    `::error::The control node made no release plan of ${args.deployId} (${detail}). Its journal holds the reason.`,
  );
  process.exitCode = 1;
};
try {
  const { ok, code, stdout, requestId } = await sendRequest({
    connection,
    action: 'private-release',
    args: { ...args, argumentDigest: argumentDigestOf(args) },
  });
  const releaseId = /\brel-\d{8}T\d{9}Z-[0-9a-f]{6}\b/.exec(stdout)?.[0];
  if (ok && releaseId)
    console.log(
      `Planned ${releaseId} of ${args.deployId} (request ${requestId}). It waits for the approval of the operator.`,
    );
  else failure(`exit ${code}, request ${requestId}`);
} catch {
  // The message of the client names the host and the account.
  failure('the request was refused or did not reach it');
}
