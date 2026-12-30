# ADR 0069 — MAAS shows the VMs of a hypervisor with a read-only identity

## Status

Accepted for the code on 2026-12-27. It replaces decision 3 of
[ADR 0067](0067-maas-reads-a-hypervisor-with-a-restricted-certificate.md), and the LXD project of its decision 1. The code of
MAAS 3.8.1 took a VM over with no commissioning, in a private database. The LXD of the fleet did not give this identity to
MAAS yet.

## Context

- MAAS is the inventory of the fleet, but it did not show the K3s VMs: its certificate had no right in their LXD project.
- MAAS commissions each VM that it finds and does not know. It deletes a VM when its machine is deleted, or when the MAC of the
  machine is gone from the project.
- LXD does not take `security.protection.delete` on a VM that runs.

## Decision

1. **MAAS tracks `underpost-k3s`.** It shows each VM of the topology in **KVM → LXD** and in **Machines**.
2. **Its identity is read-only.** The certificate of MAAS is an LXD identity in the group `maas`. The group has one right,
   `viewer` on the server. LXD refuses each start, stop, change and deletion that MAAS asks for.
3. **The record comes first.** Before MAAS reads the host, the run makes a `Deployed` machine with the MAC of each VM. MAAS then
   takes this machine for the VM and does not commission it.
4. **The record follows the VM.** A VM that was made again keeps its record, and the MAC of the record changes. A record that is
   not `Deployed` is made again.
5. **A VM gives its hardware as a node does.** `--network-normalize --apply` reads it on the hypervisor and sends the report of
   [ADR 0068](0068-maas-takes-the-hardware-of-a-live-node-as-a-report.md), which has the address of the VM.

## Consequences

- MAAS can make no VM on a hypervisor of a topology. **Compose**, **Commission** and **Release** fail for its VMs.
- The deletion of a VM machine in MAAS removes its record only. The next topology run makes it again.
- MAAS reads a VM host on request only. A change of the VMs is in MAAS after the next topology run.
- MAAS gets the VM subnet of each hypervisor. Its DHCP stays off there.
