# ADR 0039 — Provisioning controller identity and management address

## Status

Accepted for the code on 2026-12-17. No physical machine is commissioned with it yet. It replaces, in
[ADR 0038](0038-signed-ipxe-commissioning-and-primary-disk-selection.md), the rank of decision 5, the controller and
plan transfer of decision 7, the discovery cleanup of decision 9, and the boot key consequence. It renames four stages
of the record of [ADR 0037](0037-bootstrap-trust-and-typed-node-membership.md).
[ADR 0040](0040-nfs-root-identity-and-enrollment.md) applies decisions 1, 4, 5, 6 and 9 to an NFS-root node. Its
hosts are those of [ADR 0056](0056-an-nfs-root-has-a-persistent-target-and-boot-service.md).
[ADR 0041](0041-maas-network-normalization-and-layered-bare-metal-configuration.md) supersedes decisions 5 and 11.
[ADR 0052](0052-a-boot-medium-has-a-one-time-boot-key.md) replaces decision 8.

## Context

- The MAAS controller was the fleet node with the `baremetal-provisioning` capability, and the `control` role held it.
  The Kubernetes control plane became the commissioning controller by default, and the operator reached it with a raw
  `wireguard --cmd` to `localhost.localdomain`.
- The address of a node came from its WireGuard peer, and the installed system had a static profile. Nothing checked
  it against MAAS, the DHCP and IPAM source of the provisioning network.
- The selector chose the largest of several internal disks.
- The boot signing key was an unencrypted file, and the session token could prove a first boot more than once.

## Decision

1. **Assigned capability.** No role holds `baremetal-provisioning`. A node document assigns it in `capabilities`, so
   a workstation, a dedicated host or a control node runs MAAS provisioning only when its document says so. The
   authorization decision reads the capabilities of the node document.
2. **Explicit controller.** `provisioning.controller.id` of the target names its provisioning controller. The plan
   binds its node id, address and controller key. A session runs only on that node: another host refuses the plan
   before it reads MAAS.
3. **Operator workflow.** The operator runs three commands on the workstation: `--ipxe-build-iso`, `--commission` and
   `--enroll`, or `--nfs-build`, `--commission` and `--enroll` for an NFS-root node. A controller on the workstation runs in the process of the operator: the authority decides
   `baremetal.session` on the capabilities of the controller document, with no binding, no executor action and no
   WireGuard call. A remote controller receives typed requests of the executor action `commission`:
   - `controller-key` and `record`: operation `baremetal.read`;
   - `network`, `receive` and `start`: operation `baremetal.session`, which needs the role `baremetal-operator` and
     the capability.

   `baremetal-commissioner` keeps the MAAS host itself: its services, images, machine records and boot files.

4. **Party check.** Before any MAAS read, the authority checks the spec and the grant and executor action of each
   party: a remote controller (`baremetal-operator`, `commission`), the control plane of a join
   (`cluster-membership-issuer`, `cluster-token`, `cluster-member`) and the target of a join
   (`cluster-membership-joiner`, `cluster-join`). The token stays with the issuer: a joiner and an operator cannot
   issue it.
5. **Management address.** MAAS is the one DHCP and IPAM source. Underpost assigns no address and probes none.
   - The node document names the mode: `dhcp` (a MAAS lease, the default) or `reserved-dhcp` (a fixed address).
     `--management-ip` names a fixed address only for a document with none, else it must be the reserved address of
     the document. `--ip-address` keeps its meaning.
   - The `provisioning` section of a node document takes its known fields only: a reader refuses an unknown field.
   - Before it signs, the authority asks the controller to read MAAS: the subnet of the address or of the controller,
     its VLAN with MAAS DHCP on, a primary rack controller, no external DHCP server, and a dynamic range.
   - A fixed address needs MAAS 3.6 or later, an address outside the dynamic range that MAAS does not hold, and no
     reservation of the address or the MAC for another. The controller makes the IP/MAC reservation and reads it
     back. The plan binds the network, the reservation and the source of the address.
   - No other fleet node may hold the address.
   - The installed system takes its address from DHCP, on the interface of the management MAC. The initramfs of an
     NFS root does the same.
6. **Stages.** `hardware-verified` becomes `maas-discovered`. The new `management-address-observed` records the address
   MAAS observed, which must be in the subnet of the plan and, for a fixed address, the reservation.
   `ephemeral-booted` becomes `underpost-installer-booted`, and `bootstrap-authenticated` becomes
   `installer-ssh-authenticated`. MAAS native commissioning is not a stage: the session uses MAAS discovery only.
7. **Conservative selection.** `primary-internal-v1` selects only when exactly one internal disk is eligible. Two or
   more are `ambiguous`, whatever their bus or size, and `provisioning.disk.byId` names one. The installer deactivates
   the LVM volume groups of an old install only when no volume of the group is open.
8. **Boot signer.** The boot signing key is encrypted at rest under a passphrase. The passphrase comes from the
   terminal to openssl through stdin only. The signer has three members (`certificate`, `keyId`, `sign`), so a
   hardware key can replace it.
9. **Session token.** The token is used once: the enrollment renames it away when the first boot passes, so a second
   enrollment of the same token fails. It expires with its plan and stays out of the installed system.
10. **OS and network test.** `--without-cluster` signs a plan with no Kubernetes membership: no cluster check, no
    token, and `cluster-reconciled` is `not-applicable`. Its report has the outcome `ready-without-cluster`, never
    `ready`.
11. **Discovery cleanup.** A session removes the stale MAAS discoveries of the MAC addresses of its plan before it
    waits, so the observed address is of this boot. It waits for the reserved address: another address is of another
    system on the machine, and a new run observes again. `--clear-discovered` keeps its global meaning outside the
    lifecycle. The session of an NFS root removes none: the mount of its release proves the boot, and MAAS reports a
    known address at most once in ten minutes.
12. **Source pair.** A fleet sync that converges every selected node records its channel and pair in the state root
    of the authority. A commissioning takes that pair unless the operator pins one; the deployment set still checks it
    against the published heads, so a channel that moved since the sync stops the command.

## Consequences

- The control node holds no provisioning capability until its node document assigns it. The current MAAS host needs
  `"capabilities": ["baremetal-provisioning"]` in its node document, and a policy revision of its root binding.
- The operator never targets `localhost.localdomain` and never writes a `wireguard --cmd` for a session.
- A network where another DHCP server answers, such as a home router, stops the plan. The provisioning VLAN is kept
  apart from that server; its DHCP is never turned off for a plan.
- A dynamic address can change after the reboot; a node the fleet reaches by address takes a reservation.
- The operator types the passphrase of the boot signing key when the key is made and when a boot medium is built.
- Tests cover the capability model, the party check, the MAAS address checks, the stages, the selector, LVM, the
  signer and the outcome. No machine has booted the signed iPXE script, and no MAAS 3.6 API answered these requests.
