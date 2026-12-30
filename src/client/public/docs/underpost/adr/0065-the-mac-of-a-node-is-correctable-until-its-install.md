# ADR 0065 — The MAC of a node is correctable until its install

## Status

Accepted for the code on 2026-12-26. It changes decision 2 of
[ADR 0041](0041-maas-network-normalization-and-layered-bare-metal-configuration.md): the reservation of a node to commission
follows the MAC of its document.

## Context

- The operator selects the MAC of a new machine in the MAAS discoveries. A wrong selection shows only when the machine
  starts from its boot medium.
- The boot medium showed the expected MAC only. The operator could not compare it with the machine.
- Each MAC change was refused as a new node. The wrong node kept its peer, its grants, its MAAS record and its address, and
  no command corrected them.

## Decision

1. **The first boot fixes the MAC.** A node in commissioning with no pinned host keys takes another MAC. The host keys prove
   the install. A node that has them, or that is in service, keeps its MAC: another machine is another node.
2. **The node document is the source.** `--configure --provisioning-mac` writes the MAC, and `--maas-reconcile` brings MAAS to
   it. The node keeps its id, address, peer and grants.
3. **Only a record of the node is replaced.** The MAAS machine must have the name and the system id of the node document. The
   reservation must have the comment `underpost:<node-id>`. MAAS changes no MAC of a reservation, so the command deletes it
   and creates it again.
4. **A plan is for its MAC.** `--commission` refuses a plan with another MAC than the node document has.
5. **The boot medium shows the machine.** Without the MAC of the plan, iPXE shows the MAC and the bus of each NIC it finds.

## Consequences

- A correction needs a new plan and a new boot medium.
- A stopped correction continues: each run compares MAAS with the node document.
