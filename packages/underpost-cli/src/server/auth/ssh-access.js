/**
 * The OpenSSH and sudo projection of the policy. Each account binding (`nodeId`, `unixUsername`) gets one managed block
 * in its `authorized_keys` with its one active `ssh-login` key, and the managed sudoers file of its sudo state: none
 * for `none`, the executor without arguments for `executor`, a password-checked unrestricted rule for `break-glass`.
 * The key of a service binding is restricted to the executor (`restrict,command=`): no shell, PTY, forwarding or other
 * command. Every other key the policy knows (revoked, suspended, of another purpose or of another binding) is removed
 * from the whole file. A key or a sudoers rule the policy does not know stays, and the report names it. One shell
 * script applies the plan of one account, and makes the account of an active binding when the node has none.
 * @module packages/underpost-cli/src/server/auth/ssh-access.js
 * @namespace AuthSshAccess
 */

import { shellArgumentFactory } from '@underpostnet/runtime/process';
import { EXECUTOR_PATH } from './auth-paths.js';
import { bindingsOf, credentialById, credentialsOf, isActive, principalTypeOf, sshPublicKeyOf } from './policy.js';

const BLOCK_BEGIN = '# BEGIN underpost identity; do not edit';
const BLOCK_END = '# END underpost identity';
const REPORT = 'underpost-access:';

/** The sudoers file a binding owns. */
const sudoersPath = (user) => `/etc/sudoers.d/90-underpost-${user}`;

/** The command that makes the Unix account of a binding, with no password. A service gets a system account. */
const accountCommandOf = ({ principalId, user }) =>
  `useradd --create-home ${principalTypeOf(principalId) === 'human' ? '--shell /bin/bash' : '--system --shell /bin/sh'} ${shellArgumentFactory(user)}`;

/** The command a service key runs, whatever the client asks: the executor, through its sudo rule unless root. */
const forcedCommandOf = (user, executor = EXECUTOR_PATH) => (user === 'root' ? executor : `sudo -n ${executor}`);

/** The sudoers rule of a sudo state; empty for none. */
const sudoRuleOf = (user, privilege, executor = EXECUTOR_PATH) =>
  ({ executor: `${user} ALL=(root) NOPASSWD: ${executor} ""`, 'break-glass': `${user} ALL=(ALL) ALL` })[privilege] ??
  '';

/**
 * The target state of each account binding of the policy: its one key while the binding is active, none otherwise.
 * @param {object} policy - A verified policy.
 * @param {{now?: Date, executor?: string}} [options] - `executor`: the path of the executor.
 * @returns {Array<{node: string, user: string, principalId: string, privilege: string, sudoRule: string,
 *   keys: Array<{credentialId: string, principalId: string, key: string, options: string}>, removed: string[]}>}
 *   `options`: the `authorized_keys` options of the key; `removed`: the key data of every other key the policy knows.
 * @memberof AuthSshAccess
 */
const accessPlan = (policy, { now = new Date(), executor = EXECUTOR_PATH } = {}) => {
  const credentials = credentialsOf(policy);
  return bindingsOf(policy)
    .sort((a, b) => a.nodeId.localeCompare(b.nodeId) || a.unixUsername.localeCompare(b.unixUsername))
    .map(({ nodeId, unixUsername, principalId, credentialId, privilege, status }) => {
      const credential = credentialById(policy, credentialId);
      const active = status !== 'revoked' && credential && isActive(policy, credential, now);
      return {
        node: nodeId,
        user: unixUsername,
        principalId,
        privilege: active ? privilege : 'none',
        sudoRule: active ? sudoRuleOf(unixUsername, privilege, executor) : '',
        keys: active
          ? [
              {
                credentialId,
                principalId,
                key: sshPublicKeyOf(credential.publicKey).key,
                options:
                  principalTypeOf(principalId) === 'service'
                    ? `restrict,command="${forcedCommandOf(unixUsername, executor)}"`
                    : '',
              },
            ]
          : [],
        removed: credentials
          .filter(({ id }) => !active || id !== credentialId)
          .map(({ publicKey }) => sshPublicKeyOf(publicKey).data),
      };
    });
};

