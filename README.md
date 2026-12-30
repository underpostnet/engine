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


**On-premise bare-metal Homelab-Edge and CI/CD application-delivery platform built around declarative configuration, typed operations, and reconciliation.**

Its CLI is the operator interface for provisioning physical machines, managing virtualization hosts, configuring private networking, orchestrating independent Kubernetes distributions, and delivering application workloads.

Underpost acts as a **deployment confederator**: it coordinates multiple infrastructure and Kubernetes topologies through a common operational model without collapsing them into one cluster or removing their independent control planes.

The platform connects:

- Physical infrastructure and virtual-machine hosts.
- Independent Kubernetes distributions and environments.
- Private WireGuard networking and public edge services.
- Container images, application runtimes, and deployment pipelines.
- Object storage, backups, monitoring, and operational automation.

The objective is to make heterogeneous infrastructure manageable through one consistent CLI and a set of versioned configuration contracts.

## Deployment federation

Underpost supports three distinct deployment topologies.

| Topology            | Infrastructure       | Kubernetes distribution | Purpose                                   |
| ------------------- | -------------------- | ----------------------- | ----------------------------------------- |
| `vm-k3s`            | LXD virtual machines | K3s                     | Independent production VM cluster         |
| `baremetal-kubeadm` | Physical machines    | kubeadm                 | Independent production bare-metal cluster |
| `workstation-kind`  | Local Docker         | Kind                    | Local development sandbox                 |

### Independent control planes

Each topology is an independent Kubernetes environment.

- `vm-k3s` runs Kubernetes nodes inside LXD virtual machines hosted by physical hypervisors.
- `baremetal-kubeadm` runs directly on physical machines.
- `workstation-kind` provides an isolated local development environment.

A VM-based Kubernetes node and a physical Kubernetes node can participate in different environments without requiring their clusters to share a control plane.

Underpost preserves each topology's:

- Cluster identity and API endpoint.
- Kubernetes distribution and lifecycle.
- Node membership and role assignments.
- Network and routing boundaries.
- Deployment configuration and reconciliation state.

**Federation does not mean merging clusters.** It means coordinating deployments and infrastructure operations across independently managed environments.

## Network federation

Underpost uses a private WireGuard network and a stable public edge endpoint to connect infrastructure across different locations and networks.

<p align="center">
  <img src="https://underpost.net/assets/lab/underpost-network-federation.png" alt="underpost network federation"/>
</p>

### Network responsibilities

| Component               | Responsibility                                                           |
| ----------------------- | ------------------------------------------------------------------------ |
| Public VPS              | Stable public endpoint for externally reachable services                 |
| HAProxy                 | Edge gateway and traffic routing in front of the private transport       |
| WireGuard               | Encrypted Layer 3 connectivity between infrastructure nodes              |
| Underpost CLI           | Peer configuration, network reconciliation, and deployment coordination  |
| Kubernetes environments | Preserve their own API endpoints, service networks, and cluster identity |

The public VPS provides a stable network entry point. WireGuard provides private connectivity, while HAProxy handles the edge gateway responsibilities.

The private overlay is not a replacement for Kubernetes networking. Each Kubernetes distribution retains its own internal networking and service model.

Underpost's responsibility is to reconcile the connectivity required by declared infrastructure and deployment relationships.

## Infrastructure management

Underpost provides a common operational interface for physical machines, virtual-machine hosts, and Kubernetes nodes.

### Bare-metal provisioning

The `baremetal` command manages Rocky Linux provisioning and node commissioning.

Supported workflow families include:

- AMD64 and ARM64 installation workflows.
- Ephemeral installer environments.
- Signed commissioning plans and controlled enrollment.
- Hardware-specific boot adapters.
- NFS-root provisioning for diskless hardware.
- Node identity, SSH trust, and WireGuard enrollment.
- Kubernetes membership and readiness verification.

Provisioning is declarative: workflow profiles, deployment policy, and node documents define the intended machine configuration.

A commissioned node follows a controlled lifecycle with explicit verification and recovery stages.

### LXD virtualization

The `lxd` command manages physical virtualization hosts and their K3s virtual machines.

A standard production hypervisor topology contains at least:

| VM role       | Responsibility         |
| ------------- | ---------------------- |
| `k3s-control` | K3s control plane      |
| `k3s-worker`  | K3s workload execution |

Additional hypervisor hosts can contribute VMs to the same independent K3s environment, subject to network reachability, cluster identity, and join validation.

A physical host running LXD/K3s is a different infrastructure role from a physical machine enrolled directly into `baremetal-kubeadm`. The two topologies remain independent.

## Application delivery

Underpost provides a lifecycle for building, releasing, and deploying applications across configured environments.

The platform includes:

- Declarative deployment configuration.
- Container image build and distribution.
- Kubernetes workload orchestration.
- Environment-specific configuration.
- TLS and ingress lifecycle management.
- Namespace placement and migration.
- Release planning, validation, and rollback workflows.
- GitHub repository and CI/CD automation.

A deployment identifies its product runtime, configuration, image or artifact, and target environment.

Application publication and production deployment are separate operations: publishing an artifact does not implicitly deploy it.

## Object storage and data services

Underpost provides a storage abstraction for application assets and operational data.

### Object storage

The object storage layer supports provider-backed storage operations.

- **Cloudinary** is the configured object-storage provider for media and application assets.
- A local `file:` storage driver provides filesystem-backed storage where appropriate.
- The CLI exposes storage operations such as asset upload, retrieval, deletion, and manifest synchronization.

