# ADR 0056 — An NFS root has a persistent target and boot service

## Status

Accepted for the code on 2026-12-24. No Raspberry Pi booted with it yet, and no remote MAAS host served it yet. It
supersedes decisions 2, 3 and 12 of [ADR 0040](0040-nfs-root-identity-and-enrollment.md), the label of its decision 7
and the controller stages of its decision 11. [ADR 0057](0057-an-nfs-root-node-has-no-local-disk.md) supersedes
decisions 1, 4, 7 and 9.

## Context

- The workstation was the authority, the MAAS controller, the TFTP server and the NFS server of the node. The node
  could not boot when the workstation was off.
- One address served all roles: the kernel arguments, the GRUB configuration, the manifest and the EEPROM named it.
- The export root was an environment variable of the host that built the release. No document named the storage.
- One ARM64 profile name described a storage type, a firmware and a board.
- The LAN router is the DHCP server today. The firmware boot needs MAAS as the only DHCP server that answers.
- XFS takes a label of 12 characters at most. The label of the state volume had 15, so no volume could have it.

## Decision

1. **Four hosts.** The authority builds and signs. The provisioning controller runs MAAS. The boot service serves TFTP.
   The NFS target stores and exports. Each manifest, plan and status names the last two apart. A workstation is neither
   the controller nor the boot service of an NFS root.
2. **The node document names the target.** `provisioning.rootfs.storage` holds `kind`, `targetNode` and `mountPoint`. The profile
   holds no host. `nfsTargets` of the deployment policy permits a target and gives its export root, its mount, its
   device and its free space. No command chooses a target.
3. **Two ARM64 profiles.** `rocky9-arm64-iso-ram` installs a disk through iPXE.
   `rocky9-arm64-chroot-nfs-pftf-rpi4-uefi` boots an NFS root through a boot adapter, which holds the firmware pin and
   the machine models. The old profile id is deleted: no alias resolves it.
4. **Direct UEFI and GRUB.** The PFTF firmware loads GRUB over TFTP. iPXE adds a stage and no function here. PFTF
   is pinned by its SHA-256. The pin is v1.53 or later: with v1.41 the UEFI asks DHCP with the MAC `00:00:00:00:00:00`,
   and no server and no GRUB entry knows the node. [ADR 0061](0061-the-firmware-belongs-to-the-node.md) names the owner of
   the pin.
5. **A release moves through the executor.** The target receives an archive, unpacks it into a staging directory, and
   compares the tree with the signed manifest before one rename. The new action `nfs-root` has typed stages and the
   role `nfs-root-operator`. No signing key and no secret of the authority reaches a target or a boot service.
6. **Activation is one rename.** The boot service replaces the GRUB dispatcher last. The target keeps the active
   release and the previous one. `--nfs-rollback` exports and boots a retained release, and changes no state volume.
7. **DHCP is `maas` on an isolated VLAN.** The operator records the choice in `conf.baremetal.json`. The shared LAN with
   MAAS as its only DHCP server also passes the gates, and is an explicit decision. Router-managed PXE is not supported.
   On an isolated network the controller keeps its default route on the LAN, so gate G6 is a warning there.
8. **A joining node has a taint.** The node registers with `underpost.net/commissioning:NoSchedule`. Only `ready`
   removes it.
9. **The label of the state volume is `node-state`.**
10. **The policy has a command.** `baremetal --config-set` changes a field of the policy and refuses an invalid result.
    Only the authority runs it.

## Consequences

- The node boots without the workstation. It needs its boot service at each start, and its NFS target all the time.
- There is no automatic failover. A second target needs a copy of the release and a new plan.
- An NFS target needs a file system of its own. A worker whose root partition takes the full disk needs a second disk.
- The operation catalog changes. Each node needs this version before a policy names the new role or action.
- The product images are AMD64. [ADR 0078](0078-a-node-document-names-its-architecture-and-a-group-its-role.md) gives
  the placement of an ARM64 worker.
- The iPXE build of `rocky9-arm64-iso-ram` needs an ARM64 cross compiler. No such medium was built yet.
