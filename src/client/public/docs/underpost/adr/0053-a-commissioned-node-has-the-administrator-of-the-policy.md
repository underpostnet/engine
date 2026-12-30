# ADR 0053 — A commissioned node has the administrator of the policy

## Status

Accepted for the code on 2026-12-23. A virtual machine was installed with it. No physical machine is commissioned with
it yet.

## Context

- An installed node had no login on its console: `root` is locked, and no person had an account.
- `auth reconcile` writes the key and the sudoers file of a bound account, and fails when the account does not exist.
  Each account was made by hand on its node.
- The plan directory goes from the controller to the machine over HTTP on the management LAN.
- The passphrase of an SSH key opens a file of the workstation. A Unix password has a hash on each node.

## Decision

1. **The policy names the accounts.** The system provider makes each account that an active binding of the node names,
   but `root`, with the sudoers file that `auth reconcile` keeps. The signed plan binds that script.
2. **One administrator is necessary.** A spec with no `break-glass` binding on the node is refused before the plan.
3. **The password is new and typed.** The build asks for it twice on the terminal and keeps only its SHA-512 crypt hash.
   It is never the passphrase of a key: a hash on a node lets a thief of the disk try that passphrase.
4. **The hash is sealed.** The `console` artifact of the plan holds the hashes, encrypted with the session token. Only
   the boot medium and the authority hold the token, so the LAN and the controller see no hash. The plan binds the
   SHA-256 of the sealed file.
5. **The file gives a password, never a privilege.** A user that the policy does not bind, from `--console-account`,
   gets an account with no `sudo`.
6. **SSH is unchanged.** It takes keys only. The key of the administrator works after the enrollment.
7. **A later binding gets its account too.** `auth reconcile` makes the missing account of an active binding, with the
   command of the installer and no password. The signed policy is the one source of the accounts of a node.

## Consequences

- The administrator can log in on the console before the enrollment, and when the network of the node fails.
- Each build of a boot medium needs a terminal.
- An NFS root gets its logins from the build of its release:
  [ADR 0062](0062-the-release-of-an-nfs-root-holds-its-console-logins.md).
- A plan of schema 5 is refused: the node needs a new plan.
