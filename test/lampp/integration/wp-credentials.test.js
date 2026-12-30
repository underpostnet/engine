'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import nodePath from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { WpService } from '../../../src/projects/lampp/runtime/wp.js';
import {
  cleanStaleOptionFiles,
  optionRoot,
  withClientOptionFile,
  writerPrefix,
} from '../../../src/projects/lampp/runtime/mysql-option-file.js';

const MODULE = new URL('../../../src/projects/lampp/runtime/mysql-option-file.js', import.meta.url).href;

const PASSWORD = 'p"q\\ #x $(id)';

// Stub programs record what they receive: their arguments, the option file and its modes, and their input.
describe('WordPress credentials never reach a process argument', () => {
  let scratch, out;
  const optionDirectories = () => fs.readdirSync(optionRoot()).filter((name) => name.startsWith('underpost-mysql-'));
  const stub = (body) => {
    const path = nodePath.join(scratch, `stub-${Math.random().toString(36).slice(2)}`);
    fs.writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return path;
  };

  beforeEach(() => {
    scratch = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-wp-')));
    out = nodePath.join(scratch, 'out');
    process.env.STUB_OUT = out;
  });

  afterEach(() => {
    delete process.env.STUB_OUT;
    fs.removeSync(scratch);
  });

  const client = (exit = 0) =>
    stub(
      'file="${1#--defaults-extra-file=}"\n' +
        '{ printf "ARGS:%s\\n" "$*"; printf "MODE:%s %s\\n" "$(stat -c %a "$file")" "$(stat -c %a "$(dirname "$file")")"; cat "$file"; } >> "$STUB_OUT"\n' +
        `exit ${exit}`,
    );

  it('creates the database with the credentials in a private option file, removed after', () => {
    const before = optionDirectories();
    WpService.createDatabase({ host: 'db', name: 'we`ird', user: 'wp', password: PASSWORD }, client());
    const record = fs.readFileSync(out, 'utf8');
    const args = record.split('\n').filter((line) => line.startsWith('ARGS:'));
    expect(args).to.have.length(2);
    expect(args[0]).to.match(
      new RegExp(
        `^ARGS:--defaults-extra-file=\\S+/${writerPrefix()}\\w{6}/client\\.cnf -e DROP DATABASE IF EXISTS \`we\`\`ird\`$`,
      ),
    );
    expect(args[1]).to.include('-e CREATE DATABASE `we``ird` CHARACTER SET utf8mb4');
    for (const line of args) expect(line).to.not.include('p"q');
    expect(record).to.include('MODE:600 700');
    expect(record).to.include(`password="p"q\\\\ #x $(id)"`);
    expect(optionDirectories()).to.deep.equal(before);
  });

  it('removes the option file when the client fails', () => {
    const before = optionDirectories();
    expect(() =>
      WpService.createDatabase({ host: 'db', name: 'site', user: 'wp', password: PASSWORD }, client(1)),
    ).to.throw();
    expect(optionDirectories()).to.deep.equal(before);
  });

  it('gives WP-CLI the admin password on its input, not as an argument', () => {
    const wp = stub('{ printf "ARGS:%s\\n" "$*"; printf "STDIN:"; cat; } >> "$STUB_OUT"');
    WpService.coreInstall(
      {
        siteRoot: '/srv/site',
        siteUrl: 'https://example.test',
        siteTitle: 'A "title"',
        adminUser: 'admin',
        adminPassword: PASSWORD,
        adminEmail: 'admin@example.test',
      },
      wp,
    );
    const record = fs.readFileSync(out, 'utf8');
    expect(record).to.include('--prompt=admin_password').and.include('--title=A "title"');
    expect(record.split('STDIN:')[0]).to.not.include('p"q');
    expect(record.split('STDIN:')[1]).to.equal(`${PASSWORD}\n`);
  });

  it('gives two concurrent steps two private files, and removes both, also when the client cannot start', () => {
    const before = optionDirectories();
    const credentials = { host: 'db', user: 'wp', password: PASSWORD };
    withClientOptionFile(credentials, (outer) =>
      withClientOptionFile(credentials, (inner) => {
        expect(nodePath.dirname(outer)).to.not.equal(nodePath.dirname(inner));
        for (const file of [outer, inner]) expect(fs.statSync(file).mode & 0o777).to.equal(0o600);
      }),
    );
    expect(() =>
      WpService.createDatabase(
        { host: 'db', name: 'site', user: 'wp', password: PASSWORD },
        nodePath.join(scratch, 'none'),
      ),
    ).to.throw();
    expect(optionDirectories()).to.deep.equal(before);
  });

  it('removes the file a SIGKILL left or a reused pid hides, never the file of a running process', async () => {
    const root = optionRoot();
    const ready = nodePath.join(scratch, 'ready');
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { withClientOptionFile } = await import(${JSON.stringify(MODULE)});` +
          `const fs = await import('node:fs');` +
          `withClientOptionFile({ host: 'db', user: 'wp', password: 'x' }, (file) => {` +
          `fs.writeFileSync(${JSON.stringify(ready)}, file);` +
          `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000); });`,
      ],
      { stdio: 'ignore' },
    );
    for (let wait = 0; !fs.existsSync(ready) && wait < 200; wait++) await new Promise((done) => setTimeout(done, 50));
    const left = nodePath.dirname(fs.readFileSync(ready, 'utf8'));
    child.kill('SIGKILL');
    await new Promise((done) => child.once('exit', done));
    expect(fs.existsSync(left)).to.equal(true);

    const live = fs.mkdtempSync(nodePath.join(root, writerPrefix()));
    const extra = fs.mkdtempSync(nodePath.join(root, writerPrefix(child.pid)));
    fs.writeFileSync(nodePath.join(extra, 'other'), '');
    // This process runs, but the name records another start time: the pid was reused, the writer is gone.
    const [, start, boot] = /^underpost-mysql-\d+-(\d+)-([0-9a-f]+)-$/.exec(writerPrefix());
    const reused = fs.mkdtempSync(nodePath.join(root, `underpost-mysql-${process.pid}-${Number(start) + 1}-${boot}-`));
    fs.writeFileSync(nodePath.join(reused, 'client.cnf'), '');
    try {
      expect(cleanStaleOptionFiles({ root })).to.not.include(left);
      expect(cleanStaleOptionFiles({ root, maxAgeMs: 0 }).sort()).to.deep.equal([left, reused].sort());
      expect(fs.existsSync(left)).to.equal(false);
      expect(fs.existsSync(reused)).to.equal(false);
      expect(fs.existsSync(live)).to.equal(true);
      expect(fs.existsSync(extra)).to.equal(true);
    } finally {
      fs.removeSync(live);
      fs.removeSync(extra);
      fs.removeSync(reused);
    }
  }, 30000);
});