/**
 * The managed block of an account.
 * @param {Array<{credentialId: string, key: string, options?: string}>} keys
 * @returns {string}
 * @memberof AuthSshAccess
 */
const managedBlock = (keys) =>
  [
    BLOCK_BEGIN,
    ...keys.map(({ credentialId, key, options }) => `${options ? `${options} ` : ''}${key} underpost:${credentialId}`),
    BLOCK_END,
    '',
  ].join('\n');

/**
 * The script that applies the plan of one account to its `authorized_keys` and its managed sudoers file, and checks
 * the result. It runs as root or as the account; only root changes a sudoers file. The `authorized_keys` file keeps
 * the account as owner, mode 600, in a mode 700 directory. A missing account is made only for an active binding, and a
 * revoked one needs none.
 * @param {{user: string, principalId: string, keys: object[], removed: string[], sudoRule?: string, dryRun?: boolean, file?: string,
 *   sudoers?: string}} params - `sudoRule`: the rule of {@link accessPlan}; `file`: the `authorized_keys` path, the
 *   account's `~/.ssh/authorized_keys` when empty; `sudoers`: the managed sudoers path.
 * @returns {string} A POSIX shell script for `sh -s`.
 * @memberof AuthSshAccess
 */
const authorizedKeysScript = ({
  user,
  principalId,
  keys,
  removed,
  sudoRule = '',
  dryRun = false,
  file = '',
  sudoers = sudoersPath(user),
}) => `set -eu
user=${shellArgumentFactory(user)}
file=${shellArgumentFactory(file)}
sudoers=${shellArgumentFactory(sudoers)}
rule=${shellArgumentFactory(sudoRule)}
if [ -z "$file" ]; then
  if [ ${keys.length ? 1 : 0} = 1 ] && ! getent passwd "$user" > /dev/null; then
    if [ ${dryRun ? 1 : 0} = 1 ]; then
      echo "${REPORT} plan managed=${keys.length} removed=0 changed=1 sudo=${sudoRule ? 1 : 0}"
      exit 0
    fi
    ${accountCommandOf({ principalId, user })}
    chown "$user:" "$(getent passwd "$user" | cut -d: -f6)"
  fi
  home=$(getent passwd "$user" | cut -d: -f6)
  if [ -z "$home" ] && [ ${keys.length ? 1 : 0} = 0 ]; then
    [ ${dryRun ? 1 : 0} = 1 ] || rm -f "$sudoers"
    echo "${REPORT} ${dryRun ? 'plan' : 'ok'} managed=0 removed=0 changed=0 sudo=0"
    exit 0
  fi
  [ -n "$home" ] || { echo "${REPORT} error account $user does not exist"; exit 3; }
  file="$home/.ssh/authorized_keys"
fi
dir=$(dirname "$file")
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cat > "$work/block" <<'UNDERPOST_ACCESS_BLOCK'
${managedBlock(keys)}UNDERPOST_ACCESS_BLOCK
cat > "$work/drop" <<'UNDERPOST_ACCESS_DROP'
${removed.join('\n')}
UNDERPOST_ACCESS_DROP
cat > "$work/managed" <<'UNDERPOST_ACCESS_MANAGED'
${keys.map(({ key }) => key.split(' ')[1]).join('\n')}
UNDERPOST_ACCESS_MANAGED
if [ -f "$file" ]; then cp "$file" "$work/current"; else : > "$work/current"; fi
awk -v drop="$work/drop" -v managed="$work/managed" -v count="$work/removed" '
  BEGIN { while ((getline line < drop) > 0) if (line != "") d[line] = 1
          while ((getline line < managed) > 0) if (line != "") m[line] = 1
          n = 0 }
  index($0, "${BLOCK_BEGIN}") == 1 { skip = 1; next }
  index($0, "${BLOCK_END}") == 1 { skip = 0; next }
  skip { next }
  { hit = 0
    for (i = 1; i <= NF; i++) { if ($i in d) { hit = 1; n++; break } if ($i in m) { hit = 1; break } }
    if (!hit) print }
  END { print n > count }
' "$work/current" | awk 'NF { for (; b > 0; b--) print ""; print; next } { b++ }' > "$work/kept"
cat "$work/kept" "$work/block" > "$work/next"
ssh-keygen -l -E sha256 -f "$work/kept" 2>/dev/null | awk '{ print "${REPORT} unmanaged " $2 }' || true
removed=$(cat "$work/removed")
if cmp -s "$work/current" "$work/next"; then changed=0; else changed=1; fi
held=""
if [ -f "$sudoers" ]; then held=$(cat "$sudoers"); fi
if [ "$held" = "$rule" ]; then sudo_changed=0; else sudo_changed=1; fi
if [ "$user" = root ] && command -v sshd > /dev/null 2>&1; then
  login=$(sshd -T -C user=root,host=localhost,addr=127.0.0.1 2> /dev/null | awk '$1 == "permitrootlogin" { print $2 }')
  echo "${REPORT} root-login \${login:-unknown}"
fi
for other in /etc/sudoers.d/*; do
  if [ "$other" != "$sudoers" ] && [ -r "$other" ] && grep -qs "^[[:space:]]*$user[[:space:]]" "$other"; then
    echo "${REPORT} unmanaged-sudo $other"
  fi
done
if [ ${dryRun ? 1 : 0} = 1 ]; then
  echo "${REPORT} plan managed=${keys.length} removed=$removed changed=$changed sudo=$sudo_changed"
  exit 0
fi
if [ "$sudo_changed" = 1 ]; then
  [ "$(id -u)" = 0 ] || { echo "${REPORT} error the sudoers file of $user needs root"; exit 5; }
  if [ -z "$rule" ]; then rm -f "$sudoers"; else
    printf '%s\n' "$rule" > "$work/sudoers"
    visudo -cf "$work/sudoers" > /dev/null
    install -m 0440 -o root -g root "$work/sudoers" "$sudoers"
  fi
fi
if [ "$changed" = 1 ]; then
  mkdir -p "$dir"
  chmod 700 "$dir"
  tmp=$(mktemp "$dir/.authorized_keys.XXXXXX")
  cat "$work/next" > "$tmp"
  chmod 600 "$tmp"
  if [ "$(id -u)" = 0 ]; then chown "$user": "$dir" "$tmp"; fi
  mv -f "$tmp" "$file"
  if command -v restorecon > /dev/null 2>&1; then restorecon -R "$dir" 2> /dev/null || true; fi
fi
awk 'index($0, "${BLOCK_BEGIN}") == 1 { p = 1 } p { print } index($0, "${BLOCK_END}") == 1 { p = 0 }' "$file" |
  cmp -s - "$work/block" || { echo "${REPORT} error the managed block of $file does not verify"; exit 4; }
echo "${REPORT} ok managed=${keys.length} removed=$removed changed=$changed sudo=$sudo_changed"
`;

