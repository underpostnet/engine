# Baremetal Management

The MAAS control server of a host, its management network and MAAS inventory, and the nodes of two Rocky Linux 9
profile types. Both types run the signed commissioning lifecycle to the same worker: `iso-ram` installs a disk, and
`chroot-container` boots a node-specific NFS root over TFTP and keeps the identity and the data of the node on its NFS
target. That node has no local disk.

---

## Table of Contents

1. [Command](#command)
2. [Configuration](#configuration)
3. [Network Planes](#network-planes)
4. [Privileges](#privileges)
5. [Control Server](#control-server)
6. [Management Network and MAAS Inventory](#management-network-and-maas-inventory)
7. [Machine Management](#machine-management)
8. [Commission a Rocky Node](#commission-a-rocky-node)
9. [Commission a Hypervisor](#commission-a-hypervisor)
10. [Commission an NFS-Root Node](#commission-an-nfs-root-node)
11. [Logs](#logs)
12. [Options Reference](#options-reference)

---

## Command

```bash
underpost baremetal [node-id] [options]
node bin baremetal [node-id] [options]    # dev mode (--dev)
```

| Argument  | Description                                                     |
| --------- | --------------------------------------------------------------- |
| `node-id` | A node document of `engine-private/deploy/nodes/<node-id>.json` |

---

## Configuration

The configuration has three layers of declarative JSON. Each layer owns its facts; no layer repeats another.

| Layer             | File                                                                 | It owns                                                                  |
| ----------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Workflow profile  | `packages/underpost-cli/baremetal/profiles/<profile-id>.json`        | The type, the architecture, the Rocky release, the pins and the defaults |
| Deployment policy | `engine-private/deploy/conf.baremetal.json`                          | The enabled profiles, the MAAS controller and the management network     |
| Node document     | `engine-private/deploy/nodes/<node-id>.json`, `provisioning` section | The profile of the node, its MACs, MAAS id, disk and management address  |

`packages/underpost-cli/baremetal/schemas/` holds the schema of each layer: `workflow-profile.schema.json`,
`deployment.schema.json` and `node.schema.json`. A field that a schema does not name stops the command. Start the
deployment policy from `packages/underpost-cli/underpost.baremetal.config.example.json`; `--baremetal-config <file>`
names another file. No layer holds a secret.

The node document names the `architecture` of the machine, `amd64` or `arm64`, beside its role. The declaration of a node
takes it from the workflow profile, and a profile of another architecture is refused.

`node bin baremetal --config-set <path=value>` changes a field of the deployment policy, and `--apply` writes it. The
path has `/` between its keys, an empty value removes the field, and a result that is not valid is refused:

```bash
node bin baremetal --config-set maas/bootService=<node-id> --config-set network/dhcpAuthority=maas
```

For an NFS root the policy also names its hosts:

- `maas.bootService`: the MAAS host that serves TFTP. A workstation gives a warning: the node starts only while it is on.
- `maas.tftpAddress`: the LAN address of that TFTP server, when it is not the management address of its node. The address
  of the authority never gives it.
- `nfsTargets.<node-id>.<mount-point>`: one storage of a worker that may store NFS roots, with its `exportRoot`, the
  stable name of its `device`, the `serial` number of that disk, its `minFreeBytes`, and `primaryDisk`: a directory of the
  disk that the worker uses, or a disk of its own. A worker can have many storages, each on its own device. The command
  never chooses a target or a storage.

| Profile                                  | Type               | Architecture | Machine                                 |
| ---------------------------------------- | ------------------ | ------------ | --------------------------------------- |
| `rocky9-amd64-iso-ram`                   | `iso-ram`          | amd64        | A worker that commissioning installs    |
| `rocky9-arm64-iso-ram`                   | `iso-ram`          | arm64        | An ARM64 UEFI worker that it installs   |
| `rocky9-amd64-chroot-nfs-uefi-pxe`       | `chroot-container` | amd64        | A UEFI machine that boots an NFS root   |
| `rocky9-arm64-chroot-nfs-pftf-rpi4-uefi` | `chroot-container` | arm64        | A Raspberry Pi 4 that boots an NFS root |

No machine ran `rocky9-arm64-iso-ram` or a `chroot-container` profile yet. The iPXE build of the first one needs an ARM64
cross compiler.

- **`iso-ram`:** an iPXE USB device boots the signed installer. MAAS observes the machine, the provisioning controller
  takes it over SSH, selects the disk with `primary-internal-v1` and installs Rocky Linux 9. See
  [Commission a Rocky Node](#commission-a-rocky-node).
- **`chroot-container`:** the authority builds a signed release of the root of one node from the image of the profile,
  pinned by its digest, through QEMU when the architecture differs. The machine loads its kernel over TFTP and GRUB from
  the boot service, and mounts its release and its state over NFSv3 from the NFS target. See
  [Commission an NFS-Root Node](#commission-an-nfs-root-node).

The `boot.adapter` of a `chroot-container` profile holds what is of one kind of machine. Nothing else in the workflow has a
branch for a machine or an architecture:

| Adapter          | It holds                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------ |
| `pftf-rpi4-uefi` | The pinned PFTF firmware, the Raspberry Pi 4 models, and an EEPROM that a person sets once |
| `uefi-pxe`       | Nothing to install: the firmware of the machine has a UEFI network boot                    |

The profile pins the firmware by its URL and its SHA-256. The firmware belongs to the node, not to a release, so no plan
holds the pin. Each `--commission` that waits for the node and each `--nfs-rollback` bring the TFTP directory of the node
to the pin of the package on the boot service. They replace only the files that differ. A new pin needs no new release.

Both types end with the same enrollment: `--enroll` makes the node a WireGuard peer and a kubeadm worker.

The `provisioning` section of a node document holds:

| Field                       | What it is                                                                                                        |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `workflow`                  | The profile of the node                                                                                           |
| `workflowStatus`            | `verified`: a plan can run. `incomplete`: the profile is not verified for this node                               |
| `machine.macAddresses`      | The MACs of the machine, the wired management NIC first                                                           |
| `machine.maasSystemId`      | The MAAS machine of the node                                                                                      |
| `machine.model`             | The hardware model, one that the boot adapter supports (`chroot-container`)                                       |
| `rootfs.storage`            | `{"kind": "nfs", "targetNode": …, "mountPoint": …}`: the worker that stores the root of the node, and the storage |
| `boot.networkMode`          | How the boot firmware gets its address: `dhcp` or `static` (`chroot-container`)                                   |
| `disk.byId`                 | The install disk of an `iso-ram` node, optional. A `chroot-container` node has none                               |
| `disk.action`               | `wipe-and-install`: the explicit approval of the disk install of an `iso-ram` node                                |
| `network.managementAddress` | The management address MAAS reserves for the first MAC                                                            |

`--maas-reconcile` and `--network-normalize --apply` write `machine` and `network`. A plan binds the digests of the
profile, the deployment policy and the node document. `node bin baremetal <node-id> --config-show` prints the resolved
configuration with the source of each value; with no node, it prints the problems of each node document.

A profile holds no package list. `packages/underpost-cli/src/server/provisioning/rocky-baseline.js` holds the Rocky
baseline of every node and the network boot packages of an NFS root.

```bash
# Put the node in the MAAS inventory with its reserved management address.
node bin baremetal samsung-hoyt6yk --maas-reconcile --apply

# iso-ram: sign the plan and build the USB device, then start the session.
node bin baremetal samsung-hoyt6yk --ipxe-build-iso . --authority-address <workstation-ip>
node bin baremetal samsung-hoyt6yk --commission

# chroot-container: converge its hosts, build and sign a release of its root, then serve it.
# The first command records the MAAS id of the node: commit, push and sync engine-private before the build.
node bin baremetal <rpi-node-id> --infra-reconcile --apply
node bin baremetal <rpi-node-id> --nfs-build
node bin baremetal <rpi-node-id> --commission

# Both: enroll the node.
node bin baremetal --enroll <plan-directory>
```

---

## Network Planes

| Plane        | Lifetime   | It holds                                                                            |
| ------------ | ---------- | ----------------------------------------------------------------------------------- |
| Provisioning | Temporary  | MAAS, the rack controller, TFTP, the boot files and the images of a commissioning   |
| Operations   | Persistent | The LAN gateway, the management addresses, DNS and the internet access of the nodes |
| Overlay      | Persistent | The WireGuard tunnel to the hub; general internet traffic stays on the LAN gateway  |

An installed node uses the LAN gateway of `conf.baremetal.json` and the DNS servers of the policy. It does not
depend on the provisioning controller. The node configures its management address statically: the iPXE script, the
kernel `ip=` argument, the kickstart and the NetworkManager profile all carry the address MAAS reserves for its MAC.
MAAS is the only source of address allocation.

---

## Privileges

The command runs as root or as a regular user. A host change runs as root: as it is in a root process, else
through `sudo`. On a terminal `sudo` can ask for the password; in CI or over SSH without a terminal it runs
`sudo -n`. When `sudo` refuses, the error names the operation and the remedy.

- **Root:** the MAAS snap and its system data, the MAAS CLI (it uses the profile that the control server
  setup logs in as root), `chroot`, the mounts, the releases of an NFS root and their TFTP boot files,
  `/etc/exports.d`, `exportfs`, the NFS service, the firewall, `tcpdump` and the package installs.
- **The rootful Podman storage:** every stage of an NFS root build (pull, inspect, create, export and remove)
  uses the storage of root. A failed stage removes its temporary container and stops the build.
- **The invoking user:** the snap data in the home of the user and the iPXE build. The command installs the iPXE build
  packages as root first.

An NFS root build never removes or replaces a release: each build makes a new one, and an interrupted build leaves only
its staging tree.

`--nfs-sh` copies a `sudo chroot …` command to the clipboard. It is an instruction for you: the command does
not run it.

`--control-server-install` installs `snapd`, then runs `packages/underpost-cli/scripts/maas-setup.sh`. The script runs as root and checks it. To run it by hand, use
`sudo bash scripts/maas-setup.sh`. The PostgreSQL database of MAAS (`--control-server-db-*`)
keeps its own `sudo` commands. [ADR 0013](../../underpost/adr/0013-command-execution-and-privileges.md)
records the privilege boundary.

## Control Server

The control server is the bare-metal provisioning controller: a MAAS region and rack controller that runs on the host itself, with its PostgreSQL database, and serves DHCP, TFTP and PXE on its provisioning network. It is not a Kubernetes workload and needs no WireGuard peer. MAAS registers no SSH key: a commissioned machine trusts only the controller key of its signed plan.

Run `underpost baremetal` on the provisioning controller: the node whose document assigns `"capabilities": ["baremetal-provisioning"]`. No role holds the capability. On any other node with a node document the command refuses, whatever its role: control, worker, hub or workstation. A host with no node document runs it, so a new LAN host can install the controller before it joins the fleet.

### Install

```bash
underpost baremetal --control-server-install --ip-address 192.168.1.10
underpost baremetal --control-server-install --ip-address 192.168.1.10 --ip-file-server 192.168.1.10
```

Installs and initializes the MAAS region and rack controller on the default interface of the host. `maas init` needs
the MAAS database: run `--control-server-db-install` first. The install turns on no DHCP: MAAS serves DHCP only on a
provisioning network that is configured and reviewed apart, never on a network where another DHCP server answers.

### Uninstall

```bash
underpost baremetal --control-server-uninstall
```

### Restart and Stop

```bash
underpost baremetal --control-server-restart
underpost baremetal --control-server-stop
```

### Database

MAAS stores its machine inventory in PostgreSQL 17. PostgreSQL runs on the control host, as the `postgresql-17` systemd service with its data in `/var/lib/pgsql/17`. It is not a cluster workload: the PostgreSQL StatefulSet of `underpost cluster --postgresql` is a different service.

The database credentials come from the host configuration: `DB_PG_MAAS_NAME`, `DB_PG_MAAS_USER` and `DB_PG_MAAS_PASS`.

```bash
# Install PostgreSQL and reconcile the MAAS role and database. Safe to run again.
underpost baremetal --control-server-db-install

# Report the installation, the MAAS role and owner, and the databases.
underpost baremetal --control-server-db-status

# List the tables of the MAAS database, or of a named database.
underpost baremetal --control-server-db-tables
underpost baremetal --control-server-db-tables maas

# Drop the MAAS database and role. The value must repeat DB_PG_MAAS_NAME.
underpost baremetal --control-server-db-drop maas

# Remove the packages. The data directory stays.
underpost baremetal --control-server-db-uninstall

# Remove the packages and delete the data directory.
underpost baremetal --control-server-db-uninstall --control-server-db-purge-data
```

Each database operation reads the host state first and changes only what differs. Add `--dry-run` to see the changes without making them.

The MAAS role has `LOGIN` and owns the MAAS database. It has no other privilege: no `SUPERUSER`, `CREATEDB`, `CREATEROLE` or `REPLICATION`. An install on a host with a privileged MAAS role removes those privileges.

A purge refuses when the server holds a database other than the MAAS database and the system databases.

---

## Management Network and MAAS Inventory

### Normalize the network

```bash
node bin baremetal --network-normalize           # read only: prints the plan
node bin baremetal --network-normalize --apply   # on the MAAS controller
```

`--network-normalize` reads the host (its addresses, routes, DHCP lease, IPv4 forwarding and masquerade), MAAS (its
subnet, VLAN, ranges, rack controller, reservations, machines and discoveries) and the live fleet (the node documents
with a `provisioning` section and the management hosts of their WireGuard peers). It prints each gate, each blocker
and each MAAS change. It changes nothing.

| Gate | Name               | A blocker                                                                                          |
| ---- | ------------------ | -------------------------------------------------------------------------------------------------- |
| G1   | MAAS readiness     | MAAS answers no API through its admin profile                                                      |
| G2   | Network inventory  | This host has no one address in the subnet; MAAS has no one subnet or rack link                    |
| G3   | DHCP authority     | With `maas`: another DHCP server answers, or this host takes its address from DHCP                 |
| G4   | Address policy     | A dynamic range that the DHCP authority does not allow, or an address inside it                    |
| G5   | Machine inventory  | A node has no one verified MAC, or MAAS holds a conflicting machine                                |
| G6   | Gateway and egress | The LAN gateway of the policy is no default route of this host; a warning on an `isolated` network |

`network.dhcpAuthority` of `conf.baremetal.json` names the one DHCP server of the management network:

- **`external`:** the LAN router is the DHCP server. MAAS keeps DHCP off and has no dynamic range, and the whole
  reservation pool is for nodes. MAAS holds the reservations as the IPAM record, and each node configures its address
  statically. An `iso-ram` node needs no DHCP. The boot service answers the UEFI of an NFS root node, and no other
  machine. Keep the reservation pool out of the DHCP pool of the router.
- **`maas`:** MAAS is the only DHCP server of a dedicated VLAN, with `network.dynamicRange`. A blocker of G3 stops
  the DHCP activation only; the other changes still apply.

The normalizer changes no node, router or firewall. The MAAS controller gets one service, which reads the power state.

`--apply` reads the state again and runs each change that no blocker stops. A live node goes into MAAS as a deployed
machine (`deployed=true`): MAAS runs no commissioning, and the node is not drained, rebooted or booted. Its MAAS
reservation holds its live address. Its MAC is the one MAC that a MAAS discovery or the neighbour table of this host
holds at that address; two different MACs stop the node. Its node document gets its MAC, MAAS system id and address,
and an onboarding record in `<state>/commissioning/<node-id>/onboarding/` holds the stages `maas-inventoried`,
`management-address-reserved` and `onboarded`. The report is `converged` only when no blocker and no change remain. A
second `--apply` changes nothing and writes no new record. A node in commissioning is no live node: the normalizer
does not onboard it, and `--maas-reconcile` puts it into MAAS.

`--apply` also gives MAAS the hardware of each live node and of each VM of a hypervisor: its OS, processors, memory, disks and
management interface. The MAAS host reads the node with the fixed request `diagnose hardware`, which changes nothing there.
`hardware` of the report has one state for each machine: `unchanged`, `recorded`, or `failed` with its `problem`. A machine that
is off is `failed` and stops no other one: run the command again when it is on. MAAS reads a hypervisor itself, through its VM
host.

`--apply` also lets MAAS read the power state of each live physical node. `underpost-maas-power.socket` on the MAAS controller
answers MAAS: `on` when the node replies to an ICMP echo, else `unknown`. It cannot start or stop a node: **Power on**, **Power
off** and **Release** in MAAS give an error. `power` of the report has the state of each node, and `changed`. MAAS reads the state
again each five minutes. The power state of a VM comes from its VM host.

In MAAS, the scripts of a live node show `50-maas-01-commissioning` as `Passed`: it is this report. The others stay `Pending`,
for example `maas-lshw` and `maas-support-info`. This is correct: only a machine that MAAS starts runs them, and nothing here
uses their output.

`nodes` of the report gives each node document one class and one result:

| Class             | Node                                                 | MAAS record                 |
| ----------------- | ---------------------------------------------------- | --------------------------- |
| `rack-controller` | The MAAS controller of `conf.baremetal.json`         | Rack controller, no machine |
| `deployed`        | In service, with a `provisioning` section            | Machine, `deployed=true`    |
| `commissioning`   | `"lifecycle": "commissioning"`                       | Machine, `commission=false` |
| `not-inventoried` | On the management network, no `provisioning` section | None yet                    |
| `external`        | A hub, or an address outside the management network  | None, never                 |

| Result          | Meaning                                                                           |
| --------------- | --------------------------------------------------------------------------------- |
| `converged`     | MAAS holds the record and the reservation                                         |
| `pending`       | A change is planned: `--apply`, or `--maas-reconcile` for a node in commissioning |
| `reconciled`    | This `--apply` made the change                                                    |
| `excluded`      | An external node                                                                  |
| `blocked`       | `reason` names the missing input or the conflict                                  |
| `failed`        | MAAS refused a change                                                             |
| `not-reachable` | MAAS answers no API                                                               |

A live node keeps its address, also outside the reservation pool. The report then warns you to exclude the address from
the DHCP pool of the router.

A live node that has no `provisioning` section is `not-inventoried`. `--onboard` puts it in the inventory:

```bash
node bin baremetal --network-normalize --onboard <node-id>=amd64           # or arm64; prints the plan
node bin baremetal --network-normalize --onboard <node-id>=amd64 --apply
```

The plan takes the one MAC that MAAS or this host observes at the live address: compare it with the MAC on the machine
before `--apply`. `--apply` writes the `architecture` and the `provisioning` section, with that MAC, the MAAS system id
and the address. The command refuses the MAAS controller, a hub and a node in commissioning. MAAS takes no hostname with
a dot: rename such a node first.

A node keeps one MAAS machine when its id changes: the normalizer finds the recorded system id and changes the hostname
of that machine.

### The MAAS status follows the lifecycle

| Node document                  | MAAS status | Written by                                               |
| ------------------------------ | ----------- | -------------------------------------------------------- |
| `"lifecycle": "commissioning"` | `New`       | `--maas-reconcile --apply`, and `--unenroll` at its end  |
| In service                     | `Deployed`  | `--enroll` at `ready`, and `--network-normalize --apply` |

MAAS gives a machine these statuses only when it creates the record. When the lifecycle changes, the command deletes the
record and creates it again: the machine gets a new system id, which goes to the node document, and the default pool and
zone. The reservation belongs to the MAC, so it stays. The machine itself is not touched. A node in service whose record
has another status than `New`, `Ready` or `Deployed` is `blocked`, and the command changes nothing.

`--enroll` and `--unenroll` do not fail when MAAS does: they print the command to run on the MAAS controller. MAAS shows
0 cores and 0 GiB, because it does not commission the machine itself.

### Reconcile one node

```bash
node bin baremetal <node-id> --maas-reconcile           # plan
node bin baremetal <node-id> --maas-reconcile --apply   # on the MAAS controller
```

The MAC comes from the node document, from `--provisioning-mac`, or from the one new MAC MAAS observes while the
machine boots from the network. When MAAS observes more than one new MAC, the command lists them and stops: give
`--provisioning-mac`. The address comes from the node document, from `--management-ip`, or from MAAS: the first
address of the reservation pool that MAAS shows free and no fleet node holds. `--apply` creates or replaces the MAAS
machine and makes the reservation, then records the MAC, the MAAS system id and the address in the node document.

### Correct the MAC of a node

A node takes another MAC until its machine proves its install at the first boot. The node keeps its id, its address and its
grants:

```bash
node bin baremetal <node-id> --configure --apply --provisioning-mac <mac>
node bin baremetal <node-id> --maas-reconcile --apply
```

The second command replaces the machine record and the reservation of the wrong MAC. Then
[send the declaration](#before-you-start) and make a new plan: `--commission` refuses a plan of another MAC. After the first
boot, another MAC is another machine: give it its own node id.

## Machine Management

### Remove Machines

```bash
underpost baremetal --remove-machines <system-id>,<system-id>
```

Removes the MAAS machines of the given system IDs. Nothing removes all machines or all discoveries: the session of an
`iso-ram` install removes only the stale discoveries of the MAC addresses of its plan.

### List Resources

```bash
underpost baremetal --ls
```

Lists the MAAS boot resources and machines, and changes nothing.

---

## Commission a Rocky Node

Three parties commission a Rocky node, and each keeps its own responsibility:

| Party                                | Where it runs                         | Responsibility                                                                                   |
| ------------------------------------ | ------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Authority (the operator workstation) | The root-workstation authority        | Checks the grants, the cluster and the address, signs the plan, builds the USB, enrolls the node |
| MAAS provisioning controller         | The node that `maas.controller` names | Serves the boot files, watches MAAS, runs the controller stages                                  |
| Kubernetes control plane             | The first node of the `control` group | Issues and revokes the join token, reports the membership                                        |

The operator runs every command on the workstation, which does not need to host MAAS. An NFS-root node has two more
hosts, its boot service and its NFS target: see [Commission an NFS-Root Node](#commission-an-nfs-root-node).
[ADR 0039](../../underpost/adr/0039-provisioning-controller-and-management-address.md) records the boundaries, and
[ADR 0040](../../underpost/adr/0040-nfs-root-identity-and-enrollment.md) the NFS root.

This section is the `iso-ram` flow. [Commission an NFS-Root Node](#commission-an-nfs-root-node) is the
`chroot-container` flow: it shares these prerequisites and the enrollment.

### Before you start

- **The provisioning controller.** `maas.controller` of `conf.baremetal.json` names it, and its node document assigns
  the capability: `"capabilities": ["baremetal-provisioning"]`. No role holds it, so a Kubernetes control plane runs
  no provisioning stage unless its document names it. The workstation itself, a dedicated host or the control node
  can be the controller. MAAS stays a native host service, never a Kind workload.
- **The MAC address.** Start the machine with its network cable. MAAS shows its MAC in **Machines → Discovered**.
- **Declare the node.** `--configure` derives the WireGuard peer, the node document, the group of the node and the missing
  grants. It shows the changes, and `--apply` writes them. A second run changes nothing:

  ```bash
  node bin baremetal <node-id> --configure \
    --workflow rocky9-amd64-iso-ram \
    --disk-action wipe-and-install \
    --provisioning-mac <mac> \
    --values-file <file>
  ```

  `--disk-action wipe-and-install` is the explicit approval to erase the internal disk. `--disk-by-id` names the disk of a
  machine with more than one internal disk. A node in service takes no new approval: its disk holds its system.
  `--management-ip` and `--values-file` do the same as [for an NFS root](#before-you-start-nfs-root).

  The node joins as a worker: it is in node group `workers` of `production` in `engine-private/deploy/conf.cluster.json`,
  and its plan is a `join-worker` of topology `baremetal-kubeadm`, into the cluster of the `cluster.fingerprint` of that
  environment. A node of another role is recorded with `node bin wireguard --peer-add <peer-id> --build-conf` and the
  options `--node-name`, `--node-role` and `--provisioning-workflow`, and takes its grants from `auth users add`.

  A new document holds `"lifecycle": "commissioning"`. Until `ready`, the fleet uses the node only when a command
  names it: the event dispatcher does not probe or repair it, the default `wireguard --sync` does not select it, and
  no resource of its node group is placed on it. An existing document keeps its lifecycle.

- **The management network.** `node bin baremetal --network-normalize` shows no blocker of G1, G2, G4, G5 or G6.
  The reservation of the node needs MAAS 3.6 or later and is outside the dynamic range. The management network routes
  to the Kubernetes API endpoint.
- **The MAAS inventory.** `node bin baremetal <node-id> --maas-reconcile --apply` makes the machine record and the
  reservation of the declared address (see [Reconcile one node](#reconcile-one-node)).
- **Send the declaration.** Commit and push `engine-private`, then run `node bin wireguard --sync --config-only`. A node
  confirms only the policy that it holds, so do not run `--enroll` of another node between the declaration and the sync.
- **Grants.** The plan is signed only when each party holds its grant:

  | Root binding of              | Role                        | Executor actions                  |
  | ---------------------------- | --------------------------- | --------------------------------- |
  | The provisioning controller  | `baremetal-operator`        | `commission`                      |
  | The boot service (NFS root)  | `baremetal-operator`        | `commission`                      |
  | The NFS target (NFS root)    | `nfs-root-operator`         | `nfs-root`                        |
  | The Kubernetes control plane | `cluster-membership-issuer` | `cluster-token`, `cluster-member` |
  | The target, for a join       | `cluster-membership-joiner` | `cluster-join`                    |

  `--configure` gives the target its grants, the `break-glass` binding of each administrator, and the accounts of the event
  dispatcher on the node and on the control node: the control node repairs each node in service. Each binding takes the
  login key that its principal has.

  A node that takes the images of a private release also needs `service:release-importer`: the account
  `underpost-import`, the action `image-import` and the role `private-release-importer`, scoped to the deploy ids.

  A controller on the workstation needs no binding and no executor action: the authority runs its session in its own
  process, and the decision of `baremetal.session` checks the `baremetal-provisioning` capability of its document.
  Two roles keep the MAAS host apart from the sessions: `baremetal-commissioner` keeps the MAAS host (its services,
  images, machine records and boot files); `baremetal-operator` runs the sessions of signed plans. A control plane
  binding takes neither to issue a join token.

### 1. Build the boot medium (workstation)

Publish the control plane, then sync only the nodes that run an executor action of the plan: a remote provisioning
controller and the control plane of a join (`node bin private-release publish-control-plane …`, then
`node bin wireguard --sync --nodes <node-names> …`). A controller on the workstation needs no sync. A sync that
converges every selected node records its channel and pair on this host. The commissioning commands take that pair,
so they need no `--branch` or `--expect-*-head`:

```bash
node bin baremetal <node-id> --dev --ipxe-build-iso . --authority-address <workstation-management-ip>
```

`--branch` with both `--expect-engine-head` and `--expect-engine-private-head` pins another pair. Either way the pair
must still be the published head of its channel: a channel that moved since the sync stops the command.

The command does these steps in order:

1. It resolves the configuration of the node, checks the spec and resolves its provisioning controller. Each
   check up to step 3 runs before any MAAS read.
2. It checks the grants of each party: the controller, and for a join the issuer and the joiner. Then it makes and
   scans the pair that the enrollment sends: a private key file in `engine-private` stops the command here.
3. It checks the cluster of a join (endpoint, certificate names, versions).
4. It asks the controller to read the MAAS reservation of the address and MAC of the node. It makes no reservation:
   a missing reservation, another MAC, or an address inside the dynamic range stops it.
5. It asks for a new password of the administrator of the node, twice. See
   [Log in on the machine](#log-in-on-the-machine).
6. It signs the plan. The plan binds the controller, the management network, the storage policy, the pinned sources
   and every artifact. The authority key in the agent signs it.
7. It signs the boot files with a one-time key. The ISO trusts the certificate of this key only, and the key goes when
   the build ends.
8. It builds `./ipxe-<node-id>.iso` from iPXE v2.0.0 and sends the plan to the controller. The build shows its output
   and keeps it in `ipxe-build.log` beside the plan. It limits its jobs to the memory and the CPUs of the host, and
   stops with the reason when the host has too little memory. The iPXE script opens
   the NIC of the MAC of the plan with the reserved address, the LAN gateway and the netmask, and takes no DHCP. The
   kernel arguments, the kickstart and the NetworkManager profile of the installed system carry the same address.

### 2. Write the USB device

Write the ISO with balenaEtcher. Keep the USB device with you until the node is enrolled: it holds the one-time
session token of the plan.

### 3. Start the session (workstation)

```bash
node bin baremetal <node-id> --commission
```

The command starts the session of the newest plan of the node on its provisioning controller, and streams its
output. The controller:

1. Checks that it is the controller of the plan.
2. Serves the boot files, and logs each request: its start, its end with the size and the time, and a download that
   breaks. A long download logs its part, its rate and the time that is left, each 10 seconds.
3. Removes the stale MAAS discoveries of the MAC addresses of the plan.
4. Waits for MAAS to observe the machine at its reserved address. The boot of the plan takes this address without
   DHCP. When MAAS observes another address, another system runs on the machine: the session reports it and waits.

Keep the command running until it ends: it serves the boot files. MAAS reports a machine it already knows at most once
in ten minutes, so the wait can take that long.

### 4. Boot the machine

In the firmware, turn Secure Boot off and set the clock. The ISO holds no Secure Boot signature, and iPXE refuses every
boot file when the clock is before the build of the ISO. Then start the machine from the USB device.

The screen shows the Underpost banner when the kickstart starts, then one line for each step.

iPXE starts only on the machine that has the MAC of the plan. On another machine it shows the MAC and the bus of each NIC
that it finds, for 60 seconds. For the right machine with a wrong MAC,
[correct the MAC of the node](#correct-the-mac-of-a-node).

The machine loads about 1.6 GB: 230 MB in iPXE, then the installer image. During the image, its console stops at the
header of `curl` (`% Total % Received`) and shows no progress: read the session. 100 MB/s is a link of 1 Gb/s, and
1 MB/s is a link of 10 Mb/s, which takes 25 minutes.

iPXE boots only files the authority signed. The machine then shows the kernel log, loads the installer image and checks
its SHA-256 against the USB device. The installer environment checks the plan and starts a constrained SSH service.

The machine sends its status to the session at each step, and the session logs it:

| Status                     | Meaning                                                  |
| -------------------------- | -------------------------------------------------------- |
| `installer-image-verified` | The installer image is the image of the plan             |
| `ephemeral-booted`         | Anaconda runs the kickstart                              |
| `bootstrap-ready`          | The SSH service of the installer waits for the session   |
| `installing`, `installed`  | The step of the install that runs, then its end          |
| `failed`                   | The reason. After a failed image check the machine halts |

A long step sends a status each 5 seconds, with its time and the package that `dnf` works on. The full log is
`/tmp/ks-pre.log` on the machine until the reboot.

A status is a message for the operator only. The session takes control over SSH, and no stage reads a status.

### 5. Automatic install (provisioning controller)

1. `maas-discovered`: MAAS observes a MAC address of the plan at the reserved address.
2. `management-address-observed`: the address MAAS observed is in the subnet of the plan, and for a fixed address it is
   the reserved address.
3. `underpost-installer-booted`: the machine loads the installer from the session, then answers on SSH. The session
   waits up to 30 minutes after the last byte that the machine took. `installer-ssh-authenticated` then checks the plan of the boot.
4. `disk-selected`: `primary-internal-v1` selects the one eligible internal disk.
5. `install-approved`: the signed `wipe-and-install` policy of the plan.
6. `installing` and `installed`.

The selector excludes USB, removable, optical, loop, RAM, virtual and network disks, SD cards, eMMC boot areas,
read-only disks, disks under 16 GiB, and held, mounted or swap disks. Two or more eligible disks are `ambiguous`:
nothing is written, and the message names each one. Declare the node again with `--disk-by-id`, then make a new plan.
The installer deactivates the LVM volume groups of an old install only when none of their volumes is open.

When the session ends, the workstation takes the record of the controller back into the plan directory.

### 6. Enroll (workstation)

```bash
node bin baremetal --enroll <plan-directory> [--approve-hub-change]
```

`sources-synced` checks that the node holds the pair of the last fleet sync.

1. It checks the route, then the proof of the boot medium, then the first boot.
2. It uses the session token once, then deletes it.
3. It pins the host keys, sends the trust anchor and the pinned pair, and makes the node generate its WireGuard key.
   The node gets the two pinned commits with no history.
4. The node installs its npm packages and applies the policy. The command shows each step and each package, and a
   `[status]` line each 10 seconds without output. An NFS root takes some minutes: the target writes each file.

Ctrl-C is safe during the enrollment: the node stops, and `--enroll` starts it again. When the node still ends its old
run, `--enroll` says so: run it again after a minute.

When a run stops after it pinned the host keys, commit and push `engine-private`, sync the hub, then run `--enroll`
again: the node still gets the pair of its plan.

`--approve-hub-change` writes the public key to the peer: a peer write is not a network enrollment. Commit and push
engine-private, then sync the hub and the node. The sync does not start the tunnel of a worker. Start it, then run
`--enroll` again:

```bash
node bin wireguard --nodes <node> --cmd 'wireguard --wireguard-setup --wireguard-start'
```

The join renews the policy confirmation of the control-plane node and of the new node itself.

`cluster-reconciled` and `ready` read the live state of the node: the membership, and the tunnel. A stage passes at the
first read with nothing missing. Until then, the log shows what is missing when it changes. After 10 minutes with
something missing, the run stops with that reason. At `ready`, the authority signs `report.json` with the outcome
`ready`.

The outcome `ready` removes the lifecycle `commissioning` from the node document. Commit and push engine-private,
then sync the control node: the fleet then probes, syncs and places the node.

At the same outcome, the control plane gives a worker the role `worker`, which `kubectl get nodes` shows: until then
its role is `<none>`. When the control plane refuses, the run ends with a warning and the node stays in service.
A node that the event dispatcher cannot repair does not go in service: add its accounts, then run `--enroll` again.

Run `--enroll` again at any time, also after `ready` and after the plan expired. The run continues from the record and
the live node, and changes only what differs:

| The run finds                       | The run does                                               |
| ----------------------------------- | ---------------------------------------------------------- |
| A member that is not `Ready` yet    | Waits for it, and issues no second token                   |
| A joined node the cluster lost      | Opens `cluster-reconciled` again, then joins the node      |
| A `ready` record                    | Checks the live node, then sets the role and the lifecycle |
| No report, or one of another record | Signs the report again                                     |

An expired plan enrolls no node that has no identity yet.

### Take a worker out of the cluster

```bash
node bin baremetal --unenroll <plan-directory>
```

The control plane cordons the node, then removes it only when it has no workload. A workload is a pod that a drain
moves, or a claimed volume that only this node can mount. The DaemonSet pods and the pods of Kubernetes, Calico and the
storage provisioner are no workload. With a workload, the command names it, evicts nothing, and gives the node back its
scheduling state.

After the removal, the node document goes back to `commissioning` and the node resets its kubeadm state. The identity,
the tunnel and the sources stay, so `--enroll` with the same directory joins the node again. Commit and push
engine-private after the removal. When a run stops, run the same command again.

### Log in on the machine

The system provider makes each account that the policy binds on the node, with its sudoers file. The administrator logs
in at the console of the machine with the password of step 1, and `sudo <command>` asks for the same password. `root`
has no password. SSH takes keys only, and takes the key of the administrator after the enrollment:

```bash
node bin ssh <node-id>
```

Do not use the passphrase of an SSH key as this password: each node keeps a hash of the password. Change it on the
node with `passwd`.

`--console-account <file>` gives the logins from a file, with one `<user>:<SHA-512 crypt hash>` line for each user. Make a
hash with `openssl passwd -6`. A line of the administrator replaces the question for its password. Another user has no
privilege, and must be a console account of the policy when the policy declares one for the node:
[Standardize the accounts of the fleet](manage-ssh-access.md#standardize-the-accounts-of-the-fleet).

An NFS root has the same logins. Its release holds them, so `--nfs-build` asks for the password and takes
`--console-account`. To change a login, build a new release: `--enroll` changes no password. A machine that takes the
address of the node can read the hashes, so use a password that no other machine has.

The console takes the keyboard of `system.keyboard` in `conf.baremetal.json`. The build logs it with the name of each
user. Set the layout of the keyboard that is connected to the node, such as `latam` or `es`. With another layout, the
symbols of the password change, and the console answers `Login incorrect`. To see the layout, type the symbols at the
`login:` prompt, which shows them.

### OS and network test (optional)

`--without-cluster` with `--ipxe-build-iso` or `--commissioning-plan` signs a plan with no Kubernetes membership: no
cluster check, no token, and `cluster-reconciled` is `not-applicable`. Its report has the outcome
`ready-without-cluster`, and the node stays in commissioning. It is no worker commissioning: a worker needs a new plan
without the option.

### The commissioning medium

`node bin baremetal --commissioning-plan <node-id>` signs a plan, and
`node bin baremetal --commissioning-medium <plan-directory>` builds a full `medium.iso` with `mkksiso` (package
`lorax`) and sends the plan to its controller. `--commission --plan <plan-directory>` then starts its session.

### Stages

| Stage                         | Owner      | Passes when                                                                        |
| ----------------------------- | ---------- | ---------------------------------------------------------------------------------- |
| `planned`                     | Authority  | Grants, cluster and MAAS address pass, and the plan is signed                      |
| `maas-discovered`             | Controller | MAAS observes a MAC address of the plan, and the lease of the machine is held      |
| `management-address-observed` | Controller | The observed address is in the plan subnet, and is the reservation if one is fixed |
| `underpost-installer-booted`  | Controller | The installer answers over SSH; its first host key is pinned                       |
| `installer-ssh-authenticated` | Controller | A MAC address, the plan and each artifact digest match the plan                    |
| `disk-selected`               | Controller | The selector selects exactly one disk                                              |
| `install-approved`            | Controller | The signed storage policy approves the install of that disk                        |
| `installing`, `installed`     | Controller | The install ran, and its disk, layout, boot entry, release, key and proof match    |
| `first-boot-verified`         | Authority  | The proof of the boot medium holds, and the installed system matches the plan      |
| `identity-enrolled`           | Authority  | The executor answers, the pair is the plan pair, the commissioning key is refused  |
| `network-enrolled`            | Authority  | The tunnel key, address and hub peer hold, with a fresh handshake                  |
| `sources-synced`              | Authority  | The node holds the pair of the fleet                                               |
| `cluster-reconciled`          | Authority  | The API server reports the membership; `not-applicable` for an OS and network test |
| `ready`                       | Authority  | Every stage is complete; the authority signs the report                            |

### Recovery

```bash
node bin baremetal --commissioning-status <plan-directory>
```

| Result              | Meaning                            | Action                                                                                    |
| ------------------- | ---------------------------------- | ----------------------------------------------------------------------------------------- |
| `blocked`           | A stage waits for a named reason   | Remove the cause, then run the command of the stage again                                 |
| `failed`            | A stage that repeats safely failed | Fix the cause, then run the same command again                                            |
| `recovery-required` | `installing` or `installed` failed | The disk may be partial. Never run this plan again: check the disk, then build a new plan |

`--commission` continues a stopped session from its record. A failed `disk-selected` stage wrote nothing.

A new plan takes the machine from an old plan when no session of the old plan runs and its install did not begin. Stop
the old session, then build the new plan. After `installing`, the old plan holds the machine until it is `installed`,
fails or expires.

---

## Commission a Hypervisor

A hypervisor is a machine whose LXD VMs are the nodes of a K3s cluster. The machine itself is no node of a cluster. Its
operating system comes from the same install as [a Rocky node](#commission-a-rocky-node). Its VMs come from a second signed
plan, the topology plan.

### Before you start (hypervisor)

- **Virtualization.** Turn on VT-x or AMD-V in the firmware of the machine.
- **Resources.** A server VM has 2 CPUs, 3072 MiB and 30 GiB by default, and an agent VM has 2 CPUs, 3072 MiB and 50 GiB.
  The host keeps 2048 MiB and 20 GiB. No plan is signed for a host that is too small.
- **The network.** All hypervisors of a cluster are in the management network. `10.251.0.0/16`, `10.42.0.0/16` and
  `10.43.0.0/16` must be free.
- **The fleet.** Each node must have this engine before the declaration: an older one does not know the role `hypervisor`.

### 1. Declare the host and its VMs

```bash
node bin baremetal <node-id> --configure --apply \
  --workflow rocky9-amd64-iso-ram \
  --disk-action wipe-and-install \
  --provisioning-mac <mac> \
  --host-profile lxd-vms-k3s
```

It writes the role `hypervisor` and the capability `lxd-vm-host` in the node document, and takes the node out of the kubeadm
node groups. `conf.hypervisor.json` gets the cluster, the VM subnet of the host and its VMs. `conf.wireguard.json` gets one
peer for each VM. The grants of a worker leave the node, and `lxd-host-operator` takes their place.

The first hypervisor of a cluster gets one server VM, `k3s-control`, which also runs pods. Each other hypervisor gets one agent
VM that joins it. These options change the declaration:

- `--cluster-id` names the cluster. The default is `production-lxd-k3s`.
- `--vm-role agent,agent` declares two agents at least. A VM that is declared counts.
- `--vm-resources "k3s-worker=4,8192,80"` sets the CPUs, the MiB of memory and the GiB of disk of a VM.
- `--vm-remove k3s-worker` takes an agent VM and its peer out.

`packages/underpost-cli/src/server/hypervisor/hypervisor-profile.js` is the one source of the default values. A command writes them
to the documents when they are missing. The documents then own them: a new default changes no declared host.

A worker in service does not become a hypervisor: take it out of the cluster first with `--unenroll`.

### 2. Install and enroll

Commit and push engine-private, sync the fleet, then do steps 1 to 6 of [a Rocky node](#commission-a-rocky-node).
`--enroll` first completes the operating system. Then it signs the topology plan and runs its stages:

| Stage                            | Passes when                                                                      |
| -------------------------------- | -------------------------------------------------------------------------------- |
| `planned`                        | The topology and the capacity of the live host pass, and the plan is signed      |
| `hypervisor-capability-verified` | The host has Rocky Linux 9, `/dev/kvm` and no kubeadm membership                 |
| `vm-plan-validated`              | The VMs fit in the memory, the disk and the CPUs of the host                     |
| `lxd-host-ready`                 | The host holds the signed plan, and its LXD daemon answers                       |
| `lxd-storage-ready`              | The storage pool exists                                                          |
| `lxd-network-ready`              | The bridge, the routes and the address translation are in place                  |
| `vm-created`                     | Each VM of the plan runs, from the image digest of the plan                      |
| `vm-os-verified`                 | Each VM has its name, its address and its packages                               |
| `vm-identity-enrolled`           | Each VM made its key, no two VMs share one, and `conf.wireguard.json` holds them |
| `vm-network-enrolled`            | Each VM has a handshake with the hub                                             |
| `k3s-control-initialized`        | The server VM runs the pinned K3s; `not-applicable` for a host with agents only  |
| `k3s-worker-joined`              | Each agent VM joined with its own token of 15 minutes                            |
| `cluster-membership-verified`    | Each VM is `Ready` with the declared address and release                         |
| `hypervisor-ready`               | Each VM runs. The authority signs the report, and the host is in service         |

The run stops two times for the hub. For the key of the host, continue as for [a Rocky node](#6-enroll-workstation). For the
keys of the VMs, commit and push engine-private, sync the hub, then run `--topology-reconcile --apply`.

### 3. See and change the topology

```bash
node bin baremetal <node-id> --topology-show
node bin baremetal <node-id> --topology-plan
node bin baremetal <node-id> --topology-reconcile --apply --approve-hub-change
```

- `--topology-show` prints the declaration, the state of the newest plan, how the live VMs differ, the nodes of the cluster
  and the MAAS VM host. It changes nothing. `plan.log` is the file with the log of each run of the plan.
- `--topology-plan` signs the declared topology, and `--topology-reconcile --apply` runs it. The second one also signs a plan
  when none holds the declaration.

| Task                            | Do this                                                                                                         |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Add an agent VM to a hypervisor | `--configure --apply --vm-role agent`, then the reconcile                                                       |
| Run a deployment in the cluster | [Run a deployment in a further cluster](place-resources-in-namespaces.md#run-a-deployment-in-a-further-cluster) |
| Add a hypervisor to a cluster   | Steps 1 and 2 with the same `--cluster-id`. Sync the fleet before `--enroll`                                    |
| Remove an agent VM              | `--configure --apply --vm-remove <vm>`, then the reconcile with `--topology-remove <vm>`                        |
| Replace a failed agent VM       | The reconcile with `--topology-remove <vm>`: it deletes, makes and joins the VM                                 |
| Remove a leftover VM or volume  | The reconcile with `--topology-remove <name>`                                                                   |
| Start the VMs after a restart   | `node bin wireguard --nodes <node-id> --cmd 'lxd --restore'`                                                    |
| Change the resources of a VM    | They count for a new VM only. The sync and `--topology-show` report the difference                              |

An agent joins the server VM of its cluster, on the same host or on another one. The host of the server VM makes the token, and
the authority takes it to the host of the agent. The cluster must have its fingerprint first. The sync before a second hypervisor
joins gives the first one its route to the new VM subnet.

To take a hypervisor with agent VMs only out of a cluster:

1. Remove each agent VM, as in the table.
2. Remove the host from `hypervisors` in `conf.hypervisor.json`, and its peer with `wireguard --peer-remove`.
3. Revoke the bindings of the host with `auth users revoke`, commit and push engine-private, then sync the fleet.

A lost server VM is a lost cluster. The run stops and makes no new one. Restore the VM, or empty the `fingerprint` of the
cluster in `conf.hypervisor.json` to declare a new cluster.

### LXD projects and MAAS

The VMs, their images, volumes and profile are in the LXD project `underpost-k3s`. The bridge `lxdbr0` is in `default`, which
all projects share. No command of the topology changes a VM of another project, and `--topology-show` lists them as `others`.
The memory of their running VMs counts in the capacity check.

A run removes the images of old plans. Other leftovers can hold data, so the operator names them: `undeclared` are VMs that no
plan names, and `volumes` are custom volumes that no VM uses. `--topology-remove` deletes a VM only when a topology plan of
that host made it, and refuses the server VM of a live cluster.

A topology run registers the hypervisor as a MAAS VM host with the LXD project `underpost-k3s`. MAAS then shows the machine of
the hypervisor and each VM as `Deployed`, in **KVM → LXD** and in **Machines**. MAAS only shows them:

- The identity of MAAS in LXD can read and cannot change. LXD refuses each start, stop, commissioning and deletion.
- The firewall of the hypervisor opens port 8443 for the MAAS controller only.
- The deletion of a VM machine in MAAS removes its record only. The next topology run makes the record again.

The run makes the record of each VM before MAAS reads the host, because MAAS commissions a VM that it does not know. The refresh
at the end gives MAAS the memory, CPUs and disk of the host, and removes the machines of VMs that are gone. When MAAS does not
answer, the run continues and logs it. `maas.problem` of `--topology-show` names each live VM that MAAS does not show.

`--network-normalize --apply` gives MAAS the address, the OS and the disks of each VM.

### The download limit of a hypervisor

LXD, the VM image, the packages of the VMs and K3s come from the internet. One packet rule on the hypervisor limits these
downloads together to 20 Mbit/s, so that the other machines of the LAN keep their connection. The LAN and the tunnels have no
limit. Set the value to less than half of the measured line when public services use the same line, on the authority:

```bash
node bin baremetal --config-set network/downloadLimitMbit=30 --apply
```

Then commit and push engine-private and run `--topology-reconcile --apply`: it signs a plan with the new value.

### The fleet sync of a hypervisor

`node bin wireguard --sync` runs `lxd --topology-sync` on each hypervisor in service. It brings the bridge, the routes and the
tunnel of each running VM to the synced documents. It makes, starts, changes and deletes no VM. A missing, stopped, changed
or foreign VM is a warning, with the command that corrects it.

### Recovery (hypervisor)

| State of the topology      | Do this                                                                                  |
| -------------------------- | ---------------------------------------------------------------------------------------- |
| `blocked`                  | Do what the reason says, then run `--enroll` or `--topology-reconcile --apply` again     |
| `failed`                   | Correct the reason, then run the same command: it continues with the VMs that exist      |
| The plan is not current    | The declaration changed: the next reconcile signs a new plan                             |
| The image is not available | The image server keeps the images of some days: run `--topology-plan` for the newest one |
| The image download stopped | Correct the link or the DNS of the host, then run the same command                       |
| `codeCurrent` is `false`   | The host has an older engine: publish the control plane and sync the host                |
| The network link is slow   | `live.link` has its speed, its USB speed and its gateway: use another cable or port      |

A failed topology never needs a new install of the host. Only a commissioning record with `recovery-required` does.

---

## Commission an NFS-Root Node

A `chroot-container` node boots from a release of its own NFS root, and keeps its identity and its data on the NFS
target. It has no local disk, and it never boots a USB device or Anaconda. It ends with the enrollment of
[6. Enroll](#6-enroll-workstation).

### Hosts (NFS root)

Four hosts have one responsibility each. The policy or the node document names each one, and no command chooses one.

| Host                    | Named by                                 | It does                                                             |
| ----------------------- | ---------------------------------------- | ------------------------------------------------------------------- |
| Authority               | the root-workstation authority           | Builds and signs the release, sends it, enrolls the node            |
| Provisioning controller | `maas.controller`                        | MAAS: IPAM, DHCP, discovery                                         |
| Boot service            | `maas.bootService`                       | TFTP: the firmware, GRUB, the kernel and the initramfs of each node |
| NFS target              | `provisioning.rootfs.storage.targetNode` | Stores, verifies and exports the releases and the state of the node |

The boot service is a MAAS host. No private signing key and no secret reaches the boot service or the NFS target. When
the boot service is the workstation, a node that runs continues without it, and a node that starts waits for it.

- **The root boot.** The boot adapter brings the machine to its UEFI network boot. The UEFI loads GRUB, and GRUB loads the
  kernel and the initramfs. The kernel mounts the release over NFSv3. This path uses no iPXE. A mounted root proves no
  identity.
- **MAAS.** MAAS is the one IPAM source. The kernel takes the reserved address statically
  (`ip=<address>::<gateway>:<netmask>:<node-id>:<interface>:none`). MAAS native commissioning never runs.
- **Underpost enrollment.** `--enroll` proves the identity of the node, makes it a WireGuard peer and joins it to the
  cluster.

### Persistent state (NFS root)

The NFS target holds one directory for each node. No release holds state, and no two nodes have one directory:

| Path of `<exportRoot>/nodes/<node-id>/` | It holds                                                                                                        | Export      |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ----------- |
| `rootfs/<release-id>/`                  | One verified release                                                                                            | to the node |
| `state/`                                | The machine id, the SSH host key, `/etc/wireguard` and `/etc/kubernetes`                                        | to the node |
| `state/runtime.img`                     | An XFS image, fully reserved: the data of the kubelet, of CRI-O and of pods, the engine checkout, the npm cache | in `state/` |
| `state.json`                            | The owner, the machine id, the layout and the phase (`new`, then `enrolled`)                                    | never       |
| `releases.json`                         | The active release, the one before it and the pending one                                                       | never       |

- The image exists because OverlayFS refuses NFSv3 as its upper layer, and the container storage needs OverlayFS. It also
  makes many small files fast: the export writes each new file to its disk before it answers.
- The node makes its keys only in the phase `new`. Later, a lost state or key is an error with a code, and Underpost never
  makes another identity in its place. Restore `state/` and `state.json` together from a backup.
- A new release and a rollback change no state. A release that needs another state layout is refused before a change.

### Before you start (NFS root)

- **The MAC address.** Start the machine with its network cable. MAAS shows its MAC in **Machines → Discovered**.
- **Declare the node.** `--configure` derives the policy, the WireGuard peer, the node document, the capabilities of the
  hosts, the group of the node and the missing grants. It shows the changes, and `--apply` writes them:

  ```bash
  node bin baremetal <node-id> --configure \
    --workflow rocky9-arm64-chroot-nfs-pftf-rpi4-uefi \
    --model 'Raspberry Pi 4 Model B' \
    --boot-service <node-id> --tftp-address <ip> \
    --nfs-target <node-id> --nfs-primary-disk-mount \
    --network-mode static --provisioning-mac <mac> \
    --values-file <file>
  ```

- **The management address.** `--management-ip <ip>` gives it. Without it the node takes the MAAS reservation of its MAC, or
  the first free address of the pool of `conf.baremetal.json`.
- **The values file.** `--values-file` writes `NODE`, `NODE_ADDRESS`, `MAC`, `TARGET`, `DEVICE`, `SERIAL`, `NFS_MOUNT` and
  `NFS_NODE_DIRECTORY` as shell variables. Its other lines stay. It refuses the file of another node.
- **The network mode.** `dhcp` needs `network.dhcpAuthority` `maas`, on a network where MAAS is the only DHCP server.
  `static` needs `external`: the EEPROM holds the address of the node. In the static mode the UEFI firmware still asks
  DHCP for its boot file. `underpost-boot-dhcp.service` of the boot service answers the MAC of each published node only,
  and `--commission` shows each request. The router needs no option. The two modes never mix.
- **The TFTP address.** The EEPROM of a machine holds it, so it must not change. The boot service refuses a DHCP lease.
  A TFTP directory is `underpost/<node-id>/`: the EEPROM of a Raspberry Pi 4 takes 32 characters.
- **The storage.** The NFS target is a `Ready` worker. The first node on its primary disk can take the first form. Each other
  node takes the second one: the storage of another node, or a new one on another device at another mount point:

  | Form                                                | The storage                                                          |
  | --------------------------------------------------- | -------------------------------------------------------------------- |
  | `--nfs-primary-disk-mount`                          | `/srv/nfs-root` on the disk in use. The target names its disk        |
  | `--nfs-device`, `--nfs-serial`, `--nfs-mount-point` | The disk that you name. A missing flag is an error: nothing is found |

  On a primary disk the exports are on the root file system of the target. Root on the node can then reach that file system
  with a forged file handle. A disk of its own limits this to the NFS roots.
  `--storage-inspect` lists the disks. `--storage-prepare` shows the plan of the mount, and `--apply` runs it.
  `--storage-format <serial>` erases a disk of its own, only with its serial number and a signed confirmation. When a
  target has many storages, `--nfs-mount-point` names one for these two commands. A node in service keeps its storage.

- **The capacity.** Read `df -hT` and `exportfs -v` on the target before you add nodes. Each node takes 32 GiB for its state
  and up to three releases. The nodes and the pods share the speed of a disk.

- **Converge.** `--infra-reconcile` reads the storage, the NFS service, the TFTP server, the network boot and the reserved
  address, in this order. `--apply` converges each one and stops at the first one that needs a person. It formats no
  disk and starts no DHCP server. MAAS refuses a machine of an architecture for which it holds no image, so the first
  ARM64 node also imports the ARM64 Ubuntu image into MAAS. An NFS root never starts from that image.
- **Trust.** On the shared LAN the trust profile of an NFS root is `restricted-lan-ip-filtered`: the export and the
  firewall rules name the one reserved address, and an NFSv3 root proves no identity until `--enroll`. NFSv3 proves no
  user: a machine that takes that address can read the state of the node. Only an isolated provisioning segment gives
  `isolated-network`.
- **TFTP is no access control.** TFTP has no login. The directory `underpost/<node-id>/` keeps the files of two nodes apart,
  and each machine that reaches the port can read all of them. They hold no key and no token. Three controls compensate: an
  isolated VLAN, the GRUB entry of each MAC, and exports that name one address. A machine can forge a MAC or an address, so
  only the VLAN keeps other machines out.
- **An address that stays.** Keep the reservation pool out of the DHCP pool of an external server: a MAAS reservation does
  not bind that server. `--infra-reconcile` and `--commission` stop when MAAS observed another machine at the address. A
  declared node keeps its address. If its document gets a new one, `--commission` waits while the node has a connection from
  the old one, then replaces the export.

### Many nodes at the same time

Each node has its own release directories, state, export file and TFTP directory. The files that nodes share have a lock on
their host. The kernel frees a lock when its process ends.

| Shared                                                          | A second process                                      |
| --------------------------------------------------------------- | ----------------------------------------------------- |
| The session of `--commission` on a workstation                  | Is refused, and the message names the running process |
| The policy, the topology, the cluster groups and the node files | Waits: `--configure`, `--infra-reconcile`, `--enroll` |
| `grub/grub.cfg` of the boot service                             | Waits, then writes the entry of every published node  |
| `/etc/fstab` and the exports of the NFS target                  | Waits. A transfer to the target waits for nothing     |
| The QEMU handlers of a build host                               | Waits for the first registration. Builds run together |

### The EEPROM of a Raspberry Pi 4

```bash
node bin baremetal <node-id> --eeprom-config [directory]
```

It writes `<directory>/<node-id>/eeprom-bootstrap/` (`./artifacts` by default) from the newest signed plan of the node, or
from its configuration when it has no plan. Beside it, `<node-id>-eeprom-bootstrap.zip` holds the same directory for a
computer that has the SD card. `--commission` writes the same bundle and zip.

| File                      | It is                                                                          |
| ------------------------- | ------------------------------------------------------------------------------ |
| `eeprom-boot.conf`        | The boot configuration: TFTP address and directory, boot order, network mode   |
| `apply-eeprom-config.sh`  | Checks the machine and the digest, then applies it. `--dry-run` shows the plan |
| `verify-eeprom-config.sh` | Compares the EEPROM with the configuration after the restart                   |
| `manifest.json`           | The node, the board, the network, the TFTP server, the digest and the plan     |
| `README.md`               | The steps for the person at the machine                                        |

- A person copies it to an SD card with Raspberry Pi OS Lite, applies it one time, and removes the card. No later start,
  release or rollback needs the card.
- `rpi-eeprom-config --apply` with no image installs the newest bootloader of the system. The script gives it the image of
  the version that the Pi runs. Another version needs `--image <file> --sha256 <digest>`.
- The bootloader tries the network first, then the SD card, then again. The MAC address of the board does not change, and
  no file of the TFTP server replaces the bootloader.

### 1. Build and sign a release (workstation)

```bash
node bin baremetal <node-id> --nfs-build --authority-address <workstation-ip>
```

The command first checks the spec, the grants, the cluster of a join, the MAAS address and DHCP, the NFS target and
the boot service. It asks for a new console password of each administrator. `--console-account <file>` adds a user with no
privilege: [Log in on the machine](#log-in-on-the-machine). Then it builds a release under the commissioning state of the
authority. It publishes nothing:

1. It pulls the image of the profile for the architecture of the node, and checks its digest and its architecture.
2. It exports the image into a staging tree. It replaces no release.
3. It checks the Rocky release key of the image, and installs the packages from the repositories of the profile
   with `gpgcheck`.
4. It runs the system script of the Rocky baseline, sets the console logins, enables the state unit and the login prompt,
   locks root and removes every SSH host key.
5. It writes the kernel, the NFS initramfs and the GRUB configuration of the node to `/boot`.
6. It records the tree digest and the boot digests, and makes one archive of the tree.
7. It signs the manifest, which names the boot service and the NFS target, then the plan, which binds its digest.

The chroot has its own mount namespace, so a stopped build leaves no mount on the host: run the same command again. On a
host of another architecture the chroot runs through QEMU and `binfmt_misc`; the release holds no QEMU binary. The
command prints the plan directory. `--commission` and `--enroll` take the newest plan of the node.

`--commissioning-plan <node-id>` signs a new plan for the newest signed release of the node, with no build.

### 2. Start the session (workstation)

```bash
node bin baremetal <node-id> --commission
```

1. `rootfs-verified`: the NFS target receives the archive over the executor, unpacks it into a staging directory,
   compares the tree with the signed manifest, and renames it into place. An interrupted transfer leaves no release.
2. `nfs-exported`: the target makes the state of the node when it has none, then exports the state, the release and the
   active release to the management address of the node only. It opens the NFS ports to that address when firewalld runs.
3. `tftp-published`: the boot service takes the boot files, checks them, converges the firmware, opens TFTP to the
   address of the node, answers the DHCP of its UEFI in the static mode, and replaces the GRUB dispatcher last. That one
   rename activates the release.
4. `eeprom-config-prepared`: the authority holds the EEPROM bundle of this plan. A machine with no EEPROM skips it.
5. `maas-discovered` and `management-address-observed`: as in the `iso-ram` flow, but a discovery that MAAS holds already
   is enough. The next stage proves the boot.
6. `nfs-root-mounted`: the target sees the node mount this release.

The session tells you when to power on the node. While it waits, it shows each TFTP and DHCP request of the node as a
`[boot]` line, from the journal of the boot service. It waits while the node runs a release already. Each run continues at
the stage that stopped, and a stopped transfer starts again from zero. A stage on another node prints a `[status]` line
while it is quiet: the bytes sent, the rate and the time left, then the node that works.

### 3. Power on the node

The node boots its release. Before SSH, WireGuard, CRI-O and the kubelet start, the state unit mounts the state of the
node, checks its owner, its machine id and its layout, and binds each persistent path. It makes the SSH host key only
while the state is new. It waits for a target that does not answer. On any other failure those services do not start, and
the node leaves a code on the target, which the status shows as `stateFailure`:

| Code                  | Meaning                                            |
| --------------------- | -------------------------------------------------- |
| `STATE_UNREACHABLE`   | The target does not export the state: it waits     |
| `STATE_MISSING`       | The export holds no state                          |
| `STATE_FOREIGN`       | The state is of another node or another machine id |
| `STATE_LAYOUT`        | The release needs another state layout             |
| `STATE_IDENTITY_LOST` | An enrolled node lost a key                        |
| `STATE_RUNTIME`       | `runtime.img` is absent or does not mount          |

### 4. Enroll the node (workstation)

```bash
node bin baremetal <node-id> --enroll [--approve-hub-change]
```

1. `nfs-state-verified`: the node answers with the host key of its state, which is the pinned key of the node document
   when one is pinned. Its identity is on its own NFS directory, and its runtime data is on its image.
2. `node-bootstrap-authenticated`: the node proves the boot token of this plan over its host keys. The token is used
   once.
3. The common stages, as in [6. Enroll](#6-enroll-workstation).

Run `--enroll` again after Ctrl-C or a lost connection. The run first ends what the last one left on the node: its
processes, its bundles, its Git locks and its partial packages. It never touches the SSH host key, `/etc/wireguard` or the
state. Complete packages install one time: the first sync and the cluster join use them again.

The node joins with the taint `underpost.net/commissioning:NoSchedule`, and only `ready` removes it. A reboot keeps the
same peer and the same Kubernetes node. After a new release, the node takes its membership from its state, with no
new join.

### Stages (NFS root)

| Stage                          | Owner        | Passes when                                                                    |
| ------------------------------ | ------------ | ------------------------------------------------------------------------------ |
| `planned`                      | Authority    | Each host, grant and address passes, and the plan is signed                    |
| `rootfs-built`                 | Authority    | The release is built and its manifest is signed                                |
| `rootfs-verified`              | NFS target   | The tree on the target is the tree of the manifest                             |
| `nfs-exported`                 | NFS target   | The kernel exports the release and the state to the address of the node only   |
| `tftp-published`               | Boot service | The boot files are those of the manifest, and the dispatcher names the release |
| `eeprom-config-prepared`       | Authority    | The EEPROM bundle is the one of the plan, or the machine has no EEPROM         |
| `maas-discovered`              | Controller   | MAAS observes a MAC address of the plan, and the lease of the machine is held  |
| `management-address-observed`  | Controller   | The observed address is the reservation of the plan                            |
| `nfs-root-mounted`             | NFS target   | The node mounts this release                                                   |
| `nfs-state-verified`           | Authority    | The host key and each state path are on the state of the node                  |
| `node-bootstrap-authenticated` | Authority    | The node proves the boot token of the plan, and its system matches the plan    |
| `identity-enrolled` … `ready`  | Authority    | As in the `iso-ram` flow                                                       |

### Status, a new release and a rollback

```bash
node bin baremetal <node-id> --commissioning-status
node bin baremetal <node-id> --nfs-rollback <release-id>
```

The status names the last stage and the next one, the host and the request of that stage, the reason, whether a retry is
safe, and the command that continues. It also names the NFS target and the boot service, the evidence of each one, the
releases they hold now and the state of the node. A host that does not answer is `unreachable`, never an error.

For a new release, build it while the node runs. Then power off the node, and run `--commission` and `--enroll` again.
The target keeps the active release and the one before it. `--nfs-rollback` exports and boots a retained release: restart
the node after it. The state does not change, and a release of another state layout is refused.

A node stops when its NFS target stops, and waits until the export returns. No second target or boot service takes over.

### Diagnosis

```bash
node bin baremetal <node-id> --nfs-sh
node bin baremetal <node-id> --rocky-tools-test
```

`--nfs-sh` copies the `sudo chroot …` command of the newest release build to the clipboard. `--rocky-tools-test` prints
what that build holds. The NFS target holds the verified copy, so a change to the build changes no release.

---

## Logs

```bash
underpost baremetal --logs dhcp
underpost baremetal --logs dhcp-lease
underpost baremetal --logs dhcp-lan
```

| Log ID       | Description                         |
| ------------ | ----------------------------------- |
| `dhcp`       | The log of the MAAS DHCP server     |
| `dhcp-lease` | The DHCP leases                     |
| `dhcp-lan`   | The DHCP traffic on the default NIC |

---

## Options Reference

### Control Server

| Option                                  | Description                                                             |
| --------------------------------------- | ----------------------------------------------------------------------- |
| `--control-server-install`              | Install the baremetal control server                                    |
| `--control-server-uninstall`            | Uninstall the control server                                            |
| `--control-server-restart`              | Restart the control server                                              |
| `--control-server-stop`                 | Stop the control server                                                 |
| `--control-server-db-install`           | Install PostgreSQL on the host and reconcile the MAAS role and database |
| `--control-server-db-status`            | Report the control server database                                      |
| `--control-server-db-tables [database]` | List the tables of a database (default: the MAAS database)              |
| `--control-server-db-drop <database>`   | Drop the MAAS database and role; the value must repeat its name         |
| `--control-server-db-uninstall`         | Remove the database packages; the data directory stays                  |
| `--control-server-db-purge-data`        | With the uninstall: delete the data directory                           |
| `--dry-run`                             | With a database option: report the changes without making them          |

### Machine Operations

| Option                                | Description                                |
| ------------------------------------- | ------------------------------------------ |
| `--remove-machines <ids>`             | Remove machines by system IDs              |
| `--network-normalize`                 | Plan the management network and inventory  |
| `--onboard <node-id>=<arch>`          | With --network-normalize: add a live node  |
| `--apply`                             | Apply the plan of a normalize or reconcile |
| `--maas-reconcile`                    | Plan the MAAS inventory of a node          |
| `--provisioning-mac <mac>`            | The MAC of the wired NIC of the node       |
| `--config-show`                       | Print the resolved configuration           |
| `--baremetal-config <file>`           | Another deployment policy file             |
| `--config-set <path=value>`           | Change a field of the policy; `--apply`    |
| `--commission`                        | Commission a machine; start a session      |
| `--commissioning-plan <node-id>`      | Sign the plan of a node (authority)        |
| `--controller-key [key]`              | The controller key; alone, print it        |
| `--console-account <file>`            | The console logins, from a file            |
| `--commissioning-medium <dir>`        | Build the medium of a plan (authority)     |
| `--boot-iso <file>`                   | A local copy of the boot ISO               |
| `--plan <directory>`                  | The signed plan of a Rocky commission      |
| `--management-ip <ip>`                | The address to reserve for the node        |
| `--without-cluster`                   | An OS and network test only                |
| `--enroll [directory]`                | Enroll a node with its newest plan         |
| `--approve-hub-change`                | With --enroll: write the node or VM keys   |
| `--topology-show`                     | The declared, signed and live topology     |
| `--topology-plan`                     | Sign the topology of a hypervisor          |
| `--topology-reconcile`                | Show it; `--apply` runs its stages         |
| `--topology-remove <names>`           | Delete VMs or unused volumes first         |
| `--unenroll [directory]`              | Take a worker with no workload out         |
| `--commissioning-status [dir]`        | The recovery status of the newest plan     |
| `--bootstrap-http-server-port <port>` | The HTTP port of the controller            |
| `--ls`                                | List boot resources and machines           |

### Declaration

| Option                     | Description                                                    |
| -------------------------- | -------------------------------------------------------------- |
| `--configure`              | Declare a node, its group and its grants; `--apply`            |
| `--host-profile <profile>` | With --configure: `kubeadm-worker` (default) or `lxd-vms-k3s`  |
| `--cluster-id <id>`        | With `lxd-vms-k3s`: the K3s cluster, else the default one      |
| `--vm-role <roles>`        | With `lxd-vms-k3s`: the least VMs, as `server` and `agent`     |
| `--vm-remove <names>`      | With `lxd-vms-k3s`: take agent VMs out of the declaration      |
| `--vm-resources <vm=…>`    | With `lxd-vms-k3s`: CPUs, MiB and GiB of a VM                  |
| `--workflow`, `--peer-id`  | With --configure: the profile and the WireGuard peer           |
| `--provisioning-mac <mac>` | With --configure: the MAC of the wired NIC                     |
| `--management-ip <ip>`     | With --configure: the address, else MAAS gives a free one      |
| `--disk-action <action>`   | With --configure: `wipe-and-install`, the approval to erase it |
| `--disk-by-id <path>`      | With --configure: the disk, when the machine has more than one |
| `--values-file <file>`     | With --configure: write the resolved values of the node        |

### iPXE & Boot

| Option                        | Description                                                 |
| ----------------------------- | ----------------------------------------------------------- |
| `--ipxe-build-iso <iso-path>` | For an `iso-ram` node: sign a plan and build its USB device |

### NFS Root

| Option                             | Description                                             |
| ---------------------------------- | ------------------------------------------------------- |
| `--model <model>`                  | With --configure: the machine that the adapter boots    |
| `--boot-service`, `--tftp-address` | With --configure: the TFTP server and its address       |
| `--nfs-target <node-id>`           | With --configure: the NFS target                        |
| `--nfs-primary-disk-mount`         | With --configure: store the root on its primary disk    |
| `--nfs-device <path>`              | With --configure: the device of another storage         |
| `--nfs-serial <serial>`            | With --nfs-device: the serial number of that disk       |
| `--nfs-mount-point <path>`         | The mount point of one storage of the target            |
| `--network-mode <mode>`            | With --configure: `dhcp` or `static`                    |
| `--infra-reconcile`                | Converge the hosts of a node; `--apply`                 |
| `--storage-inspect`                | List the disks of an NFS target, or of this host        |
| `--storage-prepare`                | Mount the storage of the policy; `--apply`              |
| `--storage-format <serial>`        | Erase and format a disk of its own                      |
| `--eeprom-config [directory]`      | Write the EEPROM bundle of a node                       |
| `--nfs-build`                      | Build and sign a release of the root, and sign its plan |
| `--nfs-rollback <release>`         | Export and boot a retained release                      |
| `--nfs-target-setup`               | On an NFS target: install and start its NFS service     |
| `--rocky-tools-test`               | Print what the newest release build holds               |
| `--nfs-sh`                         | Copy the chroot command of the newest release build     |

### General

| Option        | Description             |
| ------------- | ----------------------- |
| `--dev`       | Development mode        |
| `--logs <id>` | Display a MAAS DHCP log |
