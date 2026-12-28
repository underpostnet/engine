# ADR 0043 — Cluster lifecycle is one signed plan of typed steps

## Status

Accepted for the code on 2026-12-19. No cluster, node or policy is changed with it yet. This ADR owns the plan and its
endpoint stage. [ADR 0044](0044-rolling-maintenance-classifies-before-it-changes.md) owns the Rocky Linux baseline and
Kubernetes upgrade stages, and [ADR 0045](0045-a-control-plane-rename-registers-a-new-node.md) owns the rename stage.

## Context

- The control plane `localhost.localdomain` joined its workers at `localhost.localdomain:6443`. `kubeadm init` took
  the hostname as the default endpoint. On a worker that name is a loopback name.
- The manual fix edits three ConfigMaps and a kubelet kubeconfig on each node. A typing error stops the cluster, and
  nothing records what changed.
- An endpoint change, an OS update, a Kubernetes upgrade and a node rename change the same objects in the same
  nodes. Three separate tools would read the cluster three times and could disagree.
- The fleet already has a signed authority, a typed executor on each node, and source-pair sync. A new SSH path or
  a new signature would be a second trust model.

## Decision

1. **One domain.** `underpost cluster lifecycle status | plan | apply <plan> | resume <plan> | report <plan>`.
   `status` and `plan` change nothing.
2. **The authority signs one plan.** A plan holds the cluster fingerprint, the source pair of the last fleet sync,
   the digest of the configuration it read, the revision and digest of the policy, each node with its identity, and
   ordered stages of typed steps. It expires after 24 hours. A changed source pair, configuration, policy or node
   record refuses `apply`: plan again. The SSH namespace `underpost-cluster-lifecycle` separates it from other
   signatures.
3. **Each step holds its source and target state.** The executor of the node observes the state first. The target
   state is verified and left as it is. The source state is backed up, changed and verified. Any other state is
   `recovery-required`, and the plan stops.
4. **One typed executor action.** `cluster-lifecycle` is `inventory` (read only, `cluster.lifecycle-inventory`) or
   `step` (`cluster.lifecycle-maintain`). The body of a step is the signed plan. The node verifies it with the
   authority key of its policy and runs only a step that names the node. The role `cluster-lifecycle-operator`
   grants both operations.
5. **The endpoint is the management address of the control plane.** The WireGuard peer of the control-plane node
   names it, and the join check of [ADR 0039](0039-provisioning-controller-and-management-address.md) uses it. The
   port is 6443. The stage moves `kubeadm-config`, `cluster-info`, the kube-proxy kubeconfig and the kubelet
   kubeconfig of each other node. A loopback kubeconfig of a control-plane component stays.
6. **No identity change.** The endpoint stage does not regenerate the cluster CA, issue a certificate, replace a
   credential, reset kubeadm or change an etcd member. A certificate without the management address blocks the plan.
7. **`kubeadm init` takes no hostname.** Without `--control-plane-endpoint`, kubeadm uses the advertise address.
8. **The record is the checkpoint.** The authority records each step before and after its request, with the principal
   that ran it. `resume` continues from the first step that did not complete. The first backup of a step stays. A step
   continues from a partial state only when its node recorded that the step began. The final verification reads the
   cluster again. `report` signs one report of a complete plan.

## Consequences

- A node runs a step only after the fleet sync brings it the operation catalog with the action.
- The root binding of each node needs the executor action `cluster-lifecycle` and a grant of the role.
- kube-proxy restarts on each node, and the kubelet of each other node restarts. The pods keep running.
- A DHCP address of a node is a warning: pin it with `node bin ip --static-ipv4` and reserve it.
- A step in recovery needs an operator. Its backup is in the state root of root on its node.
- Each new stage adds its step kinds to the same executor action, plan and record.
