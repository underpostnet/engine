# ADR 0076 — The central stack reads the K3s VMs from their native metrics

## Status

Accepted for the code on 2026-12-28. A real Prometheus 3.17.0 read a real K3s v1.37.4 with this configuration and this
account. LXD and the kubelet were stand-ins with the metric names of their sources. The production stack did not run it yet.

## Context

- One stack reads each cluster of an environment ([ADR 0073](0073-one-observability-stack-reads-the-further-clusters.md)).
  It had the host metrics of the VMs, and nothing of their hypervisor, their containers or their control plane.
- A hypervisor is no Kubernetes node, so no DaemonSet reaches it.
- LXD, the kubelet and K3s give Prometheus metrics themselves.
- The rights to the kubelet through the Kubernetes API (`nodes/proxy`) also run commands in each pod.
- A listener of `core.metrics_address` that fails at the start of LXD is not tried again. The LXD API is, and it serves the
  same metrics.

## Decision

1. **A hypervisor runs the host collector as a service**, as a hub does. The role gives this: `runsCollectorService`.
2. **Prometheus reads the VMs from the LXD API on port 8443**, which MAAS uses already. No second port opens. Prometheus is
   an LXD identity of its own, with `can_view_metrics` and `can_view` on the project of the VMs and no other right. LXD
   refuses the first without the second, which shows the project and none of its instances.
3. **The authority makes that access** in `baremetal --cluster-access`, together with the access to the K3s cluster. The
   control node keeps it in the Secret that Prometheus mounts.
4. **`kubelet-metrics` gives one path of the kubelet.** It is an nginx server in each VM. Its account reads
   `nodes/metrics` only, and Prometheus reads the server through `pods/proxy`.
5. **The API of K3s gives the metrics of the control plane.** One process runs all its parts, so no port of the scheduler or
   of the controllers opens.
6. **Prometheus keeps only the metrics that a panel shows.** A test compares the two lists.

## Consequences

- A new hypervisor needs two commands before it is complete: `wireguard --node-exporter` and `baremetal --cluster-access`.
- K3s answered with 32,000 series, and Prometheus kept 1,500. The full answer, about 150 kB, crosses the hub each minute.
- The memory requests of a pod have no native source, so the dashboard shows the limits only.
- To revoke the access to LXD, delete its identity `prometheus` on the hypervisor.
