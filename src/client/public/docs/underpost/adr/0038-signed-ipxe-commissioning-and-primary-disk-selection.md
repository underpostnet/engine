# ADR 0038 — Signed iPXE commissioning and primary disk selection

## Status

Accepted for the code on 2026-12-17. No physical machine is commissioned with it yet. It replaces decisions 1
(commissioning medium), 2 (console host key) and 4 (install authorization) of
[ADR 0037](0037-bootstrap-trust-and-typed-node-membership.md), and adds the `disk-selected` stage to its record.
[ADR 0039](0039-provisioning-controller-and-management-address.md) replaced its rank, its controller, its discovery
cleanup and its boot key on the same day.

## Context

- The commissioning medium of ADR 0037 put the whole boot ISO on a USB device for each plan, and needed root on the
  authority for `mkksiso`.
- The operator read a host key on the machine console, copied plan and record files between the authority and the
  control node, and confirmed one disk for each machine.
- The plan needed the vendor, the model, the serial and the install disk of each machine before it could be signed.
  A cheap laptop often reports none of them.
- A worker join that could not succeed was found only after the disk was wiped.

## Decision

1. **Signed iPXE boot.** The authority builds a small iPXE ISO from iPXE v2.0.0, pinned by commit, with image trust
   enabled and the boot signing certificate of the authority as its only trusted root. The embedded script runs
   `imgtrust --permanent`, loads the kernel, the initramfs, the kickstart and a check of the installer image from the
   control node over HTTP, and runs `imgverify` on each before it boots. The authority signs them after the release
   key of the plan verified the `CHECKSUM` of the boot ISO. The control node serves the images from its own copy of
   the boot ISO, checked against the plan. HTTP is transport only.
2. **Installer image.** The kernel arguments of the USB device carry the SHA-256 of the installer image. A dracut
   pre-pivot hook, signed like the other boot files, stops the boot when no loop image of the boot has that digest.
   The hook uses only commands of the boot ISO initramfs: `cat`, `curl` and `python3`.
3. **Session token.** Each plan has a random 256-bit session token. It goes on the boot medium only (iPXE script or
   `mkksiso -c`) and beside the commissioning key of the authority, never into the plan, Git or a log. The installer
   proves the install with an HMAC-SHA256 under the token of the plan digest, the host key of the commissioning
   environment and the host keys of the installed system. The authority checks that proof before it pins host keys or
   sends sources, then deletes the token.
4. **Host key.** The controller pins the host key of the first SSH answer at the address MAAS discovered. The
   environment accepts the controller key only, from the controller address only, with one forced command.
5. **Primary disk selection.** `primary-internal-v1` is a function of the installer library, so its digest is in the
   plan. It reads sysfs, `/dev/disk/by-id`, the mounts and the swaps, and returns `selected`, `ambiguous`, `none` or
   `rejected` with every whole disk and the rule that excludes it.
   - It excludes USB, optical, loop, RAM, virtual and network devices, NVMe over a network transport, SD cards, eMMC
     boot areas, removable and read-only devices, disks under 16 GiB, held, mounted or swapping disks, and disks with
     no stable name.
   - It ranks NVMe, then solid-state SATA, SAS or SCSI, then rotational, then eMMC, then the largest size. Two equal
     winners are `ambiguous`.
   - An optional `provisioning.disk.byId` replaces the rank, never an exclusion. Vendor, model and serial are evidence
     only.
6. **Storage policy.** The workflow names `{"selectionPolicy": "primary-internal-v1", "action": "wipe-and-install",
"autoSelect": true, "onAmbiguous": "fail"}`, and the plan approval binds it. The signature of the plan is the
   destructive authorization: `install-approved` passes from it for the disk `disk-selected` recorded. The installer
   selects again just before it erases the disk and refuses another result.
7. **Plan transfer.** The executor action `commission` of the MAAS controller node gives the controller key, takes a
   signed plan directory as a tar body (regular files of a plan only, a plan the trust anchor verifies, a record at
   `planned`) and returns the record. `--ipxe-build-iso` sends the plan; `--enroll` takes the record.
8. **Cluster preflight.** The authority checks the endpoints, the certificate names and the versions of a join before
   it signs the plan, so no disk is wiped for a join that cannot succeed.
9. **Discovery cleanup.** In the lifecycle, `--clear-discovered` takes a node id, a MAC address or a MAAS system id of
   the machine of the plan, and removes only its discoveries.
10. **Hub change.** `--enroll --approve-hub-change` writes the key the node made to its peer. Commit, push and the
    sync of the hub and the node stay operator steps.
11. **Boot status.** The machine posts the status of each step to the boot server of the session, which logs it, and a
    long step each 5 seconds. The sender is not authenticated, so no stage reads a status: the controller takes control
    over SSH only.

## Consequences

- The operator runs two commands, writes one USB device with balenaEtcher and starts the machine. There is no
  console host key, no disk confirmation and no file copy.
- A machine with two equal internal disks of the best rank, or with a disk an active LVM volume holds, stops at
  `disk-selected` with nothing written. Its node document names the disk, or the operator releases the device.
- A host on the provisioning LAN can answer the first SSH connection, but it cannot make the proof of the session
  token, so the authority sends it nothing.
- The authority needs `git`, `make`, `gcc`, `perl`, `xz-devel`, `mtools`, `xorriso` and `openssl` to build the iPXE
  ISO. The boot signing key is a file of the state root of the authority, not a key of the agent.
- The commissioning medium stays as an alternative for a network without HTTP boot.
- Tests cover the selector, the plan, the controller and authority stages, the transfer, the signatures and the boot
  server. The iPXE build itself was checked once on the authority host. No machine has booted the signed iPXE script.
