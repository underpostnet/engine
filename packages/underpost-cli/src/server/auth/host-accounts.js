/**
 * The person accounts of a node that no principal holds. The `hostAccounts` section of the policy names them, for every
 * node or for one: the console accounts, for a login at the machine with no privilege, and the retired accounts. The
 * administrator of a node is the human binding of the policy. A console account logs in with its password and never over
 * SSH. A password travels as a SHA-512 crypt hash in the body of a request: no policy, argument or log holds it.
 * @module packages/underpost-cli/src/server/auth/host-accounts.js
 * @namespace AuthHostAccounts
 */

import { shellArgumentFactory } from '@underpostnet/runtime/process';
import { bindingsOf, hostAccountsOf, principalTypeOf } from './policy.js';

const REPORT = 'underpost-host-account:';

/** The first UID of a person: a retired account below it is a system account and stays. */
const FIRST_PERSON_UID = 1000;

/** The groups that give host privilege. */
const PRIVILEGED_GROUPS = Object.freeze(['root', 'wheel', 'sudo', 'adm', 'docker', 'podman', 'libvirt', 'kvm', 'disk']);

const refusal = (message) => Object.assign(new Error(`[auth] ${message}`), { expected: true });

/**
 * The script that makes each console account with no password, takes it out of {@link PRIVILEGED_GROUPS} and removes each
 * retired account. The home of a removed account stays, as a directory of root: `engineRoot` keeps its mode, because
 * service accounts read it. An account that runs a process stays, and the report says so.
 * @param {{console: string[], retired: string[], engineRoot: string, dryRun?: boolean}} params - {@link hostAccountsOf}.
 * @returns {string} A POSIX shell script for `sh -s`, run as root.
 * @memberof AuthHostAccounts
 */
const hostAccountsScript = ({ console: people, retired, engineRoot, dryRun = false }) => `set -eu
engine=${shellArgumentFactory(engineRoot)}
report() { echo "${REPORT} $*"; }
apply() { [ ${dryRun ? 1 : 0} = 1 ] || "$@" > /dev/null; }
for account in ${people.map(shellArgumentFactory).join(' ')}; do
  if ! getent passwd "$account" > /dev/null; then
    apply useradd --create-home --shell /bin/bash "$account"
    apply chown "$account:" "$(getent passwd "$account" | cut -d: -f6)"
    report "changed $account: made, with no password"
    continue
  fi
  for group in $(id -Gn "$account"); do
    case " ${PRIVILEGED_GROUPS.join(' ')} " in
      *" $group "*) apply gpasswd -d "$account" "$group"; report "changed $account: left the group $group" ;;
    esac
  done
done
for user in ${retired.map(shellArgumentFactory).join(' ')}; do
  entry=$(getent passwd "$user") || continue
  home=$(echo "$entry" | cut -d: -f6)
  if [ "$(echo "$entry" | cut -d: -f3)" -lt ${FIRST_PERSON_UID} ]; then
    report "error $user is a system account: it stays"
    continue
  fi
  if ! reason=$(apply userdel "$user" 2>&1); then
    report "error $user stays: $(echo "$reason" | tr '\\n' ' ')"
    continue
  fi
  case "$home" in
    /home/?*)
      if [ -d "$home" ]; then
        apply chown root:root "$home"
        case "$engine/" in "$home"/*) ;; *) apply chmod 700 "$home" ;; esac
      fi ;;
  esac
  report "changed $user: removed, and root owns $home"
done
report "done"
`;

/**
 * The report of {@link hostAccountsScript}.
 * @param {string} output
 * @returns {{ok: boolean, changed: string[], errors: string[]}}
 * @memberof AuthHostAccounts
 */
const hostAccountsReportOf = (output) => {
  const lines = `${output ?? ''}`
    .split('\n')
    .filter((line) => line.startsWith(REPORT))
    .map((line) => line.slice(REPORT.length).trim());
  const of = (kind) => lines.filter((line) => line.startsWith(`${kind} `)).map((line) => line.slice(kind.length + 1));
  const errors = [...of('error'), ...(lines.includes('done') ? [] : ['the script did not end'])];
  return { ok: !errors.length, changed: of('changed'), errors };
};

/**
 * The logins of a password file: one `<user>:<SHA-512 crypt hash>` line for each account.
 * @param {string} text
 * @returns {Array<{user: string, hash: string}>}
 * @memberof AuthHostAccounts
 */
const loginsOf = (text) => {
  const logins = `${text}`
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => /^([a-z_][a-z0-9_-]{0,31}):(\$6\$[^\s:]+)$/.exec(line.trim()))
    .map((match) => match && { user: match[1], hash: match[2] });
  if (!logins.length || logins.some((login) => !login || login.user === 'root'))
    throw refusal('the password file holds a line that is no <user>:<SHA-512 crypt hash> of a user other than root');
  if (new Set(logins.map(({ user }) => user)).size !== logins.length)
    throw refusal('the password file names a user twice');
  return logins;
};

/**
 * Gives accounts of a node their passwords: the console accounts and the administrators of the policy, no other one. A
 * password that is already set changes nothing.
 * @param {{policy: object, nodeId: string, logins: Array<{user: string, hash: string}>, run: Function}} params
 * @returns {string[]} The accounts with a new password.
 * @memberof AuthHostAccounts
 */
const setPasswords = ({ policy, nodeId, logins, run }) => {
  const administrators = bindingsOf(policy)
    .filter((binding) => binding.nodeId === nodeId && binding.status !== 'revoked')
    .filter(({ principalId }) => principalTypeOf(principalId) === 'human')
    .map(({ unixUsername }) => unixUsername);
  const accounts = [...hostAccountsOf(policy, nodeId).console, ...administrators];
  const other = logins.filter(({ user }) => !accounts.includes(user)).map(({ user }) => user);
  if (other.length)
    throw refusal(
      `${other.join(', ')} is no console account or administrator of ${nodeId}: the policy declares ` +
        `${accounts.join(', ') || 'none'} (auth accounts add)`,
    );
  const changed = logins.filter(({ user, hash }) => {
    const { code, stdout } = run('getent', ['shadow', user], { disableLog: true, silentOnError: true });
    if (code !== 0) throw refusal(`${nodeId} has no account ${user}: run node bin wireguard --sync first`);
    return `${stdout}`.split(':')[1] !== hash;
  });
  if (changed.length)
    run('chpasswd', ['--encrypted'], {
      disableLog: true,
      input: changed.map(({ user, hash }) => `${user}:${hash}\n`).join(''),
    });
  return changed.map(({ user }) => user);
};

export { FIRST_PERSON_UID, PRIVILEGED_GROUPS, hostAccountsReportOf, hostAccountsScript, loginsOf, setPasswords };
