# ADR 0066 — A hypervisor runs the VMs of a signed topology

## Status

Accepted for the code on 2026-12-26. No real hypervisor ran it yet: its tests use a fake LXD provider.

## Context

- Each commissioned machine was a worker of the kubeadm cluster. A machine whose LXD VMs are Kubernetes nodes had no role,
  no signed declaration and no place in a fleet sync.
- The K3s setup of the LXD commands needed the engine and engine-private inside each VM. It took the K3s release of the day,
  and put the permanent node token on a command line.

## Decision

1. **Three cluster types stay apart.** `workstation-kind`, `baremetal-kubeadm` and `lxd-k3s`. A host is in one of them. The
   declaration, the plan and the host itself refuse a second one, and the message names both.
2. **A role and a capability.** The role `hypervisor` is no Kubernetes node. Its node document assigns `lxd-vm-host`.
   `--configure --host-profile lxd-vms-k3s` writes both, takes the host out of its node group and changes its grants.
3. **Two plans.** The commissioning plan installs the operating system. The topology plan (`tp-…`) names the VMs. A change of
   the topology never installs the host again.
4. **The declaration is one file.** `conf.hypervisor.json` holds the clusters, the VM subnet of each host and the VMs. The
   authority signs it with the digest of the VM image. The plan has no end date: it is the desired state of its host.
   `hypervisor-profile.js` is the one definition of the default role, cluster, network and VMs. `--configure` writes them to
   the documents when they are missing. A declared value never follows a new default.
5. **Each VM has its own identity.** It makes its machine id and its WireGuard key. It is a restricted peer of the hub: it
   can open nothing in the fleet. It holds no engine, no engine-private and no key of the authority. It runs no SSH server.
6. **The VM network is routed.** Each host has one /24 of `10.251.0.0/16` and a route to each other one over the management
   network. The host translates only the traffic that leaves this range. Flannel uses VXLAN between the VM addresses. The
   WireGuard hub does not relay the traffic of a cluster: it is a rented host outside the LAN. The internet downloads of a
   host with its VMs have one limit, which is active before the first download. The LAN and the tunnels have no limit.
7. **A cluster starts with one server VM.** It also runs pods. The operator adds an agent, on the same host or on another
   one, and a new hypervisor of a cluster that exists gets one agent. The API endpoint is the server VM: no address of a
   physical host is in it. One cluster has one server VM: more of them need an etcd quorum, which this version does not make.
8. **A join takes a token of 15 minutes.** The host of the server VM makes it after the fingerprint of the cluster matches.
   It goes to the agent on the standard input, and the authority revokes it after the join.
9. **One K3s setup.** `k3s-node-setup.sh` installs a pinned release for `cluster --k3s`, `lxd --vm-init` and a topology.
10. **A run repeats safely.** Each stage reads the live state, and has evidence in a record. A lost agent VM is made again. A
    lost server VM stops the run: the data of the cluster was on it. A run downloads no image that the host has. The log of
    each stage goes to the operator as it arrives, and to a file beside the record. A stage completes when the connection of
    its caller is lost, and the next run waits for it. A run refuses a host whose hypervisor code is not the one of the
    authority, and a new plan refuses a host whose network link or USB network adapter is slower than 100 Mbit/s.
11. **The VMs have their own LXD project.** The VMs, their images, volumes and profile are in `underpost-k3s`. The bridge is in
    `default`, which all projects share. No step changes another project. The memory of their running VMs counts.
12. **The operator names what a run deletes.** A run removes the images of old plans. A VM that no plan names and a volume that
    no VM uses can hold data: a report names them, and `--topology-remove` deletes the named ones.
13. **MAAS does not own the VMs.** A MAAS VM host tracks one project. MAAS 3.8 makes a machine of each new VM in it, starts to
    commission that machine at once, and deletes the VM with its machine. A VM host that tracks `underpost-k3s`, or no
    project, stops the run. [ADR 0067](0067-maas-reads-a-hypervisor-with-a-restricted-certificate.md) gives MAAS its own
    project.
14. **A fleet sync converges the network only.** `wireguard --sync` runs `lxd --topology-sync` on a hypervisor: the bridge, the
    routes and the tunnels of the running VMs. It reports a VM that is missing, stopped, changed or not declared.

## Consequences

- The management network of the hypervisors is one LAN. Hosts in two networks need another network design.
- A VM does not start with its host. After a restart, `lxd --restore` starts the VMs of the plan, the server first.
- A hypervisor never sleeps, also with a closed lid.
- The storage pool is a directory on the file system of the host: the kernel of Rocky Linux has no ZFS.
- The loss of the server VM is the loss of its cluster until a backup of its data exists.
- A node with an older engine does not know the role and the new grants. The fleet gets the engine before the declaration.
