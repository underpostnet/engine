# ADR 0063 — A node installs its engine one time

## Status

Accepted for the code on 2026-12-25. It changes decision 2 of
[ADR 0057](0057-an-nfs-root-node-has-no-local-disk.md). No physical node ran it yet.

## Context

- An enrollment of a Raspberry Pi with an NFS root wrote npm packages for more than 38 minutes. The hard disk of the
  target was 97% busy with 47 flushes each second. The network was not the limit.
- NFSv3 with `sync` writes each new file to the disk before it answers. The locked packages are about 40,000 files.
- The same packages were installed three times: at the enrollment, at the first sync and before the cluster join.
- The join token is valid for 15 minutes. It was made before the third install, so it could expire before its use.
- After a lost connection or Ctrl-C, the enrollment on the node continued, and kept its lock.

## Decision

1. **One installer.** `scripts/core-install.sh` installs the packages for the enrollment, the sync and the host setup. A
   tree has a mark with the digests of its inputs: the manifests, the lockfile, the npm configuration and the toolchain.
   The same inputs install nothing.
2. **An install is complete or absent.** The packages go to a stage in the Git directory and take their place by rename.
   The mark leaves first and comes last. A failed install keeps the packages in use, and the next one removes its rest.
3. **The engine of an NFS root is on `runtime.img`.** The image also holds the npm cache. The image reserves 32 GiB, has
   its inodes on demand, and is there at each start. No kubeadm reset and no new release removes it. The identity stays
   as plain files on NFS.
4. **The token comes last.** `prepare-member` installs the packages and configures the host with no token. The authority
   then makes the token, and the join uses it at once. A token that expired in its join gets one replacement, and each
   token is revoked.
5. **An enrollment heals its node first.** The workstation runs one `--enroll` for a node at a time. A process that holds
   the lock on the node thus lost its connection: the next run ends its process group. It then removes the bundles, the
   Git locks and the package stage. No option starts this, and it reads no PID file.
6. **A lost answer is no lost enrollment.** When the node refuses the commissioning key and its executor answers, the
   authority takes the evidence from the executor. It checks the pair, the policy and the tunnel key as before.
7. **The plan needs the installer.** The script of a plan comes from the workstation, and the engine from the fleet. A
   plan of an engine with no installer is refused before any build.

## Consequences

- The first install of a node still writes all its files, now through the page cache of the node. A sync with the same
  lockfile links them.
- A node with an NFS root takes this layout with a new release: `--nfs-build`, `--commission`, `--enroll`.
- An `async` export is not used. It answers before the data is on the disk, so a power failure can damage a key.
- The operation catalog changes. Publish the control plane and sync the fleet before the next join.
