/**
 * The read-only audit of the host access of a node against the policy: each bound account, its login key, its sudoers
 * file, its shell and home, the console and the retired accounts, and the sshd policy of the node. A human binding is an
 * interactive account; a service binding runs the executor only. An account the policy does not name is reported and
 * kept.
 * `auth reconcile` on the node converges what the audit finds; a fleet sync runs it.
 * @module packages/underpost-cli/src/server/auth/access-audit.js
 * @namespace AuthAccessAudit
 */

import fs from 'node:fs';
import nodePath from 'node:path';
import { EXECUTOR_PATH } from './auth-paths.js';
import { FIRST_PERSON_UID } from './host-accounts.js';
import { hostAccountsOf, principalTypeOf, sshPublicKeyOf } from './policy.js';
import { accessPlan, sudoersPath } from './ssh-access.js';

const quiet = { disableLog: true, silentOnError: true };
/** The shells that refuse an interactive login. */
const NO_LOGIN = /(^|\/)(nologin|false)$/;
/** The sshd settings the audit reads. */
const SSHD_KEYS = Object.freeze([
  'permitrootlogin',
  'passwordauthentication',
  'pubkeyauthentication',
  'kbdinteractiveauthentication',
  'allowusers',
  'allowgroups',
  'authenticationmethods',
]);
const SUDOERS_DIRECTORY = '/etc/sudoers.d';

const lines = (text) =>
  `${text ?? ''}`
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

/** What `sudo` lets an account do: `none`, the `executor` alone, or `full`; null when sudo gives no answer. */
const sudoOf = ({ user, run }) => {
  const listed = `${run('sudo', ['-n', '-l', '-U', user], quiet).stdout ?? ''}`;
  if (/is not allowed to run/.test(listed)) return 'none';
  const rules = lines(listed).filter((line) => /^\(.+\)/.test(line));
  if (!rules.length) return null;
  return rules.every((rule) => rule.includes(` NOPASSWD: ${EXECUTOR_PATH} `)) ? 'executor' : 'full';
};

/** The password state of an account, never its hash: `set`, `locked` or `empty`; null when this process reads none. */
const passwordOf = ({ user, run }) => {
  const { code, stdout } = run('getent', ['shadow', user], quiet);
  const hash = `${stdout ?? ''}`.trim().split(':')[1];
  if (code !== 0 || hash === undefined) return null;
  if (!hash) return 'empty';
  return /^[!*]/.test(hash) ? 'locked' : 'set';
};

/**
 * The access facts of this node: each account but nobody, the sshd policy and the sudoers files. A service account
 * is a system account, with a UID below 1000. It reads only.
 * @param {{run: Function, sudoersDirectory?: string}} params
 * @returns {object}
 * @memberof AuthAccessAudit
 */
const accessFactsOf = ({ run, sudoersDirectory = SUDOERS_DIRECTORY }) => {
  const accounts = lines(run('getent', ['passwd'], quiet).stdout)
    .map((line) => line.split(':'))
    .filter((fields) => fields.length >= 7)
    .map(([user, , uid, gid, , home, shell]) => ({ user, uid: Number(uid), gid: Number(gid), home, shell }))
    .filter(({ uid }) => uid < 65534)
    .map((account) => {
      const stat = fs.existsSync(account.home) ? fs.statSync(account.home) : null;
      const file = nodePath.join(account.home, '.ssh', 'authorized_keys');
      const keys = fs.existsSync(file)
        ? lines(run('ssh-keygen', ['-l', '-E', 'sha256', '-f', file], quiet).stdout).map((line) => line.split(' ')[1])
        : [];
      return {
        ...account,
        groups: `${run('id', ['-Gn', account.user], quiet).stdout ?? ''}`.trim().split(/\s+/).filter(Boolean),
        home: { path: account.home, uid: stat?.uid ?? null, mode: stat ? stat.mode & 0o777 : null },
        keys,
        sudo: sudoOf({ user: account.user, run }),
        password: passwordOf({ user: account.user, run }),
      };
    });
  const sshd = Object.fromEntries(
    lines(run('sshd', ['-T'], quiet).stdout)
      .map((line) => [line.split(' ')[0], line.slice(line.indexOf(' ') + 1)])
      .filter(([key]) => SSHD_KEYS.includes(key)),
  );
  const sudoers = fs.existsSync(sudoersDirectory)
    ? fs.readdirSync(sudoersDirectory).map((name) => {
        const stat = fs.statSync(nodePath.join(sudoersDirectory, name));
        return { file: nodePath.join(sudoersDirectory, name), uid: stat.uid, mode: stat.mode & 0o777 };
      })
    : [];
  return { accounts, sshd, sudoers, sudoersValid: run('visudo', ['-c'], quiet).code === 0 };
};

