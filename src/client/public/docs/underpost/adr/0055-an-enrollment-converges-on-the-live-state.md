# ADR 0055 — An enrollment converges on the live state, and a worker can leave

## Status

Accepted for the code on 2026-12-23. It replaces decision 12 of
[ADR 0037](0037-bootstrap-trust-and-typed-node-membership.md), and the rule of its decision 5 that no MAAS record is
deleted.

## Context

- `ready` observed the node for a fixed time. Each stopped run started that time again, and a healthy node waited too.
- A run after `ready` trusted its record: it did not see a node that the cluster lost, or a report that was not written.
- No typed operation took a node out of the cluster. A new join of the same plan was not possible.
- MAAS showed an enrolled node as `New`. MAAS gives `Deployed` only to a record that it creates, and a new installation
  of a machine that MAAS holds as `Deployed` is refused.

## Decision

1. **The live state decides.** `cluster-reconciled` and `ready` read what is missing, and pass at the first read with
   nothing missing. The time is only a limit of the wait: 10 minutes. No option sets it.
2. **A run converges.** Each run compares the live node with the record, and changes only what differs. A member that is
   not `Ready` gets no second token. A lost member opens its stage again.
3. **The record stays append-only.** The result `withdrawn` opens a complete stage and each later one. The evidence of a
   stage is its last pass.
4. **The lifetime of a plan ends at the identity.** It limits the one-time credentials. An enrolled node has its own
   identity, so the plan stays valid for its membership.
5. **A worker leaves with no workload only.** `--unenroll` asks the control plane first: it cordons the node, reads its
   workloads and refuses when there is one. There is no option to force it. A workload is a pod that a drain moves, or a
   claimed volume that only this node can mount. A controlled pod of a system namespace is none, because its controller
   places it on another node.
6. **No new permission.** The removal is a stage of `cluster-token`, and the reset is an operation of `cluster-join`.
   Each role already admits or joins the same node, and the operation catalog does not change.
7. **MAAS follows the lifecycle.** `--enroll` makes the MAAS record of the node `Deployed`, and `--unenroll` makes it
   `New`. A record with the status of the other lifecycle is deleted and created again for the same verified MAC. The
   reservation stays. MAAS is inventory only: its failure is a warning.
8. **The node enrolls only while the authority listens.** It reports each step to the authority, and a step that nobody
   reads ends the run. The node removes the one-time key after its last step, so a stopped run starts again with the
   same plan. One enrollment runs at a time on a node.

## Consequences

- An enrollment of a healthy node ends in seconds. A node that becomes unhealthy later is a matter of the monitoring.
- The control-plane node needs this version before `--unenroll`: an older one refuses the stage and changes nothing.
- A removed worker keeps its identity, its tunnel and its sources. Its document says `commissioning`, so the fleet does
  not use it.
- A release or an installer that was built before item 8 keeps its own script: do not stop its enrollment.
