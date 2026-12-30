# ADR 0064 — The policy names the person accounts of a node

## Status

Accepted for the code on 2026-12-25. It extends
[ADR 0053](0053-a-commissioned-node-has-the-administrator-of-the-policy.md) to each node in service.

## Context

- The policy owned the accounts of its principals only. The console user of `--console-account` and the user of an old
  installer were in no document.
- The nodes had different users. One had the user `maas` of its installer, with a password. Others had a console user.
- No command showed the Unix accounts of a node outside the cluster.

## Decision

1. **The policy declares them.** Its section `hostAccounts` holds the console accounts and the retired accounts of every
   node, and the same two lists for a single node. The section of the node wins over the one of the fleet, and an active
   binding wins over both. `auth accounts add` and `auth accounts retire` sign a change, and the last one wins.
2. **`auth reconcile` applies them**, so each sync does. It makes each console account with no password, and takes it out
   of each group with host privilege. Then it removes each retired account.
3. **Only a declared account leaves.** An account that the policy does not name is reported and stays. A system account
   and an account that runs a process stay too, with the reason. The home of a removed account stays, owned by root.
4. **A console account never uses SSH.** It has a password, and sshd refuses it with `DenyUsers`.
5. **A password is no part of the policy.** `wireguard --sync --console-account <file>` sends the hashes as the body of a
   request. The signed arguments hold the digest of the body. No argument, log or commit holds a hash.
6. **The authority node is not included.** It is the workstation of a person, with its own accounts.
7. **One list.** `auth accounts list` shows the accounts of a node, their sudo and password state, and how each one differs
   from the policy. The cluster status uses the same rows.

## Consequences

- One human account of a node has unrestricted `sudo`: the `break-glass` binding. Each service account keeps its one
  rule, for the executor with no argument. Without that rule the fleet cannot reach the node.
- A sync with no `--console-account` changes no password.
