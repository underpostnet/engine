# Baremetal Management

The MAAS control server of a host, its management network and MAAS inventory, and the nodes of two Rocky Linux 9
workflow profiles. A profile has one of two types, and both run the signed commissioning lifecycle to the same worker:
`iso-ram` installs a disk, and `chroot-container` boots a node-specific NFS root over TFTP and keeps the identity of
the node on a local state volume.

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
9. [Commission an NFS-Root Node](#commission-an-nfs-root-node)
10. [Logs](#logs)
11. [Options Reference](#options-reference)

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

| Profile                   | Type               | Architecture | Machine                                 |
| ------------------------- | ------------------ | ------------ | --------------------------------------- |
| `rocky9-amd64-iso-ram`    | `iso-ram`          | amd64        | A worker that commissioning installs    |
| `rocky9-arm64-chroot-nfs` | `chroot-container` | arm64        | A Raspberry Pi 4 that boots an NFS root |

- **`iso-ram`:** an iPXE USB device boots the signed installer. MAAS observes the machine, the provisioning controller
  takes it over SSH, selects the disk with `primary-internal-v1` and installs Rocky Linux 9. See
  [Commission a Rocky Node](#commission-a-rocky-node).
- **`chroot-container`:** the provisioning controller builds a signed release of the root of one node from the image
  of the profile, pinned by its digest, through QEMU when the architecture differs. The machine loads its kernel over
  TFTP and GRUB, and mounts its release over NFSv3. See [Commission an NFS-Root Node](#commission-an-nfs-root-node).

Both types end with the same enrollment: `--enroll` makes the node a WireGuard peer and a kubeadm worker.

The `provisioning` section of a node document holds:

| Field                       | What it is                                                                          |
| --------------------------- | ----------------------------------------------------------------------------------- |
| `workflow`                  | The profile of the node                                                             |
| `workflowStatus`            | `verified`: a plan can run. `incomplete`: the profile is not verified for this node |
| `machine.macAddresses`      | The MACs of the machine, the wired management NIC first                             |
| `machine.maasSystemId`      | The MAAS machine of the node                                                        |
| `disk.byId`                 | The install disk (`iso-ram`, optional) or the state volume (`chroot-container`)     |
| `disk.action`               | `wipe-and-install`: the explicit approval of the disk install of an `iso-ram` node  |
| `network.managementAddress` | The management address MAAS reserves for the first MAC                              |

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

# chroot-container: build and sign a release of the root of the node, then serve it.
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

An NFS root build stops when `NFS_EXPORT_PATH` is not an absolute directory. It never removes or replaces a release:
each build makes a new one, and an interrupted build leaves only its staging tree.

`--nfs-sh` copies a `sudo chroot …` command to the clipboard. It is an instruction for you: the command does
not run it.

`packages/underpost-cli/scripts/maas-setup.sh` runs as root and checks it. To run it by hand, use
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

| Gate | Name               | A blocker                                                                          |
| ---- | ------------------ | ---------------------------------------------------------------------------------- |
| G1   | MAAS readiness     | MAAS answers no API through its admin profile                                      |
| G2   | Network inventory  | This host has no one address in the subnet; MAAS has no one subnet or rack link    |
| G3   | DHCP authority     | With `maas`: another DHCP server answers, or this host takes its address from DHCP |
| G4   | Address policy     | A dynamic range that the DHCP authority does not allow, or an address inside it    |
| G5   | Machine inventory  | A node has no one verified MAC, or MAAS holds a conflicting machine                |
| G6   | Gateway and egress | The LAN gateway of the policy is no default route of this host                     |

`network.dhcpAuthority` of `conf.baremetal.json` names the one DHCP server of the management network:

- **`external`:** the LAN router is the DHCP server. MAAS keeps DHCP off and has no dynamic range, and the whole
  reservation pool is for nodes. MAAS holds the reservations as the IPAM record, and each node configures its address
  statically. An `iso-ram` node needs no DHCP. The firmware boot of an NFS root is refused: it needs `maas`. Keep the
  reservation pool out of the DHCP pool of the router.
- **`maas`:** MAAS is the only DHCP server of a dedicated VLAN, with `network.dynamicRange`. A blocker of G3 stops
  the DHCP activation only; the other changes still apply.

The normalizer changes no host, router or firewall.

`--apply` reads the state again and runs each change that no blocker stops. A live node goes into MAAS as a deployed
machine (`deployed=true`): MAAS runs no commissioning, and the node is not drained, rebooted or booted. Its MAAS
reservation holds its live address. Its MAC is the one MAC that a MAAS discovery or the neighbour table of this host
holds at that address; two different MACs stop the node. Its node document gets its MAC, MAAS system id and address,
and an onboarding record in `<state>/commissioning/<node-id>/onboarding/` holds the stages `maas-inventoried`,
`management-address-reserved` and `onboarded`. The report is `converged` only when no blocker and no change remain. A
second `--apply` changes nothing and writes no new record. A node in commissioning is no live node: the normalizer
does not onboard it, and `--maas-reconcile` puts it into MAAS.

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
before `--apply`. `--apply` writes the `provisioning` section with that MAC, the MAAS system id and the address. The
command refuses the MAAS controller, a hub and a node in commissioning. MAAS takes no hostname with a dot: rename such a
node first.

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

## Machine Management

### Remove Machines

```bash
underpost baremetal --remove-machines <system-id>,<system-id>
```

Removes the MAAS machines of the given system IDs. Nothing removes all machines or all discoveries: a Rocky
commissioning session removes only the stale discoveries of the MAC addresses of its plan.

### List Resources

```bash
underpost baremetal --ls
```

Lists the MAAS boot resources and machines, and changes nothing.

---

## Commission a Rocky Node

Three parties commission a Rocky node, and each keeps its own responsibility:

| Party                                | Where it runs                                    | Responsibility                                                                                   |
| ------------------------------------ | ------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| Authority (the operator workstation) | The root-workstation authority                   | Checks the grants, the cluster and the address, signs the plan, builds the USB, enrolls the node |
| MAAS provisioning controller         | The node that `provisioning.controller.id` names | Serves the boot files or the NFS root, watches MAAS, runs the controller stages                  |
| Kubernetes control plane             | The first node of the `control` group            | Issues and revokes the join token, reports the membership                                        |

The operator runs every command on the workstation. For an `iso-ram` node the workstation does not need to host MAAS;
an NFS-root node is built and served on its controller, so the workstation is its controller.
[ADR 0039](../../underpost/adr/0039-provisioning-controller-and-management-address.md) records the boundaries, and
[ADR 0040](../../underpost/adr/0040-nfs-root-identity-and-enrollment.md) the NFS root.

This section is the `iso-ram` flow. [Commission an NFS-Root Node](#commission-an-nfs-root-node) is the
`chroot-container` flow: it shares these prerequisites and the enrollment.

### Before you start

- **The provisioning controller.** `maas.controller` of `conf.baremetal.json` names it, and its node document assigns
  the capability: `"capabilities": ["baremetal-provisioning"]`. No role holds it, so a Kubernetes control plane runs
  no provisioning stage unless its document names it. The workstation itself, a dedicated host or the control node
  can be the controller. MAAS stays a native host service, never a Kind workload.
- **The node document of the target** (`engine-private/deploy/nodes/<node-id>.json`) has a role and a `provisioning`
  section (see [Configuration](#configuration)): its profile with `workflowStatus` `verified`, its MAC, its MAAS
  system id and its management address, and for an `iso-ram` install `disk.action` `wipe-and-install`. Vendor, model
  and serial are not inputs.

- **The cluster group of a worker.** A worker is in node group `workers` of `production` in
  `engine-private/deploy/conf.cluster.json`, and its node document names `kubernetesNodeName`. Its plan is then a
  `join-worker` of topology `baremetal-kubeadm`, into the cluster of the `cluster.fingerprint` of that environment.
  Add the node record to the group with a preview, then with `--apply`:

  ```bash
  node bin namespace nodes assign <node-id> --group workers
  node bin namespace nodes assign <node-id> --group workers --apply
  ```

- **The management network.** `node bin baremetal --network-normalize` shows no blocker of G1, G2, G4, G5 or G6.
  The reservation of the node needs MAAS 3.6 or later and is outside the dynamic range. The management network routes
  to the Kubernetes API endpoint.
- **The WireGuard peer and the node document.** Record both off-host before the key of the node exists, in one
  command:

  ```bash
  node bin wireguard --peer-add <peer-id> --build-conf --node-name <node-id> --node-role worker --provisioning-workflow rocky9-amd64-iso-ram --provisioning-disk-action wipe-and-install
  ```

  `--provisioning-mac` is optional: `--maas-reconcile` takes the MAC MAAS observes. A control or worker document
  names the node id as its `kubernetesNodeName`. The command keeps the SSH port, the host keys, the capabilities, the
  disk, the MAAS system id and the management address of an existing document, refuses a changed MAC, and refuses a
  document of another peer. Without `--provisioning-workflow` it records the peer only.

  A new document holds `"lifecycle": "commissioning"`. Until `ready`, the fleet uses the node only when a command
  names it: the event dispatcher does not probe or repair it, the default `wireguard --sync` does not select it, and
  no resource of its node group is placed on it. An existing document keeps its lifecycle.

- **The MAAS inventory.** Power the machine on with a network boot, then run
  `node bin baremetal <node-id> --maas-reconcile --apply` on the MAAS controller (see
  [Reconcile a node to commission](#reconcile-a-node-to-commission)). The node document then names the MAC and the
  reserved address.

- **Grants.** The plan is signed only when each party holds its grant:

  | Root binding of              | Role                        | Executor actions                  |
  | ---------------------------- | --------------------------- | --------------------------------- |
  | The provisioning controller  | `baremetal-operator`        | `commission`                      |
  | The Kubernetes control plane | `cluster-membership-issuer` | `cluster-token`, `cluster-member` |
  | The target, for a join       | `cluster-membership-joiner` | `cluster-join`                    |

  The target also has one administrator: a `break-glass` binding of a person. The binding takes the login key the
  person already has:

  ```bash
  node bin auth users add user:<name> --node <node-id> --user underpost-operator --privilege break-glass
  ```

  A node that joins the cluster also needs the event dispatcher, because the control node repairs each node in
  service. Give the dispatcher its account on the node, and name the node in its account on the control node. Repeat
  both commands with `cluster-viewer` and `network-operator`, with `auth users grant` for the second and third role:

  ```bash
  node bin auth users add service:event-dispatcher --node <node-id> --user underpost-event --privilege executor \
    --executor-actions cli,diagnose,probe --grant observability-operator --scope nodeIds=<node-id>
  node bin auth users grant service:event-dispatcher --node <control-node> --user underpost-event \
    --grant observability-operator --scope nodeIds=<node-id>
  ```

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
   breaks.
3. Removes the stale MAAS discoveries of the MAC addresses of the plan.
4. Waits for MAAS to observe the machine at its reserved address. The boot of the plan takes this address without
   DHCP. When MAAS observes another address, another system runs on the machine: the session reports it and waits.

Keep the command running until it ends: it serves the boot files. MAAS reports a machine it already knows at most once
in ten minutes, so the wait can take that long.

### 4. Boot the machine

In the firmware, turn Secure Boot off and set the clock. The ISO holds no Secure Boot signature, and iPXE refuses every
boot file when the clock is before the build of the ISO. Then start the machine from the USB device.

The screen shows the Underpost banner when the kickstart starts, then one line for each step.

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
   waits up to 30 minutes. `installer-ssh-authenticated` then checks the plan of the boot.
4. `disk-selected`: `primary-internal-v1` selects the one eligible internal disk.
5. `install-approved`: the signed `wipe-and-install` policy of the plan.
6. `installing` and `installed`.

The selector excludes USB, removable, optical, loop, RAM, virtual and network disks, SD cards, eMMC boot areas,
read-only disks, disks under 16 GiB, and held, mounted or swap disks. Two or more eligible disks are `ambiguous`:
nothing is written, and `provisioning.disk.byId` must name one. The installer deactivates the LVM volume groups of an
old install only when none of their volumes is open.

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
node with `passwd`. An NFS root gets the accounts with no password.

`--console-account <file>` adds one more user with no privilege. The file holds one `<user>:<SHA-512 crypt hash>`
line, from `openssl passwd -6`.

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

## Commission an NFS-Root Node

A `chroot-container` node boots from a release of its own NFS root. It installs no disk, and it never boots a USB
device or Anaconda. It ends with the enrollment of [6. Enroll](#6-enroll-workstation). Three things stay separate:

- **The root boot.** The firmware loads GRUB, the kernel and the initramfs over TFTP, and the kernel mounts the
  release over NFSv3. A mounted root proves no identity.
- **MAAS.** MAAS is the one IPAM source, the DHCP server of the firmware boot and the one TFTP service. The kernel
  takes the reserved address statically (`ip=<address>::<gateway>:<netmask>:<node-id>:<interface>:none`). The
  session reads the MAAS discovery and the address of the node only: MAAS native commissioning never runs.
- **Underpost enrollment.** `--enroll` proves the identity of the node, makes it a WireGuard peer and joins it to the
  cluster.

### Before you start (NFS root)

- **The controller.** The workstation that runs the commands is the authority and the provisioning controller of the
  node: it holds MAAS, builds the releases and serves them. Its node document assigns `baremetal-provisioning`.
- **The node document.** As in [Before you start](#before-you-start), with the profile `rocky9-arm64-chroot-nfs`,
  no `disk.action`, and `provisioning.disk.byId` naming the local state volume of the node (`/dev/disk/by-id/…`).
  `--maas-reconcile --apply` gives it its reserved address before the build, because the export names it before the
  node boots. `--commission` reads the reservation again before it exports the release, and stops when MAAS holds
  none, the DHCP authority is not `maas`, or MAAS DHCP is off.
- **Trust.** On the shared LAN (`network.isolation` `shared-lan`) the trust profile of an NFS root is
  `restricted-lan-ip-filtered`: the export and the firewall rules name the one reserved address, and an NFSv3 root
  proves no identity until `--enroll`. Only an isolated provisioning segment gives `isolated-network`.
- **The state volume.** Format it once, on purpose, with 16 GiB or more: `mkfs.xfs -L underpost-state <device>`. The
  node never formats a disk. With no suitable volume, the state unit fails, and SSH, WireGuard, CRI-O and the kubelet
  do not start.
- **MAAS.** MAAS serves the UEFI boot loaders of the architecture (`bootaa64.efi` and `grubaa64.efi` for arm64): sync
  them in MAAS first.
- **Exports.** No export gives the NFS export root to more than one address: `/etc/exports` and `/etc/exports.d` hold
  none.

### 1. Build and sign a release (controller)

```bash
node bin baremetal <node-id> --nfs-build
```

The command checks the spec, the grants, the cluster of a join and the MAAS management address, as `--ipxe-build-iso`
does. Then it builds a new release of the root of the node in `$NFS_EXPORT_PATH/nodes/<node-id>/rootfs/`:

1. It pulls the image of the profile for the architecture of the node, and checks its digest and its architecture.
2. It exports the image into a staging tree. It replaces no release.
3. It checks the Rocky release key of the image, and installs the packages from the repositories of the profile
   with `gpgcheck`.
4. It runs the system script of the Rocky baseline, enables the state unit, locks root and removes every SSH host key.
5. It writes the kernel, the NFS initramfs and the GRUB configuration of the node to `/boot`.
6. It records the tree digest and the boot digests, then renames the staging tree to the release.
7. It signs the manifest of the release, then the plan, which binds the digest of the manifest.

On a host of another architecture the chroot runs through QEMU and `binfmt_misc`; the release holds no QEMU binary.
The machine id of the node is made once, in `state-metadata/`, and every release of the node takes it.

`--commissioning-plan <node-id>` signs a new plan for the newest signed release of the node, with no build.

### 2. Start the session (controller)

```bash
node bin baremetal <node-id> --commission
```

1. `rootfs-verified`: the tree and boot digests of the release on disk are those of its manifest.
2. `tftp-published`: the session writes the commissioning files of the plan into the release, the boot files to the
   TFTP directory of the node, the GRUB dispatcher of the TFTP root and the pinned firmware. It exports the release
   to the management address of the node only, opens the NFS ports to that address when firewalld runs, and makes
   the manifest of the release the active one.
3. `maas-discovered` and `management-address-observed`: as in the `iso-ram` flow.
4. `nfs-root-mounted`: the node holds an NFS connection to this host.

The session waits and changes nothing while the node still holds an NFS root, while MAAS serves no UEFI loader, and
while an export is shared. For a profile with firmware, the session writes `eeprom-boot.conf` beside the plan: apply it
to a Raspberry Pi 4 with `rpi-eeprom-config`.

### 3. Power on the node

The node boots its release. Before SSH, WireGuard, CRI-O and the kubelet start, the state unit mounts the state
volume, checks its label, file system, size, owner node and machine id, makes the SSH host key on it once, and binds
`/etc/wireguard`, `/etc/kubernetes`, `/var/lib/kubelet` and `/var/lib/containers` from it.

### 4. Enroll the node (workstation)

```bash
node bin baremetal --enroll <plan-directory> [--approve-hub-change]
```

1. `local-state-verified`: the node answers with the host key on its state volume, which is the pinned key of the node
   document when one is pinned, and its state paths are on the local volume.
2. `node-bootstrap-authenticated`: the node proves the boot token of this plan over its host keys. The token is used
   once.
3. The common stages, as in [6. Enroll](#6-enroll-workstation).

The WireGuard key, the kubelet state and the container storage stay on the state volume. A reboot keeps the same
peer and the same Kubernetes node, and a node that is a `Ready` member already passes `cluster-reconciled` with no
join.

### Stages (NFS root)

| Stage                          | Owner      | Passes when                                                                      |
| ------------------------------ | ---------- | -------------------------------------------------------------------------------- |
| `planned`                      | Authority  | Grants, cluster and MAAS address pass, and the plan is signed                    |
| `rootfs-built`                 | Authority  | The release is built and its manifest is signed                                  |
| `rootfs-verified`              | Controller | The tree and boot digests on disk are those of the manifest                      |
| `tftp-published`               | Controller | The boot files, the export to one address and the active manifest are in place   |
| `maas-discovered`              | Controller | MAAS observes a MAC address of the plan, and the lease of the machine is held    |
| `management-address-observed`  | Controller | The observed address is in the plan subnet, and is the reservation if one is set |
| `nfs-root-mounted`             | Controller | The node holds an NFS connection to the controller                               |
| `local-state-verified`         | Authority  | The host key and the state paths are on the local state volume of the node       |
| `node-bootstrap-authenticated` | Authority  | The node proves the boot token of the plan, and its system matches the plan      |
| `identity-enrolled` … `ready`  | Authority  | As in the `iso-ram` flow                                                         |

### A new release

Power off the node, then build a new release with `--nfs-build`, and run `--commission` and `--enroll` again: a new
release holds no sources and no executor key yet. The previous release stays until you remove it. The node keeps its
state volume, so it keeps its machine id, host key, WireGuard key and Kubernetes node.

### Diagnosis

```bash
node bin baremetal <node-id> --nfs-sh
node bin baremetal <node-id> --rocky-tools-test
```

`--nfs-sh` copies the `sudo chroot …` command of the newest release to the clipboard. `--rocky-tools-test` prints what
the newest release holds. A change to a release breaks its signed tree digest: build a new release instead.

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
| `--provisioning-mac <mac>`            | With --maas-reconcile: the MAC of the node |
| `--config-show`                       | Print the resolved configuration           |
| `--baremetal-config <file>`           | Another deployment policy file             |
| `--commission`                        | Commission a machine; start a session      |
| `--commissioning-plan <node-id>`      | Sign the plan of a node (authority)        |
| `--controller-key [key]`              | The controller key; alone, print it        |
| `--console-account <file>`            | One more console login, with no sudo       |
| `--commissioning-medium <dir>`        | Build the medium of a plan (authority)     |
| `--boot-iso <file>`                   | A local copy of the boot ISO               |
| `--plan <directory>`                  | The signed plan of a Rocky commission      |
| `--management-ip <ip>`                | With --maas-reconcile: the address         |
| `--without-cluster`                   | An OS and network test only                |
| `--enroll <directory>`                | Enroll the node of a plan (authority)      |
| `--approve-hub-change`                | With --enroll: write the node key          |
| `--unenroll <directory>`              | Take a worker with no workload out         |
| `--commissioning-status <dir>`        | The recovery status of a plan              |
| `--bootstrap-http-server-port <port>` | The HTTP port of the controller            |
| `--ls`                                | List boot resources and machines           |

### iPXE & Boot

| Option                        | Description                                                 |
| ----------------------------- | ----------------------------------------------------------- |
| `--ipxe-build-iso <iso-path>` | For an `iso-ram` node: sign a plan and build its USB device |

### NFS Root

| Option               | Description                                             |
| -------------------- | ------------------------------------------------------- |
| `--nfs-build`        | Build and sign a release of the root, and sign its plan |
| `--rocky-tools-test` | Print what the newest release holds                     |
| `--nfs-sh`           | Copy the chroot command of the newest release           |

### General

| Option        | Description             |
| ------------- | ----------------------- |
| `--dev`       | Development mode        |
| `--logs <id>` | Display a MAAS DHCP log |
