/**
 * The file operations of the LAMP runtime. The image runs as root, so each is a plain file system call: no privilege
 * elevation, no shell.
 * @module src/projects/lampp/runtime/files.js
 * @namespace LamppFiles
 */

import fs from 'fs-extra';
import nodePath from 'node:path';
import { runCommandSync } from '@underpostnet/runtime/process';

/** One entry of a host account database, as its fields. */
const getent = (database, name) =>
  runCommandSync('getent', [database, name], { disableLog: true }).stdout.trim().split(':');

/**
 * The ids of an owner as `chown` takes it: `user`, with its primary group, or `user:group`.
 * @param {string} owner
 * @returns {{uid: number, gid: number}}
 * @memberof LamppFiles
 */
const ownerIds = (owner) => {
  const [user, group] = `${owner}`.split(':');
  const [, , uid, gid] = getent('passwd', user);
  return { uid: Number(uid), gid: group ? Number(getent('group', group)[2]) : Number(gid) };
};

/**
 * Gives a tree to an owner, on one file system, with one mode for its directories and one for its files.
 * @param {string} target - Absolute path; a missing path changes nothing.
 * @param {{owner: string, modes: {directory: string, file: string}}} options
 * @memberof LamppFiles
 */
const chownTree = (target, { owner, modes }) => {
  if (!fs.existsSync(target)) return;
  const { uid, gid } = ownerIds(owner);
  const { dev } = fs.lstatSync(target);
  const visit = (entry) => {
    const stat = fs.lstatSync(entry);
    if (stat.dev !== dev) return;
    fs.lchownSync(entry, uid, gid);
    if (stat.isDirectory()) fs.chmodSync(entry, Number.parseInt(modes.directory, 8));
    else if (stat.isFile()) fs.chmodSync(entry, Number.parseInt(modes.file, 8));
    if (stat.isDirectory()) for (const name of fs.readdirSync(entry)) visit(nodePath.join(entry, name));
  };
  visit(target);
};

/**
 * Writes a root-owned file at a mode, through a sibling file and a rename.
 * @param {{target: string, content?: string|Buffer, source?: string, mode: string}} options - The content, or a file
 *   to copy.
 * @memberof LamppFiles
 */
const installFile = ({ target, content, source, mode }) => {
  const sibling = `${target}.underpost-${process.pid}`;
  fs.mkdirSync(nodePath.dirname(target), { recursive: true });
  if (source) fs.copyFileSync(source, sibling);
  else fs.writeFileSync(sibling, content, { mode: 0o600 });
  fs.chmodSync(sibling, Number.parseInt(mode, 8));
  fs.chownSync(sibling, 0, 0);
  fs.renameSync(sibling, target);
};

export { chownTree, installFile, ownerIds };
