# ADR 0033 — Unified access control: one principal registry enforced at each provider

## Status

Accepted for the code on 2026-12-08; superseded in part by
[ADR 0034](0034-global-cli-authorization-and-root-workstation-authority.md) (roles, policy signers, operation
registry). It supersedes the policy schema, the policy roles, the audit mode and the SSH registry of
[ADR 0032](0032-identity-policy-trust-anchor-and-operation-authorization.md). The trust anchor, the
anti-self-enrollment rule, the revocation rules and the signer purposes of ADR 0032 stay. The tests use real SSH
signatures and an unprivileged `sshd` on `127.0.0.1`. No host, node, cluster or remote changed.

## Context

- The policy of ADR 0032 checked selected `private-release` phases only. OpenSSH accepted each key of an account
  whatever the policy said: a revoked person could still log in.
- `conf.users.json` was a second registry of accounts and keys. `ssh --user-add` made a private key on the target,
  copied it into `engine-private`, and gave the account `NOPASSWD: ALL`.
- To register one user took seven commands: principal, credential, role, grant, sign, link and sync.
- The policy started in `audit` or `absent` mode, where a production operation was not refused.
- The operator linked keys and forwarded an SSH agent to the control host for each release.

## Decision

1. **One registry.** `conf.identity.json` (schema 2) holds one record per principal, with its keys, its accounts
   (`node`, `user`) and its grants. Groups, policy roles, stored fingerprints and the enforcement field are gone.
2. **Provider enforcement.** `identity reconcile` writes one managed block in the `authorized_keys` of each account,
   here or over SSH, and removes each other key the policy knows from the whole file. A key the policy does not know
   stays and is reported. OpenSSH then refuses a revoked key. `allowed_signers` stays a signature verifier.
3. **One SSH resolver.** `Underpost.ssh.resolveConnection` resolves a node document to its hub or WireGuard management
   address, then to an account of the policy whose `ssh-login` key is linked on this host. Every SSH consumer uses it.
   The deprecated `conf.users.json` answers only while a host has no policy. Nothing writes it, and a new cluster gets
   none.
4. **Machines stay machines.** A WireGuard peer and a node role are machine identities. The policy names a node; it
   copies no WireGuard key and no capability.
5. **Built-in roles.** `private-release-operator` and `private-release-approver` are code. A grant names its deploy
   ids. A role exists only where an operation gate uses it: SSH, Kubernetes and GitHub keep their own authority.
6. **Fail closed.** A production phase refuses a policy that is `absent`, `invalid`, or not applied on the host. There
   is no audit mode.
7. **Concise operations.** `bootstrap` creates the first policy on the workstation that holds the policy key.
   `user-add` composes keys, accounts and grants into one signed revision. A release needs no identity command.
8. **Separate signers.** A `user:` principal approves a plan with its `release-approval` key. `approve --node` signs
   on the workstation and sends the signature; the key never leaves the workstation, and no agent is forwarded. A
   `service:` principal signs the manifest with a key linked once on the control host.
9. **Accounts are not privileges.** `ssh --user-add` creates the account and its `~/.ssh` only. It gives no group and no
   `sudo` by default, makes no key and writes no registry.

## Consequences

- Two hosts must be prepared once: `bootstrap` on the workstation, and `trust-install` and `link` on the control host.
- A key rotation takes two revisions: the connection that `reconcile` uses must stay valid until the new key works.
- `doctor` lists what the policy cannot stop: unrestricted `sudo`, a readable `admin.conf` and a cluster-admin
  kubeconfig. A root or unrestricted `sudo` account stays a trusted host administrator.
- Kubernetes access is still the kubeconfig of the scope account. A least-privilege release identity and its RBAC are
  open work; until then the policy does not control `kubectl`.
- The provider test skips where `/usr/sbin/sshd` is absent.
