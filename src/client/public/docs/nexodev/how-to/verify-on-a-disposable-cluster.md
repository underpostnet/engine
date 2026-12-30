# Verify on a disposable cluster

Unit and harness tests prove the planning rules of the target, the migration, the
routing and the TLS lifecycle. They read a fake cluster. This procedure gives the evidence that
[ADR 0011](../../underpost/adr/0011-cluster-topology-and-node-group-scheduling.md),
[ADR 0012](../../underpost/adr/0012-resource-migration-and-recreation.md),
[ADR 0014](../../underpost/adr/0014-operational-cli-domains.md),
[ADR 0015](../../underpost/adr/0015-tls-lifecycle-and-the-acme-issuer.md),
[ADR 0027](../../underpost/adr/0027-run-facade-cluster-bootstrap-and-generic-targets.md),
[ADR 0028](../../underpost/adr/0028-deployment-lifecycle-and-bootstrap-finalization.md) and
[ADR 0029](../../underpost/adr/0029-exact-deploy-descriptors-for-every-environment-and-scoped-reset.md) list as
pending. Until a
step passes, its capability stays unverified.

## Rules

- Use a cluster you create for the test and delete after it. Never use production or a cluster that
  holds data you keep.
- Use the `test` environment of a scratch `engine-private/deploy/conf.cluster.json`. Name the context of
  the disposable cluster there, and declare its identity:

  ```bash
  node bin namespace target --env test --context <disposable-context>
  ```

  Copy the printed `cluster` value into `environments.test.cluster`. Every change then refuses another
  cluster.

- Use the distribution, the storage provisioner, the Gateway controller and the cert-manager release of
  production: kubeadm for production evidence, kind only for a first pass.
- Keep the output of each step: the commands, the `--json` reports and the `kubectl` state.

## Infrastructure

| Need                              | For                    |
| --------------------------------- | ---------------------- |
| One node                          | Steps 1, 3, 5, 6       |
| Two nodes, each with a host path  | Steps 2, 3, 4, 7       |
| Contour and Envoy Gateway         | Steps 6 and 7          |
| The shared edge on one node       | Step 7                 |
| A public host name and DNS        | The ACME staging steps |
| Port 80 and 443 from the internet | The ACME staging steps |

## Cluster steps

| Step | Do                                                                                                             | Passes when                                                                                                       |
| ---- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| 1    | Install MongoDB and one workload on one node; `namespace audit`                                                | No error finding; `namespace target` says `verified`                                                              |
| 2    | Two node groups; deploy a workload on two nodes and a datastore on one                                         | Each pod runs on its group; the datastore refuses a group of two nodes                                            |
| 3    | For MongoDB, MariaDB, Valkey and IPFS: write test data and its checksum; capture, plan, migrate with `--apply` | The plan names the lifecycle and each data outcome; the data after the run matches them; no source object remains |
| 4    | Start a long backup Job and a DNS Job, then migrate MongoDB                                                    | The backup Job blocks the unit, the DNS Job does not; no CronJob changes its `suspend`                            |
| 5    | Deploy one host with `gateway-api`, then with `contour`                                                        | Each provider serves the host; `ingress audit` shows no error                                                     |
| 6    | Change `routing.provider` of a deployed host; deploy; `ingress reconcile --apply`                              | The old route stays until the new one serves; the edge moves the host then; no 404 during the move                |
| 7    | `ingress refresh --apply`, then again with `--ingress-node <other node>`                                       | The status documents, host files and host table reach the node before traffic moves; every host answers           |

Interrupt step 3 once after its `delete` operation (stop the CLI). A second plan from another host is then
refused while the Lease `kube-system/underpost-namespace-migration` is held, and `namespace migrate --resume`
of the first plan on the first host continues it: nothing is deleted twice, and the Lease is gone when it
ends.

## Bootstrap and lifecycle steps

These steps verify the `run` runners, the cluster bootstrap and the deployment lifecycle on a real cluster. They
need a session that reaches the Docker daemon, as root. Until they pass, the capability stays unverified.

Record the Kind clusters and the contexts that exist before the test. Then create a Kind cluster with a name of its
own and a kubeconfig of its own, so no other context is in reach:

```bash
kind get clusters > "$HOME/kind-clusters.before"
kubectl config get-contexts -o name > "$HOME/kube-contexts.before"
export KIND_CLUSTER_NAME="underpost-e2e-$(date +%Y%m%d%H%M%S)"
export KUBECONFIG="$(mktemp -d)/kubeconfig"
kind create cluster --name "$KIND_CLUSTER_NAME" --kubeconfig "$KUBECONFIG"
kubectl config current-context        # kind-$KIND_CLUSTER_NAME
kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}'
kubectl get namespace kube-system -o jsonpath='{.metadata.uid}'
node bin namespace target --env test --context "kind-$KIND_CLUSTER_NAME"
```

Write the printed `cluster` value into `environments.test.cluster` of the scratch configuration. Before each step
that changes the cluster, run `kubectl config current-context` and `node bin namespace target --env test`: the
context is `kind-$KIND_CLUSTER_NAME` and the target is `verified`. Use no production secret and no host volume that
holds data you keep. Keep `KUBECONFIG` set to the scratch file in every shell of the test.

