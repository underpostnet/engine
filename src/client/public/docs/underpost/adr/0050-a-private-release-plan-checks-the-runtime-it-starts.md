# ADR 0050 — A private release plan checks the runtime it starts

## Status

Accepted for the code on 2026-12-22. No node has planned a release with these checks yet. It amends the plan of
[ADR 0030](0030-private-release-manifest-and-control-plane-source.md) and the restore point of
[ADR 0048](0048-a-private-release-stage-runs-as-a-supervised-operation.md).

## Context

- The operator typed the nodes of a release. The plan refused a list without the nodes of the Release Jobs, so the
  list of `dd-cyberia` was the only one that worked. A deploy without Release Jobs had to copy it.
- The plan did not check the production runtime of the release. A missing sealed Secret, a stale `engine-private`
  checkout or a database key with no value stopped the deploy after the build, which takes about 30 minutes.
- A release group recorded any name as its restore point. Nothing checked that the backup existed, belonged to the
  deploy or passed its verification.

## Decision

1. **The plan names the workload nodes.** `plan --workload-node <nodes>` chooses them among the nodes of the
   `workloads` placement; without it, the plan takes every one. The signed plan keeps them as `target.workloadNodes`,
   and it is their only source: the deployment, its pods and its volumes read them there. `target.nodes` lists each
   node that takes the images: the workload nodes, and the nodes of the `releases` placement when the release group
   runs a Release Job (`RELEASE_JOB_COMPONENTS` of `release-group.js`). The workstation computes both again with
   `releaseNodesFactory` before it signs.
2. **The plan runs a preflight.** Before it writes the plan, the control host refuses the release when:
   - its `engine-private` checkout is not the planned commit and tree;
   - a consumer of the workload environment cannot be sealed, or has no sealed Secret at that commit;
   - a database, Valkey or mailer block of the planned `conf.server.json` lacks a field it connects with, or reads a
     key that has no value in the sealed workload environment;
   - the policy gives no grant for the deploy to the deployer of the control node, or to the importer of a node that
     takes the images.

   The checks reuse the seal plan of `secret setup` (`workloadSealPlan`), the checkout check of the deploy
   (`checkoutProblems`) and the grant rule of the authorization (`bindingGrantReasons`). They print names only, never
   values.

3. **A restore point is a verified backup of the deploy.** `deployment group-restore-point` records a backup only when
   it is a backup of the deploy of the group, is available and passed its last verification
   (`Underpost.db.restorePointOf`). A group needs one only before a step that cannot be undone (`irreversible` of
   `RELEASE_STEPS`): `dd-cyberia` runs `data.runtime-indexes`, `dd-core` has no such step. The record is evidence for
   the operator: no deploy, rollback or recovery reads a backup.
4. **The rollout checks the deployment, the group checks the routes.** `run sync` compares each pod with the
   deployment before the promotion and reads the routed colour after it. The Express baseline then requests each public
   route. It reads `run deploy-state` only before its own deployment exists: an open deployment, its own included,
   makes the target read `transitioning`.

## Alternatives considered

- **A node list per deploy in its catalog.** It gives a second source beside the placement.
- **A separate preflight command.** The operator could skip it. The plan is the step that every release runs.
- **A restore point for every release.** It stops a release that changes no data, and it adds no safety: a rollback
  moves the traffic and never the data.

## Consequences

- A runbook gives no node list. The same plan command works for `dd-core` and `dd-cyberia`.
- A release that cannot start stops at the plan, before any build or transfer.
- An operator can name the backup that `db <deploy-id> --kubeadm --list --restore-point --field id` prints. Several
  releases can name the same backup. To restore it is a separate operation, `db --import`, that asks for a confirmation.

## Verification

- `test/underpost/unit/express-release-group.test.js`: the nodes of `dd-core` and `dd-cyberia`, the refusal of another
  list, the runtime dependency check, and one deploy state check, before the deployment of the run.
- `test/underpost/unit/express-release-roles.test.js`: the deployer runs every command of the generic script inside a
  scope with no instance; a human approver approves and deploys nothing.
- `test/underpost/unit/backup-engine.test.js`: a restore point is an available backup of the deploy that passed its
  last verification; the restore drill reaches its own scratch `mongod` only.
- `test/underpost/integration/security/private-release.test.js`: the plan reads the server configuration of the
  planned commit.
