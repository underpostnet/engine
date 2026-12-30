# Manage SSH access

An account binding of the policy owns SSH access. One Unix account on one node has one binding, and the binding holds
exactly one `ssh-login` key, its grants and its sudo state. `node bin auth reconcile`, which `wireguard --sync` runs on
every node, writes each binding of the node into the `authorized_keys` and the sudoers file of its account, and
OpenSSH and sudo enforce it. [Identity and authorization](../reference/identity-and-authorization.md) is the
reference.

| Concern                          | Owner                                                         |
| -------------------------------- | ------------------------------------------------------------- |
| Who may log in, to which account | the account bindings of `conf.identity.json`                  |
| The key that logs in             | the owner of the key: a workstation, or the host of a service |
| Sudo on the account              | the `privilege`: `none`, `executor` (service), `break-glass`  |
| What a service key can run       | the executor of the node only, one signed request at a time   |
| Which host answers               | the `sshHostKeys` its node document pins                      |
| Where a node is                  | its document under `deploy/nodes/` and its WireGuard peer     |

Only the root-workstation authority changes the policy: run each `auth users` command as root on that workstation.

## Give a person SSH access to a node

1. The person makes a key on their workstation and sends the `.pub` file. The private key never leaves it.

   ```bash
   ssh-keygen -t ed25519 -f ~/.ssh/underpost-login
   ```

2. The authority binds the account with one scoped grant, in one signed revision. Check it with `--dry-run` first.

   ```bash
   node bin auth users add user:alice --node worker-01 --user alice --ssh-key underpost-login.pub \
     --grant cluster-viewer --scope nodeIds=worker-01 --dry-run
   node bin auth users add user:alice --node worker-01 --user alice --ssh-key underpost-login.pub \
     --grant cluster-viewer --scope nodeIds=worker-01
   ```

3. Commit and push `engine-private`, then sync the fleet. The sync runs `auth reconcile` on each node, which makes the
   Unix account when it is missing.

   ```bash
   node bin wireguard --sync --nodes worker-01
   ```

4. On the node, the person logs in to the CLI with the same key:

   ```bash
   node bin auth login --key ~/.ssh/underpost-login
   node bin auth whoami
   ```

Without `--ssh-key` the binding takes the one active login key of the person. A second key for the same account is
refused. Give a binding one more grant, or more scope values of a grant, with
`auth users grant`. Give an account sudo only as `--privilege break-glass`: a host administrator outside every
restriction of the policy, who types a password for each sudo session.

## Open a session on a node

A person logs in by node id. The command takes the account binding of this user, the login key linked on this host and
the pinned host key of the node document:

```bash
node bin ssh worker-01                  # the one account your bindings give you there
node bin ssh worker-01 --user alice     # when you have more than one
```

It refuses a service binding, and it never asks for a password or tries another key. `--user` is the only option with a
node id. An exit code of 255 is a connection that `ssh` refused or could not open: the command names what to check.

