# ADR 0054 — A node receives the pinned commit without its history

## Status

Accepted for the code on 2026-12-23. It completes decision 6 of
[ADR 0036](0036-bare-metal-commissioning-and-unified-node-provisioning.md).

## Context

- A node that held no commit of a repository received its complete history. The history of `engine-private` holds old
  private keys, so the scan of the bundle stopped the first enrollment of a new node, after its disk was installed.
- A node runs one commit. No operation of a node reads the history.
- After a stopped enrollment, the pinned host keys must be committed. The channel then moved, and the sender refused the
  pair of the signed plan.

## Decision

1. **One commit.** A bundle with no basis holds the pinned commit alone. The node marks the commit as a shallow boundary.
2. **Thin after that.** A later bundle is thin against the commit the node holds. A merge of a fork older than that
   commit needs more than the node has, so it is sent as one commit again.
3. **The scan stays.** It reads every object of each bundle. A private key in the pinned tree, or in a commit of a thin
   bundle, stops the pair.
4. **The plan checks first.** The signature of a plan needs a pair that the scan accepts, before a password is asked for
   and a disk is written.
5. **A plan keeps its pair.** The sender takes the pinned commit while the branch holds it, also after the branch moved.

## Consequences

- A new node receives no credential of the past. The keys in the history stay exposed to each older node and clone:
  revoke them.
- The first pair is some megabytes, not gigabytes.
- `git log` on a commissioned node starts at its first pair.
