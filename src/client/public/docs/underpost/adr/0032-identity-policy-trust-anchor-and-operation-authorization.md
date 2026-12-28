# ADR 0032 — Identity policy, host trust anchor and operation authorization

## Status

Accepted for the code on 2026-12-08. It amends decision 7 of
[ADR 0031](0031-connected-private-release-builds.md): the release trust root is a projection of a verified policy, not
a file the operator writes by hand. The tests use real SSH signatures and local files. No host, node, cluster or
remote changed. [ADR 0033](0033-unified-access-control.md) supersedes its policy schema, roles, audit mode and SSH
registry; the trust anchor and the signer purposes stay.

## Context

- The private-release runbook asked the operator to create `release/allowed_signers` with `install`, `printf` and
  `chmod`. Any line in that file could approve or sign a release: the file did not know the purpose of a key.
- The plan recorded the Unix account as its `actor`. One shared account cannot name the person who acted.
- Node roles gate machine functions. No contract said which person may request an operation, for which scope.
- WireGuard peers, SSH connections, Kubernetes credentials and GitHub permissions are separate identities. A new model
  must not merge them.

## Decision

1. **One identity policy.** `engine-private/deploy/conf.identity.json` holds principals, public credential metadata
   by purpose, roles and scoped bindings. It holds no private key, key path, WireGuard key, Kubernetes rule or GitHub
   permission.
2. **A host trust anchor.** `<config root>/identity/trust_anchor` holds the policy signers of the host. The operator
   installs each signer with its fingerprint, read over a second channel. A policy is trusted only when an anchored
   key signed it in the namespace `underpost-identity-policy`. The anchor never reads a key from the policy, so a key
   the policy enrolls cannot authorize itself. The last signer stays: rotation adds the successor first.
3. **Projections.** `identity sync`, and each release phase, writes `release/allowed_signers` from the verified policy:
   active credentials of active principals, sorted, owner-only, through a rename. It refuses an entry it did not write
   until the operator reviews it.
4. **Monotonic policy.** The host records the revision, digest and revoked keys it applied. An older revision, a
   changed policy of the applied revision and a revoked credential that returns make the policy `invalid`.
5. **One operation registry.** `server/identity/operations.js` maps each authorized operation to its permission, node
   capabilities, scope dimensions and provider. A role groups registry permissions only.
6. **Decision as an intersection.** An operation needs an active actor, a binding with the exact scope and the node
   capabilities. An absent scope grants nothing; a value is never a wildcard. A signed release document needs a key of
   its purpose: `release-approval` for the plan, `release-manifest-signing` for the manifest and a bundle. The SSH
   namespace stays `underpost-release`; the purpose check reads the key that the signature carries.
7. **Staged enforcement.** With no trust anchor, decisions are recorded and nothing is enforced. A verified policy
   enforces in `enforce` mode, or the listed operations in `audit` mode. An invalid policy denies everything.
8. **Actor and executor.** The executor is the scope account and node. The actor is the one principal the policy maps
   that account to, or the principal of a signing key. The plan records the actor; the manifest records the actor,
   executor, signer credentials and policy revision.
9. **A capability for release execution.** `release-execution` belongs to the control role: plan, acquire,
   dependencies, build and transfer run there.

## Alternatives considered

- **Open Policy Agent, SPIFFE/SPIRE or an SSH certificate authority.** Not taken: one control host and a few operators
  need no policy server. The registry and the decision function are the seam where one can come later.
- **Separate SSH namespaces for approval and manifest signing.** Deferred: existing signatures use
  `underpost-release`. The purpose check gives the same separation with no new namespace.
- **The trust anchor in `/etc/underpost/trust`.** Not taken: the release account can run `sudo`, so a root-owned file
  adds no boundary, and the config root keeps the existing scope rules.
- **Node-specific capability grants.** Not taken: no node needs a capability that its role does not hold.

## Consequences

- A release step on a host with a verified policy needs a grant for its actor. The first policy should run in `audit`
  mode until the decision journal shows only allowed decisions.
- Revoking a key stops each release whose plan it signed: the release is planned again.
- `conf.users.json` keeps `credentialId` and `nodeId` when a command rewrites it. `identity doctor` checks them; the
  connection lookup still matches the host address.
- Kubernetes RBAC still authorizes each API call. A user who can read a cluster-admin kubeconfig bypasses the CLI
  check: the OS boundary of that file is the security boundary.

## Verification

- `test/underpost/unit/identity-policy.test.js`: keys and signatures, schema, rollback and revocation, scopes with no
  wildcard, shared accounts, node capabilities, signer purposes and enforcement.
- `test/underpost/integration/security/identity.test.js`: the trust anchor, policy signatures, self-enrollment,
  the projection, revocation and rollback, key purposes and local credentials, with real `ssh-keygen`.
- `test/underpost/integration/network/node-capability.test.js`: `release-execution` belongs to the control role
  alone.
