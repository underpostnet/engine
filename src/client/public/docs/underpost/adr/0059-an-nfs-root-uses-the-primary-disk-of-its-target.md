# ADR 0059 — An NFS root uses the primary disk of its target

## Status

Accepted for the code on 2026-12-25, and amended on that day: a target can have many storages (decisions 3, 4, 8 and 9).
No physical target stores a root this way yet. It supersedes
[ADR 0058](0058-a-live-hardware-probe-records-a-machine.md), and decision 12 of
[ADR 0057](0057-an-nfs-root-node-has-no-local-disk.md) where it needs a disk of its own.

## Context

- A target needed a free disk. The worker of the fleet that stores roots has one disk, and its system uses it.
- A person read the disks of the target with a remote command and a `jq` filter, and copied two values.
- A probe script on an SD card read the MAC of a machine. MAAS shows the same MAC when the machine starts on the network.

## Decision

1. **The default is a directory of the primary disk.** `--nfs-primary-disk-mount` stores the roots in `/srv/nfs-root`.
   The target mounts the directory on itself with `bind,nodev,nosuid` at each start. Nothing formats the disk.
2. **The target names its disk.** `--configure` reads the inventory of the target and takes the device of the file system
   below the directory, a partition or an LVM volume, and the serial number of its disk.
3. **Detection is for the first node on the primary disk.** Each other declaration gives `--nfs-target`, `--nfs-device`,
   `--nfs-serial` and `--nfs-mount-point`. A missing flag is an error. No value comes from a guess or from the policy.
4. **A target has one or many storages.** The policy holds each one by its mount point, with the device, the serial number
   and the kind of storage. The target checks the three before a change. The document of a node names its target and its
   mount point. One device has one mount point, and no mount point is below another one. A declaration cannot change the
   disk of a mount point that another node uses, or the storage of a node in service.
5. **A primary disk keeps a reserve.** A release leaves 20 GiB or a fifth of the file system, the larger one. The kubelet
   of the target removes images and pods below 15 %.
6. **MAAS gives the MAC and the address.** A person reads the MAC in **Machines → Discovered** and gives
   `--provisioning-mac`. With no `--management-ip`, the node takes the reservation of its MAC, or the first free address
   of the pool. `--infra-reconcile --apply` makes the reservation.
7. **One values file for each node.** `--values-file` writes the resolved values as shell variables. It refuses a file
   that holds another node.
8. **One commissioning session runs on a workstation.** A second `--commission` is refused at once, also for another node.
   All other work of two nodes can run together, on one storage or on many.
9. **A shared file has a lock on its host.** The lock covers the read and the write of the fleet declaration, of
   `grub/grub.cfg`, and of `/etc/fstab` and the exports. A transfer and a build hold none of them.

## Consequences

- The export of a node names one address, and its directory is `nodes/<node-id>`. Two nodes of one storage share the file
  system only.
- The TFTP directory of a node is no access control, because TFTP has no login. An isolated VLAN, the GRUB entry of each MAC
  and the address of each export compensate. Only the VLAN keeps out a machine that forges a MAC or an address.
- An export depends on an address that stays. A session stops when MAAS observed another machine at the address.
- The locks hold for the processes of one host. Two workstations that change the fleet declaration still meet in Git.
- On a primary disk the exports are on the root file system of the target. An export has `no_root_squash` and
  `no_subtree_check`, so root on a node that forges a file handle can read and write each file of that file system. A disk
  of its own limits this to the NFS roots. Use one when the node is less trusted than its target.
- The nodes and the pods of the target share the space and the speed of one disk.
- The operation catalog and the storage policy change. Each node needs this version before a declaration.
