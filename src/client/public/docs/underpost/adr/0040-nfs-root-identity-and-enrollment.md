# ADR 0040 — NFS-root identity and enrollment

## Status

Accepted for the code on 2026-12-18. No physical machine is commissioned with it yet. It adds the `chroot-container`
flow to the lifecycle of [ADR 0037](0037-bootstrap-trust-and-typed-node-membership.md) and
[ADR 0039](0039-provisioning-controller-and-management-address.md). The `iso-ram` flow does not change.
[ADR 0041](0041-maas-network-normalization-and-layered-bare-metal-configuration.md) supersedes decisions 8 and 10.
[ADR 0056](0056-an-nfs-root-has-a-persistent-target-and-boot-service.md) supersedes decisions 2, 3 and 12, the label of
decision 7 and the controller stages of decision 11.
[ADR 0057](0057-an-nfs-root-node-has-no-local-disk.md) supersedes decision 7, and decision 13 where it names a local
state volume.

## Context

- An NFS root was one shared tree per workflow, at `$NFS_EXPORT_PATH/<hostname>`, and the hostname was the workflow
  id by default. Two nodes of one workflow had one machine id, one set of SSH host keys and one WireGuard key.
- A build emptied the tree and wrote the new root in its place, also under a node that had it mounted.
- The root had the password `root:root`, and root trusted `~/.ssh/id_rsa.pub` of the operator.
- The image was a tag, and no record bound the tree that a node booted to a plan.
- The kubelet and CRI-O wrote their state to the NFS root.
- The export gave the root to the LAN, and the NFS ports were open to every address.
- The NFS flow had no enrollment: it had no plan, no stages and no report.

## Decision

1. **Two workflow types.** A workflow is `iso-ram` or `chroot-container`. Both run one signed plan model, one record
   and one enrollment, and both end as the same worker.
2. **One root for each node.** The releases of a node are at `$NFS_EXPORT_PATH/nodes/<node-id>/rootfs/<release-id>/`,
   each with a signed manifest beside it. The active manifest is `nodes/<node-id>/manifest.json`. The machine id of
   the node is made once in `nodes/<node-id>/state-metadata/` and every release of the node takes it. The hostname is
   the node id, never the workflow id.
3. **Versioned builds.** `--nfs-build` builds a new release in a staging tree, records its digests, then renames it
   into place. It never removes or replaces a release. A publication waits while the node holds an NFS root. A reset
   is a separate operation of the operator.
4. **Signed manifest.** The manifest binds the node, the workflow, the architecture, the Rocky release, the
   repositories and the release key, the image digest, the baseline, the kernel version, the digests of the kernel,
   the initramfs and the GRUB configuration, the tree digest, the source pair, the controller address and the release
   id. The master key signs it. The plan binds the digest of the manifest and approves no disk write.
5. **Pinned inputs.** The image is pinned by its SHA-256 digest; the build checks the digest and the architecture of
   the pulled image. dnf installs from the repositories of the workflow with `gpgcheck`, under the release key that the
   workflow pins by its fingerprint. A firmware archive is pinned by its SHA-256.
6. **No shared credential.** Root is locked, and SSH takes no password. A release holds no SSH host key and trusts no
   operator key. The node takes the one-time commissioning key of its plan only, from the authority address only.
7. **Local state volume.** A local disk of the node, named by `provisioning.disk.byId` and labelled
   `underpost-state`, holds the SSH host key, the machine id marker, `/etc/wireguard`, `/etc/kubernetes`,
   `/var/lib/kubelet` and `/var/lib/containers`. The state unit starts before SSH, WireGuard, CRI-O and the kubelet.
   It checks the label, the file system, the size, the owner node and the machine id, and it formats no disk. With no
   suitable volume, those services do not start. The WireGuard key and the Kubernetes state of the node survive a
   reboot and a new release, and never reach NFS.
8. **Network boot.** MAAS is the one DHCP and IPAM source and the one TFTP service. MAAS native commissioning never
   runs. The GRUB configuration of the TFTP root sends each published node by its MAC address to its own directory,
   and every other machine to the configuration of MAAS. The initramfs takes its address from MAAS DHCP. An NFS-root
   node needs a reserved address, because its export names the address before the node boots.
9. **Restricted export.** Each release is exported to the one management address of its node. A publication refuses
   an export that gives the export root to more than one address. When firewalld runs, the NFS ports are open to the
   address of the node only. No NFS traffic goes through the hub.
10. **Trust profile `isolated-network`.** NFSv3 has no authentication and no encryption, and it carries no SELinux
    labels: SELinux is disabled in an NFS root. The trust of the boot comes from the provisioning network and the
    restricted export. The manifest proves what the controller serves, not what the node received. The enrollment
    proves the identity of the node with the boot token of the plan, over the host key on its local volume.
11. **Stages.** The controller passes `rootfs-verified`, `tftp-published`, `maas-discovered`,
    `management-address-observed` and `nfs-root-mounted`. The authority records `rootfs-built` with the plan, then
    passes `local-state-verified` and `node-bootstrap-authenticated`. Both flows then pass the common stages
    `identity-enrolled`, `network-enrolled`, `sources-synced`, `cluster-reconciled` and `ready`. A mounted root proves
    no identity, a handshake proves no membership, and a join exit proves no `Ready` worker.
12. **Controller.** An NFS root is built and served on its provisioning controller, so the authority that signs its
    plan is the controller. A remote controller is refused.
13. **Peer address.** A new WireGuard peer takes the lowest free address of the tunnel network; `--peer-ip` names
    another one. The node makes its WireGuard key once and keeps it on its state volume.

## Consequences

- The operator runs `--nfs-build`, `--commission` and `--enroll` for an NFS-root node; no ISO and no USB device. The
  operator formats the state volume once, on purpose.
- `--rocky-tools-build`, `--nfs-mount`, `--nfs-unmount`, `--nfs-reset`, `--nfs-build-server`, `--ssh-key-dir` and the
  legacy machine and iPXE options are removed. `--nfs-sh` and `--rocky-tools-test` read the newest release only.
- The commissioning files of the plan, the boot token included, are written into the release at publication. Only the
  address of the node can mount the release, and the node removes the token after its first enrollment.
- MAAS can write the GRUB configuration of its TFTP root again. `--commission` writes the dispatcher again at each
  publication.
- A rebuild is a new release with a new plan: the node keeps its identity, and the enrollment installs its sources
  and executor again. A node that must leave the cluster needs an explicit reset of its state volume and its
  Kubernetes node.
- The firewall rules apply only when firewalld runs. A LAN trust that an older firewall setup gave stays until the
  operator removes it.
- The QEMU registration image of a cross-architecture build is not pinned by digest.
- Tests cover the spec, the manifest, the plan, the record, the controller and authority stages, the build commands
  and the publication. No Raspberry Pi has booted a release yet.
