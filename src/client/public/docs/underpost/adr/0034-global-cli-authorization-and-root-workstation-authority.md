# ADR 0034 — Global CLI authorization and the root-workstation authority

## Status

Accepted for the code on 2026-12-09, amended the same day (pass 2: scoped grants, fleet reconcile, host-key pins, no
shared Kubernetes token) and on 2026-12-10 (pass 3: the executor, signed requests, freshness tiers, service
principals, the use-case boundary; pass 4: the private fleet pair, authority-only publication, the deployment
inventory, one CD principal per repository, instance scopes, executor actions per binding; pass 5: no container
authority, workload identities, the refused public push, product command operations, one explicit branch pair, the
private-release runner; pass 5 closure: verified workload tokens, signed destructive confirmations, and the runner
boundary of [ADR 0035](0035-private-release-trust-zones.md)). The fleet cutover is not done: production stays NO-GO
until it is. It supersedes the role model, the policy signers and the operation registry
of [ADR 0033](0033-unified-access-control.md). The managed `authorized_keys` block, the revocation rules and the
signer purposes of ADR 0033 stay. The tests use real SSH signatures and an unprivileged `sshd` on `127.0.0.1`.

## Context

- `node bin cron dd-cron vultr` ran as `root` and as `admin`. Only `private-release` asked the policy anything: no
  other command was in the operation registry.
- Two roles existed, both of private release. Cluster, host, network, data, secret and baremetal operations had none.
- Any key in the trust anchor could sign the policy. The trust anchor and the applied state were files of the user,
  so a user could replace the trust its own commands were checked against.
- `ssh --start` authorized a default key and granted `NOPASSWD: ALL`; `ssh --generate` wrote a private key into
  `engine-private`.
- `cluster --chown` copied `admin.conf` into the kubeconfig of the invoking account. `kubectl` then bypassed every
  check.
- `--profile LIVE_CLUSTER` read as "Full access", an execution mode easy to take for a permission.
- Every SSH connection skipped the host-key check, and the fleet sync logged in with one shared key from
  `engine-private`.
- After pass 2 the fleet key opened a root shell, and a one-hour session it wrote into the profile of root authorized
  every root process of the node. CD, the event dispatcher and the backup job ran as root with `sudo -n bash -lc`. A
  module imported outside the CLI ran with no decision, and a node trusted a policy it had only checked locally for 30
  days.

## Decision

1. **One authority.** Unix `root` (uid 0) on one workstation node is the only implicit administrator. The policy
   records its node, its machine digest (`/etc/machine-id` with the node id) and its master key. `auth bootstrap`
   creates it once, after the operator confirms the fingerprint out of band. Root on another node, `admin` on the
   workstation and a copied node name get nothing. The master key signs every revision.
2. **System trust.** The trust anchor and the master key link are in `/etc/underpost/auth`, the applied state in
   `/var/lib/underpost/auth`. Only root writes them; a file another user owns or can write is refused.
3. **Account bindings.** Every other actor is `(nodeId, unixUsername)` → exactly one active `ssh-login` key → grants.
   Each grant is one role with its own explicit scope (`deployIds`, `environments`, `nodeIds`); the scope of one grant
   never extends another. One account on one node has one binding. An empty scope, a missing scope dimension or a
   wildcard grants nothing. Key rotation replaces the key in one revision. The policy is schema 4.
4. **Sessions.** `auth login` proves the login key by signing a short-lived session (8 h; 1 h for a service) of one
   account, owner-only. The session names its id, the authorization protocol, the policy digest and the digest of the
   operation catalog: a new policy revision, another catalog, a revoked key or a changed binding ends it; a package
   version alone does not. A service principal with a linked key file logs in by itself. No command writes a session
   for another host.
5. **One operation catalog.** `server/auth/operation-registry.js` maps each command route, verb and option to
   operations. Each operation has a class (`local-development`, `provider-managed`, `operational-protected`,
   `read-only-operational`), an effect, a provider, a risk, its scope dimensions, its node capabilities and the roles
   that grant it. The permission of an operation is its id. The catalog defines 14 roles. A product CLI declares the
   operation of each of its commands in its catalog (`capabilities.commands`); the deployment inventory resolves each
   product call of a deploy script through it and fails on an unresolved or dynamic call.
6. **One guard, one use-case boundary.** The `preAction` hook of the CLI resolves the operations of the selected
   action and decides each one before the action runs. A local-development invocation reads nothing. A denial prints
   one JSON record, writes the decision journal and exits 3. An allowed decision enters a context for the process; the
   public API refuses each protected use case without it, and a program that imports the API decides with
   `Underpost.auth.authorizeProcess`. A nested `underpost` call is decided again. No container is an authority, and
   a systemd PID 1 alone proves no host. A container is a workload only when it presents a projected ServiceAccount
   token that verifies offline against a cluster the policy pins, with the pod uid it runs in, for a workload the
   policy registers. A workload runs only its registered operations, each marked `workload`, inside its scope; any
   other container is unknown. A push to the public engine on its default branch is refused to every actor.
7. **Provider projections.** `auth reconcile`, as root on one host, applies the policy and writes each binding of that
   node into OpenSSH (one managed key) and sudoers: `none`; `executor` for a non-root service account, the executor
   with no argument; `break-glass` for a person, a password-checked unrestricted rule outside the policy. The key of
   a service binding is forced to the executor (`restrict,command=`). Unknown keys and sudo rules are reported, never
   removed; a node that holds one is not converged, nor a node whose service root is not `forced-commands-only`.
   `ssh --start` and `ssh --user-add` authorize no key and grant no sudo.
