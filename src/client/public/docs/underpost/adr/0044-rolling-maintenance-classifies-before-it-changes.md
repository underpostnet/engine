# ADR 0044 — Rolling maintenance classifies before it changes

## Status

Accepted for the code on 2026-12-19. It adds the Rocky Linux baseline stage, the Calico
upgrade stage and the Kubernetes upgrade stage to the plan of [ADR 0043](0043-cluster-lifecycle-is-one-signed-plan-of-typed-steps.md).

## Context

- The nodes run Rocky Linux 9 and one kubeadm control plane. A reboot or a Kubernetes upgrade of that node stops the
  API. No procedure can promise zero downtime.
- `dnf upgrade` mixes packages that take effect at once with packages that need a reboot. An operator cannot see the
  difference before the transaction.
- The packages of one source, such as `glibc` and `glibc-common`, require each other at one version. A rule by package
  name alone splits them and the transaction fails.
- kubeadm moves one minor release at a time. Calico, CRI-O and the package repositories each limit the release that
  the cluster can reach.

## Decision

1. **Two baseline modes.** `live` installs only upgrades that need no reboot, and never reboots. `reboot` installs
   each upgrade, then drains, reboots and returns one node at a time: workers first, the control plane last.
2. **The plan classifies, the node checks again.** The reboot class is the list of `dnf needs-restarting`, the packages
   that the node adds to it, and the packages that own files of the boot chain. One reboot package puts each upgrade of
   its source package in that class. A live step refuses a package that the node itself puts in the reboot class.
3. **A deferred upgrade is visible.** The plan names each deferred package and each security advisory that waits for
   the reboot mode.
4. **Rocky Linux 9 stays.** An upgrade to another major release blocks the plan.
5. **The target of Kubernetes is resolved once, in the plan.** It is the newest release that every node can install and
   that the installed Calico is tested with. The path takes one minor at a time, with the exact Kubernetes and CRI-O
   versions of each hop. There is no downgrade.
6. **Calico is a stage of its own, from pinned manifests.** It runs before the Kubernetes stage, because its tested range
   limits the target. A table names each release that the stage installs, with the SHA-256 of its manifests. The node
   applies a manifest only when its digest is the pinned one. An upgrade to 3.32 or newer holds Typha until each
   `calico-node` is new. An admission webhook or a CSI driver with no recorded range is a warning of the signed plan.
7. **A drain never forces.** A pod with no controller, a pod with `emptyDir` data, or a PodDisruptionBudget that allows
   no eviction blocks the plan. The operator can accept the loss of `emptyDir` data with `--delete-emptydir-data`. The
   signed plan then names each workload, and a drain refuses any other one.
8. **A reboot is a step that waits.** The node writes a marker with its boot id, then reboots. The authority asks again
   until the boot id changes. The step completes only with the planned kernel, the same hostname, a WireGuard
   handshake, CRI-O and the kubelet.
9. **A backup comes first.** Each hop and each control-plane reboot starts with an etcd snapshot and a copy of
   `/etc/kubernetes`. Each file is read back with its digest.
10. **A node downloads before its drain.** The node is out of service for the installation and the reboot only. The plan
    names each workload that no other node accepts as an outage.
11. **A step shows its native log.** A long command writes to a file of its node. A read-only request returns the last
    lines and the age of the last output. This is the model of an asynchronous job with a poll: the job does not depend on
    the connection, and a reader sees the difference between slow and stopped.
12. **A stopped run has one safe end.** `abort` runs the signed uncordon steps of the plan. It does not undo packages,
    because a node with new packages and the old kernel is a supported state until the next reboot.
13. **A control step needs a ready API server.** A kubelet of another minor release or node name restarts each
    static pod, so the API server stops after the packages are installed, maybe two times. An API server that starts
    refuses the administrator until it holds its RBAC rules. Each step of the control plane waits for `/readyz` first. A
    step that restarts that kubelet ends only when the API server and the node stay ready for 30 seconds.

## Consequences

- The API has a short stop at each control-plane step. The plan names each interruption.
- A live baseline can leave security advisories open until a maintenance window.
- A workload with `emptyDir` data needs a decision of its operator before a drain.
- The table of Calico releases in `lifecycle-calico.js` needs an entry for each new Calico minor release, with the digests
  of its manifests.
- The newest Kubernetes can need more than one plan: Calico and Kubernetes move in turn.
