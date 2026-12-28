# ADR 0026 — Deployment runner contracts and rollout services

## Status

Accepted for the code on 2026-12-06. The tests read a fake cluster: no real workflow dispatch, host script or
cluster run has passed yet. It extends the `run` part of [ADR 0014](0014-operational-cli-domains.md).

Amended on 2026-12-07 by [ADR 0027](0027-run-facade-cluster-bootstrap-and-generic-targets.md): every runner has a
contract, a contract may give a type to the positional path, and a production `sync` with no `--deployment` makes its
descriptor.

## Context

- Every runner of `node bin run` received one positional `path` and every option of the command, defaults
  included. `promote`, `instance-promote`, `sync` and `instance` split the path on commas into a deployment, an
  environment, an instance or a replica count. A default of one runner reached another: `--replicas 1` sized a
  rollout the operator did not size.
- Each runner selected the environment in its own way: a path field, `--dev`, or a production default.
- A missing `--traffic` toggled the colour, so the same command twice reversed a promotion. `promote dd` meant
  every routed deployment, and an unknown `sync` deployment became `dd-default`.
- `run.js` held the route, Gateway and recovery logic of the instance promotion inline, and the instance runner
  called the promotion through a comma path it built. An operation that stopped left no record, and nothing kept a
  second operation off a target in transition.

## Decision

1. **One input contract for each deployment runner.**
   `packages/underpost-cli/src/cli/runner-input.js` declares the options of `template-deploy`, `ssh-deploy`,
   `promote`, `instance-promote`, `sync`, `instance` and `deploy-state`, each with its type. A factory parses them
   into one frozen object before any I/O. A runner with a contract takes no positional path and refuses an option
   outside its contract. The command passes only the options the operator gave, never a default of the command.
2. **Explicit targets.** `--env <environment>` selects the environment, and `--dev` is refused. A descriptor
   (`--deployment`) gives the environment, the image and the colours; an `--env` that differs from it is refused.
   `--all` names every routed deployment; no magic identity, prefix or fallback deployment exists. A promotion
   takes `--traffic` or a descriptor: it never selects a colour, so the same command twice routes once.
3. **Values the orchestration computes are context, not options.** The no-backend checkpoint, the colour of each
   instance and the Gateway bootstrap state go to a use case in its context argument. A runner calls another use
   case through its function, never through a command string.
4. **The use cases live in `packages/underpost-cli/src/server/rollout/`.** `traffic-promotion.js`,
   `instance-promotion.js`, `deploy-sync.js` and `instance-rollout.js` own the order of the stages, the
   preconditions, the record and the compensation. Each one builds and checks its whole plan before the first
   change. `scope.js` resolves the deployment and the cluster options. The cluster mechanics stay in the existing
   cluster, deploy, ingress and image domains, which the use cases call.
5. **The runner is thin.** A runner in `run.js` parses its input, calls one use case and prints its result, or one
   JSON document with `--json`.
6. **One state policy.** `rollout/deploy-state.js` names the state of a target (`uninitialized`, `initialized`,
   `transitioning`, `inconsistent`, `unknown`) and the state each operation starts from. The runners and the host
   scripts (`node bin run deploy-state`) use the same policy. `--recover` lets an operation start from
   `inconsistent`.
7. **One record and one lock for each operation.** `rollout/operation.js` writes the plan before the first change
   and each stage as it ends, under the lifecycle store. A host lock for each deployment and environment keeps a
   second mutating operation off the target: it does not wait. An instance operation takes the lock of its parent
   deployment. The kernel frees the lock when its holder ends, so no lock is stale.

## Alternatives considered

- **Replace each `path.split(',')` with flags and keep the logic in `run.js`.** The inputs would be typed, but the
  sequencing, the recovery and the state would stay in the parser, where no test reaches them without the CLI.
- **A schema library for the contracts.** The contracts need cross-field rules (a descriptor or a colour, `--all`
  or one deployment) that the factories state directly. Rejected: one more dependency for less clarity.
- **A wait on the rollout lock.** A queued operation starts from a state its plan did not read. Rejected: a second
  operation is refused and runs again after the first ends.
- **Put the use cases in `deploy.js`.** It owns the workloads and their routes of one deployment
  ([ADR 0014](0014-operational-cli-domains.md)); a promotion across instances and a full synchronization are not
  that lifecycle.

## Consequences

- The deployment workflows and host scripts call the runners with flags. `deploy/lib/host.sh` refuses an operation
  the state does not take before it changes the host.
- An instance rollout deletes and recreates only the colour that takes no traffic: its plan refuses a target colour
  that serves.
- The host instance registry is written after the routes apply.
- A rollout takes an explicit `--replicas`, else the count of the live colour; with neither, it is refused.
  `run cluster` gives its own count (default 1) to the instance rollouts of a bootstrap.
- A production `sync` and a production instance rollout run from a descriptor. A production target with no
  descriptor is refused.

## Known limitations

- `--json` of a run that changes the cluster shares stdout with the output of the commands it runs.
- A rollback of the first descriptor deployment of a target has no previous deployment, so it is refused when a
  route must change.

## Verification

- `test/underpost/unit/runner-input.test.js`, `deploy-state.test.js`, `rollout-operation.test.js` and
  `rollout-services.test.js` read the contracts, the state policy, the record, the lock and the use cases against a
  fake cluster.
- Pending: a disposable cluster runs `sync`, `promote` with `--rollback` and `--recover`, `instance` and
  `instance-promote` against real controllers, before a production run.