8. **The executor.** `/usr/local/libexec/underpost/exec`, which reconcile installs when the Node binary of root and
   the checkout belong to root, is the only thing a service key reaches. Each request but `status` carries an
   assertion that the login key of the binding signs: node, account, key, policy and catalog digests, protocol,
   action, operations with scope, argument digest, request id; it lives five minutes and runs once. The executor
   decides each operation, journals it and runs fixed programs with argument vectors. Its CLI children act as the
   binding of the request, inside its scope, through a root-only delegation that ends with the request. The binding
   key signs both the login and the request, in separate signature namespaces: one key per binding, never the master
   key.
9. **Fleet reconcile.** The authority runs `wireguard --sync`. Root on each fleet node is bound to `service:fleet-sync`
   (role `fleet-sync-operator`, the convergence operations only), whose key stays root-only on the workstation. The
   fleet runs the private control plane (`engine-control-private`) with `engine-private`, never the public engine. The
   sync takes one explicit branch and both expected commits, infers none, and pins them with the policy and the
   catalog; converges the canary first, one node
   at a time; stops at the first failure; and on each node switches the pair, checks it with the new code or restores
   the prior pair, reconciles, confirms the policy and runs the role steps.
10. **Freshness tiers.** The authority confirms the policy of a node when it applies it there or when a fleet-sync
    request names the digest the node applied. An account acts only while that confirmation is younger than the tier
    of the operation: 7 days to read, 24 hours to write, 1 hour for credential, destructive and authority operations.
    Local, provider-managed and renewal operations need none. An offline node keeps a revoked grant until the tier
    expires.
11. **Service principals.** Each CD repository, the event dispatcher, the backup job and the edge egress job each
    have a principal, a non-root account and a key where they run. Each service binding names the executor actions it
    may request. A CD workflow sends one `deploy-target` or `deploy-instance` request; its job token only reads its
    repository. `release --deployment-inventory` derives each CD principal, its least grants and its scope
    (`instanceIds` for one instance family) from `dd.routes` and the deploy configuration, and fails on a gap or on a
    CD job without one repository guard. The dispatcher runs as `underpost-event`. Each CronJob mounts the key of its
    own job and no ServiceAccount token. `service:private-release-runner` runs one stage of a private release per
    request (`private-release`): a fixed stage, ids, nodes and the approved plan digest, no argument vector. Only the
    authority sends it, with a key that stays on the workstation.
12. **Host keys.** Each node document pins the SSH host keys of its machine (`wireguard --node-config` records them).
    Every connection checks the host key strictly; `StrictHostKeyChecking=no` is gone.
13. **Kubernetes.** Only root holds the cluster credential. `cluster --chown` gives `admin.conf` to root and nothing to
    a routine account; no shared operator token exists. A workload uses its own ServiceAccount.
14. **Rotation.** `auth authority stage` signs a revision that names the successor key; each host that applies it
    trusts both keys. `auth authority commit` is signed by the successor and retires the old key for good.
15. **Audit.** Each decision and the outcome of each allowed invocation or request go to the journal of the account
    and to syslog (`authpriv`), with the policy and catalog digests and the request id; never an argument value.
16. **Execution profiles grant nothing.** The global option is `--execution-profile`. `LIVE_CLUSTER` permits every
    side-effect class; `auth` decides who acts.
17. **Destructive confirmation.** An operation the catalog marks `confirmation` runs only with a confirmation the
    master key signed for one principal, node, command line, scope, policy and catalog. It expires within 30 minutes,
    and only a root process (root, or the CLI the executor starts) uses it, once. Every actor needs it, the authority
    too.

## Consequences

- Every protected command is denied on a host with no trust anchor, and for every account without a binding.
- `identity` is gone; `auth` is the one command surface. No command reads a key from `engine-private`: a connection
  takes the linked key of its binding, an explicit key path, or the projected Secret of a pod. An NFS root trusts no
  operator key: its node takes only the one-time commissioning key of its signed plan.
- The one-time move of the fleet to this decision is a standalone script outside the CLI (`auth-cutover.sh`): it uses
  the old access only to enroll the new one, revokes the old keys after the services pass under their own identity,
  and is deleted when its verify phase passes. No migration code is in the CLI.
- A remote shell command is gone from the fleet: `--cmd` takes CLI words, remediation sends CLI vectors and fixed
  diagnostics. No CD workflow reaches a host over SSH and sudo: the instance CDs send `deploy-instance`, and the
  release CD only dispatches the image workflow of its repository.
- The public engine changes only through a merged pull request. `private-release publish-control-plane` projects
  one reviewed engine commit into a named branch of the private control plane, and only the authority runs it. That
  commit need not be in the public engine: public integration is a later, separate gate.
- Every account with unrestricted sudo, `admin` on the workstation included, is a host administrator outside the
  policy. OpenSSH, sudoers, the executor and the root-only cluster credential are the boundary; the guard is the
  decision point and its journal.
- A human operator who needs Kubernetes runs as root on the control node or the workstation; no scoped Kubernetes
  helper for a routine account exists yet.
