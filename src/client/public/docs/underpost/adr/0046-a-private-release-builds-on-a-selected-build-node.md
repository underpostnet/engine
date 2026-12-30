# ADR 0046 — A private release builds on a selected build node

## Status

Accepted for the code on 2026-12-21. No release has built on a node other than the control node yet. It amends
decisions 3 and 9 of [ADR 0031](0031-connected-private-release-builds.md) and decision 1 of
[ADR 0035](0035-private-release-trust-zones.md).

## Context

- Every image built on the control node, in a rootless builder with one memory limit of 4 GiB for all images.
- In that limit, TypeDoc of the engine image got a heap of 983 MB and ran out of memory. On the host, the same task
  used 2.4 GB.
- The control node also runs etcd, the API server and the databases. A larger build on it takes memory from them.
- The image build also built the documentation a second time, and each build removed every cached layer.

## Decision

1. **The coordinator keeps the release.** The `--node` control node plans, acquires, selects the build node, checks
   what it returns, signs the manifest, transfers and deploys. The build node runs the dependency and build steps
   only. Compute capacity makes no node a coordinator.
2. **A capability that a node document assigns.** `private-release-build` goes to a control or worker node with
   `wireguard --node-config --node-capabilities`. No role holds it, and a workstation or hub cannot hold it. Each fleet
   sync runs `private-release builder-setup` on a node that holds it.
3. **One choice in the plan.** `plan --build-node auto|<node id>` records `buildNode` in the plan: the selected node,
   its platform, the operation catalog digest, the cache mode and each candidate with its problems. `auto` takes the
   first eligible candidate: the most memory above the reserve, then CPUs, free storage and node id. A named node
   passes the same checks. The approval covers the choice, and no later stage selects again. A plan of schema 1 still
   verifies, but builds nothing.
4. **Eligibility.** A candidate must hold the capability, be out of commissioning, answer its report, hold the
   operation catalog of the coordinator, pass its builder report, and fit the plan: platform, CPUs, memory above its
   reserve and storage above 15% of the builder filesystem for the largest image. The images build one at a time, and the reclaimable layer cache counts as free storage.
5. **Resources per image.** The product catalog gives each image `memory`, `cpus`, `disk` and `timeoutMinutes`
   (`capabilities.build.resources`). The default is 4g, 2 CPUs, 10g and 90 minutes. The plan records the values in
   bytes. Before each image, the build node checks its capacity again: a build that does not fit does not start. A
   failure never raises a limit.
6. **A container-aware task budget.** In the image, the documentation build runs with `--docs-profile container`: 75%
   of the cgroup limit, never the host. A TypeDoc task that runs out of heap fails, also when its launcher exits 0.
7. **A signed handoff, no second acquire.** For another build node, the coordinator sends one `release-build` request
   with the signed plan and one Git pack per acquired source. The build node checks the size and SHA-256 of each part,
   the signature, the approver, the approved digest, its own node name and catalog, and each commit and tree. It never
   reads a private remote.
8. **A typed executor action.** `release-build` takes one stage: `report`, `handoff`, `dependencies`, `build`, `fetch`
   or `clean`. It takes no command, shell word or path: `fetch` reads one of the files the build writes. The
   `underpost-build` binding of the build node grants `private-release-build-agent` (`private-release.build-report`,
   `private-release.build-execute`) for its node and deploy id. Root on the coordinator holds its key.
9. **The build node signs nothing.** It writes each OCI archive, `images/receipts.json` and the builder report. The
   coordinator checks the size and SHA-256 of each archive, reads its digest, platform and configuration from the
   archive itself, compares the sources, trees and Dockerfile with its own checkout, and checks the SBOM and the scan.
   Then it writes the provenance with the build node as builder, and signs the manifest. The manifest-signing key, the
   approval key, the authority keys, GitHub tokens and cluster credentials never reach a build node.
10. **One build at a time per node.** A host lock refuses a second build on the same node.
11. **A layer cache per key.** A build removes its release image and keeps the layers
    ([ADR 0047](0047-a-private-release-keeps-three-releases-and-reclaims-the-rest.md) keeps the parent layers too). The key is the platform, the
    dependency policy revision, the profile and the Podman version. A new key, or a store where the next image does not fit above its reserve, prunes the dangling layers before that image. The kubelet removes images above 85% use, so the 15% reserve keeps it from removing the images of the cluster.

## Alternatives considered

- **Build on the workstation.** Rejected: it holds the authority and approval keys, and a build runs third-party code.
- **Raise the one limit to 6 GiB.** Rejected: it gives every image the largest need and takes the memory from the
  control plane.
- **Let the build node sign.** Rejected: one key signs the manifest, and it stays with the coordinator.

## Consequences

- A build node needs its rootless builder: the account `underpost-builder`, subordinate ids, the egress rule and a
  Podman store. No CLI command provisions it yet. `private-release builder-check` reports each problem.
- A remote build node needs the `underpost-build` binding and its linked key on the coordinator.
- `private-release builders <deploy id>` lists the candidates and why each is refused.
- The images and their receipts travel over the executor connection. The coordinator removes them from the build node
  after it signs the manifest.

## Verification

- `test/underpost/unit/build-node-selection.test.js`: eligibility, ranking and selection.
- `test/underpost/integration/security/private-release.test.js`: a local build, a changed archive and receipt, the lock,
  the memory check, and a remote build from a signed handoff with a changed pack.
- `test/underpost/integration/security/auth.test.js` and `test/underpost/unit/auth-policy.test.js`: the action, the
  role and the capability.
