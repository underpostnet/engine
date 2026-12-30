# ADR 0070 — An environment runs each deployment in one of its clusters

## Status

Accepted for the code on 2026-12-27. No deployment ran in a further cluster yet: the tests use a fake `kubectl` and a fake LXD
provider.

## Context

- An environment had one context, one identity and one set of node groups. The K3s cluster of a hypervisor
  ([ADR 0066](0066-a-hypervisor-runs-the-vms-of-a-signed-topology.md)) could take no deployment of production.
- The control node plans, imports and deploys each release. It had no access to the K3s API.
- The hub sent each host with no binding to one default peer: the ingress of the kubeadm cluster.
- A node of that cluster is a VM. It has no engine, no Unix account of the fleet and no directory of a host.

## Decision

1. **The environment names the cluster of a deployment.** `environments.<env>.clusters.<cluster-id>` has a list `deployIds`, and
   `overrides` when a rule differs. Each other deployment stays in the cluster of the environment. A deployment has one cluster.
2. **The topology is the source of the rest.** The cluster id is a cluster of `conf.hypervisor.json` with the same name. Its
   fingerprint, its context and its nodes come from that file: the group `control` is the server VM, and `workers` are the
   agent VMs. The routing, the TLS policy, the profile and the DNS domain are the ones of the environment.
3. **A command acts on one cluster.** The deploy ids that it names select it, also through a release, a group or a deployment id.
   Two deployments of two clusters stop the command. `--context <cluster-id>` selects a cluster with no deployment, and `--all`
   takes the deployments of the selected cluster only.
4. **The control node gets the access from the authority.** `baremetal <hypervisor> --cluster-access <node>` merges a context
   with the id of the cluster into the kubeconfig of root. The API answers at the tunnel address of the server VM, and the
   certificate is checked for the API endpoint of the topology. The current context does not change. The hub opens the
   API port of that VM to the control node only.
5. **The hypervisor imports for its VMs.** The image of a release goes to the host, with the account and the checks of each other
   workload node, and the role `hypervisor` holds the capability `release-import`. The host puts it in the containerd of the
   VM. The VM gets no account.
6. **The cluster provisions its storage.** The VMs have no prepared host path. MongoDB and the static root of the gateway take a
   volume of the class `local-path`. A deploy copies the static root of the control node into the gateway.
   It also makes the namespaces that it writes to. In a first deployment, the maintenance and status documents come from
   the first ready pod, at the switch of the traffic.
7. **The hub sends a host to the cluster of its deployment.** The order is: explicit host, instance, redirect, cluster, default.
   The peers of a cluster are the VMs of its platform nodes. A cluster with no such VM publishes no host.
8. **A fleet sync publishes the routes.** The hub runs `wireguard --haproxy-sync` after it receives the configuration, so
   `fleet-sync-operator` also grants `haproxy.change`.
9. **One selector for a node and a VM.** An option that names a Kubernetes node (`--nodes`, `--workload-node`, `--node-name`)
   takes a VM by its node name, and no option is for VMs only. `--deploy-id` selects the workload nodes of the placement, and a
   named node keeps only itself of them. `UnderpostNamespace.workloadNodes` is the one resolver, for a release plan and for
   `image`. The hypervisor acts for its VM. An operation that needs an account on the node refuses a VM. `wireguard --nodes` names
   machines of the fleet, so it takes the hypervisor.

## Consequences

- TLS ends in the K3s cluster. Its cert-manager answers the HTTP-01 request that the hub sends to it.
- A further cluster has no HTTP/3: the hub has one UDP port 443, and it goes to the default peer.
- A deployment that moves to a further cluster leaves its Gateway in the cluster it left. That Gateway keeps the listener of
  each host. The rollout of the deployment that takes a host there removes it, when the old deployment runs no workload there.
- The CronJobs run in the cluster of the environment only. The backup job covers each cluster: the control node runs each
  backup, and it has the access of item 4.
- MongoDB and Valkey run in a further cluster. MariaDB, MySQL and PostgreSQL do not: they need a host path.
- `local-path` keeps the data on the disk of one VM. When this VM is removed, its data is lost.
- K3s brings its own Gateway API CRDs, and its API refuses an older release. The install keeps the newer of that release and the
  pinned one.
- K3s renews its administrator certificate. Give the access again one time each year.
