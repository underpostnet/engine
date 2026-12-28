# ADR 0028 — One deployment lifecycle, declared targets and a target-bound cluster reset

## Status

Accepted for the code on 2026-12-07. The tests read a fake cluster and scratch checkouts. No production host, no
workflow dispatch and no real cluster has run this code: the Kind steps are pending. It replaces decisions 6, 8, 9
and 10 of [ADR 0027](0027-run-facade-cluster-bootstrap-and-generic-targets.md), and its known limitations.
[ADR 0029](0029-exact-deploy-descriptors-for-every-environment-and-scoped-reset.md) replaces its decision 8 and its
known limitations.

## Context

- `dd-core`, `dd-prototype` and `dd-lampp` each held `init.sh` and `sync-deploy.sh`. The generator refused them as
  generic targets, so only `dd-test` was generic.
- The target catalog came from the CD workflow files. A workflow is an integration artifact, not the owner of the
  target list.
- A production `sync` planned and built its descriptor before it took the rollout lock. Two operations could plan
  on the same state.
- The generic `init` deployed with `deploy --image --cmd` and made no descriptor.
- `dd-lampp` declared no image build, so its production sync was refused.
- A cluster reset took the name of the host as its confirmation. A reset also emptied the MongoDB volumes and ran
  `db --import --drop` for each deployment.
- `run.js` held the dispatch logic of `ssh-deploy`. Two rollout services imported the input factories of the CLI.
- A script, a workflow or a service could give `--replicas 1` to a rollout that the operator did not size.

## Decision

1. **A deploy ID is data.** No orchestration module, no script of `deploy/lib` and no façade names a deploy ID. A
   deployment with no product hook gets the generic behavior.
2. **Three sources declare a target.** `engine-private/deploy/dd.routes` names the members of the cluster.
   `engine-private/conf/<deploy-id>/` holds the configuration. The catalog (`loadDeployCatalog`) gives the
   capabilities. A CD workflow is a generated projection: `release --check-workflows` checks it, and no command reads
   a target from it.
3. **Every deployment has an image build.** `capabilities.build.strategy` is `framework-default`, `project-hook` or
   `prebuilt`. The platform runtime gives `framework-default` to a deployment with no product build. `dd-lampp`
   declares a `project-hook` with its own staged Dockerfile.
4. **A generic target owns no script.** `deploy/target.sh <deploy-id> <operation>` is the one host entry point. It
   runs the script of the product when the product owns it, else `deploy/lib/generic/<operation>.sh`. `dd-core`,
   `dd-prototype`, `dd-test` and `dd-lampp` have no directory under `deploy/`.
5. **`init` is a sync that starts from `uninitialized`.** `run sync --init` runs the stages of a sync. A production
   `init` makes its descriptor as a sync does, and takes the pod count of the rollout profile.
6. **The lock comes first.** A rollout takes the lock of its target, then reads the state, plans, makes the
   descriptor and builds. It reads the state again before `configure`: a target that changed is refused, and nothing
   is applied. A refusal before a change ends the record as `failed-before-change`.
7. **A pod count has a source.** The order is `--replicas`, the deployment descriptor, the rollout profile, then the
   colour that serves (a later deployment only). With no source, the operation is refused. The record names the
   source. No script, workflow or service holds a literal count.
8. **A production `deploy` restarts a verified deployment.** `run deploy` refuses a colour with no Deployment and a
   colour whose deployment is not `verified`. It takes no `--deployment`: `sync --deployment <id>` deploys a named
   one.
9. **A bootstrap is not destructive, and a reset runs no data operation.** `--reset` adds one stage, which removes
   the cluster runtime. No stage drops, imports or restores a database. A production bootstrap makes each first
   deployment through the sync use case (`init`), with the lock and the record of that target.
10. **The confirmation of a reset names the cluster and the plan.** The token is a digest of the host, the
    environment, the runtime, the context, the API server, the UID of `kube-system`, the namespaces and the plan.
    `--reset --dry-run` prints it with what the reset removes and keeps. A production reset also needs
    `--allow-production-reset`. The coordinator reads the cluster again at the `reset` stage.
11. **A resume proves its target and its source.** `--resume` needs the same plan digest, the same revision and
    change digest of the engine checkout and of the private configuration, the same catalog digest, and the same
    context, API server and cluster fingerprint. A reset that ended never runs again.
12. **The CLI is the outer layer.** `server/rollout/runner-input.js` owns the runner contracts.
    `server/release/deployment-dispatch.js` owns the dispatch of `ssh-deploy`. No module of `server/rollout`,
    `server/cluster` or `server/release` imports `src/cli`, and no stage runs a runner as a command.

## Alternatives considered

- **A wrapper directory for each generic target.** Five files for each deploy ID that differ in one word. Rejected:
  the deploy ID is an argument of one entry point.
- **The workflows as the target catalog.** Rejected: a workflow that is absent or old would remove a target.
- **A descriptor for non-production rollouts.** A development rollout builds no staged image and pins no source.
  Rejected for this change: see the known limitations.
- **A reset that also restores each database.** One flag would remove a cluster and replace its data. Rejected: a
  data operation is a separate command with its own target.
- **The name of the host as the reset token.** Rejected: a host name does not name the cluster or its plan.
- **A production `deploy` that makes a deployment when none exists.** Rejected: two commands would then plan a
  deployment. `sync` is the one path that makes a descriptor.

## Consequences

- A host needs the new source before the first dispatch of a regenerated workflow: the job runs `deploy/target.sh`.
- `release --generic-target <deploy-id>` writes one file, the CD workflow. It reports `create`, `update` or
  `unchanged`, and the same command twice changes nothing.
- `run cluster --reset --confirm-reset <hostname>` is refused. The operator reads the token from the dry run.
- A production bootstrap deploys no instance. An instance deploys from the deployment of its release.
- `run deploy --deployment <id>` is refused with the name of the command that replaces it.
- The product checkouts carry `deploy/lib` and `deploy/<project>` as a projection.
  `test/cyberia/unit/checkout-projection.test.js` compares them with the source.

## Known limitations

- Only a production rollout makes a descriptor. A rollout of another environment has the lock, the record and the
  state policy, and no descriptor.
- A Kind reset removes every Kind cluster of the host.
- The staged image of `dd-lampp` was not built in the tests: they check its Dockerfile and its catalog only.
- `server/ops/traffic-report.js` imports one function of `cli/namespace.js`.

## Verification

- `test/underpost/audit/orchestrator-boundary.test.js`: the façade, the layer direction, no deploy ID literal and no
  literal pod count.
- `test/underpost/audit/generic-targets.test.js` and `test/underpost/unit/generic-target.test.js`: the declared
  targets, the image build of each deployment, the template output and the workflow check.
- `test/underpost/unit/deploy-sync-release.test.js` and `workload-operations.test.js`: the lock order, `init`, the
  pod count sources and the production `deploy`.
- `test/underpost/unit/cluster-bootstrap.test.js`: no data operation, the reset token, the production override, the
  first deployment through the sync use case, and the refusals of a resume.
- `test/underpost/audit/runner-callers.test.js` and `test/underpost/unit/run-callback.test.js`: each caller names a
  runner and options its contract takes; each runner refuses input outside its contract before any command.
- Pending: the bootstrap and lifecycle steps of
  [Verify on a disposable cluster](../../nexodev/how-to/verify-on-a-disposable-cluster.md#bootstrap-and-lifecycle-steps).
  They need a session that reaches the Docker daemon as root.
