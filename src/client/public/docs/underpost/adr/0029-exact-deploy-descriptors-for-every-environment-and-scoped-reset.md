# ADR 0029 — An exact deploy, a descriptor in every environment, one plan under the lock and a scoped Kind reset

## Status

Accepted for the code on 2026-12-07. The tests read a fake cluster and scratch checkouts. No real cluster, no
workflow dispatch and no production host has run this code: the disposable Kind steps are pending. It replaces
decision 8 and the known limitations of
[ADR 0028](0028-deployment-lifecycle-and-bootstrap-finalization.md).

## Context

- A production `run deploy` restarted the idle colour of whatever deployment had last deployed it, then switched the
  traffic. The command chose the release from the cluster: no input named it.
- Only a production rollout made a descriptor. A development or test rollout had a lock and a record, and nothing
  that named its source, configuration or image.
- `promote`, `instance` and `instance-promote` planned before their lock, then planned again under it and refused a
  difference. Two plans gave no more safety than one plan under the lock.
- A lock had no record of its holder that a stage could check before a change.
- A Kind reset deleted every Kind cluster of the host, removed the kubeconfig directory and pruned the container
  caches. The Kind network recovery deleted every Kind node container.
- `server/ops/traffic-report.js` imported a function of `cli/namespace.js`.
- The LAMPP rollout profile held `image`, which named the image of a development pod with a name that did not say so.

## Decision

1. **`deploy` reconciles one exact, verified deployment.** `run deploy --deployment <id>` takes a `verified`
   descriptor. It builds nothing, pulls no source, makes no descriptor and changes no route. It checks that the
   cluster still holds the image identity and, for an immutable deployment, the ConfigMap and the Secret by UID. A
   colour that runs its deployment stays as it is; `--restart` changes the pod template on purpose and waits for the
   readiness and the pod check. A colour that drifted is applied again from the descriptor. The CD workflow takes the
   id as the `deployment_id` input of the `deploy` operation, and checks it again before the host does.
2. **`sync` and `deploy` stay separate.** `sync` makes a release; `sync --deployment` runs a `configured` descriptor
   only; `deploy` replays a `verified` one; `promote` routes.
3. **Every environment has a descriptor.** One schema (format 2) and one state table. Its `artifactPolicy` is
   `immutable` in production and `ephemeral` in any other environment. An ephemeral descriptor records the commits of
   the engine and of engine-private, a digest of their uncommitted changes (status, path, size and time: no
   content), the catalog digest, the image and the start command of its pods. It moves from `resolved` to
   `configured` with no build; an immutable one cannot. A format 1 descriptor reads as an immutable one.
4. **One plan, under the lock.** Every runner that changes a target takes its lock first, then reads, plans and
   records the plan. A dry run takes no lock and labels its plan `snapshotNotReserved`.
5. **One lock per deployment, with a holder record.** The lock of a deployment serializes its instance families and
   every host route they share. An operation takes its scopes in the order of their names. Each scope has a record
   with a generation, its holder and its release time; a stage refuses a holder that another generation replaced.
   No clock expires a lock: the kernel frees it when its holder ends.
6. **`promote --all` is one transaction for each target.** It runs the targets in the order of their deploy IDs and
   stops at the first one that fails; each target reports its own result.
7. **A bootstrap starts each deployment through `sync --init`, in every environment.** The instances of a
   development deployment start after it, through the instance use case, with their own descriptor.
8. **A Kind reset deletes one proven cluster.** `cluster --reset` deletes the cluster `--kind-cluster` names, `kind`
   by default. It needs the current context `kind-<name>`, the cluster on the host and the API server Kind gives for
   it. It writes into a scratch kubeconfig and prunes nothing. The Kind network recovery removes only the networks no
   container uses.
9. **No server module imports the CLI.** `routingRecordsOf` is in `server/network/routing-records.js`.
10. **The LAMPP rollout profile names `sourceRuntimeImage`.** A rollout profile refuses an unknown key.

## Alternatives considered

- **A `deploy` that syncs the deployment that serves.** Rejected: the command would choose the release from the
  cluster, and two commands would make descriptors.
- **A separate record for development.** Rejected: two state machines for one lifecycle.
- **A digest of the content of engine-private.** Rejected: an unkeyed digest of a secret is not a reference.
- **A lock that expires after a time.** Rejected: a slow holder would lose its lock while it changes the target.

## Consequences

- A CD dispatch of `deploy` names its deployment: `ssh-deploy --deploy-id <id> --deployment <id>`. A workflow
  published before the `deployment_id` input is refused before the dispatch.
- A development rollout writes descriptors in the state root of its host.
- A development bootstrap runs the stages of a sync for each deployment, the timezone and the cron jobs included,
  unless the rollout profile or a flag skips them.
- `deploy/dd-cyberia/deploy.sh` is gone: the Cyberia workflow runs every operation through `deploy/target.sh`.

## Verification

- `test/underpost/unit/workload-operations.test.js`: the exact deploy, its refusals, the restart and the drift, and
  the locked stop.
- `test/underpost/unit/rollout-operation.test.js`: the order of the scopes, the generations and the stale holder.
- `test/underpost/unit/rollout-services.test.js` and `deploy-sync-release.test.js`: the lock before every read, the
  ephemeral descriptor of a sync and of an instance family, the transaction of each promoted target.
- `test/underpost/unit/deployment-descriptor.test.js`: the artifact policy, format 1 and the ephemeral pod check.
- `test/underpost/unit/kind-target.test.js` and `cluster-bootstrap.test.js`: the proof of a Kind reset.
- `test/underpost/audit/orchestrator-boundary.test.js`: no server module imports the CLI.
- Pending: the steps of
  [Verify on a disposable cluster](../../nexodev/how-to/verify-on-a-disposable-cluster.md#bootstrap-and-lifecycle-steps).
