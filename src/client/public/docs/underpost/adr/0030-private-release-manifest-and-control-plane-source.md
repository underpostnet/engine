# ADR 0030 — A signed private release, a private control-plane source and an offline build

## Status

Accepted for the code on 2026-12-07. The operator chose decisions 1, 2, 4, 5 and 6 (PRD §17). The tests use local
bare repositories, real Git and real SSH signatures. No private repository was created, no release ran on a control
host, no image was built and no node or cluster changed. It amends
[ADR 0025](0025-private-and-public-release-channels.md): the private channel no longer runs the public engine as its
control plane. [ADR 0031](0031-connected-private-release-builds.md) replaces its decision 6 and amends decisions 4, 5
and 8.

## Context

- The private runbook named the latest `underpostnet/engine` commit as the control plane, required it to be reachable
  on the public repository, and fetched it on the control host.
- `deployment record --state resolved` refused a control-plane checkout whose origin was not `underpostnet/engine`,
  and took the `Underpost-Generator` trailer of the workload source as its integrity proof.
- The deploy scripts replaced each product checkout with its branch tip, discarded every change of the control plane
  and engine-private, and installed npm packages during the release.
- The staged build pulled a Docker Hub base image and read nodejs.org, dnf and npm during the build. Images reached
  the nodes as `podman save | ssh … load`, with no checksum.
- No one record bound every source commit, build input and image digest of a release.

## Decision

1. **The control plane has its own private source.** `underpostnet/engine-control-private` (role
   `control-plane-source`, branch `main`) holds the tracked files of the engine at one committed HEAD, without
   `.github`. The operator alone publishes it, through the one projection publisher
   (`private-release publish-control-plane`). `engine-private` stays the configuration and SOPS store;
   `engine-<id>-private` stays the workload source. The id `control` is reserved.
2. **A signed Git bundle is the recovery transport.** `private-release bundle` writes a bundle of the control-plane
   commit and signs it. `acquire --bundle` verifies the signature, the bundle and the commit and tree, as the Git path
   does.
3. **One source policy for every private read.** A remote passes only when its normalized URL is a private repository
   the plan names, on `github.com`, over HTTPS or SSH. Public-channel names, other hosts, host aliases, local paths and
   repositories outside the plan fail closed. The policy reads the effective fetch and push URLs (`insteadOf`
   expanded) and the submodule URLs of each checkout. Git reads a source with no global, system or environment
   configuration.
4. **The release manifest is the release identity.** `private-release plan` pins every source to a commit and tree,
   the base images by digest, every lockfile digest, the components, the nodes, the live visibility of each repository
   and the previous verified release group. `approve` signs it. `build` seals the manifest with every image digest,
   platform, context, archive, SBOM and provenance digest, and signs it. Each file is written once. The trailers stay
   as lineage: the control plane and the workload source must name one engine commit.
5. **SSH signatures.** `ssh-keygen -Y`, namespace `underpost-release`, against
   `engine-private/release/allowed_signers`. Verification needs no network.
6. **An offline build.** `private-release dependencies <deploy-id>` builds the base images of the catalog with network
   and pins them by digest; `dependencies <release>` fills the npm and Go caches from the lockfiles of the plan. These
   are the only phases that read public package repositories, and each is approved apart. `build` runs with
   `--network=none` and `--pull=never`, mounts the cache read-only and refuses a Dockerfile that reads a network.
7. **A transfer proves arrival.** Each node receives each OCI archive, checks its SHA-256, imports it and must report
   the manifest digest of the archive. A journal records each node; a retry transfers what did not arrive.
8. **The deployment lifecycle stays where it is.** `deployment plan|group-plan --release` bind descriptors and groups
   to the manifest; a descriptor takes its sources, configuration commit and image from it, and a group refuses a
   component of another release. A production deploy verifies the release and changes no checkout: it neither syncs,
   discards nor installs.
9. **Retention keeps the serving verified release group and the two before it.**

## Alternatives considered

- **Repurpose `engine-private` or `engine-cyberia-private` as the control-plane source.** Rejected: each keeps one
  responsibility.
- **Bundles only.** Rejected by the operator: a private repository is the steady state; the bundle is recovery.
- **GitHub artifact attestations.** Rejected: their availability for private repositories depends on the plan, and the
  private channel needs no GitHub service to verify.
- **Pinned bases with logged online fetches.** Rejected by the operator: a release must build with no network.

## Consequences

- The control host must stand on `engine-control-private`. The non-release production path checks that origin too.
- A release that fails before its transfer changes no node and no cluster; a retry is a new release.
- `Dockerfile.staged` of the engine and the Dockerfiles of `cyberia-server` and `cyberia-client` still read a network.
  The build refuses them until each adopts the offline contract, and the engine install inside the image needs a
  lockfile. Until then no private release can build.

## Verification

- `test/underpost/unit/source-policy.test.js`, `private-release-manifest.test.js`, `offline-build.test.js`,
  `prune-plan.test.js`, `release-group.test.js`, `prepare-host.test.js`.
- `test/underpost/integration/security/private-release.test.js`: signatures, acquisition, remote inventory, bundle,
  plan resolution, signed documents, transfer journal and the control host check.