/** The sudo state of each privilege of a binding. */
const SUDO_OF_PRIVILEGE = Object.freeze({ 'break-glass': 'full', executor: 'executor', none: 'none' });

/** Why an account differs from what the policy declares for it; empty when it does not. */
const accountState = ({ kind, privilege, account }) => {
  if (!account) return 'missing';
  if (kind === 'retired') return 'retired, and still present';
  const held = account.user === 'root' ? null : account.sudo;
  const expected = SUDO_OF_PRIVILEGE[privilege] ?? 'none';
  if (held && held !== expected) return `sudo: ${held}, not ${expected}`;
  if (account.password === 'empty') return 'the password is empty';
  if (account.password === 'locked' && (kind === 'console' || privilege === 'break-glass')) return 'no password';
  return kind === 'unknown' ? 'not in the policy' : '';
};

/**
 * The Unix accounts of a node against the policy, one row for each: root, each person and each account the policy names.
 * @param {{policy: object, nodeId: string, facts: object, now?: Date}} params - `facts`: {@link accessFactsOf}.
 * @returns {Array<{node: string, user: string, uid: number|null, kind: 'operator'|'service'|'console'|'retired'|
 *   'unknown', principal: string, sudo: string|null, password: string|null, state: string}>} `state`: `ok`, or how the
 *   account differs from the policy.
 * @memberof AuthAccessAudit
 */
const accountRowsOf = ({ policy, nodeId, facts, now = new Date() }) => {
  const declared = hostAccountsOf(policy, nodeId);
  const bindings = new Map(
    accessPlan(policy, { now })
      .filter(({ node, keys }) => node === nodeId && keys.length)
      .map((binding) => [binding.user, binding]),
  );
  const accounts = new Map(facts.accounts.map((account) => [account.user, account]));
  const users = new Set([
    ...bindings.keys(),
    ...declared.console,
    ...facts.accounts
      .filter(({ user, uid }) => uid === 0 || uid >= FIRST_PERSON_UID || declared.retired.includes(user))
      .map(({ user }) => user),
  ]);
  return [...users]
    .map((user) => {
      const binding = bindings.get(user);
      const account = accounts.get(user);
      const kind = binding
        ? { human: 'operator', service: 'service' }[principalTypeOf(binding.principalId)]
        : declared.console.includes(user)
          ? 'console'
          : declared.retired.includes(user)
            ? 'retired'
            : 'unknown';
      return {
        node: nodeId,
        user,
        uid: account?.uid ?? null,
        kind,
        principal: binding?.principalId ?? '',
        sudo: account?.sudo ?? null,
        password: account?.password ?? null,
        state: accountState({ kind, privilege: binding?.privilege, account }) || 'ok',
      };
    })
    .sort((a, b) => (a.uid ?? Infinity) - (b.uid ?? Infinity) || a.user.localeCompare(b.user));
};

/**
 * The audit of one node: each problem the bindings of the policy find in its access facts, each warning, and each
 * account the policy does not bind.
 * @param {{policy: object, nodeId: string, facts: object, now?: Date}} params - `facts`: {@link accessFactsOf}.
 * @returns {{nodeId: string, converged: boolean, problems: string[], warnings: string[], unmanaged: string[],
 *   bindings: object[]}}
 * @memberof AuthAccessAudit
 */
