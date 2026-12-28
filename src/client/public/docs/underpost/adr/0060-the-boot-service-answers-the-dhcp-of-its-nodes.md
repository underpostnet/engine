# ADR 0060 — The boot service answers the DHCP of its nodes

## Status

Accepted for the code on 2026-12-25. No physical machine started this way yet. It changes one consequence of
[ADR 0057](0057-an-nfs-root-node-has-no-local-disk.md): the DHCP server of the LAN names no boot file.

## Context

- The EEPROM holds a static address, and the firmware loads over TFTP. The UEFI does not use that address: it asks DHCP for
  an address and a boot file at each start.
- The router of the LAN is the DHCP server. It gives no boot file, and many routers cannot.
- MAAS as the DHCP server needs a network of its own, or the DHCP server of the router off.
- The first start of a Raspberry Pi 4 stopped at `PXE-E18`: the UEFI got no offer.

## Decision

1. **The boot service answers DHCP** when `network.dhcpAuthority` is `external`. With `maas`, MAAS answers and this service
   goes.
2. **It answers the declared nodes only.** Each node has one entry: its MAC, its management address and its UEFI loader.
   Every other machine gets no answer here, and its lease comes from the router.
3. **It is the dnsmasq of the host, as `underpost-boot-dhcp.service`.** A node needs the answer at each start, so the
   service does not end with a command. It gives no DNS and holds no lease.
4. **The list of published nodes gives its configuration,** as it gives the GRUB dispatcher. `--commission` and
   `--nfs-rollback` converge both, under one lock. An unchanged configuration restarts nothing.
5. **`--commission` converges it before each wait for the mount.** A stopped session continues with a working answer.

## Consequences

- The router needs no change, and no other device of the LAN depends on the boot service.
- The boot service must be on at each start of a node. The TFTP server already has this need.
- When the router offers an address too, the UEFI takes the offer that has a boot file.
- The firewall opens UDP port 67 to machines with no address. A machine that forges the MAC of a node gets its address and
  its loader. TFTP already gives it the same files.
- The host needs the package `dnsmasq`. The session stops with the command that installs it.
