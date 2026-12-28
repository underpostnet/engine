# Private release contract

A private release builds the images of one deployment from private sources, sends them to its nodes by digest and
deploys them as one release group. The platform owns the stages. The runtime of the deployment and its product
catalog, when it has one, declare what the stages build and run. No stage has a condition on a deploy id.
[ADR 0049](../../underpost/adr/0049-a-release-group-carries-the-components-of-its-release.md),
[ADR 0050](../../underpost/adr/0050-a-private-release-plan-checks-the-runtime-it-starts.md) and
[ADR 0051](../../underpost/adr/0051-a-release-plan-owns-the-host-dependencies-of-its-product.md) record the decisions.

## Resolution

`loadDeployCatalog(deployId)` of `packages/underpost-runtime/src/catalog.js` is the one resolver:

| The deploy                                                     | Its catalog                                                                         |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| has no product catalog `src/projects/<name>/catalog-<name>.js` | the catalog of its platform runtime                                                 |
| has a product catalog that names no runtime                    | the platform runtime `express`, then the product entries                            |
| has a product catalog that names a runtime                     | the product entries, with the build and rollout capabilities of the Express catalog |

`PLATFORM_RUNTIMES` of the same file is the one table of platform runtimes:

| Runtime    | Catalog                                    | Module                           |
| ---------- | ------------------------------------------ | -------------------------------- |
| `express`  | `src/runtime/express/catalog-express.js`   | `src/runtime/express/express.js` |
| `core-job` | `src/runtime/core-job/catalog-core-job.js` | —                                |

A deploy with no product catalog runs the runtime whose `deployList` file names it, else `express`. `dd-core` runs
`express` with no product catalog. `dd-cyberia` runs `express` with the Cyberia catalog.

## Runtime contract

A runtime catalog declares what every deploy of the runtime has:

| Entry                                  | Use in a release                                                                                                                                                                          |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `capabilities.build`                   | the engine image: `image`, `dockerfile`, `sources`, `resources`, `endpoints`; `client` when the image holds the built client; `routes` when it holds and serves the content of each route |
| `artifacts.files`                      | each pinned download of the build, with its URL and SHA-256; the Dockerfile refuses another archive                                                                                       |
| `capabilities.rollout`                 | the replica baseline of the rollout                                                                                                                                                       |
| `capabilities.releaseGroup.components` | the step components of the group beside the images; `express` declares none                                                                                                               |
| `capabilities.environment`             | the keys the workload environment keeps                                                                                                                                                   |

A product capability replaces the capability of that name. A pinned download of the runtime stays unless the product
pins its own.

## Product contract

A product catalog adds what one product owns:

