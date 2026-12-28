<p align="center">
  <img src="https://underpost.net/apple-touch-icon-precomposed.png" alt="underpost engine core server"/>
</p>

<div align="center">

<h1>underpost</h1>

</div>

<!-- Tech stack -->
<div align="center">

<a target="_top" href='https://download.rockylinux.org/pub/rocky/9/'><img alt='rockylinux' src='https://img.shields.io/badge/Rocky Linux v9.9-100000?style=flat&logo=rockylinux&logoColor=white&labelColor=10b981&color=727273'/></a> <a target="_top" href='https://www.npmjs.com/package/npm?activeTab=versions'><img alt='npm' src='https://img.shields.io/badge/npm v11.6.2-100000?style=flat&logo=npm&logoColor=white&labelColor=CB3837&color=727273'/></a> <a target="_top" href='https://nodejs.org/download/release'><img alt='nodedotjs' src='https://img.shields.io/badge/node v24.15.0-100000?style=flat&logo=nodedotjs&logoColor=white&labelColor=5FA04E&color=727273'/></a> <a target="_top" href='https://pgp.mongodb.com/'><img alt='mongodb' src='https://img.shields.io/badge/mongodb_server v7.0-100000?style=flat&logo=mongodb&logoColor=white&labelColor=47A248&color=727273'/></a>

</div>

<!-- CI/CD and health -->
<div align="center">

