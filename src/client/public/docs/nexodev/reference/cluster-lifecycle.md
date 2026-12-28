# Main Cluster Lifecycle Commands

Minimalist reference for Underpost engine cluster lifecycle commands.

---

## Table of Contents

1. [Deploy ID Convention](#deploy-id-convention)
2. [Deployment Targets and Operations](#deployment-targets-and-operations)
3. [Credential Security](#credential-security)
4. [New](#new)
5. [Env](#env)
6. [Development Server](#development-server)
7. [Template Deploy](#template-deploy)
8. [Node Source Pull](#node-source-pull)
9. [SSH Deploy](#ssh-deploy)
10. [Cluster](#cluster)
11. [Image](#image)
12. [Default Configuration](#default-configuration)
13. [Promote](#promote)
14. [Cron](#cron)
15. [Sync](#sync)
16. [Deploy Job](#deploy-job)
17. [Observability and Events](#observability-and-events)
18. [Baremetal Node Commissioning & Join](#baremetal-node-commissioning--join)

---

## Deploy ID Convention

The project uses two correlated naming patterns for identifying deployments and their associated repositories:

| Pattern       | Format             | Example                                          | Usage                                                                           |
| ------------- | ------------------ | ------------------------------------------------ | ------------------------------------------------------------------------------- |
| **Deploy ID** | `dd-<conf-id>`     | `dd-core`, `dd-cyberia`, `dd-static`             | Configuration directories, `dd.routes`, deploy/sync/promote commands, env files |
| **Repo Name** | `engine-<conf-id>` | `engine-core`, `engine-cyberia`, `engine-static` | GitHub repositories, CI/CD workflow files, the `deploy_conf_id` workflow input  |

The `<conf-id>` suffix (e.g. `core`, `cyberia`, `static`, `test`) is the shared identifier that links both patterns:

- **Deploy ID** `dd-<conf-id>` → config stored at `./engine-private/conf/dd-<conf-id>/`
- **Repo Name** `engine-<conf-id>` → public repo, derived as `engine-${deployId.split('dd-')[1]}`
- **Private Repo** `engine-<conf-id>-config-private` → private configuration repo
- **Conf file** `underpost.config.dd-<conf-id>.js` → deployment configuration module

When a deploy ID is provided without the `dd-` prefix, the engine normalizes it automatically: `my-app` → `dd-my-app`. However, examples in this reference use the full `dd-<conf-id>` format for clarity.

Use `dd-<conf-id>` for all deploy/cluster/configuration commands, `template-deploy --cd` and `ssh-deploy` included. Use `engine-<conf-id>` for repository-level operations (CI/CD workflow files). The deployment runners do not derive one name from the other: see [Deployment Targets and Operations](#deployment-targets-and-operations).

---

## Deployment Targets and Operations

A deployment target is one runtime deployment. Its deploy ID names it (`dd-cyberia`). A repository name and a
configuration id are not targets. A deploy ID is data: no command has a branch for one ID.

Three sources declare a target. No command reads a target from a workflow file.

| Source                             | What it declares                                                        |
| ---------------------------------- | ----------------------------------------------------------------------- |
| `engine-private/deploy/dd.routes`  | The members of the cluster                                              |
| `engine-private/conf/<deploy-id>/` | The configuration of the deployment (`conf.server.json`)                |
| The catalog (`loadDeployCatalog`)  | The capabilities: image build, rollout profile, datastores, CD workflow |

A CD workflow is a generated projection of that declaration. `template-deploy --cd` and `ssh-deploy` resolve
`--deploy-id` in the configuration and the catalog (`packages/underpost-cli/src/server/release/deployment-target.js`),
then check the workflow against the contract of the target. The resolver refuses a deployment the configuration
does not hold, an absent workflow and a workflow that breaks the contract. Each workflow checks its inputs again
before a job reaches the host.

| Deploy ID      | CD workflow               | Lifecycle                                    | Image build                                        |
| -------------- | ------------------------- | -------------------------------------------- | -------------------------------------------------- |
| `dd-core`      | `engine-core.cd.yml`      | generic                                      | `framework-default`                                |
| `dd-prototype` | `engine-prototype.cd.yml` | generic                                      | `framework-default`                                |
| `dd-test`      | `engine-test.cd.yml`      | generic                                      | `framework-default`                                |
| `dd-static`    | `engine-static.cd.yml`    | generic                                      | `project-hook` (`src/projects/static/image`)       |
| `dd-cyberia`   | `engine-cyberia.cd.yml`   | product (`capabilities.cdWorkflow`, scripts) | `project-hook` (staged engine and content sources) |

One operation runs for each request. The flags select it; `--sync` and `--init` cannot be combined. A workflow job
runs `deploy/target.sh <deploy-id> <operation>` on the host.

| Flag     | Operation         | Runner                         | Effect                                                                                                                                                                                                   |
| -------- | ----------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| none     | `deploy`          | `run deploy --deployment <id>` | Reconciles the colour of one verified deployment with its descriptor. It builds nothing, pulls no source, makes no descriptor and changes no route. The dispatch names the deployment (`deployment_id`). |
| `--sync` | `sync-and-deploy` | `run sync`                     | Makes a deployment descriptor, reconciles the host and the configuration, deploys the colour that is not routed, waits until it is ready and promotes it. It refuses a target that routes no colour.     |
| `--init` | `init`            | `run sync --init`              | The first deployment: the same stages as a sync, with the pod count of the rollout profile. It refuses a target that routes a colour, and it resets nothing.                                             |

The operations have distinct meanings:

| Command                                | Makes a descriptor                                        | Builds                   | Applies a workload                        | Changes a route                   |
| -------------------------------------- | --------------------------------------------------------- | ------------------------ | ----------------------------------------- | --------------------------------- |
| `sync`, `sync --init`                  | Yes, under the rollout lock                               | An immutable one         | Yes                                       | After readiness and the pod check |
| `sync --deployment <id>`               | No: it runs a `configured` one                            | No                       | Yes                                       | After readiness and the pod check |
| `deploy --deployment <id>`             | No: it takes a `verified` one                             | No                       | Only when it drifted, or with `--restart` | Never                             |
| `promote --deployment <id>`            | No                                                        | No                       | No                                        | Yes, to its candidate colour      |
| `promote --deployment <id> --rollback` | No                                                        | No                       | No                                        | Yes, to its previous colour       |
| `instance`                             | Yes, outside production; a production family runs its own | As its image source says | Yes                                       | Outside production only           |
| `instance-promote`                     | No                                                        | No                       | No                                        | Yes                               |
| `stop`                                 | No                                                        | No                       | Deletes the selected colours              | Never                             |

**Deploy.** `run deploy --deployment <id> [--restart] [--dry-run]` reads the descriptor first. It refuses a
descriptor that is not `verified`, and names the operation that runs it. It reads the state of the target under the
rollout lock, and checks that the cluster still holds what the descriptor names: the image identity, and the
ConfigMap and the Secret of an immutable deployment, by UID. Then:

- the colour runs the image and the pod count of the descriptor and is ready: nothing changes (`already-reconciled`);
- with `--restart`: `kubectl rollout restart` changes the pod template on purpose, then the readiness and the pod
  check of the descriptor run (`restarted`);
- else the workload of the colour is applied from the descriptor, with every route kept, then the readiness and the
  pod check run (`reconciled`).

`--deploy-id` and `--env` only check that the descriptor is the one the caller means. The runner takes no
`--replicas`, `--image`, `--cmd` or `--traffic`.

**Descriptors.** Every rollout runs from a versioned deployment descriptor (format 2) in
`lifecycle/deployments/<deploy-id>/<env>/` of the state root. One schema and one state table serve every
environment; its artifact policy sets what the record proves:

| Policy      | Environment       | Record                                                                                                                                                                                                                                  |
| ----------- | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `immutable` | production        | Clean committed sources of the private channel, a staged image by OCI digest with its SBOM and provenance, an immutable ConfigMap and Secret                                                                                            |
| `ephemeral` | development, test | The engine and engine-private commits with a digest of their uncommitted changes (status, path, size, time: no content), the catalog digest, the image of the pods and their start command. Its configuration is the host configuration |

An ephemeral descriptor moves from `resolved` to `configured` with no build; an immutable one cannot. Each
descriptor names the operation that made it and the source of its pod count (`rollout.replicasFrom`). A format 1
descriptor reads as an immutable production deployment.

### Generic targets

A generic target has no code and no script of its own. Its only file is its CD workflow.

- `deploy/target.sh <deploy-id> <operation>` is the one entry point of a host operation. It runs
  `deploy/<deploy-id>/<operation>.sh` when the product owns that script, else the generic script.
- `deploy/lib/generic/<operation>.sh` is the generic script of each operation: `deploy`, `init`, `package`, `state`
  and `sync-deploy`. It reads the deploy ID from `DEPLOY_ID`, which `target.sh` gives.
- `deploy/lib/generic/cd-workflow.yml` is the template of the CD workflow.
- `rollout_flags` of `deploy/lib/host.sh` gives `run sync` its flags. It gives no pod count, no image and no pod
  command for a production target: the catalog and the deployment give them. `REPLICAS=<n>` passes `--replicas <n>`.

`dd-core`, `dd-prototype`, `dd-test` and `dd-static` are generic targets. Only a product whose catalog declares
`capabilities.cdWorkflow` owns lifecycle scripts (`deploy/dd-cyberia`). Its workflow runs each operation through
`deploy/target.sh` too, and takes the same inputs.

```bash
node bin release --generic-target dd-shop --dry-run   # the plan: create, update or unchanged
node bin release --generic-target dd-shop             # writes .github/workflows/engine-shop.cd.yml
node bin release --check-workflows                    # refuses a workflow that disagrees with its declaration
```

`--generic-target` writes the template output for the deploy ID. The generator owns the file: the same command
twice changes nothing. It refuses a target whose product owns its workflow or a lifecycle script.
`--check-workflows` refuses a CD workflow that breaks the contract of its deployment, a generic workflow that is
not the template output, a member of the cluster with no workflow and a generic target that owns a lifecycle
script.

The catalog gives each target an image build (`capabilities.build`) and a rollout profile (`capabilities.rollout`):

| Strategy            | Meaning                                                                                   |
| ------------------- | ----------------------------------------------------------------------------------------- |
| `framework-default` | The staged image of the platform runtime. A deployment with no product build gets this.   |
| `project-hook`      | The staged image its product declares: `{ image, dockerfile, sources }`.                  |
| `prebuilt`          | An image by digest: `{ image, digest }`. Nothing is built; each node resolves the digest. |

A production `init` and a production `sync-and-deploy` need no descriptor from the operator: see [Sync](#sync).

### Deployment state

`node bin run deploy-state --deploy-id <id> --env <environment> [--sync|--init] [--recover] [--json]` reads the state
of one target and changes nothing. It exits 3 when the operation does not start from that state. Every runner exits 3
on a refusal and prints its message only; another failure exits 1. The
runners that change a target (`deploy`, `sync`, `promote`, `instance`, `instance-promote`) and the host operations
`init` and `sync-deploy` of `deploy/target.sh` use the same policy before their first change
(`packages/underpost-cli/src/server/rollout/deploy-state.js`).

| State           | What the cluster and the state root show                                                                          | Operations that start                                    |
| --------------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `uninitialized` | No colour is routed and no colour has a Deployment                                                                | `init`                                                   |
| `initialized`   | The routed colour has a Deployment with ready endpoints                                                           | `deploy`, `sync-and-deploy`, `promote`, instance runners |
| `transitioning` | A process holds the rollout lock of the target, or another deployment descriptor of the target is open            | None: wait for its end                                   |
| `inconsistent`  | An operation record has no end, a colour has a Deployment and none is routed, or the routed colour serves nothing | The operation that restores the target, with `--recover` |
| `unknown`       | The cluster gives no answer                                                                                       | None                                                     |

`--recover` lets an operation also start from `inconsistent`. When it succeeds, it closes the records of the
operations that stopped. `init` takes no `--recover`: a target that gives no answer, or whose objects disagree, never
starts a first deployment.

Each operation of a runner takes the rollout lock of its target (`rollout-<deploy-id>-<env>`, no wait) first, then
reads the state, plans and records the plan before its first change. It writes a record under the state root, in
`lifecycle/operations/<deploy-id>/<env>/`: the plan and its digest, the lock it holds, each stage, and the end.

- **One plan, under the lock.** `sync`, `deploy`, `promote`, `instance`, `instance-promote` and `stop --deploy-id`
  read the target only under the lock. A plan made before it is never the authority of a change.
- **Scopes.** The lock of a deployment also serializes its instance families and every host route they share: an
  instance runner takes the lock of its parent deployment. `promote --all` is one transaction for each target, in the
  order of the deploy IDs: it stops at the first target that fails, and each target reports its own result. The
  bootstrap takes `cluster-bootstrap-<env>`, and each first deployment takes the lock of its target.
- **Holder and generation.** A lock is a host lock that the kernel frees when its holder ends: no clock expires it.
  Each scope has a record in `lifecycle/locks/` with its generation, the operation that holds it, its owner and its
  release time. An operation runs no stage once its scope names another generation.
- **Dry run.** `--dry-run` takes no lock and writes no record and no descriptor. Its plan carries `observedAt` and
  `snapshotNotReserved: true`: an execution reads the target again and can find another state.
- `stop <names>` with literal Deployment names names no target: it takes no lock.

| Record state                           | Meaning                                                  |
| -------------------------------------- | -------------------------------------------------------- |
| `planned`                              | No stage that changes the target started                 |
| `running`                              | A stage that changes the target started                  |
| `succeeded`                            | Every stage ended                                        |
| `failed-before-change`                 | It stopped and changed nothing                           |
| `partial`                              | It stopped after a change and restored nothing           |
| `rollback-started`, `rolled-back`      | It restored what it changed                              |
| `rollback-failed`, `recovery-required` | It could not restore the target: an operator examines it |

`succeeded`, `failed-before-change` and `rolled-back` close a record. Every other end keeps the target
`inconsistent` until an operation with `--recover` succeeds.

The stored plan flags of `template-deploy` (`--plan`, `--execute`, `--deploy-plan`) are stages of a release
plan. They select no deployment operation.

The table shows the positional paths that earlier versions took, and the command that replaces each one.

| Earlier command                               | Command                                                                                         |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `template-deploy sync-engine-cyberia`         | `template-deploy --cd --deploy-id dd-cyberia --sync`                                            |
| `template-deploy init-engine-core`            | `template-deploy --cd --deploy-id dd-core --init`                                               |
| `template-deploy sync-engine-cyberia --build` | `template-deploy --cd --deploy-id dd-cyberia --sync --build-bundle`                             |
| `template-deploy --deploy --plan-id <id>`     | `template-deploy --deploy-plan --plan-id <id>`                                                  |
| `ssh-deploy engine-core`                      | `ssh-deploy --deploy-id dd-core --deployment <id>`                                              |
| `ssh-deploy sync-engine-core`                 | `ssh-deploy --deploy-id dd-core --sync`                                                         |
| `ssh-deploy init-engine-core`                 | `ssh-deploy --deploy-id dd-core --init`                                                         |
| `template-deploy --plan --environment <e>`    | `template-deploy --plan --env <e>`                                                              |
| `promote dd-core,production,2`                | `promote --deploy-id dd-core --env production --traffic <colour>`                               |
| `promote dd,production`                       | `promote --all --env production --traffic <colour>`                                             |
| `instance-promote dd-cyberia,mmo-server`      | `instance-promote --deploy-id dd-cyberia --instance-id mmo-server --env <e> --traffic <colour>` |
| `instance dd-cyberia,mmo-server,3`            | `instance --deploy-id dd-cyberia --instance-id mmo-server --env <e> --replicas 3`               |
| `sync --deploy-id dd-core --dev`              | `sync --deploy-id dd-core --env development`                                                    |
| `sync --deploy-id dd-core --build`            | `sync --deploy-id dd-core --env <e> --render-only --replicas <n>`                               |

---

## Credential Security

Configuration files in `./engine-private/conf/dd-<conf-id>/` use `env:` reference pointers for sensitive values instead of plaintext secrets:

```json
{
  "db": {
    "password": "env:MARIADB_PASSWORD"
  }
}
```

Actual secret values are stored in per-deploy `.env.*` files (`./engine-private/conf/dd-<conf-id>/.env.production`, `.env.development`, `.env.test`). At runtime, the engine's `resolveConfSecrets()` function replaces `"env:VAR_NAME"` with the corresponding `process.env.VAR_NAME` value. Generated `underpost.config.dd-*.js` manifests emit `process.env.VAR || ''` expressions — no plaintext secret is ever written to source-controlled JS files.

### Static sites

`dd-static` serves static files with Caddy. Each route of its `conf.server.json` names one repository, one client or one
redirect ([ADR 0071](../../underpost/adr/0071-the-static-image-builds-a-client-and-holds-no-server.md)):

```json
{
  "www.example.com": {
    "/": {
      "client": null,
      "runtime": "static",
      "repository": { "repo": "underpostnet/example-site", "ref": "main", "path": "dist", "fallback": "index.html" }
    }
  },
  "example.com": { "/": { "client": null, "runtime": "static", "redirect": "https://www.example.com" } },
  "app.example.com": { "/": { "client": "default", "runtime": "static", "apiBaseHost": "api.example.com" } }
}
```

| Field      | Value                                                                                       |
| ---------- | ------------------------------------------------------------------------------------------- |
| `repo`     | The private GitHub repository, `owner/name`                                                 |
| `ref`      | A branch, or a full commit to pin; the default branch when absent                           |
| `path`     | The directory of the repository to serve; its root when absent                              |
| `fallback` | The file that answers a path with no file, for a single-page application; `404` when absent |

The fields above are for a repository. `client` names a client of `conf.client.json` of the same deployment, and
`apiBaseHost` the host of its API, which must have the static host in its `origins`. A field that needs a server, such as
`apis`, `db` or `ws`, stops the plan. One stage of the image builds the clients. The final image has Caddy and the files
only: no Node.js and no Express.

To add or remove a site, change this file only. No environment key, ownership rule or catalog names a repository.

The build resolves each `ref` to a commit and puts the repositories in the build context. The image holds the content:
a pod clones nothing and reads no configuration. A new commit of a site needs a new image. The credential that reads
the engine sources of a build must also read the site repositories. The image serves no hidden file except
`.well-known`.

Caddy listens on the internal ports of the platform and requests no certificate: TLS ends at the Gateway. The port
that answers the probes also serves `/metrics`, and no Service publishes it. A
development or test rollout takes the image by `--image`. Build it from the context that this command writes:

```bash
node bin package dd-static --plan --image-context /tmp/dd-static
```

### OCI runtime overlay

Values that only hold when a deployment runs as a container image — cluster-internal service names, in-cluster database endpoints — live in a sibling overlay file rather than in the base env file:

```
./engine-private/conf/dd-<conf-id>/.env.<env>          # host-scoped base
./engine-private/conf/dd-<conf-id>/.env.<env>.oci      # container-scoped overrides
```

The overlay declares only the keys it changes; every other key keeps the base value. It is applied automatically when the reader is a container runtime:

| Caller                | Overlay applied                                   |
| --------------------- | ------------------------------------------------- |
| `node bin app load`   | Only when the process is inside a container       |
| `node bin app apply`  | Always — the Secret is consumed by container pods |
| `node bin app status` | Reports the overlay path under `ociOverlay`       |

Detection is Kubernetes service injection (`KUBERNETES_SERVICE_HOST`) or Docker's `/.dockerenv` marker, the same check `underpost state` uses. On a developer host the base file is read untouched, so a local run keeps its `127.0.0.1` endpoints while the same deploy id resolves cluster endpoints inside a pod.

Example — `./engine-private/conf/dd-core/.env.production.oci`:

```dotenv
VALKEY_HOST=valkey-service.default.svc.cluster.local
VALKEY_PORT=6379
DB_HOST=mongodb://mongodb-0.mongodb-service:27017,mongodb-1.mongodb-service:27017,mongodb-2.mongodb-service:27017
DB_REPLICA_SET=rs0
DB_AUTH_SOURCE=admin
```

These hosts must match the placement of `conf.cluster.json`: `node bin namespace audit` classifies each
one, and `node bin app apply` stops on a stale one
([Place resources in namespaces](../how-to/place-resources-in-namespaces.md)).

Overlays are mirrored into the deploy's private configuration repository along with the rest of `conf/dd-<conf-id>/`, so no extra sync step is needed.

> **⚠️ Important:** Ensure `.env.*` files and `engine-private/` are listed in `.gitignore` and never committed to public repositories.

---

## New

**Command:** `node bin new [app-name] [options]`

Creates deployment configurations, cluster files, and project scaffolding.

```bash
node bin new --deploy-id dd-my-app
node bin new --cluster
node bin new --default-conf --deploy-id dd-my-app
node bin new --sub-conf client my-service
node bin new --deploy-id dd-my-app --build
node bin new --deploy-id dd-my-app --purge
```

| Option                    | Description                                                                               |
| ------------------------- | ----------------------------------------------------------------------------------------- |
| `--deploy-id <id>`        | Create deployment ID configuration and env files (format: `dd-<conf-id>`)                 |
| `--cluster`               | Create the base cluster deploy folder from `underpost.cluster.config.js`                  |
| `--sub-conf <type>`       | Create sub-configuration files (`client`, `server`)                                       |
| `--build`                 | Build deployment to pwa-microservices-template                                            |
| `--build-repos`           | Create deployment ID repositories (`engine-<conf-id>`, `engine-<conf-id>-config-private`) |
| `--clean-template`        | Clean the build directory                                                                 |
| `--sync-conf`             | Sync configuration to private repositories                                                |
| `--purge`                 | Remove deploy ID and all related files                                                    |
| `--dev`                   | Development CLI context                                                                   |
| `--default-conf`          | Write the conf manifest of `--deploy-id` or of `--conf-workflow-id`                       |
| `--conf-workflow-id <id>` | Custom configuration workflow ID                                                          |

The `package.json` of a deploy ID comes from `node bin package --sync`, which merges the engine manifest with the product catalog of the deploy ID.

### API and WebSocket scaffolding

```bash
node bin new api order --deploy-id dd-my-app --client my-app
node bin new ws chat --deploy-id dd-my-app --host www.my-app.com --paths /,/admin
```

`new api <api-id>` generates `src/api/<api-id>` and its client service from the `default` template API (`--from` selects another). With `--deploy-id`, it registers the API as `node bin site add-api` does.

`new ws <ws-id>` generates `src/ws/<ws-id>` from the `default` template server and keeps files that already exist. With `--deploy-id` and `--host`, it binds the server to the `--paths` routes of `conf.server.json`. A missing route stops the command before it writes a file.

When `--deploy-id dd-my-app` is used with `--cluster`, the engine creates:

- Config directory: `./engine-private/conf/dd-my-app/`
- CI workflow: `.github/workflows/engine-my-app.ci.yml`, from `engine-test.ci.yml`, when it does not exist
- CD workflow: `.github/workflows/engine-my-app.cd.yml`, from `engine-test.cd.yml`, when it does not exist
- Conf manifest: `underpost.config.dd-my-app.js`, regenerated on each run
- Appends `dd-my-app` to `./engine-private/deploy/dd.routes`

When `--build-repos` is used, the engine creates two repositories:

- `engine-my-app` (public deployment repo)
- `engine-my-app-config-private` (private configuration repo)

Database backups go to the object store, never to a repository: see
[DB and Backup Management](../how-to/manage-databases-and-backups.md).

---

## App environment

**Command:** `node bin app <action> [--env <env>] [--args <key=value-list>]`

The `app` domain owns a deployment's runtime environment. It carries the same seven actions and
the same five flags as `secret` and `host`; the deployment id is resolved from the repository
context, so only the environment selector is normally passed.

```bash
node bin app load --env development
node bin app load --env production
node bin app load --env development --args deploy-id=dd-core
node bin app load --env development --args deploy-id=dd-core,sub-conf=nexodev-dev-api
node bin app status
node bin app clean
```

| Flag                     | Description                                                      |
| ------------------------ | ---------------------------------------------------------------- |
| `--env <env>`            | `production`, `development` or `test`. Defaults to `production`  |
| `--args deploy-id=<id>`  | Overrides the deployment id resolved from the repository context |
| `--args sub-conf=<name>` | Selects `.env.<env>.<name>` when that file exists                |

Inside a container, `app load` additionally applies the deploy's `.env.<env>.oci` overlay on top of
the resolved file — see [OCI runtime overlay](#oci-runtime-overlay).

`app load` reads `./engine-private/conf/dd-<conf-id>/` and materializes the working tree:

- `.env.production`, `.env.development`, `.env.test` → project root
- `.env` → project root (from the selected environment's file)
- `package.json` → updated with the deploy's start script
- the in-process `Config.default` the runtime reads

It deliberately does not write the host configuration store — that store is host-scoped and holds
the node's own configuration, which `node bin host load` owns.

`app clean` removes the root `.env` files it materialized.

---

## Development Server

**Command:** `npm run dev [deploy-id] [sub-conf]`

Starts the server in development mode through `packages/underpost-cli/src/dev/watch.js`.
The server restarts when a `.js`, `.mjs`, `.cjs` or `.json` file under `src/` changes.
This includes client components and API sources. Each restart rebuilds the client before the runtime starts.
Separate API mode (`npm run dev:api`) excludes `src/client/`; use `npm run dev:client` for client rebuilds.
Configuration files outside `src/`, such as `conf.server.json`, need a manual restart.

```bash
npm run dev dd-core
npm run dev dd-core nexodev
npm run dev dd-core healthcare
npm run dev dd-core bymyelectrics
npm run dev dd-core vitaintegral
```

| Argument    | Description                                                               |
| ----------- | ------------------------------------------------------------------------- |
| `deploy-id` | The deployment ID (format: `dd-<conf-id>`)                                |
| `sub-conf`  | Optional: Sub-configuration to filter server hosts for faster development |

The `sub-conf` argument filters the server to only build and run hosts defined in the corresponding `conf.server.dev.<sub-conf>.json` file. Without it, all hosts in `conf.server.json` are built.

### Sub-Configuration Files

Dev sub-configurations are stored at `./engine-private/conf/dd-<conf-id>/conf.server.dev.<sub-conf>.json` and contain a subset of hosts from the full `conf.server.json`. For example:

- `conf.server.json` — full config (all hosts: dogmadual.com, nexodev.org, healthcare.nexodev.org, ...)
- `conf.server.dev.nexodev.json` — only `www.nexodev.org`
- `conf.server.dev.healthcare.json` — only `healthcare.nexodev.org`

To create a new sub-configuration:

```bash
node bin new --sub-conf server <sub-conf-name>
```

This creates a copy of `conf.server.json` as `conf.server.dev.<sub-conf-name>.json` that can be trimmed to the desired hosts.

A sub-conf named on the command line is carried as an argument all the way into the build — `node bin client <deploy-id> <sub-conf>` passes it to every `readConfJson()` the build performs — and is honored whatever the ambient environment is. Naming it is a request, not a hint.

Where no sub-conf is named, `getConfFilePath()` falls back to the `DEPLOY_SUB_CONF` environment variable that `loadConf()` exports, so downstream consumers (server runtimes, API servers) inherit the same filtered configuration. That inherited form stays development-only: a production deploy that merely carries `DEPLOY_SUB_CONF` keeps reading `conf.server.json`.

### Additional Development Scripts

The following npm scripts provide alternative development modes:

```bash
# Run development server inside a container (no hot-reload)
npm run dev:container

# Run production server inside a container
npm run prod:container

# Run development proxy server
npm run dev:proxy
```

| Script           | Description                                                                                     |
| ---------------- | ----------------------------------------------------------------------------------------------- |
| `dev:container`  | Starts the server in development mode without watching (`NODE_ENV=development node src/server`) |
| `prod:container` | Starts the server in production mode inside a container (`NODE_ENV=production node src/server`) |
| `dev:proxy`      | Starts an Express proxy server for development (`NODE_ENV=development node src/proxy proxy`)    |

For split local development, `npm run dev:api` and `npm run dev:client` start the API and client as
separate processes.

---

## Template Deploy

**Command:** `node bin run template-deploy [options]`

The publication and build pipeline. It takes no positional path, and it refuses each option that its mode does
not use. The procedure is in [the development lifecycle](../../underpost/lab-notes/github-development-lifecycle.md).

**Publish mode** publishes `master`. It pushes `engine-private` to its private repository and the engine,
then dispatches `npmpkg.ci.yml`, which builds `pwa-microservices-template` and then every
`engine-<conf-id>` CI. It requests no CD.

`--cd --deploy-id <id>` adds one CD request. After its build, the engine CI of that deployment dispatches its CD
workflow with one [deployment operation](#deployment-targets-and-operations): `--sync` or `--init`. A deploy of a
verified deployment publishes nothing: it is an `ssh-deploy --deployment <id>`. A build or a push that fails
dispatches no CD.

```bash
node bin run template-deploy                                      # pipeline only, no CD
node bin run template-deploy --cd --deploy-id dd-cyberia --sync   # pipeline, then sync-and-deploy
node bin run template-deploy --cd --deploy-id dd-core --init      # pipeline, then init
node bin run template-deploy --cd --deploy-id dd-core --sync --dry-run   # prints each step, changes nothing
```

It stops on any branch other than the default branch, and it refuses an `engine-private` origin that
is not private. It resolves the target before it reads GitHub or pushes. When the push succeeds and the dispatch
fails, it reports the publication as complete and the dispatch as failed. The same command again pushes nothing
and sends the dispatch.

**Pull request mode** publishes the checked out development branch (`feat/`, `chg/`, `fix/`, `chore/`,
`exp/`) and opens or updates its pull request into the default branch. It pushes no default branch and
no private configuration, and dispatches no workflow: the merge into `master` starts `npmpkg.ci.yml`.

```bash
node bin run template-deploy --pr --issue 123 --dry-run
node bin run template-deploy --pr --issue 123
node bin run template-deploy --pr --issue underpostnet/cyberia-server#45 --keep-issue-open
```

**Stored plan modes** (`--plan`, `--execute`, `--deploy-plan`) run one stage of a
[source release](../explanation/source-releases.md) plan. `--deploy-plan` checks a validation deployment of a
stored plan; it is not the `deploy` operation.

| Option              | Description                                                                                              |
| ------------------- | -------------------------------------------------------------------------------------------------------- |
| `--cd`              | Publish mode: requests a CD of `--deploy-id` after the build; takes `--deploy-id`                        |
| `--deploy-id <id>`  | With `--cd`: the runtime deployment; with `--plan` or `--deploy-plan`: the deploy id of the plan         |
| `--sync`            | With `--cd`: the `sync-and-deploy` operation; not with `--init`                                          |
| `--init`            | With `--cd`: the `init` operation; not with `--sync`                                                     |
| `--build-bundle`    | With `--cd`: builds the client bundle of `--deploy-id` on this host and publishes it before the dispatch |
| `--from-n-commit`   | Publish mode: how many latest commits the change summary covers (default: 1)                             |
| `--pr`              | Pull request mode; takes no CD, target, operation or stored plan option                                  |
| `--issue <ref>`     | With `--pr`: the open Issue, `123`, `owner/repo#123` or its URL                                          |
| `--keep-issue-open` | With `--pr`: `Refs` instead of `Closes`, for one step of a development                                   |
| `--dry-run`         | Publish mode: prints each push and each dispatch, sends none. With `--pr`: reads GitHub, writes nothing  |
| `--force`           | Replaces a remote branch only while it holds what the checkout last fetched (lease)                      |

---

## Node Source Pull

**Command:** `node bin run pull [source-repo]`

Brings a node's engine checkout and its private configuration to the tip of their repositories, at `/home/dd/engine` and `/home/dd/engine/engine-private`. It is for a development node: no deploy script runs it, and a fleet node takes its checkouts only from `underpost wireguard --sync`.

```bash
node bin run pull
node bin run pull underpostnet/engine-static
node bin run pull underpostnet/engine-static-private
```

Only the source repository is named. The private configuration repository is derived from the conf id the two share, so the pair can never drift apart:

| `source-repo`                        | Engine checkout                      | Private configuration                       |
| ------------------------------------ | ------------------------------------ | ------------------------------------------- |
| _(omitted)_                          | `<owner>/engine`                     | `<owner>/engine-private`                    |
| `underpostnet/engine-static`         | `underpostnet/engine-static`         | `underpostnet/engine-static-config-private` |
| `underpostnet/engine-static-private` | `underpostnet/engine-static-private` | `underpostnet/engine-static-config-private` |

The owner is taken from the reference, which may be an `owner/repo` slug or a full clone URL.

Both checkouts are **replaced**, not merged — the same git steps `underpost sync` and the fleet sync run, so a node reached by `run pull` and a node reached by `underpost wireguard --sync` land on the same commit by the same operation. A node that moved onto a private source repo comes back without being reprovisioned, and one that drifted onto commits of its own is brought back rather than refused by a fast-forward pull.

| Option                         | Description                                                                                                    |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `--repo-engine-private <repo>` | Private configuration repository to check out, as `owner/repo` or a clone URL. Overrides the derivation above. |
| `--branch <branch>`            | The branch both checkouts land on. Both repositories must hold it. The default branch of each otherwise.       |

`--repo-engine-private` is for a conf repository the pairing cannot name — one whose name does not follow `engine-<conf-id>-config-private`, or one that lives under a different owner:

```bash
node bin run pull underpostnet/engine-static-private --repo-engine-private underpostnet/engine-core-config-private
```

`underpost edge --sync` takes the same two flags, `--repo-engine` and `--repo-engine-private`, and resolves the pair identically.

### Shared deploy constants

`deploy/lib/config.sh` holds each value that more than one deploy script needs. `lib/host.sh` and `lib/state.sh`
source it. No script assigns one of them:

| Name                  | What it names                                              |
| --------------------- | ---------------------------------------------------------- |
| `ENGINE_ROOT`         | The engine checkout every step runs in.                    |
| `DEPLOY_SSH_KEY_PATH` | The key the sync and instance steps ship volume data with. |

Each one resolves from the environment first:

```bash
ENGINE_ROOT=/srv/engine bash deploy/target.sh dd-test state
```

No script names a Kubernetes node, an image or a pod count. `cluster_placement` of `deploy/lib/host.sh` reads the
node groups of `engine-private/deploy/conf.cluster.json` and exports them as `UNDERPOST_NODES_<CATEGORY>`. The
image of a deployment comes from its build strategy, and the pod count from its rollout profile.

A script declares only what belongs to its own deploy, in one block under the `source` lines:
`DEPLOY_ID`, then `DEPLOY_ENV`, `TARGET_NODE`, `DEPLOY_IMAGE`, and the source repositories.
`TARGET_NODE` is empty where nothing is pinned and the CLI resolves the node itself. The flag it
fills is spelled `--node` by `node bin deploy` and `--node-name` by `run sync` and `run instance`,
so the value is held once and the flag follows the command being driven.

---

## SSH Deploy

**Command:** `node bin run ssh-deploy --deploy-id <id> [options]`

The CD-only dispatch. It dispatches the CD workflow of one deployment with one
[deployment operation](#deployment-targets-and-operations): its jobs reach the host over SSH and run the host
script of the operation. It pushes no source and no configuration, and it builds nothing. It takes no positional
path and no `--cd`.

```bash
node bin run ssh-deploy --deploy-id dd-cyberia --deployment <id>          # deploy: one verified deployment
node bin run ssh-deploy --deploy-id dd-cyberia --sync                      # sync-and-deploy
node bin run ssh-deploy --deploy-id dd-core --init                         # init
node bin run ssh-deploy --deploy-id dd-core --sync --dry-run               # prints the dispatch, sends nothing
```

The workflow runs in the workload source repository (`engine-<conf-id>`), on the default branch that the
repository reports. Each request starts a new run and prints its URL. A workload source repository receives its CD
workflow from the build pipeline, so a change to that workflow needs one `template-deploy` before `ssh-deploy`
can use it. Before the request, and also with `--dry-run`, `ssh-deploy` reads that workflow file on the default
branch. It refuses a dispatch the file does not take: no file, no manual dispatch, a missing input (a workflow
published before the `deployment_id` input included), or a value that a choice input does not take. The refusal
names the repository to publish. An empty input is not sent: the workflow takes its default.

The instance CDs `cyberia-client.cd.yml` and `cyberia-server.cd.yml` are not deployment targets: they declare no
`deploy_id`, so `ssh-deploy` never dispatches them. Each one sends one signed `deploy-instance` request to the
executor of the host, with the CD account of its repository. The executor runs `deploy/<project>/deploy.sh` of the
instance family the request names, which deploys it from its deployment descriptor with `run instance --deployment`
and promotes it with `run instance-promote --deployment`. The binding of the account names the instance family it may
deploy (`instanceIds`) and the one executor action it may request.

| Option              | Description                                                                                           |
| ------------------- | ----------------------------------------------------------------------------------------------------- |
| `--deploy-id <id>`  | The runtime deployment; required                                                                      |
| `--deployment <id>` | The verified deployment a `deploy` reconciles; required by `deploy`, refused by the other operations  |
| `--sync`            | The `sync-and-deploy` operation; not with `--init`                                                    |
| `--init`            | The `init` operation; not with `--sync`                                                               |
| `--dry-run`         | Prints the target, the operation, the repository, the workflow, the ref and the inputs; sends nothing |

---

## Cluster

**Command:** `node bin run cluster --env <environment> [options]`

Bootstraps the cluster of this host: the control plane, the datastores, the ingress stack, then the deployments
and a last read of each one. The runner uses `kubeadm` by default, or the runtime of `--k3s` or `--kind`.

`node bin run cluster` is the workflow of a whole bring-up. It calls `node bin cluster` once for each component.
`node bin cluster` creates or resets one cluster runtime (`--kubeadm`, `--k3s`, `--kind`) and installs one
component for each flag (`--mongodb`, `--gateway-api`, `--cert-manager`, …).

**The bootstrap is not destructive.** It removes no cluster and no data unless the operator gives `--reset`. No
stage drops, imports or restores a database, with or without `--reset`. `--dry-run` prints the target and the
stages, and changes nothing. A destructive stage is marked `(DESTRUCTIVE)`.

```bash
node bin run cluster --env production --dry-run
node bin run cluster --env production --deploy-id dd-core,dd-cyberia
node bin run cluster --env development --deploy-id dd-cyberia --instance-id mmo-server
node bin run cluster --env production --k3s
node bin run cluster --env production --resume <operation-id>
```

**Inputs are flags.** `--env` is required: `--dev` is refused. `--deploy-id` takes a comma-separated list of
`dd-<conf-id>` ids and defaults to the content of `dd.routes`. Each id must be a deployment of the configuration.
`--instance-id` names custom instances to deploy: see [Custom instances](#custom-instances). The runner takes no
`--replicas`: each deployment starts with the pods its rollout profile declares.

**The catalog selects the datastores.** MongoDB and Valkey always start. A product catalog adds a datastore with
`capabilities.datastores` (`mariadb`) and an IPFS node with `capabilities.ipfs`. The runner takes
no `--runtime-image`.

**Stages.** The run is one operation under a host lock (`cluster-bootstrap-<environment>`). Each stage is recorded
when it starts and when it ends.

| Order | Stage                                               | Environment        | What it does                                                                                |
| ----- | --------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------- |
| 1     | `target`                                            | all                | Reads the context, the API server and the UID of `kube-system`                              |
| 2     | `prerequisites`                                     | all                | Checks the commands the control plane starts from; a missing one refuses                    |
| 3     | `reset`                                             | with `--reset`     | Removes the cluster runtime of the host                                                     |
| 4     | `control-plane`                                     | all                | Starts the control plane, or keeps the one that runs                                        |
| 5     | `mongodb`, `ipfs`, each catalog datastore, `valkey` | all                | Starts each datastore on the volumes the host holds                                         |
| 6     | `ingress`                                           | all                | Installs the configured routing provider                                                    |
| 7     | `cert-manager`                                      | production         | Starts cert-manager                                                                         |
| 8     | `first-deployment:<deploy-id>`                      | all                | The `init` of the rollout: its own lock, record and descriptor, its fallback proof, its TLS |
| 8     | `instances:<deploy-id>`                             | other environments | The instance rollout of each instance, after its parent: its own descriptor                 |
| 9     | `gateway-report`                                    | Gateway API        | Reports the data plane                                                                      |
| 10    | `verify`                                            | all                | Reads the state of every deployment; a deployment that does not serve fails the run         |

A production instance deploys from the deployment of its release: the bootstrap records `instances:<deploy-id>` as
skipped, with that reason.

**Operation record.** The record holds the user and the process that started the run, the cluster identity (host,
environment, runtime, context, API server, cluster fingerprint and namespaces), the digest of the plan, the
revision of the engine checkout and of the private configuration, the digest of the catalogs, each stage with its
output, and the cause of a stop.

**Resume.** `--resume <operation-id>` runs the same plan again and skips the stages that ended. It is refused when:

- the operation is complete, or is not a bootstrap of this environment;
- the flags give another plan;
- the engine checkout, the private configuration or a catalog changed after the operation started;
- the context, the API server or the cluster fingerprint is not the one the last finished stage recorded.

A reset that ended never runs again. A reset that did not run takes a new confirmation.

**Reset.** `--reset` adds one destructive stage: `reset` removes the cluster runtime of the host. It runs no data
operation: each datastore starts on the volumes the reset keeps. To replace a database with its backup, run
`node bin db <deploy-id> --import` as a separate operation.

- `--reset --dry-run` prints what the reset removes and keeps, the datastores that start again, and the token.
- `--confirm-reset <token>` takes that token. The token is a digest of the cluster identity and of the plan:
  another host, context, cluster, environment or plan gives another token. The name of the host is not a token.
- A reset of the production environment is refused. It runs only with `--allow-production-reset` and the token.
- The runner reads the cluster again at the `reset` stage. A cluster that is not the one the token names stops the
  run before the removal.
- A Kind reset deletes one cluster: `node bin cluster --dev --reset`, and `--kind-cluster <name>` for a cluster other
  than `kind`. With `--reset-mongodb`, the MongoDB data of this host goes too. The current context must be
  `kind-<name>`, the host must have that cluster, and the context must reach the API server Kind gives for it.
  With no such proof the reset is refused. No command deletes every Kind cluster of the host.

| Runtime   | A reset removes                                                                                                                                   | A reset keeps                                                                                         |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `kubeadm` | The control plane and etcd, the kubelet, CNI and kubeadm state, the kubeconfig directory, the unused images and volumes of the container runtimes | The data of each hostPath PersistentVolume                                                            |
| `kind`    | The one Kind cluster the current context `kind-<name>` names, with the data of its node containers                                                | Every other Kind cluster, each kubeconfig file, the images and caches, the host paths the nodes mount |
| `k3s`     | The K3s server, its datastore, the local volumes of its state directory, the kubeconfig directory, the unused images and volumes                  | Nothing                                                                                               |

```bash
node bin run cluster --env development --reset --dry-run
node bin run cluster --env development --reset --confirm-reset <token>
```

| Option                           | Description                                                                   |
| -------------------------------- | ----------------------------------------------------------------------------- |
| `--env <environment>`            | `production`, `development` or `test`; required                               |
| `--deploy-id <ids>`              | The deployments to start; default: `dd.routes`                                |
| `--instance-id <ids>`            | The custom instances to start                                                 |
| `--kubeadm` / `--k3s` / `--kind` | Cluster runtime (default: `kubeadm`)                                          |
| `--namespace <name>`             | Kubernetes namespace override                                                 |
| `--gateway-class <n>`            | GatewayClass to provision (default: `eg`)                                     |
| `--disable-http3`                | Omit the QUIC/HTTP3 listener config and the `Alt-Svc` header                  |
| `--reset`                        | Adds the destructive `reset` stage; takes `--confirm-reset`                   |
| `--confirm-reset <token>`        | The token `--reset --dry-run` prints; required by `--reset`                   |
| `--allow-production-reset`       | The second approval of a production reset                                     |
| `--resume <operation-id>`        | Skips the stages that ended in that operation, on the same cluster and source |
| `--dry-run` / `--json`           | Prints the plan and changes nothing / prints one JSON document                |

### Host prerequisites

`node bin cluster --init-host` installs the base packages (`packages/underpost-cli/scripts/rocky-setup.sh`), the tools of a
cluster runtime, and SOPS and Age. `--kubeadm` or `--k3s` selects the tools of that runtime. Without
them, the command installs the tools of every runtime. `--uninstall-host` removes the same tools and the
host configuration of the runtimes.

| Tool         | Runtimes           | What it installs                                                     |
| ------------ | ------------------ | -------------------------------------------------------------------- |
| `docker`     | kind, kubeadm      | Docker CE repository, Docker Engine and containerd, `docker` service |
| `podman`     | kind, kubeadm, k3s | `podman`                                                             |
| `crio`       | kubeadm            | CRI-O and `cri-tools`, the systemd cgroup driver, `/etc/crictl.yaml` |
| `kind`       | kind               | The pinned Kind release binary                                       |
| `kubernetes` | kind, kubeadm      | Kubernetes repository, `kubelet`, `kubeadm`, `kubectl`               |
| `helm`       | kind, kubeadm, k3s | The pinned Helm release binary                                       |

No cluster runtime uses `snapd`. MAAS and LXD are snaps: `baremetal --control-server-install` and `lxd --install`
install it on their hosts.

`packages/underpost-cli/src/server/ops/host-tooling.js` holds the table. The Kubernetes and CRI-O repositories use one
Kubernetes minor release. A release binary has a pinned version and a pinned SHA-256 for each
architecture. The command downloads it as the invoking user, checks the SHA-256, installs it in
`/usr/local/bin` with a link in `/bin`, and checks the version that it reports. Each step is idempotent.
A failed step stops the command with a non-zero exit code.

```bash
node bin cluster --init-host            # every runtime
node bin cluster --init-host --kubeadm  # a kubeadm node
node bin cluster --init-host --k3s      # a K3s node
node bin cluster --uninstall-host
```

### Privileges

The CLI runs as root or as a regular user. A command that changes the host (packages, services, kernel
parameters, SELinux, the network, storage and protected paths) needs root:

- As root, the command runs as it is.
- As a regular user on a terminal, `sudo` asks for the password of the user when it needs it.
- In CI, or over SSH without a terminal, the command runs `sudo -n`. Grant the user `sudo` without a
  password for the commands it runs. Underpost does not need `NOPASSWD: ALL`.
- When `sudo` refuses, the error names the operation and the remedy.

A Kubernetes API operation needs Kubernetes RBAC, not root. `kubectl` and `helm` always run as the
invoking user, with its kubeconfig and its context. A command that runs as root keeps that kubeconfig and
never reads the one of root. `/etc/kubernetes/admin.conf` stays with root: only root holds a cluster credential.
`node bin cluster --chown --kubeadm` merges the context into the kubeconfig of root and gives a routine account none.
A workload uses its own ServiceAccount. Do not copy `admin.conf` or `super-admin.conf` to any account.

Docker runs as root, so a `docker` or `kind` command elevates like any other host change. Do not add a
user to the `docker` group instead: the group grants root-equivalent access to the host. Rootless and
rootful Podman have separate storage and runtime contexts; the image store of the cluster is the one of
root.

Ownership of data does not follow the user that creates or mounts it. Root creates and labels the
host-path storage roots. Each workload sets the owner and the mode of its data directories, for example
with an init container. [ADR 0013](../../underpost/adr/0013-command-execution-and-privileges.md) records
the privilege boundary.

On RHEL and Rocky Linux, host configuration keeps SELinux in Enforcing mode. Kubeadm enables containerd SELinux labeling, while K3s installs its policy package and starts with `--selinux`. Because the kubeadm control-plane static pods and tigera-operator are unprivileged (`container_t`), `/etc/kubernetes`, `/var/lib/etcd`, and `/var/lib/calico` get a persistent `container_file_t` mapping before `kubeadm init`; without it the API server, scheduler, controller-manager, and etcd crash-loop on AVC denials reading `pki/sa.key` and the component kubeconfigs, and the Calico rollout stalls on `/var/lib/calico/mtu`. K3s relabels its own trees (`/var/lib/rancher`, `/etc/rancher`, `/var/lib/kubelet`, `/var/lib/cni`) after the installer drops the `k3s-selinux` policy module, and both confined runtimes share the hostPath PV roots (`/data`, `/opt/local-path-provisioner`) with `container_file_t` so unprivileged pods can use their volumes. Kind needs none of this: Docker runs without `--selinux-enabled`, so its node containers are never confined. A node found with SELinux Disabled (some LXD guest images ship that way) has an unlabeled filesystem, so `/.autorelabel` is scheduled instead of flipping it straight to Enforcing — the switch completes on the next boot. Diagnose deployment denials with:

```bash
sudo packages/underpost-cli/scripts/audit-selinux.sh --since boot
sudo ausearch -m AVC,USER_AVC,SELINUX_ERR -ts recent -i
```

### Control-plane address

A control plane binds its node address into its certificates, its leases and the event webhook URL. A DHCP address does not survive a short link drop: NetworkManager removes it, and the next lease can take a full DHCP timeout (45 s). The API server is then unreachable, and every leader-elected component restarts.

The kubeadm and K3s bring-up therefore pins the default interface's current IPv4 binding before it configures the host. Kind and `--dev` hosts keep their own network configuration. On an existing control plane, run the same step by hand:

```bash
node bin ip --static-ipv4 --dry-run   # print the plan
node bin ip --static-ipv4             # pin the address, gateway and DNS
node bin ip --remove-static-ipv4      # undo: go back to DHCP
```

The step reads the live binding (address, gateway, DNS) with `nmcli` and writes it into the interface's NetworkManager profile with `ipv4.method manual`. `nmcli device reapply` changes the running interface without a link drop, so an SSH session survives.

A transient timer, `underpost-ipv4-revert-<interface>`, restores the previous profile after 5 minutes. The step stops the timer only after verification: the profile and the live binding must match, and name resolution must still work if it worked before. A failed verification reverts at once. If the session dies during the change, the timer reverts it without console access.

`--remove-static-ipv4` uses the same timer and the same verification, and it also needs a DHCP lease within 60 seconds. Without a lease the static profile comes back. The server can give another address, so do not use it on a control plane. A second run of either command changes nothing, and each one stops while a revert is pending.

A pinned address stops renewing its DHCP lease, so the DHCP server can lease it to another device. Reserve the address for the interface's MAC address on the DHCP server, or remove it from the DHCP range.

### Cluster lifecycle

`underpost cluster lifecycle` changes a kubeadm cluster through one signed plan of typed steps. The root-workstation
authority runs it. Each step runs as a signed `cluster-lifecycle` request on the executor of its node.

```bash
node bin cluster lifecycle status                                  # nodes, endpoint and host access; changes nothing
node bin cluster lifecycle plan --normalize-endpoint               # sign a plan; changes nothing on a node
node bin cluster lifecycle plan --upgrade-baseline live            # Rocky packages that need no reboot
node bin cluster lifecycle plan --upgrade-baseline reboot          # each Rocky package, one node at a time
node bin cluster lifecycle plan --upgrade-calico latest            # or one pinned 3.<minor>.<patch> release
node bin cluster lifecycle plan --upgrade-kubernetes latest        # or one 1.<minor>.<patch> release
node bin cluster lifecycle prepare --rename-node <old-name>=<new-name>   # the configuration a rename needs
node bin cluster lifecycle plan --rename-node <old-name>=<new-name>
node bin cluster lifecycle apply <plan-id>                         # run the steps, then verify
node bin cluster lifecycle status <plan-id> --follow               # the steps and the native log of the current one
node bin cluster lifecycle resume <plan-id>                        # continue a run that stopped
node bin cluster lifecycle abort <plan-id>                         # end it; return its drained nodes to service
node bin cluster lifecycle report <plan-id>                        # the steps; signed once the plan is complete
node bin cluster lifecycle finish <plan-id>                        # retire the old name after a rename
```

One plan can hold the endpoint, baseline, Calico and Kubernetes stages, in that order. A rename is a plan of its own.
[Run cluster maintenance](../how-to/run-cluster-maintenance.md) gives the order of the stages and the recovery of each.

The MAAS inventory and the host accounts have their own commands: `node bin baremetal --network-normalize` and
`node bin auth reconcile`. `status` compares the accounts of each node with the policy and changes none.

The plan reads the node groups of `--env` (production by default) in `conf.cluster.json`. It reads the inventory of
the control-plane node, then of each other node that is a Kubernetes node of the cluster. A node group member that is
no Kubernetes node is not in the plan.

A plan holds the cluster fingerprint, the source pair of the last fleet sync, the digest of the configuration it read
and the revision and digest of the policy. It expires after 24 hours. `apply` refuses a plan when the source pair, the
configuration, the policy or a node record changed: plan again. The record and the report name the principal that ran
the plan.

Each step holds the state it changes from and the state it changes to. The node observes the state first:

| State on the node         | What the step does                   | Record              |
| ------------------------- | ------------------------------------ | ------------------- |
| the target state          | verifies it, changes nothing         | `completed`         |
| the recorded source state | backs it up, changes it, verifies it | `completed`         |
| its own partial change    | continues the change, verifies it    | `completed`         |
| any other state           | changes nothing                      | `recovery-required` |

A failed command or verification records `failed`. `resume` runs that step again, from the state the node finds, and
keeps the first backup of the step. A step continues a partial change only when the node recorded that this step began.
A step in `recovery-required` stops the plan: restore its backup, or bring the object to its recorded state, then
resume. The backups are in `~/.local/state/underpost/cluster-lifecycle/<plan-id>/backups/` of root on the node of the step.

**Progress.** A long command of a step, such as `dnf`, `kubeadm upgrade` or `kubectl drain`, writes its output to
`logs/<step>.log` beside the backups, as it runs. The `progress` stage of the `cluster-lifecycle` action reads the last
20 lines of that file, the time of its last write, and whether the process of the change is alive. It needs only
`cluster.lifecycle-inventory` and changes nothing. `apply` reads it every 15 seconds, and `status <plan-id>` reads it from a
second terminal. A failed read is a line of the output and stops no step. The log hides secrets that the CLI knows.

The change runs on the node, so a lost connection does not stop it. The node starts no second change of a step while the
first one runs.

**Abort.** `abort` runs the uncordon step of each node that the run drained, and marks the record. The plan then takes no
`resume`. A plan that changed afterwards in its source, policy or configuration can still be aborted until it expires. A
rename has no uncordon step, so `abort` refuses it after its drain.

**Endpoint stage.** The endpoint is the management address of the control-plane node, from its WireGuard peer, on
port 6443. The stage changes, in this order:

1. `controlPlaneEndpoint` of `kube-system/kubeadm-config`.
2. The `server` of `kube-public/cluster-info`, which a joining node reads.
3. The `server` of `kube-system/kube-proxy`, then a rollout of the kube-proxy DaemonSet.
4. The `server` of `/etc/kubernetes/kubelet.conf` on each other node, one node at a time, then a kubelet restart.

A ConfigMap change replaces the object at the `resourceVersion` it read, so a concurrent change fails the step. One
line changes: the step refuses a text whose parsed form changes in another field.

A loopback kubeconfig of a control-plane component stays: it reaches its own API server. The stage does not
regenerate the cluster CA, issue a certificate, replace a credential, reset kubeadm or change an etcd member.

The plan is not signed when:

- the endpoint is no IPv4 address, or is a WireGuard tunnel address;
- the API server certificate holds no name for the endpoint, or is not valid;
- a node does not reach the endpoint with the CA of the cluster;
- the API server advertises another address, or no interface of a node holds its management address;
- a kubeconfig of a node reaches an address the stage does not know;
- the root binding of a node of a step lacks the executor action `cluster-lifecycle` or a grant of
  `cluster-lifecycle-operator`.

A DHCP management address is a warning. Pin it with `node bin ip --static-ipv4`.

**Baseline stage.** The stage installs Rocky Linux 9 packages at the exact versions of the plan. It never moves a node
to Rocky Linux 10.

| Mode     | Installs                         | Node                                                                    |
| -------- | -------------------------------- | ----------------------------------------------------------------------- |
| `live`   | the upgrades that need no reboot | no drain, no reboot; restarts only services of a fixed list             |
| `reboot` | every upgrade                    | download, drain, upgrade, reboot, uncordon; workers first, control last |

A package needs a reboot when `dnf needs-restarting` lists it, when the node adds it to that list in
`/etc/dnf/plugins/needs-restarting.d/`, or when it owns a file of the boot chain. Each other upgrade of its source
package waits with it. The `live` plan names each deferred package and each security advisory it holds back.

A node reboots only when `sshd -t` passes, the management address and the WireGuard interface are up, CRI-O and the
kubelet are active, and the default boot entry is the kernel of the plan. The step waits up to 15 minutes for a new
boot id. It then checks the kernel, the hostname, a WireGuard handshake, CRI-O and the kubelet. The step restarts the host
itself: no manual reboot follows. `status` shows the running kernel and the boot time of each node.

**Calico stage.** The stage upgrades a Calico that the Tigera operator installed. `latest` is the newest release of the
table in `lifecycle-calico.js` that is tested with the running Kubernetes. The table pins the SHA-256 of both manifests of
each release. The stage runs:

1. A backup of the control plane.
2. A hold of Typha, only for an upgrade from a release before 3.32 to 3.32 or newer. Typha of 3.32 refuses an older
   `calico-node`, so without the hold each `calico-node` restarts at the same time.
3. The custom resource definitions, then the operator. The node downloads each manifest and applies it only when its
   SHA-256 is the pinned one. The step completes when `calico-node` runs the release on each node and each node is Ready.
4. The release of Typha. Each component of the operator must be available.

The plan is not signed for a downgrade, a release that the table does not pin, a Kubernetes release out of the tested
range, a Calico with no operator, a component that is not available, or a feature that the target does not have. The
Installation resource stays as it is. An address pool that contains the address of a node is a warning.

**Kubernetes stage.** `latest` is the newest release that every node can install from `pkgs.k8s.io` and the CRI-O
repository, and that Calico is tested with: the release of the Calico stage when the plan has one, or the installed one. The path takes one minor release at a time. Each hop runs:

1. A backup of the control plane: an etcd snapshot and `/etc/kubernetes`, each read back with its digest.
2. `kubeadm upgrade apply` on the control plane.
3. The drain, kubelet and CRI-O upgrade, and uncordon of the control plane, then of each worker.
4. A health check: each node Ready at the version, the system DaemonSets and CoreDNS ready.

The stage never downgrades. The plan shows the limit that the Calico release sets. An admission webhook or a CSI driver is
a warning: check that it supports the target before `apply`.

**Rename stage.** The stage renames the control plane. It keeps the management address, the WireGuard peer, the cluster
CA and the etcd member. It runs in this order:

1. A backup of the control plane, then the drain of the old node.
2. The node name in each workload template that names the old node.
3. The `Retain` policy, then the node name, of each `local` or `hostPath` volume of the old node. The path and the claim
   stay the same.
4. The hostname, then the kubelet with a certificate of the existing CA for the new name.
5. The labels, taints and kubeadm annotations on the new node.
6. The removal of the old node object, once each moved workload is ready and each claim is Bound.

Two commands change the configuration around the plan. Each one changes only `engine-private`, signs at most one policy
revision, and changes nothing when it runs again:

| Command   | Policy                                                                             | Node documents and groups                                                        |
| --------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `prepare` | The new name gets each active binding of the old one, and each scope that names it | A copy of the document under the new name, in commissioning                      |
| `finish`  | The bindings of the old name are revoked, and no scope names it                    | The groups name the new node, its document is in service, the old one is deleted |

`finish` refuses a plan whose steps or verification are not complete.
[Run cluster maintenance](../how-to/run-cluster-maintenance.md#rename-the-control-plane) gives the order.

**Drains.** A plan with a drain is not signed when a pod of the node has no controller, keeps `emptyDir` data, or is
held by a PodDisruptionBudget that allows no eviction. No step forces a drain. An `OUTAGE` interruption names each
workload that no other node accepts, from its node selector, node affinity, volumes and tolerations. `--delete-emptydir-data` accepts the loss
of `emptyDir` data only:

- The plan lists each pod and its `emptyDir` volumes as an interruption. Each drain step names the workloads.
- The node reads its pods again after the cordon. A workload that the plan does not name stops the step before any pod
  moves.
- A moved pod starts with empty volumes. A drain of its next node deletes them again.
- A pod that tolerates each taint, such as the Tigera operator, can come back to the cordoned node after its eviction.
  The drain is then complete, and the pod starts again with the node.

### What a development bootstrap sets up

The development cluster is one command. Everything the browser needs comes from `conf.server.json`, and the runner
applies it:

```bash
node bin run cluster --env development --deploy-id dd-cyberia
```

- **The routing provider of `development`** decides the stack: `environments.development.routing.provider` of `conf.cluster.json`, `gateway-api` (Envoy Gateway) or `contour`.
- **HTTP/3 (QUIC) is on by default**, alongside HTTP/2 and HTTP/1.1. Each route advertises it with `Alt-Svc: h3=":443"`, and one `ClientTrafficPolicy` targets every hostname-scoped HTTPS listener in the merged data plane. QUIC has no cleartext transport, so this only exists where TLS does.
- **TLS follows the policy of `development`**; with `{"mode": "self-signed"}` it is locally trusted. `node bin tls reconcile` issues a certificate for every host the deploy declares from `packages/underpost-cli/scripts/ssl.sh` (mkcert, which installs its root CA into the system and NSS trust stores), keeps it in the development TLS root, and applies it as a `kubernetes.io/tls` secret named after the host.
- **`/etc/hosts` is mapped** for those same hosts in a single rewrite, so `https://www.cyberiaonline.com` resolves to the local data plane. In development Envoy binds 80/443 on the host network, so no port-forward is involved.
- **The gateway static tier is seeded** with each deploy's status pages and intercepted contexts before the routes are applied. See [Gateway infrastructure service](#gateway-infrastructure-service).

Each deployment starts through the first deployment of the rollout (`run sync --init`), as in production: under the
rollout lock of its target, with an ephemeral descriptor. Before any application Deployment of a target that serves
nothing, its `gateway` and `fallback` stages:

1. Wait for the shared `underpost-gateway` Deployment, and place each status page of the target.
2. Publish the route of the colour with its Service deliberately absent, then request every configured fallback over HTTPS. The response must keep a 502/503/504 status and its body hash must match the configured maintenance/custom-status document.
3. Only then apply the workload with `--disable-update-proxy`, wait for its readiness and route it.

The instances of a deployment start after it (stage `instances:<deploy-id>`): each instance rollout proves the
fallback of its own routes the same way, then waits for the parent gRPC workload. The runner inspects the Gateway
again at the end (stage `gateway-report`).

### Gateway infrastructure service

`underpost-gateway` is the cluster's single edge utility layer, installed with the Gateway API control plane and shared by every deploy. One Nginx deployment owns:

- status pages (40x) and maintenance pages (50x)
- intercepted static contexts (`/offline`, `/maintenance`)
- shared edge resources and future edge-only contexts
- reverse proxying the workloads whose errors it intercepts

There is never one Nginx per application. Application runtimes — `engine-cyberia`, `cyberia-server`, `cyberia-client` — stay completely agnostic: they return a standard status code or become unreachable, and nothing about status page delivery lives in them.

Documents live in a hostPath volume under:

```
<root>/<host>/<sub-path>/status-pages/<status>/index.html
<root>/<host>/<sub-path>/<context>/index.html
<root>/conf.d/<host>.conf                            generated server blocks
```

`<sub-path>` is the proxy sub-path with `/` written as `root`, so `www.cyberiaonline.com` + `/` + 404 becomes `www.cyberiaonline.com/root/status-pages/404/index.html`.

**Why Nginx is in the request path.** Envoy cannot re-dispatch a request to another cluster once the upstream has answered, and its only body-substitution mechanisms inline a body capped at 4096 bytes. Nginx `proxy_intercept_errors` satisfies all three constraints at once: the client's URI is unchanged, the upstream's status code is preserved, and the document is read from disk so its size is unbounded. Each deploy contributes its own `conf.d/<host>.conf` — the workload is shared, so one deploy must never rewrite another's routing — and the block is validated with `nginx -t` in the pod before a reload, which is skipped outright if it does not parse.

Upstreams are dialled through a variable so a redeployed Service is re-resolved; that needs a `resolver`, whose address is read from the live `kube-dns` Service because nginx cannot resolve the name of its own resolver.

Documents are placed twice per deploy:

| When                                                          | Source                              | Why                                                                                  |
| ------------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------ |
| After the host client build, before any workload YAML is used | checkout `public/` + instance repos | Makes every declared route testable during the intentional no-backend checkpoint     |
| After the deployment is Ready                                 | the running workload                | Several clients are built from private sources cloned into the container at start-up |

The first pass is mandatory: any configured document missing from both its expected source and the static tree aborts cluster startup before routes or workloads advance. Instance `customStatusPages[].hostPath` resolves against that instance project's checkout (`./cyberia-client/assets/404/index.html`), one document per variant.

A host whose document is in none of them falls through to the shared default page, which answers **404** and is sent `Cache-Control: no-store` — so a fallback is never stored by the PWA service worker and never outlives the moment the real document lands.

> The manifests reach `kubectl` through a **quoted** heredoc. Every value is already substituted before the string is built, so anything the shell would expand there is content — and `nginx.conf` is nothing but content the shell recognises. An unquoted delimiter turns `try_files $uri $uri/index.html` into `try_files /index.html`, which matches nothing, and every host's status page is answered by the shared default.

### Routing provider

Every runner that touches routing — `run cluster`, `run sync`, `run instance`, `run instance-promote`, `run promote`, `run stop` and `run get-traffic` — reads the routing provider of its environment, `environments.<env>.routing.provider` of `conf.cluster.json`. A spawned command reads it again from the same file, so no child process can act on another stack. No flag selects it; `run cluster` installs the stack the provider names:

| `routing.provider` | Stack                   | HTTP/3                       |
| ------------------ | ----------------------- | ---------------------------- |
| `gateway-api`      | Gateway API + HTTPRoute | on, unless `--disable-http3` |
| `contour`          | Contour HTTPProxy       | n/a                          |

QUIC only exists where TLS does, so an environment whose TLS mode is `none` yields an HTTP-only listener and no HTTP/3.

**Traffic colour detection.** `getCurrentTraffic` reads the blue/green colour from whichever object carries it: the `HTTPRoute` backendRef, the `HTTPProxy` service, or — for a host whose errors the gateway intercepts — the `conf.d/<host>.conf` server block, because that host's route points at `underpost-gateway-service` and holds no colour of its own. All three are read on every call, so a blue/green promotion behaves identically in either stack and whether or not the host is intercepted. When the kind of the provider names no colour, the other kind is probed before concluding there is none, so a host the other provider still routes keeps its colour during a provider change.

### Running both stacks at once

Installing one stack no longer breaks the other. `--contour` on a cluster that already runs Envoy Gateway, and `--gateway-api` on a cluster that already runs Contour, both converge on the same layout — **order does not matter**:

```
                 :80 / :443 / :443-udp  (host network)
                              │
                     underpost-ingress  (nginx)
                     │                      │
       Host header ──┤ :80  L7              │ :443  L4, SNI
                     │                      │
          ┌──────────┴────────┐   ┌─────────┴─────────┐
          │ envoy             │   │ envoy-eg-<hash>   │
          │ projectcontour    │   │ envoy-gateway-sys │
          │ HTTPProxy hosts   │   │ HTTPRoute hosts   │
          └───────────────────┘   └───────────────────┘
```

`underpost-ingress` owns the node's ports and hands each connection to the data plane that has a route object for that hostname. Both data planes are moved off the host: Contour's `hostPort` claim is released (the DaemonSet is patched, not deleted, so it keeps serving through its ClusterIP), and the Envoy Gateway `EnvoyProxy` is re-applied without `hostNetwork`. Neither is uninstalled, and neither has to be.

Application placement and edge placement are independent. `run instance --node-name worker-01` and `deploy --node worker-01` move only that application; route publication preserves the node already running `underpost-ingress`. To explicitly recover or relocate the public listener, use `node bin ingress refresh --apply --ingress-node <public-node>`. The command waits for the replacement ingress to become Ready before migration may delete the old route kind. Its Nginx image uses `IfNotPresent`, so restarting on an edge node with the image cached does not require Docker Hub access.

It is a distinct workload from `underpost-gateway`, and the two sit on opposite sides of the data plane: `underpost-ingress` is in front of Contour and Envoy Gateway, while `underpost-gateway` is a backend they route to for status pages and intercepted contexts.

Why the split by port:

- **`:80` is proxied at L7.** A plaintext request carries a readable `Host`, and the backends answer it with their own redirect or content.
- **`:443` is forwarded at L4 by SNI** (`ssl_preread`). Terminating TLS at `underpost-ingress` would mean holding every host's certificate and re-negotiating ALPN; passing the bytes through keeps certificates, HTTP/2 and mTLS exactly where they already work.
- **`:443/udp` goes entirely to the Gateway API data plane.** QUIC cannot be routed by hostname — `ssl_preread` is TCP-only and a QUIC Initial carries its SNI inside an encrypted frame. Only Envoy Gateway serves HTTP/3 here and only it advertises `Alt-Svc`, so this is not a restriction in practice: a client that tries QUIC against a Contour host gets no answer and falls back to TCP.

A hostname that has **both** an `HTTPProxy` and an `HTTPRoute` is a leftover from switching stacks, not a valid state. The Gateway API route wins and the duplicate is logged so it can be removed — nothing deletes the other kind's objects automatically.

Single-stack installs are unchanged: with only one data plane present the old behaviour applies, and Contour keeps its `hostPort` claim.

### Custom instances

`--instance-id` names instances from `engine-private/conf/<deploy-id>/conf.instances.json`:

```bash
# One instance of one deploy
node bin run cluster --env development --deploy-id dd-cyberia --instance-id mmo-server

# Several, across several deploys
node bin run cluster --env development --deploy-id dd-cyberia,dd-core --instance-id mmo-server,mmo-client,worker

# A single variant rather than the whole family
node bin run cluster --env development --deploy-id dd-cyberia --instance-id mmo-server-forest
```

An instance belongs to a deploy through that deploy's own `conf.instances.json` — nothing else relates the two. Each requested id is resolved against every deploy in the list, and only runs where it is declared; an id no deploy declares is reported as a warning rather than silently skipped. Naming a template id (`mmo-server`) selects its whole variant family, exactly as `run instance` resolves it.

**Ordering.** Instance static documents, Nginx host blocks and HTTPRoutes are bootstrapped before any application pod, so the instance hostname already returns its configured document while its Service does not exist. The instance pod itself is still deployed _after_ its parent workload is Ready: it reads world configuration over the parent's gRPC ClusterIP at boot. Each id then goes to the instance rollout whole, with one pod for each instance. The rollout owns variant expansion, the new blue/green colour, the readiness gate and the final atomic promotion; the pre-existing route keeps serving fallback until that promotion.

**Environment.** Instance hosts share the deploy's environment rather than getting a parallel one:

| Environment | TLS (`node bin tls reconcile` of the deploy)                                        | Hosts                                     |
| ----------- | ----------------------------------------------------------------------------------- | ----------------------------------------- |
| development | self-signed secret per instance host (same `packages/underpost-cli/scripts/ssl.sh`) | written into the single `/etc/hosts` pass |
| production  | cert-manager `Certificate` per instance host                                        | resolved by real DNS                      |

`/etc/hosts` is rewritten wholesale, so instance hosts are resolved _before_ any deploy runs and written together with the deploy hosts in one pass — the runner never passes `--etc-hosts` down to `run instance`, which would rewrite the file with only its own hosts.

Instance status pages declared under `customStatusPages` are placed by the cluster's first static sync, resolved relative to the instance project directory. An instance without a separate PWA `maintenanceDefault` view reuses its first declared custom status document for unavailable-upstream responses: Nginx substitutes that body while preserving the original 502/503/504 code.

### Mongo Express data browser

`node bin cluster --mongo-express` deploys the mongo-express web client that browses the databases and collections held by the MongoDB StatefulSet. It is a stateless `Deployment` plus a ClusterIP `Service`, so the same manifests converge identically on Kind, Kubeadm and K3s — only the image pull differs (loaded into the Kind node image store, pulled through the CRI on Kubeadm/K3s).

```bash
# Deploy MongoDB and its inspector in one invocation
node bin cluster --kubeadm --mongodb --mongo-express

# Inspector alone, against the statefulset already running
node bin cluster --kubeadm --mongo-express

# Preload the image and expose the UI on the node network (NodePort 32081)
node bin cluster --kubeadm --mongo-express --pull-image --node-port

# Pin it to one node
node bin cluster --kubeadm --mongo-express --node-name hp-envy-iso-ram-rocky9
```

**Credentials follow the storage secret convention.** The client owns none of its own: both the mongod connection and the UI's own session read `mongodb-secret` — the same Secret the StatefulSet consumes — through `secretKeyRef`, never through a literal. The Secret is applied before the workload from the source the environment declares for `mongodb`: the SOPS/Age store (`engine-private/secrets/<environment>/mongodb/credentials.enc.yaml`) when it is `sops`, the origin seed files (`mongodb-username`, `mongodb-password`) when it is `seed`. See [SOPS + Age Secret Management](../how-to/manage-secrets-with-sops.md).

**Auth mode is read from the cluster, not from the flags.** `packages/underpost-cli/manifests/mongodb` starts mongod with `--auth`; `packages/underpost-cli/manifests/mongodb-4.4` does not. Credentials sent to a server that enforces none are not ignored — the driver still runs SCRAM and the handshake fails — so the deployed StatefulSet's own mongod arguments select the kustomization: `packages/underpost-cli/manifests/deployment/mongo-express` with the admin pair, or `packages/underpost-cli/manifests/deployment/mongo-express-no-auth`, which drops it and keeps the UI's basic auth. Where no StatefulSet is deployed yet, `--mongodb4` selects the no-auth overlay and everything else the default auth-enabled one.

| Surface    | Value                                                                           |
| ---------- | ------------------------------------------------------------------------------- |
| Deployment | `mongo-express`                                                                 |
| Service    | `mongo-express-service` (ClusterIP, `8081`)                                     |
| NodePort   | `mongo-express-nodeport` (`32081`), applied only with `--node-port`             |
| Base URL   | `/mongo/`                                                                       |
| Upstream   | `mongodb-0.mongodb-service:27017`, with the remaining members read from the set |
| Secret     | `mongodb-secret` (`username`, `password`)                                       |

Without `--node-port` the UI stays inside the cluster, which is the intended default for an admin surface:

```bash
kubectl port-forward -n default svc/mongo-express-service 8081:8081
# http://localhost:8081/mongo/
```

---

## Image

**Command:** `node bin image [options]`

Manages Docker images: pull base images, build custom images, save/load into clusters, list, and remove.

```bash
node bin image --pull-base
node bin image --pull-base --path /home/dd/engine/src/runtime/express
node bin image --pull-base --kind --dev
node bin image --pull-base --kubeadm
node bin image --build --path ./src/runtime/express --image-name my-app:latest --podman-save --kubeadm
node bin image --ls
node bin image --rm my-image-id
node bin image --spec --namespace default
node bin image --pull-dockerhub underpost --kind
```

| Option                           | Description                                                    |
| -------------------------------- | -------------------------------------------------------------- |
| `--pull-base`                    | Ensure the baseline images on the host                         |
| `--build`                        | Build a Docker image using Podman                              |
| `--ls`                           | List all available Underpost Dockerfile images                 |
| `--rm <image-id>`                | Remove specified image                                         |
| `--spec`                         | Get cached list of container images used by all pods           |
| `--path <path>`                  | Dockerfile directory                                           |
| `--image-name <name>`            | Custom image name                                              |
| `--image-out-path <path>`        | Output path for tar image archive                              |
| `--dockerfile-name <name>`       | Custom Dockerfile name                                         |
| `--podman-save`                  | Export built image as tar file using Podman                    |
| `--pull-dockerhub <image>`       | Pull a Docker Hub image (use `underpost` for the engine image) |
| `--kind` / `--kubeadm` / `--k3s` | Load image into cluster                                        |
| `--node-name <name>`             | Target node for kubeadm/k3s                                    |
| `--namespace <name>`             | Kubernetes namespace (default: `default`)                      |
| `--reset`                        | Build without cache                                            |
| `--dev`                          | Development mode                                               |

---

## Default Configuration

### Configuration modules

Two modules at the root of a checkout hold the defaults. The package and the base template carry both. Each has one default export, `config`.

| Module                        | Owner           | Sections                                 | Where its defaults go                                                                                                                                                               |
| ----------------------------- | --------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `underpost.config.js`         | The app runtime | `client`, `ssr`, `server`                | `engine-private/conf/<deploy-id>/conf.<section>.json` (`node bin new --deploy-id`), and the manifest `underpost.config.<deploy-id>.js`                                              |
| `underpost.cluster.config.js` | The cluster     | `wireguard`, `event`, `cron`, `profiles` | `engine-private/deploy/conf.wireguard.json`, `conf.event.json`, and the `conf.cron.json` of the deployment `dd.cron` names (`node bin new --cluster`); `profiles` are read in place |

A deployment folder holds app configuration only. Each command writes a file only when it is missing; after that, change the file in `engine-private`.

### Conf manifest

**Command:** `node bin new --default-conf --deploy-id <deploy-id>`

Writes the conf manifest of a deployment. Reads `./engine-private/conf/dd-<conf-id>/` (`conf.server.json`, `conf.client.json`, `conf.ssr.json`) and writes `underpost.config.dd-<conf-id>.js`: the engine `underpost.config.js` with that configuration in place of its own. Like every `*.config.js` file, a manifest has one default export, `config`:

```js
const config = /**/ { client: {}, server: {}, ssr: {} /* ... */ }; /**/

export default config;
```

The generator replaces the text between the two `/**/` markers and keeps the rest of the file. It never changes the configuration the process imported. The cluster configuration has no manifest.

During generation, `env:` references from `conf.server.json` are preserved as plain `'env:KEY'` strings in the generated `underpost.config.dd-*.js` file. At runtime, `resolveConfSecrets()` in `conf.js` resolves these strings to `process.env.KEY` values when configurations are loaded via `loadConf()` or `loadConfServerJson()`.

```bash
node bin new --default-conf --deploy-id dd-core
node bin new --default-conf --deploy-id dd-cyberia
node bin new --default-conf --deploy-id dd-my-app
```

Special workflow IDs (via `--conf-workflow-id`) bypass the `dd-<conf-id>` convention:

```bash
node bin new --default-conf --conf-workflow-id dd-github-pages
node bin new --default-conf --conf-workflow-id template
```

- `dd-github-pages` — GitHub Pages configuration (sets host to `<username>.github.io`)
- `template` — cluster template with Valkey/MongoDB defaults

---

## Promote

**Command:** `node bin run promote --deploy-id <id> --env <environment> --traffic <blue|green> [options]`

Routes one deployment, or every routed one, to the colour that the command names. It never selects a colour: the
same command again changes nothing (`already-serving`). It changes no replica count.

```bash
node bin run promote --deploy-id dd-core --env development --traffic green --kind
node bin run promote --all --env production --traffic green --kubeadm     # every deployment of dd.routes
node bin run promote --deployment <deployment-id> --kubeadm               # the candidate colour of a descriptor
node bin run promote --deployment <deployment-id> --rollback --recover    # its previous colour
node bin run promote --deploy-id dd-core --env development --traffic green --dry-run --json
```

The promotion reads every target before the first change. It refuses a target that is not `initialized` (see
[Deployment state](#deployment-state)), a colour with no ready endpoint, and a production route change that no
deployment descriptor proves: the descriptor that deployed the colour, or with `--rollback` the previous deployment of
the descriptor, verifies the pods first. Each target is one operation: it takes the rollout lock of the target, then
reads it and plans; a target that already serves the colour ends with no stage. `--all` promotes the targets in the
order of their deploy IDs and stops at the first one that fails. After the route change, the promotion verifies that
the stable Service routes the colour. When the
verification fails, it routes back to the colour that served (`rolled-back`); when that colour no longer serves, it
keeps the record open (`recovery-required`).

| Option                                         | Description                                                                      |
| ---------------------------------------------- | -------------------------------------------------------------------------------- |
| `--deploy-id <id>`                             | One deployment; not with `--all`                                                 |
| `--all`                                        | Every deployment of `engine-private/deploy/dd.routes`                            |
| `--env <environment>`                          | `production`, `development` or `test`; required without `--deployment`           |
| `--traffic <colour>`                           | `blue` or `green`; required without `--deployment`                               |
| `--deployment <id>`                            | A deployment descriptor: its candidate colour, its deploy id and its environment |
| `--rollback`                                   | With `--deployment`: the previous colour of the descriptor                       |
| `--recover`                                    | Also starts from `inconsistent`; closes the stopped operation records on success |
| `--kind` / `--kubeadm` / `--k3s`               | Cluster type                                                                     |
| `--namespace <name>`, `--namespace-<resource>` | Namespace overrides                                                              |
| `--dry-run`                                    | Prints the plan of each target; changes nothing                                  |
| `--json`                                       | Prints the result as one JSON document                                           |

---

## Cron

**Command:** `underpost cron [deploy-list] [job-list] [options]` / `node bin cron [deploy-list] [job-list] [options]`

Manages cron jobs: execute directly, generate K8s CronJob manifests, or setup a deploy-id's start script.

### DD Cron File

The file `./engine-private/deploy/dd.cron` stores the default cron deploy-id (e.g. `dd-cron`). This deploy-id maps to a configuration directory at `./engine-private/conf/dd-<conf-id>/` containing a `conf.cron.json` file that defines scheduled jobs. `node bin new --cluster` writes both when they are missing, the jobs from the `cron` section of `underpost.cluster.config.js`.

### Cron Command Cycle

1. **Resolve deploy-id** — first entry of the `deploy-list` argument if provided, otherwise reads `./engine-private/deploy/dd.cron`
2. **Read conf.cron.json** — loads job definitions from `./engine-private/conf/dd-<conf-id>/conf.cron.json`, narrowed to the `job-list` argument when one is given
3. **Setup deploy start** — updates `package.json` start script and generates K8s CronJob YAML manifests into `./manifests/cronjobs/dd-<conf-id>/`
4. **Apply to cluster** — deletes the targeted CronJobs, ensures the container image is loaded on the cluster, syncs engine to kind-worker if using `--kind`, then runs `kubectl apply -f` on each generated manifest
5. **Create immediate jobs** — when `--create-job-now` is set, creates a one-off Job from each targeted CronJob via `kubectl create job <name>-now --from=cronjob/<name>`, always after the apply step. A CronJob missing from the cluster is warned and skipped

### Usage

```bash
# Direct execution — run jobs immediately
underpost cron dd-cron dns
underpost cron dd-cron backup --git
underpost cron dd-cron dns,backup
node bin cron dd-cron dns --dev

# Generate K8s CronJob manifests
node bin cron --generate-k8s-cronjobs --dev
node bin cron --generate-k8s-cronjobs --namespace production --dev

# Generate + apply to cluster (--apply alone implies manifest mode; it never runs a job)
node bin cron --generate-k8s-cronjobs --apply --kind --dev
node bin cron --apply --kubeadm
node bin cron --generate-k8s-cronjobs --apply --k3s --image custom:latest

# Apply one job of one deploy-id, leaving the other CronJobs untouched
node bin cron dd-cron vultr --apply --kubeadm

# Apply + create immediate jobs — the work runs in a cluster pod, not in this shell
node bin cron --generate-k8s-cronjobs --apply --create-job-now --kind --dev

# Run an already-published CronJob now, without republishing it
node bin cron dd-cron vultr --create-job-now --kubeadm

# Pin the CronJob pods to the node that carries the /home/dd/engine hostPath
node bin cron dd-cron --setup-start --apply --kubeadm --node-name localhost.localdomain

# Setup deploy start (update package.json + generate manifests)
# --setup-start is a flag; the deploy-id is the deploy-list argument
node bin cron --setup-start
node bin cron dd-cron --setup-start --git --apply
node bin cron dd-my-app --setup-start --namespace staging

# Dry run
node bin cron dd-cron dns --dry-run
underpost cron dd-cron backup --git

# Pre-script commands
node bin cron --generate-k8s-cronjobs --apply --cmd "cd /home/dd/engine && node bin app load --env production --args deploy-id=dd-core" --kind --dev
```

### Options

| Option               | Description                                             |
| -------------------- | ------------------------------------------------------- |
| `--dev`              | Development mode (`node bin` instead of `underpost`)    |
| `--kind`             | Kind cluster context                                    |
| `--k3s`              | K3s cluster context                                     |
| `--kubeadm`          | Kubeadm cluster context                                 |
| `--git`              | Pass `--git` flag to job execution                      |
| `--namespace <name>` | Namespace (default: the operations namespace)           |
| `--image <name>`     | Custom container image                                  |
| `--node-name <node>` | Pin CronJob pods to one node (`kubernetes.io/hostname`) |
| `--cmd <command>`    | Pre-script commands before cron execution               |
| `--create-job-now`   | Run each CronJob now as a cluster Job (after `--apply`) |
| `--dry-run`          | Preview jobs without executing                          |
| `--apply`            | Generate and apply manifests via `kubectl`              |
| `--setup-start`      | Update `package.json` start script, then generate+apply |

### Available Job Types

| Job ID   | Description        | Deploy ID Source                           |
| -------- | ------------------ | ------------------------------------------ |
| `dns`    | DNS record updates | `dd.cron`                                  |
| `backup` | Database backups   | each deploy of `dd.routes` with a database |

### Conf Cron JSON Format

Located at `./engine-private/conf/dd-<conf-id>/conf.cron.json`:

```json
{
  "jobs": {
    "dns": {
      "enabled": true,
      "expression": "*/5 * * * *"
    },
    "backup": {
      "enabled": true,
      "expression": "0 0 * * *"
    }
  }
}
```

Each enabled job generates a Kubernetes CronJob YAML manifest at `./manifests/cronjobs/dd-<conf-id>/dd-<conf-id>-<job>.yaml`.

### Cron Integration With Sync

The `sync` command automatically triggers cron setup when `--deploy-id-cron-jobs` is not set to `none`:

```bash
node bin run sync --deploy-id dd-my-app --env development --kind
```

This runs `node bin cron <cron-deploy-id> --setup-start --apply` with the resolved cluster flags, applying cron manifests as part of the full deployment sync cycle. `--cmd-cron-jobs <cmd>` reaches it as `--cmd <cmd>`: the commands each CronJob runs before its jobs.

The cron deploy-id is independent of the deploy-id being synced: `--deploy-id-cron-jobs <id>` when given, otherwise `cronDeployIdResolve()` (`engine-private/deploy/dd.cron`) — the same helper `cron --setup-start` falls back to on its own, so both paths resolve identically.

---

## Sync

**Command:** `node bin run sync --deploy-id <deploy-id> --env <environment> [options]`

Synchronizes one deployment in one environment: the image on the nodes, the timezone, the cron jobs, the host and
application configuration, the SSR views and the manifests, then the colour that takes no traffic, its readiness and
its promotion. The target must be `initialized` (see [Deployment state](#deployment-state)). `--init` is the first
deployment: it runs the same stages on a target that routes no colour, and refuses a target that routes one.

The run is one operation under the rollout lock of the deployment. It takes the lock first, with no wait: a second
operation on the same target is refused and names the holder. Under the lock it reads the state of the target,
plans and records the plan. A refusal of the plan changes nothing and ends the record as `failed-before-change`.

Every rollout runs from a deployment descriptor (see [Descriptors](#deployment-targets-and-operations)). With no
`--deployment`, an `init` and a sync make the descriptor under the same lock. A production one is immutable: the
rollout plans it from the catalog (`capabilities.build`), resolves it and builds the staged image (stages `plan`,
`resolve`, `build`), reads the target again, then configures it (`configure`). A development or test one is
ephemeral: the rollout plans it, resolves its sources and records the image and the start command of its pods (stages
`plan`, `resolve`, `configure`). A target that changed while the descriptor was made stops the operation before the
first change. The descriptor moves through `applied`, `ready`, `promoted` and `verified` with the rollout, and every
deploy command of the rollout names it. `--deployment <id>` runs a descriptor that another use case made and left
`configured`; a `verified` one is reconciled by `deploy`. A production rollout takes no `--image` and no `--cmd`; an
ephemeral one records the ones it gets.

```bash
node bin run sync --deploy-id dd-core --env development --kind
node bin run sync --init --deploy-id dd-test --env production --kubeadm              # first deployment; makes its descriptor
node bin run sync --deploy-id dd-test --env production --kubeadm                     # makes its descriptor
node bin run sync --deploy-id dd-core --env production --deployment <deployment-id> --kubeadm
node bin run sync --deploy-id dd-my-app --env development --kind --deploy-id-cron-jobs dd-cron
node bin run sync --deploy-id dd-my-app --env test --k3s --namespace apps
node bin run sync --deploy-id dd-static --env development --image localhost/dd-static:dev --kubeadm
node bin run sync --deploy-id dd-core --env development --dry-run --json            # the plan; changes nothing
node bin run sync --deploy-id dd-core --env development --render-only --replicas 1  # the manifests; reaches no cluster
```

The pod count comes from the first source that names one. The result names the source (`replicasFrom`). No command
has a default count: a target with no source is refused before any change.

| Order | Source                                                               | `replicasFrom`     |
| ----- | -------------------------------------------------------------------- | ------------------ |
| 1     | `--replicas <n>`                                                     | `--replicas`       |
| 2     | The deployment descriptor (`rollout.replicas`)                       | `deployment`       |
| 3     | The rollout profile of the catalog (`capabilities.rollout.replicas`) | `profile`          |
| 4     | A first deployment: `capabilities.rollout.baselineReplicas`          | `profile-baseline` |
| 4     | A re-deployment: the pods of the colour that serves                  | `serving-colour`   |

The stages run in this order: `image`, `timezone`, `cron`, `host-config`, `app-config`, `ssr`, `manifest-render`,
`gateway`, `fallback`, `candidate-apply`, `readiness`, `promotion`, `tls`, `post-verify`. A stage that
the target does not need is recorded as skipped, with its reason. `--dry-run` prints the stages.

When **no colour serves** (a `--recover` run on a target whose routed colour serves nothing), before `sync` applies the target colour's `deployment.yaml`, it enforces the same no-backend checkpoint as `run cluster`: it builds (or reuses, with `--skip-full-build`) configured SSR assets, syncs them into `underpost-gateway`, applies only the target-colour Gateway/HTTPRoute configuration, and requests every `maintenanceDefault` fallback. Each response must preserve a 502/503/504 status and exactly match the configured document. Only then does sync execute its existing `--disable-update-proxy` workload apply, readiness monitor and final traffic reconciliation.

On a **re-deploy the checkpoint is skipped**, and `sync` logs `Live colour serving; holding traffic until the target colour is Ready`. Publishing a route to a colour that has no workload yet is what proves the fallback, so running it against a host that is already serving would take that host down for the whole image pull and rollout. A colour counts as serving only when it is both routed and still has a ready endpoint — a route naming a colour whose workload is gone is a dead route, not traffic, and the checkpoint still runs. This is the same gate `run instance` uses, from one shared predicate.

The re-deploy ordering is therefore:

1. Manifests and SSR assets are rebuilt; the live colour keeps every request.
2. The target colour's workload is applied with `--disable-update-proxy`, so routes are untouched while it rolls out.
3. Readiness is monitored on the target colour.
4. `switchTraffic` regenerates the routes against the target colour and applies them in place — the single, atomic hand-over.

| Option                              | Description                                                                                                                                                                                                                                                               |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--deploy-id <id>`                  | One deployment; required                                                                                                                                                                                                                                                  |
| `--env <environment>`               | `production`, `development` or `test`; required without `--deployment`                                                                                                                                                                                                    |
| `--deployment <id>`                 | A `configured` deployment descriptor. Without it, the sync makes one. Not with `--image` or `--cmd`                                                                                                                                                                       |
| `--kind` / `--kubeadm` / `--k3s`    | Cluster type                                                                                                                                                                                                                                                              |
| `--namespace <name>`                | Kubernetes namespace override                                                                                                                                                                                                                                             |
| `--init`                            | The first deployment of a target that routes no colour                                                                                                                                                                                                                    |
| `--replicas <n>`                    | Pods of the colour to deploy; else the deployment, the rollout profile, then the colour that serves                                                                                                                                                                       |
| `--render-only`                     | Writes the manifests and reaches no cluster; without `--replicas` it takes the count of the rollout profile                                                                                                                                                               |
| `--recover`                         | Also starts from `inconsistent`; closes the stopped operation records on success                                                                                                                                                                                          |
| `--deploy-id-cron-jobs <deploy-id>` | Cron deploy-id to set up (defaults to `dd.cron`; `none` skips cron setup)                                                                                                                                                                                                 |
| `--cmd-cron-jobs <cmd>`             | Pre-script commands before cron execution, forwarded to `cron --setup-start --apply` as `--cmd`                                                                                                                                                                           |
| `--timezone <tz>`                   | Set timezone for the deployment; `none` skips it                                                                                                                                                                                                                          |
| `--dry-run` / `--json`              | Prints the plan; changes nothing / prints the result as one JSON document                                                                                                                                                                                                 |
| `--image-pull-policy <policy>`      | Override container `imagePullPolicy` in the generated `deployment.yaml` (`Always`, `IfNotPresent`, `Never`). Defaults to `Never` for `localhost/` images and `IfNotPresent` otherwise. Forwarded to `deploy --build-manifest` and the subsequent `switchTraffic` rebuild. |

---

## Deploy Job

**Command:** `node bin run deploy-job [<script>] [options]`

Replaces the Pod of a name with a new one, applies it and waits for its status. The environment of the container is
the host store. The command prints the manifest with each environment value redacted. `--dry-run` prints that manifest
and changes nothing.

```bash
node bin run deploy-job --pod-name my-job --image-name my-app:latest --args "npm test" --dry-run
node bin run deploy-job --pod-name my-job --image-name my-app:v1 --tty --stdin --restart-policy Never
node bin run deploy-job --pod-name my-job --image-name my-app:v1 --volume-host-path /home/dd/data --volume-mount-path /data
node bin run deploy-job --pod-name my-job --image-name my-app:v1 --host-aliases "127.0.0.1=foo.local,bar.local;10.1.2.3=baz.remote"
```

| Option                         | Description                                                                             |
| ------------------------------ | --------------------------------------------------------------------------------------- |
| `--pod-name <name>`            | The Pod name (default: `deploy-job`)                                                    |
| `--image-name <name>`          | The container image                                                                     |
| `--args <lines>`               | Comma-separated script lines the command runs                                           |
| `--cmd <cmd>`                  | Comma-separated command of the container (default: `/bin/bash -c`)                      |
| `--namespace <name>`           | Kubernetes namespace override                                                           |
| `--tty` / `--stdin`            | Enables a TTY / keeps STDIN open                                                        |
| `--restart-policy <policy>`    | Restart policy (default: `Never`)                                                       |
| `--runtime-class-name <name>`  | Runtime class name                                                                      |
| `--image-pull-policy <policy>` | Image pull policy (default: `IfNotPresent`)                                             |
| `--kind-type <kind>`           | Kubernetes kind of the manifest (default: `Pod`)                                        |
| `--api-version <version>`      | Kubernetes API version of the manifest                                                  |
| `--labels <labels>`            | Comma-separated key-value pairs (e.g., `app=my-app,env=prod`)                           |
| `--claim-name <name>`          | PVC claim name of the volume                                                            |
| `--volume-host-path <path>`    | Host path of the volume                                                                 |
| `--volume-mount-path <path>`   | Container mount path                                                                    |
| `--volume-type <type>`         | hostPath type (`Directory`, `File`, …)                                                  |
| `--host-network`               | Uses host networking                                                                    |
| `--host-aliases <aliases>`     | Pod `/etc/hosts` entries: semicolons separate entries, `=` separates IP from host names |
| `--monitor-status <status>`    | The status to wait for (default: `Running`)                                             |
| `--logs`                       | Follows the logs once the status is reached                                             |
| `--dry-run`                    | Prints the redacted manifest; changes nothing                                           |

---

## Observability and Events

**Commands:** `node bin monitor --observability`, `node bin event [event-id] [options]`

One cluster-scoped stack — Prometheus, Alertmanager, the Blackbox Exporter and Grafana — provisioned entirely from configuration that already exists. Scrape targets come from each deploy's `conf.server.json`; probe targets, alert rules and the Alertmanager route come from the event registry in `packages/underpost-cli/src/cli/event.js`, which also holds the remediation handler each alert triggers.

Two WireGuard events ship with it: `wireguard-server-down` (one probe per registered hub, each repaired through the hub's external SSH endpoint so the failed tunnel is not in the repair path) and `wireguard-spoke-down` (one probe per peer of this node's hub, each repaired locally or over its own LAN SSH). Both also carry the notification routes declared in `engine-private/deploy/conf.event.json`.

```bash
# Deploy or converge the whole stack (idempotent)
node bin monitor --observability

# Refresh scrape config + alert rules and reload the running components in place
node bin monitor --sync-prom

# Same stack, through the cluster command
node bin cluster --prom
node bin cluster --grafana

# Pin every stack workload to one node, and name the cluster runtime
node bin monitor --observability --node-name kind-worker --kind
node bin monitor --observability --k3s

# Kubernetes metrics-server (kubectl top / HPA); bundled on K3s, so skipped there
node bin monitor --metrics-server

# Cockpit KVM dashboard on this host (port 9090)
node bin monitor --cockpit
node bin monitor --cockpit-stop

# Events
node bin event --list
node bin event wireguard-server-down --deploy   # provision its probes, rule and route
node bin event wireguard-spoke-down --dry-run  # rehearse the repair of every registered spoke
node bin event wireguard-spoke-down --e2e-test # break, detect, repair and verify the notification for real
node bin event wireguard-server-down --e2e-test --nodes vultr
node bin event --serve                      # run the Alertmanager webhook receiver on this node
```

| Piece                  | Where it runs                                                      |
| ---------------------- | ------------------------------------------------------------------ |
| Prometheus 9090        | Cluster — scrapes runtimes, Envoy 19001, probes                    |
| Alertmanager 9093      | Cluster — routes `underpost_event` alerts                          |
| Blackbox Exporter 9115 | Cluster — ICMP / TCP / HTTP probes                                 |
| Grafana 3000           | Cluster — provisioned datasource and dashboards                    |
| Event dispatcher 39099 | Host — remediation needs the engine checkout and the SSH key store |

Prometheus discovers the pods of each `express` and `static` deploy, and scrapes `/metrics` on their internal port. No public address serves it. Which deploys those come from defaults to the cron deploy in `dd.cron` **plus** every deploy in `dd.routes` — the set `loadCronDeployEnv()` loads — so the cron deploy is not the one unmonitored runtime on the cluster. The Envoy data plane is discovered by pod label rather than named, because Envoy Gateway generates its Deployment name per GatewayClass. The webhook always carries a bearer token, minted on first provisioning into the host configuration store and projected into the cluster as the `alertmanager-webhook` Secret.

The stack runs on kubeadm, Kind and K3s. The one runtime-dependent value is the host address Alertmanager delivers to: on kubeadm and K3s the node's `InternalIP` is the machine, while on Kind it is a Docker container, so the bridge gateway is used instead.

Full reference: [Observability and Events](../how-to/run-observability-and-events.md).

---

## Baremetal Node Commissioning & Join

**Command:** `node bin baremetal <workflow-id> [options]`

A node joins the cluster only in the `cluster-reconciled` stage of its commissioning: see
[Commission a Rocky Node](../how-to/manage-baremetal-hosts.md#commission-a-rocky-node). The signed plan names the
membership operation: `none`, `join-worker` or `join-control-plane`, with the topology `baremetal-kubeadm` and the
fingerprint of the cluster (the UID of `kube-system`). The authority runs it as typed executor requests:

| Request          | Node                   | What it does                                                                             |
| ---------------- | ---------------------- | ---------------------------------------------------------------------------------------- |
| `cluster-member` | the control-plane node | The membership of a node, the cluster endpoints, certificate names and versions          |
| `cluster-token`  | the control-plane node | Issues a 15-minute token for one node, or revokes it by id                               |
| `cluster-token`  | the control-plane node | Gives a node the role `worker`, or removes a worker with no workload                     |
| `cluster-join`   | the node               | Joins: `packages/underpost-cli/scripts/kubeadm-node-setup.sh` with a root-only join file |
| `cluster-join`   | the node               | Leaves (`leave-worker`): the kubeadm reset of a worker that the control plane removed    |

The token goes in the request body only. The record holds its id, its expiry and its revocation. The authority
revokes the token after the join, also when the join fails. The stage passes only when the API server reports the node
`Ready` in the expected role. A control-plane join also takes the uploaded certificate key, and the revocation deletes
the `kubeadm-certs` Secret.

Each request first proves the cluster: the UID of `kube-system` on the control-plane node must be the fingerprint of
the plan. The join uses the `cluster-info` endpoint of the cluster. The authority blocks the stage, before any token
exists, when that endpoint is a loopback name, when the API server certificate lacks its name, when `kube-proxy`
reaches another endpoint, or when an IPv4 endpoint is not the management address of the control plane. A cluster
initialized with `--control-plane-endpoint=localhost.localdomain:6443` stops here: the endpoint stage of
[Cluster lifecycle](#cluster-lifecycle) moves it.

The roles: `cluster-membership-issuer` holds `cluster.membership-token` and `cluster.membership-read`, for the binding
of the control-plane node with the actions `cluster-token` and `cluster-member`. `cluster-membership-joiner` holds
`cluster.membership-join` and `cluster.host`, for the binding of the joining node with the action `cluster-join`.

`kubeadm-node-setup.sh` takes no join command and edits no `/etc/hosts`. Before the join it checks that the endpoint
resolves to no loopback address and answers on TCP. It installs the exact versions of the join file with
`cluster --init-host --kubeadm --kubernetes-version <v> --crio-version <v>`, and stops when the installed packages
are not the pins. The `cri-o` repository excludes `cri-o`, so a host update moves it no more than kubelet. Then
`cluster --config` configures the host as it does on a control plane: SELinux, swap, sysctl and the firewall ports of the
cluster. It is safe to run again on a node that joined. A failed
join is fatal and leaves the state of the attempt for inspection: no implicit `kubeadm reset`. `baremetal --unenroll`
resets it: see [Take a worker out of the cluster](../how-to/manage-baremetal-hosts.md#take-a-worker-out-of-the-cluster).
A failed `cluster --init-host` is fatal. The script refuses a K3s node, and `k3s-node-setup.sh` refuses a kubeadm node.

Rocky bare-metal images persist `SELINUX=enforcing`, restore SSH and sudoers contexts in the install root, and request a complete first-boot relabel. The initial boot can take longer and may reboot once before SSH becomes reachable. Custom SSH ports are registered as `ssh_port_t` before `sshd` starts. Node.js 24 comes from the signed AppStream module; an NVM binary below `/root` or `/home` is not used by systemd services.

---

## Common Options

| Option                           | Scope     | Description                                      |
| -------------------------------- | --------- | ------------------------------------------------ |
| `--env <environment>`            | Run       | The environment of a runner; `--dev` is refused  |
| `--kind` / `--kubeadm` / `--k3s` | Cluster   | Cluster type                                     |
| `--namespace <name>`             | Cluster   | Kubernetes namespace                             |
| `--node-name <name>`             | Cluster   | Target node                                      |
| `--labels <k=v,...>`             | Cluster   | Workload labels (deploy-job)                     |
| `--dry-run`                      | Cluster   | Preview commands without applying                |
| `--remove`                       | Cluster   | Clear/teardown resources                         |
| `--replicas <n>`                 | Deploy    | Replica count                                    |
| `--force`                        | Git       | Force push                                       |
| `--pod-name <name>`              | Container | Pod name                                         |
| `--image-name <name>`            | Container | Docker image                                     |
| `--volume-host-path <path>`      | Container | Host directory                                   |
| `--volume-mount-path <path>`     | Container | Container mount path                             |
| `--claim-name <name>`            | Container | PVC name                                         |
| `--host-network`                 | Container | Use host networking                              |
| `--tls`                          | Deploy    | Enable TLS                                       |
| `run get-traffic [hosts] --env`  | Run       | Live colour and public probes of each deployment |
| `run expose <partial-name>`      | Run       | Expose matching Services, falling back to Pods   |
| `--etc-hosts`                    | Deploy    | Modify /etc/hosts for local DNS                  |
| `--build`                        | Build     | Trigger build                                    |
| `--reset`                        | Cluster   | Reset cluster state; see [Cluster](#cluster)     |

## Prerequisites

- Kubernetes cluster running (Kind/Kubeadm/K3s)
- `kubectl` configured
- Docker available
- `GITHUB_USERNAME` environment variable set
- `./engine-private/deploy/dd.routes` populated with deploy-ids (format: `dd-<conf-id>,dd-<conf-id>,...`)
- `./engine-private/deploy/dd.cron` populated with cron deploy-id (format: `dd-<conf-id>`)
- Per-deploy `.env.*` files in `./engine-private/conf/dd-<conf-id>/` with required secret values (see [Credential Security](#credential-security))

---

## Image build dev/prod variants

When an instance config (`conf.instances.json`) declares `runtime: "<name>"`, `node bin run instance-build-manifest` copies a Dockerfile from `src/runtime/<name>/`:

- **production (default):** uses `src/runtime/<name>/Dockerfile`.
- **`--dev`:** prefers `src/runtime/<name>/Dockerfile.dev`, falls back to `Dockerfile` if the dev variant is absent (with a warning).

`Dockerfile.dev` is a full Dockerfile — not an overlay. Each runtime owns the contract between its dev image and its prod image (debug build flags, extra tooling, default ports, etc.). The Cyberia stack ships two reference variants:

| Runtime          | Dev variant tweaks                                                                                                              |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `cyberia-server` | Go build with `-gcflags="all=-N -l"` (debugger-friendly), runtime image keeps `procps-ng`, `strace`, `lsof`, `vim-minimal`      |
| `cyberia-client` | Emscripten WASM build with `BUILD_MODE=DEBUG` (DWARF symbols, asserts), default `CYBERIA_PORT=8082`, `CYBERIA_MODE=development` |

See Deploy custom instance to K8S for the full contract.

---

## Process execution model (`shellExec` / `shellCd`)

The CLI executes shell commands through `packages/underpost-cli/src/server/runtime/process.js`. The module ships a backward-compatible, hardened wrapper around `shelljs.exec` plus a process-wide signal-forwarding controller. Code paths that need deterministic CI behavior should opt into the strict modes.

### `shellExec(cmd, options)`

```js
import { shellExec, ShellExecError } from '../server/runtime/process.js';

// 1. Default: FAIL-FAST. A non-zero exit throws ShellExecError carrying
//    cmd, code, stdout, stderr. The uncaught throw propagates to the
//    workflow step, which exits non-zero. This is the right behaviour
//    for the vast majority of call sites — kubectl, git, docker, npm,
//    go, ssh — where a silent failure would corrupt later steps.
shellExec('kubectl apply -f deploy.yaml');

// 2. Hermetic cwd: runs the command in the given directory without
//    mutating the shelljs/global cwd. Snapshot + restore.
shellExec('npm ci', { cwd: '/home/dd/engine' });

// 3. silentOnError: opt-out of the fail-fast default. Use ONLY for
//    existence checks and other places where a non-zero exit is a
//    valid answer (not an error). The returned ShellString has the
//    usual .code/.stdout/.stderr; the caller decides what to do.
const probe = shellExec('docker compose version', { silent: true, silentOnError: true });
if (probe.code === 0) return; // Docker Compose is installed: nothing to do.
```

| Option              | Type     | Behaviour                                                                                                                                                                               |
| ------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `silent`            | boolean  | Suppress child stdout/stderr to the parent terminal.                                                                                                                                    |
| `async`             | boolean  | Run asynchronously. Use with a `callback`.                                                                                                                                              |
| `stdout`            | boolean  | Return the captured stdout string instead of the `ShellString` result object.                                                                                                           |
| `disableLog`        | boolean  | Skip the `[process] cmd …` info log line.                                                                                                                                               |
| `callback`          | function | Async callback `(code, stdout, stderr) => void` when `async: true`. Bypasses fail-fast — the callback owns its own error handling.                                                      |
| **`silentOnError`** | boolean  | Opt OUT of the fail-fast default. Non-zero exit returns the `ShellString` instead of throwing. Use for existence checks (`test`, `which`, `kubectl get` when missing is a valid state). |
| **`cwd`**           | string   | Run the command in this directory. Snapshot + restore — does NOT leak into the process.                                                                                                 |

### `ShellExecError`

Subclass of `Error` with `cmd`, `code`, `stdout`, `stderr` fields. Catch it in CI orchestration paths to map shell failures onto structured workflow output. Re-throw to abort the parent step.

### Signal propagation

`ProcessController.init()` (called from the engine bootstrap) registers handlers for `SIGINT`, `SIGTERM`, `SIGHUP`, and the other signals listed in `ProcessController.SIG`. On a terminating signal it:

1. Forwards `SIGTERM` to every tracked child process (`ProcessController.children`).
2. Waits 5 seconds for clean exit, then escalates to `SIGKILL`.
3. On `SIGINT` (Ctrl+C), the parent itself exits with code 130 after a 200ms grace window — long enough for children to start cleanup, short enough that interactive shells feel responsive.

This is the K8S-friendly model: pods receive `SIGTERM` from kubelet on shutdown and have `terminationGracePeriodSeconds` (default 30s) to exit cleanly. The parent process now propagates that signal to every shellExec'd child so cleanup hooks fire reliably.

### `shellCd`

`shellCd(path)` mutates the shelljs global cwd. Prefer `shellExec(cmd, { cwd })` for one-shot directory-scoped commands; reserve `shellCd` for the outermost driver where the cwd is intentionally persistent across many calls. Two concurrent `shellExec` calls each passing different `cwd` options are safe; two concurrent flows that interleave `shellCd` plus bare `shellExec` will race.

### Usage guidance

- **Default (fail-fast):** just call `shellExec(cmd)` — non-zero exits throw and the failure propagates to the workflow.
- **Existence checks:** add `silentOnError: true` and inspect `result.code`. Examples in the codebase: `Underpost.kubectl.get` (no pods is OK), `getCurrentTraffic` (no HTTPProxy yet is OK), `docker compose version` (installed → skip the install), `test -x …` and `which …` probes.
- **Async path:** `callback: fn` already owns its error handling; the fail-fast throw does not apply when a callback is provided.

---

## Runtime lifecycle ownership (Cyberia)

Runtime processes own their own lifecycle. **No process orchestrated by `underpost` accepts an executable shell command as a runtime argument.**

### Lifecycle event model

| Event                 | Where it happens                                      | What observes it                                                                                        |
| --------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| **start**             | Container starts                                      | `lifecycle.postStart.exec` (K8S native) — stamps `…-initializing-deployment`                            |
| **runtime ready**     | Listening socket binds inside the runtime process     | `readinessProbe` (TCP socket) in the deployment YAML — K8S marks pod `Ready: True`                      |
| **runtime crash**     | Runtime exits non-zero or panics                      | K8S CrashLoopBackOff. The pod's Ready condition stays `False`; the orchestrator never marks it running. |
| **terminate**         | K8S sends SIGTERM (scale-down, rolling update, evict) | `lifecycle.preStop.exec` (K8S native) — stamps `…-stopping-deployment`                                  |
| **orchestrator gate** | `Underpost.monitor.checkDeploymentReadyStatus`        | Reads `status.conditions[type=Ready].status == "True"` via `kubectl get pod -o json`                    |

The result:

- A crashed runtime exits non-zero → kubelet CrashLoopBackOff → `Ready` stays `False` → orchestrator gate never opens.
- A node whose CNI is down cannot create the pod sandbox. After six `FailedCreatePodSandBox` events the orchestrator fails and names the node and the last kubelet message.
- The orchestrator queries kubelet via `kubectl get pod -o json` — the authoritative source of pod readiness.

---

## GitHub Actions failure propagation

A CD workflow sends one signed request to the executor of the host (`packages/underpost-cli/bin/request.js`). The
executor runs the deploy script of the request and returns its exit code in the result. The request client exits with
that code, so the job step fails with the script.

Each deploy script starts with `set -euo pipefail`. A root step uses `as_root` (`deploy/lib/config.sh`): under the
executor it runs the command directly, and for an operator it runs it through `sudo -n`.

```bash
as_root /bin/bash -lc "cd $ENGINE_ROOT && node bin run deploy --deployment $DEPLOYMENT_ID --deploy-id $DEPLOY_ID --env $DEPLOY_ENV"
```

`bash -lc "cmd"` exits with the exit code of `cmd`; `as_root` keeps that code; `set -e` stops the script. The Node
link of the chain is automatic: `shellExec` is fail-fast by default, so a subprocess that exits non-zero throws
`ShellExecError`. Uncaught, it becomes a non-zero `process.exit`.

The end-to-end chain:

```
shell command in pod / VM
    ↓ (non-zero exit)
shellExec(cmd)   // fail-fast by default
    ↓ (throws ShellExecError)
node bin run … (uncaught)
    ↓ (process.exit non-zero)
bash -lc "node bin run …"
    ↓ (exits non-zero)
as_root bash -lc
    ↓ (exits non-zero)
set -e in the deploy script
    ↓ (script exits non-zero)
executor of the host
    ↓ (the result carries the exit code)
bin/request.js
    ↓ (exits with the code)
GitHub Actions job
    ↓ (workflow step fails)
```

If one link drops the exit code, the chain fails silently above it. The fail-fast `shellExec` closes the bottom link;
`set -euo pipefail` closes the script link. Audit checklist for new CI flows:

- [ ] Every deploy script starts with `set -euo pipefail`.
- [ ] Every `shellExec` in deploy / CI paths uses the fail-fast default. Reserve `silentOnError: true` for explicit existence checks.
- [ ] Every long-running runtime exits non-zero on startup failure (no silent recoveries).
- [ ] Every K8S deployment has a `readinessProbe` so kubelet observes runtime readiness; never rely on in-container shell hooks for the orchestrator's "running" signal.