An administrator has `--privilege break-glass`: `sudo <command>` asks for the password of the Unix account. A
commissioned node takes that password at its installation (see
[Log in on the machine](manage-baremetal-hosts.md#log-in-on-the-machine)). On another node the operator sets it with
`passwd <account>`. The MAAS administrator is an account of
MAAS only: never use its name or password on a node.

## Standardize the accounts of the fleet

Each node has three kinds of Unix users, and the policy names each one:

| Kind       | User                                     | `sudo`                          | SSH | Password                   |
| ---------- | ---------------------------------------- | ------------------------------- | --- | -------------------------- |
| `operator` | the human binding, `underpost-operator`  | all commands, with its password | key | for `sudo` and the console |
| `console`  | the console account, for example `admin` | none                            | no  | for the console            |
| `service`  | `underpost-event` and the other services | the executor only               | key | none                       |

1. Declare the console account and the user that each node removes. Each command signs one revision of the policy:

   ```bash
   node bin auth accounts add admin
   node bin auth accounts retire maas
   ```

2. Commit and push `engine-private`, then sync the fleet. The sync makes the console account, takes it out of the groups
   with privilege, and removes the retired users. `--console-account` also sets the passwords of the file:

   ```bash
   node bin wireguard --sync --config-only --console-account /root/underpost-machine-admin
   ```

3. List the users of each node. `STATE` is `ok`, or it says how the user differs from the policy:

   ```bash
   node bin wireguard --cmd 'auth accounts list'
   node bin wireguard --cmd 'auth accounts list --field node,user'
   ```

The file has one `<user>:<SHA-512 crypt hash>` line for each user, and only root reads it. It can name the console account
and the administrators. Without the option, a sync changes no password.

- A retired user that runs a process stays, and the sync says so. Close its session, then sync again.
- The home of a removed user stays, and root owns it. Look at it before you delete it.
- A user that the policy does not name stays, and shows as `not in the policy`.
- The workstation of the authority keeps its own users.

### Add or retire a user of one node

`--node` names the one node of the declaration, and `--nodes` the one node of the sync:

```bash
node bin auth accounts add guest --node hp-envy-iso-ram-rocky9
node bin auth accounts retire guest --node hp-envy-iso-ram-rocky9
```

Commit and push `engine-private` after the declaration, then run
`node bin wireguard --sync --config-only --nodes hp-envy-iso-ram-rocky9`.

- The last declaration wins. One for a node wins over the one of the fleet, and a new one for the fleet replaces it.
- `add` gives a login at the machine only. For a login with a key, use [`auth users add`](#give-a-person-ssh-access).
- `retire` refuses an account of a principal. End its binding first with `auth users revoke`, then retire it.
- `wireguard --cmd` reads the users and changes none: a node takes its accounts from the signed policy only.

## Give a service its own access

A service never shares a key, an account or a session with a person or another service.

1. Make the key of the service where the service runs: in the home of the account for a daemon, in the secret store of
   the CI for a workflow, in the host configuration of root for a CronJob. A daemon needs its account first:
   `node bin ssh --user-add --user <account> --disable-password` on its node.

2. The authority binds it with `--privilege executor` and the grants the service needs, in one signed revision:

   ```bash
   node bin auth users add service:cd --node localhost.localdomain --user underpost-cd --privilege executor \
     --ssh-key underpost-cd.pub --grant workload-operator --scope deployIds=dd-core --scope environments=production
   ```

3. Commit and push `engine-private`, then `node bin wireguard --sync`. Reconcile makes the account when it is missing,
   with no password, and writes the key with
   `restrict,command="sudo -n /usr/local/libexec/underpost/exec"` and the sudo rule of the executor only.

4. The service sends requests, never commands. A CD workflow runs `bin/request.js` with its secrets
   (`SSH_HOST`, `SSH_PORT`, `SSH_USERNAME`, `SSH_PRIV_KEY`, `SSH_KNOWN_HOSTS` with the pinned host key of the node):

   ```bash
   node packages/underpost-cli/bin/request.js --host "$SSH_HOST" --user underpost-cd --key key \
     --known-hosts known_hosts --action deploy-target \
     --args '{"deployId":"dd-core","operation":"sync-deploy","deploymentId":"","environment":"production"}'
   ```

A login with that key runs only the executor: `ssh underpost-cd@node id` prints the refusal of the executor, and a PTY
or a forwarding is refused.

## Converge and confirm the fleet

```bash
node bin wireguard --sync --canary hp-envy-iso-ram-rocky9 --dry-run
node bin wireguard --sync --canary hp-envy-iso-ram-rocky9
node bin wireguard --sync --confirm                       # renews the confirmation only
node bin wireguard --sync --cmd 'auth whoami'              # CLI words, decided on each node
```

Run them as root on the workstation, from a checkout whose `engine-private` is the pushed tip of its branch. The
fleet stops at the first node that fails; the nodes after it are not run.

## Rotate a key

`auth users rotate-key` replaces the key of a binding in one revision. The old key is revoked when no other binding uses
it, and a revoked key never returns.

```bash
node bin auth users rotate-key user:alice --node worker-01 --user alice --ssh-key underpost-login-2.pub
node bin wireguard --sync --nodes worker-01
```

The session of the old key ends at the new revision: the person logs in again with the new key.

## Revoke access

```bash
node bin auth users revoke user:alice --reason "left the team"                                # the principal
node bin auth users revoke user:alice --node worker-01 --user alice --reason "moved"           # one binding
node bin auth users revoke user:alice --node worker-01 --user alice --grant cron-operator      # one grant
node bin wireguard --sync
```

`reconcile` empties the managed block of a revoked binding and removes its sudoers file. A key or a sudo rule that
the policy does not know stays, and the report names it (`unmanaged`, `unmanaged-sudo`) and marks the node not
converged: classify it as a binding or as recorded break-glass access, then remove it by hand.

## Check a node

As root on the node:

```bash
node bin auth reconcile --dry-run
node bin auth doctor
```

For every node of the cluster, from the workstation, as root:

```bash
node bin cluster lifecycle status
```

For the Unix users of every node, also the ones outside the cluster, use
[`auth accounts list`](#standardize-the-accounts-of-the-fleet).

The `Host access` part of the cluster status compares each node with the policy: the account, its shell, home and password state, the modes of
`~/.ssh`, the bound key, the sudoers rule, and the `AllowUsers`, `AllowGroups` and root login settings of sshd. An
account that no binding names is a warning. The command changes nothing.

## Reach a node from the CLI

`Underpost.ssh.resolveConnection` resolves a node document to its hub or WireGuard management address, then to the
binding on that node whose login key this user linked here (`auth login` or `auth link`). `Underpost.ssh.runRequest`
sends a request to the executor over that connection: the fleet sync, event remediation, the backup and egress jobs. A
person's binding logs in with a shell: image transfers and private release use it. Every connection checks the host
key strictly against the pins of the node document.

```bash
node bin wireguard --connect-uri --nodes worker-01
```

## Pin the host key of a node

`node bin wireguard --node-config` on the machine records its SSH host keys in its node document. Commit and push
`engine-private`. After a reinstall, run it again: a changed host key fails every connection until the document holds
the new key. A host outside the fleet, such as a new machine, needs its key in `~/.ssh/known_hosts` of the account that
connects: read the fingerprint on its console and compare it with `ssh-keyscan -t ed25519 <host> | ssh-keygen -lf -`.

## The local SSH service

`node bin ssh --start --user <account>` starts and hardens the SSH service of this host for an existing account. It
refuses a missing account, authorizes no key and grants no sudo. `--user-remove` removes the account and its sudoers
files.

## Keys in `engine-private`

A private key file in `engine-private` is a key in a shared repository: treat it as exposed, also after you delete it,
because the history keeps it. Revoke it on every host and provider; deleting the file revokes nothing. `auth doctor`
names each one that Git tracks; an ignored file is not in the repository. While the current tree holds one, no new node
can be commissioned: its first pair would carry the key. No command reads a key from `engine-private`: a connection takes the linked key of its binding, an
explicit key path, or the projected Secret of a pod.
