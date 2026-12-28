#!/usr/bin/env node
// A stand-in of the underpost executable for `db <deploy-id> --forward-primary`: it publishes the endpoint of the
// test MongoDB (`FORWARD_HOST`) and holds it until the caller ends it, writing `forward` and `close` lines to
// `FORWARD_LOG`. Every other command runs the CLI of this checkout.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const args = process.argv.slice(2);
if (!args.includes('--forward-primary')) {
  const cli = path.resolve(__dirname, '../../../packages/underpost-cli/bin/index.js');
  process.exit(spawnSync(process.execPath, [cli, ...args], { stdio: 'inherit' }).status ?? 1);
}
const log = (line) => fs.appendFileSync(process.env.FORWARD_LOG, `${line}\n`);
const end = () => {
  log('close');
  process.exit(0);
};
process.on('SIGTERM', end);
process.on('SIGINT', end);
log('forward');
fs.writeFileSync(args[args.indexOf('--endpoint-file') + 1], JSON.stringify({ host: process.env.FORWARD_HOST }));
setInterval(() => {}, 1000);
