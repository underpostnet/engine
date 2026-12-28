# ADR 0036 — Bare-metal commissioning and unified node provisioning

## Status

Accepted for the code on 2026-12-17, and replaced in part on the same day by
[ADR 0037](0037-bootstrap-trust-and-typed-node-membership.md): the boot trust, the destructive approval, the stage
names and the cluster stage. It extends [ADR 0034](0034-global-cli-authorization-and-root-workstation-authority.md).

## Context

- The Rocky kickstart set a plaintext root password, started an installer SSH daemon with `inst.sshd`, wrote
  `PermitRootLogin prohibit-password` and installed packages with `--nogpgcheck`.
- The control node took the node password and the install disk from command options. It started the post-install
  setup after a failed install.
- The post-install setup cloned the public engine, piped a remote script into `bash`, installed `underpost` with
  `npm -g` and joined the cluster with `--discovery-token-unsafe-skip-ca-verification`.
- Only a throwaway cutover script enrolled a node in the identity policy. `auth reconcile` did not write the root login
  policy, and the main sshd configuration of `ssh --init-service` set `PermitRootLogin` before its `Include`.

## Decision

1. **One specification.** `provisioningSpecOf` derives the NodeProvisioningSpec of a node from its node document
   (`provisioning`), its WireGuard peer, its cluster group, the verified policy, the workflow and the pinned pair. A
   hub, an `http` repository, a disk that is not a `/dev/disk/by-id` name and a node with no root binding are refused.
2. **Signed plan.** The root-workstation authority signs the plan in the namespace `underpost-commissioning`. The plan
   holds the spec, the digests of `system.sh` and `commission.sh`, the controller and authority addresses, the public
   commissioning key and an expiry of at most 7 days. The one-time private commissioning key stays with the authority,
   outside the plan directory.
3. **Public kickstart.** The kickstart carries public values only: node, workflow, plan digest, bootstrap URL,
   controller address and key, the plan signer and the SSH port. It sets `rootpw --lock` and has no `inst.sshd`.
4. **Ephemeral installer.** `%pre` starts a restricted sshd that takes the controller key only, from the controller
   address, with the forced command `/run/underpost/ephemeral`. The installer verifies the plan signature, digest,
   expiry, machine and disk before it writes a disk. It installs from signed repositories only, pins
   `/etc/kernel/cmdline` and never reboots on a failure.
5. **Installed node.** Root takes the commissioning key only, with `restrict`, the authority address, the plan expiry
   and the forced command `/usr/local/libexec/underpost/commission`. An optional console account has a password and no
   sudo, no login key and no privileged group. [ADR 0053](0053-a-commissioned-node-has-the-administrator-of-the-policy.md)
   adds the administrator of the policy.
6. **Enrollment.** The authority sends the trust anchor and the pinned pair as Git bundles to `commission enroll`.
   The node checks out both commits, runs `auth reconcile` and removes the commissioning key. The authority then checks
   that the executor answers and that the commissioning key no longer logs in.
7. **Stage record.** Each stage appends evidence to a SHA-256 chain that starts at the plan digest. The order is
   `planned`, `hardware-verified`, `ephemeral-booted`, `bootstrap-authenticated`, `install-approved`, `installing`,
   `installed`, `first-boot-verified`, `identity-enrolled`, `network-enrolled`, `control-plane-synced`,
   `cluster-joined`, `ready`. A failure before `installing` gives `failed`; from `installing` on it gives
   `recovery-required`.
8. **Root login.** `auth reconcile` writes `PermitRootLogin forced-commands-only` in
   `/etc/ssh/sshd_config.d/00-underpost-root.conf` on a node whose root has a service binding. It takes the drop-in
   back when `sshd -t` refuses it. `ssh --init-service` puts `Include` first and writes the SSH baseline as a drop-in.
9. **Node setup.** `kubeadm-node-setup.sh` runs on an enrolled checkout only. It installs Node.js from the AppStream
   module, clones nothing and refuses a join command that pins no CA.

## Consequences

- `baremetal --commission` of a Rocky workflow needs `--plan`. `--install-disk`, `--no-auto-install`,
  `--no-remote-install`, `--engine-repo` and `--engine-branch` are removed.
- The cutover script is no longer the only enrollment path.
- The ephemeral host key is trusted on first use: the controller compares the fingerprint of the boot notice with
  `ssh-keyscan`. The kickstart and iPXE travel over plain HTTP on the LAN; the plan signature binds the install.
- `network-enrolled` needs the WireGuard key of the peer and a fresh handshake. `control-plane-synced` needs the
  deployment set options.