const accessAuditOf = ({ policy, nodeId, facts, now = new Date() }) => {
  const plan = accessPlan(policy, { now }).filter(({ node }) => node === nodeId);
  const problems = [];
  const warnings = [];
  const allowed = (key) => (facts.sshd[key] ? facts.sshd[key].split(/\s+/) : null);
  const allowUsers = allowed('allowusers');
  const allowGroups = allowed('allowgroups');
  for (const binding of plan) {
    const type = principalTypeOf(binding.principalId);
    const account = facts.accounts.find(({ user }) => user === binding.user);
    if (!account) {
      if (binding.keys.length)
        problems.push(`${binding.user} of ${binding.principalId} has no account: run ssh --user-add`);
      continue;
    }
    for (const key of binding.keys)
      if (!account.keys.includes(sshPublicKeyOf(key.key).fingerprint))
        problems.push(`${binding.user} does not hold the key ${key.credentialId}`);
    if (type === 'human' && NO_LOGIN.test(account.shell))
      problems.push(`${binding.user} is a person with no login shell (${account.shell})`);
    if (account.home.uid !== account.uid) problems.push(`${account.home.path} is not owned by ${binding.user}`);
    if ((account.home.mode ?? 0) & 0o022) problems.push(`${account.home.path} is writable by its group or others`);
    const held = facts.sudoers.some(({ file }) => file === sudoersPath(binding.user));
    if (Boolean(binding.sudoRule) !== held)
      problems.push(
        `${sudoersPath(binding.user)} is ${held ? 'present' : 'missing'} for privilege ${binding.privilege}`,
      );
    if (allowUsers && !allowUsers.includes(binding.user)) problems.push(`AllowUsers of sshd refuses ${binding.user}`);
    if (allowGroups && !account.groups.some((group) => allowGroups.includes(group)))
      problems.push(`AllowGroups of sshd refuses ${binding.user}`);
  }
  const rootService = plan.some(
    ({ user, principalId }) => user === 'root' && principalTypeOf(principalId) === 'service',
  );
  if (rootService && facts.sshd.permitrootlogin !== 'forced-commands-only')
    problems.push(`PermitRootLogin is ${facts.sshd.permitrootlogin ?? 'unknown'}, not forced-commands-only`);
  if (facts.sshd.passwordauthentication === 'yes')
    warnings.push('sshd takes passwords: keys are the login of a person');
  if (!facts.sudoersValid) problems.push('visudo -c refuses the sudoers of the node');
  for (const { file, uid, mode } of facts.sudoers)
    if (uid !== 0 || mode & 0o022) problems.push(`${file} is not a root file that only root writes`);
  const bound = new Set(plan.map(({ user }) => user));
  const rows = accountRowsOf({ policy, nodeId, facts, now });
  for (const { user, kind, state } of rows)
    if (state === 'no password') warnings.push(`${user} has no password for its console login`);
    else if (state !== 'ok' && state !== 'not in the policy' && !(state === 'missing' && kind !== 'console'))
      problems.push(`${user}: ${state}`);
  const named = new Set(rows.filter(({ kind }) => kind !== 'unknown').map(({ user }) => user));
  const unmanaged = facts.accounts
    .filter(({ user, uid }) => uid >= FIRST_PERSON_UID && !bound.has(user) && !named.has(user))
    .filter(({ shell }) => !NO_LOGIN.test(shell))
    .map(({ user }) => user);
  if (unmanaged.length) warnings.push(`accounts the policy does not bind stay as they are: ${unmanaged.join(', ')}`);
  return {
    nodeId,
    converged: !problems.length,
    problems,
    warnings,
    unmanaged,
    bindings: plan.map(({ user, principalId, privilege }) => ({
      user,
      principalId,
      type: principalTypeOf(principalId),
      privilege,
    })),
  };
};

export { NO_LOGIN, accessAuditOf, accessFactsOf, accountRowsOf };
