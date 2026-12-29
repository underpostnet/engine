# ADR 0078 — A node document names its architecture, and a group names its role

## Status

Accepted for the code on 2026-12-29. Unit and integration tests cover it. No live release used it yet.

It supersedes one consequence of [ADR 0056](0056-an-nfs-root-has-a-persistent-target-and-boot-service.md): an ARM64
worker is a member of the group `workers`.

## Context

- The product images are AMD64, and the fleet has an ARM64 worker. The placement gave each member of `workers` the pods
  and the images of a release, so a plan with this worker stopped.
- A group `arm64` kept the worker out. Then a group named a property of the hardware, and the other groups named a role.
- The architecture of a node was in its workflow profile, in an optional field of its MAAS inventory, or nowhere. Two
  readers took `amd64` when no source named one.

## Decision

1. **The node document names the architecture.** `architecture` is `amd64` or `arm64`, at the top level, for each node.
   The MAAS inventory, the VM image of a hypervisor and the placement read this field only.
2. **A group is an operational role.** `control` and `workers` hold each node of the role, on each architecture.
3. **The placement compares the architecture.** The resources that run the images Underpost builds, `workloads` and
   `releases`, leave out a member of another architecture. The answer names each node that it left out.
4. **The images have the architecture of the control node**, which is the default builder and the platform of the plan.
   A deployment holds no second declaration of it.
5. **No reader assumes an architecture.** A document without the field refuses, and the message names the command that
   writes it. `namespace nodes audit` compares each document with its live node.
6. **Commands write the field.** `wireguard --node-config` reads the machine, the declaration of a node takes the one of
   its workflow profile, `--onboard <node>=<architecture>` takes the given one, and `namespace nodes identify` takes the
   one of the live node.

## Consequences

- An ARM64 worker needs no special group. It keeps its system pods and gets no image that it cannot run.
- A group whose members all have another architecture is refused before the plan.
- A VM has the architecture of its hypervisor, so it has no field of its own.
- The other resources run upstream images, and they keep each node of their group. An upstream image without a variant
  for a node fails there.
- The modes `preferred` and `scheduler` let a pod run outside its group. They give the pod no rule for the architecture.
- One release holds one platform. A deployment on two architectures needs images with two variants, which no build makes.
- The engine and `engine-private` go to a node together: an older engine does not read the field.
