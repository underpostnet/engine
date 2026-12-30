# ADR 0068 — MAAS takes the hardware of a live node as a report

## Status

Accepted on 2026-12-27. On that day MAAS 3.8.1 took the processors, memory, disks and OS of four live nodes from this report.

## Context

- A live node goes into MAAS as `deployed=true` ([ADR 0041](0041-maas-network-normalization-and-layered-bare-metal-configuration.md)).
  MAAS then has its MAC and its address only: 0 processors, 0 GiB and no disk.
- MAAS reads the hardware of a machine that it installs, and of an LXD VM host
  ([ADR 0067](0067-maas-reads-a-hypervisor-with-a-restricted-certificate.md)).
- The MAAS tool for a live machine runs on the node as root. It downloads scripts and a program from the MAAS host with plain
  HTTP, and the node keeps a token of MAAS.
- The MAAS reader sends each network of a machine. MAAS makes a subnet of each one, also of the pod networks.

## Decision

1. **The authority reads the node.** `hardware` is one more fixed diagnostic of the executor. It uses the tools of the OS and
   changes nothing. The node gets no program, no token and no route to MAAS.
2. **The MAAS host makes the report.** It has the format of the LXD resources API, and MAAS takes it with the token of the
   machine. This is the path that MAAS uses for a VM host.
3. **The report has the management interface only.** The pod networks and the tunnel stay out of MAAS.
4. **`--network-normalize --apply` converges it.** It reads all nodes at the same time, and sends a report only when MAAS has
   other data. With no `--apply`, the report has a warning for a machine with no hardware.
   The first report of a machine sets its VLAN, and MAAS then drops its address. The run sends the report a second time.
5. **A hypervisor has one source.** MAAS reads it through its VM host, so it gets no report. Its VMs get one
   ([ADR 0069](0069-maas-shows-the-vms-of-a-hypervisor-with-a-read-only-identity.md)).

## Consequences

- MAAS does not see a new disk or a new OS release until the next `--apply`.
- The report has no list of PCI and USB devices, and no speed of the network card.
- `fleet-sync-operator` also grants `host.diagnose`. The catalog changes, so the fleet needs one sync before the first read.
