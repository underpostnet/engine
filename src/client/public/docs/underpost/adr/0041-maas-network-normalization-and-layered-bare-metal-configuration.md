# ADR 0041 — MAAS network normalization and layered bare-metal configuration

## Status

Accepted for the code on 2026-12-18. No MAAS, host or network change is applied with it yet, and no physical machine
is commissioned with it. It supersedes decisions 5 and 11 of
[ADR 0039](0039-provisioning-controller-and-management-address.md), and decisions 8 and 10 of
[ADR 0040](0040-nfs-root-identity-and-enrollment.md), for the management address, the DHCP of a node and the trust
of an NFS root. The signed lifecycle, the stages and the enrollment do not change.

## Context

- A node took its management address from a MAAS DHCP lease, or from a reservation that the plan made. MAAS had no
  dynamic range, no gateway and no DHCP on the management subnet, so neither flow had a working address source.
- The workstation that runs MAAS takes its own address from the DHCP server of the LAN router, and that server answers
  on the same broadcast domain.
- A workflow was one entry of one package file for each machine. A new machine needed a new workflow, and the
  defaults of a deployment were repeated in each entry.
- A live worker had a node document and no MAAS record, and its workflow entry had no OS section.
- `--clear-discovered` removed every MAAS discovery, and `--remove-machines all` every machine.

## Decision

1. **Three network planes.** The provisioning plane is temporary: MAAS, the rack controller, TFTP and the images of a
   commissioning. The operations plane is persistent: the LAN gateway, the management addresses, DNS and the internet
   access of the nodes. The overlay plane is the WireGuard tunnel to the hub. An installed node uses the LAN gateway
   and the DNS servers of the policy, and does not depend on the provisioning controller.
2. **MAAS owns the addresses.** One MAAS reservation binds one verified MAC to one address of the reservation pool of
   `conf.baremetal.json`. A dynamic range exists only with the DHCP authority `maas`, and it is disjoint from the
   pool, because MAAS reserves no address inside a dynamic range. The address of a node comes, in order, from its node document, the operator, a reservation of its
   MAC, the address MAAS observed for its MAC, and the first address of the pool that MAAS shows free and no fleet
   node holds. A valid reservation never changes, and a changed MAC takes no reservation of another one. The pool is
   for new addresses: a live node keeps its address on the subnet, outside the pool too.
3. **Static configuration.** The node configures the reserved address statically: the iPXE script opens the NIC of
   the MAC with it, the kernel takes `ip=<address>::<gateway>:<netmask>:<hostname>:<interface>:none`, the kickstart
   takes `network --bootproto=static`, and the NetworkManager profile of the installed system is `method=manual`. An
   `iso-ram` node needs no DHCP. The firmware boot of an NFS root needs MAAS DHCP.
4. **One DHCP authority.** `network.dhcpAuthority` names the one DHCP server of the management network. With
   `external`, the LAN router is the DHCP server: MAAS keeps DHCP off, has no dynamic range, and holds the
   reservations as the IPAM record. With `maas`, MAAS is the only DHCP server of a dedicated VLAN: its DHCP turns on
   only when no other DHCP server answers and the controller has a static address. The normalizer changes no router.
5. **The normalizer.** `--network-normalize` reads the host, MAAS and the live fleet, and plans gates G1 to G6 with
   their blockers and MAAS changes. A blocker of scope `all` stops every change, one of scope `dhcp` stops the DHCP
   activation only, and one of a node stops the changes of that node only. `--apply` reads the state again, runs each
   change no blocker stops, and plans again to report the convergence. A second `--apply` changes nothing.
6. **Inventory is not commissioning.** A live node goes into MAAS as `deployed=true`, a node to commission as
   `commission=false`. MAAS runs no lifecycle of its own on either. `--network-normalize --apply` onboards each live
   node of the fleet, with the one MAC that a MAAS discovery or the neighbour table of the controller holds at its
   live address: it records the MAC, the MAAS system id and the address in the node document, and appends an
   onboarding record with the stages `maas-inventoried`, `management-address-reserved` and `onboarded`.
   `<node> --maas-reconcile --apply` does the same for one node to commission, with its MAC from the node document,
   the operator or the one new MAC MAAS observes. A plan only reads the reservation: it makes none.
7. **Layered configuration.** A generic workflow profile of the package owns the type, the architecture, the Rocky
   release and the pins. `engine-private/deploy/conf.baremetal.json` owns the enabled profiles, the MAAS controller
   and the management network. The `provisioning` section of the node document owns the profile of the node, its
   status, its MACs, its MAAS system id, its disk and its address. A JSON schema of the package checks each layer, and
   a plan binds the digest of each one. The positional argument of `baremetal` is the node id.
8. **Incomplete profiles.** `workflowStatus` `incomplete` keeps a live node in the inventory and stops every plan of
   it. A profile becomes `verified` for a node only after the operator verifies its OS, image, repositories and
   install requirements. No value is inferred.
9. **Explicit disk approval.** An `iso-ram` plan needs `disk.action` `wipe-and-install` in the node document.
10. **Trust of an NFS root.** On the shared LAN the trust profile is `restricted-lan-ip-filtered`; only an isolated
    provisioning segment gives `isolated-network`. `--commission` reads the reservation again before it exports a
    release.
11. **Scoped cleanup.** Nothing removes all MAAS discoveries or all machines. A session removes only the stale
    discoveries of the MACs of its plan, and `--remove-machines` takes system ids.

## Consequences

- A new machine needs a node document, not a new package entry. Many nodes share one profile.
- The live worker keeps its address, its node document and its cluster identity. Its onboarding changes MAAS
  records and its node document only.
- With the DHCP authority `external`, the firmware boot of an NFS root cannot run. An `iso-ram` commissioning can.
  An NFS root needs a dedicated MAAS VLAN, or a router PXE integration that is tested against the real firmware.
- MAAS does not see the leases of the router. The router DHCP pool must exclude the reservation pool; the normalizer
  warns about a MAC outside the fleet that uses an address of the pool.
- A firewall of the kubeadm host that trusts a whole LAN range is outside this decision and stays a separate work
  item.
