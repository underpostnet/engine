/**
 * A directory a group of host users shares: its group, its owner and its default ACL.
 * @module packages/underpost-cli/src/server/ops/shared-directory.js
 * @namespace SharedDirectory
 */

import nodePath from 'node:path';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { shellArgumentFactory } from '@underpostnet/runtime/process';
import { chownHostPath, hostOwner, makeHostDirectory, shellExec } from '../runtime/process.js';

const logger = loggerFactory(import.meta);

/** The user and the group of a share when the caller names none. */
const SHARE_DEFAULTS = Object.freeze({ user: 'admin', group: 'engine-dev' });

/** A host user or group name. */
const ACCOUNT_NAME = /^[a-z_][a-z0-9_-]*\$?$/;

/**
 * The root commands of a share. `addUser` gives one user access to an existing share and changes no owner.
 * @param {{dir: string, user?: string, group?: string, addUser?: boolean}} params
 * @returns {string[]}
 * @throws {Error} When the user or the group is not a host account name.
 * @memberof SharedDirectory
 */
const sharePlanFactory = ({ dir, user = SHARE_DEFAULTS.user, group = SHARE_DEFAULTS.group, addUser = false }) => {
  for (const [kind, name] of [
    ['user', user],
    ['group', group],
  ])
    if (!ACCOUNT_NAME.test(`${name}`))
      throw Object.assign(new Error(`Not a host ${kind} name: ${name}`), { expected: true });
  const path = shellArgumentFactory(nodePath.resolve(dir));
  if (addUser)
    return [`setfacl -R -m u:${user}:rwx ${path}`, `find ${path} -type d -exec setfacl -d -m u:${user}:rwx {} \\;`];
  return [
    `groupadd ${group} 2>/dev/null || true`,
    `usermod -aG ${group} ${user}`,
    `mkdir -p ${path}`,
    `chown ${user}:${group} ${path} (group shared)`,
    `setfacl -d -m g:${group}:rwx ${path}`,
    `setfacl -m g:${group}:rwx ${path}`,
  ];
};

/**
 * Shares a directory with a group, or adds one user to a share. Each command runs as root. `dryRun` returns the
 * plan and changes nothing.
 * @param {{dir: string, user?: string, group?: string, addUser?: boolean, dryRun?: boolean}} params
 * @returns {{dir: string, plan: string[], dryRun: boolean}}
 * @memberof SharedDirectory
 */
const shareDirectory = ({
  dir,
  user = SHARE_DEFAULTS.user,
  group = SHARE_DEFAULTS.group,
  addUser = false,
  dryRun = false,
}) => {
  const resolved = nodePath.resolve(dir);
  const plan = sharePlanFactory({ dir: resolved, user, group, addUser });
  if (dryRun) return { dir: resolved, plan, dryRun: true };
  const reason = addUser ? `gives ${user} access to ${resolved}` : `shares ${resolved} with the ${group} group`;
  const asRoot = (command) => shellExec(command, { privileged: reason });
  if (addUser) plan.forEach(asRoot);
  else {
    const [groupAdd, userMod, , , defaultAcl, acl] = plan;
    asRoot(groupAdd);
    asRoot(userMod);
    makeHostDirectory(resolved, { reason });
    chownHostPath(resolved, { owner: hostOwner(`${user}:${group}`), share: true, reason });
    asRoot(defaultAcl);
    asRoot(acl);
  }
  logger.info('Shared directory ready', { dir: resolved, user, group, addUser });
  return { dir: resolved, plan, dryRun: false };
};

export { SHARE_DEFAULTS, shareDirectory, sharePlanFactory };
