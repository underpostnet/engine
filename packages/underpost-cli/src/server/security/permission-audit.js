/**
 * The permission audit of the private trees of a workspace: what each file holds, read from its content; who can
 * read it, from its mode and its POSIX ACL; and the most a file of its class may allow. A repair only removes
 * permissions. It is a plan until it is applied; an application backs up the modes and ACLs first and audits
 * again after. No file content leaves this module.
 * @module packages/underpost-cli/src/server/security/permission-audit.js
 * @namespace PermissionAudit
 */

import fs from 'fs-extra';
import nodePath from 'node:path';
import { acquireHostLock, hostLockName } from '../runtime/host-lock.js';
import { runCommandSync } from '../runtime/process.js';

/** The bytes read from a file to classify it. */
const HEAD_BYTES = 4096;

/** Mutations between two writes of the transaction record. */
const CHECKPOINT_EVERY = 64;

/**
 * The class policy of a private tree: the most mode each class keeps, for files and directories apart. A secret, and
 * a directory that holds one, keeps no group or other access and no extended ACL entry. The group reads what is not
 * secret. A directory keeps its search bit; a file keeps an execute bit only when it is a program. Only a directory of
 * an approved shared root keeps group write, its set-group-ID bit and its default ACL entries.
 * @constant {Object<string, {secret: boolean, mode: number}>}
 * @memberof PermissionAudit
 */
const PERMISSION_CLASSES = Object.freeze({
  'private-key': { secret: true, mode: 0o600 },
  'age-identity': { secret: true, mode: 0o600 },
  'env-file': { secret: true, mode: 0o600 },
  credential: { secret: true, mode: 0o600 },
  'embedded-credential': { secret: true, mode: 0o600 },
  'secret-directory': { secret: true, mode: 0o700 },
  'repository-file': { secret: true, mode: 0o700 },
  'encrypted-secret': { secret: false, mode: 0o640 },
  certificate: { secret: false, mode: 0o640 },
  'public-key': { secret: false, mode: 0o640 },
  executable: { secret: false, mode: 0o750 },
  file: { secret: false, mode: 0o640 },
  directory: { secret: false, mode: 0o750 },
  'shared-file': { secret: false, mode: 0o660 },
  'shared-directory': { secret: false, mode: 0o2770 },
});

/** The transaction states a new repair of the same roots must not run over. */
const PENDING_STATES = ['applying', 'failed', 'rollback-incomplete'];

/** A file name that names a credential; read only when its content shows no other class. */
const CREDENTIAL_NAME =
  /(^|[-_.])(password|passwd|secret|token|keyfile|credentials?)([-_.]|$)|^id_(rsa|ecdsa|ed25519|dsa)$/i;

/** A URL that carries a password or a token in its user part, as a Git remote can. */
const CREDENTIAL_URL = /:\/\/(?:[^\s/@:]+:[^\s/@]+|(?:gh[pousr]_|github_pat_|glpat-)[^\s/@]+)@/;

/** A path of a `getfacl` header, with its octal escapes decoded. */
const aclPath = (raw) => raw.replace(/\\(\d{3})/g, (_, octal) => String.fromCharCode(Number.parseInt(octal, 8)));

/** The head of a file as text. */
const headOf = (path) => {
  const buffer = Buffer.alloc(HEAD_BYTES);
  const descriptor = fs.openSync(path, 'r');
  try {
    return buffer.subarray(0, fs.readSync(descriptor, buffer, 0, HEAD_BYTES, 0)).toString('utf8');
  } finally {
    fs.closeSync(descriptor);
  }
};

/**
 * The class of a regular file, from its content first and its name second.
 * @param {string} path - Absolute path.
 * @returns {string} One of {@link PERMISSION_CLASSES}.
 * @memberof PermissionAudit
 */
