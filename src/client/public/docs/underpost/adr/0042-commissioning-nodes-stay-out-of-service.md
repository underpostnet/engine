# ADR 0042 — Commissioning nodes stay out of service

## Status

Accepted for the code on 2026-12-18. No node document, cluster or fleet node is changed with it yet. It adds to
[ADR 0041](0041-maas-network-normalization-and-layered-bare-metal-configuration.md): the signed lifecycle, the
stages and the enrollment do not change.

## Context

- The authority holds the commissioning record of a node in its own state root. The control plane reads only
  engine-private, so it cannot see that record.
- A node to commission has a node document, a peer and a node group before it has an OS. The plan needs the role,
  the peer and the group, so they exist from the start.
- The fleet took every node document as a node in service. The event dispatcher refused to start because it could
  not reach the new node. The workloads of a group took the new node into their node affinity, and the monitoring
  install refused it because the cluster did not have it.
- An observed fact cannot replace a declared one: a missing node is the same for a node that does not exist yet and
  for a node that is lost.

## Decision

1. **One declared state.** A node document can hold `"lifecycle": "commissioning"`. A document without it is in
   service. No other value is accepted.
2. **The commissioning flow owns it.** `wireguard --peer-add --build-conf --provisioning-workflow` writes
   `commissioning` in a new node document. An existing document keeps its lifecycle, so a node in service, such as
   an onboarded live node, stays in service.
3. **`ready` puts the node in service.** The enrollment removes the lifecycle when the record reaches the outcome
   `ready`. A run of `--enroll` after `ready` removes it again and reaches no node. The outcome
   `ready-without-cluster` keeps the node in commissioning.
4. **The fleet uses a node in commissioning only by name.** The event dispatcher does not probe or repair it, the
   default fleet sync does not select it, and the monitoring does not label it. `wireguard --sync --nodes <node>`
   selects it, because the enrollment needs that sync. `--network-normalize` does not onboard it as a live node:
   `<node> --maas-reconcile` puts it into MAAS.
5. **No placement on a node in commissioning.** It stays a member of its node group, because the plan reads the
   group. The node affinity of a placed resource holds only the members in service. A group whose members are all in
   commissioning refuses its resources, and `namespace nodes audit` reports it.
6. **A command writes the group.** `namespace nodes assign <record> --group <group>` adds a node record to a group,
   and `namespace nodes unassign` takes it out. Each is a preview until `--apply`, which backs up
   `conf.cluster.json` first.

## Consequences

- A new worker can be in the group `workers` before it has an OS, and no workload, probe or default sync reaches it.
- The fleet uses the node only after the operator commits and pushes engine-private and syncs the control node.
- The node affinity of a running workload changes at its next deploy only.
- `--network-normalize` still uses the address of a node in commissioning to find address conflicts.
- A pod that has no node affinity, such as the pod of a DaemonSet, can start on a node that joined the cluster and
  is not `ready` yet. A taint at the join, which `ready` removes, is a separate work item.
- A node in service that is commissioned again does not go back to commissioning by itself.
