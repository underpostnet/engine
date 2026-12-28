# ADR 0027 — The run façade, the cluster bootstrap and generic deployment targets

## Status

Accepted for the code on 2026-12-07. The tests read a fake cluster and scratch checkouts. No production host, no
workflow dispatch and no real rollout has run this code. It extends
[ADR 0026](0026-deployment-runner-contracts-and-rollout-services.md) and the `run` part of
[ADR 0014](0014-operational-cli-domains.md).

Amended on 2026-12-07 by [ADR 0028](0028-deployment-lifecycle-and-bootstrap-finalization.md). It replaces decisions 6,
8, 9 and 10, the consequences for `dd-test` and `dd-lampp`, and the known limitations.

## Context

- `packages/underpost-cli/src/cli/run.js` held 62 runners in 3845 lines: deployment use cases, host administration,
  network reads, Git wrappers, developer tools and laboratory experiments.
- One table of defaults (`DEFAULT_OPTION`) reached every runner. The callback gave `--replicas 1` to each runner
  without an input contract.
- Runners called other runners through the registry (`RUNNERS[...]`, `CALL`), and services ran `node bin run <runner>`
  as a shell command.
- `run cluster` started with `cluster --reset`, then reset the MongoDB volumes and ran `db --import --drop` for each
  deployment. A bring-up removed the cluster and its data without a request from the operator.
- `run cluster` selected MariaDB with `--runtime-image lampp`: a product name in Core.
- A production `sync` was refused without `--deployment <id>`. An operator had to make a descriptor by hand for each
  deploy ID before the default workflow could run.
- Each generic target (`dd-core`, `dd-lampp`, `dd-prototype`, `dd-test`) carried its own copy of the CD workflow and
  of five host scripts.

## Decision

1. **`run` is a façade of 15 runners.** Lifecycle: `deploy-state`, `sync`, `deploy`, `promote`, `instance`,
   `instance-promote`, `stop`, `instance-build-manifest`, `template-deploy`, `ssh-deploy`, `pull`. Cluster: `cluster`,
   `get-traffic`, `expose`, `deploy-job`. A runner parses its input, calls one service and prints the result.
2. **Each runner has an input contract.** A contract may give a type to the positional path (`stop`, `pull`,
   `get-traffic`, `expose`, `deploy-job`); every other runner refuses a path. No shared default exists: `run.js` has
   no `DEFAULT_OPTION`, and a runner receives only the options the operator gave. A count belongs to the operation
   that uses it.
3. **No call goes through the registry.** A service calls a service by its function. `run.js` exports no `CALL`.
4. **Each operation has one owner.** The services are `server/cluster/bootstrap.js`,
   `server/rollout/{redeploy,workload-stop,instance-manifest}.js`, `server/release/template-deploy.js`,
   `server/ops/{cluster-job,port-forward,port-listeners,shared-directory,playwright-run}.js`,
   `server/network/gateway-status.js` and `server/git/source-pair.js`. A runner that was a wrapper of another command
   is removed, and its callers use that command.
5. **The cluster bootstrap is a plan, stages and a coordinator.** `clusterBootstrapPlanFactory` is pure: it gives the
   ordered stages from the environment, the deploy list and the catalogs. `bootstrapCluster` runs the plan as one
   operation under a host lock and records each stage. `--resume <operation-id>` skips the stages that ended; a plan
   with another digest is refused. `--dry-run` prints the plan.
6. **A reset is a request, never a default.** A plan has a destructive stage only with `--reset`: the reset of the
   host cluster, the MongoDB start with empty volumes, and the restore of each database. A reset runs only with
   `--confirm-reset <hostname>` of this host. `--reset --dry-run` prints the destructive plan.
7. **The catalog declares the datastores.** `capabilities.datastores` names the datastores a deploy needs besides
   MongoDB and Valkey. `run cluster` takes no `--runtime-image`.
8. **A production sync makes its own descriptor.** With no `--deployment`, `sync` plans a deployment from the catalog
   (`capabilities.build`), resolves it, builds the staged image, configures it, then rolls it out. The platform Express
   runtime declares the build of every deploy with no product build. `--deployment <id>` runs an existing descriptor.
   The state guard is unchanged: `sync` refuses a target that is not `initialized`.
9. **One template gives each generic target.** `deploy/lib/generic/` holds the CD workflow template and the script of
   each operation. `deploy/<deploy-id>/<operation>.sh` is a wrapper that names its directory as the deploy ID.
   `release --generic-target <deploy-id>` writes the workflow and the wrappers of a new target; it never replaces a
   file.
10. **The catalog owns the exception.** A CD workflow equals the template output, or the product catalog of its deploy
    declares it (`capabilities.cdWorkflow`). `release --check-workflows` and
    `test/underpost/audit/generic-targets.test.js` refuse any other workflow.
11. **Root commands go through the privilege boundary.** The moved operations embed no `sudo`: they pass a reason
    to the `privileged` option of the process executors.

### Commands that replace a runner

