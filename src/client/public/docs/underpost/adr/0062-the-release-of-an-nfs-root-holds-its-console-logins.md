# ADR 0062 — The release of an NFS root holds its console logins

## Status

Accepted for the code on 2026-12-25. It extends decisions 3 and 5 of
[ADR 0053](0053-a-commissioned-node-has-the-administrator-of-the-policy.md) to an NFS root. The login step ran on the
pinned ARM64 image. No physical node was built with it yet.

## Context

- An NFS root got the account of its administrator and the `sudo` rule, but no password. The rule asks for the password.
  So no person could log in with a keyboard, or repair a node with no network.
- An installed node gets its logins on its boot medium. An NFS root has no medium, and an enrollment needs a network.
- The target refuses a new plan for a release that it exports already.

## Decision

1. **The build sets the logins.** `--nfs-build` asks for the password of each administrator, and takes
   `--console-account <file>`. The chroot of the release sets them with the function of the installer.
2. **The login prompt is on.** The build enables `getty@tty1`.
3. **A login belongs to its release.** The tree digest covers it. `--enroll` changes no password.
4. **No log and no plan holds a hash.** The build reads the hashes from a file in its tree, and removes that file before
   the archive.
5. **The build names the users and the keyboard.** The log shows each user with a console login and the
   `system.keyboard` of the release. The question for a password names that keyboard. Another keyboard gives other
   characters, and the login prompt shows only `Login incorrect`.

## Consequences

- Each build of an NFS root needs a terminal.
- A node takes other logins with a new release. A change with `passwd` stays in the release that runs.
- A machine that takes the address of the node can read the hashes, as it can read the keys of the state. The password
  must be unique to the node.