[![Node.js CI](https://img.shields.io/github/actions/workflow/status/underpostnet/engine/docker-image.ci.yml?branch=master&label=Node.js%20CI)](https://github.com/underpostnet/engine/actions/workflows/docker-image.ci.yml) [![Test](https://img.shields.io/github/actions/workflow/status/underpostnet/engine/coverall.ci.yml?branch=master&label=Test)](https://github.com/underpostnet/engine/actions/workflows/coverall.ci.yml) [![Coverage Status](https://coveralls.io/repos/github/underpostnet/engine/badge.svg?branch=master)](https://coveralls.io/github/underpostnet/engine?branch=master) [![Socket Badge](https://badge.socket.dev/npm/package/underpost/v4.5.0)](https://socket.dev/npm/package/underpost/overview/4.5.0)

</div>

<!-- Distribution and package -->
<div align="center">

[![Version](https://img.shields.io/npm/v/underpost.svg)](https://www.npmjs.com/package/underpost) [![Downloads](https://img.shields.io/npm/dm/underpost.svg)](https://www.npmjs.com/package/underpost) [![jsDelivr](https://data.jsdelivr.com/v1/package/npm/underpost/badge)](https://www.jsdelivr.com/package/npm/underpost) [![License](https://img.shields.io/npm/l/underpost.svg)](https://www.npmjs.com/package/underpost)

</div>

<!-- template-title -->

## Underpost Platform

**Underpost** is an platform for application delivery, from infrastructure to runtime. The `underpost` npm package is its CLI toolchain surface.

The project covers:

- **Bare metal provisioning** on Rocky Linux 9.
- **Kubernetes / K3s / kubeadm / LXD** workflows for production, edge, and isolated workloads.
- **GitHub OSS repository flow** — clone, pull, push, commit, release, and CI integrations as first-class CLI subcommands.
- **CI/CD orchestration** — GitHub Actions integrations, container builds, multi-environment deployments.
- **Static build + PWA delivery** — every deploy ships as an installable Progressive Web App with Workbox-based offline support.
- **Cloudinary-backed static asset flow** for image/asset delivery.
- **ERP/CRM-style PWA base applications** as the default workload.
- **Cyberia** — a dedicated MMO extension built on top of the platform, with its own content backend (`engine-cyberia`), authoritative simulation runtime (`cyberia-server`), and presentation runtime (`cyberia-client`).

<a target="_top" href="Https://github.com/underpostnet/engine/blob/master/src/client/public/docs/underpost/overview/index.md">See Detailed platform doc.</a>

### Architectural roles (Cyberia stack)

When the platform is hosting the Cyberia MMO extension, three independent runtime processes participate. Their boundaries are non-overlapping.

| Process                              | Role                                                                                                                                                                       |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **engine-cyberia** (Node.js)         | Content authority: maps, object layers, atlas/asset metadata, world configuration, persistence, validation, gRPC + REST data services, editor backend, asset distribution. |
| **cyberia-server** (Go)              | Authoritative simulation runtime: tick advancement, AOI replication, input command processing, snapshot generation.                                                        |
| **cyberia-client** (C → WebAssembly) | Presentation runtime: rendering, UI, input capture, prediction, reconciliation, interpolation, client-side presentation defaults.                                          |

The ecosystem is **playable only when all three are running and healthy**. Each service is supervised independently and owns its own monitor/reconnector. If any one is unhealthy, the game enters standby and resumes automatically once all three are healthy again.

<a target="_top" href="https://github.com/underpostnet/engine-cyberia/blob/master/src/client/public/docs/cyberia/explanation/architecture.md">See detailed Cyberia architecture.</a>

## Create a new project

```bash
npm install -g underpost
```

```bash
underpost new app-name --template ./application-template-1.0.0.tar.gz
cd app-name
underpost install
npx pwa-builder build dd-default
npm start
```

The template is a versioned archive with a digest. `underpost new` checks the digest in the manifest beside the
archive (`<archive>.json`), or the `--template-digest` of an archive URL, and writes the template into an empty
directory with `underpost.template.json`. `underpost install` runs `npm ci` against the lockfile of the application.
`underpost package --application-template <dir>` writes the archive and its manifest from a workspace.

## Usage

```bash
cd app-name
```

Build client bundle

```bash
npm run build
```

Run dev client server

```bash
npm run dev
```

<a target="_top" href="https://www.nexodev.org/docs?cid=src">See Docs.</a>

<!-- cli-index-start -->
## Underpost CLI

> underpost ci/cd cli v4.5.0

**Usage:** `underpost [options] [command]`

### Distribution

| Name | What it is |
| --- | --- |
| `underpost` | The published operator CLI: the package of packages/underpost-cli. Install it with npm install -g underpost. It holds no application runtime. |
| `bin/index.js of the engine checkout` | The development shim: npm link makes it underpost, and it runs the CLI of the Core workspace of the checkout. It is never published. |
| `pwa-builder` | The command of @underpostnet/pwa-builder. An application declares the Builder; after underpost install, npm exec -- pwa-builder runs the version of its lockfile. |
| `@underpostnet/runtime` | The runtime library of Core, the Builder host and the product images. It has no command. |
| `Product image entry points` | Each image starts its own entry point, never the global CLI. underpost package --runtime-map lists the entry point, image and lockfile of each deploy id from the catalogs. |
| `dd-<id>` | A deploy id: one configuration of engine-private/conf. Its catalog selects its runtime and image. |

### Global options

| Option | Description |
| --- | --- |
| `-V, --version` | output the version number |
| `--execution-profile <profile>` | Execution profile: the side-effect classes this run may cause, never a permission. One of: LIVE_CLUSTER, HERMETIC_BUILD, OFFLINE_DRY_RUN. LIVE_CLUSTER Every side-effect class: cluster and host mutation may run. Grants no permission (see auth). HERMETIC_BUILD Build outputs only: no cluster, host or network side effects. OFFLINE_DRY_RUN Nothing executes; every command is reported as intent. |
| `--config-dir <path>` | The host configuration root: the directory of the host configuration store (.env). Default: UNDERPOST_CONFIG_DIR, else the global installation of underpost, else the user configuration root. |
| `--project-dir <path>` | The workspace root of this command. Default: UNDERPOST_PROJECT_DIR of the shell, then the nearest workspace at or above the working directory, then UNDERPOST_PROJECT_DIR of the host configuration (underpost host set). A project command runs from the workspace root, so its relative paths resolve from there. The repository commands (new, clone, fetch, pull, push, sync, discard, init, status, cmt, merge-dependabot, github dispatch, github repo, github repos observed, github repos validate, github repos reconcile, github repos plan, github pr-check, root) act on the working directory. |
| `--context <context>` | The kubeconfig context this command and each command it starts reach, instead of environments.<env>.context of conf.cluster.json. No kubeconfig changes. |
| `--current-context` | Reach the current kubeconfig context when conf.cluster.json names no context for the environment. The first change verifies the cluster against environments.<env>.cluster and prints it. |
| `-h, --help` | display help for command |

### Commands

| Command | Description |
| --- | --- |
| [`new`](CLI-HELP.md#underpost-new) | Initializes a new Underpost project, service, or configuration. |
| [`site`](CLI-HELP.md#underpost-site) | Provisions sites in the configuration of a deployment: clients, host/path routes, and the existing APIs and components they use. Each operation prints its change plan and applies it as one change set. |
| [`client`](CLI-HELP.md#underpost-client) | Builds client assets, single replicas, and/or syncs environment ports. |
| [`start`](CLI-HELP.md#underpost-start) | Initiates application servers, build pipelines, or other defined services based on the deployment ID. |
| [`clone`](CLI-HELP.md#underpost-clone) | Clones a repository into a directory that does not exist or is empty. |
| [`fetch`](CLI-HELP.md#underpost-fetch) | Updates the remote-tracking refs of a repository; the working tree and the branches stay. |
| [`pull`](CLI-HELP.md#underpost-pull) | Fast-forwards the current branch to a remote branch. Never merges, rebases or replaces: a diverged history fails and nothing changes. |
| [`push`](CLI-HELP.md#underpost-push) | Publishes HEAD to a branch of a remote and logs the published commit. |
| [`sync`](CLI-HELP.md#underpost-sync) | Replaces a managed checkout with the tip of a repository branch: origin is repointed, local commits of the branch, tracked changes and untracked files are discarded, ignored files stay. For deploy checkouts, never for working repositories. |
| [`discard`](CLI-HELP.md#underpost-discard) | Lists the staged, unstaged and untracked changes under each path, with its repository root, and with --force discards them. |
| [`init`](CLI-HELP.md#underpost-init) | Initializes a repository, or keeps the one there, with the commit identity of GITHUB_USERNAME and GITHUB_EMAIL. |
| [`status`](CLI-HELP.md#underpost-status) | Reads the state of a repository; nothing changes. One query per call; the short status without one. |
| [`cmt`](CLI-HELP.md#underpost-cmt) | Commits the staged changes with a Conventional Commit message: type(scope): description. |
| [`merge-dependabot`](CLI-HELP.md#underpost-merge-dependabot) | Fetches origin and merges each origin/dependabot/* branch into the base branch, one at a time, and prints ok or failed for each. Local changes are stashed and come back, with the branch you were on; nothing is pushed. |
| [`github`](CLI-HELP.md#underpost-github) | GitHub automation: workflows, repository metadata and pull request checks. |
| [`static`](CLI-HELP.md#underpost-static) | Manages static build of page, bundles, and documentation with comprehensive customization options. |
| [`pwa`](CLI-HELP.md#underpost-pwa) | The PWA Builder (@underpostnet/pwa-builder) with the capabilities of the CLI: build, static and bundle. The standalone `pwa-builder` binary runs the same Builder without the CLI. |
| [`permissions`](CLI-HELP.md#underpost-permissions) | Audits and repairs the permissions of the private trees of a workspace: engine-private, .underpost and the .env files of its root. A file is classified by its content; a repair only removes permissions. |
| [`root`](CLI-HELP.md#underpost-root) | Displays the root path of the npm installation. |
| [`tmp`](CLI-HELP.md#underpost-tmp) | Shows what fills the temporary directories of this host, and the RAM of a /tmp on tmpfs. With --apply: removes the entries no process uses. Root covers the entries of every account. |
| [`ip`](CLI-HELP.md#underpost-ip) | Displays the current public machine IP addresses. |
| [`cluster`](CLI-HELP.md#underpost-cluster) | Manages Kubernetes clusters, defaulting to Kind cluster initialization. |
| [`deploy`](CLI-HELP.md#underpost-deploy) | Manages application deployments, defaulting to deploying development pods. |
| [`secret`](CLI-HELP.md#underpost-secret) | Workload secret store: SOPS/Age encrypted credentials projected as Kubernetes Secrets. |
| [`host`](CLI-HELP.md#underpost-host) | Host configuration: the node-level operational environment shared by the cluster. |
| [`app`](CLI-HELP.md#underpost-app) | Application environment: one deployment's runtime configuration. |
| [`state`](CLI-HELP.md#underpost-state) | Runtime state: live container execution state, health and metrics, exported off-cluster. |
| [`image`](CLI-HELP.md#underpost-image) | Manages Docker images, including building, saving, and loading into Kubernetes clusters. |
| [`install`](CLI-HELP.md#underpost-install) | Installs the dependencies of the application in the working directory from its own lockfile, with npm ci. It refuses an application with no lockfile or a lockfile that does not match its manifest. |
| [`db`](CLI-HELP.md#underpost-db) | Manages MariaDB and MongoDB databases: sealed backups in the object store, restores, verification and restore drills, retention, statistics, and collection operations. |
| [`metadata`](CLI-HELP.md#underpost-metadata) | Manages cluster metadata operations, including import and export. |
| [`cron`](CLI-HELP.md#underpost-cron) | Manages cron jobs: execute jobs directly or generate and apply K8s CronJob manifests. |
| [`fs`](CLI-HELP.md#underpost-fs) | Uploads, pulls, or deletes Cloudinary assets and synchronizes the selected storage manifest. |
| [`monitor`](CLI-HELP.md#underpost-monitor) | Manages health server monitoring, the cluster observability stack, and host dashboards. |
| [`event`](CLI-HELP.md#underpost-event) | Dispatches operational events and provisions the monitoring rules that trigger them. |
| [`ssh`](CLI-HELP.md#underpost-ssh) | Manages the local SSH service and Unix accounts. The account bindings of the policy own login keys, sudoers rules and connections: node bin auth users add, then node bin auth reconcile. |
| [`wireguard`](CLI-HELP.md#underpost-wireguard) | Manages the WireGuard L3 hub-and-spoke transport and the HAProxy edge gateway in front of it. |
| [`haproxy`](CLI-HELP.md#underpost-haproxy) | Manages the HAProxy edge gateway over the WireGuard transport (same subsystem as `underpost wireguard`). |
| [`vultr`](CLI-HELP.md#underpost-vultr) | Meters the edge VPS bandwidth against its Vultr plan quota and blocks egress before overage accrues. |
| [`sandbox`](CLI-HELP.md#underpost-sandbox) | The Development Sandbox: a local Kind cluster with MongoDB and Valkey, exposed on 127.0.0.1. It never resets a cluster, a database or a volume, and never stops a process it did not start. |
| [`namespace`](CLI-HELP.md#underpost-namespace) | Kubernetes placement from engine-private/deploy/conf.cluster.json: the context, the DNS domain and the namespace of each resource, the live cluster against it, and its migration. Capture is not a backup. Only migrate moves a resource: it deletes the source installation, installs it again in its destination and restarts its consumers, one unit at a time; until a unit is ready in its destination every command reaches its source. Nothing here deletes a namespace or rewrites an environment file. |
| [`tls`](CLI-HELP.md#underpost-tls) | TLS lifecycle: the ACME ClusterIssuer, the cert-manager Certificates, the TLS Secrets and self-signed TLS of the hosts the deployments declare. environments.<env>.tls of conf.cluster.json sets the mode. It never deletes a Certificate or a TLS Secret to renew it, and never changes a workload. |
| [`ingress`](CLI-HELP.md#underpost-ingress) | Routing: which deployment declares each host, the Gateway or HTTPProxy that serves it, and the routing objects a deployment leaves where it no longer runs. It never removes a shared object or one it cannot prove it owns. |
| [`run`](CLI-HELP.md#underpost-run) | Runs one operation of the deployment lifecycle. Each runner takes the options of its contract only; `--dry-run` prints the plan of a runner that changes a cluster or a host. |
| [`test`](CLI-HELP.md#underpost-test) | Runs the test projects locally, inside deployment pods, or as a cluster Job with Allure reporting. |
| [`docker-compose`](CLI-HELP.md#underpost-docker-compose) | General-purpose Docker Compose development pipeline (mirrors the Kubernetes dev stack). |
| [`lxd`](CLI-HELP.md#underpost-lxd) | Manages LXD virtual machines as K3s nodes (control plane or workers). |
| [`baremetal`](CLI-HELP.md#underpost-baremetal) | Manages the MAAS control server of this host, its management network and MAAS inventory, and the nodes of two Rocky Linux 9 workflow profiles, both through the signed commissioning lifecycle that enrolls the node as a WireGuard peer and a kubeadm worker: iso-ram installs a disk; chroot-container boots a node-specific NFS root over TFTP, with its identity and data on the NFS target and no local disk. |
| [`contract`](CLI-HELP.md#underpost-contract) | The machine contract of this CLI: its name, its major version and its capabilities. Another program reads it before it runs a capability. |
| [`package`](CLI-HELP.md#underpost-package) | Generates the package manifests a deploy id owns, from the engine manifest and the deploy's product catalog, and installs the dependencies that catalog pins. |
| [`socketsecurity`](CLI-HELP.md#underpost-socketsecurity) | Security audit through the Socket.dev free plan: dependency security (advisories, supply chain alerts, free security patches in .socket/manifest.json) and source code risk (alerts on this project's own code). |
| [`graphify`](CLI-HELP.md#underpost-graphify) | Builds the code graph of a checkout with the pinned Graphify release, code only, and stamps it. The graph directory is --out, else ENGINE_GRAPH of the workspace catalog. |
| [`release`](CLI-HELP.md#underpost-release) | Release helpers of the Underpost CLI: CI pushes, PWA builds, the CLI reference, the changelog and change summaries. --build and --deploy are a deprecated legacy flow; `underpost run template-deploy` is the release and deployment lifecycle. |
| [`source-release`](CLI-HELP.md#underpost-source-release) | Source channels, the Release Job and the release store. |
| [`deployment`](CLI-HELP.md#underpost-deployment) | The deployment descriptors of every environment and the release groups of production deployments, in the lifecycle store. No operation writes to GitHub. |
| [`private-release`](CLI-HELP.md#underpost-private-release) | A private production release: signed plan, private source acquisition, pinned public dependency reads, local build, private transfer and evidence. It never reads a public source repository, pushes, dispatches a workflow or publishes a package or image. |
| [`auth`](CLI-HELP.md#underpost-auth) | Authentication and authorization: one signed policy (engine-private/deploy/conf.identity.json) with one root-workstation authority and the account bindings of every other actor: (node, Unix account, one ssh-login key) -> grants (role + scope) -> operations. Every command is decided before its action runs. OpenSSH and sudoers take the bindings of each node (reconcile, which wireguard --sync runs on every node); Kubernetes, GitHub and MAAS keep their own authorization. |

<!-- cli-index-end -->