/**
 * The report of one run of {@link authorizedKeysScript}.
 * @param {string} output
 * @returns {{ok: boolean, error: string, managed: number, removed: number, changed: boolean, sudoChanged: boolean,
 *   unmanaged: string[], unmanagedSudo: string[], rootLogin?: string}} `rootLogin`: the effective `PermitRootLogin` of
 *   the root account.
 * @memberof AuthSshAccess
 */
const reportLinesOf = (output) =>
  `${output ?? ''}`
    .split('\n')
    .filter((line) => line.startsWith(REPORT))
    .map((line) => line.slice(REPORT.length).trim());

const accessReportOf = (output) => {
  const lines = reportLinesOf(output);
  const error = lines.find((line) => line.startsWith('error '))?.slice(6) ?? '';
  const summary = lines
    .map((line) => /^(ok|plan) managed=(\d+) removed=(\d+) changed=([01]) sudo=([01])$/.exec(line))
    .find(Boolean);
  return {
    ok: !error && Boolean(summary),
    error: error || (summary ? '' : 'the script printed no report'),
    managed: Number(summary?.[2] ?? 0),
    removed: Number(summary?.[3] ?? 0),
    changed: summary?.[4] === '1',
    sudoChanged: summary?.[5] === '1',
    unmanaged: lines.filter((line) => line.startsWith('unmanaged ')).map((line) => line.slice(10)),
    unmanagedSudo: lines.filter((line) => line.startsWith('unmanaged-sudo ')).map((line) => line.slice(15)),
    ...Object.fromEntries(
      lines.filter((line) => line.startsWith('root-login ')).map((line) => ['rootLogin', line.slice(11)]),
    ),
  };
};

