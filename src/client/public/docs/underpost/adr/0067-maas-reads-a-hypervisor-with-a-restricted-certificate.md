# ADR 0067 — MAAS reads a hypervisor with a restricted certificate

## Status

Accepted on 2026-12-27. On that day MAAS 3.8.1 read the VM host of LXD 6.10.3 completely, and set the machine to `Deployed`.
[ADR 0069](0069-maas-shows-the-vms-of-a-hypervisor-with-a-read-only-identity.md) replaces decision 3 and the LXD project of
decision 1.

## Context

- MAAS showed an installed hypervisor as `New` until its whole topology was ready, and it had no LXD host.
- A MAAS VM host needs the LXD API on the network. A client certificate with no restriction has the rights of root on the
  hypervisor, and MAAS then also reads the VMs of the K3s cluster.

## Decision

1. **A topology run registers the VM host.** Its name is the node id, and its LXD project is `maas`. The run does it after its
   stages, also when a stage fails or waits, and only when LXD is installed.
2. **MAAS makes the key.** The private key stays in MAAS. The certificate goes through the authority to the hypervisor.
3. **The certificate is restricted.** It has rights in the project `maas` only, and this project has the restrictions of LXD.
   MAAS does not see `underpost-k3s`, so it cannot commission or delete a K3s VM. One restriction is off,
   `restricted.devices.nic=allow`: MAAS reads each network card of the host, to find its machine by the MAC address.
4. **The API is for one host.** LXD listens on the management address. The firewall opens port 8443 for the address of the
   MAAS controller only.
5. **MAAS sets the status.** It finds the machine of the VM host by its MAC address, and sets it to `Deployed`.
6. **MAAS is an inventory.** A failure of these steps is a line in the log. The next run does them again.

## Consequences

- A `Deployed` machine can have a topology that is not ready. `--topology-show` has the state of the topology.
- A new install of the hypervisor deletes its MAAS machine with `force`. MAAS then also deletes the VM host and its VMs in the
  project `maas`. The install erases the same disk.
- A VM that MAAS makes in the project `maas` can use each network card of the hypervisor.
- A VM that MAAS makes in the project `maas` counts in the memory check of a topology.