const classifyFile = (path) => {
  const head = headOf(path);
  const name = nodePath.basename(path);
  if (/-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/.test(head)) return 'private-key';
  if (/^AGE-SECRET-KEY-1/m.test(head)) return 'age-identity';
  if (/^sops:\s*$/m.test(head) || /"sops"\s*:\s*\{/.test(head) || /ENC\[AES256_GCM,/.test(head))
    return 'encrypted-secret';
  if (/-----BEGIN CERTIFICATE-----/.test(head)) return 'certificate';
  if (/^(ssh-(rsa|ed25519|dss)|ecdsa-sha2-\S+) AAAA/.test(head) || name.endsWith('.pub')) return 'public-key';
  if (CREDENTIAL_URL.test(head)) return 'embedded-credential';
  if ((/^\.env(\..+)?$/.test(name) || /\.env$/.test(name)) && !/\.(example|sample|template)$/.test(name))
    return 'env-file';
  if (CREDENTIAL_NAME.test(name) && !name.endsWith('.md')) return 'credential';
  if (head.startsWith('#!') || head.startsWith('\x7fELF')) return 'executable';
  return 'file';
};

/**
 * The extended ACL entries of each path of a tree, read with `getfacl`: named users and groups, without the
 * owner, owning group, mask and other entries the mode already shows, and the default entries of a directory.
 * @param {string[]} roots - Absolute roots.
 * @returns {{entries: Map<string, string[]>, defaults: Map<string, string[]>, available: boolean}} Named and
 *   default entries by path; `available` is false without `getfacl`.
 * @memberof PermissionAudit
 */
const readAclEntries = (roots) => {
  const entries = new Map();
  const defaults = new Map();
  let output;
  try {
    output = runCommandSync('getfacl', ['-R', '-p', '--absolute-names', '--skip-base', ...roots], {
      silentOnError: true,
      disableLog: true,
    }).stdout;
  } catch {
    return { entries, defaults, available: false };
  }
  let path = '';
  for (const line of `${output}`.split('\n')) {
    const file = /^# file: (.+)$/.exec(line);
    if (file) {
      path = aclPath(file[1]);
      continue;
    }
    const entry = line.split(/\s+/)[0];
    if (/^(user|group):[^:]+:/.test(line)) entries.set(path, [...(entries.get(path) ?? []), entry]);
    if (/^default:(user|group):[^:]+:/.test(line)) defaults.set(path, [...(defaults.get(path) ?? []), entry]);
  }
  return { entries, defaults, available: true };
};

const octal = (mode) => mode.toString(8).padStart(4, '0');
const BASIS = {
  'env-file': 'name',
  credential: 'name',
  'secret-directory': 'content of the directory',
  'repository-file': 'Git data of a private tree',
};

/** Whether an audited entry is a secret that someone other than its owner can reach. */
const exposedSecret = ({ kind, mode, acl = [], defaultAcl = [] }) =>
  PERMISSION_CLASSES[kind]?.secret === true &&
  ((Number.parseInt(mode, 8) & 0o077) !== 0 || acl.length > 0 || defaultAcl.length > 0);

/**
 * Audits private trees: one record per entry, with its class, its mode, the mode its class allows, its named and
 * default ACL entries, and what a repair removes. An entry another user owns goes back to the owner of its tree in a
 * root repair. It never follows a symbolic link and never leaves the file system of a root.
 * @param {object} params
 * @param {string[]} params.roots - Absolute files or directories.
 * @param {string[]} [params.shared] - Absolute directories the operator approves as group collaboration roots.
 * @returns {{roots: string[], acl: boolean, entries: Array<object>, findings: number, exposedSecrets: string[]}}
 * @memberof PermissionAudit
 */
const auditPermissions = ({ roots, shared = [] }) => {
  const inShared = (path) => shared.some((root) => path === root || path.startsWith(`${root}${nodePath.sep}`));
  const existing = roots.filter((root) => fs.existsSync(root));
  const { entries: acl, defaults, available } = readAclEntries(existing);
  const found = [];
  // The Git data of a private tree holds a copy of every secret it ever committed.
  const treeOwner = new Map(existing.map((root) => [root, fs.lstatSync(root)]));
  const visit = (path, dev, root, git = false) => {
    const stat = fs.lstatSync(path);
    if (stat.dev !== dev) return;
    if (stat.isSymbolicLink()) {
      const target = nodePath.resolve(nodePath.dirname(path), fs.readlinkSync(path));
      const inside = target === root || target.startsWith(`${root}${nodePath.sep}`);
      found.push({ path, kind: 'symlink', target, finding: inside ? '' : 'points outside the audited tree' });
      return;
    }
    const inGit = git || (stat.isDirectory() && nodePath.basename(path) === '.git');
    const kind = stat.isDirectory()
      ? inGit
        ? 'secret-directory'
        : 'directory'
      : stat.isFile()
        ? inGit
          ? 'repository-file'
          : classifyFile(path)
        : '';
    if (!kind) return;
    found.push({ path, kind, stat, root });
    if (stat.isDirectory())
      for (const name of fs.readdirSync(path).sort()) visit(nodePath.join(path, name), dev, root, inGit);
  };
  for (const root of existing) visit(root, fs.lstatSync(root).dev, root);

  const secretParents = new Set(
    found.filter(({ kind }) => PERMISSION_CLASSES[kind]?.secret).map(({ path }) => nodePath.dirname(path)),
  );
  const entries = found.map(({ path, kind: seen, stat, root, ...link }) => {
    if (seen === 'symlink') return { path, kind: seen, ...link };
    const owner = treeOwner.get(root);
    const foreign = stat.uid !== owner.uid;
    const kind =
      seen === 'directory' && secretParents.has(path)
        ? 'secret-directory'
        : ['directory', 'file'].includes(seen) && inShared(path)
          ? `shared-${seen}`
          : seen;
    const { secret, mode: allowed } = PERMISSION_CLASSES[kind];
    const mode = stat.mode & 0o7777;
    const proposed = mode & allowed;
    const named = acl.get(path) ?? [];
    const defaultAcl = defaults.get(path) ?? [];
    return {
      path,
      kind,
      basis: BASIS[kind] ?? (['file', 'directory'].includes(kind) ? '' : 'content'),
      owner: `${stat.uid}:${stat.gid}`,
      device: stat.dev,
      inode: stat.ino,
      mode: octal(mode),
      proposed: octal(proposed),
      acl: named,
      ...(stat.isDirectory() ? { defaultAcl } : {}),
      removeAcl: (secret || !kind.startsWith('shared-')) && named.length + (secret ? defaultAcl.length : 0) > 0,
      removeDefaultAcl: !secret && kind !== 'shared-directory' && defaultAcl.length > 0,
      ...(foreign ? { chown: `${owner.uid}:${owner.gid}` } : {}),
      finding: [
        ...(foreign ? [`owned by uid ${stat.uid}, not by the owner of its tree (uid ${owner.uid})`] : []),
        ...(proposed !== mode ? [`mode ${octal(mode)} allows more than ${kind} needs`] : []),
        ...(named.length > 0 && !kind.startsWith('shared-') ? [`ACL grants ${named.join(', ')}`] : []),
        ...(defaultAcl.length > 0 && kind !== 'shared-directory'
          ? [`new entries inherit ${defaultAcl.join(', ')}`]
          : []),
      ].join('; '),
    };
  });
  return {
    roots: existing,
    shared,
    acl: available,
    entries,
    findings: entries.filter(({ finding }) => finding).length,
    exposedSecrets: entries.filter(exposedSecret).map(({ path }) => path),
  };
};

/** The full `getfacl` record of every path of the roots, by path: owner, group, flags, mode and ACL. */
const aclSnapshot = (text) =>
  new Map(
    `${text}`
      .split(/\n\n+/)
      .map((block) => block.trim())
      .filter((block) => block.startsWith('# file: '))
      .map((block) => [aclPath(block.split('\n')[0].slice('# file: '.length)), block]),
  );

const readAclSnapshot = (roots) =>
  `${runCommandSync('getfacl', ['-R', '-p', '--absolute-names', ...roots], { disableLog: true }).stdout}`;

/** Runs a step while it holds the host lock of each root; another holder refuses it. */
const withRootLocks = async (roots, lockDirectory, step) => {
  const locks = [];
  try {
    for (const root of [...roots].sort()) {
      const lock = await acquireHostLock({
        name: hostLockName('permissions', root),
        timeoutMs: 1,
        pollMs: 1,
        ...(lockDirectory ? { directory: lockDirectory } : {}),
      });
      if (!lock) throw new Error(`[permissions] another repair holds ${root}: nothing changed`);
      locks.push(lock);
    }
    return await step();
  } finally {
    for (const lock of locks) lock.release();
  }
};

const insideRoots = (path, roots) => roots.some((root) => path === root || path.startsWith(`${root}${nodePath.sep}`));

/**
 * Applies the repair of an audit as one transaction. It holds the host lock of each root, writes the backup of every
 * owner, mode, flag and ACL and checks that it names every audited path, writes the transaction record, and only
 * then changes modes and removes ACL entries; the record holds a checkpoint of the progress. Before each change it
 * checks that the path is inside a root and is still the audited file, not a link. A failure stops the repair and
 * keeps the rollback. A path this process does not own is reported, not changed. The repair is `incomplete` while a
 * secret stays reachable by another user.
 * @param {object} params
 * @param {ReturnType<typeof auditPermissions>} params.audit - The audit to repair.
 * @param {string} params.backupDirectory - A new directory for the backup and the record; created with mode 0700.
 * @param {string} [params.lockDirectory] - The directory of the host locks.
 * @returns {Promise<{state: string, backup: string, report: string, changed: number,
 *   refused: Array<{path: string, reason: string}>, exposedSecrets: string[],
 *   verification: ReturnType<typeof auditPermissions>, rollback: string}>}
 * @throws {Error} When another repair holds a root, the backup is incomplete, or a change fails.
 * @memberof PermissionAudit
 */
const repairPermissions = async ({ audit, backupDirectory, lockDirectory }) => {
  if (!audit.acl) throw new Error('[permissions] getfacl is not installed: no backup, no repair');
  return withRootLocks(audit.roots, lockDirectory, () => {
    if (fs.existsSync(backupDirectory))
      throw new Error(`[permissions] ${backupDirectory} exists: name a new directory`);
    fs.mkdirSync(backupDirectory, { recursive: true, mode: 0o700 });
    const backup = nodePath.join(backupDirectory, 'acl-backup.txt');
    const saved = readAclSnapshot(audit.roots);
    fs.writeFileSync(backup, saved, { mode: 0o600 });
    const backedUp = aclSnapshot(saved);
    const missing = audit.entries.filter(({ kind, path }) => kind !== 'symlink' && !backedUp.has(path));
    if (missing.length > 0)
      throw new Error(
        `[permissions] the backup misses ${missing.length} paths, such as ${missing[0].path}: nothing changed`,
      );

    const report = nodePath.join(backupDirectory, 'report.json');
    const rollback = `setfacl -P --restore=${backup}`;
    const record = { roots: audit.roots, backup, rollback, state: 'applying', changed: 0, refused: [] };
    const writeRecord = () => fs.writeFileSync(report, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    writeRecord();

    const uid = process.getuid();
    for (const entry of audit.entries.filter(({ finding, kind }) => finding && kind !== 'symlink')) {
      if (uid !== 0 && Number(entry.owner.split(':')[0]) !== uid) {
        record.refused.push({ path: entry.path, reason: `owned by uid ${entry.owner.split(':')[0]}: run as root` });
        continue;
      }
      try {
        if (!insideRoots(entry.path, audit.roots)) throw new Error('outside the audited roots');
        const stat = fs.lstatSync(entry.path);
        if (stat.isSymbolicLink() || stat.dev !== entry.device || stat.ino !== entry.inode)
          throw new Error('changed since the audit');
        if (entry.chown) fs.lchownSync(entry.path, ...entry.chown.split(':').map(Number));
        if (entry.removeAcl) runCommandSync('setfacl', ['-P', '-b', entry.path], { disableLog: true });
        if (entry.removeDefaultAcl) runCommandSync('setfacl', ['-P', '-k', entry.path], { disableLog: true });
        if (entry.proposed !== entry.mode) fs.chmodSync(entry.path, Number.parseInt(entry.proposed, 8));
      } catch (error) {
        Object.assign(record, { state: 'failed', failedAt: entry.path, error: error.message });
        writeRecord();
        throw new Error(
          `[permissions] ${entry.path}: ${error.message}. ${record.changed} changed; rollback: ${rollback}`,
        );
      }
      record.changed++;
      record.checkpoint = entry.path;
      if (record.changed % CHECKPOINT_EVERY === 0) writeRecord();
    }
    const verification = auditPermissions({ roots: audit.roots, shared: audit.shared });
    Object.assign(record, {
      state: verification.exposedSecrets.length > 0 ? 'incomplete' : 'applied',
      findingsAfter: verification.findings,
      exposedSecrets: verification.exposedSecrets,
    });
    writeRecord();
    return {
      state: record.state,
      backup,
      report,
      changed: record.changed,
      refused: record.refused,
      exposedSecrets: verification.exposedSecrets,
      verification,
      rollback,
    };
  });
};

/**
 * Rolls a repair back from its backup, then compares the owner, mode, flags and ACL of every backed-up path with the
 * backup. Running it again gives the same result.
 * @param {object} params
 * @param {string} params.backupDirectory - The directory of the repair.
 * @param {string} [params.lockDirectory] - The directory of the host locks.
 * @returns {Promise<{state: string, mismatched: string[]}>} `rolled-back`, or `rollback-incomplete` with the paths
 *   that differ.
 * @memberof PermissionAudit
 */
const rollbackPermissions = async ({ backupDirectory, lockDirectory }) => {
  const report = nodePath.join(backupDirectory, 'report.json');
  const record = fs.readJsonSync(report);
  return withRootLocks(record.roots, lockDirectory, () => {
    try {
      runCommandSync('setfacl', ['-P', `--restore=${record.backup}`], { disableLog: true, silentOnError: true });
    } catch {
      // A path that is gone fails the restore of that path only; the comparison below names it.
    }
    const actual = aclSnapshot(readAclSnapshot(record.roots));
    const mismatched = [...aclSnapshot(fs.readFileSync(record.backup, 'utf8'))]
      .filter(([path, block]) => actual.get(path) !== block)
      .map(([path]) => path);
    Object.assign(record, { state: mismatched.length > 0 ? 'rollback-incomplete' : 'rolled-back', mismatched });
    fs.writeFileSync(report, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    return { state: record.state, mismatched };
  });
};

/**
 * The repairs under a directory that were interrupted, failed or not fully rolled back, on any of the roots.
 * @param {object} params
 * @param {string} params.directory - The directory of the repair backups.
 * @param {string[]} params.roots - The roots of a new repair.
 * @returns {Array<{backupDirectory: string, state: string}>}
 * @memberof PermissionAudit
 */
const pendingRepairs = ({ directory, roots }) =>
  (fs.existsSync(directory) ? fs.readdirSync(directory).sort() : [])
    .map((name) => nodePath.join(directory, name))
    .filter((backupDirectory) => fs.existsSync(nodePath.join(backupDirectory, 'report.json')))
    .map((backupDirectory) => ({
      backupDirectory,
      record: fs.readJsonSync(nodePath.join(backupDirectory, 'report.json')),
    }))
    .filter(
      ({ record }) =>
        PENDING_STATES.includes(record.state) &&
        record.roots.some((root) => insideRoots(root, roots) || roots.some((other) => insideRoots(other, [root]))),
    )
    .map(({ backupDirectory, record }) => ({ backupDirectory, state: record.state }));

export {
  PERMISSION_CLASSES,
  auditPermissions,
  classifyFile,
  pendingRepairs,
  readAclEntries,
  repairPermissions,
  rollbackPermissions,
};