- `capabilities.releaseGroup.components`: Cyberia declares `data` and `content`.
- `capabilities.hostOperations`: the product commands that a deploy runs on the control host, outside an image and a
  Release Job. Cyberia declares `validate-domains`. See [Execution contexts](#execution-contexts).
- `conf.instances.json` of the deploy: each instance family with a repository is an image component (`server`,
  `client`).
- A product script `deploy/<deploy-id>/<operation>.sh`. `deploy/target.sh <deploy-id> <operation>` runs it when it
  exists, else `deploy/lib/generic/<operation>.sh`. The operations are `deploy`, `init`, `package`, `release-group`,
  `state` and `sync-deploy`.

A deploy whose catalog declares no `releaseGroup` runs no private release: the plan refuses it.

## Execution contexts

A host operation of a product needs the packages of that product. The Core CLI holds none of them, so the plan gives
the release an execution context: the product source, its locked packages and a pinned toolchain in the directory of the
release. `releaseContextsFactory` derives it from the plan inputs. A plan has a context only when the catalog declares a
host operation of a component that the release carries: `dd-core` has none, `dd-cyberia` has `dd-cyberia-host`.

An entry of `capabilities.hostOperations`:

| Field       | Holds                                                                                           |
| ----------- | ----------------------------------------------------------------------------------------------- |
| `command`   | the words after the product CLI; the command must be `product.local` in `capabilities.commands` |
| `component` | the release component that the operation belongs to                                             |
| `values`    | the environment keys whose values the operation reads                                           |
| `presence`  | the secret keys the operation only checks: it receives `set`, never the value                   |

`executionContexts` of the plan, and so its digest and its approval, bind the context: the source and configuration
commits, the manifest and lockfile digests, the Node and npm versions, the dependency policy, the control node, the
limits and the operations. The manifest and the lockfile are the ones at the root of the workload source, which
`node bin/build <id> --source-sync` writes. The configuration repository holds no lockfile.

`prepare-context` installs each context after `acquire`:

1. It fills a staging directory from the acquired sources and checks both digests. Environment files stay out.
2. It runs `npm ci` with no install script in a transient unit with a dynamic user, no capability, no home directory, no
   host path with a key, a kubeconfig or a container socket, and limits of memory, CPU, tasks and time. The one way out
   is the egress proxy with the dependency policy of the plan.
3. It checks each installed package against the lockfile and starts the product CLI once with no network.
4. It writes `receipt.json` and activates the context by rename.

A failed install leaves no context: only `contexts/<context id>.failed.log` stays. The stage then stops with the
context, the node, the npm error and the hosts that the policy refused. No other release changes. A plan with no context
installs nothing in this stage.

`private-release host-operation <release id> --host-operation <name>` runs one operation of the plan. It checks the
receipt, the tree and the runtime again, then runs the command in the same kind of unit, read-only and with no network.
`prune` removes the tree and the runtime of a context with the other artifacts of its release; the receipt stays.

## Release group

The group of a release carries the component of each image of the release and the step components of its catalog
(`releaseScopeOf`). A step outside the scope does not exist in the group.

| Component | Steps                                                                                                   |
| --------- | ------------------------------------------------------------------------------------------------------- |
| `engine`  | `resolved`, `built`, `distributed`, `configured`, `candidate-ready` (promotion), `verified`             |
| `data`    | `runtime-indexes`: a Release Job; irreversible                                                          |
| `content` | `candidate`: a Release Job; `promoted` (promotion)                                                      |
| `server`  | `resolved`, `built`, `distributed`, `configured`, `candidate-ready`, `promoted` (promotion), `verified` |
| `client`  | `resolved`, `built`, `distributed`, `configured`, `candidate-ready`, `promoted` (promotion), `verified` |

`deploy/lib/generic/release-group.sh` runs the engine steps. The rollout checks each pod and the routed colour. Then
each public route of `conf.server.json` must answer. A failure after the traffic switch routes back to the colour that
served.

A deploy takes a restore point with `--restore-point` and `--restore-point-verified-by`. Only a group with an
irreversible step needs one. The group records it: no deploy, rollback or recovery restores a backup.

## Nodes

`plan` takes one option for each role of a node, and the signed plan keeps the result:

| Role                        | Option            | Field of the plan      | Default                                 |
| --------------------------- | ----------------- | ---------------------- | --------------------------------------- |
| Control: plan, sign, deploy | `--node`          | `controlHost`          | This host                               |
| Build: dependencies, images | `--build-node`    | `buildNode.selected`   | None: name a node, or `auto`            |
| Workload: pods and volumes  | `--workload-node` | `target.workloadNodes` | Every node of the `workloads` placement |

A workload node must be a node of the `workloads` placement in `engine-private/deploy/conf.cluster.json`. The images go
to `target.nodes`: the workload nodes, and the nodes of the `releases` placement when the group carries a component of a
Release Job (`data` or `content`). To change a node, make a new plan.

## Checks

| Stage                            | Refuses                                                                                                                                                                                                                                                                                                 |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plan`                           | a workload node outside the placement; `engine-private` of the control host not at the planned commit; a consumer of the workload environment with no sealed Secret at that commit or with unclassified keys; a database, Valkey or mailer block that lacks a field or reads a key with no sealed value |
| every stage                      | a plan that is not `--expect-plan`; a node that runs another operation catalog                                                                                                                                                                                                                          |
| `prepare-context`                | another toolchain than the plan; less free disk than the context needs; a package that differs from the lockfile; a product CLI that does not start                                                                                                                                                     |
| `verify`                         | a checkout not at the planned commit; an execution context that is not prepared or changed; a missing transfer                                                                                                                                                                                          |
| `deployment group-restore-point` | a backup that is not of the deploy, not available or not verified                                                                                                                                                                                                                                       |
| `run deploy-state --init`        | a deploy that routes a deployment: `--init` starts a first deployment only                                                                                                                                                                                                                              |

## Roles

| Principal                                                                  | Role                          | Scope                                                                                                 |
| -------------------------------------------------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------- |
| the human operator                                                         | `private-release-approver`    | `deployIds`                                                                                           |
| `service:private-release-runner`                                           | `private-release-operator`    | `deployIds`                                                                                           |
| `service:fleet-sync`, root of the control node                             | `private-release-deployer`    | `deployIds`, `environments=production`, `nodeIds`, and `instanceIds` only for a deploy with instances |
| `service:release-importer`, each workload node other than the control node | `private-release-importer`    | `deployIds`, `nodeIds`                                                                                |
| `service:release-build-agent`, a separate build node only                  | `private-release-build-agent` | `deployIds`, `nodeIds`                                                                                |

A service principal cannot hold `private-release-approver`. The deployer runs the commands of the release scripts and
no command that plans, approves or builds a release. The control node imports its own images with no connection.
