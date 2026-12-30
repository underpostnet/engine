# ADR 0045 — A control-plane rename registers a new node

## Status

Accepted for the code on 2026-12-19. No node is renamed with it yet. It adds the rename stage to the plan of
[ADR 0043](0043-cluster-lifecycle-is-one-signed-plan-of-typed-steps.md).

## Context

- The control plane has the generic hostname `localhost.localdomain`. Kubernetes uses it as the node name.
- Kubernetes has no rename: `metadata.name` of a Node does not change. The certificate of a kubelet holds the name.
- A local persistent volume is pinned to its node by name, and the node affinity of a volume does not change.
- The cluster has one etcd member. Its identity, the cluster CA and the WireGuard peer must stay.

## Decision

1. **The rename is a plan of its own.** It runs after the endpoint stage, when no reference reaches the API by the old
   hostname. No other stage is in the same plan.
2. **The host registers a new node.** The kubelet gets a certificate of the existing CA for the new name. The labels,
   the taints and the kubeadm annotations move to the new node. The old node object is deleted last.
3. **Each reference has an owner.** The stage patches only the node name in the template of a Deployment, StatefulSet,
   DaemonSet, ReplicaSet or CronJob. A pod with no controller and a running Job block the plan. There is no text
   replacement. An ordered StatefulSet never updates a pod that waits for the old node, so the stage deletes that
   unscheduled pod and the controller makes it again from the new template.
4. **A volume is re-created, its data is not touched.** A `local` or `hostPath` volume gets the `Retain` policy first.
   The volume object is then re-created with the same path and the same claim, and with the new node name. The claim is
   never deleted and no finalizer is removed. Any other volume type pinned to the node blocks the plan with its name,
   claim, type and reason.
5. **Two node documents for one machine, for a short time.** The document of the new name has the same WireGuard peer,
   role and host keys, and `"lifecycle": "commissioning"`. The fleet uses the old document until `finish` retires
   it. Placement, probes and the default sync do not see the new one.
6. **The same network identity.** The stage compares the management address, the WireGuard interface and its public key
   with the plan. It writes no peer, key or address.
7. **The old node leaves only when nothing needs it.** Each moved workload is ready, each claim is Bound to its volume,
   and no pod runs on the old name.
8. **The CLI writes the configuration of the rename.** `prepare` copies the bindings and the node document to the new
   name before the plan. `finish` retires the old name after a complete plan. Each one is one signed policy revision, and
   a hand edit of `engine-private` is no step of the procedure.
9. **Calico has one owner of the host address.** `calico-node` stops when another node object holds its address, so the
   stage removes the Calico addresses of the old node when its kubelet is gone. It also removes the node name that
   Calico keeps on the host: no pod starts until `calico-node` writes the new one. Calico records the address of a pod
   under that name, and the old name belongs to a node that the stage deletes.

## Consequences

- Workloads on the control plane stop from the drain until the new node is Ready.
- The etcd member keeps its old name as a label. It is not an address, so nothing connects to it.
- The fleet needs two configuration syncs: one after `prepare` and one after `finish`.
- `/etc/hosts` stays as it is. The plan warns about a line with the old name.
