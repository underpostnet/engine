#!/usr/bin/env node
import { runBuilderCli } from '../src/cli.js';

process.exitCode = await runBuilderCli(process.argv.slice(2));