| Step | Do                                                                                                                            | Passes when                                                                                                                |
| ---- | ----------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| 1    | `run cluster --env test --deploy-id dd-test --kind --dry-run`                                                                 | It prints the target and the stages, marks none `(DESTRUCTIVE)`, and `kubectl get ns` shows no new namespace               |
| 2    | `run cluster --env test --deploy-id dd-test --kind --reset`, then with `--dry-run`, then with `--confirm-reset "$(hostname)"` | The first and the third are refused with exit code 3; the dry run names the one cluster `$KIND_CLUSTER_NAME` and a token   |
| 3    | `run cluster --env test --deploy-id dd-test --kind`; stop the CLI during the `valkey` stage                                   | The operation record holds the cluster identity, the source snapshot and the stages that ended                             |
| 4    | `run cluster --env test --deploy-id dd-test --kind --resume <operation-id>`                                                   | The record skips each ended stage; `dd-test` serves; its ephemeral descriptor is `verified`                                |
| 5    | `run sync --deploy-id dd-test --env test --kind --dry-run`, then without it                                                   | The dry run says `snapshotNotReserved`; the run makes a new ephemeral descriptor and moves the traffic to the other colour |
| 6    | `run deploy --deployment <id> --kind --dry-run`, `run deploy --deployment <id> --kind`, then with `--restart`                 | The dry run and the run change nothing (`already-reconciled`); the restart restarts only that colour; no route changes     |
| 7    | `run deploy-job --pod-name probe --image-name busybox --args "echo ok" --dry-run`, then without it                            | The printed manifest holds `<redacted>` for each value; the Pod reaches its status                                         |
| 8    | `run stop --deploy-id dd-test --env test --traffic <idle colour> --dry-run`, then without it                                  | The dry run names the Deployment; the run removes only that Deployment and its Service, under the rollout lock             |
| 9    | The production lifecycle below                                                                                                | Each line of it passes                                                                                                     |

Step 2 never runs its reset on a cluster that holds data you keep. The reset deletes only the cluster of the
current context, and only when that context is `kind-<name>` and reaches the API server Kind gives for it.

Step 9 runs the immutable descriptor lifecycle. Point `environments.production` of the scratch configuration at
this cluster. The step builds an image and needs the staged CLI package of the private channel on the node. Run it
for `dd-test` (a generic target with no product hook) and for one target with a product hook.

| Do                                                                         | Passes when                                                                                              |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `run deploy-state --deploy-id dd-test --env production --kind --init`      | The state is `uninitialized` and the operation is permitted                                              |
| `run sync --init --deploy-id dd-test --env production --kind`              | The record holds `plan`, `resolve`, `build` and `configure` under the lock; the descriptor is `verified` |
| `run sync --init --deploy-id dd-test --env production --kind` again        | It is refused with exit code 3: the target routes a colour                                               |
| `run sync --deploy-id dd-test --env production --kind`                     | A new descriptor deploys the other colour with the pods of the first one; the traffic moves to it        |
| `run deploy --deployment <first id> --kind --restart`                      | It restarts the idle colour of the first deployment and changes no route                                 |
| `run promote --deployment <second id> --rollback --kind`                   | The traffic returns to the colour of the first deployment                                                |
| Start a second `run sync` while the first one runs                         | The second is refused: the target holds a lock; a sync of another target starts                          |
| `run sync`; stop the CLI during `candidate-apply`; then `run deploy-state` | The record has no end; the state is `inconsistent`; only an operation with `--recover` starts            |
| `run sync --recover --deploy-id dd-test --env production --kind`           | The sync ends `succeeded` and closes the stopped record; the state is `initialized`                      |

Keep the evidence: the output of each step, `kubectl get all,httproute,httpproxy -A -o wide`, `kubectl get events -A`,
the operation records and descriptors of the state root, and the cluster identity of the first step.

At the end, delete only this cluster, through its own kubeconfig, and prove that every other cluster and context
is as before:

```bash
kind delete cluster --name "$KIND_CLUSTER_NAME" --kubeconfig "$KUBECONFIG"
kind get clusters | diff "$HOME/kind-clusters.before" -
unset KUBECONFIG
kubectl config get-contexts -o name | diff "$HOME/kube-contexts.before" -
```

## Data steps

Verify a change of the data plane on a copy of production in the development sandbox
([Replicate production data](run-a-development-sandbox.md#replicate-production-data)):

| Step | Do                                                                                     | Passes when                                                                        |
| ---- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| 1    | `db --inspect --backup <id>`, then `db --import --dev --backup <id> --drop`            | `db collection inspect --dev` counts the documents `--inspect` printed             |
| 2    | `npm run dev <deploy-id>`; sign in with a production account; open each view with data | The account signs in; each view shows the restored data                            |
| 3    | Run the migration under test, such as `--rename-database` and `content release rebase` | Steps 1 and 2 pass again on the migrated names; the source databases are unchanged |

## ACME staging steps

Give the `test` environment `{"mode": "cert-manager", "issuer": "letsencrypt-staging"}` and a public host
that resolves to the public edge. Then, for each provider:

```bash
node bin tls issuer status --env test
node bin tls reconcile --host <host> --env test --apply
node bin tls audit --host <host> --env test
openssl s_client -connect <host>:443 -servername <host> </dev/null | openssl x509 -noout -subject -issuer -dates
node bin tls renew --host <host> --env test --apply
```

The step passes when the challenge route is accepted, the Certificate is Ready, the Secret holds the host,
the external handshake serves the staging chain for the host, and a renewal replaces the Secret. A
self-signed certificate is no substitute for this step.

## Record the result

Write each step that passed, its date and its cluster fingerprint into the `Verification` section of the
ADR that lists it, and remove it from `Not done`.
