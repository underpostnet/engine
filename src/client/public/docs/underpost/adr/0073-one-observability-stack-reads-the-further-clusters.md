# ADR 0073 — One observability stack reads the further clusters

## Status

Accepted for the code on 2026-12-27. A real Prometheus 3.17.0 read a test API server with this configuration. The stack of
production did not run it yet.

## Context

- A deployment can run in a further cluster ([ADR 0070](0070-an-environment-runs-each-deployment-in-one-of-its-clusters.md)).
  The stack scraped the deployments, the Envoy Gateway and the nodes of its own cluster only.
- The pod network of the VMs has no route from the cluster of the environment.
- The control node reaches the API of that cluster through the tunnel, and the hub gives that port to no other node.
- The VMs have 9 GiB of memory together.

## Decision

1. **One stack for each environment.** It runs in the cluster of the environment. The commands refuse a stack in a further
   cluster: a second one needs memory of the VMs, a second Grafana and a second alert path.
2. **Prometheus uses the Kubernetes API of the further cluster** to discover the pods and to read them (`pods/proxy`). No port
   opens and no route changes.
3. **The kubeconfig of the control node is the source of the API address and its certificate.** `conf.cluster.json` gives the
   deployments, and `conf.hypervisor.json` the identity.
4. **Prometheus has its own account there.** It gets, lists and reads the pods of the scraped namespaces. It never has the
   administrator credential.
5. **A sync converges the access.** It has no command of its own. A cluster that does not answer is reported and stops nothing.
6. **A series looks like a direct one.** It keeps `job` and `instance`, and the label `cluster` names the cluster. The
   dashboards and the rules stay one set.

## Consequences

- The API server of the cluster carries the scrape traffic, and the hub forwards it.
- When the API does not answer, all metrics of that cluster stop, also when its deployments serve.
- `pods/proxy` lets the account send a GET to each port of the pods in the scraped namespaces.
- The token does not expire. To revoke it, delete the Secret `prometheus-scrape` there: the next sync makes a new one.
