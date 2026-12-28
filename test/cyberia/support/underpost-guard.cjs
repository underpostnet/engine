#!/usr/bin/env node
// A stand-in of the underpost executable for a Cyberia CLI test: it answers each `auth guard` decision with
// `GUARD_EXIT` (0 by default) and appends its command line to `GUARD_LOG` when set. Every other command runs the CLI
// of this checkout.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'guard') {
  if (process.env.GUARD_LOG) fs.appendFileSync(process.env.GUARD_LOG, `${JSON.stringify(args)}\n`);
  process.exit(Number(process.env.GUARD_EXIT ?? 0));
}
const cli = path.resolve(__dirname, '../../../packages/underpost-cli/bin/index.js');
process.exit(spawnSync(process.execPath, [cli, ...args], { stdio: 'inherit' }).status ?? 1);
