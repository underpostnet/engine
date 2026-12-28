# ADR 0047 — A private release keeps three releases and reclaims the rest

## Status

Accepted for the code on 2026-12-21. It amends decision 11 of
[ADR 0046](0046-a-private-release-builds-on-a-selected-build-node.md).

## Context

- The build of `rel-20261221T175806165Z-b27bb8` stopped before its second image. Lenovo had 9695 MB above the 15%
  reserve of its 70 GB root filesystem, and the image asked 10 GiB.
- Each release left its OCI archives, source packs and checkouts in the lifecycle store, and its images in each node
  runtime. Nothing removed them, so every attempt took disk from the next one.
- The image prune chose its rollback image by tag order. An abandoned release between two deploys took that place.
- A build that stopped began again at its first image. The 17-minute engine image built again.
- No build reused a layer: `podman rmi` removed the parent layers of each image, and a short store pruned the rest.

## Decision

1. **One retention rule.** `releaseRetention` keeps three kinds of releases of a deploy id, from its release groups
   and the pods of the cluster:
   - **active**: a release a pod runs, and the release of the newest verified group. The pod of a finished Job runs
     none;
   - **rollback**: the releases of the verified groups before it, as many as the prune plan keeps
     (`RETAINED_PREVIOUS_GROUPS`);
   - **incoming**: the release of an open group, and the newest release while no group deploys it.
2. **`--active-only` keeps the active releases alone.** A rollback or an incoming release then transfers or builds its
   images again.
3. **The image prune follows the rule.** `image --prune --include-local` keeps the images of the kept releases. The
   host that runs it computes the rule from its lifecycle store, and sends it to each other node as `--keep-release`.
   A host with no release records keeps every release image.
4. **A release prune.** `private-release prune <deploy id>` removes the OCI archives, source packs and checkouts of
   each release that the rule does not keep, and the layer cache of the builder. The signed plan, approval, receipts,
   manifest and evidence stay, so `show` still reads the release. Another stage of a pruned release refuses it.
   `--dry-run` measures and removes nothing.
5. **The build reclaims before it stops.** Before an image that does not fit, the build prunes the layer cache first.
   If the image still does not fit, it reclaims the releases the rule does not keep. It never reclaims its own release.
6. **A stopped build resumes.** Each checked image writes `images/<component>.json` with the plan digest. The next run
   of the same release reuses an image whose record names its plan and whose archive has the recorded SHA-256. It
   builds every other image again.
7. **The parent layers stay.** The build removes its release image with `podman rmi --no-prune`: the layers of the
   image are the cache of the next build of the same sources.
8. **Measured budgets.** The Cyberia server and client images ask 4 GiB of disk. Their archives are under 200 MiB.

## Alternatives considered

- **Keep the tag-order rule.** Rejected: an image does not tell whether its release served.
- **Remove a release directory whole.** Rejected: the signed records are the evidence of the release, and they are
  small.
- **Drop the page cache before a build.** Rejected: available memory already counts it, and the kernel reclaims it
  first. A build never failed on memory after ADR 0046.

## Consequences

- An abandoned release costs disk only until the next build or prune.
- A rollback to a release outside the rule needs a new plan.
- The layer cache stays on the root filesystem of the build node. A store on a larger filesystem needs the builder
  provisioning that ADR 0046 leaves open.

## Verification

- `test/underpost/unit/release-retention.test.js`: the rule, `--active-only`, the argument and the release prune.
- `test/underpost/unit/image-build.test.js`: the image prune with a retention, with a lifecycle store and with none.
- `test/underpost/integration/security/private-release.test.js`: the reclaim before an image that does not fit, a
  build that resumes, and an archive that changed.
- `test/underpost/unit/auth-policy.test.js`: the `private-release.prune` operation and its scope.
