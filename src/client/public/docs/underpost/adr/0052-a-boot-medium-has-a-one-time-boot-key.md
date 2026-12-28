# ADR 0052 — A boot medium has a one-time boot key

## Status

Accepted for the code on 2026-12-23. No machine has booted a medium of it yet. It replaces decision 8 of
[ADR 0039](0039-provisioning-controller-and-management-address.md).

## Context

- The boot signing key was a file of the authority, encrypted under a passphrase. Each build asked for the passphrase on
  the terminal, beside the agent that already held the authority key.
- iPXE verifies RSA and ECDSA signatures. The keys of the authority and of the operator are Ed25519 SSH keys, so none of
  them can sign a boot file.
- Each plan has one boot medium, and the medium trusts only the certificate it was built with. No later build uses the
  key again.
- A build unpacked the boot ISO into `/tmp`, which is RAM on the workstation, ran one compiler for each CPU and showed
  no output. The host ran out of memory, and the build looked stopped.

## Decision

1. **One key for each medium.** The build makes an RSA key and its certificate in its scratch directory, signs the boot
   files, embeds the certificate in the ISO and removes the key with the scratch directory. It asks for no passphrase.
2. **The authority key is the authorization.** It signs the plan through the agent. The plan binds the kickstart, the
   scripts and the SHA-256 of the boot ISO.
3. **Bulk scratch is on disk.** A tree of more than a few megabytes goes to `TMPDIR`, or to `/var/tmp` without it. The
   name holds the process id of the owner. The directory goes at the end of the command and on a signal.
4. **The build is a governed task.** It runs in the `standard` profile of the resource governor, with as many jobs as
   its memory allows. It shows its output and keeps it in `ipxe-build.log` beside the plan. A stopped build removes its
   objects, so the next one starts clean.

## Consequences

- A stolen workstation disk holds no key that signs a boot file.
- The boot certificate differs in each medium. `boot-medium.json` of the plan records its fingerprint.
- iPXE checks the dates of the certificate against the clock of the machine. A machine whose clock is before the build
  refuses the boot files.
