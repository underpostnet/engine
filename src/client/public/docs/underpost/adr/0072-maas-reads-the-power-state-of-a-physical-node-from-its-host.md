# ADR 0072 — MAAS reads the power state of a physical node from its host

## Status

Accepted for the code on 2026-12-27. The MAAS of the fleet did not run it yet.

## Context

- No physical node has a power controller. Its MAAS machine has the power type `manual`, and MAAS shows `unknown` for it.
- MAAS knows four states: `on`, `off`, `unknown` and `error`. It has no other label, and its API sets no state.
- The power type `webhook` reads the state from a URL. A rack controller asks each five minutes, and only when the address of
  the URL is on one of its subnets. A URL with `localhost` gets no question.
- MAAS reads the power state of a VM from its VM host
  ([ADR 0069](0069-maas-shows-the-vms-of-a-hypervisor-with-a-read-only-identity.md)).

## Decision

1. **The MAAS host answers.** `underpost-maas-power.socket` listens on its management address, port 9119. systemd starts one
   script for each request, with no privilege. The script sends an ICMP echo to the node.
2. **A reply is `on`, no reply is `unknown`.** A node that is off and a node with a cable fault look the same, so the service
   never says `off`.
3. **The service cannot start or stop a node.** It refuses these requests, so MAAS shows an error and the node stays as it is. It
   answers its own host only, and the firewall opens no port.
4. **`--network-normalize --apply` converges it** for each live physical node. `power` of the report has the state that MAAS
   reads. A VM and a node in commissioning keep their power type.

## Consequences

- **Release** in MAAS asks for a stop, which the service refuses. With `manual`, MAAS released the machine at once.
- A node that blocks ICMP is `unknown`.
- A node that goes off changes to `unknown` in MAAS after five minutes or less.
