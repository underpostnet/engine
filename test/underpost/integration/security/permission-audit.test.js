'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import { execFileSync } from 'node:child_process';
import nodePath from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { acquireHostLock, hostLockName } from '../../../../packages/underpost-cli/src/server/runtime/host-lock.js';
import {
  auditPermissions,
  classifyFile,
  pendingRepairs,
  repairPermissions,
  rollbackPermissions,
} from '../../../../packages/underpost-cli/src/server/security/permission-audit.js';

const MODULE = new URL('../../../../packages/underpost-cli/src/server/security/permission-audit.js', import.meta.url).pathname;

const KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nfixture-key-material\n-----END OPENSSH PRIVATE KEY-----\n';
const CERTIFICATE = '-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----\n';
const USER = os.userInfo().username;
/** A user that is not root: a repair by this uid changes only the paths it owns. */
const OPERATOR_UID = 1000;

/** Whether this file system takes POSIX ACLs. */
const aclSupported = (dir) => {
  try {
    execFileSync('setfacl', ['-m', `u:${USER}:r`, dir], { stdio: 'ignore' });
    execFileSync('setfacl', ['-b', dir], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

/** The message of a rejected promise, or '' when it resolves. */
const rejection = async (promise) => {
  try {
    await promise;
    return '';
  } catch (error) {
    return error.message;
  }
};

// Real files in a scratch tree, real getfacl and setfacl on them only.
describe('permission audit', () => {
  let scratch, root, lockDirectory, backups;

  /** Writes one file with a mode. */
  const file = (path, content, mode) => {
    const target = nodePath.join(root, path);
    fs.outputFileSync(target, content);
    fs.chmodSync(target, mode);
    return target;
  };
  const modeOf = (path) => (fs.statSync(path).mode & 0o7777).toString(8).padStart(4, '0');
  const snapshot = () => execFileSync('getfacl', ['-R', '-p', '--absolute-names', root], { encoding: 'utf8' });
  const repair = (audit, options = {}) =>
    repairPermissions({ audit, backupDirectory: nodePath.join(backups, `${Date.now()}`), lockDirectory, ...options });

  beforeEach(() => {
    scratch = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-permissions-')));
    root = nodePath.join(scratch, 'private');
    lockDirectory = nodePath.join(scratch, 'locks');
    backups = nodePath.join(scratch, 'backups');
    fs.mkdirpSync(root);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.removeSync(scratch);
  });

  /** The audit as a repair by OPERATOR_UID sees it: that user owns every path but the ones named. */
  const asOperator = (audit, foreign) => {
    vi.spyOn(process, 'getuid').mockReturnValue(OPERATOR_UID);
    return {
      ...audit,
      entries: audit.entries.map((entry) => ({
        ...entry,
        owner: foreign[entry.path] ?? `${OPERATOR_UID}:${OPERATOR_UID}`,
      })),
    };
  };

  it('classifies a file by its content first, then by its name', () => {
    expect(classifyFile(file('notes.txt', KEY, 0o644))).to.equal('private-key');
    expect(classifyFile(file('identity', 'AGE-SECRET-KEY-1FIXTURE\n', 0o644))).to.equal('age-identity');
    expect(classifyFile(file('creds.enc.yaml', 'data: ENC[AES256_GCM,data:x]\nsops:\n  mac: y\n', 0o644))).to.equal(
      'encrypted-secret',
    );
    expect(classifyFile(file('server.crt', CERTIFICATE, 0o644))).to.equal('certificate');
    expect(classifyFile(file('id_rsa.pub', 'ssh-ed25519 AAAAC3 fixture\n', 0o644))).to.equal('public-key');
    expect(classifyFile(file('.env.production', 'TOKEN=x\n', 0o644))).to.equal('env-file');
    expect(classifyFile(file('.env.example', 'TOKEN=changeme\n', 0o644))).to.equal('file');
    expect(classifyFile(file('mongodb-password', 'x\n', 0o644))).to.equal('credential');
    expect(classifyFile(file('id_rsa', 'not a key yet\n', 0o644))).to.equal('credential');
    expect(classifyFile(file('README.md', '# A\n', 0o644))).to.equal('file');
    expect(classifyFile(file('token-rotation-plan.md', '# Plan\n', 0o644))).to.equal('file');
    expect(classifyFile(file('run.sh', '#!/bin/sh\n', 0o755))).to.equal('executable');
    expect(classifyFile(file('tool', '\x7fELF fixture', 0o755))).to.equal('executable');
  });

  it('classifies a URL that carries a token or a password, and not one that names a user only', () => {
    const remote = (url) => `[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`;
    expect(classifyFile(file('a/config', remote('https://ghp_fixture@github.com/o/r.git'), 0o644))).to.equal(
      'embedded-credential',
    );
    expect(classifyFile(file('b/config', remote('https://user:secret@example.com/r.git'), 0o644))).to.equal(
      'embedded-credential',
    );
    expect(classifyFile(file('c/config', remote('ssh://git@github.com/o/r.git'), 0o644))).to.equal('file');
    expect(classifyFile(file('d/config', remote('https://github.com/o/r.git'), 0o644))).to.equal('file');
  });

  it('proposes the class policy: only removals, secrets and their directories owner-only, the group reads the rest', () => {
    file('deploy/id_rsa', KEY, 0o2775);
    file('deploy/server.crt', CERTIFICATE, 0o644);
    file('conf/conf.json', '{}', 0o664);
    file('conf/strict.json', '{}', 0o600);
    file('bin/run.sh', '#!/bin/sh\n', 0o2775);
    file('bin/data.txt', 'data\n', 0o775);
    fs.chmodSync(nodePath.join(root, 'deploy'), 0o2775);
    fs.chmodSync(nodePath.join(root, 'conf'), 0o2775);
    const audit = auditPermissions({ roots: [root] });
    expect(
      Object.fromEntries(
        audit.entries.map(({ path, kind, mode, proposed }) => [
          nodePath.relative(root, path),
          `${kind} ${mode}→${proposed}`,
        ]),
      ),
    ).to.include({
      deploy: 'secret-directory 2775→0700',
      'deploy/id_rsa': 'private-key 2775→0600',
      'deploy/server.crt': 'certificate 0644→0640',
      conf: 'directory 2775→0750',
      'conf/conf.json': 'file 0664→0640',
      'conf/strict.json': 'file 0600→0600',
      'bin/run.sh': 'executable 2775→0750',
      'bin/data.txt': 'file 0775→0640',
    });
    expect(audit.exposedSecrets).to.deep.equal([nodePath.join(root, 'deploy'), nodePath.join(root, 'deploy/id_rsa')]);
  });

  it('keeps the Git data of a private tree owner-only: it holds every committed secret', () => {
    file('.git/objects/ab/cdef', 'compressed', 0o444);
    file('.git/hooks/pre-commit', '#!/bin/sh\n', 0o775);
    const byPath = Object.fromEntries(
      auditPermissions({ roots: [root] }).entries.map(({ path, kind, proposed }) => [
        nodePath.relative(root, path),
        `${kind} ${proposed}`,
      ]),
    );
    expect(byPath).to.include({
      '.git': 'secret-directory 0700',
      '.git/objects/ab': 'secret-directory 0700',
      '.git/objects/ab/cdef': 'repository-file 0400',
      '.git/hooks/pre-commit': 'repository-file 0700',
    });
  });

  it('reports a link that leaves the tree, and never follows one', () => {
    const outside = nodePath.join(scratch, 'outside');
    fs.outputFileSync(nodePath.join(outside, 'secret.key'), KEY);
    fs.symlinkSync(outside, nodePath.join(root, 'escape'));
    const audit = auditPermissions({ roots: [root] });
    expect(audit.entries.map(({ path }) => path)).to.not.include(nodePath.join(outside, 'secret.key'));
    expect(audit.entries.find(({ kind }) => kind === 'symlink')).to.include({
      target: outside,
      finding: 'points outside the audited tree',
    });
  });

  it('changes nothing in a plan, and records the backup and the transaction before it applies', async () => {
    const key = file('deploy/id_rsa', KEY, 0o664);
    const conf = file('conf/conf.json', '{}', 0o2775);
    const audit = auditPermissions({ roots: [root] });
    expect(modeOf(key)).to.equal('0664');
    const backupDirectory = nodePath.join(backups, 'first');
    const result = await repair(audit, { backupDirectory });
    expect([modeOf(key), modeOf(conf)]).to.deep.equal(['0600', '0640']);
    expect(fs.statSync(backupDirectory).mode & 0o777).to.equal(0o700);
    expect(fs.statSync(result.backup).mode & 0o777).to.equal(0o600);
    expect(fs.readFileSync(result.backup, 'utf8')).to.include(`# file: ${key}`).and.not.include('fixture-key-material');
    expect(fs.readJsonSync(result.report)).to.include({ state: 'applied', changed: audit.findings, findingsAfter: 0 });
    expect(result.rollback).to.equal(`setfacl -P --restore=${result.backup}`);
    expect(result.verification.findings).to.equal(0);
    expect(await rejection(repair(audit, { backupDirectory }))).to.include('exists: name a new directory');
  });

  it('rolls back every owner, mode, flag and ACL entry it changed, and again with the same result', async ({
    skip,
  }) => {
    if (!aclSupported(root)) return skip();
    fs.chmodSync(root, 0o2775);
    const key = file('deploy/id_rsa', KEY, 0o664);
    file('conf/conf.json', '{}', 0o2775);
    file('.env.production', 'TOKEN=x\n', 0o644);
    fs.chmodSync(nodePath.join(root, 'deploy'), 0o2775);
    execFileSync('setfacl', ['-m', `u:${USER}:rwx`, key]);
    execFileSync('setfacl', ['-d', '-m', `u:${USER}:rwx`, nodePath.join(root, 'deploy')]);
    const before = snapshot();
    const result = await repair(auditPermissions({ roots: [root] }));
    expect(result.state).to.equal('applied');
    expect(snapshot()).to.not.equal(before);
    const backupDirectory = nodePath.dirname(result.backup);
    for (let run = 0; run < 2; run++) {
      expect(await rollbackPermissions({ backupDirectory, lockDirectory })).to.deep.equal({
        state: 'rolled-back',
        mismatched: [],
      });
      expect(snapshot()).to.equal(before);
    }
    expect(fs.readJsonSync(result.report).state).to.equal('rolled-back');
  });

  it('removes inherited group access: new entries under a repaired directory get no ACL entry', async ({ skip }) => {
    if (!aclSupported(root)) return skip();
    const gid = os.userInfo().gid;
    file('shared/notes.md', '# notes\n', 0o664);
    file('keys/id_rsa', KEY, 0o600);
    for (const dir of ['shared', 'keys'])
      execFileSync('setfacl', ['-d', '-m', `g:${gid}:rwx`, nodePath.join(root, dir)]);
    const inherited = (dir) => {
      const probe = nodePath.join(root, dir, `probe-${Date.now()}`);
      fs.writeFileSync(probe, '');
      const acl = execFileSync('getfacl', ['-p', '--skip-base', probe], { encoding: 'utf8' });
      fs.removeSync(probe);
      return acl.includes(`group:${gid}:`) || /^group:[^:]+:rw/m.test(acl);
    };
    expect([inherited('shared'), inherited('keys')]).to.deep.equal([true, true]);
    const result = await repair(auditPermissions({ roots: [root] }));
    expect(result.state).to.equal('applied');
    expect([inherited('shared'), inherited('keys')]).to.deep.equal([false, false]);
    expect(modeOf(nodePath.join(root, 'keys'))).to.equal('0700');
  });

  it('stops when a path is no longer the audited file', async () => {
    const conf = file('conf/conf.json', '{}', 0o664);
    const audit = auditPermissions({ roots: [root] });
    // The audited file stays on disk: the new file cannot take its inode number on any file system.
    fs.renameSync(conf, nodePath.join(scratch, 'audited-conf.json'));
    fs.writeFileSync(conf, '{}', { mode: 0o664 });
    expect(await rejection(repair(audit))).to.include('changed since the audit');
  });

  it('ends incomplete while a secret stays reachable by another user', async () => {
    const key = file('deploy/id_rsa', KEY, 0o644);
    const result = await repair(asOperator(auditPermissions({ roots: [root] }), { [key]: '65534:65534' }));
    expect(result.state).to.equal('incomplete');
    expect(result.refused.map(({ path }) => path)).to.deep.equal([key]);
    expect(result.exposedSecrets).to.deep.equal([key]);
  });

  it('recovers from a repair killed at any point: the rollback restores the tree, then a new repair applies', async ({
    skip,
  }) => {
    if (!aclSupported(root)) return skip();
    for (let index = 0; index < 400; index++) file(`env/${index}/.env.production`, 'TOKEN=x\n', 0o664);
    execFileSync('setfacl', ['-R', '-m', `u:${USER}:rw`, nodePath.join(root, 'env')]);
    const before = snapshot();
    const child = nodePath.join(scratch, 'repair-child.mjs');
    fs.writeFileSync(
      child,
      `const m = await import(${JSON.stringify(MODULE)});\n` +
        'const [root, backupDirectory, lockDirectory] = process.argv.slice(2);\n' +
        'await m.repairPermissions({ audit: m.auditPermissions({ roots: [root] }), backupDirectory, lockDirectory });\n',
    );
    const states = [];
    for (const delay of [0, 40, 120, 100_000]) {
      const backupDirectory = nodePath.join(backups, `killed-${delay}`);
      const report = nodePath.join(backupDirectory, 'report.json');
      const run = spawn(process.execPath, [child, root, backupDirectory, lockDirectory], { stdio: 'ignore' });
      const exited = new Promise((resolve) => run.on('exit', resolve));
      while (!fs.existsSync(report) && run.exitCode === null) await new Promise((resolve) => setTimeout(resolve, 1));
      await Promise.race([new Promise((resolve) => setTimeout(resolve, delay)), exited]);
      run.kill('SIGKILL');
      await exited;
      const { state } = fs.readJsonSync(report);
      states.push(state);
      if (state !== 'applied')
        expect(pendingRepairs({ directory: backups, roots: [root] })).to.deep.equal([{ backupDirectory, state }]);
      expect(await rollbackPermissions({ backupDirectory, lockDirectory })).to.deep.include({ state: 'rolled-back' });
      expect(snapshot()).to.equal(before);
      expect(pendingRepairs({ directory: backups, roots: [root] })).to.deep.equal([]);
    }
    expect(states).to.include('applying');
    expect(states.at(-1)).to.equal('applied');
    expect((await repair(auditPermissions({ roots: [root] }))).state).to.equal('applied');
  }, 120_000);

  it('changes nothing when the backup misses an audited path', async () => {
    const key = file('deploy/id_rsa', KEY, 0o664);
    const gone = file('conf/gone.json', '{}', 0o664);
    const audit = auditPermissions({ roots: [root] });
    fs.removeSync(gone);
    expect(await rejection(repair(audit)))
      .to.include('the backup misses 1 paths')
      .and.include('nothing changed');
    expect(modeOf(key)).to.equal('0664');
  });

  it('changes nothing while another repair holds a root', async () => {
    const key = file('deploy/id_rsa', KEY, 0o664);
    const held = await acquireHostLock({ name: hostLockName('permissions', root), directory: lockDirectory });
    try {
      expect(await rejection(repair(auditPermissions({ roots: [root] })))).to.include('another repair holds');
      expect(modeOf(key)).to.equal('0664');
    } finally {
      held.release();
    }
  });

  it('stops at a change that fails, and records where with the rollback', async () => {
    file('a/id_rsa', KEY, 0o664);
    const conf = file('b/conf.json', '{}', 0o664);
    const audit = auditPermissions({ roots: [root] });
    const broken = {
      ...audit,
      entries: audit.entries.map((entry) => (entry.path === conf ? { ...entry, proposed: 'invalid' } : entry)),
    };
    const backupDirectory = nodePath.join(backups, 'failed');
    expect(await rejection(repair(broken, { backupDirectory })))
      .to.include(conf)
      .and.include('setfacl -P --restore=');
    expect(fs.readJsonSync(nodePath.join(backupDirectory, 'report.json'))).to.include({
      state: 'failed',
      failedAt: conf,
    });
  });

  it('reads named and default ACL entries; removes the named ones outside a shared root, and every default one', async ({
    skip,
  }) => {
    if (!aclSupported(root)) return skip();
    const key = file('deploy/id_rsa', KEY, 0o600);
    const conf = file('conf/conf.json', '{}', 0o660);
    for (const path of [key, conf]) execFileSync('setfacl', ['-m', `u:${USER}:rw`, path]);
    execFileSync('setfacl', ['-d', '-m', `g:${os.userInfo().gid}:rx`, nodePath.join(root, 'conf')]);
    const audit = auditPermissions({ roots: [root] });
    const entryOf = (path) => audit.entries.find((entry) => entry.path === path);
    expect(entryOf(key)).to.include({ removeAcl: true });
    expect(entryOf(key).finding).to.include('ACL grants user:');
    expect(entryOf(conf)).to.include({ removeAcl: true, removeDefaultAcl: false });
    expect(entryOf(nodePath.join(root, 'conf'))).to.include({ removeDefaultAcl: true });
    expect(entryOf(nodePath.join(root, 'conf')).defaultAcl.join(' ')).to.match(/^default:group:\S+:r-x$/);
    await repair(audit);
    expect(execFileSync('getfacl', ['-p', '--skip-base', key], { encoding: 'utf8' })).to.equal('');
    expect(execFileSync('getfacl', ['-p', '--skip-base', conf], { encoding: 'utf8' })).to.equal('');
    expect(execFileSync('getfacl', ['-p', '-d', nodePath.join(root, 'conf')], { encoding: 'utf8' })).to.not.include(
      'default:',
    );
  });

  it('keeps the search bit of a directory, and group write only in an approved shared directory', async ({ skip }) => {
    if (!aclSupported(root)) return skip();
    file('docs/notes.md', '# notes', 0o775);
    file('shared/plan.md', '# plan', 0o775);
    file('shared/.env', 'TOKEN=x', 0o664);
    file('shared/team/board.md', '# board', 0o664);
    for (const dir of ['docs', 'shared', 'shared/team']) fs.chmodSync(nodePath.join(root, dir), 0o2775);
    execFileSync('setfacl', ['-d', '-m', `g:${process.getgid()}:rwx`, nodePath.join(root, 'shared/team')]);
    const audit = auditPermissions({ roots: [root], shared: [nodePath.join(root, 'shared')] });
    const of = (path) => audit.entries.find((entry) => entry.path === nodePath.join(root, path));
    expect(of('docs')).to.include({ kind: 'directory', proposed: '0750' });
    expect(of('docs/notes.md')).to.include({ kind: 'file', proposed: '0640' });
    expect(of('shared')).to.include({ kind: 'secret-directory', proposed: '0700' });
    expect(of('shared/.env')).to.include({ kind: 'env-file', proposed: '0600' });
    expect(of('shared/plan.md')).to.include({ kind: 'shared-file', proposed: '0660' });
    expect(of('shared/team')).to.include({ kind: 'shared-directory', proposed: '2770', removeDefaultAcl: false });
    expect(of('shared/team/board.md')).to.include({ kind: 'shared-file', proposed: '0660' });
    expect(of('shared/team').finding).to.not.include('inherit');
    const result = await repair(audit, { lockDirectory });
    expect(result.state).to.equal('applied');
    expect(modeOf(nodePath.join(root, 'shared/team'))).to.equal('2770');
    expect(modeOf(nodePath.join(root, 'docs'))).to.equal('0750');
    expect(execFileSync('getfacl', ['-p', nodePath.join(root, 'shared/team')], { encoding: 'utf8' })).to.match(
      /^default:group:/m,
    );
  });

  it('names an entry another user owns, and gives it back to the tree owner only in a root repair', async () => {
    const index = file('repo/.git/index', 'index', 0o664);
    const lstat = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation((path, ...rest) => {
      const stat = lstat(path, ...rest);
      return path === index ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { uid: 65534 }) : stat;
    });
    const audit = auditPermissions({ roots: [root] });
    vi.restoreAllMocks();
    const entry = audit.entries.find(({ path }) => path === index);
    expect(entry).to.include({ owner: `65534:${process.getgid()}`, chown: `${process.getuid()}:${process.getgid()}` });
    expect(entry.finding).to.match(/^owned by uid 65534, not by the owner of its tree \(uid \d+\)/);
    const operator = await repair(asOperator(audit, { [index]: entry.owner }));
    expect(operator.refused).to.deep.equal([{ path: index, reason: 'owned by uid 65534: run as root' }]);
    expect(modeOf(index)).to.equal('0664');
    process.getuid.mockReturnValue(0);
    const rootRepair = await repair(audit, { backupDirectory: nodePath.join(backups, 'root') });
    expect(rootRepair.refused).to.deep.equal([]);
    expect(modeOf(index)).to.equal('0600');
  });
});