The storage provider is separated from the application runtime so workloads can consume storage through an explicit contract.

### Data services

The platform also provides operational tooling for database lifecycle management, including:

- MongoDB and MariaDB operations.
- Backup and restore workflows.
- Backup verification and restore drills.
- Retention and collection operations.

Database drivers belong to the data-services provider, not to the minimal infrastructure Core.

## Observability and operations

Underpost provides tools for infrastructure and application operations:

| Domain           | Capabilities                                                        |
| ---------------- | ------------------------------------------------------------------- |
| Monitoring       | Health checks, dashboards, metrics, and monitoring stack management |
| Events           | Operational event dispatch and monitoring rules                     |
| SSH and identity | Node-scoped access, credentials, and account reconciliation         |
| TLS              | Certificate and TLS resource lifecycle                              |
| Ingress          | Gateway and HTTP routing reconciliation                             |
| State            | Runtime state and health information                                |
| Security         | Dependency and source-code security auditing                        |
| Release          | Versioned artifacts, release orchestration, and rollback workflows  |

Operations should be inspectable before they mutate infrastructure. Commands that change hosts or clusters expose their plans, validation results, and execution outcomes.

## Package architecture

Underpost separates the operator CLI from application building and runtime responsibilities.

| Package / product           | Responsibility                                          |
| --------------------------- | ------------------------------------------------------- |
| `underpost`                 | Infrastructure Core and operator CLI                    |
| `@underpostnet/runtime`     | Shared runtime foundation                               |
| `@underpostnet/pwa-builder` | Optional application and PWA build tooling              |
| Product runtimes            | Independently owned application runtime implementations |
| Application template        | Versioned project starter archive                       |

Core orchestrates infrastructure and workloads through explicit interfaces. It does not need to import every product runtime or application build dependency.

The PWA Builder is an extension, not a mandatory part of the infrastructure CLI. Product images start their own runtime entry points rather than depending on a globally installed CLI.

The canonical source repository is the Underpost engine. Distribution repositories are projections of independently versioned packages.

## Cyberia

Cyberia is an MMO platform extension built on top of Underpost.

Its runtime is divided into three independent components:

| Component        | Technology      | Responsibility                                                         |
| ---------------- | --------------- | ---------------------------------------------------------------------- |
| `engine-cyberia` | Node.js         | Content authority, persistence, world configuration, and data services |
| `cyberia-server` | Go              | Authoritative simulation and multiplayer state                         |
| `cyberia-client` | C / WebAssembly | Rendering, UI, input, and client-side presentation                     |

Each component owns its own lifecycle and runtime boundary.

Underpost provides the infrastructure and application-delivery capabilities used to build and operate the Cyberia ecosystem.

## Quick start

Install the CLI:

```bash
npm install -g underpost
```

Check the installed version and available commands:

```bash
underpost --version
underpost --help
```

Create an application from a versioned template:

```bash
underpost new app-name --template ./application-template.tar.gz

cd app-name
underpost install
```

Build and run the application using its declared scripts:

```bash
npm run build
npm start
```

For a project that declares the PWA Builder, use the version installed by its application lockfile:

```bash
npm exec -- pwa-builder build dd-default
```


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
| [`sandbox`](CLI-HELP.md#underpost-sandbox) | The Development Sandbox: a local Kind cluster with MongoDB and Valkey, exposed on 127.0.0.1. Only reset removes a cluster or data, and nothing stops a process the sandbox did not start. |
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
| [`release`](CLI-HELP.md#underpost-release) | Release helpers of the Underpost CLI: CI pushes, PWA builds, the CLI reference, the changelog and change summaries. --build sets the version of the engine and its npm packages; `underpost run template-deploy` is the release and deployment lifecycle. --deploy is a deprecated legacy flow. |
| [`source-release`](CLI-HELP.md#underpost-source-release) | Source channels, the Release Job and the release store. |
| [`deployment`](CLI-HELP.md#underpost-deployment) | The deployment descriptors of every environment and the release groups of production deployments, in the lifecycle store. No operation writes to GitHub. |
| [`private-release`](CLI-HELP.md#underpost-private-release) | A private production release: signed plan, private source acquisition, pinned public dependency reads, local build, private transfer and evidence. It never reads a public source repository, pushes, dispatches a workflow or publishes a package or image. |
| [`auth`](CLI-HELP.md#underpost-auth) | Authentication and authorization: one signed policy (engine-private/deploy/conf.identity.json) with one root-workstation authority and the account bindings of every other actor: (node, Unix account, one ssh-login key) -> grants (role + scope) -> operations. Every command is decided before its action runs. OpenSSH and sudoers take the bindings of each node (reconcile, which wireguard --sync runs on every node); Kubernetes, GitHub and MAAS keep their own authorization. |

<!-- cli-index-end -->


## Documentation

- [Platform overview](https://underpost.net/docs/)
- [Underpost documentation](https://www.nexodev.org/docs?cid=src)
- [CLI command reference](https://github.com/underpostnet/engine/blob/master/CLI-HELP.md)
- [LXD management](https://github.com/underpostnet/engine/blob/master/src/client/public/docs/nexodev/how-to/manage-lxd-containers.md)
- [Cyberia architecture](https://github.com/underpostnet/engine-cyberia/blob/master/src/client/public/docs/cyberia/explanation/architecture.md)

## Project

- [Source repository](https://github.com/underpostnet/engine)
- [npm package](https://www.npmjs.com/package/underpost)
- [Issues](https://github.com/underpostnet/engine/issues)
- [License](https://github.com/underpostnet/engine/blob/master/LICENSE)