| Runner                               | Command                                                           |
| ------------------------------------ | ----------------------------------------------------------------- |
| `dev`                                | `sandbox dev` (each value is a flag)                              |
| `gateway-status`                     | `ingress gateway`                                                 |
| `net-tables`                         | `ip --tables`                                                     |
| `ingress-refresh`                    | `ingress refresh --apply`                                         |
| `etc-hosts`                          | `ingress hosts --apply`                                           |
| `restore-mongo`                      | `db --init-replica-set`                                           |
| `kubeadm-wireguard`                  | `cluster --calico-node-internal-ip`                               |
| `build-cluster-deployment-manifests` | `release --cluster-manifests`                                     |
| `push-bundle`, `pull-bundle`         | `pwa bundle push`, `pwa bundle pull`                              |
| `verify-bundle`, `prune-bundles`     | `pwa bundle verify`, `pwa bundle prune`                           |
| `shared-dir`, `shared-dir-add-user`  | `permissions share <dir>`, `permissions share <dir> --add-user`   |
| `playwright`                         | `test --playwright <script> --artifact <pod-path>[,<host-path>]`  |
| `clean`                              | `discard <paths> --force --root`; with no `--force` it lists only |
| `docker-image`                       | `github dispatch <repository> docker-image.ci.yml`                |
| `git-conf`                           | `init <path>`                                                     |
| `status`                             | `run get-traffic`, `namespace status`, `cluster --info-capacity`  |
| `service`                            | `cluster --mongo-express`, `cluster --grafana`                    |
| `deploy-test`                        | `deploy/target.sh dd-test sync-deploy`                            |

The host readers (`ps`, `ports`, `disk-usage`, `log`, `pid-info`, `ip-info`) and `ls-deployments` are
removed: the operator runs `ps`, `ss`, `df`, `grep` and `kubectl`. `tf-vae-test`, `tf-gpu-test`, `gpu-env` and
`spark-template` are a [lab note](../lab-notes/retired-run-experiments.md). `dd-container` is removed: it ran
`rm -rf` inside a Kind node with an option as the path.

## Alternatives considered

- **Keep each removed runner as an alias.** The façade would keep 62 names and their defaults. Rejected: a caller
  moves to the owner command once, and the scripts, tests and documents moved in the same change.
- **A plugin registry for runners.** It adds a contract with no owner. Rejected: a runner is a function that calls a
  service.
- **A cluster reset behind a yes/no prompt.** A prompt does not work in a workflow, and `yes` approves it. Rejected:
  the confirmation is the name of the host, so a command copied from another host is refused.
- **A descriptor the operator makes for each deploy ID.** This was the blocker of the generic workflow. Rejected:
  the descriptor is a result of the plan, not an input.
- **The CD workflows as the only target catalog.** A workflow is an integration artifact. Rejected as the only
  source: the workflows are checked against the template and the product catalogs.

## Consequences

- `run cluster --dev`, `--runtime-image` and `--replicas` are refused. Use `--env <environment>`.
- A script that called a removed runner fails with `Runner not found` and exit code 3. The scripts of `deploy/` and
  `packages/underpost-cli/scripts/` call the owner commands.
- `dd-test` needs no file of its own: its directory holds five wrappers.
- `release --build` runs `node bin release --cluster-manifests` as a new process, so it reads the bumped files.
- A deploy whose catalog declares no build (`dd-lampp`) refuses a production sync without `--deployment`.

## Known limitations

- The generic `init` operation deploys with `node bin deploy --image --cmd`. It makes no descriptor.
- The production descriptor steps (`plan`, `resolve`, `build`, `configure`) run before the rollout operation and its
  lock. A step that stops leaves a descriptor in its last state; the next sync plans a new one.
- `dd-core`, `dd-lampp` and `dd-prototype` keep their own `init.sh` and `sync-deploy.sh` for the development pod
  command. `dd-core` builds its documentation in that command; its production descriptor does not.
- `ssh-deploy` keeps its dispatch logic in `run.js`.
- `rollout/deploy-sync.js` and `cluster/bootstrap.js` import the input factories of `cli/runner-input.js`.

## Verification

- `test/underpost/unit/cluster-bootstrap.test.js`: the stage order, no destructive stage without `--reset`, the reset
  gate, and a dry run that runs no command.
- `test/underpost/unit/deploy-sync-release.test.js`: the production sync with no descriptor, its refusals and its dry
  run.
- `test/underpost/unit/generic-target.test.js` and `test/underpost/audit/generic-targets.test.js`: the template, the
  scaffold, the workflow check, and `dd-test` as wrappers only.
- `test/underpost/unit/workload-operations.test.js`, `shared-directory.test.js`, `playwright-run.test.js` and
  `run-callback.test.js`: the moved services and the façade.
- `packages/underpost-runtime/test/catalog.test.js`: the `datastores` and `cdWorkflow` capabilities.
- `test/underpost/audit/runner-callers.test.js`: each script, workflow and product CLI names a registered runner.
- Pending: the bootstrap and lifecycle steps of
  [Verify on a disposable cluster](../../nexodev/how-to/verify-on-a-disposable-cluster.md#bootstrap-and-lifecycle-steps).
  They need a container runtime that the operator starts as root.
