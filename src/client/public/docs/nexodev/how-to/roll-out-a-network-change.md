# Roll out a network change

A network change is a change to what the fleet nodes run for the network: the WireGuard and HAProxy
code, the topology, a node document or an SSH account. This guide brings every fleet node to one
revision, in an order that keeps the tunnel up. Use it also to enroll a new machine.

## Rules

- **Run every step from the sync source.** The sync source is the machine that holds your engine
  and `engine-private` checkouts and the SSH keys of the fleet. `--sync` skips the machine it runs
  on.
- **Change the files on the sync source only.** `--sync` resets the checkout of each node, so a
  change that you make on a node is lost at the next sync.
- **Give each machine a unique hostname.** The hostname selects the node document
  `engine-private/deploy/nodes/<hostname>.json`. A new machine that keeps a default hostname, such as
  `localhost.localdomain`, takes the document of that name. Rename the new machine before it enrolls
  (`sudo hostnamectl set-hostname <name>`). Do not rename a Kubernetes node: its hostname is its
  Kubernetes node name.
- **Keep each node on its source pair.** `--repo-engine` selects the repository that a node runs:
  the engine, or the product source of a deploy, such as `engine-cyberia-private`. The private repository
  follows it: `engine-private`, or `engine-cyberia-config-private`. Read the pair of each node before the
  first sync (step 1), and give that node the same pair at each sync.
- **Give the hub the conf of each routed deploy.** `--haproxy-sync` routes each deploy in
  `dd.routes`, and it skips a deploy whose conf the checkout of the hub does not hold. A product
  private repository holds only its own deploy and the cron deploy.
- **Sync only fleet nodes.** The sync targets the roles that hold `fleet-member`: hub, control and
  worker. A workstation is never a target: its operator owns its checkout.

## What reaches a node, and how

| Change               | File on the sync source                                                                     | Publish it with                                                                                      | Apply it with                                      |
| -------------------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| Network code         | `packages/underpost-cli/src/cli/wireguard.js`, `packages/underpost-cli/src/server/network/` | a merged pull request of the engine, or `node bin/build <deploy-id> --channel private --source-sync` | `--sync`, then step 5 on the spokes                |
| Topology             | `engine-private/deploy/conf.wireguard.json`                                                 | a commit and push of `engine-private`                                                                | `--sync`, then step 5 on the spokes                |
| Node document        | `engine-private/deploy/nodes/<hostname>.json`                                               | a commit and push of `engine-private`                                                                | `--sync`                                           |
| SSH account          | `engine-private/deploy/conf.identity.json`                                                  | `node bin auth users add`, then a commit and push of `engine-private`                                | `--sync`, which runs `auth reconcile` on each node |
| Tunnel probe targets | the topology and `conf.event.json`                                                          | the topology change                                                                                  | step 6 on the control node                         |

A sync of a product source also copies `engine-private/deploy` to the product private repository and
pushes it. `--source-sync` runs the deploy test suites before it pushes the private source.

## Procedure

### 1. Prepare the change

```bash
node bin test --changed
git -C engine-private status --short
```

Commit the change in the engine and in `engine-private`, and push both. The sync pins the tip commit of each
branch, and it refuses an `engine-private` of the workstation that is not that tip.

Each fleet peer needs its node document in `engine-private/deploy/nodes`. The sync applies the
topology to the hub, and the hub restricts a peer that no document names.

### 2. Publish the source

```bash
# Fleet on the engine pair: push the engine and engine-private.
# Fleet on a product source, for example dd-cyberia:
node bin/build dd-cyberia --channel private --source-sync
```

### 3. Preview and run the sync

Sync the nodes of one source pair in one run. For example, for the nodes on `engine-cyberia-private`:

```bash
node bin wireguard --sync --repo-engine underpostnet/engine-cyberia-private --nodes <node-names> --dry-run
node bin wireguard --sync --repo-engine underpostnet/engine-cyberia-private --nodes <node-names>
```

