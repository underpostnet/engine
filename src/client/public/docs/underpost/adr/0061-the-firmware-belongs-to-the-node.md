# ADR 0061 — The firmware belongs to the node, not to a release

## Status

Accepted for the code on 2026-12-25. It changes decision 6 of [ADR 0057](0057-an-nfs-root-node-has-no-local-disk.md): the
firmware pin stays in the workflow profile, and no signed plan holds it.

## Context

- All releases of a node share one copy of its firmware in the TFTP directory of the node.
- The signed plan of a release held the pin. A repaired pin did not reach a plan that was signed before it, and a rollback
  brought the faulty firmware back.

## Decision

1. **The workflow profile owns the pin.** The boot service reads it from its own package. The plan names the profile, and
   it holds no copy. The EEPROM bundle holds none either.
2. **Each activation converges the firmware.** The publication, each wait of `--commission` for the mount and
   `--nfs-rollback` use one function. It replaces only the files that differ, each with one rename.
3. **It is the same for each boot adapter that has firmware.** The profile gives the archive and its files.

## Consequences

- A new pin needs no new release and no new signature. The node takes it at its next start.
- A rollback changes the release and keeps the firmware.
- The package gives the trust in the firmware, as it gives the trust in the code of the boot service. The archive must
  match its SHA-256.
- A boot service on another host needs the package with the new pin before it can serve it.
- A plan that was signed with a pin stays valid. Nothing reads its pin.
