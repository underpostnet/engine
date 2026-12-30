# ADR 0051 — A release plan owns the host dependencies of its product

## Status

Accepted for the code on 2026-12-22. No node has synced or prepared a context with it yet. It adds a stage to
[ADR 0035](0035-private-release-trust-zones.md) and [ADR 0048](0048-a-private-release-stage-runs-as-a-supervised-operation.md),
and it amends the plan of [ADR 0030](0030-private-release-manifest-and-control-plane-source.md).

## Context

- A fleet sync installed the packages of every product catalog in the one checkout of each node. The hub and the
  workers received the packages of `dd-cyberia`, also for a release of `dd-core`.
- The control checkout holds the authority of the fleet. Product packages shared its `node_modules`, so a product
  could change a dependency of the Core CLI.
- A registry outage or a defective product package stopped the sync of a valid control plane.
- The deploy of `dd-cyberia` needs product packages on the control host for one read: `validate-domains`.

## Decision

1. **A sync installs the Core CLI only.** The executor stages the pair, runs `npm ci` in the stage, checks the catalog
   and the policy there and activates the stage by rename. It links the active packages when the lockfile, the
   manifests and the toolchain did not change, so that sync reads no registry.
2. **A product declares its host operations.** `capabilities.hostOperations` of the catalog names each command, its
   release component and the environment keys it reads. A secret that is only checked is passed as `set`.
3. **The plan binds the execution context.** Plan schema 3 holds `executionContexts`: the sources, the manifest and
   lockfile digests, the toolchain, the dependency policy, the node, the limits and the operations. A release without a
   host operation has none.
4. **`prepare-context` is a release stage.** It installs the context in the release directory, in a transient unit with
   no privilege, no credential and the egress proxy as its one way out. A receipt binds the result to the plan.
   `verify` and each host operation check the receipt and the tree again.
5. **An install names its product.** `package --install` without a deploy id is refused.
6. **Times are UTC.** Each log line and each record holds a UTC time in ISO 8601.

## Alternatives considered

- **Install the packages on the control node only.** The product packages stay in the checkout that holds the authority.
- **Run `validate-domains` in the engine image.** The check must pass before the release group starts, and the image
  exists only after the build. A context has the same evidence and needs no container on the control host.
- **A Unix account per product.** A transient unit with a dynamic user gives the isolation with no account to manage.
- **A shared npm cache.** It saves some seconds per release and adds state that two products share.

## Consequences

- A sync does not depend on a product, and two products cannot change each other or the Core CLI.
- A release of `dd-cyberia` installs its locked packages once per release: about 580 MB, which `prune` removes.
- The operation catalog has a new stage. A node accepts it after one sync.
- A failed role step fails its node. Before, the sync printed a warning and continued.

## Verification

- `test/underpost/unit/release-context.test.js`: the plan names a context only for a declared host operation, and
  refuses a changed input.
- `test/underpost/integration/security/release-context.test.js`: a real `npm ci` in the release directory, the receipt,
  the limits of the unit, a changed tree, a failed install and two products.
- `test/underpost/integration/security/auth.test.js`: a failed Core install keeps the previous pair and packages.
- `test/underpost/unit/fleet-sync-source.test.js`: the sync steps of each role and the report of every node.
