# ADR 0058 — A live hardware probe records a machine

## Status

Superseded on 2026-12-25 by [ADR 0059](0059-an-nfs-root-uses-the-primary-disk-of-its-target.md): MAAS shows the MAC, and
the code of the probe is deleted. No physical board ran it.

## Context

- The declaration of a node needs the MAC and the model of the machine. A person read them from a label or a screen and
  typed them on the authority.
- The new machine has no identity, no tunnel and no trust. The authority cannot reach it with a typed operation.
- An SD card with Raspberry Pi OS Lite goes to the machine and back in each case, for the EEPROM bundle.

## Decision

1. **The probe is offline.** One SD card carries the script to the machine and the result back. The machine needs no
   network, credential or other disk.
2. **One name.** `live-hardware-probe-<id>` is the script in `artifacts/`, the script and the result on the partition
   `bootfs`, and the result in `engine-private/deploy/`. The CLI makes each path from the id and prints it in the steps.
3. **A person moves the files.** The CLI mounts no card.
4. **One script.** `HARDWARE_PROBES` selects the model and the network driver of a machine by its id, and
   `scripts/live-hardware-probe.sh` is the script of all of them. A new machine is a new entry.
5. **The record authorizes nothing.** The authority accepts a MAC and the model of the id only, before a shell reads
   them. `--configure` shows its changes.
6. **The disk of the NFS root is not in the record.** It is a disk of the NFS target, and that node reports it.

## Consequences

- The record holds the last machine of its id. A second machine of one model replaces it, and `--configure` refuses a
  MAC that another node has.
