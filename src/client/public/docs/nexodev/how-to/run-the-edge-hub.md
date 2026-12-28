# Edge Hub WireGuard and HAProxy

Underpost exposes private cluster ingress through a static VPS. WireGuard carries traffic between the VPS hub and cluster nodes; HAProxy on the hub routes TCP `:80` and `:443`, while UDP `:443` and the optional SSH forwarding port go to the default peer.

## Table of Contents

1. [Configuration model](#configuration-model)
2. [Architecture](#architecture)
3. [Lifecycle](#lifecycle)
4. [Lifecycle and idempotency](#lifecycle-and-idempotency)
5. [Status](#status)
6. [Routing](#routing)
7. [Route resolution](#route-resolution)
8. [Generated host artifacts](#generated-host-artifacts)
9. [Adding a spoke without downtime](#adding-a-spoke-without-downtime)
10. [SSH forwarding and remediation credentials](#ssh-forwarding-and-remediation-credentials)
11. [Connecting to a node](#connecting-to-a-node)
12. [Syncing the fleet](#syncing-the-fleet)
13. [Resyncing a node](#resyncing-a-node)
14. [Forward proxy](#forward-proxy)
15. [Response compression and egress](#response-compression-and-egress)
16. [Relationship to `underpost-ingress` and `underpost-gateway`](#relationship-to-underpost-ingress-and-underpost-gateway)
17. [Command reference](#command-reference)
18. [Verification](#verification)

---

## Configuration model

WireGuard uses three independent sources. None duplicates another.

| Source                                         | Scope      | Content                                                                                                |
| ---------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------ |
| `engine-private/deploy/conf.wireguard.json`    | deployment | Hubs keyed by static public IPv4, public keys, tunnel addresses, peer routing and management addresses |
| `engine-private/deploy/nodes/<node-name>.json` | deployment | Node role, its hub/peer association and, when it is not 22, its `sshPort`                              |
| `engine-private/deploy/conf.identity.json`     | deployment | The authority and the account bindings: one login key, roles and scope per account on each node        |

The topology never contains a current-machine role. Pulling `engine-private` onto another machine therefore cannot turn a control node into a hub.

Identity is the machine's own: a node document is named after the host it describes, so the hostname resolves it and nothing has to be selected. There is no host-local record of which node this is to install, pull, or drift out of date after a rename. The full hostname is matched first and its short name second, because an FQDN belongs to the resolver domain rather than to the node — `vultr.guest` and `vultr` are one host, and `vultr.json` serves both.

### Hub topology

The top-level key is the static public IPv4 used both as the WireGuard endpoint and the hub remediation address.

```json
{
  "64.176.25.136": {
    "interfaceName": "wg0",
    "listenPort": 51820,
    "address": "10.0.0.1/24",
    "publicKey": "<hub-public-key>",
    "sshForwardPort": 2222,
    "peers": [
      {
        "id": "homelab-a",
        "address": "10.0.0.2",
        "managementHost": "192.168.1.85",
        "publicKey": "<control-public-key>",
        "allowedIPs": ["10.0.0.2/32"],
        "hosts": [],
        "instances": [],
        "default": true
      },
      {
        "id": "homelab-a-hp-envy-iso-ram-rocky9",
        "address": "10.0.0.3",
        "managementHost": "192.168.1.191",
        "publicKey": "<worker-public-key>",
        "allowedIPs": ["10.0.0.3/32"],
        "hosts": [],
        "instances": [],
        "default": false
      }
    ]
  }
}
```

Private keys exist only at `/etc/wireguard/<interface>.key`. Generated configuration loads that file at interface startup and never renders private key material.

### Node records

The filename is the node name, so it is not repeated in the document.

`deploy/nodes/vultr.json`:

```json
{ "role": "hub", "architecture": "amd64", "hubHost": "64.176.25.136" }
```

`deploy/nodes/localhost.localdomain.json`:

```json
{ "role": "control", "architecture": "amd64", "hubHost": "64.176.25.136", "peerId": "homelab-a" }
```

`deploy/nodes/hp-envy-iso-ram-rocky9.json`:

```json
{
  "role": "worker",
  "architecture": "amd64",
  "hubHost": "64.176.25.136",
  "peerId": "homelab-a-hp-envy-iso-ram-rocky9"
}
```

Roles are exactly `hub`, `control`, `worker` and `workstation`; `packages/underpost-runtime/src/edge.js` gives each its capabilities. A hub has no `peerId`; every other role references one peer of its hub. A node document keeps its peer: `--node-config` refuses to move it to another peer or hub. The hostname selects the document, so a second machine with the same hostname needs its own hostname. `--wireguard-setup` refuses a document whose peer is registered at the `managementHost` of another machine.

### Node records for each machine

A machine whose document was already pulled with `engine-private` is ready — `node bin wireguard --status` reports it. To create or change a record, run `--node-config` from anywhere; `--node-name` defaults to the current hostname:

```bash
# VPS
node bin wireguard --node-config \
  --node-name vultr --node-role hub --hub-host 64.176.25.136

# Control plane
node bin wireguard --node-config \
  --node-name localhost.localdomain --node-role control \
  --hub-host 64.176.25.136 --peer-id homelab-a

# Worker
node bin wireguard --node-config \
  --node-name hp-envy-iso-ram-rocky9 --node-role worker \
  --hub-host 64.176.25.136 --peer-id homelab-a-hp-envy-iso-ram-rocky9
```

`--node-config` writes the tracked node document and nothing else. On the machine that the document names, it also records the `architecture` of that machine. Runtime commands read `deploy/nodes/$(hostname).json` and join it with topology; a machine with no document of its own has no role, so the topology file pulled last cannot give it one.

---

## Architecture

```
                             PUBLIC INTERNET
                                    │
                        DNS / Hostname Resolution
                                    │
┌───────────────────────────────────▼─────────────────────────────────────┐
│                            EDGE HUB (VPS)                               │
│  Static public IPv4                                                     │
│                                                                         │
│  HAPROXY PUBLIC GATEWAY (generated from conf.server.json)               │
│    TCP :80   ─ Host header, per host ──► 10.0.0.x:80  (redirects, ACME) │
│    TCP :443  ─ SNI preread, per host ──► 10.0.0.x:443 (no TLS term.)    │
│    UDP :443  ─ DNAT, WHOLE PORT      ──► default spoke only (QUIC/H3)   │
│                                                                         │
│  FORWARD PROXY (outbound, opt-in)  10.0.0.1:1080, tunnel-bound only     │
│    HTTP + CONNECT from a spoke ──────► internet, from the VPS public IP │
│                                                                         │
│  WIREGUARD L3 TRANSPORT   wg0 │ 10.0.0.1/24 │ UDP 51820                 │
│    overlay routing table: 10.0.0.2 ─► 192.168.20.0/24, …                │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    │  encrypted tunnel, UDP 51820
                  ┌─────────────────┴─────────────────┐
                  ▼                                   ▼
       HOMELAB SPOKE A  10.0.0.2              HOMELAB SPOKE B  10.0.0.3
       PersistentKeepalive 25s                PersistentKeepalive 25s
       ┌──────────────────────────┐           ┌──────────────────────────┐
       │ K8S INGRESS  ★ TLS TERM. │           │ K8S INGRESS  ★ TLS TERM. │
       │ (underpost-ingress)      │           │ (underpost-ingress)      │
       └────────────┬─────────────┘           └────────────┬─────────────┘
         BARE-METAL KUBEADM CLUSTER             BARE-METAL KUBEADM CLUSTER
```

Why the split by port — the same reasoning `underpost-ingress` applies inside a node, one hop further out:

- **`TCP :80` is routed by `Host`, per hostname.** Plaintext carries a readable header, and the spoke's own ingress answers it with its redirect or content. ACME `http-01` rides this path unchanged.
- **`TCP :443` is passed through by SNI, per hostname.** Terminating here would mean holding every host's certificate and re-negotiating ALPN. Passing the bytes through keeps certificates, HTTP/2 and mTLS exactly where they already work.
- **`UDP :443` is forwarded whole, to one spoke — _not_ per hostname.** QUIC cannot be routed by hostname: `ssl_preread`-style inspection is TCP-only, and a QUIC Initial carries its SNI inside an encrypted frame. The **default** spoke receives every datagram on the port; a client that tries QUIC against another spoke's hostname gets no answer and falls back to TCP, which is routed correctly.

> The accurate model, which the implementation matches exactly:
>
> ```
> TCP :443 → SNI-based per-host routing
> TCP :80  → Host-based HTTP routing
> UDP :443 → whole-port forwarding to the default spoke
> ```
>
> Nothing in the edge splits UDP `:443` between spokes by hostname, and no configuration option turns that on.

---

## Lifecycle

### Author topology without touching a host

`--build-conf` changes only `conf.wireguard.json`. Supply `--hub-host` when more than one hub exists or no local identity is selected.

```bash
node bin wireguard --build-conf --hub-host 64.176.25.136 \
  --peer-add homelab-a --peer-ip 10.0.0.2 \
  --management-host 192.168.1.85 --public-key '<control-public-key>' --default

node bin wireguard --build-conf --hub-host 64.176.25.136 \
  --peer-add homelab-a-hp-envy-iso-ram-rocky9 --peer-ip 10.0.0.3 \
  --management-host 192.168.1.191 --public-key '<worker-public-key>'

node bin wireguard --build-conf
```

`--peer-ip` is optional. A new peer without it takes the lowest free address of the tunnel network, and a peer that
exists keeps its address. An address that another peer holds stops the command.

Each machine creates its own key pair. Run `node bin wireguard --wireguard-key` on the machine: it prints the public key, and the private key stays in `/etc/wireguard` on that machine. The topology holds public keys only. Never copy a private key to `engine-private` or to another machine.

`allowedIPs` defaults to the peer tunnel `/32`. Add a LAN subnet only when the hub must route through that peer to additional machines. Never assign overlapping CIDRs to different peers.

### Configure the hub

```bash
node bin wireguard --node-config --node-name vultr
node bin wireguard \
  --wireguard-install --wireguard-setup --cidr 10.0.0.1/24 \
  --wireguard-start --haproxy-setup --forward-proxy-server --status
```

Setup generates or reads the local key pair, updates the selected hub public key in topology, writes `/etc/wireguard/wg0.conf`, and applies hub firewall rules.

During first bootstrap, configure the control node after starting the hub, then run `node bin wireguard --check --status` on the hub. Hub health requires a fresh handshake with the default routing peer; an active `wg-quick` unit with every HAProxy backend down is not reported as healthy.

### Configure control and worker nodes

```bash
node bin wireguard --node-config --node-name localhost.localdomain
node bin wireguard --wireguard-install --wireguard-setup --wireguard-start --check --status

node bin wireguard --node-config --node-name hp-envy-iso-ram-rocky9
node bin wireguard --wireguard-install --wireguard-setup --wireguard-start --check --status
```

The endpoint, tunnel address and hub public key are derived from the selected node and topology. Setup updates only that peer's public key; it cannot overwrite hub or another node identity.

### Workstation peers

A workstation is a computer that a person operates, such as a laptop that authors Cyberia content. It is a WireGuard peer of the hub. It is not a Kubernetes node: it holds no cluster administration, the fleet never syncs, probes or repairs it, and it routes no pod traffic.

It needs the host system of the other nodes, the RHEL 9 family: the setup uses `dnf`, systemd and firewalld. Enroll it in three steps:

```bash
# 1. On the workstation: give it a unique hostname, then create its key pair. The last line is the public key.
sudo hostnamectl set-hostname dev-laptop
node bin wireguard --wireguard-install --wireguard-key

# 2. On the sync source: record the peer, with its own /32 and no binding, and its node document.
node bin wireguard --build-conf --hub-host 64.176.25.136 \
  --peer-add dev-laptop --peer-ip 10.0.0.9 --public-key '<workstation-public-key>'
node bin wireguard --node-config --node-name dev-laptop --node-role workstation \
  --hub-host 64.176.25.136 --peer-id dev-laptop

# 3. On the workstation, after the rollout and a pull of engine-private: bring the tunnel up.
node bin wireguard --wireguard-setup --wireguard-start --check --status
```

Between steps 2 and 3, roll the change out to the fleet: see [Roll out a network change](roll-out-a-network-change.md). The hub reads the role of the peer from its node document. Until the hub reads a node document that names a fleet role, it restricts the peer.

`--node-config` refuses a workstation peer that is the default peer, routes a host or an instance, or claims more than its own `/32`. `--peer-add` refuses the same bindings for a peer that a workstation document names.

The hub applies one packet filter, the `UNDERPOST_WG_PEERS` chain, to each peer that is not a fleet member:

- It may open TCP `7735`, the workstation port, on the tunnel address of a fleet peer, and nothing else: no Kubernetes API, kubelet, SSH, MongoDB or hub service.
- No peer may open a connection to it. One exception: the control node opens the API port of a VM that serves a K3s cluster (`machines` of `conf.hypervisor.json`).
- Replies to its own connections pass.

WireGuard binds the source address of each packet to the key of its peer, so the filter applies to the peer. The hub applies the filter at `--wireguard-setup`, `--peer-add`, `--peer-remove` and each start of the tunnel, and removes it at `--wireguard-stop`. On the workstation, the tunnel stays in the default firewall zone and the setup enables no IP forwarding.

The workstation port carries one service today: the Cyberia lifecycle share, which the control node opens for one workstation peer. See [Run a content lifecycle](../../cyberia/how-to/run-a-content-lifecycle.md#5-connect-the-workstation).

A workstation can host a Development Sandbox, a local Kind cluster for development data. The sandbox is not a peer and not a Kubernetes node of the fleet: its services listen on `127.0.0.1` of the workstation only. See [Run a Development Sandbox](run-a-development-sandbox.md).

### Reconcile after a pull

```bash
node bin wireguard --node-config --node-name "$(hostname)"
node bin wireguard --wireguard-setup --wireguard-restart --check --status
```

### Reset and re-key

```bash
node bin wireguard --wireguard-reset
node bin wireguard --wireguard-setup --wireguard-start --check

node bin wireguard --wireguard-reinstall --check --status
```

Reset removes generated host state but retains the key pair, topology and selected identity. Reinstall replaces the local key pair and updates either the hub key or the selected peer key.

---

## Lifecycle and idempotency

Every lifecycle command produces the same outcome regardless of the host's starting state:

- **Packages** are queried with `rpm -q` first; an already-provisioned host installs nothing.
- **Keys** are generated once and reused; a second `--wireguard-setup` reuses the existing pair.
- **Configs** are compared before writing, and HAProxy is reloaded only when something changed.
- **iptables** rules live in dedicated chains that are flushed and refilled on every apply — no accumulating near-duplicate rules, and no guessing what a previous run installed.
- **firewalld** rules are added with `--permanent`, which is already idempotent, and withdrawn from the _same_ rule list on reset, so the two directions cannot drift.
- **`--wireguard-setup` re-runs** inherit every value the registry recorded — role, address, listen port, and on a spoke the hub `endpoint` and `hubPublicKey` — so repeating the setup does not require repeating the flags that established it.
- **`--peer-add` re-runs** merge over the stored entry: flags you pass are updated, flags you omit keep their value. Re-registering a spoke under the same id with a new key withdraws the old key from the live interface first.

### Idempotent on disk is not idempotent in memory

The one place repetition is _not_ enough, and the reason the restart section above exists:

| Artifact                                | Converges on re-run? |                                                    |
| --------------------------------------- | -------------------- | -------------------------------------------------- |
| Files under `/etc`                      | ✅                   | compared byte-for-byte before writing              |
| Registry                                | ✅                   | normalized and compared before writing             |
| Packages, keys, sysctl, firewalld       | ✅                   | queried or `--permanent`, never blindly re-applied |
| NAT chains                              | ✅                   | flushed and refilled every apply                   |
| Peer table on the **live** interface    | ✅                   | `wg set` adds, updates and withdraws in place      |
| The **running** `wg-quick@<iface>` unit | ❌                   | reads its config only at start                     |

A changed interface config under a live unit is the single divergence the module cannot close on its own, because closing it means dropping every tunnel. `--wireguard-setup` detects it and says so rather than reporting a success that has not taken effect:

```
info  WireGuard interface configured   { …, restartRequired: true }
warn  Interface config changed while the tunnel is up; the live interface still runs the old one
      apply: --wireguard-stop --wireguard-start --interface wg0
```

Everything else — peer add, peer remove, route publication — applies to the running system in the same pass that persists it, which is why adding a spoke needs no restart at all.

`--wireguard-reset` deliberately **keeps** the key pair and the registry: destroying the key invalidates every spoke's peer entry, and a reset is for reconfiguring an edge, not for re-establishing trust with all of them. Re-keying is what `--wireguard-reinstall` is for.

Use `--dry-run` on any of them to see the exact files and commands first.

---

## Status

```bash
node bin wireguard --status
```

Every report starts with `nodeName`, `role`, `hubHost`, and `peerId`. On the hub, `peers` contains live handshake, endpoint and transfer information, and `peerPolicies` gives the policy of each peer: `fleet`, or `restricted` with its role or `no node document`. On every other role, `hub` contains the one live WireGuard peer and `topologyPeers` is the deployment inventory. This separation prevents a spoke from reporting the hub as unregistered or other spokes as locally offline.

`unregisteredPeers` compares the live interface with the correct expected identities: all peer keys on the hub, and only the hub key elsewhere.

## Routing

HAProxy runs only on the selected `hub` role.

```bash
node bin wireguard --haproxy-sync
node bin wireguard --haproxy-setup
```

Bindings resolve in this order:

1. `hosts`: explicit hostname.
2. `instances`: deployment instance or template id.
3. The [cluster of the deployment](place-resources-in-namespaces.md#run-a-deployment-in-a-further-cluster), when it is not the one of the environment.
4. `default`: unmatched TCP traffic, UDP `:443`, and optional SSH forwarding.

Each `wireguard --sync` runs `--haproxy-sync` on the hub, so a pushed configuration publishes its routes.

With only one peer, that peer is the implicit default. With multiple peers, select one explicitly with `--default`.

---

## Route resolution

Routing is derived, never hand-written. `--haproxy-sync` reads the deploy's own configuration and resolves every published hostname to a spoke.

0. **Deploy expansion** — without `--deploy-id`, the command reads `engine-private/deploy/dd.routes` through the same helper every other runner uses, so the edge routes exactly the set the cluster deploys. A listed deploy whose private conf is not checked out locally is skipped with a warning rather than failing the run.
1. **Domain extraction** — top-level keys of each deploy's `conf.server.json`, plus every `conf.instances.json` host (all variants of a family included).
2. **Proxy filter** — a hostname is published only when one of its sub-paths declares a `proxy` array. Ports are unioned across sub-paths, because the edge routes a hostname, not a path.
3. **Peer resolution**, most specific first. Three bindings, and two derived hops:

   ```
   host → instance → redirect → cluster → default
   ```

   | Order | Match                                                    | Example                               |
   | ----- | -------------------------------------------------------- | ------------------------------------- |
   | 1     | `peer.hosts` contains the hostname                       | `"hosts": ["www.nexodev.org"]`        |
   | 2     | `peer.instances` contains the instance id or template id | `"instances": ["mmo-server"]`         |
   | 3     | the hostname its `redirect` points at resolves           | `dogmadual.com` → `www.dogmadual.com` |
   | 4     | the VM that holds the ingress of the deploy's cluster    | `dd-test` → `k3s-worker`              |
   | 5     | the peer marked `"default": true`, or a lone peer        | —                                     |

   A peer with no `hosts` and no `instances` claims nothing at steps 1–2. It answers everything only while it is the sole peer, via the lone-peer fallback in step 5.

   Step 4 counts only for a deploy that `conf.cluster.json` puts in a further cluster. Such a deploy never takes step 5: with no
   ingress VM, its hostnames are reported as unresolved.

   `redirect` is not a fourth binding — it is derived from `conf.server.json`, not written in the registry. It exists because a redirect host publishes nothing of its own: `dogmadual.com` only says "go to `www.dogmadual.com`", and the spoke that answers the target has to answer the redirect too. Redirect chains are cycle-guarded, and a redirect only inherits a _specific_ match — never the target's fallback.

4. **Merge** — the per-deploy tables are unioned into the single table the edge publishes, each route carrying the deploy that contributed it. This step is not optional: the edge holds **one** pair of map files, so compiling a single deploy alone would overwrite them and take every other deploy's hostname off the internet. A hostname two deploys both claim is reported as a conflict; the first is served, deterministically.
5. **Compilation** — one line per hostname and transport into the map files.

A hostname that resolves to nothing is **reported**, not dropped: a silently missing route is a hostname that answers nothing at all, which is invisible until someone reports the outage. Use `--status` to see the resolved table before publishing it.

---

---

## Generated host artifacts

```
/etc/wireguard/<iface>.conf              interface + peer table          0600
/etc/wireguard/<iface>.key               private key                     0600
/etc/wireguard/<iface>.pub               public key                      0644
/etc/haproxy/haproxy.cfg                 generated edge gateway
/etc/haproxy/domain2backend.map          SNI  -> be_tls_<peer>
/etc/haproxy/domain2backend-http.map     Host -> be_http_<peer>
/etc/sysctl.d/99-underpost-wireguard.conf  net.ipv4.ip_forward=1  (hub and Kubernetes nodes)
/etc/systemd/system/underpost-forward-proxy.service  forward proxy unit   0600
engine-private/deploy/conf.wireguard.json  peer registry (public keys only)
iptables nat chains UNDERPOST_WG_PRE / UNDERPOST_WG_POST   QUIC DNAT
iptables filter chain UNDERPOST_WG_PEERS                    peer policy (hub)
firewalld permanent rules             80,443/tcp 443,51820/udp masquerade (hub)
                                      rich rule 1080/tcp from 10.0.0.0/24   (hub)
                                      zone=trusted interface=<iface>        (hub and Kubernetes nodes)
```

All of these are outputs. Editing them by hand is overwritten by the next sync — change `conf.wireguard.json` or the deploy's `conf.server.json` instead.

`--wireguard-reset` removes every one of them except the key pair and the registry — see [Restart, reconnect, reset](#restart-reconnect-reset).

There is no `bind … ssl` line anywhere in the generated `haproxy.cfg`, and that absence is the design.

---

---

## Adding a spoke without downtime

`--peer-add` installs the peer on the live interface with `wg set`, so established tunnels keep their sessions, and rewrites the interface config in the same pass so the peer survives a restart. `--haproxy-sync` then validates the candidate config with `haproxy -c` **before** signalling the running process, and restores the previous files if it fails — a config that does not parse would otherwise take the whole edge down on reload.

The reload itself hands the listening sockets to the incoming process (`expose-fd listeners`), so no connection is refused while the routes change.

```bash
node bin wireguard \
  --peer-add homelab-c --peer-ip 10.0.0.4 --public-key '<key>' --hosts www.giancarlobertini.com
node bin wireguard --haproxy-sync
```

---

## SSH forwarding and remediation credentials

`sshForwardPort` publishes the default peer's SSH service through the hub. It is not the VPS management port. If `2222` forwards to `10.0.0.2:22`, hub remediation must use the VPS's actual `sshd` port instead.

```bash
# On the VPS
sudo sshd -T | awk '$1 == "port" {print $2}'

# On the VPS, when its sshd port is not 22
node bin wireguard --node-config --ssh-port '<vps-sshd-port>'

# As root on the root workstation: root on the VPS is bound to the fleet service, whose key stays here
node bin auth users add service:fleet-sync --node vultr --user root --ssh-key /root/.ssh/underpost-fleet-sync.pub \
  --grant network-operator --scope nodeIds=vultr
node bin auth link <fleet-sync credential> --key /root/.ssh/underpost-fleet-sync
node bin wireguard --sync --nodes vultr
```

Event remediation resolves the topology management address to its node document, and the policy gives the account binding and the linked key for that node ([Manage SSH access](manage-ssh-access.md)). A named host with no connection is refused rather than falling back to whatever `DEFAULT_SSH_*` was last set to — an ambient credential would repair a different machine than the one that failed. Credentials and key paths never enter WireGuard topology, node records, monitoring ConfigMaps, or logs.

Whether a peer is _this_ machine is settled the same way: its `managementHost` has to be one of this host's own interface addresses. A node document is named after a hostname, and a default one like `localhost.localdomain` names every machine that kept it, so concluding locality from the document would run a repair — or a checkout switch — on whichever host loaded the config rather than on the peer. An address that cannot be matched is treated as remote, so the check only ever fails towards SSH.

Commands are logged with any credential in a URL masked to `***`, and the error a failed command throws carries the same masking, so a token cannot reach a terminal or a CI log through them.

The same registered accounts are what `node bin event <event-id> --e2e-test` uses to take a subject down before repairing it, so an account that can break a peer but not repair it fails the rehearsal instead of an outage. See [Observability and Events](run-observability-and-events.md).

## Host metrics outside the cluster

```bash
node bin wireguard --node-exporter
node bin wireguard --node-exporter --nodes hp-envy-iso-ram-rocky9-0
node bin wireguard --node-exporter --dry-run
```

A cluster node reports CPU, memory, disk and interface counters through the `node-exporter` DaemonSet. The cluster cannot schedule onto a hub or a hypervisor, so each runs the same collector as the `underpost-node-exporter` systemd service, installed over the SSH identity `--sync` uses and selected by the same `--nodes`. A cluster node is refused: a second collector there would bind the port its pod already holds.

The service listens on the node's tunnel address alone, which is where Prometheus already scrapes it (`node-exporter-hub`, `node-exporter-hypervisor`), so the counters never reach another address. The firewall of a hypervisor does not trust the tunnel, so the command opens port 9100 there for the tunnel network only. It is bound to `wg-quick@<interface>` and reads the same textfile directory the Vultr bandwidth guard writes to, so the hub's quota rides in with the rest of its metrics. Re-running is convergent: the pinned binary is downloaded only when the host is not already running that version, and the run fails if the service does not come up.

## Connecting to a node

```bash
node bin wireguard --connect-uri --nodes hp-envy-iso-ram-rocky9
node bin wireguard --connect-uri --nodes hp-envy-iso-ram-rocky9 --copy
node bin wireguard --connect-uri
```

```
ssh admin@192.168.1.191 -i /home/operator/.ssh/underpost-login -p 22
```

A node is named by its document, so `hp-envy-iso-ram-rocky9` is
`./engine-private/deploy/nodes/hp-envy-iso-ram-rocky9.json`. That document names the topology peer, the peer
carries the `managementHost` the machine is reached at, and the policy gives the account binding on that node
whose `ssh-login` key is linked on this host — so the URI printed is the connection of the policy rather than one
composed by hand. Hubs resolve through their static
public address instead, which no failed tunnel is part of.

The join is the one `--sync`, `--cmd` and event remediation use, so a node you can be given a URI for is a node
the fleet commands can reach. Empty `--nodes` lists the whole fleet, one line per node; `--copy` puts the output
on the clipboard instead of printing it. A node that is the current machine has no hop to make and is reported as
such rather than given a URI.

A node with no connection is an error naming the commands that fix it:

```
[event] no SSH connection reaches spoke 'homelab-a-hp-envy-iso-ram-rocky9' at 192.168.1.191: give an account on
node hp-envy-iso-ram-rocky9 an account binding with node bin auth users add, then link its key here with node bin auth link
```

## Syncing the fleet

```bash
node bin wireguard --sync
node bin wireguard --sync --nodes vultr,hp-envy-iso-ram-rocky9
node bin wireguard --sync --repo-engine underpostnet/engine
node bin wireguard --sync --repo-engine https://github.com/underpostnet/engine.git
node bin wireguard --sync --repo-engine underpostnet/engine-control-private --repo-engine-private underpostnet/engine-private --branch release/x
node bin wireguard --sync --dry-run
```

[Roll out a network change](roll-out-a-network-change.md) places the sync in the order of a full rollout.

The nodes a fault can be repaired on are exactly the nodes the engine runs on, so `--sync` reaches them through the same registries and SSH identities event remediation resolves — hubs through their external endpoint, the selected control node locally, workers over LAN SSH. A second host list would be free to disagree with the one that gets repaired. Only roles that hold `fleet-member` are targets: a workstation is never synced, probed or repaired, because its operator owns its checkout.

Per node, the controller sends signed requests to the executor of the node, as the `service:fleet-sync` binding
of root there:

1. `status`: the commits the node holds.
2. `deployment-set`: the pinned pair, with two Git bundles in the body of the request. A bundle is thin against
   the commit the node holds. Without such a commit it holds the pinned commit alone, with no history.
3. `confirm`, then the steps of the node role.

The node reads no GitHub repository and receives no GitHub credential. The controller reads both repositories
with its own credential and keeps a bare mirror of each. It refuses a pair whose `engine-private` commit holds a
GitHub credential, because every node would receive it. It scans every object of each bundle, and refuses a private key
or a GitHub token that GitHub accepts.

The executor checks the size and the SHA-256 of each bundle, keeps 1 GiB of disk free beside them and stops a
receive after 30 minutes. Then, in the checkout at `/home/dd/engine`:

```bash
git -C <path> remote set-url origin <repository>         # no credential in the URL
git -C <path> bundle verify <bundle>                     # the node holds its basis, or the bundle needs none
git -C <path> fetch --force <bundle> +refs/heads/<branch>:refs/remotes/origin/<branch>
```

It fetches both checkouts before it switches either, then removes the bundles. Then it makes the Core CLI
environment of the pair ([ADR 0051](../../underpost/adr/0051-a-release-plan-owns-the-host-dependencies-of-its-product.md)):

1. It stages both commits beside the active checkout and installs the locked packages there. When the lockfile, the
   manifests and the toolchain are the ones of the active packages, it links those and reads no registry
   ([ADR 0063](../../underpost/adr/0063-a-node-installs-its-engine-one-time.md)).
2. It checks in the stage that the CLI starts and that the catalog and the verified policy are the ones of the request.
3. It activates the stage by rename, then runs `node bin auth reconcile`.

A failure before the activation changes nothing: the node keeps its previous checkout pair and packages. A sync installs
the dependencies of the Core CLI only. It never reads a product catalog: the plan of a private release names the host
dependencies of its product, and the release installs them in its own directory
([Private release contract](../reference/private-release-contract.md#execution-contexts)).

Every step that needs the CLI enters it as `node bin`, never as the globally linked `underpost`.
That link is a symlink onto `bin/index.js` inside the checkout, and the package script relinks it.

The switch moves the node between package scopes, and the steps after it are what makes
everything running off that scope follow. The last two are scoped to the node's role, read from
its `deploy/nodes/<node-name>.json` document:

| Step                       | Why it is part of a sync                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `<cron-reconcile-command>` | The CronJob pod bodies run the checkout that just changed, so the manifests are regenerated and republished against the new scope. A **control** node gets `node bin cron --setup-start --apply`; every other role gets nothing, because only the control plane can publish them — a worker carrying `kubectl` without cluster access rewrote the cron deploy's manifests and relabeled host directories before failing. |
| `<edge-route-command>`     | The routes of the edge come from the configuration that just changed, so a **hub** gets `node bin wireguard --haproxy-sync` after its tunnel is converged.                                                                                                                                                                                                                                                               |
| `<event-service-command>`  | The dispatcher is long-running and holds the code it started with. A **control** node gets `node bin event --service`; a **worker** or **hub** gets `node bin event --service-stop`, because only a control node can answer Alertmanager and repair the tunnel.                                                                                                                                                          |
| `<forward-proxy-command>`  | The hub's forward proxy runs the same checkout, so a **hub** gets `node bin wireguard --forward-proxy-server`; no other role owns one, and it refuses to configure itself off the hub.                                                                                                                                                                                                                                   |
| `<builder-tools-command>`  | The build stage of a private release scans each context with `gitleaks`. A **control** node gets `node bin private-release builder-setup`, which installs the pinned version after a SHA-256 check; a node that runs it changes nothing.                                                                                                                                                                                 |

Each supervised service is reconciled through its own generator rather than `systemctl restart`: the units are generated, their `ExecStart` names a Node binary probed under systemd's own constraints, and a checkout switch can leave that path unexecutable — restarting then reruns a broken unit until systemd rate-limits it. Both act on the unit file's existence rather than on the unit being active, so a node that deliberately runs neither is left alone.

`<branch>` is the default branch of each repository, resolved **on the controller** and named explicitly. `--branch` names one branch channel for both checkouts instead, and the controller refuses it before it reaches a node when either repository does not hold it. The node is about to replace its own checkout, so the controller resolves the branch and the commits, and the bundles carry them.

`--repo-engine` takes `owner/repo` or a clone URL and defaults to the configured account's `engine`; `engine-private` follows `GITHUB_USERNAME`, because the two are one checkout on the node. The engine step switches the remote rather than pulling into whatever it already tracked, so pointing a fleet at a fork is the same command as keeping it on the current one.

A failed deployment set or confirmation stops the node. A failed step of the node role fails the node too, but the steps after it still run. The sync stops at the first node that fails, reports every selected node and exits non-zero.

The report of the last sync is `fleet/last-report.json` in the state root of the workstation. For each node it holds the previous and target commits, the policy revisions, the operation catalog, the digest of the Core environment, and each step with its request id, its UTC times and its reason when it failed. After a failed deployment set it names the pair the node runs.

---

## Resyncing a node

Every node's state comes from four files, and each one has exactly one command that reapplies it. Nothing here is destructive; all of it is idempotent.

| Source                         | Reapplied by                                               | Where it runs     |
| ------------------------------ | ---------------------------------------------------------- | ----------------- |
| `deploy/nodes/<hostname>.json` | `node bin wireguard --node-config`                         | the node itself   |
| `conf.wireguard.json`          | `node bin wireguard --wireguard-setup --wireguard-restart` | the node itself   |
| `conf.identity.json`           | `node bin wireguard --sync`, which runs `auth reconcile`   | the workstation   |
| `conf.event.json`              | `node bin monitor --all production --sync-prom`            | the control plane |

[Roll out a network change](roll-out-a-network-change.md) gives the order for the whole fleet: sync, hub, spokes, then the control plane.

`--wireguard-setup` rewrites the interface from topology and reapplies the host rules, including placing the tunnel interface of a fleet node in the `trusted` firewalld zone. **That zone is what makes spoke-to-spoke traffic work at all**: firewalld's forward chain ends in `reject with icmpx admin-prohibited`, so an unzoned `wg0` has its _forwarded_ packets dropped while the hub still answers on its own tunnel address. The symptom is a tunnel that passes every health check while one spoke cannot reach another — and it is what the `wireguard-spoke-down` probe measures.

Verify the property directly, from the control plane:

```bash
ping -c1 10.0.0.1    # the hub
ping -c1 10.0.0.3    # another spoke — this is the one the zone governs
```

To check the full path end to end, run `node bin event wireguard-spoke-down --e2e-test --dry-run=false` on the control plane.

---

## Forward proxy

The authenticated HTTP/CONNECT proxy runs only on the hub tunnel address. Configure `FORWARD_PROXY_API_KEY`, then reconcile it:

```bash
node bin wireguard --forward-proxy-server
systemctl status underpost-forward-proxy
journalctl -u underpost-forward-proxy -n 50 --no-pager
```

Its firewalld rule admits only the configured tunnel subnet. `--wireguard-reset` removes the unit and firewall rule.

The unit runs `node bin wireguard --forward-proxy-listen`. That listener changes nothing on the host, so it needs no
grant: `--forward-proxy-server`, which writes the root-owned unit, is the guarded step. The reconcile waits until the
unit stays active for one restart interval, so a listener that exits at each start fails the run.

---

## Response compression and egress

Egress is metered at the VPS, so a byte reaching a client is a byte billed. The thing to understand before tuning anything is **where a response body can still be compressed** — and the answer follows directly from the port split above.

The `:443` path is encrypted end to end from the client to the cluster's own ingress. HAProxy reads the SNI without decrypting, `underpost-ingress` forwards the stream with `ssl_preread`, and the tunnel carries ciphertext. **Nothing on that path can compress anything**, because nothing on it can see a body. Compression has to happen at or behind TLS termination, and what leaves through the tunnel is then whatever that produced — the data plane re-encrypts the body it was handed, it does not re-encode it.

| Hop                                     | Sees a body?                 | Compresses                                   |
| --------------------------------------- | ---------------------------- | -------------------------------------------- |
| HAProxy `fe_https` (`:443` TCP)         | No — SNI preread only        | —                                            |
| HAProxy `fe_http` (`:80` HTTP)          | Yes                          | Not enabled; carries redirects and ACME only |
| `underpost-ingress` `:443` / `:443/udp` | No — L4 passthrough and DNAT | —                                            |
| `underpost-ingress` `:80`               | Yes                          | gzip (brotli when declared)                  |
| `underpost-gateway`                     | Yes                          | gzip + `gzip_static` (brotli when declared)  |
| Application runtime (API paths)         | Yes                          | Express `compression` middleware             |

`underpost-gateway` is where nearly all of it is recovered. Every host that declares a status page is routed through it for its whole site path — not only for the intercepted documents — so the HTML, CSS and JS of those hosts already pass through the one hop that holds them in the clear. API sub-paths are routed straight to the workload and are compressed by the runtime instead.

Both Nginx configs are rendered from one policy in `packages/underpost-cli/src/server/network/underpost-compression.js`: `gzip_vary` is always on, `gzip_proxied any` is set (Nginx's default of `off` would otherwise skip exactly the proxied responses these workloads forward), and the type list excludes already-compressed media, along with `text/html`, which Nginx compresses whether it is listed or not.

Three environment variables control it, read wherever the manifests are rendered:

| Variable                         | Default        | Effect                                                               |
| -------------------------------- | -------------- | -------------------------------------------------------------------- |
| `UNDERPOST_NGINX_COMPRESSION`    | on             | `off` / `0` / `false` / `no` renders no compression directive at all |
| `UNDERPOST_NGINX_IMAGE`          | `nginx:alpine` | Image for both Nginx workloads. It must hold `curl`                  |
| `UNDERPOST_NGINX_BROTLI_MODULES` | unset          | Directory holding `ngx_http_brotli_*_module.so`                      |

**Brotli is off unless you supply an image that carries it.** It is not part of the stock Nginx build — `gzip_static` is, brotli is not — and `brotli on;` in an image without the module is an unknown directive, which is a start-up failure rather than a degraded mode. On `underpost-ingress` that pod holds the node's 80/443, so the failure would be the whole edge. Setting `UNDERPOST_NGINX_BROTLI_MODULES` is the declaration that the image has them; it renders the `load_module` lines and the `brotli` directives together, and nothing without it.

To turn brotli on:

```bash
export UNDERPOST_NGINX_IMAGE=<registry>/nginx-brotli:<tag>
export UNDERPOST_NGINX_BROTLI_MODULES=/usr/lib/nginx/modules
```

then re-run the cluster and deploy commands that render the two workloads. The ingress path is safe by construction: the candidate config is validated with `nginx -t` inside the running pod before the live one is replaced, so a wrong module path fails the run and leaves the serving config untouched. The gateway rolls via its pod-template hash, so a wrong path surfaces as a failed rollout.

Verify what a client actually receives — the response headers, not the config:

```bash
curl -sI -H 'Accept-Encoding: gzip, br' https://<host>/ | grep -i 'content-encoding\|vary'
```

`Content-Encoding: gzip` (or `br`) with `Vary: Accept-Encoding` is the whole contract. A missing `Vary` is the one failure worth watching for, because a cache in front will hand a compressed body to a client that asked for none.

---

---

## Relationship to `underpost-ingress` and `underpost-gateway`

Three distinct layers, each one hop apart:

| Layer                           | Where               | Owns                                                                   |
| ------------------------------- | ------------------- | ---------------------------------------------------------------------- |
| `underpost wireguard` / HAProxy | Edge VPS            | Public listener; SNI/Host routing across the L3 tunnel to a cluster    |
| `underpost-ingress`             | Each cluster's node | The node's 80/443; hands each connection to Contour or Envoy Gateway   |
| `underpost-gateway`             | Inside the cluster  | Status pages, intercepted contexts; a backend the data planes route to |

TLS is terminated exactly once, at the cluster's own ingress. See [Main cluster lifecycle commands](../reference/cluster-lifecycle.md) for the two inner layers.

## Command reference

| Option                                                           | Purpose                                                                                                  |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `--node-config`                                                  | Write/select the current machine identity                                                                |
| `--node-name <name>`                                             | Tracked node document name                                                                               |
| `--node-role <role>`                                             | `hub`, `control`, `worker` or `workstation`                                                              |
| `--hub-host <ipv4>`                                              | Select a topology by static hub IPv4                                                                     |
| `--peer-id <id>`                                                 | Associate a node of any role but hub with one topology peer                                              |
| `--wireguard-install`                                            | Install host packages                                                                                    |
| `--wireguard-setup`                                              | Generate keys, update selected topology public key, and write host configuration                         |
| `--peer-add <id>` / `--peer-remove <id>`                         | Change one selected hub peer                                                                             |
| `--build-conf`                                                   | Change topology only; no host actions                                                                    |
| `--wireguard-start` / `--wireguard-stop` / `--wireguard-restart` | Control the local interface                                                                              |
| `--check`                                                        | Require an active interface and a fresh handshake with the hub's default peer or the selected node's hub |
| `--expected-role` / `--expected-id`                              | Guard remote remediation against the wrong node                                                          |
| `--status`                                                       | Report current identity, live link state, topology and routing                                           |
| `--haproxy-setup` / `--haproxy-sync`                             | Reconcile hub routing                                                                                    |
| `--forward-proxy-server`                                         | Reconcile the hub outbound proxy                                                                         |
| `--wireguard-reset` / `--wireguard-reinstall`                    | Remove host state or re-key it                                                                           |
| `--sync`                                                         | Bring every registered node's engine checkout up to date                                                 |
| `--node-exporter`                                                | Provision the host metrics collector as a systemd service on the selected hubs                           |
| `--connect-uri`                                                  | Print the SSH command that reaches each node named by `--nodes`                                          |
| `--copy`                                                         | Copy the `--connect-uri` output to the clipboard instead of printing it                                  |
| `--nodes <names>`                                                | Comma-separated node documents `--sync`, `--node-exporter` and `--connect-uri` act on                    |
| `--repo-engine <repo>`                                           | Engine repository `--sync` switches to, as `owner/repo` or a clone URL                                   |

## Verification

```bash
node bin wireguard --status
sudo wg show wg0
systemctl is-enabled wg-quick@wg0
systemctl is-active wg-quick@wg0
```

On the hub also verify:

```bash
systemctl is-active haproxy
sudo haproxy -c -f /etc/haproxy/haproxy.cfg
```
