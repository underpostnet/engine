# Deploy Custom Instance to Kubernetes

## Overview

This guide covers how to deploy custom application instances to Kubernetes using the Underpost CLI. The `run instance` command allows you to deploy containerized applications with custom configurations, manage traffic routing, and perform blue-green deployments.

## Table of Contents

- [Prerequisites](#prerequisites)
- [Configuration File Structure](#configuration-file-structure)
- [Path-based multi-instance deployments](#path-based-multi-instance-deployments)
- [Core Commands](#core-commands)
- [Deployment Workflow](#deployment-workflow)
- [Advanced Usage](#advanced-usage)
- [Traffic Management](#traffic-management)
- [Troubleshooting](#troubleshooting)

## Prerequisites

- Kubernetes cluster (Kind, Kubeadm, or K3s)
- Underpost CLI installed (`npm install -g underpost`)
- Docker or Podman for image management
- Valid configuration file at `./engine-private/conf/<deploy-id>/conf.instances.json`

## Configuration File Structure

Create a configuration file at `./engine-private/conf/<deploy-id>/conf.instances.json`:

```json
[
  {
    "id": "app-instance-1",
    "runtime": "my-runtime",
    "host": "myapp.example.com",
    "path": "/",
    "image": "underpost/underpost-engine:latest",
    "fromPort": 8080,
    "toPort": 8080,
    "cmd": {
      "development": [
        "underpost state set container-status dd-myapp-app-instance-1-development-initializing-deployment",
        "node server.js"
      ],
      "production": [
        "underpost state set container-status dd-myapp-app-instance-1-production-initializing-deployment",
        "node server.js"
      ]
    },
    "volumes": [
      {
        "volumeMountPath": "/app/data",
        "claimName": "app-data-pvc"
      }
    ],
    "metadata": {
      "description": "Primary application instance"
    }
  }
]
```

### Configuration Parameters

| Parameter        | Type   | Description                                                                                                                                                                                                                             |
| ---------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`             | string | Unique identifier for the instance                                                                                                                                                                                                      |
| `runtime`        | string | (Optional) Dockerfile source dir under `src/runtime/<runtime>/Dockerfile` used by `instance-build-manifest`. Omit when the image is pre-built/pulled.                                                                                   |
| `host`           | string | Domain name for the instance                                                                                                                                                                                                            |
| `path`           | string | URL path prefix (default: `/`)                                                                                                                                                                                                          |
| `redirect`       | string | (Optional) URL the edge answers plain requests with (`301`). See [Redirect of plain requests](#redirect-of-plain-requests).                                                                                                             |
| `servicePaths`   | array  | (Optional) Path prefixes under `path` that a `redirect` instance still answers itself.                                                                                                                                                  |
| `image`          | string | Docker image to deploy (optional, defaults to `underpost/underpost-engine`)                                                                                                                                                             |
| `fromPort`       | number | Container port to expose (production)                                                                                                                                                                                                   |
| `toPort`         | number | Target port mapping (production)                                                                                                                                                                                                        |
| `fromDebugPort`  | number | Container port to expose in development/`--dev` mode (optional, falls back to `fromPort`)                                                                                                                                               |
| `toDebugPort`    | number | Target port mapping in development/`--dev` mode (optional, falls back to `toPort`)                                                                                                                                                      |
| `cmd`            | object | `{development: string[], production: string[]}` — array of shell commands joined by the runner. Supports the `{{grpc-service-dns}}` template.                                                                                           |
| `lifecycle`      | object | K8S `lifecycle` hooks (`postStart`, `preStop`) plus the per-instance `imagePullPolicy` extension (see [imagePullPolicy](#imagepullpolicy--per-instance-override-extension)). May be env-scoped (`{development, production}`) or shared. |
| `readinessProbe` | object | K8S `readinessProbe` — see [Lifecycle, readiness, and liveness](#lifecycle-readiness-and-liveness--moving-status-hooks-out-of-cmd). May be env-scoped.                                                                                  |
| `livenessProbe`  | object | K8S `livenessProbe`. May be env-scoped.                                                                                                                                                                                                 |
| `volumes`        | array  | Volume mount configurations                                                                                                                                                                                                             |
| `metadata`       | object | Additional metadata                                                                                                                                                                                                                     |

### `cmd` conventions

`cmd[env]` is an array of shell strings. The runner joins them with `&&` and executes the result as the container's command. Two conventions every instance should follow:

1. **Container-status lifecycle**. Stamp `initializing` and `stopping` from `lifecycle.postStart.exec` / `lifecycle.preStop.exec` hooks (see the next subsection) — never inside the `cmd` chain. The `running` state is owned by Kubernetes: when the `readinessProbe` succeeds the pod's `status.conditions[Ready]` flips to True, and the orchestrator reads that condition directly. The runtime process must never shell out to a wrapper command after starting; if it cannot bind its listening socket it must exit non-zero, which surfaces as CrashLoopBackOff.

2. **Image-baked CLI**. The runtime image must already include the `underpost` CLI; do **not** `npm install -g underpost` in `cmd`. The Dockerfile installs it from `underpost-cli.tgz`, the engine package staged into the build context (see `src/runtime/cyberia-server/Dockerfile` and `src/runtime/cyberia-client/Dockerfile`).

### `runtime` field and Dockerfile resolution

When you set `runtime: "<name>"`, `underpost run instance-build-manifest` copies a Dockerfile from `src/runtime/<name>/` into the generated manifest directory. Dev/prod selection:

| Mode                 | Lookup order                    | Fallback                                      |
| -------------------- | ------------------------------- | --------------------------------------------- |
| `--dev`              | `Dockerfile.dev` → `Dockerfile` | Warns and uses `Dockerfile` if `.dev` missing |
| production (default) | `Dockerfile`                    | —                                             |

`Dockerfile.dev` is a **full Dockerfile, not an overlay** — each runtime owns the contract between its dev and prod images. Reference dev variants for the Cyberia stack:

- `src/runtime/cyberia-server/Dockerfile.dev` — Go build with `-gcflags="all=-N -l"` (no inlining/opt), runtime image keeps `procps-ng`, `strace`, `lsof`, `vim-minimal` for live inspection.
- `src/runtime/cyberia-client/Dockerfile.dev` — Emscripten build with `BUILD_MODE=DEBUG` (DWARF symbols, asserts), default `CYBERIA_PORT=8082` + `CYBERIA_MODE=development`.

Every runtime Dockerfile must:

- Multi-stage build (builder → runtime).
- Install the CLI in the runtime stage from `underpost-cli.tgz` in the build context (`COPY`, then `npm install -g --omit=dev`), so `cmd` skips the install at every pod boot.
- Expose the port that `fromPort` references.
- Ship a useful default `ENTRYPOINT` / `CMD` for `docker run` direct invocations; K8S deploys override this with `cmd[env]`.

The archive bundles the workspace packages of the CLI, so an image installs it from npm alone. It is a build input, never a checkout file. CI stages it with `node bin package --stage-cli <context>`. A private-channel `run instance --source-revision <sha> --build-path <checkout>` stages it from the host engine checkout before the build and removes it after.

### Lifecycle, readiness, and liveness — moving status hooks out of `cmd`

An instance config may declare K8S-native lifecycle hooks and probes. These splice directly into the container spec generated by `instance-build-manifest` / `instance`, **replacing the anti-pattern of chaining `underpost state set container-status …` calls inside the shell `cmd` string**.

```jsonc
{
  "id": "mmo-server",
  "runtime": "cyberia-server",
  "image": "underpost/cyberia-server:v4.5.0",
  "fromPort": 8081,
  "toPort": 8081,
  "cmd": {
    "production": [
      "exec /home/dd/engine/cyberia-server/server --data-server-url=$CYBERIA_DATA_SERVER_URL --data-server-grpc={{grpc-service-dns}}",
    ],
  },
  "lifecycle": {
    "production": {
      "postStart": {
        "exec": {
          "command": [
            "sh",
            "-c",
            "underpost state set container-status dd-cyberia-mmo-server-production-initializing-deployment || true",
          ],
        },
      },
      "preStop": {
        "exec": {
          "command": [
            "sh",
            "-c",
            "underpost state set container-status dd-cyberia-mmo-server-production-stopping-deployment || true",
          ],
        },
      },
    },
  },
  "readinessProbe": {
    "tcpSocket": { "port": 8081 },
    "initialDelaySeconds": 3,
    "periodSeconds": 5,
    "timeoutSeconds": 3,
    "failureThreshold": 6,
  },
  "livenessProbe": {
    "tcpSocket": { "port": 8081 },
    "initialDelaySeconds": 30,
    "periodSeconds": 20,
    "failureThreshold": 3,
  },
}
```

Status transitions explained:

| Status                    | Stamped by                                                                         | Trigger                                                         |
| ------------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `initializing-deployment` | `lifecycle.postStart.exec` — K8S runs this immediately after the container starts. | Pod boot.                                                       |
| `running-deployment`      | Kubernetes `readinessProbe` (TCP socket) passes — kubelet sets `Ready: True`.      | Successful socket bind; a crashing runtime never reaches Ready. |
| `stopping-deployment`     | `lifecycle.preStop.exec` — K8S runs this before sending SIGTERM.                   | Pod termination (scale-down, rolling update, eviction).         |

K8S marks the pod **Ready** only when `readinessProbe` succeeds (TCP socket on the listening port). A runtime that crashes on startup exits non-zero, kubelet surfaces a CrashLoopBackOff, and the pod's Ready condition stays False — the orchestrator gate never opens.

#### How the monitor observes instances

`underpost run instance` drives `monitorReadyRunner` in **kubernetes-gate + exec-transport** mode (`{ readyGate: 'kubernetes', statusTransport: 'exec' }`), which matches this lifecycle exactly:

- **Running signal = K8s Ready.** Success is declared when every pod's `readinessProbe` passes — the instance runtime never stamps `running-deployment`, so the monitor does not wait for it.
- **Status read = `kubectl exec … underpost state get container-status`.** Instances have no `/_internal/status` HTTP endpoint (that belongs to `underpost start` runtimes only), so the monitor reads the env-file value the `lifecycle` hooks stamp. It is used for fast `error` fast-fail and for the display column, not as the readiness gate.
- **Crash detection = pod state.** A crashing binary surfaces as `CrashLoopBackOff`/`Error` and the monitor fails immediately.
- **Node fault = sandbox failures.** A pod whose sandbox fails six times, as on a node whose CNI is down, fails the monitor with that node.

By contrast, `underpost start` deploys (the engine itself, `dd-*` with `conf.server.json`) run in the default **runtime-gate + http-transport** mode: they serve `/_internal/status`, their HTTP `readinessProbe` (`/_internal/ready`) gates K8s Ready on `running-deployment`, and `buildManifest` injects `UNDERPOST_INTERNAL_PORT` so the endpoint, the probes, and the monitor's port-forward target all agree.

Each block (`lifecycle`, `readinessProbe`, `livenessProbe`) may be either a single object (shared across envs) or `{ development: {...}, production: {...} }` for env-scoped values — useful when dev runs on a different port than prod.

### `imagePullPolicy` — per-instance override (extension)

The `instance` and `instance-build-manifest` runners recognise a non-standard `imagePullPolicy` key placed **inside the env-scoped `lifecycle` block**, alongside `postStart`/`preStop`. The runner extracts it onto the container spec (where K8S expects it) and strips it from the lifecycle hash before rendering the manifest, so the generated `deployment.yaml` is valid K8S regardless of how the conf is shaped.

```jsonc
{
  "id": "mmo-server",
  "image": "underpost/cyberia-server:v4.5.0",
  "lifecycle": {
    "development": {
      "imagePullPolicy": "Always",
      "postStart": {
        "exec": { "command": ["sh", "-c", "underpost state set container-status …-initializing-deployment || true"] },
      },
      "preStop": {
        "exec": { "command": ["sh", "-c", "underpost state set container-status …-stopping-deployment || true"] },
      },
    },
    "production": {
      "imagePullPolicy": "Always",
      "postStart": {
        "exec": { "command": ["sh", "-c", "underpost state set container-status …-initializing-deployment || true"] },
      },
      "preStop": {
        "exec": { "command": ["sh", "-c", "underpost state set container-status …-stopping-deployment || true"] },
      },
    },
  },
}
```

This compiles to the following container snippet in the rendered manifest:

```yaml
- name: dd-cyberia-mmo-server-production-blue
  image: underpost/cyberia-server:v4.5.0
  imagePullPolicy: Always
  …
  lifecycle:
    postStart: { exec: { command: ["sh", "-c", "underpost state set container-status …-initializing-deployment || true"] } }
    preStop:   { exec: { command: ["sh", "-c", "underpost state set container-status …-stopping-deployment || true"] } }
```

Resolution rules:

| Source                                                     | Wins                                                                                                                       |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `--image-pull-policy <policy>` CLI flag on `run instance`  | Highest — overrides the conf value.                                                                                        |
| `lifecycle.<env>.imagePullPolicy` in `conf.instances.json` | Used when the CLI flag is omitted.                                                                                         |
| _(none)_                                                   | Falls back to `Never` for `localhost/…` images and `IfNotPresent` for every other image — preserving the existing default. |

Use `Always` when the image tag is mutable (e.g. `:latest` or a moving CI tag) so kubelet re-pulls on every pod rollout. Use `IfNotPresent` for immutable, version-pinned tags (recommended default for production). Use `Never` for images already side-loaded into the node (`kind load docker-image …` or `crictl load`).

> The `imagePullPolicy` key is **only** recognised inside the lifecycle block by the instance runners — it is not part of the K8S `lifecycle` schema, and putting it anywhere else in the instance config has no effect. The same `--image-pull-policy` flag is accepted by `node bin run sync` and `node bin deploy --build-manifest` for non-instance deploys (see Main cluster lifecycle commands → Sync).

## Path-based multi-instance deployments

Any instance entry can act as a **template** that expands into one deployment per
declared variant, with the variant selected by URL path rather than by a separate
image or hostname. Adding a variant is a config edit — no new build, image, or
DNS record. Nothing in the mechanism is application-specific: the runners never
know what a variant _means_. Project-specific environment behavior is handled by
an env builder registered with the generic dispatch hook.

`conf.instances.json` stays a **plain array** of instance entries. An entry opts
into multi-instance by declaring its own `multiInstance` block — there is no
deploy-wide wrapper. The block is self-contained: it carries the variant set
and the prefix-strip flag (`stripPathPrefix`). Runtime configuration does not
belong in this topology file.

```jsonc
[
  {
    "id": "mmo-server",
    // …
    "multiInstance": {
      "stripPathPrefix": true,
      "variants": ["/", "/FOREST", "/TEST"],
    },
  },
  {
    "id": "mmo-client",
    // …
    "multiInstance": {
      "stripPathPrefix": false,
      "variants": ["/", "/FOREST", "/TEST"],
    },
  },
]
```

An entry with no `multiInstance` block is deployed as-is (single instance). Each
multi-instance entry declares its own variant set; when several entries take part
(server + client), keep their `variants` in sync — routing derives the topology
from the first entry that declares one.

| Key               | Meaning                                                                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `variants[]`      | URL path string. `/` is the default; `/FOREST` derives code `FOREST`, lowercase slug `/forest`, and path `/FOREST`.                        |
| `stripPathPrefix` | Emit a `replacePrefix` rewrite so the backend receives `/` and stays instance-agnostic. Use it for runtimes that serve routes at the root. |

The root variant is normalized first and keeps the template workload, PVC, and
env-directory id. If `variants` omits `/`, it is inserted automatically. An
entry with no usable multi-instance variants follows the ordinary single-instance
build and defaults a missing `path` to `/`.

`CONTAINER_DEPLOY_ID` is always derived and written for you — it never needs declaring.

### Canonical env files and project builders

Keep the complete runtime configuration in the template instance's canonical
files, one file per environment:

```
engine-private/conf/<deploy-id>/instances/<template-id>/env/development.env
engine-private/conf/<deploy-id>/instances/<template-id>/env/production.env
```

Canonical files use ordinary dotenv syntax. They contain complete default values
and operator-owned secrets, with no templating annotations:

```dotenv
# mmo-server/env/production.env
INSTANCE_CODE=amethyst-strata-expansion
CYBERIA_BASE_PATH=/
CYBERIA_DATA_SERVER_URL=https://studio.cyberiaonline.com
CYBERIA_CORS_ALLOWED_ORIGINS=https://studio.cyberiaonline.com,https://play.cyberiaonline.com
CYBERIA_SERVER_API_KEY=<operator-owned-secret>
```

```dotenv
# mmo-client/env/production.env
CYBERIA_INSTANCE_CODE=amethyst-strata-expansion
CYBERIA_BASE_PATH=/
CYBERIA_WS_ORIGIN=wss://server.cyberiaonline.com
CYBERIA_DATA_SERVER_URL=https://studio.cyberiaonline.com
```

The generic `dispatchBuildInstanceEnv` hook in `packages/underpost-cli/src/server/runtime/conf.js` selects a
builder by deploy id: the `instanceEnv` hook that the product catalog declares under `capabilities.hooks`.
Cyberia takes each code from its release content, `src/projects/cyberia/content/release-content.js`:
the code of the world the variant path serves. It takes the origins of each environment from
`conf.server.json` and `conf.instances.json`, `src/projects/cyberia/runtime/game-origins.js`.
`cyberia release build` writes the same paths into the `variants` of `mmo-server` and `mmo-client`.
API keys and other operator values remain unchanged, and separate canonical files continue to
provide environment-specific values. Every build writes both env files of each instance.

### How the env reaches the container

`run instance` projects `instances/<id>/env/<env>.env` into the Secret `<deploy-id>-<id>-<env>-env`
before it submits the Deployment. It uses `underpost app apply --args deploy-id=<deploy-id>,instance-id=<id>`.
The Deployment injects that Secret with `envFrom`, after `underpost-config`, so an instance key
wins over a host key. The process, the lifecycle hooks and `kubectl exec` all see the same
environment. `cmd` reads the values as plain variables (`$CYBERIA_DATA_SERVER_URL`) and never
sources a file. Blue and green share the Secret, and no volume or node copy is needed.

Do not add an `env` object to `multiInstance`. It is rejected so configuration
and secrets cannot drift into topology JSON. Add application-specific derived
fields to the project builder and register it with the dispatcher instead.

### What expansion produces

`mmo-server` + the three variants above yields `mmo-server`, `mmo-server-forest`
and `mmo-server-test`. The template id token is replaced throughout each entry,
so the env file path, volume mount and `container-status` strings all follow:

```
dd-cyberia-mmo-server-forest-production-blue
  env    engine-private/conf/dd-cyberia/instances/mmo-server-forest/env/production.env
  code   INSTANCE_CODE=FOREST
```

Each per-instance env file is built from the canonical template file, so
operator-owned keys (API keys, memory limits) are inherited and only fields owned
by the project builder are rewritten. All instances keep pointing at the
**shared** parent gRPC service — content is authored once and served to every
variant. Its name carries no colour: a parent traffic switch changes only its
selector, so a running instance keeps its address.

### Routing

One Contour `HTTPProxy` is named per host, so all instances sharing a host are
rendered into a single object with routes ordered longest-prefix first. Promoting
one instance preserves its siblings' routes rather than replacing them.

```yaml
routes:
  - conditions: [{ prefix: /FOREST }] # rewritten to / when stripPathPrefix
  - conditions: [{ prefix: /TEST }]
  - conditions: [{ prefix: / }] # default variant, matched last
```

#### Each variant sub-path is its own deployment

The host object is shared, but the deployments behind it are not: every variant
is a separate Deployment and Service, promoted on its own colour. Because the
shared object is rewritten whole on each promote, the render is **not** limited to
what `conf.instances.json` currently declares — a variant removed from the
`variants` list while its workload is still running keeps its route, and only
loses it once its Deployment is gone.

The descriptors that make this possible are recorded per host next to the
generated Nginx block, as `<host>.instances.json` under
`engine-private/conf/<deploy-id>/build/<env>/gateway-conf.d/`. It is written on
every promote. Use a concrete instance id to scope a deploy; the root variant is
always retained by topology normalization.

### Redirect of plain requests

An instance that shows no page of its own declares where a browser goes instead:

```json
{ "id": "game", "redirect": "https://www.example.com", "servicePaths": ["/api"] }
```

| Request under the path of the instance     | Answer                      |
| ------------------------------------------ | --------------------------- |
| A WebSocket upgrade (`Upgrade: websocket`) | The workload                |
| A path of `servicePaths`                   | The workload                |
| Each other request                         | `301` to the `redirect` URL |

The edge answers the redirect: no request reaches the workload. The Gateway API and Contour manifests hold the same
rules. Declare no `customStatusPages` for such an instance: the edge serves none.

### Targeting

Targeting a **template id** acts on the whole family; targeting a concrete id
acts on one instance:

```bash
# All variants
node bin run instance-build-manifest --deploy-id dd-cyberia --instance-id mmo-server --env production --kubeadm

# Just one
node bin run instance-build-manifest --deploy-id dd-cyberia --instance-id mmo-server-forest --env production --kubeadm
```

Where the artifacts land is not an argument. The project directory is derived from the conf entry
itself — its `metadata.repository` name, else its `runtime`, else its id — so an instance cannot be
paired with another project's checkout.

Only the instance whose id matches the template verbatim publishes its artifacts
to the project root, so the repo keeps one canonical `Dockerfile` /
`deployment.yaml` pair.

### Client-side instance resolution

The client ships **one** WASM binary for every variant. `config_init()` reads
the first path segment of `window.location.pathname`: the root is the default
world and dials `<CYBERIA_WS_ORIGIN>/ws`, any other segment dials
`<CYBERIA_WS_ORIGIN>/<instance>/ws`. `wasm-driver.py` injects
`CYBERIA_WS_ORIGIN` into `index.html` from the deployment env and strips the
instance segment it serves when resolving files, so the flat bundle is served
under every path while the browser URL — the source of the instance code — is
preserved.

## Core Commands

### 1. Deploy Instance

Deploy a custom instance to Kubernetes:

```bash
# Development (Kind cluster)
node bin run instance --deploy-id <deploy-id> --instance-id <instance-id> --env development --kind [--replicas <n>]

# Production: the deployment descriptor names the image, the colours and the immutable Secret
underpost run instance --deploy-id <deploy-id> --instance-id <instance-id> --deployment <deployment-id> --kubeadm

# A namespace and a node
underpost run instance --deploy-id myapp --instance-id app-1 --env test --kubeadm --namespace apps --node-name worker-01 --replicas 3
```

**Example:**

```bash
# Print the plan, then deploy instance 'api-v1' of the 'myapp' deployment with 2 pods
underpost run instance --deploy-id myapp --instance-id api-v1 --env development --kind --replicas 2 --dry-run
underpost run instance --deploy-id myapp --instance-id api-v1 --env development --kind --replicas 2
```

The pod count is `--replicas <n>`, else the pod count of the colour that serves. An instance that has no serving
colour needs `--replicas`. The plan names the colour each instance deploys, its image source and its pods before the
first change. The run refuses to replace a colour that serves traffic, and a family whose last operation stopped
(see [Deployment state](../reference/cluster-lifecycle.md#deployment-state)): examine it, then run again with
`--recover`. A production run takes `--deployment`; it stops at `ready`, and `instance-promote --deployment`
promotes it.

A direct `run instance` resolves the next blue/green colour before creating anything. When the selected entries declare `customStatusPages`, it first copies those project-owned documents into `underpost-gateway`, installs the Nginx host block, and routes the hostname to that exact target colour while its Service is absent. It then verifies over the gateway that the unavailable upstream keeps a 502/503/504 status and returns the configured custom document byte-for-byte. Only after the probe passes does it render and apply `deployment.yaml`. The route remains on that colour, so the fallback automatically becomes live application traffic when Kubernetes marks the pod Ready; no second colour toggle occurs.

#### As part of a full cluster bring-up

`run cluster` takes the same instance ids through `--instance-id` and deploys them itself, so a whole environment comes up in one command:

```bash
node bin run cluster --env development --deploy-id dd-cyberia --instance-id mmo-server
```

Each id is resolved against every deploy in the list and runs only where that deploy's `conf.instances.json` declares it. Instances start after their deploy's default workload has rolled out, and their hosts are folded into the run's existing TLS and `/etc/hosts` pass: `node bin tls reconcile` covers every host the deploy declares, self-signed in development and cert-manager in production. See [Main cluster lifecycle commands → Custom instances](../reference/cluster-lifecycle.md).

### 2. Promote Instance (Blue-Green Deployment)

Switch traffic from one deployment version to another:

```bash
# Route a family to the colour you name
node bin run instance-promote --deploy-id <deploy-id> --instance-id <instance-id> --env development --traffic green --kind

# One variant only
underpost run instance-promote --deploy-id myapp --instance-id api-v1-test --instance-only --env test --traffic green --kubeadm

# The candidate colours of a deployment descriptor, or its previous colours
underpost run instance-promote --deployment <deployment-id>
underpost run instance-promote --deployment <deployment-id> --rollback --recover
```

**What it does:**

- It never selects a colour: the same command again changes nothing (`already-serving`).
- It renders the server block and the route of each host from all the instances of that host. The selected instances
  take the target colour; the others keep the colour they serve.
- It checks the readiness of each target colour, writes the server block, applies the route and the stable Services,
  then verifies that the Gateway accepts each route.
- On a failure, it restores the routes it changed (`rolled-back`), or it keeps the operation record open
  (`recovery-required`).

The certificates of every instance host come from `node bin tls reconcile` of the deployment. The instance runners
take no `--tls`.

### 3. Get Traffic Colours

Show the live blue/green colour of every routable deployment — both the default
PWA workload and each custom instance — as a table:

`--env` names the environments to read: one, or a comma-separated list.

```bash
# Every host of every deploy, both environments
underpost run get-traffic --env development,production

# Narrow to a comma-separated host list
underpost run get-traffic myapp.example.com,api.example.com --env production

# Narrow to development
underpost run get-traffic --env development
```

```
HOST                      PATH     KIND      CURRENT                                                                    OPPOSITE
server.cyberiaonline.com  /        instance  dd-cyberia-mmo-server-development-green 1/1 ready serving                  dd-cyberia-mmo-server-development-blue 0/1 not-ready
server.cyberiaonline.com  /FOREST  instance  dd-cyberia-mmo-server-forest-development-blue 1/1 ready serving            dd-cyberia-mmo-server-forest-development-green - missing
underpost.net             /        pwa       dd-cyberia-development-blue 1/1 ready serving                              dd-cyberia-development-green 1/1 ready
```

Each host and path the conf declares is a row, deployed or not: a row with no
deployment is what a half-finished promote looks like.

The report has two phases:

1. **Inventory.** Seven list calls read the cluster, whatever the number of hosts:
   Deployments, EndpointSlices, traffic Services, HTTPRoutes, HTTPProxies, Gateways
   and ClientTrafficPolicies. The table prints at once, each probe `[pending]`.
2. **Probes.** Each public URL is probed once, 8 at a time. A progress line goes to
   stderr for each probe, and the table prints again with the response chain in
   `PATH`, for example `/ [301→200]`.

Press Ctrl+C to stop the probes. The report then prints what finished, marks the
rest `canceled`, and exits with code 130.

`ROUTE` names the route kind, and the controller state when the route does not
serve: `HTTPRoute(not-accepted)`, `HTTPRoute(not-programmed)`, `HTTPProxy(invalid)`.
A cluster read that fails is reported on stderr with its cause (`forbidden`,
`unauthorized`, `no-context`, `timeout`, `unreachable`), its facts show `unknown`,
and the command exits with code 3. A resource type the cluster does not serve, such
as the CRD of the other routing stack, is not a failure.

| Option                      | Effect                                                                      |
| --------------------------- | --------------------------------------------------------------------------- |
| `--no-probe`                | Prints the inventory only.                                                  |
| `--probe-concurrency <n>`   | Probes `n` URLs at a time (default 8).                                      |
| `--probe-timeout <seconds>` | Limit of each probe, redirects included (default 12).                       |
| `--max-probes <n>`          | Probes the first `n` URLs and reports the rest `skipped`.                   |
| `--json`                    | Prints the report as one JSON document on stdout; progress stays on stderr. |

`CURRENT` is the deployment receiving traffic and includes its replica readiness
plus the stable Service's `serving` state. `OPPOSITE` always shows the other
colour: its readiness when running, or the expected Deployment name followed by
`missing` when absent. A route still naming a colour whose workload is gone reads
as `missing not-serving`. The environment remains visible
inside each Deployment name, so a separate `ENV` column is unnecessary. Variants
on a shared host are read individually, which is why `/` and `/FOREST` above can
sit on different colours.

### 4. List Deployments

`deploy --ls` prints each Deployment of the deploy list as plain text, and changes nothing. It shows which ones serve
and which ones only use resources. Name the deploy ids, or give `--all` for every one of `dd.routes`; the environment
is the last argument in both forms. An id outside `dd.routes` and `engine-private/conf` is refused:

```bash
# Every deploy id of dd.routes, and the Deployments it does not declare
underpost deploy --all production --ls

# One deploy id with its instances
underpost deploy dd-cyberia production --ls

# The names of the Deployments that serve nothing
underpost deploy --all production --ls --inactive --field deployment
```

`STATE` is `active` when the Deployment takes the traffic and has a ready pod. `READY` is `-` when the Deployment does
not exist: a `not-ready` row with `-` is a route to a colour the cluster has no Deployment of. `REASON` says why:

| Reason       | State      | Meaning                                                    |
| ------------ | ---------- | ---------------------------------------------------------- |
| `serving`    | `active`   | It takes the traffic and has a ready pod                   |
| `not-ready`  | `inactive` | It takes the traffic and has no ready pod                  |
| `standby`    | `inactive` | It exists, and the other colour takes the traffic          |
| `unrouted`   | `inactive` | It exists, and no colour takes the traffic                 |
| `absent`     | `inactive` | The configuration declares it, and the cluster has none    |
| `undeclared` | either     | No deploy id of `dd.routes` owns it; only `--all` lists it |

`--active`, `--inactive`, `--field`, `--table` and `--json` work as in
[the image list](manage-container-images.md#read-the-list-from-a-script). `--field` also gives `colour`. The command
refuses to print a list when a cluster read fails. It reads one namespace: the workload namespace of the environment,
or `--namespace-workloads`.

To read another node, send the command there. Its output is the only text on stdout:

```bash
node bin wireguard --nodes <control-node> --cmd 'deploy dd-cyberia production --ls --inactive --field deployment'
```

The node decides the command for its fleet-sync binding, which needs `deploy.read` for each deploy id of the list. The
`deployment-viewer` role grants only that operation:

```bash
node bin auth users grant service:fleet-sync --node <control-node> --user root \
  --grant deployment-viewer --scope deployIds=dd-cyberia,dd-core --dry-run
```

#### Read the log of a container

`deploy --logs` prints the log of each container of one Deployment, and changes nothing. Give a `DEPLOYMENT` of the
list. A name outside the deploy list is refused:

```bash
# The last 100 lines of each container
underpost deploy dd-cyberia production --logs dd-cyberia-mmo-server-production-blue

# The last 300 lines, then each new line, while a pod starts
underpost deploy dd-cyberia production --logs dd-cyberia-mmo-server-production-blue --tail 300 --follow
```

- `--tail` gives the last lines of each container: from 1 to 10000, 100 by default.
- `--follow` ends when the containers end, when you press Ctrl-C, or after 15 minutes. Send the command again to read
  on.
- Each line starts with its pod and container.
- With more than one pod, the command reads one of them.

The read is the operation `deploy.logs`. A log can hold more than the list shows, so `deployment-viewer` does not
grant it. `workload-operator` and `private-release-deployer` grant it for their deploy ids.

### 5. List Loaded Images

View images loaded in the cluster:

```bash
# This host
underpost image --ls --kubeadm

# Specific nodes, through their node identity
underpost image --ls --kubeadm --nodes worker-01

# Only the images nothing uses
underpost image --ls --kubeadm --inactive

# The images the pod specifications name
underpost image --ls --spec
```

## Deployment Workflow

### Complete Deployment Process

```bash
# 1. Pull/build the container image
docker pull underpost/underpost-engine:latest

# Load image into Kind cluster (development)
kind load docker-image underpost/underpost-engine:latest

# 2. Deploy the instance: outside production the rollout promotes the colour it deployed
underpost run instance --deploy-id myapp --instance-id api-v1 --env development --kind --replicas 3

# 3. Verify deployment
kubectl get deployment myapp-api-v1 -n <namespace>

# 4. Write the hosts of the instances to /etc/hosts
underpost run instance --deploy-id myapp --instance-id api-v1 --env development --expose --etc-hosts

# 5. A production rollout stops at ready: promote its deployment
underpost run instance-promote --deployment <deployment-id>
```

## Advanced Usage

### Deploy with Custom Node

```bash
underpost run instance --deploy-id myapp --instance-id api-v1 --env development --kubeadm --node-name worker-02 --replicas 2
```

### Deploy with TLS/SSL

`node bin tls reconcile --deploy-id myapp --env production --apply` issues the certificate of every host of the
deployment, the instance hosts included. The instance runners take no `--tls`.

### Deploy with Custom Namespace

```bash
underpost run instance --deploy-id myapp --instance-id api-v1 --env test --kubeadm --namespace staging --replicas 1
```

### Deploy with /etc/hosts Configuration

Write the local DNS entries of the instance hosts for development:

```bash
underpost run instance --deploy-id myapp --instance-id api-v1 --env development --expose --etc-hosts
```

### Expose Services

`--expose` prints the hosts of the instances and deploys nothing:

```bash
# Deploy first
underpost run instance --deploy-id myapp --instance-id api-v1 --env development --kind --replicas 2

# Then print the hosts
underpost run instance --deploy-id myapp --instance-id api-v1 --env development --expose
```

### Using Custom Images

Specify a custom image in your configuration:

```json
{
  "id": "custom-app",
  "image": "localhost/maven-dev-container-app:latest",
  "host": "app.local.dev",
  ...
}
```

Or use the default Underpost engine image:

```json
{
  "id": "custom-app",
  "image": "underpost/underpost-engine:1.0.0",
  ...
}
```

### Volume Configuration

Configure persistent volumes:

```json
{
  "volumes": [
    {
      "volumeMountPath": "/app/data",
      "claimName": "app-data-pvc"
    },
    {
      "volumeMountPath": "/app/config",
      "claimName": "app-config-pvc"
    }
  ]
}
```

## Traffic Management

### Blue-Green Deployment Strategy

The instance deployment uses a blue-green strategy:

1. **Initial Deployment**: Traffic goes to `blue` version
2. **Deploy New Version**: New pods created as `green` version
3. **Promote**: Switch traffic from `blue` to `green`
4. **Rollback**: Route `blue` again, by name

```bash
# Deploy initial version (creates 'blue')
underpost run instance --deploy-id myapp --instance-id api-v1 --env development --kind --replicas 1

# Deploy updated version (creates 'green', keeps the pod count of 'blue', then routes 'green')
underpost run instance --deploy-id myapp --instance-id api-v1 --env development --kind

# Roll back to blue: the promotion takes the colour you name and never toggles
underpost run instance-promote --deploy-id myapp --instance-id api-v1 --env development --traffic blue --kind
```

### Traffic Routing

The system automatically:

- Detects current active version (blue/green)
- Creates new pods with alternate version tag
- Updates HTTPProxy to route traffic
- Maintains zero-downtime deployments

The swap order is what makes it zero-downtime, and it holds in both directions:

- The live colour keeps serving for the whole image pull and rollout. Traffic is
  moved only after the target colour reports a ready endpoint.
- The route object is replaced in place, never deleted first, so the hostname is
  never briefly unrouted.
- The no-backend fallback checkpoint — which publishes the route before any
  workload exists, to prove the configured status page is what clients get — runs
  only when nothing is serving the host yet. On a re-deploy it is skipped, because
  proving a fallback there would mean taking a healthy host down to do it.

### Stopping a colour

`run stop` deletes colour-suffixed Deployments and their Services. It never
touches routing, so it is the way to reclaim the inactive half of a blue/green
pair. There are four ways to say what to stop, in precedence order:

```bash
# 1. Literal — exactly these Deployments and their Services. Every flag is ignored.
node bin run stop dd-cyberia-mmo-server-forest-development-blue

# 2. The deploy's PWA workload only, inactive colour
node bin run stop --deploy-id dd-cyberia --env development

# 3. Every variant of one instance family, inactive colour
node bin run stop --deploy-id dd-cyberia --env development --instance-id mmo-server

# 4. One explicit colour
node bin run stop --deploy-id dd-cyberia --env development --instance-id mmo-server --traffic blue
```

| Input                           | Stops                                                              |
| ------------------------------- | ------------------------------------------------------------------ |
| literal path                    | only the named Deployments; nothing is derived                     |
| `--deploy-id`                   | that deploy's PWA workload, never a custom instance                |
| `--deploy-id` + `--instance-id` | every variant of that instance family, never the PWA workload      |
| `--traffic <blue\|green>`       | that colour instead of the inactive one, for every selected target |
| `--instance-id` alone           | refused — an instance id is only unique inside a deploy            |
| unknown `--instance-id`         | refused — the id matches no instance of the deploy                 |

Without `--traffic`, each target resolves to the blue/green partner of whatever
**it** is serving, read per target: a shared host can legitimately have `/` on
green and `/FOREST` on blue, so one answer would be wrong for the other. That
colour is read through the routing provider of the environment (HTTPRoute with
`gateway-api`, HTTPProxy with `contour`).

Naming the serving colour with `--traffic` is allowed and warned about — the
routes stay published and will have no backend until something is deployed
behind them. A target that is already gone is reported as absent, not an error.

## Command Options Reference

### Common Options

| Option               | Description                               |
| -------------------- | ----------------------------------------- |
| `--dev`              | Use development mode (Kind cluster)       |
| `--namespace <ns>`   | Kubernetes namespace (default: `default`) |
| `--node-name <name>` | Deploy to specific node                   |
| `--tls`              | Enable TLS/SSL certificates               |
| `--etc-hosts`        | Update /etc/hosts for local DNS           |
| `--expose`           | Expose service externally                 |
| `--replicas <n>`     | Number of pod replicas                    |
| `--force`            | Force operation, override warnings        |

### Run Command Specific Options

| Option                       | Description                |
| ---------------------------- | -------------------------- |
| `--pod-name <name>`          | Custom pod name            |
| `--image-name <image>`       | Override image from config |
| `--volume-host-path <path>`  | Host path for volume       |
| `--volume-mount-path <path>` | Container mount path       |
| `--claim-name <name>`        | PVC claim name             |

## Troubleshooting

### Check Pod Status

```bash
kubectl get pods -n production | grep myapp

# View logs
kubectl logs -f myapp-api-v1-production-blue-xxxxx -n production
```

### Debug Deployment

```bash
# Check deployment details
kubectl describe deployment myapp-api-v1-production-blue -n production

# Check service
kubectl get svc myapp-api-v1-production-blue-service -n production

# Check the published traffic colour
underpost run get-traffic myapp.example.com --env production
```

### Image Not Found

```bash
# List loaded images
underpost image --ls --kubeadm --nodes worker-01

# Load an image archive into the runtime of a worker
underpost image --import-tar /tmp/image.tar --kubeadm --nodes worker-01
```

### Configuration Errors

```bash
# Validate JSON configuration
cat ./engine-private/conf/myapp/conf.instances.json | jq .

# Check for required fields
jq '.[].id' ./engine-private/conf/myapp/conf.instances.json
```

### Network Issues

```bash
# Print the /etc/hosts entries of the hosts of the deployment
underpost ingress hosts --deploy-id myapp --env development

# Write them to /etc/hosts
underpost ingress hosts --deploy-id myapp --env development --apply
```

### Pod Not Starting

```bash
# Check events
kubectl get events -n production --sort-by='.lastTimestamp'

# Describe pod
kubectl describe pod <pod-name> -n production

# Check resource constraints
kubectl top pods -n production
```

## Related Commands

### Development Sandbox

```bash
# Create the Kind cluster when it is missing, provision MongoDB and Valkey, and expose them on 127.0.0.1
underpost sandbox up

# Check the identity, the session and each service
underpost sandbox status
```

See [Run a Development Sandbox](run-a-development-sandbox.md).

### Deploy Job (One-off Tasks)

```bash
# Run one-time job (--dry-run prints the manifest and changes nothing)
underpost run deploy-job --pod-name my-job --args "echo Hello,date"
```

### Cleanup

```bash
# Remove deployment
kubectl delete deployment myapp-api-v1-production-blue -n production

# Remove service
kubectl delete svc myapp-api-v1-production-blue-service -n production

# Remove HTTPProxy
kubectl delete HTTPProxy myapp.example.com -n production
```

## Example: Complete Custom Instance Deployment

### 1. Create Configuration

**File:** `./engine-private/conf/mywebapp/conf.instances.json`

```json
[
  {
    "id": "frontend",
    "host": "app.mycompany.com",
    "path": "/",
    "image": "mycompany/webapp-frontend:v1.2.0",
    "fromPort": 3000,
    "toPort": 3000,
    "cmd": {
      "development": [
        "underpost state set container-status dd-mywebapp-frontend-development-initializing-deployment",
        "exec node server.js"
      ],
      "production": [
        "underpost state set container-status dd-mywebapp-frontend-production-initializing-deployment",
        "node server.js"
      ]
    },
    "volumes": [
      {
        "volumeMountPath": "/app/uploads",
        "claimName": "webapp-uploads-pvc"
      }
    ],
    "metadata": {
      "team": "frontend",
      "version": "1.2.0"
    }
  },
  {
    "id": "api",
    "host": "api.mycompany.com",
    "path": "/api",
    "image": "mycompany/webapp-api:v2.1.0",
    "fromPort": 8080,
    "toPort": 8080,
    "cmd": {
      "development": [
        "underpost state set container-status dd-mywebapp-api-development-initializing-deployment",
        "export ENGINE_GRPC_ADDRESS={{grpc-service-dns}} && node dist/main.js"
      ],
      "production": [
        "underpost state set container-status dd-mywebapp-api-production-initializing-deployment",
        "export ENGINE_GRPC_ADDRESS={{grpc-service-dns}} && node dist/main.js"
      ]
    },
    "volumes": [],
    "metadata": {
      "team": "backend",
      "version": "2.1.0"
    }
  }
]
```

### 2. Deploy Instances

```bash
# Deploy frontend and API from their deployment descriptors
underpost run instance --deploy-id mywebapp --instance-id frontend --deployment <frontend-deployment-id> --kubeadm --replicas 3
underpost run instance --deploy-id mywebapp --instance-id api --deployment <api-deployment-id> --kubeadm --replicas 5
```

### 3. Configure TLS and promote

```bash
node bin tls reconcile --deploy-id mywebapp --env production --apply
underpost run instance-promote --deployment <frontend-deployment-id>
underpost run instance-promote --deployment <api-deployment-id>
```

### 4. Verify

```bash
# Check deployments
kubectl get deployments -n <namespace> | grep mywebapp

# Check the published traffic colours
underpost run get-traffic app.mycompany.com,api.mycompany.com --env production

# Test endpoints
curl https://app.mycompany.com
curl https://api.mycompany.com/api/health
```

## Reference: Cyberia MMO instances

The Cyberia MMO ships two instances out of the box under deploy id `dd-cyberia`. They illustrate every pattern the runner expects from third-party instance configs.

**File:** `./engine-private/conf/dd-cyberia/conf.instances.json`

- **`mmo-server`** — `runtime: "cyberia-server"` (Dockerfile at `src/runtime/cyberia-server/Dockerfile`). The Go binary `/home/dd/engine/cyberia-server/server` is the long-running process. `cmd[env]` exec's the binary with its two Data Server endpoints as flags: the REST origin from the env Secret (see [How the env reaches the container](#how-the-env-reaches-the-container)), and the gRPC endpoint from the runner-resolved `{{grpc-service-dns}}` template. The instance declares no volume. Readiness is observed by Kubernetes through the `readinessProbe` (TCP socket on port 8081).

- **`mmo-client`** — `runtime: "cyberia-client"` (Dockerfile at `src/runtime/cyberia-client/Dockerfile`). The Python static-file server `server.py` serves the pre-built WASM bundle from `bin/`. Development uses `8082` (debug port); production uses `8081`. Its canonical env files provide the client build/runtime origins and annotated instance code/base path; it needs no gRPC wiring.

Both Dockerfiles install the CLI from the staged `underpost-cli.tgz` at build time, so the lifecycle hooks can call `underpost state set container-status …` without an `npm install -g` on every pod boot. The CI workflows that publish these images stage the archive from their engine checkout; a private-channel deploy stages it from the host engine checkout.

Both instances also set `lifecycle.<env>.imagePullPolicy: "Always"` so kubelet re-pulls the published image on every rollout — the CI tags (`v4.5.0`, `v4.5.0`, …) move forward only through coordinated bumps, but the registry image itself can be republished under the same tag during incident response, and `Always` ensures the cluster picks that up. See [imagePullPolicy — per-instance override](#imagepullpolicy--per-instance-override-extension).

## Best Practices

1. **Version Control**: Keep configuration files in version control
2. **Image Tags**: Use specific image tags, avoid `latest` in production
3. **Resource Limits**: Define resource requests/limits in deployments
4. **Health Checks**: Implement readiness and liveness probes
5. **Secrets**: Use Kubernetes secrets for sensitive data
6. **Namespaces**: Separate environments using namespaces
7. **Monitoring**: Set up logging and monitoring for instances
8. **Blue-Green**: Always test new versions before promoting
9. **Backups**: Maintain backups of persistent volumes
10. **Documentation**: Document instance configurations and deployment procedures

<!--
## See Also

- Cluster Management
- Deploy Command Reference
- Volume Management
- SSL/TLS Configuration
-->