/** The sshd drop-in of root on a node with a service binding. sshd takes the first value it reads: `00-` comes first. */
const ROOT_LOGIN_DROP_IN = '/etc/ssh/sshd_config.d/00-underpost-root.conf';

/** The text of {@link ROOT_LOGIN_DROP_IN}: root takes keys with a forced command only. */
const ROOT_LOGIN_POLICY = 'PermitRootLogin forced-commands-only\n';

/** The line of {@link ROOT_LOGIN_DROP_IN} for the console accounts: they log in at the machine only. */
const consoleLoginPolicy = (accounts) => (accounts.length ? `DenyUsers ${accounts.join(' ')}\n` : '');

/**
 * The script that writes {@link ROOT_LOGIN_DROP_IN} and reloads sshd. A drop-in that `sshd -t` refuses is taken back.
 * It prints `root-policy changed=<0|1>` or `error <reason>`. The script of the root account reads the effective value.
 * @param {{consoleAccounts?: string[], dryRun?: boolean, file?: string, config?: string}} [params] - `consoleAccounts`:
 *   the accounts that sshd refuses; `config`: the main sshd configuration.
 * @returns {string} A POSIX shell script for `sh -s`.
 * @memberof AuthSshAccess
 */
const rootLoginScript = ({
  consoleAccounts = [],
  dryRun = false,
  file = ROOT_LOGIN_DROP_IN,
  config = '/etc/ssh/sshd_config',
} = {}) => `set -eu
file=${shellArgumentFactory(file)}
config=${shellArgumentFactory(config)}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
printf '%s' ${shellArgumentFactory(ROOT_LOGIN_POLICY + consoleLoginPolicy(consoleAccounts))} > "$work/policy"
grep -Eq '^[[:space:]]*Include[[:space:]]+/etc/ssh/sshd_config\\.d/\\*\\.conf' "$config" ||
  { echo "${REPORT} error $config includes no /etc/ssh/sshd_config.d/*.conf"; exit 3; }
changed=0
if ! cmp -s "$work/policy" "$file" && [ ${dryRun ? 1 : 0} = 0 ]; then
  [ "$(id -u)" = 0 ] || { echo "${REPORT} error the root login policy needs root"; exit 5; }
  if [ -f "$file" ]; then cp -p "$file" "$work/previous"; fi
  install -m 0600 -o root -g root "$work/policy" "$file"
  if ! sshd -t > /dev/null 2>&1; then
    if [ -f "$work/previous" ]; then cp -p "$work/previous" "$file"; else rm -f "$file"; fi
    echo "${REPORT} error sshd -t refuses the root login policy"
    exit 4
  fi
  command -v restorecon > /dev/null 2>&1 && restorecon "$file" || true
  if systemctl is-active -q sshd 2> /dev/null; then systemctl reload sshd; fi
  changed=1
fi
echo "${REPORT} root-policy changed=$changed"
`;

/**
 * The report of {@link rootLoginScript}.
 * @param {string} output
 * @returns {{ok: boolean, changed: boolean, error: string}}
 */
const rootPolicyReportOf = (output) => {
  const lines = reportLinesOf(output);
  const error = lines.find((line) => line.startsWith('error '))?.slice(6) ?? '';
  const summary = lines.map((line) => /^root-policy changed=([01])$/.exec(line)).find(Boolean);
  return {
    ok: !error && Boolean(summary),
    changed: summary?.[1] === '1',
    error: error || (summary ? '' : 'the script printed no report'),
  };
};

export {
  ROOT_LOGIN_DROP_IN,
  ROOT_LOGIN_POLICY,
  accessPlan,
  accessReportOf,
  accountCommandOf,
  authorizedKeysScript,
  forcedCommandOf,
  rootLoginScript,
  rootPolicyReportOf,
  sudoRuleOf,
  sudoersPath,
};
