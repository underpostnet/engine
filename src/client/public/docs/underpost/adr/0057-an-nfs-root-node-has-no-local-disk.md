# ADR 0057 — An NFS-root node has no local disk

## Status

Accepted for the code on 2026-12-24. A virtual machine with no disk ran it with the kernel, the NFS server and the
systemd of Rocky Linux 9. No Raspberry Pi booted with it yet. It supersedes decisions 1, 4, 7 and 9 of
[ADR 0056](0056-an-nfs-root-has-a-persistent-target-and-boot-service.md), and decisions 7 and 13 of
[ADR 0040](0040-nfs-root-identity-and-enrollment.md) where they name a local state volume.
[ADR 0059](0059-an-nfs-root-uses-the-primary-disk-of-its-target.md) changes the storage of decision 12, and
[ADR 0063](0063-a-node-installs-its-engine-one-time.md) puts the engine of the node on the image of decision 2.

## Context

- The node kept its identity on a local disk. A Raspberry Pi 4 then needed an SD card or a USB disk for its full life.
- The policy refused a workstation as the TFTP server. The workstation is the only MAAS host of the fleet today.
- One address served as the address of the authority and as the address of the TFTP server.
- The EEPROM text had no switch for the board, no static mode, no owner and no command.
- `rpi-eeprom-config --apply` with no image installs the newest bootloader of the system: a silent firmware update.
- The kernel refuses a file system on NFSv3 as the upper layer of OverlayFS. The container storage needs that layer.

## Decision

1. **The state is on the NFS target.** `nodes/<node-id>/state` is beside the releases and never in one. The node mounts
   it before SSH, WireGuard, CRI-O and the kubelet start. The profile accepts no local disk.
2. **Two kinds of state.** The identity is plain files on NFS: the SSH host key, `/etc/wireguard` and
   `/etc/kubernetes`. `/var/lib/kubelet` and `/var/lib/containers` are in `runtime.img`, one XFS image with all its
   blocks reserved, which the node mounts through a loop device. OverlayFS then has a file system that it accepts.
3. **The target owns the record.** `nodes/<node-id>/state.json` holds the owner, the machine id, the layout and the
   phase. The node cannot write it: it is not in the export. The phase goes from `new` to `enrolled` one time.
4. **An identity is never made again.** The node makes its keys only in the phase `new`. After it, a lost state, a lost
   key, another owner or another layout stops the services and leaves a diagnostic code. A target that does not answer
   makes the node wait.
5. **A layout has a number.** A release names the layout that it needs. A rollback to a release of another layout is
   refused before a change.
6. **A boot adapter holds the machine.** The profile names it with `boot.adapter`. `pftf-rpi4-uefi` holds the firmware
   pin, the models and the EEPROM board. `uefi-pxe` is for an AMD64 machine with its own network boot. The release
   engine, the state, the exports and the enrollment have no architecture branch.
7. **The EEPROM is a bundle.** The authority writes the configuration, two scripts, a manifest and a guide from the
   signed plan. A person applies it one time from Raspberry Pi OS Lite. The script keeps the bootloader version. Another
   version needs its file and its digest.
8. **The TFTP server has its own address.** `maas.tftpAddress` names it, else the management address of the boot
   service. The address of the authority never gives it. The address must not be a DHCP lease.
9. **A workstation can serve TFTP.** It is a warning in each plan: the node starts only while that host is on.
10. **DHCP and a static EEPROM exclude each other.** `boot.networkMode` is `dhcp` with `dhcpAuthority: maas`, or `static`
    with `dhcpAuthority: external`.
11. **One declaration.** `--configure` derives the policy, the peer, the node document, the capabilities, the group and
    the grants of a node, also of one that installs its disk. `--infra-reconcile` converges the hosts of an NFS root.
    Both show the change, and `--apply` writes it.
12. **Storage has typed operations.** The target inspects, prepares and formats the disk of its policy. The serial number
    of the disk and a signed confirmation authorize a format.

## Consequences

- The node needs its NFS target all the time, and its boot service at each start. Its data is as safe as that one disk:
  make a backup of `state` and `state.json` together.
- `runtime.img` takes 32 GiB for each node. An image that is mounted on two machines is damaged. The export names one
  address, and a node that runs blocks a new session.
- NFSv3 stores no file capability, so `rpm` cannot unpack a package that holds one. `rocky-setup.sh` sets
  `tsflags=nocaps` in the `dnf.conf` of an NFS root: `dnf` installs such a package without its capabilities. A program
  that needs them works only as root.
- NFSv3 has no authentication. The exports name one address. A machine that takes that address, or a root account that
  forges a file handle of the same file system, can read the keys. Use an isolated network when the LAN is not trusted.
- The static mode is for the EEPROM only. The UEFI firmware asks DHCP again for its boot file. The boot service answers
  it: [ADR 0060](0060-the-boot-service-answers-the-dhcp-of-its-nodes.md).
- A node of the earlier design does not exist, so nothing migrates its state disk.
- The operation catalog changes. Each node needs this version before a policy names the new operations.