Without `--repo-engine`, the sync uses the engine pair. The preview prints the deployment set and each request, and
changes nothing. The sync sends each node signed requests through its executor: the pinned pair, the confirmation of
the policy, the source records and the steps of its role. Add `--canary <node-name>` to converge one node first. The
first failed node stops the sync and the command exits non-zero. To run one node again, add `--nodes <node-name>`.

On the hub, the sync also runs `--wireguard-setup`. Setup rewrites the interface file from the
topology, applies the peer filter and gives the running interface the peer table of the file. A new,
re-keyed or removed peer needs no restart, and the other tunnels stay up.

Each `--cmd` below is one CLI invocation, in words. Each node decides it for the fleet-sync binding, whose role
converges the node and grants no read: give that binding `cluster-viewer` (and `network-operator` for a change) with
`auth users grant`, or run the command as a person with a binding on the node.

### 4. Check the hub

```bash
node bin wireguard --cmd 'wireguard --status' --nodes vultr
```

Read `peerPolicies`. Each fleet peer must show `fleet`. A fleet peer that shows `restricted` has no
document in the checkout of the hub, and the hub drops all its traffic except the workstation port.
Add its document on the sync source and sync the hub again (`--nodes vultr`).

### 5. Reconcile the spokes and the routes

The sync does not change the tunnel of a spoke. When the change touches the hub key, the hub endpoint
or the tunnel network, run setup on each spoke:

```bash
node bin wireguard --cmd 'wireguard --wireguard-setup --check --status' \
  --nodes localhost.localdomain,hp-envy-iso-ram-rocky9
```

When the setup of a spoke reports `restartRequired: true`, restart that spoke with
`--wireguard-restart --check`. A restart of the default peer stops the public sites for some seconds.

When the change touches the routes or the HAProxy code, publish the routes on the hub. The hub checks
the new config with `haproxy -c` before it reloads:

```bash
node bin wireguard --cmd 'wireguard --haproxy-sync' --nodes vultr
```

When the hub setup reports `restartRequired: true`, the hub address or port changed. Restart the hub
at a quiet moment:

```bash
node bin wireguard --cmd 'wireguard --wireguard-restart --check' --nodes vultr
```

A restart of the hub stops every tunnel for some seconds, and the public sites do not answer for that
time.

### 6. Reconcile the control plane

```bash
node bin wireguard --cmd 'monitor --all production --sync-prom' --nodes localhost.localdomain
node bin wireguard --cmd 'event --list' --nodes localhost.localdomain
```

Do this after each topology change. Prometheus probes the peers of the previous topology until
`--sync-prom` runs. `event --list` must show a repair and a notify route for each event.

### 7. Verify

```bash
node bin wireguard --cmd 'wireguard --check --status'
```

Each fleet node must report a fresh handshake. Then open one public site of each deploy.

## Enroll a new machine

Prepare the machine and record its peer and its node document on the sync source. Then run the
procedure above: the sync gives the running hub the new peer. Last, bring the tunnel up on the new
machine:

```bash
node bin wireguard --wireguard-setup --wireguard-start --check --status
```

[Workstation peers](run-the-edge-hub.md#workstation-peers) has the steps for a workstation.
[Node records](run-the-edge-hub.md#node-records) has the documents for the other roles.

## Recover

- **A node failed in step 3.** The last `[sync]` line names the step that stopped. Fix the cause and
  run the sync again with `--nodes <node-name>`. The steps are safe to run again.
- **A fleet peer lost its traffic after the sync.** Its document is missing on the hub. Add the
  document on the sync source and sync the hub again (`--nodes vultr`).
- **A new peer gets no handshake.** Read `--status` on the new machine. When `txBytes` grows and
  `rxBytes` stays `0`, the running hub does not hold its key: sync the hub again, or run
  `--wireguard-setup` there.
- **A wrong key reached the topology.** Restore `conf.wireguard.json` from the last good commit of
  `engine-private`, and run steps 1 to 5 again.
