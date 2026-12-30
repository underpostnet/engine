# Underpost CLI

> underpost ci/cd cli v4.5.0

**Usage:** `underpost [options] [command]`

## Distribution

| Name | What it is |
| --- | --- |
| `underpost` | The published operator CLI: the package of packages/underpost-cli. Install it with npm install -g underpost. It holds no application runtime. |
| `bin/index.js of the engine checkout` | The development shim: npm link makes it underpost, and it runs the CLI of the Core workspace of the checkout. It is never published. |
| `pwa-builder` | The command of @underpostnet/pwa-builder. An application declares the Builder; after underpost install, npm exec -- pwa-builder runs the version of its lockfile. |
| `@underpostnet/runtime` | The runtime library of Core, the Builder host and the product images. It has no command. |
| `Product image entry points` | Each image starts its own entry point, never the global CLI. underpost package --runtime-map lists the entry point, image and lockfile of each deploy id from the catalogs. |
| `dd-<id>` | A deploy id: one configuration of engine-private/conf. Its catalog selects its runtime and image. |

## Global options

| Option | Description |
| --- | --- |
| `-V, --version` | output the version number |
| `--execution-profile <profile>` | Execution profile: the side-effect classes this run may cause, never a permission. One of: LIVE_CLUSTER, HERMETIC_BUILD, OFFLINE_DRY_RUN. LIVE_CLUSTER Every side-effect class: cluster and host mutation may run. Grants no permission (see auth). HERMETIC_BUILD Build outputs only: no cluster, host or network side effects. OFFLINE_DRY_RUN Nothing executes; every command is reported as intent. |
| `--config-dir <path>` | The host configuration root: the directory of the host configuration store (.env). Default: UNDERPOST_CONFIG_DIR, else the global installation of underpost, else the user configuration root. |
| `--project-dir <path>` | The workspace root of this command. Default: UNDERPOST_PROJECT_DIR of the shell, then the nearest workspace at or above the working directory, then UNDERPOST_PROJECT_DIR of the host configuration (underpost host set). A project command runs from the workspace root, so its relative paths resolve from there. The repository commands (new, clone, fetch, pull, push, sync, discard, init, status, cmt, merge-dependabot, github dispatch, github repo, github repos observed, github repos validate, github repos reconcile, github repos plan, github pr-check, root) act on the working directory. |
| `--context <context>` | The kubeconfig context this command and each command it starts reach, instead of environments.<env>.context of conf.cluster.json. No kubeconfig changes. |
| `--current-context` | Reach the current kubeconfig context when conf.cluster.json names no context for the environment. The first change verifies the cluster against environments.<env>.cluster and prints it. |
| `-h, --help` | display help for command |

## Commands

| Command | Description |
| --- | --- |
| [`new`](#underpost-new) | Initializes a new Underpost project, service, or configuration. |
| [`site`](#underpost-site) | Provisions sites in the configuration of a deployment: clients, host/path routes, and the existing APIs and components they use. Each operation prints its change plan and applies it as one change set. |
| [`client`](#underpost-client) | Builds client assets, single replicas, and/or syncs environment ports. |
| [`start`](#underpost-start) | Initiates application servers, build pipelines, or other defined services based on the deployment ID. |
| [`clone`](#underpost-clone) | Clones a repository into a directory that does not exist or is empty. |
| [`fetch`](#underpost-fetch) | Updates the remote-tracking refs of a repository; the working tree and the branches stay. |
| [`pull`](#underpost-pull) | Fast-forwards the current branch to a remote branch. Never merges, rebases or replaces: a diverged history fails and nothing changes. |
| [`push`](#underpost-push) | Publishes HEAD to a branch of a remote and logs the published commit. |
| [`sync`](#underpost-sync) | Replaces a managed checkout with the tip of a repository branch: origin is repointed, local commits of the branch, tracked changes and untracked files are discarded, ignored files stay. For deploy checkouts, never for working repositories. |
| [`discard`](#underpost-discard) | Lists the staged, unstaged and untracked changes under each path, with its repository root, and with --force discards them. |
| [`init`](#underpost-init) | Initializes a repository, or keeps the one there, with the commit identity of GITHUB_USERNAME and GITHUB_EMAIL. |
| [`status`](#underpost-status) | Reads the state of a repository; nothing changes. One query per call; the short status without one. |
| [`cmt`](#underpost-cmt) | Commits the staged changes with a Conventional Commit message: type(scope): description. |
| [`merge-dependabot`](#underpost-merge-dependabot) | Fetches origin and merges each origin/dependabot/* branch into the base branch, one at a time, and prints ok or failed for each. Local changes are stashed and come back, with the branch you were on; nothing is pushed. |
| [`github`](#underpost-github) | GitHub automation: workflows, repository metadata and pull request checks. |
| [`static`](#underpost-static) | Manages static build of page, bundles, and documentation with comprehensive customization options. |
| [`pwa`](#underpost-pwa) | The PWA Builder (@underpostnet/pwa-builder) with the capabilities of the CLI: build, static and bundle. The standalone `pwa-builder` binary runs the same Builder without the CLI. |
| [`permissions`](#underpost-permissions) | Audits and repairs the permissions of the private trees of a workspace: engine-private, .underpost and the .env files of its root. A file is classified by its content; a repair only removes permissions. |
| [`root`](#underpost-root) | Displays the root path of the npm installation. |
| [`tmp`](#underpost-tmp) | Shows what fills the temporary directories of this host, and the RAM of a /tmp on tmpfs. With --apply: removes the entries no process uses. Root covers the entries of every account. |
| [`ip`](#underpost-ip) | Displays the current public machine IP addresses. |
| [`cluster`](#underpost-cluster) | Manages Kubernetes clusters, defaulting to Kind cluster initialization. |
| [`deploy`](#underpost-deploy) | Manages application deployments, defaulting to deploying development pods. |
| [`secret`](#underpost-secret) | Workload secret store: SOPS/Age encrypted credentials projected as Kubernetes Secrets. |
| [`host`](#underpost-host) | Host configuration: the node-level operational environment shared by the cluster. |
| [`app`](#underpost-app) | Application environment: one deployment's runtime configuration. |
| [`state`](#underpost-state) | Runtime state: live container execution state, health and metrics, exported off-cluster. |
| [`image`](#underpost-image) | Manages Docker images, including building, saving, and loading into Kubernetes clusters. |
| [`install`](#underpost-install) | Installs the dependencies of the application in the working directory from its own lockfile, with npm ci. It refuses an application with no lockfile or a lockfile that does not match its manifest. |
| [`db`](#underpost-db) | Manages MariaDB and MongoDB databases: sealed backups in the object store, restores, verification and restore drills, retention, statistics, and collection operations. |
| [`metadata`](#underpost-metadata) | Manages cluster metadata operations, including import and export. |
| [`cron`](#underpost-cron) | Manages cron jobs: execute jobs directly or generate and apply K8s CronJob manifests. |
| [`fs`](#underpost-fs) | Uploads, pulls, or deletes Cloudinary assets and synchronizes the selected storage manifest. |
| [`monitor`](#underpost-monitor) | Manages health server monitoring, the cluster observability stack, and host dashboards. |
| [`event`](#underpost-event) | Dispatches operational events and provisions the monitoring rules that trigger them. |
| [`ssh`](#underpost-ssh) | Manages the local SSH service and Unix accounts. The account bindings of the policy own login keys, sudoers rules and connections: node bin auth users add, then node bin auth reconcile. |
| [`wireguard`](#underpost-wireguard) | Manages the WireGuard L3 hub-and-spoke transport and the HAProxy edge gateway in front of it. |
| [`haproxy`](#underpost-haproxy) | Manages the HAProxy edge gateway over the WireGuard transport (same subsystem as `underpost wireguard`). |
| [`vultr`](#underpost-vultr) | Meters the edge VPS bandwidth against its Vultr plan quota and blocks egress before overage accrues. |
| [`sandbox`](#underpost-sandbox) | The Development Sandbox: a local Kind cluster with MongoDB and Valkey, exposed on 127.0.0.1. Only reset removes a cluster or data, and nothing stops a process the sandbox did not start. |
| [`namespace`](#underpost-namespace) | Kubernetes placement from engine-private/deploy/conf.cluster.json: the context, the DNS domain and the namespace of each resource, the live cluster against it, and its migration. Capture is not a backup. Only migrate moves a resource: it deletes the source installation, installs it again in its destination and restarts its consumers, one unit at a time; until a unit is ready in its destination every command reaches its source. Nothing here deletes a namespace or rewrites an environment file. |
| [`tls`](#underpost-tls) | TLS lifecycle: the ACME ClusterIssuer, the cert-manager Certificates, the TLS Secrets and self-signed TLS of the hosts the deployments declare. environments.<env>.tls of conf.cluster.json sets the mode. It never deletes a Certificate or a TLS Secret to renew it, and never changes a workload. |
| [`ingress`](#underpost-ingress) | Routing: which deployment declares each host, the Gateway or HTTPProxy that serves it, and the routing objects a deployment leaves where it no longer runs. It never removes a shared object or one it cannot prove it owns. |
| [`run`](#underpost-run) | Runs one operation of the deployment lifecycle. Each runner takes the options of its contract only; `--dry-run` prints the plan of a runner that changes a cluster or a host. |
| [`test`](#underpost-test) | Runs the test projects locally, inside deployment pods, or as a cluster Job with Allure reporting. |
| [`docker-compose`](#underpost-docker-compose) | General-purpose Docker Compose development pipeline (mirrors the Kubernetes dev stack). |
| [`lxd`](#underpost-lxd) | Manages LXD virtual machines as K3s nodes (control plane or workers). |
| [`baremetal`](#underpost-baremetal) | Manages the MAAS control server of this host, its management network and MAAS inventory, and the nodes of two Rocky Linux 9 workflow profiles, both through the signed commissioning lifecycle that enrolls the node as a WireGuard peer and a kubeadm worker: iso-ram installs a disk; chroot-container boots a node-specific NFS root over TFTP, with its identity and data on the NFS target and no local disk. |
| [`contract`](#underpost-contract) | The machine contract of this CLI: its name, its major version and its capabilities. Another program reads it before it runs a capability. |
| [`package`](#underpost-package) | Generates the package manifests a deploy id owns, from the engine manifest and the deploy's product catalog, and installs the dependencies that catalog pins. |
| [`socketsecurity`](#underpost-socketsecurity) | Security audit through the Socket.dev free plan: dependency security (advisories, supply chain alerts, free security patches in .socket/manifest.json) and source code risk (alerts on this project's own code). |
| [`graphify`](#underpost-graphify) | Builds the code graph of a checkout with the pinned Graphify release, code only, and stamps it. The graph directory is --out, else ENGINE_GRAPH of the workspace catalog. |
| [`release`](#underpost-release) | Release helpers of the Underpost CLI: CI pushes, PWA builds, the CLI reference, the changelog and change summaries. --build sets the version of the engine and its npm packages; `underpost run template-deploy` is the release and deployment lifecycle. --deploy is a deprecated legacy flow. |
| [`source-release`](#underpost-source-release) | Source channels, the Release Job and the release store. |
| [`deployment`](#underpost-deployment) | The deployment descriptors of every environment and the release groups of production deployments, in the lifecycle store. No operation writes to GitHub. |
| [`private-release`](#underpost-private-release) | A private production release: signed plan, private source acquisition, pinned public dependency reads, local build, private transfer and evidence. It never reads a public source repository, pushes, dispatches a workflow or publishes a package or image. |
| [`auth`](#underpost-auth) | Authentication and authorization: one signed policy (engine-private/deploy/conf.identity.json) with one root-workstation authority and the account bindings of every other actor: (node, Unix account, one ssh-login key) -> grants (role + scope) -> operations. Every command is decided before its action runs. OpenSSH and sudoers take the bindings of each node (reconcile, which wireguard --sync runs on every node); Kubernetes, GitHub and MAAS keep their own authorization. |

## Command reference

## underpost new

Initializes a new Underpost project, service, or configuration.

**Usage:** `underpost new [options] [command] [app-name]`

### Arguments

| Argument | Description |
| --- | --- |
| `app-name` | The name of the new project. |

### Options

| Option | Description |
| --- | --- |
| `--deploy-id <deploy-id>` | Create deploy ID conf env files |
| `--sub-conf <sub-conf>` | Create sub conf env files |
| `--cluster` | Initialize the base cluster deploy folder engine-private/deploy from ./underpost.cluster.config.js: the WireGuard, event and cron conf files and a conf.cluster.json on one of its profiles. Existing files are kept. |
| `--placement <profile>` | With --cluster: the built-in profile conf.cluster.json selects. recommended (default): one namespace per responsibility for a new cluster; legacy: every resource where it has always run, to adopt an existing cluster. (default: "recommended") |
| `--build-repos` | Create deploy ID repositories |
| `--build` | Build the deployment to pwa-microservices-template (requires --deploy-id) |
| `--clean-template` | Clean the build directory (pwa-microservices-template) |
| `--sync-conf` | Sync configuration to private repositories (requires --deploy-id) |
| `--purge` | Remove the deploy ID from dd.routes, with its conf, its workflows and its repositories beside the engine (requires --deploy-id). Stop its workloads first: it reads no cluster. |
| `--dev` | Sets the development cli context |
| `--default-conf` | Write the conf manifest of --deploy-id (underpost.config.<deploy-id>.js) or of --conf-workflow-id (underpost.config.js). |
| `--conf-workflow-id <workflow-id>` | Set custom configuration workflow ID for conf generation |
| `--template <archive>` | With [app-name]: the application template archive, a path or a URL; the project goes into an empty directory. |
| `--template-digest <digest>` | With --template: the pinned sha256:<hex> of the archive; the manifest beside a local archive by default. |
| `-h, --help` | display help for command |

### Commands

| Command | Description |
| --- | --- |
| `api [options] <api-id>` | Generates a new API from a template API, and registers it in a deployment when one is named. |
| `ws [options] <ws-id>` | Generates a new WebSocket server from a template server, and binds it to routes when a deployment is named. |

---

## underpost new api

Generates a new API from a template API, and registers it in a deployment when one is named.

**Usage:** `underpost new api [options] <api-id>`

### Arguments

| Argument | Description |
| --- | --- |
| `api-id` | Id of the new API: src/api/<api-id> and src/client/services/<api-id>. |

### Options

| Option | Description |
| --- | --- |
| `--from <api-id>` | Template API the sources are generated from (default: default). |
| `--deploy-id <deploy-id>` | Registers the API in this deployment, as `underpost site add-api` does. |
| `--client <client-id>` | With --deploy-id: adds the API to the services of this client. |
| `--host <host>` | With --deploy-id: registers the API only on the routes of this hostname. |
| `--dry-run` | With --deploy-id: prints the registration plan without writing it. |
| `-h, --help` | display help for command |

---

## underpost new ws

Generates a new WebSocket server from a template server, and binds it to routes when a deployment is named.

**Usage:** `underpost new ws [options] <ws-id>`

### Arguments

| Argument | Description |
| --- | --- |
| `ws-id` | Id of the new WebSocket server: src/ws/<ws-id>. |

### Options

| Option | Description |
| --- | --- |
| `--from <ws-id>` | Template WebSocket server the sources are generated from (default: default). |
| `--deploy-id <deploy-id>` | Binds the server to routes of this deployment. |
| `--host <host>` | With --deploy-id: hostname of the routes. |
| `--paths <paths>` | With --deploy-id: comma-separated route paths (default: /). |
| `--dry-run` | With --deploy-id: prints the binding plan without writing it. |
| `-h, --help` | display help for command |

---

## underpost site

Provisions sites in the configuration of a deployment: clients, host/path routes, and the existing APIs and components they use. Each operation prints its change plan and applies it as one change set.

**Usage:** `underpost site [options] [command]`

### Options

| Option | Description |
| --- | --- |
| `-h, --help` | display help for command |

### Commands

| Command | Description |
| --- | --- |
| `create [options] <host>` | Creates a site: a cloned client, its primary route and its redirect route. |
| `clone-client [options] <from-client-id> <to-client-id>` | Clones a client under a new id: its conf.client.json and conf.ssr.json entries, components, services, SSR components, index module and public assets, and a route next to each route that serves the source client. |
| `clone-route [options] <from-route> <to-route>` | Clones a route and its development variants; the database name of a client route reads DB_NAME_<CLIENT>. |
| `add-api [options] <api-id>` | Registers an existing API on every route that serves APIs (a non-empty apis list), in the development variants and replicas of the deployment. |
| `add-component [options] <component-id>` | Registers a client component in the component lists of the deployment and its replicas. |
| `help [command]` | display help for command |

---

## underpost site create

Creates a site: a cloned client, its primary route and its redirect route.

**Usage:** `underpost site create [options] <host>`

### Arguments

| Argument | Description |
| --- | --- |
| `host` | Site hostname. The site serves www.<host> and redirects <host> to it. |

### Options

| Option | Description |
| --- | --- |
| `--client <client-id>` | Id of the new client. |
| `--deploy-id <deploy-id>` | Deployment the site is created in. |
| `--path <path>` | Route path of both hostnames. (default: "/") |
| `--from <client-id>` | Source client the new client is cloned from. (default: "default") |
| `--from-deploy-id <deploy-id>` | Deployment of the source client (default: the default template). |
| `--replace` | Replaces different entries at the two site routes. |
| `--dry-run` | Prints the change plan without writing it. |
| `-h, --help` | display help for command |

---

## underpost site clone-client

Clones a client under a new id: its conf.client.json and conf.ssr.json entries, components, services, SSR components, index module and public assets, and a route next to each route that serves the source client.

**Usage:** `underpost site clone-client [options] <from-client-id> <to-client-id>`

### Arguments

| Argument | Description |
| --- | --- |
| `from-client-id` | Source client. |
| `to-client-id` | New client. |

### Options

| Option | Description |
| --- | --- |
| `--deploy-id <deploy-id>` | Deployment the clone is created in. |
| `--from-deploy-id <deploy-id>` | Deployment of the source client (default: --deploy-id). |
| `--replace` | Replaces different entries at the clone routes. |
| `--dry-run` | Prints the change plan without writing it. |
| `-h, --help` | display help for command |

---

## underpost site clone-route

Clones a route and its development variants; the database name of a client route reads DB_NAME_<CLIENT>.

**Usage:** `underpost site clone-route [options] <from-route> <to-route>`

### Arguments

| Argument | Description |
| --- | --- |
| `from-route` | Source route, <host>[/path]. |
| `to-route` | Target route, <host>[/path]. |

### Options

| Option | Description |
| --- | --- |
| `--deploy-id <deploy-id>` | Deployment the route is created in. |
| `--from-deploy-id <deploy-id>` | Deployment of the source route (default: --deploy-id). |
| `--client <client-id>` | Client the route serves instead of the source client. |
| `--replace` | Replaces a different entry at the target route. |
| `--dry-run` | Prints the change plan without writing it. |
| `-h, --help` | display help for command |

---

## underpost site add-api

Registers an existing API on every route that serves APIs (a non-empty apis list), in the development variants and replicas of the deployment.

**Usage:** `underpost site add-api [options] <api-id>`

### Arguments

| Argument | Description |
| --- | --- |
| `api-id` | Existing API (src/api/<api-id>). |

### Options

| Option | Description |
| --- | --- |
| `--deploy-id <deploy-id>` | Deployment. |
| `--client <client-id>` | Adds the API to the services of this client. |
| `--host <host>` | Registers the API only on the routes of this hostname. |
| `--dry-run` | Prints the change plan without writing it. |
| `-h, --help` | display help for command |

---

## underpost site add-component

Registers a client component in the component lists of the deployment and its replicas.

**Usage:** `underpost site add-component [options] <component-id>`

### Arguments

| Argument | Description |
| --- | --- |
| `component-id` | Component module name (src/client/components/<submodule>/<component-id>.js). |

### Options

| Option | Description |
| --- | --- |
| `--deploy-id <deploy-id>` | Deployment. |
| `--all` | Every deployment of dd.routes, instead of --deploy-id. |
| `--client <client-id>` | Limits the clients to one. |
| `--submodule <submodule-id>` | Limits the component lists to one submodule. |
| `--dry-run` | Prints the change plan without writing it. |
| `-h, --help` | display help for command |

---

## underpost client

Builds client assets, single replicas, and/or syncs environment ports.

**Usage:** `underpost client [options] [command] [deploy-id] [sub-conf] [host] [path]`

### Arguments

| Argument | Description |
| --- | --- |
| `deploy-id` | The deployment ID to build. (default: "dd-default") |
| `sub-conf` | The sub-configuration for the build. (default: "") |
| `host` | Comma-separated hosts to filter the build. (default: "") |
| `path` | Comma-separated paths to filter the build. (default: "") |

### Options

| Option | Description |
| --- | --- |
| `--sync-env-port` | Sync environment port assignments across all deploy IDs |
| `--single-replica` | Build single replica folders instead of full client |
| `--build-zip` | Create zip files of the builds |
| `--split <mb>` | Split generated zip files into parts of the specified size in MB |
| `--unzip <build-prefix>` | Extract a built client zip or split zip parts using the given build prefix |
| `--merge-zip <build-prefix>` | Merge split ZIP parts back into a single ZIP file for the given build prefix |
| `--lite-build` | Skip full build (default is full build) |
| `--icons-build` | Build icons |
| `--ssr` | Rebuild only SSR views defined in conf.ssr.json, leaving client assets untouched |
| `--env <env>` | Target environment for the build (e.g. "production", "development"). Falls back to --dev, then NODE_ENV. |
| `--dev` | Sets the development cli context (shorthand for --env development). |
| `--docs <mode>` | TypeDoc site policy: auto (build in a full production build, keep the published site otherwise), skip, build, or watch (development preview of one client). (default: "auto") |
| `--docs-only` | Builds the documentation of the selected clients without their client assets. |
| `--docs-profile <profile>` | Resource profile of the TypeDoc task: heavy (a shared host) or container (alone in a build container). (default: "heavy") |
| `--build-id <build-id>` | Names the build in its logs and TypeDoc events (push-bundle sets it). |
| `-h, --help` | display help for command |

### Commands

| Command | Description |
| --- | --- |
| `sync-data-deploy` | Rebuilds the single-replica folders of every deployment, then syncs the environment ports of all deployments. It exits non-zero when a step fails. |

---

## underpost client sync-data-deploy

Rebuilds the single-replica folders of every deployment, then syncs the environment ports of all deployments. It exits non-zero when a step fails.

**Usage:** `underpost client sync-data-deploy [options]`

### Options

| Option | Description |
| --- | --- |
| `-h, --help` | display help for command |

---

## underpost start

Initiates application servers, build pipelines, or other defined services based on the deployment ID.

**Usage:** `underpost start [options] <deploy-id> [env]`

### Arguments

| Argument | Description |
| --- | --- |
| `deploy-id` | The unique identifier for the deployment configuration. |
| `env` | Optional: The environment to start (e.g., "development", "production"). (default: "development") |

### Options

| Option | Description |
| --- | --- |
| `--run` | Starts application servers and monitors their health. |
| `--build` | Triggers the client-side application build process. |
| `--underpost-quickly-install` | Uses Underpost Quickly Install for dependency installation. |
| `--skip-pull-repo-base` | Skips cloning the engine source repository, uses current workspace code directly. |
| `--skip-pull-private-repo` | Skips cloning the private configuration repository, uses the engine-private already in the workspace. |
| `--skip-full-build` | Skips the full client bundle build during deployment. |
| `--pull-bundle` | Restores the client bundle the deployment conf names instead of building the client (pwa bundle pull). |
| `--channel <channel>` | During --build, the source channel the engine source is cloned from: public (engine-<id>) or private (engine-<id>-private). (choices: "public", "private", default: "public") |
| `-h, --help` | display help for command |

---

## underpost clone

Clones a repository into a directory that does not exist or is empty.

**Usage:** `underpost clone [options] <repository> [destination]`

### Arguments

| Argument | Description |
| --- | --- |
| `repository` | The repository: "owner/repo" (GitHub over HTTPS), a clone URL or a path. |
| `destination` | The checkout directory; the repository name (<name>.git with --bare) by default. |

### Options

| Option | Description |
| --- | --- |
| `--branch <branch>` | Checks out this branch instead of the default one. |
| `--depth <depth>` | Clones a shallow history of this many commits. |
| `--sparse <directories>` | Checks out only these comma-separated directories. |
| `--bare` | Clones the git directory only. |
| `--replace` | Replaces an existing destination: the clone lands beside it and takes its place once it succeeded. |
| `-h, --help` | display help for command |

---

## underpost fetch

Updates the remote-tracking refs of a repository; the working tree and the branches stay.

**Usage:** `underpost fetch [options] [path]`

### Arguments

| Argument | Description |
| --- | --- |
| `path` | The repository directory. (default: ".") |

### Options

| Option | Description |
| --- | --- |
| `--remote <remote>` | The remote to fetch. (default: "origin") |
| `--branch <branch>` | Fetches only this branch. |
| `--prune` | Drops the tracking refs of the branches the remote no longer has. |
| `-h, --help` | display help for command |

---

## underpost pull

Fast-forwards the current branch to a remote branch. Never merges, rebases or replaces: a diverged history fails and nothing changes.

**Usage:** `underpost pull [options] [path] [repository]`

### Arguments

| Argument | Description |
| --- | --- |
| `path` | The repository directory. (default: ".") |
| `repository` | Pulls from this repository ("owner/repo" or a URL) instead of the tracked remote. |

### Options

| Option | Description |
| --- | --- |
| `--remote <remote>` | Pulls from this remote instead of the tracked one. |
| `--branch <branch>` | The remote branch; the tracked branch, else the current branch name, by default. |
| `-h, --help` | display help for command |

---

## underpost push

Publishes HEAD to a branch of a remote and logs the published commit.

**Usage:** `underpost push [options] [path] [repository]`

### Arguments

| Argument | Description |
| --- | --- |
| `path` | The repository directory. (default: ".") |
| `repository` | Pushes to this repository ("owner/repo" or a URL) instead of the tracked remote. |

### Options

| Option | Description |
| --- | --- |
| `--remote <remote>` | Pushes to this remote instead of the tracked one. |
| `--branch <branch>` | The remote branch; the current branch name by default. |
| `--force-with-lease` | Replaces the remote branch only while it holds what its remote-tracking ref last saw (a configured remote). |
| `-f, --force` | Replaces the remote branch whatever it holds, rewriting its history. |
| `--delete <branch>` | Deletes this branch of the remote, with its remote-tracking ref, instead of pushing. |
| `-h, --help` | display help for command |

---

## underpost sync

Replaces a managed checkout with the tip of a repository branch: origin is repointed, local commits of the branch, tracked changes and untracked files are discarded, ignored files stay. For deploy checkouts, never for working repositories.

**Usage:** `underpost sync [options] <path> <repository>`

### Arguments

| Argument | Description |
| --- | --- |
| `path` | The managed checkout; cloned when it holds none. |
| `repository` | The repository: "owner/repo" or a URL. |

### Options

| Option | Description |
| --- | --- |
| `--branch <branch>` | The branch to land on; the default branch of the repository by default. |
| `--dry-run` | Reports what the replacement would discard and changes nothing. |
| `-h, --help` | display help for command |

---

## underpost discard

Lists the staged, unstaged and untracked changes under each path, with its repository root, and with --force discards them.

**Usage:** `underpost discard [options] <paths...>`

### Arguments

| Argument | Description |
| --- | --- |
| `paths` | Repository roots, or directories inside one: only changes under them are discarded. |

### Options

| Option | Description |
| --- | --- |
| `--force` | Discards the listed changes; without it nothing changes. |
| `--ignored` | Discards ignored files too. |
| `--root` | Refuses a path that is not the root of its repository. |
| `-h, --help` | display help for command |

---

## underpost init

Initializes a repository, or keeps the one there, with the commit identity of GITHUB_USERNAME and GITHUB_EMAIL.

**Usage:** `underpost init [options] [path]`

### Arguments

| Argument | Description |
| --- | --- |
| `path` | The repository directory, created when missing. (default: ".") |

### Options

| Option | Description |
| --- | --- |
| `--origin <repository>` | Points origin at this repository ("owner/repo" or a URL). |
| `-h, --help` | display help for command |

---

## underpost status

Reads the state of a repository; nothing changes. One query per call; the short status without one.

**Usage:** `underpost status [options] [path]`

### Arguments

| Argument | Description |
| --- | --- |
| `path` | The repository directory. (default: ".") |

### Options

| Option | Description |
| --- | --- |
| `-b, --branch` | The current branch. |
| `--reflog [branch]` | The reflog of a branch, the current one by default. |
| `--contains <commit>` | The branches that contain a commit. |
| `--log [count]` | The latest commits with their files, and the command that shows their diffs. |
| `--unpushed` | With --log: the commits of HEAD no branch of origin holds, after fetching origin. |
| `--diff` | The word-diff command of the working tree changes. |
| `--staged` | With --diff: of the staged changes. |
| `--range <from[,to]>` | With --diff: between two commits, HEAD by default. |
| `--extension <extension>` | With --diff --range: only files with this extension. |
| `--message [nth]` | The message of the nth latest commit, the last by default. |
| `--remote-url` | The URL of origin, without credentials. |
| `--changes` | Prints "1" when the working tree has staged, unstaged or untracked changes, nothing otherwise. |
| `--reachable <repository>` | Whether a remote repository answers: true or false. |
| `--copy` | Copies the answer to the clipboard instead of printing it. |
| `-h, --help` | display help for command |

---

## underpost cmt

Commits the staged changes with a Conventional Commit message: type(scope): description.

**Usage:** `underpost cmt [options] [path] [type] [scope] [message]`

### Arguments

| Argument | Description |
| --- | --- |
| `path` | The repository directory. (default: ".") |
| `type` | The commit type: feat, fix, docs, style, refactor, perf, ci, cd, infra, build, test, chore, revert, backup, or a custom one with a message. (default: "feat") |
| `scope` | The scope of the commit. |
| `message` | The commit description; the default one of the type otherwise. |

### Options

| Option | Description |
| --- | --- |
| `--empty` | Commits with nothing staged. |
| `--amend` | Amends the last commit with the staged changes, keeping its message. |
| `--copy` | Copies the message to the clipboard instead of committing. |
| `--issue <reference>` | Adds the footer Refs: owner/repo#123 of the Issue the commit belongs to; 123 takes the GitHub origin. |
| `--types` | Lists the commit types. |
| `--undo [count]` | Undoes the last commits, 1 by default, keeping their changes staged; --copy copies the last message. |
| `-h, --help` | display help for command |

---

## underpost merge-dependabot

Fetches origin and merges each origin/dependabot/* branch into the base branch, one at a time, and prints ok or failed for each. Local changes are stashed and come back, with the branch you were on; nothing is pushed.

**Usage:** `underpost merge-dependabot [options] [path]`

### Arguments

| Argument | Description |
| --- | --- |
| `path` | The repository, or a directory inside it. (default: ".") |

### Options

| Option | Description |
| --- | --- |
| `--base <branch>` | The branch to merge into; the default branch of origin by default. |
| `-h, --help` | display help for command |

---

## underpost github

GitHub automation: workflows, repository metadata and pull request checks.

**Usage:** `underpost github [options] [command]`

### Options

| Option | Description |
| --- | --- |
| `-h, --help` | display help for command |

### Commands

| Command | Description |
| --- | --- |
| `dispatch [options] <repository> <workflow>` | Dispatches a workflow_dispatch workflow and prints the run GitHub created. Accepted is not completed: follow the run. |
| `repo [repository]` | Prints the metadata of a repository: default branch, visibility and the permissions of the credential. |
| `repos` | The repositories of the ecosystem: the observed state of an owner, and the desired catalog with its validation, reconciliation and public creation plan. Every command reads only. |
| `pr-check [options]` | Checks a pull request against the development lifecycle: branch, title and Issue keyword. Exits 1 when one fails. |
| `help [command]` | display help for command |

---

## underpost github dispatch

Dispatches a workflow_dispatch workflow and prints the run GitHub created. Accepted is not completed: follow the run.

**Usage:** `underpost github dispatch [options] <repository> <workflow>`

### Arguments

| Argument | Description |
| --- | --- |
| `repository` | The repository: "owner/repo" or a GitHub URL. |
| `workflow` | The workflow file name or id. |

### Options

| Option | Description |
| --- | --- |
| `--ref <ref>` | The ref the workflow runs on; the default branch by default. |
| `--input <key=value>` | A workflow input; repeat for each. |
| `-h, --help` | display help for command |

---

## underpost github repo

Prints the metadata of a repository: default branch, visibility and the permissions of the credential.

**Usage:** `underpost github repo [options] [repository]`

### Arguments

| Argument | Description |
| --- | --- |
| `repository` | The repository: "owner/repo" or a GitHub URL; the origin of the working directory by default. |

### Options

| Option | Description |
| --- | --- |
| `-h, --help` | display help for command |

---

## underpost github repos

The repositories of the ecosystem: the observed state of an owner, and the desired catalog with its validation, reconciliation and public creation plan. Every command reads only.

**Usage:** `underpost github repos [options] [command]`

### Options

| Option | Description |
| --- | --- |
| `-h, --help` | display help for command |

### Commands

| Command | Description |
| --- | --- |
| `observed [options] <owner>` | Lists every repository of an owner that the credential can read: visibility, archived state and default branch. Private repositories appear only to the user or to an organization member; the last line says whether the listing is complete. |
| `validate [options]` | Checks the desired catalog: its fields, each name against the naming resolver, and the creation, publication and mirror policies. Exits non-zero on a problem. |
| `reconcile [options]` | Compares the desired catalog with the observed repositories of its owners and with the repository references of the working directory: missing, unexpected, visibility, renames, mirrors, unconsumed sources, workflow guards, the private repository list and the public creation plan. Exits non-zero on a problem. |
| `plan [options]` | Prints a repository plan. A plan only: it creates nothing, and a private repository is never in it. |
| `help [command]` | display help for command |

---

## underpost github pr-check

Checks a pull request against the development lifecycle: branch, title and Issue keyword. Exits 1 when one fails.

**Usage:** `underpost github pr-check [options]`

### Options

| Option | Description |
| --- | --- |
| `--branch <branch>` | The head branch: a type (feat, chg, fix, chore or exp), a slash and a lowercase kebab-case slug. |
| `--title <title>` | The title: a Conventional Commit subject, type(scope): description. |
| `--body <body>` | The body: it names the Issue with Closes owner/repo#123, or Refs for one step. (default: "") |
| `-h, --help` | display help for command |

---

## underpost static

Manages static build of page, bundles, and documentation with comprehensive customization options.

**Usage:** `underpost static [options]`

### Options

| Option | Description |
| --- | --- |
| `--page <ssr-component-path>` | Build custom static pages. |
| `--title <title>` | Sets a custom title for the static page (deprecated: use --config-file). |
| `--output-path <output-path>` | Sets the output path for the generated static page. |
| `--description <description>` | Page description for SEO. |
| `--keywords <keywords>` | Comma-separated keywords for SEO. |
| `--author <author>` | Page author. |
| `--theme-color <color>` | Theme color for mobile browsers. |
| `--canonical-url <url>` | Canonical URL for SEO. |
| `--thumbnail <url>` | Open Graph thumbnail image URL. |
| `--locale <locale>` | Page locale (default: en-US). |
| `--site-name <name>` | Site name for Open Graph. |
| `--head-scripts <paths>` | Comma-separated paths to scripts for head section. |
| `--body-scripts <paths>` | Comma-separated paths to scripts for body section. |
| `--styles <paths>` | Comma-separated paths to stylesheets. |
| `--favicon <path>` | Favicon path. |
| `--apple-touch-icon <path>` | Apple touch icon path. |
| `--manifest <path>` | Web manifest path. |
| `--head-components <paths>` | Comma-separated SSR head component paths. |
| `--body-components <paths>` | Comma-separated SSR body component paths. |
| `--build-path <build-path>` | Sets a custom build path for static documents or assets. |
| `--site-root <dir>` | Sets the directory the site serves at the build path, where the build writes the underpost.manifest the page links (default: the output directory). |
| `--application <name>` | Sets the application the build manifest names (default: the page component name). Pages of one site share it. |
| `--env <env>` | Sets the environment for the static build (e.g., "development", "production"). |
| `--minify` | Minify HTML output (default: true for production). |
| `--no-minify` | Disable HTML minification. |
| `--config-file <path>` | Path to JSON configuration file. |
| `--generate-config [path]` | Generate a template configuration file. |
| `--lang <lang>` | HTML lang attribute (default: en). |
| `--dir <dir>` | HTML dir attribute (default: ltr). |
| `--dev` | Sets the development cli context |
| `--run-sv [port]` | Serves the output directory to preview the static build (default port: 5000). |
| `-h, --help` | display help for command |

---

## underpost pwa

The PWA Builder (@underpostnet/pwa-builder) with the capabilities of the CLI: build, static and bundle. The standalone `pwa-builder` binary runs the same Builder without the CLI.

**Usage:** `underpost pwa [options] [command]`

### Options

| Option | Description |
| --- | --- |
| `-h, --help` | display help for command |

### Commands

| Command | Description |
| --- | --- |
| `build [options] [deploy-id] [sub-conf] [host] [path]` | Prepares a deployment and builds its clients with the Builder, as `client` does. |
| `static [options]` | Generates one static page and the build manifest of its site. |
| `bundle [options] <action> [hosts]` | Writes the local bundle of the built clients of a deployment, or builds and pushes, pulls, verifies or prunes its release bundles. |
| `help [command]` | display help for command |

---

## underpost pwa build

Prepares a deployment and builds its clients with the Builder, as `client` does.

**Usage:** `underpost pwa build [options] [deploy-id] [sub-conf] [host] [path]`

### Arguments

| Argument | Description |
| --- | --- |
| `deploy-id` | The deployment ID to build. (default: "dd-default") |
| `sub-conf` | The sub-configuration for the build. (default: "") |
| `host` | Comma-separated hosts to filter the build. (default: "") |
| `path` | Comma-separated paths to filter the build. (default: "") |

### Options

| Option | Description |
| --- | --- |
| `--sync-env-port` | Sync environment port assignments across all deploy IDs |
| `--single-replica` | Build single replica folders instead of full client |
| `--build-zip` | Create zip files of the builds |
| `--split <mb>` | Split generated zip files into parts of the specified size in MB |
| `--unzip <build-prefix>` | Extract a built client zip or split zip parts using the given build prefix |
| `--merge-zip <build-prefix>` | Merge split ZIP parts back into a single ZIP file for the given build prefix |
| `--lite-build` | Skip full build (default is full build) |
| `--icons-build` | Build icons |
| `--ssr` | Rebuild only SSR views defined in conf.ssr.json, leaving client assets untouched |
| `--env <env>` | Target environment for the build (e.g. "production", "development"). Falls back to --dev, then NODE_ENV. |
| `--dev` | Sets the development cli context (shorthand for --env development). |
| `--docs <mode>` | TypeDoc site policy: auto (build in a full production build, keep the published site otherwise), skip, build, or watch (development preview of one client). (default: "auto") |
| `--docs-only` | Builds the documentation of the selected clients without their client assets. |
| `--docs-profile <profile>` | Resource profile of the TypeDoc task: heavy (a shared host) or container (alone in a build container). (default: "heavy") |
| `--build-id <build-id>` | Names the build in its logs and TypeDoc events (push-bundle sets it). |
| `-h, --help` | display help for command |

---

## underpost pwa static

Generates one static page and the build manifest of its site.

**Usage:** `underpost pwa static [options]`

### Options

| Option | Description |
| --- | --- |
| `--page <ssr-component-path>` | Build custom static pages. |
| `--title <title>` | Sets a custom title for the static page (deprecated: use --config-file). |
| `--output-path <output-path>` | Sets the output path for the generated static page. |
| `--description <description>` | Page description for SEO. |
| `--keywords <keywords>` | Comma-separated keywords for SEO. |
| `--author <author>` | Page author. |
| `--theme-color <color>` | Theme color for mobile browsers. |
| `--canonical-url <url>` | Canonical URL for SEO. |
| `--thumbnail <url>` | Open Graph thumbnail image URL. |
| `--locale <locale>` | Page locale (default: en-US). |
| `--site-name <name>` | Site name for Open Graph. |
| `--head-scripts <paths>` | Comma-separated paths to scripts for head section. |
| `--body-scripts <paths>` | Comma-separated paths to scripts for body section. |
| `--styles <paths>` | Comma-separated paths to stylesheets. |
| `--favicon <path>` | Favicon path. |
| `--apple-touch-icon <path>` | Apple touch icon path. |
| `--manifest <path>` | Web manifest path. |
| `--head-components <paths>` | Comma-separated SSR head component paths. |
| `--body-components <paths>` | Comma-separated SSR body component paths. |
| `--build-path <build-path>` | Sets a custom build path for static documents or assets. |
| `--site-root <dir>` | Sets the directory the site serves at the build path, where the build writes the underpost.manifest the page links (default: the output directory). |
| `--application <name>` | Sets the application the build manifest names (default: the page component name). Pages of one site share it. |
| `--env <env>` | Sets the environment for the static build (e.g., "development", "production"). |
| `--minify` | Minify HTML output (default: true for production). |
| `--no-minify` | Disable HTML minification. |
| `--config-file <path>` | Path to JSON configuration file. |
| `--generate-config [path]` | Generate a template configuration file. |
| `--lang <lang>` | HTML lang attribute (default: en). |
| `--dir <dir>` | HTML dir attribute (default: ltr). |
| `--dev` | Sets the development cli context |
| `--run-sv [port]` | Serves the output directory to preview the static build (default port: 5000). |
| `-h, --help` | display help for command |

---

## underpost pwa bundle

Writes the local bundle of the built clients of a deployment, or builds and pushes, pulls, verifies or prunes its release bundles.

**Usage:** `underpost pwa bundle [options] <action> [hosts]`

### Arguments

| Argument | Description |
| --- | --- |
| `action` | One of local, push, pull, verify, prune. |
| `hosts` | Comma-separated hosts; every host of the deployment by default. (default: "") |

### Options

| Option | Description |
| --- | --- |
| `--deploy-id <deploy-id>` | The deployment. (default: "dd-default") |
| `--split <mb>` | push: the part size in MB, or none. |
| `--release <release-id>` | push: the deploy release; v<version>-<engine commit> by default. |
| `--image <image>` | push: the runtime image the release deploys. |
| `--bundle <reference>` | pull and verify: the exact bundle; the one the deployment conf names by default. prune: the comma-separated bundles to keep. |
| `--out <dir>` | local: the bundle directory, from the working directory; build/bundles by default. |
| `--dev` | Uses the development environment. |
| `-h, --help` | display help for command |

---

## underpost permissions

**Usage:** `underpost permissions [options] [command]`

### Options

| Option | Description |
| --- | --- |
| `-h, --help` | display help for command |

### Commands

| Command | Description |
| --- | --- |
| `audit [options] [paths...]` | Reports each entry whose mode or ACL allows more than its class needs. Reads only; exits 3 on a finding. |
| `repair [options] [paths...]` | Prints the repair plan. With --apply: one transaction under the state root (lock, backup, record, checkpoints), removes the permissions the plan names, audits again and prints the rollback command. |
| `share [options] <dir>` | Shares a directory with a group of host users: group, owner and default ACL. Changes host files. |
| `rollback [options] <backup-directory>` | Restores the owners, modes, flags and ACLs of a repair from its backup, then compares them with it. |
| `help [command]` | display help for command |

---

## underpost permissions audit

Reports each entry whose mode or ACL allows more than its class needs. Reads only; exits 3 on a finding.

**Usage:** `underpost permissions audit [options] [paths...]`

### Arguments

| Argument | Description |
| --- | --- |
| `paths` | Files or directories; the private trees of the workspace by default. |

### Options

| Option | Description |
| --- | --- |
| `--json` | Prints JSON. |
| `--shared <paths>` | Comma-separated directories approved as group collaboration roots: they keep group write, the set-group-ID bit and default ACL entries. A secret in them stays owner-only. Default: none. |
| `-h, --help` | display help for command |

---

## underpost permissions repair

Prints the repair plan. With --apply: one transaction under the state root (lock, backup, record, checkpoints), removes the permissions the plan names, audits again and prints the rollback command.

**Usage:** `underpost permissions repair [options] [paths...]`

### Arguments

| Argument | Description |
| --- | --- |
| `paths` | Files or directories; the private trees of the workspace by default. |

### Options

| Option | Description |
| --- | --- |
| `--json` | Prints JSON. |
| `--shared <paths>` | Comma-separated directories approved as group collaboration roots: they keep group write, the set-group-ID bit and default ACL entries. A secret in them stays owner-only. Default: none. |
| `--apply` | Applies the plan after the backup. Changes host files. |
| `-h, --help` | display help for command |

---

## underpost permissions share

Shares a directory with a group of host users: group, owner and default ACL. Changes host files.

**Usage:** `underpost permissions share [options] <dir>`

### Arguments

| Argument | Description |
| --- | --- |
| `dir` | The directory to share. |

### Options

| Option | Description |
| --- | --- |
| `--user <user>` | The user that joins the group, or that --add-user adds; admin by default. |
| `--group <group>` | The group that shares the directory; engine-dev by default. |
| `--add-user` | Gives the user access to an existing share; changes no owner and no group. |
| `--dry-run` | Prints the commands and changes nothing. |
| `-h, --help` | display help for command |

---

## underpost permissions rollback

Restores the owners, modes, flags and ACLs of a repair from its backup, then compares them with it.

**Usage:** `underpost permissions rollback [options] <backup-directory>`

### Arguments

| Argument | Description |
| --- | --- |
| `backup-directory` | The directory a repair printed. |

### Options

| Option | Description |
| --- | --- |
| `--json` | Prints JSON. |
| `-h, --help` | display help for command |

---

## underpost root

Displays the root path of the npm installation.

**Usage:** `underpost root [options]`

### Options

| Option | Description |
| --- | --- |
| `--json` | Prints JSON: the execution context (the package root, the workspace root and its source, the host configuration root, the storage roots and the working directory). |
| `-h, --help` | display help for command |

---

## underpost tmp

Shows what fills the temporary directories of this host, and the RAM of a /tmp on tmpfs. With --apply: removes the entries no process uses. Root covers the entries of every account.

**Usage:** `underpost tmp [options]`

### Options

| Option | Description |
| --- | --- |
| `--apply` | Removes the unused entries. Without it the command changes nothing. |
| `--min-age <hours>` | The hours without a change after which an unused entry can go, 1 or more. Lower it only while no build and no release runs. (default: 24) |
| `--field <fields>` | Prints only these fields of every entry, comma-separated: raw values, tab-separated. |
| `--table` | Prints a bordered table. |
| `--json` | Prints one JSON document of every entry. |
| `-h, --help` | display help for command |

---

## underpost ip

Displays the current public machine IP addresses.

**Usage:** `underpost ip [options] [ips]`

### Arguments

| Argument | Description |
| --- | --- |
| `ips` | Optional args comma-separated list of IP to process. |

### Options

| Option | Description |
| --- | --- |
| `--dhcp` | Fetches and displays the current Dynamic Host Configuration Protocol server IP address. |
| `--copy` | Copies the IP addresses to the clipboard. |
| `--ban-ingress-add` | Adds IP addresses to banned ingress list. |
| `--ban-ingress-remove` | Removes IP addresses from banned ingress list. |
| `--ban-ingress-list` | Lists all banned ingress IP addresses. |
| `--ban-ingress-clear` | Clears all banned ingress IP addresses. |
| `--ban-egress-add` | Adds IP addresses to banned egress list. |
| `--ban-egress-remove` | Removes IP addresses from banned egress list. |
| `--ban-egress-list` | Lists all banned egress IP addresses. |
| `--ban-egress-clear` | Clears all banned egress IP addresses. |
| `--ban-both-add` | Adds IP addresses to both banned ingress and egress lists. |
| `--ban-both-remove` | Removes IP addresses from both banned ingress and egress lists. |
| `--block-all-egress` | Blocks all outbound traffic from this host (keeps established/related connections). |
| `--unblock-all-egress` | Unblocks all outbound traffic and restores default ACCEPT policy. |
| `--block-all-ingress` | Blocks all new inbound traffic to this host (keeps established/related connections). |
| `--unblock-all-ingress` | Unblocks all inbound traffic and restores default ACCEPT policy. |
| `--block-ingress-port <ports>` | Blocks new inbound traffic on comma-separated TCP ports, leaving the management path reachable. |
| `--unblock-ingress-port <ports>` | Withdraws the port rules --block-ingress-port installed. |
| `--mac` | Prints the MAC address of the main network interface. |
| `--tables` | Prints the network tables of the host: links, addresses, routes and active NAT flows. A table it cannot read gets a warning and exit code 3. |
| `--static-ipv4` | Pins the default interface's current IPv4 address, gateway and DNS as a static NetworkManager profile. A timer restores the previous profile after 5 minutes unless the new binding is verified. |
| `--remove-static-ipv4` | Returns the default interface from a static NetworkManager profile to DHCP: the undo of --static-ipv4. The previous profile comes back when the DHCP server gives no lease. A second run changes nothing. |
| `--dry-run` | With --static-ipv4 or --remove-static-ipv4, prints the commands without applying them. |
| `-h, --help` | display help for command |

---

## underpost cluster

Manages Kubernetes clusters, defaulting to Kind cluster initialization.

**Usage:** `underpost cluster [options] [command] [pod-name]`

### Arguments

| Argument | Description |
| --- | --- |
| `pod-name` | Optional: Filters information by a specific pod name. |

### Options

| Option | Description |
| --- | --- |
| `--namespace-workloads <namespace>` | The namespace of the application workloads; overrides --namespace and conf.cluster.json. |
| `--namespace-releases <namespace>` | The namespace of the release Jobs; overrides conf.cluster.json. |
| `--namespace-platform <namespace>` | The namespace of the Underpost gateway and ingress; overrides conf.cluster.json. |
| `--namespace-operations <namespace>` | The namespace of the operational CronJobs; overrides conf.cluster.json. |
| `--namespace-observability <namespace>` | The namespace of the monitoring stack; overrides conf.cluster.json. |
| `--namespace-mongodb <namespace>` | The namespace of MongoDB; overrides conf.cluster.json. |
| `--namespace-mariadb <namespace>` | The namespace of MariaDB; overrides conf.cluster.json. |
| `--namespace-mysql <namespace>` | The namespace of MySQL; overrides conf.cluster.json. |
| `--namespace-postgresql <namespace>` | The namespace of PostgreSQL; overrides conf.cluster.json. |
| `--namespace-valkey <namespace>` | The namespace of Valkey; overrides conf.cluster.json. |
| `--namespace-ipfs <namespace>` | The namespace of IPFS Cluster; overrides conf.cluster.json. |
| `--namespace-envoy-gateway <namespace>` | The namespace of Envoy Gateway; overrides conf.cluster.json. |
| `--namespace-cert-manager <namespace>` | The namespace of cert-manager; overrides conf.cluster.json. |
| `--calico-node-internal-ip` | Sets the Calico node address of a kubeadm cluster to the Kubernetes node InternalIP and restarts calico-node. |
| `--info-capacity` | Prints the allocatable CPU and memory of --node-name, or of this node. It changes nothing. |
| `--reset` | Removes one cluster of this host: the Kind cluster --kind-cluster names, or with --kubeadm or --k3s the state of that runtime. |
| `--kind-cluster <name>` | For --reset: the one Kind cluster to delete (default kind). The context must be kind-<name> and reach its API server; no other Kind cluster changes. |
| `--reset-mongodb` | Performs a hard cleanup of only MongoDB-related resources (StatefulSet, PVCs/PVs, Secrets, ConfigMaps, caches) without restarting the whole node. Combined with --mongodb it instead wipes the retained hostPath volumes as part of that deploy, so the replica set starts from empty data. Combined with --reset of a Kind cluster, the MongoDB data of this host goes with the cluster; without it, that data stays. |
| `--mariadb` | Initializes the cluster with a MariaDB statefulset. |
| `--mysql` | Initializes the cluster with a MySQL statefulset. |
| `--mongodb` | Initializes the cluster with a MongoDB statefulset. |
| `--service-host <host>` | Set custom host/IP for exposed MongoDB and Valkey clients. |
| `--postgresql` | Initializes the cluster with a PostgreSQL statefulset. |
| `--kafka` | Initializes the cluster with the basic Kafka KRaft statefulset in the kafka namespace. |
| `--mongodb4` | Initializes the cluster with a MongoDB 4.4 service. |
| `--mongo-express` | Deploys the mongo-express web client for inspecting the MongoDB statefulset databases and collections. Reuses the mongodb-secret credentials, and drops them when the deployed mongod runs without --auth. Combine with --node-port to expose it on the node network. |
| `--valkey` | Initializes the cluster with a Valkey service. |
| `--ipfs` | Initializes the cluster with an ipfs-cluster statefulset. |
| `--contour` | Initializes the cluster with Project Contour base HTTPProxy and Envoy. |
| `--gateway-api` | Initializes the cluster with the Gateway API control plane (CRDs, Envoy Gateway, GatewayClass) used by generated HTTPRoute + QUIC/HTTP3 manifests. With --dev the data plane binds the listener ports on the host network for direct browser access. |
| `--gateway-class <name>` | GatewayClass name to provision (default "eg"). |
| `--ingress-node <node-name>` | Dedicated node for underpost-ingress when both routing stacks coexist. Workload placement flags do not move it. |
| `--node-port` | Exposes enabled ready services (e.g. MongoDB 4.4, Valkey) to the host/public network via their NodePort Service manifest. |
| `--node-name <k8s-node-name>` | The Kubernetes node of every resource this run installs; overrides the scheduling of conf.cluster.json. |
| `--cert-manager` | Installs cert-manager and reconciles the Let's Encrypt ClusterIssuer (node bin tls issuer reconcile). |
| `--dedicated-gpu` | Initializes the cluster with dedicated GPU base resources and environment settings. |
| `--kind` | Acts on a Kind cluster: the default without --kubeadm and --k3s. |
| `--kubeadm` | Initializes the cluster using kubeadm for control plane management. |
| `--pod-network-cidr <cidr>` | Sets custom pod network CIDR for kubeadm cluster initialization (defaults to "192.168.0.0/16"). |
| `--control-plane-endpoint <endpoint>` | The <host>:<port> of the API server for kubeadm cluster initialization. Without it, kubeadm uses the advertise address of this host. |
| `--grafana` | Initializes the cluster with the observability stack (Prometheus, Alertmanager, Blackbox Exporter, Grafana). Equivalent to --prom; both converge the one stack. |
| `--prom` | Initializes the cluster with the observability stack. It scrapes the pods of each deploy in conf.server.json. |
| `--dev` | Initializes a development-specific cluster configuration. |
| `--list-pods` | Displays detailed information about all pods. |
| `--pull-image` | Sets an optional associated image to pull during initialization. |
| `--init-host` | Installs the host tools of the cluster runtime named by --kubeadm or --k3s, or of every runtime (docker, podman, cri-o, kind, kubeadm, helm). |
| `--kubernetes-version <version>` | With --init-host: installs exactly this kubelet, kubeadm and kubectl version (1.<minor>.<patch>). |
| `--crio-version <version>` | With --init-host: installs exactly this cri-o version. |
| `--uninstall-host` | Uninstalls all host components installed by init-host. |
| `--config` | Sets the base Kubernetes node configuration. |
| `--chown` | Sets the appropriate ownership for Kubernetes kubeconfig files. |
| `--access <file>` | Merges the access to a further cluster into the kubeconfig of this account; - reads stdin. The current context stays. baremetal --cluster-access sends it to a node. |
| `--k3s` | Initializes the cluster using K3s (Lightweight Kubernetes). |
| `--remove-volume-host-paths` | Removes specified volume host paths after execution. |
| `--reset-mode <mode>` | Reset mode for --reset --k3s: "drain" (stop services, keep K3s installed) or "full" (uninstall + cleanup). Default: "full". |
| `--namespace <namespace>` | The namespace of the workloads; without it, engine-private/deploy/conf.cluster.json places them. Each other resource takes its --namespace-<resource> option. |
| `--replicas <replicas>` | Sets a custom number of replicas for statefulset deployments. |
| `-h, --help` | display help for command |

### Commands

| Command | Description |
| --- | --- |
| `lifecycle [options] <operation> [plan-id]` | The lifecycle of a kubeadm cluster as one signed plan of typed steps. status and plan change no node; prepare and finish change only engine-private; apply runs each step on the executor of its node from the state the plan recorded, after a backup; abort runs only the uncordon steps of the plan. It never regenerates the cluster CA, replaces a credential, resets kubeadm, recreates an etcd member, downgrades Kubernetes or moves Rocky Linux to another major release. |

---

## underpost cluster lifecycle

The lifecycle of a kubeadm cluster as one signed plan of typed steps. status and plan change no node; prepare and finish change only engine-private; apply runs each step on the executor of its node from the state the plan recorded, after a backup; abort runs only the uncordon steps of the plan. It never regenerates the cluster CA, replaces a credential, resets kubeadm, recreates an etcd member, downgrades Kubernetes or moves Rocky Linux to another major release.

**Usage:** `underpost cluster lifecycle [options] <operation> [plan-id]`

### Arguments

| Argument | Description |
| --- | --- |
| `operation` | status: each node, each reference to the API server endpoint and the stages a plan needs, or with a plan id its steps and the last log lines of the step it reached; prepare: write the bindings and the node document a rename plan needs; plan: sign a plan of the selected stages; apply: run a signed plan; resume: continue a plan whose run stopped; abort: end such a plan and return its drained nodes to service; report: the steps and verification of a plan, signed once it is complete; finish: retire the old name after a complete rename plan. |
| `plan-id` | For status, apply, resume, abort, report and finish: the plan. |

### Options

| Option | Description |
| --- | --- |
| `--env <env>` | The environment of conf.cluster.json: production (the default), development or test. |
| `--normalize-endpoint` | For plan: move the API server endpoint to the management address of the control plane. |
| `--upgrade-baseline <mode>` | For plan: upgrade the Rocky Linux 9 packages of each node. live: only packages that need no reboot, and never a reboot. reboot: every package, then one drain, reboot and uncordon per node, workers first. |
| `--upgrade-calico <target>` | For plan: upgrade the Calico that the Tigera operator installed, from pinned manifests. latest: the newest pinned release tested with the running Kubernetes; or one pinned 3.<minor>.<patch> release. With --upgrade-kubernetes it runs first, and the Kubernetes path counts on its release. |
| `--upgrade-kubernetes <target>` | For plan: upgrade Kubernetes and CRI-O one minor at a time. latest: the newest release every node can reach within the tested range of Calico; or one 1.<minor>.<patch> release. |
| `--rename-node <from=to>` | For prepare and plan: rename the control plane and its Kubernetes node, re-pin its workloads and local volumes, and keep the CA, etcd and WireGuard identity. A plan of its own, after the endpoint stage. |
| `--delete-emptydir-data` | For plan, with a stage that drains a node: let each drain delete the emptyDir data of the workloads the plan names. The plan lists each pod and its volumes. Without it, such a pod stops the plan. |
| `--follow` | For status with a plan id: read again every 15 seconds and print the new log lines, until the run ends. |
| `--dry-run` | For prepare and finish: print the changes and write nothing. |
| `--master-key <file>` | For prepare, plan, report and finish: the master key that signs. |
| `--json` | Prints JSON. |
| `-h, --help` | display help for command |

---

## underpost deploy

Manages application deployments, defaulting to deploying development pods.

**Usage:** `underpost deploy [options] [deploy-list] [env]`

### Arguments

| Argument | Description |
| --- | --- |
| `deploy-list` | A comma-separated list of deployment IDs (e.g., "dd-core,dd-test"). |
| `env` | Optional: The environment for deployment (e.g., "development", "production"). (default: "development") |

### Options

| Option | Description |
| --- | --- |
| `--namespace-workloads <namespace>` | The namespace of the application workloads; overrides --namespace and conf.cluster.json. |
| `--namespace-releases <namespace>` | The namespace of the release Jobs; overrides conf.cluster.json. |
| `--namespace-platform <namespace>` | The namespace of the Underpost gateway and ingress; overrides conf.cluster.json. |
| `--namespace-operations <namespace>` | The namespace of the operational CronJobs; overrides conf.cluster.json. |
| `--namespace-observability <namespace>` | The namespace of the monitoring stack; overrides conf.cluster.json. |
| `--namespace-mongodb <namespace>` | The namespace of MongoDB; overrides conf.cluster.json. |
| `--namespace-mariadb <namespace>` | The namespace of MariaDB; overrides conf.cluster.json. |
| `--namespace-mysql <namespace>` | The namespace of MySQL; overrides conf.cluster.json. |
| `--namespace-postgresql <namespace>` | The namespace of PostgreSQL; overrides conf.cluster.json. |
| `--namespace-valkey <namespace>` | The namespace of Valkey; overrides conf.cluster.json. |
| `--namespace-ipfs <namespace>` | The namespace of IPFS Cluster; overrides conf.cluster.json. |
| `--namespace-envoy-gateway <namespace>` | The namespace of Envoy Gateway; overrides conf.cluster.json. |
| `--namespace-cert-manager <namespace>` | The namespace of cert-manager; overrides conf.cluster.json. |
| `--all` | Every deploy id of dd.routes, instead of the deploy list: deploy --all production --ls. |
| `--ls` | Lists the Deployments of the deploy list as plain text and changes nothing: deploy id, kind, name, state, reason, ready pods, image and hosts. The reason is serving, not-ready, standby, unrouted or absent; --all adds the Deployments no deploy id declares, with the reason undeclared. |
| `--active` | With --ls: only the Deployments that take the traffic with a ready pod. |
| `--inactive` | With --ls: only the Deployments that serve nothing, and the declared ones that are absent. |
| `--logs <deployment>` | Prints the log of each container of one Deployment of the deploy list, a DEPLOYMENT of --ls, and changes nothing. |
| `--tail <lines>` | With --logs: the last lines of each container, 100 by default. |
| `--follow` | With --logs: also print the new lines, until the containers end or 15 minutes pass. |
| `--field <names>` | With --ls: prints only these fields, comma-separated: raw values, tab-separated, distinct, with no head. Also gives colour, e.g. --ls --inactive --field deployment. |
| `--table` | With --ls: prints a bordered table. |
| `--json` | With --ls: prints one JSON document. |
| `--remove` | Deletes specified deployments and their associated services. |
| `--sync` | Synchronizes deployment environment variables, ports, and replica counts. |
| `--info-router` | Displays the current router structure and configuration. |
| `--node <node>` | Sets optional node for deployment operations. |
| `--ingress-node <node-name>` | Explicitly relocates the shared host-network ingress; ordinary --node placement never moves it. |
| `--ssh-key-path <path>` | Private key path for node SSH operations. Currently used when shipping a hostPath volume to a remote target node over SSH. Empty uses the key of the node's peer connection. |
| `--build-manifest` | Builds Kubernetes YAML manifests: deployments, services, volumes, Gateways, routes and proxies. |
| `--sync-static` | Places the SSR status pages and intercepted contexts in the gateway static utility tree, so the edge serves them instead of the application pods. Prefers the running workload of the serving colour (or of --versions) and falls back to this checkout, so it can seed the tree before the deployment exists and refresh it once the deployment is Ready. Every traffic switch runs it from the colour it routes to. |
| `--replicas <replicas>` | Sets a custom number of replicas for deployments. |
| `--image <image>` | Sets a custom image for deployments. |
| `--versions <deployment-versions>` | A comma-separated list of custom deployment versions. |
| `--traffic <traffic-versions>` | A comma-separated list of custom deployment traffic weights. |
| `--timeout-response <duration>` | Sets HTTPProxy per-route response timeout (e.g., "1s", "300ms", "infinity"). |
| `--timeout-idle <duration>` | Sets HTTPProxy per-route idle timeout (e.g., "10s", "infinity"). |
| `--retry-count <count>` | Sets HTTPProxy per-route retry count (e.g., 3). |
| `--retry-per-try-timeout <duration>` | Sets HTTPProxy retry per-try timeout (e.g., "150ms"). |
| `--disable-update-deployment` | Disables updates to deployments. |
| `--disable-runtime-probes` | Deprecated compatibility flag; readiness probes remain mandatory. Use --tcp-probes for legacy workloads. |
| `--tcp-probes` | Generates legacy TCP socket probes instead of HTTP internal-status probes (migration). |
| `--disable-update-proxy` | Disables updates to proxies. |
| `--disable-deployment-proxy` | Disables proxies of deployments. |
| `--gateway-class <name>` | GatewayClass name for generated Gateway manifests (default "eg"). |
| `--disable-http3` | Omits the QUIC/HTTP3 listener config and the Alt-Svc advertisement from Gateway API manifests. |
| `--quic-port <port>` | UDP port advertised for QUIC/HTTP3 in generated Gateway API manifests (default 443). |
| `--disable-update-volume` | Disables updates to volume mounts during deployment. |
| `--kubeadm` | Enables the kubeadm context for deployment operations. |
| `--k3s` | Enables the k3s context for deployment operations. |
| `--kind` | Enables the kind context for deployment operations. |
| `--git-clean` | Runs git clean on volume mount paths before copying. |
| `--disable-update-underpost-config` | Disables updates to Underpost configuration during deployment. |
| `--namespace <namespace>` | The namespace of the application workloads; without it, engine-private/deploy/conf.cluster.json places them. |
| `--cmd <cmd>` | Custom initialization command for deployment (comma-separated commands). |
| `--skip-full-build` | Skip client bundle rebuild; container will pull pre-built bundle via pull-bundle instead. |
| `--pull-bundle` | Explicitly pull the pre-built client bundle from Cloudinary inside the container. Use together with --skip-full-build. |
| `--image-pull-policy <policy>` | Override container imagePullPolicy in the generated deployment manifest (Always, IfNotPresent, Never). Defaults to Never for localhost/ images and IfNotPresent otherwise. |
| `--deployment <deployment-id>` | The deployment descriptor of the manifest: its image digest, immutable ConfigMap and Secret, and pod command. Required for production. |
| `-h, --help` | display help for command |

---

## underpost secret

Workload secret store: SOPS/Age encrypted credentials projected as Kubernetes Secrets.

**Usage:** `underpost secret [options] <action>`

### Arguments

| Argument | Description |
| --- | --- |
| `action` | Action to run. One of: setup, load, publish, apply, status, rotate, clean. setup Onboards the domain: provisions whatever it needs, then converges it. Idempotent. load Loads the durable source into the local runtime environment. publish Writes the local runtime environment into the durable source. apply Projects the durable source into the live cluster. status Read-only report of the domain: sources, keys, and drift from the cluster. rotate Replaces the current projection or encryption identity. clean Withdraws the domain traces from the local filesystem. |

### Options

| Option | Description |
| --- | --- |
| `--env <env>` | Target environment: development \| production \| test (default: production). |
| `--namespace <namespace>` | The namespace of the workloads; without it, conf.cluster.json places them. |
| `--args <key=value-list>` | Comma-separated domain parameters; a list separates its entries with `\|`, e.g. `names=mongodb/credentials\|mongodb/keyfile`, `recipient=age1...`, `sub-conf=nexodev`. |
| `--dry-run` | Reports what the action would change without changing anything. |
| `--force` | Confirms the irreversible variant of the action. For app apply: projects an environment whose endpoint its consumers do not reach. |
| `-h, --help` | display help for command |

---

## underpost host

Host configuration: the node-level operational environment shared by the cluster.

**Usage:** `underpost host [options] <action> [key] [value]`

### Arguments

| Argument | Description |
| --- | --- |
| `action` | Action to run. One of: setup, load, publish, apply, status, rotate, clean, get, set, delete, list. setup Onboards the domain: provisions whatever it needs, then converges it. Idempotent. load Loads the durable source into the local runtime environment. publish Writes the local runtime environment into the durable source. apply Projects the durable source into the live cluster. status Read-only report of the domain: sources, keys, and drift from the cluster. rotate Replaces the current projection or encryption identity. clean Withdraws the domain traces from the local filesystem. get\|set\|delete\|list Key-level access to the store this domain owns. |
| `key` | Key to act on, for the key-level operators. |
| `value` | Value to write, for the `set` operator. |

### Options

| Option | Description |
| --- | --- |
| `--env <env>` | Target environment: development \| production \| test (default: production). |
| `--namespace <namespace>` | The namespace of the workloads; without it, conf.cluster.json places them. |
| `--args <key=value-list>` | Comma-separated domain parameters; a list separates its entries with `\|`, e.g. `names=mongodb/credentials\|mongodb/keyfile`, `recipient=age1...`, `sub-conf=nexodev`. |
| `--dry-run` | Reports what the action would change without changing anything. |
| `--force` | Confirms the irreversible variant of the action. For app apply: projects an environment whose endpoint its consumers do not reach. |
| `--plain` | Prints the value in plain text (get). |
| `--filter <keyword>` | Filters by matching key or value (list). |
| `--copy` | Copies the value to the clipboard (get). |
| `-h, --help` | display help for command |

---

## underpost app

Application environment: one deployment's runtime configuration.

**Usage:** `underpost app [options] <action>`

### Arguments

| Argument | Description |
| --- | --- |
| `action` | Action to run. One of: setup, load, publish, apply, status, rotate, clean. setup Onboards the domain: provisions whatever it needs, then converges it. Idempotent. load Loads the durable source into the local runtime environment. publish Writes the local runtime environment into the durable source. apply Projects the durable source into the live cluster. status Read-only report of the domain: sources, keys, and drift from the cluster. rotate Replaces the current projection or encryption identity. clean Withdraws the domain traces from the local filesystem. |

### Options

| Option | Description |
| --- | --- |
| `--env <env>` | Target environment: development \| production \| test (default: production). |
| `--namespace <namespace>` | The namespace of the workloads; without it, conf.cluster.json places them. |
| `--args <key=value-list>` | Comma-separated domain parameters; a list separates its entries with `\|`, e.g. `names=mongodb/credentials\|mongodb/keyfile`, `recipient=age1...`, `sub-conf=nexodev`. |
| `--dry-run` | Reports what the action would change without changing anything. |
| `--force` | Confirms the irreversible variant of the action. For app apply: projects an environment whose endpoint its consumers do not reach. |
| `-h, --help` | display help for command |

---

## underpost state

Runtime state: live container execution state, health and metrics, exported off-cluster.

**Usage:** `underpost state [options] <action> [key] [value]`

### Arguments

| Argument | Description |
| --- | --- |
| `action` | Action to run. One of: setup, load, publish, apply, status, rotate, clean, get, set, delete, list. setup Onboards the domain: provisions whatever it needs, then converges it. Idempotent. load Loads the durable source into the local runtime environment. publish Writes the local runtime environment into the durable source. apply Projects the durable source into the live cluster. status Read-only report of the domain: sources, keys, and drift from the cluster. rotate Replaces the current projection or encryption identity. clean Withdraws the domain traces from the local filesystem. get\|set\|delete\|list Key-level access to the store this domain owns. |
| `key` | Key to act on, for the key-level operators. |
| `value` | Value to write, for the `set` operator. |

### Options

| Option | Description |
| --- | --- |
| `--env <env>` | Target environment: development \| production \| test (default: production). |
| `--namespace <namespace>` | The namespace of the workloads; without it, conf.cluster.json places them. |
| `--args <key=value-list>` | Comma-separated domain parameters; a list separates its entries with `\|`, e.g. `names=mongodb/credentials\|mongodb/keyfile`, `recipient=age1...`, `sub-conf=nexodev`. |
| `--dry-run` | Reports what the action would change without changing anything. |
| `--force` | Confirms the irreversible variant of the action. For app apply: projects an environment whose endpoint its consumers do not reach. |
| `--plain` | Prints the value in plain text (get). |
| `--filter <keyword>` | Filters by matching key or value (list). |
| `--copy` | Copies the value to the clipboard (get). |
| `-h, --help` | display help for command |

---

## underpost image

Manages Docker images, including building, saving, and loading into Kubernetes clusters.

**Usage:** `underpost image [options]`

### Options

| Option | Description |
| --- | --- |
| `--build` | Builds a Docker image using Podman, optionally saves it as a tar archive, and loads it into a specified Kubernetes cluster (Kind, Kubeadm, or K3s). |
| `--ls` | Lists the images each node runtime holds as plain text: node, image, tag, id, size, state and the pods that use it. The state is active (a container uses it, running or not), pinned (the runtime needs it) or inactive. |
| `--active` | With --ls: only the images in use, pinned ones included. |
| `--inactive` | With --ls: only the images nothing uses. |
| `--prune` | Removes the images nothing uses and prints the result of each. It keeps localhost/ images, which no registry gives back, and the default image of the workloads and the CronJobs. |
| `--include-local` | With --prune: also removes the localhost/ images nothing uses, except the images of the active, rollback and incoming private releases that the lifecycle store of this host records. Remove one of those with --rm <id>. |
| `--active-only` | With --prune --include-local: keeps the images of the active private releases alone; a rollback or an incoming release must transfer its images again. |
| `--keep-release <list>` | With --prune --include-local: the retention the requesting host computed, as <release id>=<active\|rollback\|incoming> pairs or none. The host that runs the prune sends it to each other node. |
| `--dry-run` | With --prune: prints what it removes and changes nothing. |
| `--field <names>` | With --ls or --prune: prints only these fields, comma-separated: raw values, tab-separated, distinct, with no head. --ls also gives digest, e.g. --ls --inactive --field id. |
| `--table` | With --ls or --prune: prints a bordered table. |
| `--json` | With --ls or --prune: prints one JSON document. |
| `--rm <image-id>` | Removes an image from each node runtime, by id or reference. |
| `--path [path]` | The path to the Dockerfile directory. |
| `--image-name [image-name]` | Sets a custom name for the Docker image. |
| `--image-out-path [image-out-path]` | Sets the output path for the tar image archive. |
| `--dockerfile-name [dockerfile-name]` | Sets a custom name for the Dockerfile. |
| `--target <stage>` | With --build: the build stage to stop at, for a multi-stage Dockerfile. |
| `--build-arg <key=value>` | With --build or --release --path: a build argument; repeat for each. It stays in the image metadata: never a credential. |
| `--build-secret-env <id=variable>` | With --build: a build secret whose value the CLI reads from this environment variable; repeat for each. It reaches the build as a 0600 file and never the image. A --release build gets none. |
| `--podman-save` | Exports the built image as a tar file using Podman. |
| `--pull-base` | Ensures the baseline images (rockylinux/rockylinux:9) on the host; --build ensures them too. |
| `--spec` | With --ls: lists the images the pod specifications name instead. |
| `--namespace <namespace>` | Kubernetes namespace for image operations (defaults to "default"). |
| `--kind` | Set kind cluster env image context management. |
| `--kubeadm` | Set kubeadm cluster env image context management. |
| `--k3s` | Set k3s cluster env image context management. On a hypervisor: the K3s of each of its VMs. |
| `--docker-compose` | Load the built image tar into the local Docker store for Docker Compose availability. |
| `--nodes <node-names>` | Comma-separated Kubernetes nodes that --ls, --prune, --rm, --pull-dockerhub, --digest, --release and --import-tar act on, reached through their node identity in engine-private/deploy/nodes, or for a VM through its hypervisor. A service key runs the first three as signed requests. Empty, with no --deploy-id, acts on this host, on kind-worker with --kind, or on the VMs of a hypervisor with --k3s. |
| `--deploy-id <deploy-id>` | Selects the nodes that run the pods of this deployment, as conf.cluster.json places them; --nodes keeps the named ones. It filters nodes, not images. |
| `--ssh-key-path <path>` | Replaces the registered SSH key of each --nodes peer. |
| `--reset` | Performs a build without using the cache. |
| `--dev` | Use development mode. |
| `--pull-dockerhub <dockerhub-image>` | Sets a custom Docker Hub image for base image pulls. |
| `--release` | Container release: print the digest of the image for --revision, pulled from CI (latest) or, with --path, built here, on each --nodes runtime. |
| `--revision <sha>` | With --release: the exact source revision. |
| `--digest <reference>` | Pulls an image reference on each node runtime and prints the digest they share. |
| `--import-tar <tar-path>` | Load a pre-built image tar archive (e.g. ./image-v1.0.0.tar) into the enabled target(s) without building. Combine with --kind, --kubeadm, --k3s and/or --docker-compose; the archive is loaded into each enabled one. |
| `-h, --help` | display help for command |

---

## underpost install

Installs the dependencies of the application in the working directory from its own lockfile, with npm ci. It refuses an application with no lockfile or a lockfile that does not match its manifest.

**Usage:** `underpost install [options]`

### Options

| Option | Description |
| --- | --- |
| `--omit-dev` | Installs the runtime dependencies only, as a runtime image does. |
| `-h, --help` | display help for command |

---

## underpost db

Manages MariaDB and MongoDB databases: sealed backups in the object store, restores, verification and restore drills, retention, statistics, and collection operations.

**Usage:** `underpost db [options] [command] [deploy-list]`

### Arguments

| Argument | Description |
| --- | --- |
| `deploy-list` | A comma-separated list of deployment IDs (e.g., "dd-core,dd-test"). |

### Options

| Option | Description |
| --- | --- |
| `--namespace-workloads <namespace>` | The namespace of the application workloads; overrides --namespace and conf.cluster.json. |
| `--namespace-releases <namespace>` | The namespace of the release Jobs; overrides conf.cluster.json. |
| `--namespace-platform <namespace>` | The namespace of the Underpost gateway and ingress; overrides conf.cluster.json. |
| `--namespace-operations <namespace>` | The namespace of the operational CronJobs; overrides conf.cluster.json. |
| `--namespace-observability <namespace>` | The namespace of the monitoring stack; overrides conf.cluster.json. |
| `--namespace-mongodb <namespace>` | The namespace of MongoDB; overrides conf.cluster.json. |
| `--namespace-mariadb <namespace>` | The namespace of MariaDB; overrides conf.cluster.json. |
| `--namespace-mysql <namespace>` | The namespace of MySQL; overrides conf.cluster.json. |
| `--namespace-postgresql <namespace>` | The namespace of PostgreSQL; overrides conf.cluster.json. |
| `--namespace-valkey <namespace>` | The namespace of Valkey; overrides conf.cluster.json. |
| `--namespace-ipfs <namespace>` | The namespace of IPFS Cluster; overrides conf.cluster.json. |
| `--namespace-envoy-gateway <namespace>` | The namespace of Envoy Gateway; overrides conf.cluster.json. |
| `--namespace-cert-manager <namespace>` | The namespace of cert-manager; overrides conf.cluster.json. |
| `--all` | Every deploy id of dd.routes, instead of the deploy list. |
| `--export` | Backs up every database of each deployment to the object store. |
| `--import` | Restores a backup of each deployment (default: the newest available one). |
| `--backup <backup-id>` | Selects the backup that --import, --verify or --inspect reads. |
| `--list` | Lists the backups of each deployment as plain text, newest first: deploy id, backup id (the UTC time it started), state, size and the result of its last verification. |
| `--restore-point` | With --list: only the newest available backup of each deployment that passed its last verification. |
| `--field <names>` | With --list: prints only these fields, comma-separated: raw values, tab-separated, distinct, with no head, e.g. --list --restore-point --field id. |
| `--table` | With --list: prints a bordered table. |
| `--json` | With --list: prints one JSON document. |
| `--inspect` | Prints one backup from its manifest, without reading its data: when it was taken, its last verification, and each stream with the collections, documents and indexes it holds. Reads --backup, or the newest available backup; --hosts and --paths keep the streams of those databases. |
| `--rename-database <from:to>` | With --import or --inspect, restores each database whose name is <from>, or starts with <from>-, under <to>: example-shop:shop restores example-shop-content as shop-content. A renamed collection gets a new UUID. Comma-separated pairs. |
| `--verify` | Reads every part of a backup and checks its checksums, seal and archive inventory. |
| `--restore-test` | With --verify, restores the backup into an isolated mongod and compares it with its manifest. |
| `--prune` | Removes the backups that the retention policy no longer keeps. |
| `--keep <n>` | With --prune, the number of available backups to keep, newest first. |
| `--dry-run` | With --prune, reports what it would remove and removes nothing. |
| `--pod-name <pod-name>` | Comma-separated list of pod names or patterns (supports wildcards like "mariadb-*"). |
| `--all-pods` | With --stats, reads every matching pod instead of one. |
| `--primary-pod` | Reads dumps from the MongoDB primary instead of a secondary. |
| `--stats` | Display database statistics (collection/table names with document/row counts). |
| `--collections <collections>` | Comma-separated list of database collections to operate on. |
| `--out-path <out-path>` | Writes or reads plain archives in this local directory instead of the object store. |
| `--drop` | Drops each collection before restoring it. |
| `--preserveUUID` | Preserves collection UUIDs on restore (requires --drop). |
| `--hosts <hosts>` | Comma-separated list of database hosts to filter operations. |
| `--paths <paths>` | Comma-separated list of paths to filter database operations. |
| `--forward-primary` | Holds a forward to the MongoDB primary of one deployment until SIGINT or SIGTERM. Needs --endpoint-file. |
| `--endpoint-file <file>` | With --forward-primary: receives {"host":"127.0.0.1:<port>"} (mode 0600) once the forward listens, and goes when it ends. |
| `--snapshot <database>` | Captures one MongoDB database of one deployment from its primary, in a client pod: prints one JSON document with the replica set identity, the dbHash and the mongodump archive (gzip) it writes into --out-path. |
| `--db-hash <database>` | Prints the dbHash of one MongoDB database of one deployment, read from its primary, as one JSON document. |
| `--namespace <namespace>` | The namespace of the workloads; without it, engine-private/deploy/conf.cluster.json places them. Each database takes its --namespace-<resource> option. |
| `--clean-fs-collection` | Cleans orphaned File documents from collections that are not referenced by any models. |
| `--clean-fs-dry-run` | Dry run mode - shows what would be deleted without actually deleting (use with --clean-fs-collection). |
| `--migrate-stable-slugs` | Assigns every Document its public URL slug (stableSlug) and builds the unique index; idempotent, one-shot. |
| `--dev` | Uses the development sandbox of this host (underpost sandbox up): its cluster, its MongoDB through the sandbox forward, and the development env. Refused when no sandbox runs. |
| `--kubeadm` | Enables the kubeadm context for database operations. |
| `--kind` | Enables the kind context for database operations. |
| `--k3s` | Enables the k3s context for database operations. |
| `--init-replica-set` | Initializes the MongoDB replica set of the cluster and keeps its data; takes no deploy list. |
| `-h, --help` | display help for command |

### Commands

| Command | Description |
| --- | --- |
| `collection` | Inspects, clones, moves, renames and empties one application collection with the File documents it references. Each command prints its plan; --apply writes. Credentials never appear in the output. Outside a container the command reaches the MongoDB primary through a port-forward; with --dev, the MongoDB of the development sandbox. |

---

## underpost db collection

Inspects, clones, moves, renames and empties one application collection with the File documents it references. Each command prints its plan; --apply writes. Credentials never appear in the output. Outside a container the command reaches the MongoDB primary through a port-forward; with --dev, the MongoDB of the development sandbox.

**Usage:** `underpost db collection [options] [command]`

### Options

| Option | Description |
| --- | --- |
| `-h, --help` | display help for command |

### Commands

| Command | Description |
| --- | --- |
| `inspect [options] <collection>` | Reports a collection: documents, indexes, File references, missing Files and relationships. With --target-host, also reports the target. Reads only. |
| `clone [options] <collection>` | Copies a collection to a target with its _id values, indexes and referenced File documents, then verifies the target. The source stays unchanged. An interrupted clone resumes when the same command runs again. |
| `move [options] <collection>` | Moves a collection: clones and verifies it, then deletes the source only with --confirm-source-delete. |
| `rename [options] <collection>` | Renames a collection inside its database. Documents, ids and indexes stay; an existing target name is refused. Update the model or its configuration to read the new name. |
| `empty [options] <collection>` | Deletes every document of a collection and keeps the collection and its indexes, then deletes each File document they referenced that no registered collection references. An interrupted empty resumes when the same command runs again. |
| `help [command]` | display help for command |

---

## underpost metadata

Manages cluster metadata operations, including import and export.

**Usage:** `underpost metadata [options] [deploy-id] [host] [path]`

### Arguments

| Argument | Description |
| --- | --- |
| `deploy-id` | The deployment ID to manage metadata. |
| `host` | The host to manage metadata. |
| `path` | The path to manage metadata. |

### Options

| Option | Description |
| --- | --- |
| `--import` | Imports from local storage. |
| `--export` | Exports to local storage. |
| `--crons` | Apply to cron data collection |
| `--instances` | Apply to instance data collection |
| `--generate` | Generate cluster metadata |
| `--itc` | Apply under container execution context |
| `--dev` | Uses the development sandbox of this host (underpost sandbox up): its cluster, its MongoDB through the sandbox forward, and the development env. Refused when no sandbox runs. |
| `-h, --help` | display help for command |

---

## underpost cron

Manages cron jobs: execute jobs directly or generate and apply K8s CronJob manifests.

**Usage:** `underpost cron [options] [deploy-list] [job-list]`

### Arguments

| Argument | Description |
| --- | --- |
| `deploy-list` | A comma-separated list of deployment IDs (e.g., "default-a,default-b"). In manifest modes its first entry is the manifest owner deploy-id. |
| `job-list` | A comma-separated list of job IDs. Options: dns,backup,vultr. Defaults to all available jobs, and restricts which jobs are generated in manifest modes. |

### Options

| Option | Description |
| --- | --- |
| `--namespace-workloads <namespace>` | The namespace of the application workloads; overrides --namespace and conf.cluster.json. |
| `--namespace-releases <namespace>` | The namespace of the release Jobs; overrides conf.cluster.json. |
| `--namespace-platform <namespace>` | The namespace of the Underpost gateway and ingress; overrides conf.cluster.json. |
| `--namespace-operations <namespace>` | The namespace of the operational CronJobs; overrides conf.cluster.json. |
| `--namespace-observability <namespace>` | The namespace of the monitoring stack; overrides conf.cluster.json. |
| `--namespace-mongodb <namespace>` | The namespace of MongoDB; overrides conf.cluster.json. |
| `--namespace-mariadb <namespace>` | The namespace of MariaDB; overrides conf.cluster.json. |
| `--namespace-mysql <namespace>` | The namespace of MySQL; overrides conf.cluster.json. |
| `--namespace-postgresql <namespace>` | The namespace of PostgreSQL; overrides conf.cluster.json. |
| `--namespace-valkey <namespace>` | The namespace of Valkey; overrides conf.cluster.json. |
| `--namespace-ipfs <namespace>` | The namespace of IPFS Cluster; overrides conf.cluster.json. |
| `--namespace-envoy-gateway <namespace>` | The namespace of Envoy Gateway; overrides conf.cluster.json. |
| `--namespace-cert-manager <namespace>` | The namespace of cert-manager; overrides conf.cluster.json. |
| `--generate-k8s-cronjobs` | Generates Kubernetes CronJob YAML manifests from cron configuration. |
| `--apply` | Generates and applies K8s CronJob manifests to the cluster via kubectl (never runs jobs). |
| `--setup-start` | Updates deploy-list package.json start script and generates+applies its K8s CronJob manifests. |
| `--namespace <namespace>` | The namespace of the CronJobs; the operations namespace of conf.cluster.json by default. A copy stays suspended while another namespace runs its schedule. |
| `--image <image>` | Custom container image for the CronJob pods. |
| `--node-name <node-name>` | Pins the CronJob pods to this node via a kubernetes.io/hostname nodeSelector. With --apply, defaults to this machine when the cluster knows it as a node, because the pods mount its checkout. |
| `--cmd <cmd>` | Optional pre-script commands to run before cron execution. |
| `--dev` | Use local ./ base path instead of global underpost installation. |
| `--k3s` | Use k3s cluster context (apply directly on host). |
| `--kind` | Use kind cluster context (apply via kind-worker container). |
| `--kubeadm` | Use kubeadm cluster context (apply directly on host). |
| `--dry-run` | Preview cron jobs without executing them. |
| `--create-job-now` | Creates a Job from each CronJob on the cluster now (implies manifest mode; combine with --apply to publish first). |
| `-h, --help` | display help for command |

---

## underpost fs

Uploads, pulls, or deletes Cloudinary assets and synchronizes the selected storage manifest.

**Usage:** `underpost fs [options] [path]`

### Arguments

| Argument | Description |
| --- | --- |
| `path` | Selects one file or all files below a directory. Required unless --tracked is set. |

### Options

| Option | Description |
| --- | --- |
| `--rm` | Deletes selected remote assets and their manifest entries. |
| `--git` | Restricts filesystem selection to Git-tracked files. Does not change Git state. |
| `--recursive` | Compatibility option. Directories always select files recursively. |
| `--tracked` | Selects only manifest entries. An optional path limits their scope. An upload with no matching entry selects the local files. |
| `--deploy-id <deploy-id>` | Selects the deployment configuration. |
| `--pull` | Downloads selected manifest assets. Use --tracked to restore missing local files. |
| `--omit-unzip` | With --pull, keeps the downloaded .zip file and skips extraction. |
| `--force` | Overwrites remote uploads or local downloads. Does not change selection. |
| `--storage-id <sub-id>` | Selects storage.<sub-id>.json. The default is storage.json. |
| `--key <path>` | Selects one exact manifest key within the path scope and filters. |
| `--from-key <path>` | Starts an inclusive range in manifest key order. |
| `--to-key <path>` | Ends an inclusive range. The default start is the first manifest key. |
| `--key-regex <pattern>` | Filters manifest keys by a JavaScript regular expression. |
| `-h, --help` | display help for command |

---

## underpost monitor

Manages health server monitoring, the cluster observability stack, and host dashboards.

**Usage:** `underpost monitor [options] [deploy-id] [env]`

### Arguments

| Argument | Description |
| --- | --- |
| `deploy-id` | A comma-separated list of deployment IDs to monitor. With the observability flags it selects which deploys are scraped; by default dd.cron and every deploy of dd.routes. |
| `env` | Optional: The environment to monitor (e.g., "development", "production"). (default: "development") |

### Options

| Option | Description |
| --- | --- |
| `--all` | Every deploy id of dd.routes, instead of the deploy list. |
| `--ms-interval <ms-interval>` | Sets a custom millisecond interval for monitoring checks. |
| `--now` | Executes the monitor script immediately. |
| `--single` | Disables recurrence, running the monitor script only once. |
| `--replicas <replicas>` | Sets the replicas of the manifest a promotion renders. Defaults to the replicas of the colour it routes to. |
| `--type <type>` | Sets a custom monitor type. |
| `--sync` | Synchronizes with current proxy deployments and traffic configurations. |
| `--namespace <namespace>` | Sets the Kubernetes namespace for the deployment. Defaults to "default". |
| `--timeout-response <duration>` | Sets HTTPProxy per-route response timeout (e.g., "5s"). |
| `--timeout-idle <duration>` | Sets HTTPProxy per-route idle timeout (e.g., "10s", "infinity"). |
| `--retry-count <count>` | Sets HTTPProxy per-route retry count (e.g., 3). |
| `--retry-per-try-timeout <duration>` | Sets HTTPProxy retry per-try timeout (e.g., "150ms"). |
| `--versions <deployment-versions>` | Specifies the deployment versions to monitor. eg. "blue,green", "green" |
| `--ready-deployment` | Run in ready deployment monitor mode. |
| `--promote` | Promotes the deployment after monitoring. |
| `--observability` | Deploys or converges the cluster observability stack (Prometheus, Alertmanager, Blackbox Exporter, Grafana), ensuring the Gateway API metrics source and local-path storage provisioner are ready. |
| `--sync-prom` | Regenerates the scrape configuration, alert rules and Alertmanager route from the live deploy configuration and event registry, applies Grafana admin credentials, then reloads or rolls only the affected component. |
| `--metrics-access <file>` | Stores the access of Prometheus to the LXD metrics of a hypervisor; - reads stdin. baremetal --cluster-access sends it to the control node, and the next sync of the stack uses it. |
| `--events <event-ids>` | Comma-separated event ids to provision; empty provisions every registered event. |
| `--webhook-url <url>` | URL Alertmanager delivers events to (defaults to the node address of `event --serve`). |
| `--extra-targets <targets>` | Comma-separated additional "host:port" scrape targets. |
| `--metrics-server` | Installs the Kubernetes metrics-server (kubectl top / HPA resource API). Skipped on K3s, which bundles its own, unless --force. |
| `--cockpit` | Installs and enables the Cockpit KVM dashboard on this host (cockpit, cockpit-machines, libvirt) and opens its firewall service. |
| `--cockpit-stop` | Stops and disables the Cockpit KVM dashboard and closes its firewall service. |
| `--grafana-host <host>` | Publishes Grafana at https://<host>/grafana through the edge Gateway that already serves that hostname. |
| `--node-port` | Publishes Grafana on the node's LAN address (port 32300). |
| `--expose-grafana` | Republishes Grafana with --grafana-host / --node-port without redeploying the stack. |
| `--webhook-token` | Prints the shared event webhook token, to persist as UNDERPOST_EVENT_TOKEN in the host configuration. |
| `--prune-series` | Deletes Prometheus series of targets the current configuration no longer renders (retired domains and probes). Runs after --sync-prom when both are given. |
| `--dry-run` | With --prune-series, lists the retired series without deleting them. |
| `--node-name <k8s-node-name>` | The node of the monitoring workloads; overrides the scheduling of conf.cluster.json. Moving Grafana deletes and recreates its node-local data. |
| `--kubeadm` | Treats the cluster as kubeadm when resolving node and host addresses. |
| `--kind` | Treats the cluster as Kind (Docker nodes) when resolving node and host addresses. |
| `--k3s` | Treats the cluster as K3s when resolving node and host addresses. |
| `--force` | Confirms an install that would replace a bundled component (e.g. --metrics-server on K3s). |
| `--dev` | Sets the development cli context (scrapes over HTTP, defaults the cluster type to Kind). |
| `-h, --help` | display help for command |

---

## underpost event

Dispatches operational events and provisions the monitoring rules that trigger them.

**Usage:** `underpost event [options] [event-id]`

### Arguments

| Argument | Description |
| --- | --- |
| `event-id` | The operational event to dispatch. Options: wireguard-server-down,wireguard-spoke-down,public-ingress-down,public-http-error,certificate-expiring,certificate-expiry-critical,backup-failed,backup-stale,datastore-unreachable,platform-service-unreachable,node-cpu-limit-exceeded,node-memory-limit-exceeded,hub-bandwidth-limit-exceeded,node-disk-limit-exceeded,node-network-traffic-exceeded. |

### Options

| Option | Description |
| --- | --- |
| `--deploy` | Merges the event into the set already deployed in the cluster and republishes the monitoring configuration. |
| `--undeploy` | Removes the event from the deployed set and republishes without it. |
| `--suspend-events <state-file>` | Saves the exact deployed event set and temporarily republishes observability without event probes or alerts. |
| `--resume-events <state-file>` | Restores and resynchronizes the exact event set saved by --suspend-events, then removes the state file. |
| `--serve` | Runs the Alertmanager webhook receiver in the foreground (use --service to supervise it). |
| `--service` | Installs the receiver on a WireGuard control node as the underpost-event systemd unit. It remains available while the tunnel is down. |
| `--service-stop` | Stops, disables and removes the underpost-event systemd unit. |
| `--service-status` | Reports whether the underpost-event unit is active and enabled, and its latest dispatches and notification outcomes. |
| `--service-check` | Checks that this account repairs and reports every event: its linked keys reach each target and it reads each notification secret. --service runs it as the dispatcher account. |
| `--list` | Lists the registered events with their resolved probe targets. |
| `--port <port>` | Listening port for --serve and the generated unit (default: 39099). |
| `--cooldown-ms <ms>` | Minimum interval between two dispatches of one event in --serve (default: 10000). |
| `--spoke <spoke-id>` | Spoke to remediate when dispatching wireguard-spoke-down by hand; a webhook takes it from the alert labels. |
| `--nodes <node-names>` | Comma-separated node documents to act on — hubs for wireguard-server-down, peers for wireguard-spoke-down. Empty covers every registered hub, or every peer of this node hub. |
| `--namespace <namespace>` | Kubernetes namespace holding the observability stack. Defaults to "default". |
| `--webhook-url <url>` | URL Alertmanager delivers to, written into the generated route with --deploy. |
| `--dev` | Sets the development cli context. |
| `--dry-run` | Reports the remediation the event would run without executing it. |
| `--no-notify` | Skips the operational alert declared in engine-private/deploy/conf.event.json. |
| `--e2e-test` | Rehearses the event against the live edge: breaks the real subject, waits for the probe to fail, runs the remediation, and verifies the notification was actually sent. |
| `-h, --help` | display help for command |

---

## underpost ssh

Manages the local SSH service and Unix accounts. The account bindings of the policy own login keys, sudoers rules and connections: node bin auth users add, then node bin auth reconcile.

**Usage:** `underpost ssh [options] [node-id]`

### Arguments

| Argument | Description |
| --- | --- |
| `node-id` | Log in to this fleet node as a person: the account binding of this user on the node, the login key linked on this host and the pinned host key. It refuses a service binding and takes no password. |

### Options

| Option | Description |
| --- | --- |
| `--user <user>` | The Unix account (default: root; with a node id, the account of your binding). |
| `--password <password>` | For --user-add: the account password; generated unless --disable-password. |
| `--port <port>` | Sets custom ssh port |
| `--filter <filter>` | For --user-ls: filters the users and groups. |
| `--groups <groups>` | For --user-add: comma-separated Unix groups; none by default. |
| `--user-add` | Creates the Unix account and its ~/.ssh. Its login key and sudoers privilege come from its account binding (auth reconcile). |
| `--user-remove` | Removes the Unix account and its sudoers files. |
| `--user-ls` | Lists the Unix users and groups. |
| `--start` | Starts the SSH service of this host for an existing account; it authorizes no key and grants no sudo. |
| `--reset` | Resets ssh configuration and deletes all stored credentials. |
| `--keys-list` | Lists all ssh keys from current private keys file storage. |
| `--hosts-list` | Lists all ssh hosts from current private keys file storage. |
| `--disable-password` | Disables password authentication for the SSH session. |
| `--stop` | Stops the SSH service. |
| `--status` | Checks the status of the SSH service. |
| `-h, --help` | display help for command |

---

## underpost wireguard

Manages the WireGuard L3 hub-and-spoke transport and the HAProxy edge gateway in front of it.

**Usage:** `underpost wireguard [options]`

### Options

| Option | Description |
| --- | --- |
| `--deploy-id <deploy-id>` | Deploy IDs whose conf.server.json/conf.instances.json define the routes. Accepts one id or a comma-separated list; defaults to every deploy of dd.routes, because the edge holds one pair of map files for the whole cluster. |
| `--interface <name>` | WireGuard interface name (default: "wg0"). |
| `--wireguard-install` | Installs the wireguard-tools, haproxy and iptables host packages. |
| `--wireguard-key` | Creates the key pair of this machine once and prints its public key. Needs no node document, so a new machine runs it before it enrolls. The private key stays in /etc/wireguard. |
| `--wireguard-setup` | Generates keys, builds the interface config, and applies local network rules. |
| `--node-config` | Writes a node identity under deploy/nodes, named after the machine it describes. |
| `--node-name <node-name>` | Node record to write; defaults to this hostname, which is what runtime commands resolve their identity by. |
| `--node-role <role>` | Machine role: hub, control, worker or workstation. A workstation is a WireGuard peer for human work: not a Kubernetes node, not synced or repaired by the fleet, and limited by the hub to the workstation port of fleet peers. |
| `--hub-host <ipv4>` | Static public IPv4 key of the hub topology this node belongs to. |
| `--port <port>` | WireGuard UDP listening port (default: 51820). |
| `--cidr <cidr>` | Hub interface address on a hub; overlay subnet routed through the hub on every other role. |
| `--peer-ip <ip>` | Tunnel address used by --peer-add (the lowest free address of the hub network by default) or to update the selected node during setup. |
| `--peer-id <peer-id>` | Topology peer represented by a node identity of any role but hub. |
| `--ssh-port <port>` | For --node-config: the sshd port of the node, when it is not 22. |
| `--node-capabilities <list>` | For --node-config: the capabilities the node document assigns, which no role holds: baremetal-provisioning makes the machine a MAAS provisioning controller or a boot service, nfs-root-storage makes a worker an NFS target of network-root nodes; none removes them. |
| `--provisioning-workflow <profile-id>` | With --peer-add --build-conf: also records the node document of the peer with this workflow profile of conf.baremetal.json, the input of its commissioning plan. Needs --node-name and --node-role. "baremetal <node> --maas-reconcile" then records the MAC and the management address MAAS gives. |
| `--provisioning-mac <mac-list>` | With --provisioning-workflow: the comma-separated MAC addresses of the machine, the wired NIC first. Optional: --maas-reconcile takes the MAC MAAS observes. |
| `--provisioning-disk-action <action>` | With --provisioning-workflow of an iso-ram profile: wipe-and-install, the explicit approval to wipe and install the disk the plan selects. |
| `--provisioning-model <model>` | With --provisioning-workflow of a chroot-container profile: the hardware model of the machine, one that the boot adapter of the profile supports. |
| `--provisioning-nfs-target <node-id>` | With --provisioning-workflow of a chroot-container profile: the worker that stores and exports the NFS root. nfsTargets of conf.baremetal.json must permit it. |
| `--provisioning-nfs-mount-point <path>` | With --provisioning-nfs-target: the mount point of the storage of that worker. |
| `--provisioning-network-mode <mode>` | With --provisioning-workflow of a chroot-container profile: how the boot firmware gets its address, dhcp (default) or static. |
| `--public-key <key>` | Public key used by off-host topology authoring or --peer-add. |
| `--peer-add <peer-id>` | Registers a spoke and applies it to the running hub without a restart. It refuses a key, an address or an allowed IP another peer holds. With --build-conf and no --public-key it records the spoke off-host only. |
| `--peer-remove <peer-id>` | Removes a peer from the selected topology and running hub. |
| `--allowed-ips <cidrs>` | Comma-separated CIDRs routed to the spoke (e.g. "10.0.0.2/32,192.168.10.0/24"). |
| `--hosts <hosts>` | Comma-separated hostnames bound to the spoke, overriding instance resolution. |
| `--instances <instances>` | Comma-separated conf.instances.json ids bound to the spoke. |
| `--management-host <host>` | Stable LAN or management address used to repair this peer when its tunnel address is unavailable. |
| `--default` | Marks the spoke as the fallback for hostnames that match no other binding. |
| `--haproxy-setup` | Installs HAProxy, publishes the current routes, and enables the daemon. |
| `--haproxy-sync` | Recompiles the SNI/Host maps from deploy config and hot-reloads HAProxy. |
| `--status` | Prints the whole edge context without changing anything: role, interface, tunnel address, public key, daemon states, peers with their bindings and link health, and the resolved routing. |
| `--build-conf` | Writes only engine-private/deploy/conf.wireguard.json and touches no host state. Combine with --wireguard-setup / --peer-add / --peer-remove to author the topology off-box; alone it normalizes and validates the existing topology. |
| `--forward-proxy-server` | Ensures the hub HTTP/CONNECT forward proxy runs as the underpost-forward-proxy systemd service, bound to the tunnel address only (default port 1080), and returns. Authenticates every request with FORWARD_PROXY_API_KEY, so spokes can reach the internet through the VPS public address. Idempotent: re-running converges on the one service and restarts it only when the unit actually changed. |
| `--forward-proxy-listen` | Runs the forward proxy listener in the foreground. The underpost-forward-proxy unit that --forward-proxy-server writes starts it. |
| `--forward-proxy-server-host <host>` | Address the forward proxy binds, overriding the selected hub tunnel address. |
| `--forward-proxy-server-port <port>` | Port the forward proxy binds (default: 1080). |
| `--ssh-forward-port <port>` | Publishes the default spoke SSH port on this public TCP port of the hub, so CI with no fixed address can reach the cluster node (e.g. 2222). "0" closes it. Stored in hub topology. |
| `--sync` | Converges every selected node through its executor, as the fleet-sync binding of root there: the pinned engine and engine-private commits, the policy, its confirmation, the host source records and the steps of the node role. The canary runs first; the fleet stops at the first node that fails. |
| `--confirm` | Renews the policy confirmation of each selected node without a deployment: an account there acts only while the confirmation is fresh enough for the operation (1h sensitive, 24h write, 7d read). |
| `--canary <node-name>` | The node --sync converges first; the others follow only when it succeeds. |
| `--console-account <file>` | With --sync: gives the console account of the policy, and each administrator the file names, its password on every selected node. One <user>:<SHA-512 crypt hash> line for each account. |
| `--nodes <node-names>` | Comma-separated node documents --sync, --cmd, --node-exporter and --connect-uri act on. Empty covers every hub and every peer of this node hub. |
| `--connect-uri` | Prints the SSH command that reaches each node named by --nodes: the account and linked ssh-login key the policy gives this host for the node document and its management address. Empty --nodes lists the whole fleet. |
| `--copy` | Copies the --connect-uri or --wireguard-key output to the clipboard instead of printing it. |
| `--cmd <command>` | One Underpost CLI invocation (words without the program name, e.g. "auth whoami") to send to the executor of each selected node. Each node decides it for the fleet-sync binding, which never runs a root-only operation such as auth reconcile. |
| `--node-exporter` | Provisions the host metrics collector as a systemd service on the selected hubs and hypervisors, bound to their tunnel address, so machines outside the cluster report hardware metrics like every cluster node. |
| `--node-exporter-host <address>` | With --node-exporter: installs the collector on this node, bound to this tunnel address. |
| `--repo-engine <repo>` | The private control-plane source --sync pulls from, as owner/repo or a clone URL. Defaults to engine-control-private of the configured account; no other repository is accepted. |
| `--repo-engine-private <repo>` | The private configuration --sync pulls from, as owner/repo or a clone URL. Defaults to engine-private of the configured account; no other repository is accepted. |
| `--expect-engine-head <commit>` | Required by --sync: the control-plane commit a reviewed publication produced; a tip that moved stops the sync. |
| `--expect-engine-private-head <commit>` | Required by --sync: the engine-private commit a reviewed publication produced; a tip that moved stops the sync. |
| `--branch <branch>` | Required by --sync: the one release channel of both private repositories; it must exist on both, and the local engine-private must track it. No branch is inferred. |
| `--config-only` | With --sync: sends a new engine-private commit with the control plane the fleet runs. The channel and the control-plane commit come from the last fleet sync of this host, and the engine-private commit from its checkout, which must be clean and published. It replaces --branch and both --expect options. |
| `--wireguard-start` | Enables and starts wg-quick@<interface> and the QUIC forward. |
| `--wireguard-restart` | Restarts wg-quick@<interface> and restores the hub QUIC forward. |
| `--wireguard-stop` | Tears down the interface and removes its transient packet rules. |
| `--check` | Waits for an active interface and a fresh handshake with its required peer. |
| `--check-timeout <seconds>` | Maximum wait for --check (default: 30). |
| `--expected-role <role>` | Refuses setup/restart/check unless this host has the expected node role. |
| `--expected-id <peer-id>` | Refuses setup/restart/check unless this node represents the expected peer id. |
| `--wireguard-reset` | Removes generated host state, keeping keys, topology and node identity. |
| `--wireguard-reinstall` | Full purge, package reinstall and re-key; updates the selected topology key. |
| `--dry-run` | Prints the files and commands the run would apply, without touching the host. |
| `-h, --help` | display help for command |

---

## underpost haproxy

Manages the HAProxy edge gateway over the WireGuard transport (same subsystem as `underpost wireguard`).

**Usage:** `underpost haproxy [options]`

### Options

| Option | Description |
| --- | --- |
| `--deploy-id <deploy-id>` | Deploy IDs whose conf.server.json/conf.instances.json define the routes. Accepts one id or a comma-separated list; defaults to every deploy of dd.routes, because the edge holds one pair of map files for the whole cluster. |
| `--interface <name>` | WireGuard interface name (default: "wg0"). |
| `--wireguard-install` | Installs the wireguard-tools, haproxy and iptables host packages. |
| `--wireguard-key` | Creates the key pair of this machine once and prints its public key. Needs no node document, so a new machine runs it before it enrolls. The private key stays in /etc/wireguard. |
| `--wireguard-setup` | Generates keys, builds the interface config, and applies local network rules. |
| `--node-config` | Writes a node identity under deploy/nodes, named after the machine it describes. |
| `--node-name <node-name>` | Node record to write; defaults to this hostname, which is what runtime commands resolve their identity by. |
| `--node-role <role>` | Machine role: hub, control, worker or workstation. A workstation is a WireGuard peer for human work: not a Kubernetes node, not synced or repaired by the fleet, and limited by the hub to the workstation port of fleet peers. |
| `--hub-host <ipv4>` | Static public IPv4 key of the hub topology this node belongs to. |
| `--port <port>` | WireGuard UDP listening port (default: 51820). |
| `--cidr <cidr>` | Hub interface address on a hub; overlay subnet routed through the hub on every other role. |
| `--peer-ip <ip>` | Tunnel address used by --peer-add (the lowest free address of the hub network by default) or to update the selected node during setup. |
| `--peer-id <peer-id>` | Topology peer represented by a node identity of any role but hub. |
| `--ssh-port <port>` | For --node-config: the sshd port of the node, when it is not 22. |
| `--node-capabilities <list>` | For --node-config: the capabilities the node document assigns, which no role holds: baremetal-provisioning makes the machine a MAAS provisioning controller or a boot service, nfs-root-storage makes a worker an NFS target of network-root nodes; none removes them. |
| `--provisioning-workflow <profile-id>` | With --peer-add --build-conf: also records the node document of the peer with this workflow profile of conf.baremetal.json, the input of its commissioning plan. Needs --node-name and --node-role. "baremetal <node> --maas-reconcile" then records the MAC and the management address MAAS gives. |
| `--provisioning-mac <mac-list>` | With --provisioning-workflow: the comma-separated MAC addresses of the machine, the wired NIC first. Optional: --maas-reconcile takes the MAC MAAS observes. |
| `--provisioning-disk-action <action>` | With --provisioning-workflow of an iso-ram profile: wipe-and-install, the explicit approval to wipe and install the disk the plan selects. |
| `--provisioning-model <model>` | With --provisioning-workflow of a chroot-container profile: the hardware model of the machine, one that the boot adapter of the profile supports. |
| `--provisioning-nfs-target <node-id>` | With --provisioning-workflow of a chroot-container profile: the worker that stores and exports the NFS root. nfsTargets of conf.baremetal.json must permit it. |
| `--provisioning-nfs-mount-point <path>` | With --provisioning-nfs-target: the mount point of the storage of that worker. |
| `--provisioning-network-mode <mode>` | With --provisioning-workflow of a chroot-container profile: how the boot firmware gets its address, dhcp (default) or static. |
| `--public-key <key>` | Public key used by off-host topology authoring or --peer-add. |
| `--peer-add <peer-id>` | Registers a spoke and applies it to the running hub without a restart. It refuses a key, an address or an allowed IP another peer holds. With --build-conf and no --public-key it records the spoke off-host only. |
| `--peer-remove <peer-id>` | Removes a peer from the selected topology and running hub. |
| `--allowed-ips <cidrs>` | Comma-separated CIDRs routed to the spoke (e.g. "10.0.0.2/32,192.168.10.0/24"). |
| `--hosts <hosts>` | Comma-separated hostnames bound to the spoke, overriding instance resolution. |
| `--instances <instances>` | Comma-separated conf.instances.json ids bound to the spoke. |
| `--management-host <host>` | Stable LAN or management address used to repair this peer when its tunnel address is unavailable. |
| `--default` | Marks the spoke as the fallback for hostnames that match no other binding. |
| `--haproxy-setup` | Installs HAProxy, publishes the current routes, and enables the daemon. |
| `--haproxy-sync` | Recompiles the SNI/Host maps from deploy config and hot-reloads HAProxy. |
| `--status` | Prints the whole edge context without changing anything: role, interface, tunnel address, public key, daemon states, peers with their bindings and link health, and the resolved routing. |
| `--build-conf` | Writes only engine-private/deploy/conf.wireguard.json and touches no host state. Combine with --wireguard-setup / --peer-add / --peer-remove to author the topology off-box; alone it normalizes and validates the existing topology. |
| `--forward-proxy-server` | Ensures the hub HTTP/CONNECT forward proxy runs as the underpost-forward-proxy systemd service, bound to the tunnel address only (default port 1080), and returns. Authenticates every request with FORWARD_PROXY_API_KEY, so spokes can reach the internet through the VPS public address. Idempotent: re-running converges on the one service and restarts it only when the unit actually changed. |
| `--forward-proxy-listen` | Runs the forward proxy listener in the foreground. The underpost-forward-proxy unit that --forward-proxy-server writes starts it. |
| `--forward-proxy-server-host <host>` | Address the forward proxy binds, overriding the selected hub tunnel address. |
| `--forward-proxy-server-port <port>` | Port the forward proxy binds (default: 1080). |
| `--ssh-forward-port <port>` | Publishes the default spoke SSH port on this public TCP port of the hub, so CI with no fixed address can reach the cluster node (e.g. 2222). "0" closes it. Stored in hub topology. |
| `--sync` | Converges every selected node through its executor, as the fleet-sync binding of root there: the pinned engine and engine-private commits, the policy, its confirmation, the host source records and the steps of the node role. The canary runs first; the fleet stops at the first node that fails. |
| `--confirm` | Renews the policy confirmation of each selected node without a deployment: an account there acts only while the confirmation is fresh enough for the operation (1h sensitive, 24h write, 7d read). |
| `--canary <node-name>` | The node --sync converges first; the others follow only when it succeeds. |
| `--console-account <file>` | With --sync: gives the console account of the policy, and each administrator the file names, its password on every selected node. One <user>:<SHA-512 crypt hash> line for each account. |
| `--nodes <node-names>` | Comma-separated node documents --sync, --cmd, --node-exporter and --connect-uri act on. Empty covers every hub and every peer of this node hub. |
| `--connect-uri` | Prints the SSH command that reaches each node named by --nodes: the account and linked ssh-login key the policy gives this host for the node document and its management address. Empty --nodes lists the whole fleet. |
| `--copy` | Copies the --connect-uri or --wireguard-key output to the clipboard instead of printing it. |
| `--cmd <command>` | One Underpost CLI invocation (words without the program name, e.g. "auth whoami") to send to the executor of each selected node. Each node decides it for the fleet-sync binding, which never runs a root-only operation such as auth reconcile. |
| `--node-exporter` | Provisions the host metrics collector as a systemd service on the selected hubs and hypervisors, bound to their tunnel address, so machines outside the cluster report hardware metrics like every cluster node. |
| `--node-exporter-host <address>` | With --node-exporter: installs the collector on this node, bound to this tunnel address. |
| `--repo-engine <repo>` | The private control-plane source --sync pulls from, as owner/repo or a clone URL. Defaults to engine-control-private of the configured account; no other repository is accepted. |
| `--repo-engine-private <repo>` | The private configuration --sync pulls from, as owner/repo or a clone URL. Defaults to engine-private of the configured account; no other repository is accepted. |
| `--expect-engine-head <commit>` | Required by --sync: the control-plane commit a reviewed publication produced; a tip that moved stops the sync. |
| `--expect-engine-private-head <commit>` | Required by --sync: the engine-private commit a reviewed publication produced; a tip that moved stops the sync. |
| `--branch <branch>` | Required by --sync: the one release channel of both private repositories; it must exist on both, and the local engine-private must track it. No branch is inferred. |
| `--config-only` | With --sync: sends a new engine-private commit with the control plane the fleet runs. The channel and the control-plane commit come from the last fleet sync of this host, and the engine-private commit from its checkout, which must be clean and published. It replaces --branch and both --expect options. |
| `--wireguard-start` | Enables and starts wg-quick@<interface> and the QUIC forward. |
| `--wireguard-restart` | Restarts wg-quick@<interface> and restores the hub QUIC forward. |
| `--wireguard-stop` | Tears down the interface and removes its transient packet rules. |
| `--check` | Waits for an active interface and a fresh handshake with its required peer. |
| `--check-timeout <seconds>` | Maximum wait for --check (default: 30). |
| `--expected-role <role>` | Refuses setup/restart/check unless this host has the expected node role. |
| `--expected-id <peer-id>` | Refuses setup/restart/check unless this node represents the expected peer id. |
| `--wireguard-reset` | Removes generated host state, keeping keys, topology and node identity. |
| `--wireguard-reinstall` | Full purge, package reinstall and re-key; updates the selected topology key. |
| `--dry-run` | Prints the files and commands the run would apply, without touching the host. |
| `-h, --help` | display help for command |

---

## underpost vultr

Meters the edge VPS bandwidth against its Vultr plan quota and blocks egress before overage accrues.

**Usage:** `underpost vultr [options] [deploy-list]`

### Arguments

| Argument | Description |
| --- | --- |
| `deploy-list` | A comma-separated list of deployment IDs, logged for attribution. |

### Options

| Option | Description |
| --- | --- |
| `--instance-id <instance-id>` | Vultr instance id to meter (default: VULTR_INSTANCE_ID). |
| `--api-key <api-key>` | Vultr API key (default: VULTR_API_KEY). Prefer the environment over this flag. |
| `--threshold <ratio>` | Fraction of the plan quota that triggers the egress block; "0.80" and "80" are both accepted (default: 0.80). |
| `--metric <metric>` | "total" (incoming + outgoing, default) or "outgoing" for egress alone. |
| `--month <yyyy-mm>` | Billing month to sum (default: the current UTC month). |
| `--all-dates` | Sum every daily bucket the API returns instead of scoping to one month. |
| `--host <ip>` | Edge VPS to block (default: VULTR_VPS_IP, then DEFAULT_SSH_HOST). |
| `--user <user>` | SSH user on the edge VPS (default: VULTR_SSH_USER, then "underpost-egress"). |
| `--key-path <path>` | SSH private key (default: the projected Secret of the pod, else the account binding of the edge VPS). |
| `--port <port>` | SSH port on the edge VPS (default: VULTR_SSH_PORT, then DEFAULT_SSH_PORT, then 22). |
| `--force` | Re-apply the egress block even if it was already applied for this cycle. |
| `--auto-unblock` | Restore egress automatically once consumption falls back under the threshold. |
| `--dry-run` | Reports the consumption and the action it would take, without touching the edge VPS. |
| `-h, --help` | display help for command |

---

## underpost sandbox

The Development Sandbox: a local Kind cluster with MongoDB and Valkey, exposed on 127.0.0.1. Only reset removes a cluster or data, and nothing stops a process the sandbox did not start.

**Usage:** `underpost sandbox [options] <operation> [cluster-name]`

### Arguments

| Argument | Description |
| --- | --- |
| `operation` | up: create the Kind cluster when it is missing, provision MongoDB and Valkey when they are missing, and hold their loopback forwards until Ctrl+C; dev: up, then the API, client and path proxy development servers of --deploy-id; status: the identity, session and service checks (JSON); down: stop the session and keep the cluster; reset: stop the session and delete the Kind cluster. |
| `cluster-name` | The Kind cluster of the Development Sandbox. (default: "kind") |

### Options

| Option | Description |
| --- | --- |
| `--namespace-workloads <namespace>` | The namespace of the application workloads; overrides --namespace and conf.cluster.json. |
| `--namespace-releases <namespace>` | The namespace of the release Jobs; overrides conf.cluster.json. |
| `--namespace-platform <namespace>` | The namespace of the Underpost gateway and ingress; overrides conf.cluster.json. |
| `--namespace-operations <namespace>` | The namespace of the operational CronJobs; overrides conf.cluster.json. |
| `--namespace-observability <namespace>` | The namespace of the monitoring stack; overrides conf.cluster.json. |
| `--namespace-mongodb <namespace>` | The namespace of MongoDB; overrides conf.cluster.json. |
| `--namespace-mariadb <namespace>` | The namespace of MariaDB; overrides conf.cluster.json. |
| `--namespace-mysql <namespace>` | The namespace of MySQL; overrides conf.cluster.json. |
| `--namespace-postgresql <namespace>` | The namespace of PostgreSQL; overrides conf.cluster.json. |
| `--namespace-valkey <namespace>` | The namespace of Valkey; overrides conf.cluster.json. |
| `--namespace-ipfs <namespace>` | The namespace of IPFS Cluster; overrides conf.cluster.json. |
| `--namespace-envoy-gateway <namespace>` | The namespace of Envoy Gateway; overrides conf.cluster.json. |
| `--namespace-cert-manager <namespace>` | The namespace of cert-manager; overrides conf.cluster.json. |
| `--namespace <namespace>` | The namespace of the sandbox services; without it, the development section of conf.cluster.json places each one. |
| `--reset-mongodb` | For reset: also removes the MongoDB data of the cluster from this host. Without it, that data stays and the next up starts on it. |
| `--ipfs` | For up: also provision and expose the IPFS Cluster (API 5001, Cluster API 9094, gateway 8080). |
| `--deploy-id <deploy-id>` | For dev: the deployment (default dd-default). |
| `--sub-conf <sub-conf>` | For dev: the server sub-configuration (default local). |
| `--host <host>` | For dev: the host (default default.net). |
| `--path <path>` | For dev: the route path (default /). |
| `--client-host-port <host:port>` | For dev: the client development server (default localhost:4004). |
| `--conf-server-path <file>` | For dev: writes the sub-configuration of --host and --path from this conf. |
| `--dev-proxy-port-offset <offset>` | For dev: writes DEV_PROXY_PORT_OFFSET to the development env file. |
| `--tls` | For dev: serves the path proxy over TLS. |
| `-h, --help` | display help for command |

---

## underpost namespace

Kubernetes placement from engine-private/deploy/conf.cluster.json: the context, the DNS domain and the namespace of each resource, the live cluster against it, and its migration. Capture is not a backup. Only migrate moves a resource: it deletes the source installation, installs it again in its destination and restarts its consumers, one unit at a time; until a unit is ready in its destination every command reaches its source. Nothing here deletes a namespace or rewrites an environment file.

**Usage:** `underpost namespace [options] <operation> [action] [name]`

### Arguments

| Argument | Description |
| --- | --- |
| `operation` | target: the cluster target (environment, context, kubeconfig, runtime, profile) against the live cluster, the identity to declare in environments.<env>.cluster and what refuses a change (exit 3 when refused); status: the cluster, the placement, the state of each resource and endpoint, the blockers and the next command; resolve: the namespace, node, context and source of each placed resource; env: shell assignments for deploy scripts; profile list, profile show <profile>: the placement profiles; nodes, nodes audit: the node groups against the node records and the cluster; nodes identify <record>: record the Kubernetes node and the architecture of a node record; nodes assign <record>, nodes unassign <record>: add a node record to the --group of the environment, or take it out; audit: compare the cluster and the deployment endpoints with the placement (exit 3 on an error); capture: save a read-only, sanitized record of the live cluster; adopt: the placement a capture observes, written with --write-config; plan: plan the migration from a capture to --target; migrate: recreate each unit of a plan in its destination, or one --resource; reconcile: create and label the missing namespaces Underpost owns; repair: reconcile, and suspend the duplicate CronJobs outside the operations namespace. Every change is a server dry run unless --apply. |
| `action` | For resolve: one placed resource; for profile: list or show; for nodes: audit, identify, assign or unassign. |
| `name` | For profile show: a profile; for nodes identify, assign and unassign: a node record of engine-private/deploy/nodes. |

### Options

| Option | Description |
| --- | --- |
| `--namespace-workloads <namespace>` | The namespace of the application workloads; overrides --namespace and conf.cluster.json. |
| `--namespace-releases <namespace>` | The namespace of the release Jobs; overrides conf.cluster.json. |
| `--namespace-platform <namespace>` | The namespace of the Underpost gateway and ingress; overrides conf.cluster.json. |
| `--namespace-operations <namespace>` | The namespace of the operational CronJobs; overrides conf.cluster.json. |
| `--namespace-observability <namespace>` | The namespace of the monitoring stack; overrides conf.cluster.json. |
| `--namespace-mongodb <namespace>` | The namespace of MongoDB; overrides conf.cluster.json. |
| `--namespace-mariadb <namespace>` | The namespace of MariaDB; overrides conf.cluster.json. |
| `--namespace-mysql <namespace>` | The namespace of MySQL; overrides conf.cluster.json. |
| `--namespace-postgresql <namespace>` | The namespace of PostgreSQL; overrides conf.cluster.json. |
| `--namespace-valkey <namespace>` | The namespace of Valkey; overrides conf.cluster.json. |
| `--namespace-ipfs <namespace>` | The namespace of IPFS Cluster; overrides conf.cluster.json. |
| `--namespace-envoy-gateway <namespace>` | The namespace of Envoy Gateway; overrides conf.cluster.json. |
| `--namespace-cert-manager <namespace>` | The namespace of cert-manager; overrides conf.cluster.json. |
| `--namespace <namespace>` | The legacy namespace override of the workloads. |
| `--deploy-id <deploy-id>` | For resolve and env: the deployment whose workloads to place, which a migration can move alone. |
| `--dev` | Reads the development section of engine-private/deploy/conf.cluster.json. |
| `--env <env>` | Reads the section of this environment: production, development or test. |
| `--json` | Prints JSON. |
| `--capture <id>` | For adopt and plan: a capture id, or latest (the default). |
| `--map <resource=namespace,...>` | For adopt: the namespace of a resource that runs in more than one. |
| `--write-config` | For adopt: write the section to conf.cluster.json, after a backup of the file. |
| `--target <target>` | For plan: recommended (the default), legacy, another profile or configured. |
| `--kubernetes-node <node>` | For nodes identify: the Kubernetes node of the record. |
| `--group <group>` | For nodes assign and unassign: the node group, for example workers. |
| `--plan <id>` | For migrate: a plan id, or latest (the default). |
| `--resource <unit>` | For migrate: the one unit to run, for example datastores/mongodb, workloads/dd-core or platform. |
| `--list` | For migrate: the units of the plan in execution order, with their status. |
| `--status` | For migrate: the plan, what each unit deletes, keeps and installs, and its journal. |
| `--verify` | For migrate: the status of each unit, or of --resource, and its source cleanup, from the live cluster. |
| `--resume` | For migrate: run each unit a run left in progress. |
| `--confirm-destructive` | For migrate: accept that a unit deletes or discards data. Underpost backs up, copies and restores none. |
| `--dry-run` | Previews each change, the adoption, or the next operation of each unit. The default. |
| `--apply` | For reconcile, repair and migrate: make the changes, then verify them; for nodes identify: write the record; for nodes assign and unassign: write conf.cluster.json, after a backup of the file. |
| `-h, --help` | display help for command |

---

## underpost tls

TLS lifecycle: the ACME ClusterIssuer, the cert-manager Certificates, the TLS Secrets and self-signed TLS of the hosts the deployments declare. environments.<env>.tls of conf.cluster.json sets the mode. It never deletes a Certificate or a TLS Secret to renew it, and never changes a workload.

**Usage:** `underpost tls [options] <operation> [action]`

### Arguments

| Argument | Description |
| --- | --- |
| `operation` | status: the TLS mode, the issuer and the state of each host; audit: the findings (exit 3 on an error); reconcile: the issuer, the TLS Secret and the Certificate of each host; renew: issue the certificate of each --host again; issuer: the ACME ClusterIssuer. |
| `action` | For issuer: status (the default) or reconcile. |

### Options

| Option | Description |
| --- | --- |
| `--namespace-workloads <namespace>` | The namespace of the application workloads; overrides --namespace and conf.cluster.json. |
| `--namespace-releases <namespace>` | The namespace of the release Jobs; overrides conf.cluster.json. |
| `--namespace-platform <namespace>` | The namespace of the Underpost gateway and ingress; overrides conf.cluster.json. |
| `--namespace-operations <namespace>` | The namespace of the operational CronJobs; overrides conf.cluster.json. |
| `--namespace-observability <namespace>` | The namespace of the monitoring stack; overrides conf.cluster.json. |
| `--namespace-mongodb <namespace>` | The namespace of MongoDB; overrides conf.cluster.json. |
| `--namespace-mariadb <namespace>` | The namespace of MariaDB; overrides conf.cluster.json. |
| `--namespace-mysql <namespace>` | The namespace of MySQL; overrides conf.cluster.json. |
| `--namespace-postgresql <namespace>` | The namespace of PostgreSQL; overrides conf.cluster.json. |
| `--namespace-valkey <namespace>` | The namespace of Valkey; overrides conf.cluster.json. |
| `--namespace-ipfs <namespace>` | The namespace of IPFS Cluster; overrides conf.cluster.json. |
| `--namespace-envoy-gateway <namespace>` | The namespace of Envoy Gateway; overrides conf.cluster.json. |
| `--namespace-cert-manager <namespace>` | The namespace of cert-manager; overrides conf.cluster.json. |
| `--env <env>` | The environment: production (the default), development or test. A change needs it. |
| `--deploy-id <deploy-ids>` | Comma-separated deployments of dd.routes: each host each one declares. |
| `--host <hosts>` | Comma-separated hosts, each with the one deployment that declares it. |
| `--all` | For a change: every deployment of dd.routes. |
| `--dry-run` | Previews each change as a server dry run. The default. |
| `--apply` | Makes the changes, then reads the cluster again to verify them. |
| `--json` | Prints JSON. |
| `-h, --help` | display help for command |

---

## underpost ingress

Routing: which deployment declares each host, the Gateway or HTTPProxy that serves it, and the routing objects a deployment leaves where it no longer runs. It never removes a shared object or one it cannot prove it owns.

**Usage:** `underpost ingress [options] <operation>`

### Arguments

| Argument | Description |
| --- | --- |
| `operation` | status: the routing object of each deployment and the listeners and routes of each host; audit: the findings (exit 3 on an error); reconcile: remove the stale routing of the deployments; gateway: whether the Gateway API data plane serves (exit 3 when not); refresh: the shared host-network ingress, with --apply; hosts: the /etc/hosts entries of the hosts, written with --apply. |

### Options

| Option | Description |
| --- | --- |
| `--namespace-workloads <namespace>` | The namespace of the application workloads; overrides --namespace and conf.cluster.json. |
| `--namespace-releases <namespace>` | The namespace of the release Jobs; overrides conf.cluster.json. |
| `--namespace-platform <namespace>` | The namespace of the Underpost gateway and ingress; overrides conf.cluster.json. |
| `--namespace-operations <namespace>` | The namespace of the operational CronJobs; overrides conf.cluster.json. |
| `--namespace-observability <namespace>` | The namespace of the monitoring stack; overrides conf.cluster.json. |
| `--namespace-mongodb <namespace>` | The namespace of MongoDB; overrides conf.cluster.json. |
| `--namespace-mariadb <namespace>` | The namespace of MariaDB; overrides conf.cluster.json. |
| `--namespace-mysql <namespace>` | The namespace of MySQL; overrides conf.cluster.json. |
| `--namespace-postgresql <namespace>` | The namespace of PostgreSQL; overrides conf.cluster.json. |
| `--namespace-valkey <namespace>` | The namespace of Valkey; overrides conf.cluster.json. |
| `--namespace-ipfs <namespace>` | The namespace of IPFS Cluster; overrides conf.cluster.json. |
| `--namespace-envoy-gateway <namespace>` | The namespace of Envoy Gateway; overrides conf.cluster.json. |
| `--namespace-cert-manager <namespace>` | The namespace of cert-manager; overrides conf.cluster.json. |
| `--env <env>` | The environment: production (the default), development or test. A change needs it. |
| `--deploy-id <deploy-ids>` | Comma-separated deployments of dd.routes: each host each one declares. |
| `--host <hosts>` | Comma-separated hosts, each with the one deployment that declares it. |
| `--all` | For a change: every deployment of dd.routes. |
| `--dry-run` | Previews each change as a server dry run. The default. |
| `--apply` | Makes the changes, then reads the cluster again to verify them. |
| `--json` | Prints JSON. |
| `--ingress-node <node-name>` | For refresh: the node of the shared host-network ingress. |
| `-h, --help` | display help for command |

---

## underpost run

Runs one operation of the deployment lifecycle. Each runner takes the options of its contract only; `--dry-run` prints the plan of a runner that changes a cluster or a host.

**Usage:** `underpost run [options] <runner-id> [path]`

### Arguments

| Argument | Description |
| --- | --- |
| `runner-id` | The runner ID to run. Options: deploy-state,sync,deploy,promote,instance,instance-promote,stop,instance-build-manifest,template-deploy,ssh-deploy,pull,cluster,get-traffic,expose,deploy-job. |
| `path` | The input value, identifier, or path for the operation. |

### Options

| Option | Description |
| --- | --- |
| `--namespace-workloads <namespace>` | The namespace of the application workloads; overrides --namespace and conf.cluster.json. |
| `--namespace-releases <namespace>` | The namespace of the release Jobs; overrides conf.cluster.json. |
| `--namespace-platform <namespace>` | The namespace of the Underpost gateway and ingress; overrides conf.cluster.json. |
| `--namespace-operations <namespace>` | The namespace of the operational CronJobs; overrides conf.cluster.json. |
| `--namespace-observability <namespace>` | The namespace of the monitoring stack; overrides conf.cluster.json. |
| `--namespace-mongodb <namespace>` | The namespace of MongoDB; overrides conf.cluster.json. |
| `--namespace-mariadb <namespace>` | The namespace of MariaDB; overrides conf.cluster.json. |
| `--namespace-mysql <namespace>` | The namespace of MySQL; overrides conf.cluster.json. |
| `--namespace-postgresql <namespace>` | The namespace of PostgreSQL; overrides conf.cluster.json. |
| `--namespace-valkey <namespace>` | The namespace of Valkey; overrides conf.cluster.json. |
| `--namespace-ipfs <namespace>` | The namespace of IPFS Cluster; overrides conf.cluster.json. |
| `--namespace-envoy-gateway <namespace>` | The namespace of Envoy Gateway; overrides conf.cluster.json. |
| `--namespace-cert-manager <namespace>` | The namespace of cert-manager; overrides conf.cluster.json. |
| `--cmd <command-list>` | For sync: the container command; for deploy-job: the comma-separated container command. |
| `--args <lines>` | For deploy-job: the comma-separated script lines the command runs. |
| `--dev` | Refused: every runner names its environment with --env. |
| `--env <environment>` | The environment of the target: production, development or test (deploy-state, promote, instance-promote, sync, instance). For template-deploy: validation, development or production: where a deployment applies. |
| `--build` | For instance-build-manifest: builds the image of the project and loads it into the cluster. |
| `--replicas <replicas>` | Pods of each workload. sync keeps the count of the colour that serves without it; instance needs it; promote takes none. |
| `--pod-name <pod-name>` | Optional: Specifies the pod name for execution. |
| `--node-name <node-name>` | Optional: Specifies the node name for execution. |
| `--ssh-key-path <path>` | Optional: replaces the registered SSH key of each remote workload node, for volume shipping, image releases and pre-pulls. |
| `--expose-container-ports <ports>` | Comma-separated Service/container ports; multiple matched resources consume values by resource index. |
| `--expose-host-ports <ports>` | Comma-separated host ports paired with container ports by resource/port index. |
| `--local-proxy` | Starts the development path proxy after the expose runner creates its port-forwards. |
| `--etc-hosts` | Enables etc-hosts context for the runner execution. |
| `--volume-host-path <volume-host-path>` | Optional: Specifies the volume host path for test execution. |
| `--volume-mount-path <volume-mount-path>` | Optional: Specifies the volume mount path for test execution. |
| `--volume-type <volume-type>` | Optional: Specifies the volume type for test execution. |
| `--image-name <image-name>` | Optional: Specifies the image name for test execution. |
| `--source-revision <sha>` | For instance: run the image released for this exact source revision, by digest (CI image latest, or a build from --build-path). |
| `--build-path <dir>` | For instance with --source-revision: build that image from this checkout on the host. |
| `--image <image>` | Container image a development sync or a deploy runs. A deployment names its own. |
| `--runtime-image <name>` | Refused: the catalog of each deployment declares the datastores of cluster. |
| `--versions <deployment-versions>` | Refused: sync and cluster deploy the colour their plan selects. |
| `--container-name <container-name>` | Optional: Specifies the container name for test execution. |
| `--namespace <namespace>` | Optional: Specifies the namespace for test execution. |
| `--tty` | Enables TTY for the container in deploy-job. |
| `--stdin` | Keeps STDIN open for the container in deploy-job. |
| `--restart-policy <policy>` | Sets the restart policy for the job in deploy-job. |
| `--runtime-class-name <name>` | Sets the runtime class name for the job in deploy-job. |
| `--image-pull-policy <policy>` | Sets the image pull policy for the job in deploy-job. |
| `--api-version <version>` | Sets the API version for the job manifest in deploy-job. |
| `--labels <labels>` | Optional: Specifies a comma-separated list of key-value pairs for labels (e.g., "app=my-app,env=prod"). |
| `--claim-name <name>` | Optional: Specifies the claim name for volume mounting in deploy-job. |
| `--kind-type <kind-type>` | Specifies the kind of Kubernetes resource (e.g., Job, Deployment) for deploy-job. |
| `--force` | Forces operation, overriding any warnings or conflicts. |
| `--tls` | Enables TLS for the runner execution. |
| `--reset` | For cluster: plans the removal of the cluster runtime of this host; it runs no data operation and takes --confirm-reset. For instance-build-manifest --build: removes the earlier image first. |
| `--confirm-reset <token>` | For cluster --reset: the token of the cluster and plan the reset removes; --dry-run prints it. |
| `--allow-production-reset` | For cluster --reset: the second approval a production reset needs. |
| `--host-network` | Enables host network mode for the runner execution. |
| `--requests-memory <requests-memory>` | Requests memory limit for the runner execution. |
| `--requests-cpu <requests-cpu>` | Requests CPU limit for the runner execution. |
| `--limits-memory <limits-memory>` | Sets memory limit for the runner execution. |
| `--limits-cpu <limits-cpu>` | Sets CPU limit for the runner execution. |
| `--resource-template-id <resource-template-id >` | Specifies a resource template ID for the runner execution. |
| `--expose` | For instance: prints the hosts of the instances and deploys nothing. The expose runner does not take it. |
| `--cmd-cron-jobs <cmd-cron-jobs>` | For sync: the pre-script commands each CronJob runs before its jobs (passed to cron --setup-start as --cmd). |
| `--deploy-id-cron-jobs <deploy-id-cron-jobs>` | Cron deploy-id to set up during sync; defaults to dd.cron, "none" skips cron setup entirely. |
| `--timezone <timezone>` | Sets the timezone for the runner execution. |
| `--kubeadm` | Sets the kubeadm cluster context for the runner execution. |
| `--k3s` | Sets the k3s cluster context for the runner execution. |
| `--kind` | Sets the kind cluster context for the runner execution. |
| `--traffic <traffic>` | Blue/green colour. promote and instance-promote route to it and never select one; instance deploys it, and without it deploys the colour that takes no traffic. |
| `--git-clean` | Runs git clean on volume mount paths before copying. |
| `--deploy-id <deploy-id>` | The runtime deployment the runner acts on, such as dd-core. It is never a repository or a configuration id. |
| `--hosts <hosts>` | Comma-separated list of hosts for the runner execution. |
| `--instance-id <instance-id>` | Sets instance id context for the runner execution. |
| `--timeout-response <duration>` | Sets HTTPProxy per-route response timeout (e.g., "1s", "300ms", "infinity"). |
| `--timeout-idle <duration>` | Sets HTTPProxy per-route idle timeout (e.g., "10s", "infinity"). |
| `--retry-count <count>` | Sets HTTPProxy per-route retry count (e.g., 3). |
| `--retry-per-try-timeout <duration>` | Sets HTTPProxy retry per-try timeout (e.g., "150ms"). |
| `--gateway-class <name>` | GatewayClass name for generated Gateway manifests (default "eg"). |
| `--disable-http3` | Omits the QUIC/HTTP3 listener config and the Alt-Svc advertisement from Gateway API manifests. |
| `--quic-port <port>` | UDP port advertised for QUIC/HTTP3 in generated Gateway API manifests (default 443). |
| `--repo-engine-private <repo>` | Private configuration repository the pull runner checks out, as owner/repo or a clone URL. Defaults to the private repo derived from the engine source. |
| `--branch <branch>` | For pull: the branch both checkouts land on. Defaults to the default branch of each repository. For ssh-deploy and template-deploy --cd: the release channel the plan pins (default: main). |
| `--deployment <deployment-id>` | For sync, instance, promote and instance-promote: the deployment descriptor the workload or instance family runs, with its image digest, immutable configuration and colours. A production target needs one. |
| `--logs` | Streams logs during the runner execution. |
| `--monitor-status <status>` | Sets the status to monitor for pod/resource (default: "Running"). |
| `--monitor-status-kind-type <kind-type>` | Sets the Kubernetes resource kind type to monitor (default: "pods"). |
| `--monitor-status-delta-ms <milliseconds>` | Sets the polling interval in milliseconds for status monitoring (default: 1000). |
| `--monitor-status-max-attempts <attempts>` | Sets the maximum number of status check attempts (default: 600). |
| `--dry-run` | Preview operations without executing them. For template-deploy and ssh-deploy: prints each push and each dispatch, and sends none. For promote, instance-promote, sync and instance: prints the plan and changes nothing. |
| `--json` | Prints the result as one JSON document on stdout (every runner but expose and deploy-job). |
| `--no-probe` | For get-traffic: prints the cluster inventory and probes no public URL. |
| `--probe-concurrency <n>` | For get-traffic: public URLs probed at once (default: 8). Each URL is probed once per run. |
| `--probe-timeout <seconds>` | For get-traffic: limit of each public probe, redirects included (default: 12). |
| `--probe-budget <seconds>` | For get-traffic: limit of the whole probe phase; the probes it stops show as over-budget (default: 0, none). |
| `--max-probes <n>` | For get-traffic: probes at most this many URLs and reports the rest as skipped (default: 0, every URL). |
| `--from-n-commit <n>` | For template-deploy: the number of latest commits the change summary covers (default: 1). |
| `--host-aliases <host-aliases>` | Adds entries to the Pod /etc/hosts via hostAliases. Format: semicolon-separated entries of "ip=hostname1,hostname2" (e.g., "127.0.0.1=foo.local,bar.local;10.1.2.3=foo.remote,bar.remote"). |
| `--skip-full-build` | For sync: the container restores the client bundle of the release and builds no client. |
| `--pull-bundle` | Explicitly download the pre-built client bundle from Cloudinary inside the container (supported by: sync). Use together with --skip-full-build. |
| `--cd` | For template-deploy: after the build of its engine, the CD of --deploy-id asks the control node for the plan of a private release. Without it the pipeline requests no CD. |
| `--sync` | For deploy-state: checks the target for the sync-and-deploy operation, which pins the approved source and configuration, reconciles them on the target, then deploys. Not with --init. |
| `--init` | For sync and deploy-state: the init operation, the first deployment of a target that has none. Not with --sync. Without --sync and --init, deploy-state checks the deploy operation. |
| `--pr` | For template-deploy: publishes the checked out development branch and opens or updates its pull request into the default branch, and dispatches no workflow. Needs --issue; --force replaces a diverged branch with a lease. |
| `--issue <reference>` | For template-deploy --pr: the open Issue the development records: 123, owner/repo#123 or its URL. |
| `--keep-issue-open` | For template-deploy --pr: the pull request references the Issue (Refs) instead of closing it at the merge (Closes). |
| `--plan` | For template-deploy: reads every input and stores only the lifecycle plan record, with the dry-run validation of the package, image and deployment layers; pushes, publishes and deploys nothing. |
| `--execute` | For template-deploy: runs the local stages of a stored plan (--plan-id) into a run directory. A signal stops the stage that runs and its child processes; a run that skips a requested stage is not a release. |
| `--deploy-plan` | For template-deploy: the deployment stage of a stored plan. It checks a validation deployment of one deploy id (--plan-id, --deploy-id) and applies nothing. It selects no deployment operation. |
| `--plan-id <plan-id>` | For template-deploy --execute and --deploy-plan: the plan id. |
| `--channel <channel>` | For template-deploy --plan: the source channel, public or private: where sources and configuration come from. It never selects a registry or a package visibility (UNDERPOST_PACKAGE_REGISTRY, UNDERPOST_PACKAGE_VISIBILITY) or an environment. |
| `--all-configs` | For template-deploy --plan: every deploy id of the private configuration. |
| `--build-images` | For template-deploy --execute: builds the product images in local container storage. |
| `--resume <id>` | For template-deploy --execute: runs again each stage of a run that did not succeed, or whose inputs or artifacts changed, and keeps the others. An external stage that stopped while it ran is queried, not repeated. For cluster: the operation of an earlier bootstrap with the same plan; its finished stages do not run again. |
| `--rollback` | For template-deploy --deploy-plan: names the digest a rollback of --deploy-id returns to: the newest earlier ready one. For promote and instance-promote with --deployment: routes back to the previous colour of the deployment. |
| `--all` | For promote: every deployment of the route table, in place of --deploy-id. |
| `--instance-only` | For instance and instance-promote: acts on the one instance --instance-id names, not on its family. |
| `--render-only` | For sync: writes the manifests and the router table of the deployment, and reaches no host and no cluster. |
| `--recover` | For deploy-state, promote, instance-promote, sync and instance: also starts from an inconsistent target, and closes the operations that stopped when it succeeds. Examine the target first. |
| `--apply` | For template-deploy --deploy-plan: applies the checked validation deployment and records it. Absent by default. |
| `-h, --help` | display help for command |

---

## underpost test

Runs the test projects locally, inside deployment pods, or as a cluster Job with Allure reporting.

**Usage:** `underpost test [options] [suite]`

### Arguments

| Argument | Description |
| --- | --- |
| `suite` | A comma-separated list of domains or projects to run. Domains: underpost, object-layer, item-ledger, cyberia, cryptokoyn, runtime, pwa-builder, cli, static, ecosystem, all. Projects: underpost:audit, underpost:unit, object-layer:unit, item-ledger:unit, cyberia:unit, cryptokoyn:unit, runtime:unit, pwa-builder:unit, cli:unit, static:unit, ecosystem:contract, underpost:integration:security, underpost:integration:network, underpost:integration:cluster, underpost:integration:ingress, underpost:integration:observability, underpost:integration, ecosystem:integration, cyberia:integration, item-ledger:integration, underpost:e2e, cyberia:e2e, item-ledger:contract. Defaults to every project, in order. (default: "") |

### Options

| Option | Description |
| --- | --- |
| `--itc` | Runs in this execution context instead of dispatching into deployment pods. |
| `--changed [base]` | Selects the domains the changed sources belong to, against a git ref (default: the working tree). |
| `--list` | Prints the projects a selector resolves to, and exits. |
| `--print` | Prints the resolved selector on stdout and exits, for a CI step to read. |
| `--deploy-list <deploy-list>` | A comma-separated list of deployment IDs to run the suite inside. |
| `--grep <pattern>` | Runs only tests whose name matches the pattern. |
| `--product-context <deploy-ids>` | Runs the projects of these products too. The checkout must hold each package their catalogs pin; the manifest stays unchanged. |
| `--watch` | Keeps the runner open and re-runs affected suites on change. |
| `--no-coverage` | Skips coverage instrumentation and reporters. |
| `--footprint <footprint>` | How much of the machine the run can use. One of: safe, balanced, ci. safe One project per fresh process, one worker, one file and one test at a time, inside a host budget. The default. balanced One project per fresh process, two workers, parallel files where the project permits, inside a host budget. ci The whole selection in one process, on the Vitest default workers. For a runner that owns its machine. |
| `--batch-timeout <minutes>` | Stops a batch that runs longer than this and records it as timeout. |
| `--diagnose` | Records peak memory and CPU per batch, and logs heap and coverage timings. |
| `--allure` | Writes Allure results for the cluster dashboard alongside the run. |
| `--dashboard` | Applies the Allure dashboard to the cluster and exits. |
| `--job` | Runs the selected suite on the cluster as a Kubernetes Job (requires --image). |
| `--image <image>` | Image carrying the engine and its dependencies, for --job. |
| `--node-name <node-name>` | Pins the --job pod to this node. |
| `--host <host>` | Hostname to route the --dashboard sub-path on. |
| `--namespace <namespace>` | Kubernetes namespace for --dashboard, --job and --deploy-list. |
| `--dry-run` | Renders the --dashboard or --job manifests without applying them. |
| `--pod-name <pod-name>` | Waits for this cluster object to reach --pod-status instead of running tests. |
| `--pod-status <pod-status>` | Status --pod-name waits for (default: "Running"). |
| `--kind-type <kind-type>` | Kind --pod-name queries (default: "pods"). |
| `-h, --help` | display help for command |

---

## underpost docker-compose

General-purpose Docker Compose development pipeline (mirrors the Kubernetes dev stack).

**Usage:** `underpost docker-compose [options] [target]`

### Arguments

| Argument | Description |
| --- | --- |
| `target` | Optional service name for --logs, --shell, --restart, or --build. |

### Options

| Option | Description |
| --- | --- |
| `--install` | Install Docker Engine and the Compose v2 plugin on RHEL/Rocky hosts. |
| `--reset` | Comprehensive teardown (equivalent to cluster --reset): removes all stack containers, the network, named volumes (destroys data), orphans, and generated artifacts. |
| `--force` | Force reinstall (--install), remove volumes (--down), or also drop the env-file (--reset). |
| `--deploy-id <deploy-id>` | Deployment to run as the app container (default: dd-default). 'dd-default' self-bootstraps a fresh engine; any other id runs the standard 'underpost start' command (mirrors packages/underpost-cli/src/cli/deploy.js). |
| `--docker-compose-id <docker-compose-id>` | Selects a custom-workflow stack at engine-private/conf/<deploy-id>/docker-compose/<docker-compose-id>/. Its compose.env is operator-owned; docker-compose.yml is rendered from the stack the project declares in the composeStacks hook of its catalog, else used as-is. e.g. --deploy-id dd-shop --docker-compose-id shop. |
| `--env <env>` | Deployment environment of a non-default deploy id or a custom stack (default: development). |
| `--generate` | Render dynamic supporting files (nginx router config, env-file, app-command override). |
| `--up` | Start the full stack detached (regenerates config first). |
| `--down` | Stop and remove containers (and orphans). |
| `--volumes` | With --down, also remove named volumes (destroys persisted data). |
| `--restart` | Restart services (optionally a single [target]). |
| `--build` | With --up rebuild images; alone, rebuilds images with --no-cache. |
| `--pull` | Pull upstream images for all services. |
| `--logs` | Follow logs for all services (optionally a single [target]). |
| `--status` | Show a formatted status table of services. |
| `--shell` | Open an interactive shell in [target] (default: app). |
| `--exec <subcommand>` | General-purpose passthrough docker compose subcommand. |
| `--compose-file <path>` | Path to the compose file (default: docker-compose.yml). |
| `--env-file <path>` | Path to the compose env-file (default: docker/compose.env). |
| `--nginx-conf <path>` | Path to the generated nginx config (default: docker/nginx/default.conf). |
| `-h, --help` | display help for command |

---

## underpost lxd

Manages LXD virtual machines as K3s nodes (control plane or workers).

**Usage:** `underpost lxd [options] [vm-id]`

### Arguments

| Argument | Description |
| --- | --- |
| `vm-id` | VM identifier shared by current-VM flags like --vm-create, --vm-delete, --vm-init, --vm-info, and --vm-test. |

### Options

| Option | Description |
| --- | --- |
| `--init` | Initializes LXD on the current machine via preseed. |
| `--reset` | Host-safe reset: removes proxy devices, stops/deletes VMs, drops admin-profile and lxdbr0. Does NOT touch the LXD snap or storage pools. |
| `--purge` | DESTRUCTIVE: gracefully shuts down the LXD daemon (60s timeout), then removes the LXD snap. Combine with --reset to wipe per-VM state first. Safe replacement for the prior aggressive teardown. |
| `--shutdown` | Pre-host-reboot procedure: gracefully stops every VM and the LXD daemon. Run BEFORE any reboot/poweroff to keep the host bootable. |
| `--restore` | Symmetric to --shutdown: starts the LXD daemon, waits for it to be responsive, then starts every VM, or on a hypervisor only the VMs of its topology plan. VMs created via admin-profile have boot.autostart=false, so this is the explicit command that brings them back up. |
| `--topology-sync` | On a hypervisor: brings the VM network and the WireGuard tunnel of each running VM to the synced documents, and reports the VMs that differ from the topology plan. It makes, starts and deletes no VM. A fleet sync runs it. |
| `--install` | Installs the LXD snap. |
| `--dev` | Use local paths instead of the global npm installation. |
| `--create-virtual-network` | Creates the lxdbr0 bridge network. |
| `--ipv4-address <cidr>` | IPv4 address/CIDR for the lxdbr0 bridge network (default: "10.250.250.1/24"). |
| `--create-admin-profile` | Creates the admin-profile for VM management. |
| `--control` | Initialize the target VM as a K3s control plane node. |
| `--worker` | Initialize the target VM as a K3s worker node. |
| `--vm-create` | Copy the LXC launch command for the command argument [vm-id] to the clipboard. |
| `--vm-delete` | SAFELY stop and delete the command argument [vm-id] (removes proxy devices first, then stops, then deletes). Safe to re-run. |
| `--vm-init` | Bring the command argument [vm-id] up as a K3s node end-to-end: OS base setup, mirror /home/dd/engine into the VM, then the K3s install of its role (use with --control or --worker). |
| `--vm-info` | Display full configuration and status for the command argument [vm-id]. |
| `--vm-test` | Run connectivity and health checks on the command argument [vm-id]. |
| `--vm-sync-engine` | Re-copy the host engine source into the command argument [vm-id], overriding whatever is currently there (equivalent to the engine-bootstrap step of --vm-init in isolation). |
| `--root-size <gb-size>` | Root disk size in GiB for --vm-create (default: 32). |
| `--join-node <nodes>` | Join a K3s worker to a control plane. Standalone format: "workerName,controlName". When used with --vm-init --worker, provide just the control node name for auto-join. |
| `--expose <vm-name:ports>` | Proxy host ports to a VM (e.g., "k3s-control:80,443"). |
| `--node-port <port>` | Customizes the VM-side (connect) port for --expose, so the host listens on the given port but proxies to this NodePort inside the VM (e.g. expose host 27017 -> VM NodePort 32017). |
| `--delete-expose <vm-name:ports>` | Remove proxied ports from a VM (e.g., "k3s-control:80,443"). |
| `--copy` | For two-phase flows that surface a command for the user to execute (e.g. --create-admin-profile phase 1), copy the command to the clipboard instead of printing it to the terminal. |
| `--namespace <namespace>` | Kubernetes namespace context (defaults to "default"). |
| `--maas-project <project>` | The LXD project of all lxc commands. The default is underpost-k3s on a hypervisor, else the current project of the client. |
| `--move-to-project` | Stop the [vm-id] VM in the default project, move it to --maas-project, then start it. When MAAS tracks that project, its next refresh commissions the VM, and the deletion of its MAAS machine deletes the VM. Requires --maas-project. |
| `-h, --help` | display help for command |

---

## underpost baremetal

Manages the MAAS control server of this host, its management network and MAAS inventory, and the nodes of two Rocky Linux 9 workflow profiles, both through the signed commissioning lifecycle that enrolls the node as a WireGuard peer and a kubeadm worker: iso-ram installs a disk; chroot-container boots a node-specific NFS root over TFTP, with its identity and data on the NFS target and no local disk.

**Usage:** `underpost baremetal [options] [node-id]`

### Options

| Option | Description |
| --- | --- |
| `--control-server-install` | Installs the baremetal control server. |
| `--control-server-uninstall` | Uninstalls the baremetal control server. |
| `--control-server-restart` | Restarts the baremetal control server. |
| `--control-server-stop` | Stops the baremetal control server. |
| `--control-server-db-install` | Installs PostgreSQL 17 on this host for the control server, and reconciles the MAAS role and database from DB_PG_MAAS_*. Idempotent. |
| `--control-server-db-status` | Reports the control server database: host installation, MAAS role and owner, databases. |
| `--control-server-db-tables [database]` | Lists the tables of a control server database (default: DB_PG_MAAS_NAME). |
| `--control-server-db-drop <database>` | Drops the MAAS database and role. The value must repeat the DB_PG_MAAS_NAME database name. |
| `--control-server-db-uninstall` | Stops the control server database and removes its packages. The data directory stays. |
| `--control-server-db-purge-data` | With --control-server-db-uninstall: also deletes the data directory, when it holds no database but the MAAS one. |
| `--dry-run` | With a --control-server-db-* option: reports each change without making it. |
| `--ipxe-build-iso <iso-path>` | For a node of an iso-ram profile, as the root-workstation authority: checks the grants of each party, the cluster of a join and the MAAS reservation of the management address, signs a plan of the node, builds the iPXE ISO that binds the NIC of its MAC with its reserved address and boots only images the authority signed, and sends the plan to its provisioning controller. "." writes ./ipxe-<node-id>.iso. |
| `--remove-machines <system-ids>` | Removes the MAAS machines of the comma-separated system IDs. |
| `--network-normalize` | Reads the management network of conf.baremetal.json on this host and in MAAS, and the MAAS inventory of the live fleet (node documents and WireGuard peers): prints the gates, the blockers and each MAAS change that converges them. It changes nothing. |
| `--apply` | With --network-normalize on the MAAS controller, or with --maas-reconcile: reads the state again and runs each change no blocker stops. A live node goes in as a deployed MAAS machine with its reservation, its hardware, its power state, its node document and an onboarding record. A machine record with the status of another lifecycle is replaced. It changes no node, router or firewall; the MAAS controller gets the service that reads the power state. With --config-set or --configure: writes the documents. With --storage-prepare or --infra-reconcile: runs the steps that they show. |
| `--configure` | As the root-workstation authority: declares a node one time. It derives the deployment policy, the peer and the document of the node, the capabilities of its hosts, its cluster group and the missing grants. It shows the changes; --apply writes them. A second run changes nothing. |
| `--workflow <profile>` | With --configure: the workflow profile of the node. An iso-ram profile installs a disk, a chroot-container profile gives an NFS root. |
| `--host-profile <profile>` | With --configure: kubeadm-worker (the default) makes the host a node of the kubeadm cluster. lxd-vms-k3s makes it a hypervisor, whose LXD VMs are the nodes of a K3s cluster and which joins no cluster itself. A second run keeps the profile of the node. |
| `--cluster-id <cluster-id>` | With --configure of a hypervisor: the K3s cluster of the VMs, production-lxd-k3s by default. The first hypervisor of a cluster gets one server VM, and each other one gets one agent VM that joins it. |
| `--vm-role <roles>` | With --configure of a hypervisor: the VMs that it has at least, as server and agent, comma-separated: agent for one agent, agent,agent for two. A VM that is declared counts. |
| `--vm-remove <names>` | With --configure of a hypervisor: takes these agent VMs and their WireGuard peers out of the declaration, separated by commas. A VM that runs stays until --topology-remove names it. |
| `--vm-resources <vm=cpus,memoryMiB,diskGiB>` | With --configure of a hypervisor: the resources of a VM, separated by a semicolon for more than one: "k3s-worker=4,8192,80". They count for a VM that does not exist yet. |
| `--topology-show` | For a hypervisor: the declared cluster, network and VMs, the state of its newest signed topology plan with the file of its run log, how the live VMs differ, the nodes of its cluster, and its MAAS VM host. It changes nothing. |
| `--topology-plan` | For a hypervisor, as the root-workstation authority: checks the declared topology and the capacity of the live host, pins the digest of the VM image, and signs the plan. A plan that holds the topology stays. |
| `--topology-reconcile` | For a hypervisor: prints --topology-show. --apply runs the stages of the signed plan from the next one of its record: LXD, the VM network, the VMs with their identities, and the K3s cluster. It works in the LXD project underpost-k3s only, changes no VM that exists, and gives MAAS the hypervisor and its VMs to read. The run log keeps the output of each stage. --enroll runs it after the operating system is ready. |
| `--cluster-access <node>` | For a hypervisor, as the root-workstation authority: gives root of this node the administrator access to the K3s cluster of the hypervisor, over the WireGuard tunnel. The kubeconfig context has the id of the cluster. The control node also gets the access of Prometheus to the LXD metrics of the hypervisor. Run it again once a year: K3s renews its certificate. |
| `--topology-remove <names>` | With --topology-reconcile --apply: first deletes these VMs and unused volumes of the LXD project underpost-k3s, separated by commas. A declared VM is then made again and joins its cluster. The server VM of a live cluster is refused. |
| `--disk-action <action>` | With --configure of an iso-ram profile: wipe-and-install, the explicit approval to erase the internal disk. |
| `--disk-by-id <path>` | With --configure of an iso-ram profile: the /dev/disk/by-id name of the disk to install, for a machine with more than one internal disk. Without it, the installer takes the only internal disk, or it stops. |
| `--model <model>` | With --configure of an NFS root: the hardware model of the machine, one that the boot adapter supports. |
| `--boot-service <node-id>` | With --configure of an NFS root: the node that serves TFTP. The policy keeps its present one by default. |
| `--tftp-address <ip>` | With --configure: the LAN address of the TFTP server, when it is not the management address of its node. |
| `--nfs-target <node-id>` | With --configure: the worker that stores the NFS root and the state of the node. |
| `--nfs-primary-disk-mount` | With --configure, for the first node of an NFS target: stores the root in /srv/nfs-root on the primary disk of the target, which stays in use. It reads the device and the serial number from the target, and formats nothing. |
| `--nfs-device <path>` | With --configure and no --nfs-primary-disk-mount: the device of the NFS storage, by a /dev/disk/by-id or /dev/disk/by-uuid name that --storage-inspect shows. Another node of one target gives the storage it has. |
| `--nfs-serial <serial>` | With --nfs-device: the serial number of that disk. The target checks it. |
| `--nfs-mount-point <path>` | With --nfs-device, or --storage-prepare and --storage-format: the mount point of one storage of the target. |
| `--values-file <file>` | With --configure --apply: writes NODE, NODE_ADDRESS and MAC to a file of shell variables, and for an NFS root also TARGET, DEVICE, SERIAL, NFS_MOUNT and NFS_NODE_DIRECTORY. Its other lines stay. It refuses the file of another node. |
| `--network-mode <mode>` | With --configure: how the boot firmware gets its address, dhcp or static. static needs an external DHCP authority. |
| `--peer-id <peer-id>` | With --configure: the WireGuard peer of a new node; its node id by default. |
| `--infra-reconcile` | For a node with an NFS root: reads the storage and the NFS service of its target, its TFTP server, its network boot and its reserved address, in this order. --apply converges each step and stops at the first one that needs a person. It formats no disk and starts no DHCP server. |
| `--storage-inspect` | For an NFS target: lists its block devices with their stable names, model, serial number, size, file system, mounts and /etc/fstab entry. With no node: those of this host. |
| `--storage-prepare` | For an NFS target: shows the steps that put the file system, the mount and the directories of its policy in place. --apply runs them. It formats no disk. |
| `--storage-format <serial>` | For an NFS target with a disk of its own: --storage-prepare --apply that also formats that disk. The serial number of the disk is the authorization: another value is refused. It erases the disk. |
| `--eeprom-config [directory]` | For a node whose boot adapter has an EEPROM: writes <node-id>/eeprom-bootstrap in the directory (./artifacts) with the boot configuration of its newest signed plan, the scripts that apply and verify it on Raspberry Pi OS, a manifest and the steps for the operator, and one zip of them all. The machine needs it one time. |
| `--onboard <node-id=architecture>` | With --network-normalize: adds one live node that has no provisioning section to the inventory, as amd64 or arm64. The plan takes the MAC that MAAS or this host observes at its live address. --apply writes the section. |
| `--maas-reconcile` | For a node: plans its MAAS machine (deployed=true in service, commission=false in commissioning) and the reservation of its management address. --enroll and --unenroll run it with --apply. The MAC comes from its node document, --provisioning-mac, or the one new MAC MAAS observes while the machine boots from the network. --apply runs the plan and records the MAC, the system id and the address in the node document here. A MAAS controller that is another node takes a typed request of the authority. |
| `--provisioning-mac <mac>` | With --configure or --maas-reconcile: the MAC of the wired NIC of the machine. After a start with the network cable, MAAS shows it in Machines → Discovered. |
| `--config-show` | Prints the resolved plan of a node with the source of each value and its digests, and for an NFS root also its paths, its newest signed release and the grants that are missing; with no node, the problems of each node document with a provisioning section. |
| `--baremetal-config <file>` | The deployment policy in place of engine-private/deploy/conf.baremetal.json. |
| `--config-set <path=value>` | Changes a field of the deployment policy, for example maas/controller=<node-id>; repeat for each field. The path has / between its keys. The value is JSON or plain text, and an empty one removes the field. It refuses a policy that is not valid, and prints the changes; --apply writes them. |
| `--commission` | From the workstation: starts the session of the newest plan of the node. For an iso-ram node it runs on the provisioning controller: the output streams here and the record comes back. For a chroot-container node it sends the release to the NFS target, which checks and exports it to the one management address of the node, sends the boot files to the boot service, and waits for the MAAS discovery and the NFS mount. Run it again after a stop: it continues. |
| `--commissioning-plan <node-id>` | As the root-workstation authority: signs the commissioning plan of a node from its node document, its WireGuard peer, its cluster group, the verified policy and the pinned pair (--branch, --expect-engine-head, --expect-engine-private-head). A join is checked against the cluster first. It prints the plan directory. |
| `--controller-key [key]` | With --commissioning-plan or --ipxe-build-iso: the public key line of the controller; the MAAS controller node gives it by default. Alone, on the control node: prints the controller key of this host, made once. |
| `--commissioning-medium <directory>` | As the authority: builds medium.iso beside a plan directory from the pinned Rocky boot ISO with mkksiso, and sends the plan to the MAAS controller node. The medium carries the kickstart, the installer library, the signer, the signed plan and the session token. |
| `--boot-iso <file>` | With --commissioning-medium or --ipxe-build-iso: a local copy of the boot ISO; its SHA-256 is checked. |
| `--plan <directory>` | With --commission: the signed plan directory; the newest plan of the node by default. |
| `--management-ip <ip>` | With --configure or --maas-reconcile: the management address to reserve for the node, in the reservation pool of conf.baremetal.json. Without it, MAAS gives the first free address of the pool. |
| `--without-cluster` | With --ipxe-build-iso or --commissioning-plan: an OS and network test with no Kubernetes membership. Its report is ready-without-cluster, never a worker. |
| `--commissioning-status [directory]` | Prints the recovery status of the newest plan of a node, or of a plan directory: the last complete stage, the host and the request of the next one, whether a retry is safe, and the command that continues. For an NFS root also its NFS target, its boot service, its state, and the evidence and the releases of each one. |
| `--console-account <file>` | With --commissioning-plan, --ipxe-build-iso or --nfs-build: a file with one <user>:<SHA-512 crypt hash> line for each console login. An administrator of the node in it needs no password prompt; another user has no privilege. |
| `--controller-address <ip>` | With --commissioning-plan or --ipxe-build-iso: the address the target reaches its provisioning controller at; by default the management address of the controller, or its one address in the management subnet. |
| `--authority-address <ip>` | With --commissioning-plan: the address the authority enrolls the node from; the management address of this node by default. |
| `--plan-lifetime <hours>` | With --commissioning-plan, --ipxe-build-iso or --nfs-build: the hours the plan is valid (24, at most 168). |
| `--enroll [directory]` | As the root-workstation authority: enrolls a node with its newest plan, or with a plan directory. It takes the record of the MAAS controller node, passes each authority stage of the workflow type, and stops at the first one that waits. Run it again at any time: it continues from the live state of the node. |
| `--unenroll [directory]` | As the root-workstation authority: takes the worker of the newest plan of a node, or of a plan directory, out of its cluster and resets its kubeadm state, only when it runs no workload. --enroll joins it again. |
| `--approve-hub-change` | With --enroll or --topology-reconcile --apply: writes the WireGuard key that the node or each VM made to its peer in conf.wireguard.json. |
| `--master-key <file>` | With --commissioning-plan, --ipxe-build-iso, --nfs-build, --topology-plan, --topology-reconcile or --enroll: the master key that signs the plan, the release manifest or the final report. |
| `--repo-engine <repo>` | With --commissioning-plan or --enroll: the private control-plane source. |
| `--repo-engine-private <repo>` | With --commissioning-plan or --enroll: the private configuration. |
| `--expect-engine-head <commit>` | With --commissioning-plan, --ipxe-build-iso, --nfs-build or --enroll: the pinned control-plane commit; the commit of the last fleet sync of this host by default. |
| `--expect-engine-private-head <commit>` | With --commissioning-plan, --ipxe-build-iso, --nfs-build or --enroll: the pinned engine-private commit; the commit of the last fleet sync of this host by default. |
| `--branch <branch>` | With --commissioning-plan, --ipxe-build-iso, --nfs-build or --enroll: the release channel of both private repositories; the channel of the last fleet sync of this host by default. |
| `--bootstrap-http-server-port <port>` | With --commissioning-plan or --ipxe-build-iso: the port of the HTTP server of the provisioning controller; maas.bootstrapHttpServerPort of conf.baremetal.json by default. |
| `--nfs-build` | For a node of a chroot-container profile, as the root-workstation authority: checks the grants of each party, the cluster of a join, the MAAS reservation of its address, its NFS target and its boot service, asks for the console password of each administrator, builds a new release of the NFS root of the node here from the pinned image and repositories, through QEMU on another architecture, and signs its manifest and the plan that brings it to its hosts. It publishes nothing. |
| `--nfs-rollback <release-id>` | For a node of a chroot-container profile, as the root-workstation authority: exports a release its NFS target retains and makes the boot service boot it. The state of the node stays, and a release that needs another state layout is refused. Restart the node after it. --commissioning-status shows the retained releases. |
| `--nfs-target-setup` | On a node with the nfs-root-storage capability: installs the NFS server and its NFSv3 configuration, and starts it at boot. It exports nothing. The fleet sync of the node runs it. |
| `--nfs-sh` | For a node of a chroot-container profile: copies the chroot command of its last release build on this host to the clipboard. |
| `--rocky-tools-test` | For a node of a chroot-container profile: prints what its last release build on this host holds. A change to it changes no published release: build a new one. |
| `--logs <log-id>` | Displays the logs of the MAAS DHCP server: dhcp, dhcp-lease or dhcp-lan. |
| `--dev` | Sets the development context environment for baremetal operations. |
| `--ls` | Lists available boot resources and machines. |
| `-h, --help` | display help for command |

---

## underpost contract

The machine contract of this CLI: its name, its major version and its capabilities. Another program reads it before it runs a capability.

**Usage:** `underpost contract [options] [command]`

### Options

| Option | Description |
| --- | --- |
| `--json` | Prints the contract as one JSON document. |
| `-h, --help` | display help for command |

### Commands

| Command | Description |
| --- | --- |
| `run [options] <capability>` | Runs one capability of the contract: reads one JSON request on stdin ({ schemaVersion: 1, requestId, capability, input }), prints one JSON envelope on stdout ({ schemaVersion, requestId, ok, capability, data } or { ..., ok: false, error: { code, message } }) and logs on stderr. Exit code 0 is success, 1 a capability that failed, 2 a request refused before it ran. It ends when its caller ends. |

---

## underpost contract run

Runs one capability of the contract: reads one JSON request on stdin ({ schemaVersion: 1, requestId, capability, input }), prints one JSON envelope on stdout ({ schemaVersion, requestId, ok, capability, data } or { ..., ok: false, error: { code, message } }) and logs on stderr. Exit code 0 is success, 1 a capability that failed, 2 a request refused before it ran. It ends when its caller ends.

**Usage:** `underpost contract run [options] <capability>`

### Arguments

| Argument | Description |
| --- | --- |
| `capability` | The capability to run: one name of `underpost contract`. |

### Options

| Option | Description |
| --- | --- |
| `--input <json>` | The input of the capability alone, instead of a request on stdin. |
| `--major <major>` | The contract major the caller supports: another major is refused before it runs. |
| `-h, --help` | display help for command |

---

## underpost package

Generates the package manifests a deploy id owns, from the engine manifest and the deploy's product catalog, and installs the dependencies that catalog pins.

**Usage:** `underpost package [options] [deploy-id]`

### Arguments

| Argument | Description |
| --- | --- |
| `deploy-id` | Deploy id, or a comma-separated list, to act on. --install needs one; --sync takes every deploy id of the private configuration tree by default. |

### Options

| Option | Description |
| --- | --- |
| `--sync` | Regenerates each deploy manifest from the engine manifest and the deploy catalog (default). |
| `--install` | Installs the dependencies that the catalogs of the named deploys pin into this checkout, in one npm run: for a development checkout. |
| `--rename <name>` | Renames this checkout's package, in its manifest and its lockfile. |
| `--set-repo <owner/repo>` | Points this checkout's package at a repository. |
| `--dry-run` | For --sync: resolves the manifests without writing them. |
| `--dependency-inventory` | Prints the ownership evidence of every dependency: the import groups that reach it (cli-startup, cli-command, client-build, app-runtime, browser, service-worker, product), its importers, the client configurations that copy it, and how the CLI loads it at startup. Reads only. |
| `--plan` | Prints the exact dependency plan of one deploy id: what its entry points and configuration load, what its client configuration copies, its system tools, and the difference from its generated manifest. Reads only. |
| `--lock` | With --plan: writes the image manifest and lockfile of each named product (src/projects/<id>/image/) from its complete plan; with no deploy id, of every product whose image has a lockfile. npm resolves the lockfiles without install scripts; nothing else changes. |
| `--image-context <dir>` | With --plan: writes the build context of the product image into an empty directory: the modules of the plan, the Dockerfile, the locked manifest and image-manifest.json. Refuses a manifest that does not match the plan. An image that serves its routes takes the checkout commit and the repositories of its conf.server.json instead. |
| `--boundary <package>` | Lists the imports that leave the sources of a package projection (underpost or pwa-builder): what must move with it, become a dependency or load through a workspace contract before the sources move. Reads only. |
| `--edges` | Lists the import edges between the owners of the checkout (each workspace package, each product, the application and the engine): direction, phase, kind and policy, with the totals by direction. Reads only. |
| `--export <package>` | Writes the tree of the repository of a package projection outside the checkout: its packages, a root manifest with its lockfile, export.json and a Git repository with no remote and no commit. |
| `--out <dir>` | For --export: an absent or empty directory outside the checkout. |
| `--lock-package <package>` | Writes the lockfile of a package projection (underpost-runtime, underpost or pwa-builder): npm resolves its manifest alone, with no install script. |
| `--application-template <dir>` | Writes the application template archive and its manifest (version, digest, project schema, file digests) into a directory: the base application by its allowlist, with no secret, private tree or dependency. |
| `--template-version <version>` | For --application-template: the template version; the catalog one by default. |
| `--stage-cli <dir>` | Packs the Underpost CLI package into a directory as underpost-cli.tgz, the archive an image build context carries, and prints its path. |
| `--write-manifest <file>` | Writes the package manifest of one deploy id under its product identity (the bin map of its catalog) to a file; nothing else changes. |
| `--lockfile` | With --write-manifest: also writes its package-lock.json beside it, the lockfile an image installs from with npm ci. npm resolves it against the workspace packages and the lockfile of the checkout, with no install script. |
| `--runtime-map` | Prints the runtime map of the deploy ids (every configured one by default), generated from their catalogs: runtime family, image target, entry points, image lockfile, system tools and artifacts, beside the image the current workload manifests start. Reads only. |
| `--switch-plan <dir>` | Writes the manifest switch plan of the deploy ids into an absent or empty directory outside the checkout: for each workload manifest, the current one, the one that starts the product image, their diff and the checks. Reads the generated manifests; writes nothing else and applies nothing. |
| `--json` | With --dependency-inventory, --plan, --boundary, --edges, --export, --stage-cli, --runtime-map or --switch-plan: prints JSON. |
| `-h, --help` | display help for command |

---

## underpost socketsecurity

Security audit through the Socket.dev free plan: dependency security (advisories, supply chain alerts, free security patches in .socket/manifest.json) and source code risk (alerts on this project's own code).

**Usage:** `underpost socketsecurity [options]`

### Options

| Option | Description |
| --- | --- |
| `--audit` | Audits the checkout (default). Dependency security: segregation, npm audit, the Socket patch scan and, with SOCKET_CLI_API_TOKEN set, the Socket full scan of the dependency manifests. Source code risk: with SOCKET_CLI_API_TOKEN set, the alerts Socket's registry analysis raises on this project's own published package, as refactoring tasks. Writes the JSON and Markdown reports. |
| `--ci` | Audits, then exits non-zero when the Socket scan fails or violates the organization policy, or a finding the policy does not ignore or monitor remains at --fail-on. |
| `--fail-on <severity>` | Severity --ci fails at. One of: critical, high, moderate, low, info. Defaults to high. |
| `--fix` | Runs the remediation pass before the audit: npm audit fix, every available free Socket patch, socket patch apply. Refused over uncommitted changes to package.json, package-lock.json or .socket/manifest.json. The pass stays only when the audit after it passes --fail-on; else those files are restored. |
| `--patch-scan` | Lists the free Socket patches available for the installed packages. |
| `--patch-get <identifier>` | Downloads one patch (UUID, CVE, GHSA or PURL) into .socket/manifest.json and applies it. |
| `--patch-apply` | Applies the patch manifest; the prepare hook. A host without the Socket CLI skips it. |
| `--patch-setup` | Installs the prepare hook in package.json. |
| `--out <dir>` | Report directory (default: security-reports). |
| `--dry-run` | Previews --patch-setup; verifies --patch-apply without writing. |
| `-h, --help` | display help for command |

---

## underpost graphify

Builds the code graph of a checkout with the pinned Graphify release, code only, and stamps it. The graph directory is --out, else ENGINE_GRAPH of the workspace catalog.

**Usage:** `underpost graphify [options] [path]`

### Arguments

| Argument | Description |
| --- | --- |
| `path` | The checkout. (default: ".") |

### Options

| Option | Description |
| --- | --- |
| `--out <dir>` | The graph directory, relative to the checkout; ENGINE_GRAPH of the workspace catalog by default. |
| `--check` | Checks the code graph against the work tree, without Graphify and without a write; fails when it is stale. |
| `--revision <revision>` | Checks the code graph that this commit holds, instead of the work tree. |
| `--json` | Prints the result as one JSON document on stdout; a stale graph is then a result ({"fresh":false}), not a failure. |
| `-h, --help` | display help for command |

---

## underpost release

Release helpers of the Underpost CLI: CI pushes, PWA builds, the CLI reference, the changelog and change summaries. --build sets the version of the engine and its npm packages; `underpost run template-deploy` is the release and deployment lifecycle. --deploy is a deprecated legacy flow.

**Usage:** `underpost release [options] [version]`

### Arguments

| Argument | Description |
| --- | --- |
| `version` | The new version string to set (e.g., "3.1.4"). Defaults to current version. |

### Options

| Option | Description |
| --- | --- |
| `--build` | Sets the version: tests the template, raises the engine, its npm packages and the ranges between them, the image lockfiles and every versioned file, then rebuilds manifests, configs and references. It discards uncommitted changes first; it commits nothing. |
| `--deploy` | Deprecated legacy flow: syncs secrets, commits and pushes to remote repositories. It is not the release authority: use `underpost run template-deploy`, whose publication and production stages are gated. |
| `--ci-push <deploy-id>` | Local equivalent of engine.ci.yml: builds dd-{deploy-id} and pushes to the engine-{deploy-id} repository. Accepts the suffix (e.g., "shop"), "dd-shop", or "engine-shop". |
| `--message <message>` | Commit message for --ci-push or --pwa-build (defaults to last commit of the engine repository). |
| `--pwa-build` | Runs the pwa-microservices-template update flow: always re-clones, syncs engine sources, installs, builds, and pushes. |
| `--dry-run` | For --build: previews version-bump changes (per-file substitution counts) without writing files or running downstream commands. For --generic-target: prints the plan and writes nothing. |
| `--mongo-host <host>` | For --build: override DB_HOST in the template .env.example for the smoke test (e.g., "192.168.1.82:27017"). |
| `--mongo-user <user>` | For --build: override DB_USER in the template .env.example for the smoke test. |
| `--mongo-password <password>` | For --build: override DB_PASSWORD in the template .env.example for the smoke test. |
| `--valkey-host <host>` | For --build: override VALKEY_HOST in the template .env.example for the smoke test (e.g., "192.168.1.82"). |
| `--no-graphify` | For --build: builds no code graph (see `underpost graphify`). |
| `--cli-docs` | Regenerates CLI-HELP.md, the served CLI reference and the README command index from the command definitions. |
| `--changelog` | Writes CHANGELOG.md from the tagged commits ("[scope] subject"): the changes since the last release, then the five latest releases. |
| `--changelog-min-version <version>` | For --changelog: the oldest release section (default: 2.97.1). |
| `--change-summary` | Prints the change summary the CHANGE_SUMMARY environment variable carries (a dispatch input, or a commit message with its Change-Summary trailer), else the one of the latest commits. |
| `--from-n-commit <n>` | For --change-summary: how many latest commits a new summary covers (default: 1). |
| `--since <revision>` | For --change-summary: a new summary covers the commits after this revision, as a push names what it brought; a revision HEAD does not hold falls back to --from-n-commit. |
| `--fallback <message>` | For --change-summary: the only entry of the summary when none is received and the latest commits hold none. |
| `--format <format>` | For --change-summary: json (to forward), message (to commit: one line per entry, then the trailer) or markdown. (default: "json") |
| `--github-env` | For --change-summary: also append CHANGE_SUMMARY (json) and CHANGE_MESSAGE (message) to the file GITHUB_ENV names. |
| `--cluster-manifests` | Writes the development manifests of every deploy id of dd.routes; reads no cluster. |
| `--generic-target <deploy-id>` | Writes the CD workflow of a generic target from the template of deploy/lib/generic: create, update or unchanged. It refuses a target whose product owns its workflow or a lifecycle script. |
| `--check-workflows` | Refuses a CD workflow that breaks the contract of its deployment, a member of the cluster with no workflow and a generic target that owns a lifecycle script. |
| `--deployment-inventory` | Prints the deployment and CD inventory as JSON: each route, deployment and instance family with its CD workflow, CD identity, executor action, operations and grant scope. It fails on an incomplete inventory. |
| `-h, --help` | display help for command |

---

## underpost source-release

Source channels, the Release Job and the release store.

**Usage:** `underpost source-release [options] <operation> <subject> [command...]`

### Arguments

| Argument | Description |
| --- | --- |
| `operation` | repository: the repository of a source channel; job: run a Release Job; workspace: fetch the exact source revision of a release into the release store; prune: remove the release workspaces of the store. |
| `subject` | The public repository (repository), the release id (job, workspace), or the release to keep (prune). |
| `command` | For job, after --: the command line of the product CLI of the deployment. Its catalog must name the command. |

### Options

| Option | Description |
| --- | --- |
| `--channel <channel>` | For repository: the source channel, public or private. (default: "public") |
| `--deploy-id <deploy-id>` | For job: the deployment the release belongs to. |
| `--image <image>` | For job: the container image the Job runs. |
| `--env <env>` | For job: the deployment environment. (default: "production") |
| `--scope <scope>` | For job: the configuration scope of its Secret, e.g. data-release. Outside production: its `app apply` Secret. |
| `--deployment <deployment-id>` | For job: the engine deployment whose immutable data-release Secret the Job reads; in production the newest verified one otherwise. |
| `--group <group-id>` | For job: the release group that records the step of the Job. |
| `--step <step>` | For job, with --group: the release step the Job is, e.g. data.runtime-indexes. |
| `--domain-origin <domain=origin>` | For job: the https origin of a domain API the command reads, e.g. object-layer=https://objectlayer.org. Repeat for each domain. |
| `--node-name <node-name>` | For job: pins the Job to the node that holds the release store. |
| `--namespace <namespace>` | For job: the namespace of the Job; without it, conf.cluster.json places release Jobs. |
| `--record <json>` | For workspace: what the release is built from, a JSON object that names sourceRepository, which the source is fetched from, and sourceRevision. |
| `--private-release <release-id>` | For workspace, with --source: the approved private release whose signed plan and acquired checkout give the record and the source, instead of --record. |
| `--source <name>` | For workspace, with --private-release: the product source it opens. |
| `--store <path>` | For job, workspace and prune: the release store path on the node. |
| `--timeout <seconds>` | For job: the deadline of the Job, in seconds. (default: "3600") |
| `--image-pull-policy <policy>` | For job: Always, IfNotPresent or Never. (default: "IfNotPresent") |
| `--dry-run` | For job: print the Job manifest and run nothing. |
| `-h, --help` | display help for command |

---

## underpost deployment

The deployment descriptors of every environment and the release groups of production deployments, in the lifecycle store. No operation writes to GitHub.

**Usage:** `underpost deployment [options] <operation> <subject>`

### Arguments

| Argument | Description |
| --- | --- |
| `operation` | plan: create the descriptor of a deployment and print its id (immutable in production, ephemeral elsewhere); build: build its image from a staged context of exact commits, with its SBOM and provenance, and put it on its nodes; record: record a state and what it produced; configure: create the immutable ConfigMaps and Secrets of an immutable deployment, or record the image and start of an ephemeral one; verify: compare the pods with the descriptor; recover: close a deployment whose run stopped, printing its rollback inputs; check-pod: inside a production pod, check its mount, Secret, image and credentials before it starts; show: print a descriptor; rollback-target: print the newest verified deployment; group-plan, group-step, group-check, group-restore-point, group-show, group-recover: the release group of one coordinated release; prune-plan: the read-only retention plan of the immutable objects of a workload; prune-apply: delete the eligible objects of a reviewed plan. |
| `subject` | The deploy id (plan, show, record, recover, rollback-target, group-plan, group-show, group-recover, prune-*), the deployment id (build, record, configure, verify, recover, show), the release group id (group-*), or the configuration mount (check-pod). |

### Options

| Option | Description |
| --- | --- |
| `--env <env>` | For plan, show, record, recover, rollback-target and the group operations: the environment. (default: "production") |
| `--channel <channel>` | For plan: the source channel, public or private. (default: "private") |
| `--instances <list>` | For plan: the instances the deployment carries, comma-separated. |
| `--nodes <list>` | For plan: the workload nodes, comma-separated; the workload nodes of --release, else those of the placement, by default. |
| `--replicas <n>` | For plan: the replicas its rollout resolved; a later rollout of it keeps the count. |
| `--state <state>` | For record and verify: the state the deployment moves to. For group-recover: the final state that closes a stopped group by hand; it needs --error. |
| `--image <reference>` | For record: the image reference with its digest, <name>@sha256:<hex>. |
| `--node-digests <list>` | For record: the digest each workload node holds, <node>=sha256:<hex>,... |
| `--bundle <reference>` | For record: the client bundle reference the pods of a development deployment restore. |
| `--content-release <id>` | For record: the content release the deployment promotes. |
| `--colour <colour>` | For record and verify: the candidate colour. |
| `--previous-colour <colour>` | For record: the colour that served before the deployment. |
| `--previous-content-release <id>` | For record: the content release that served before the promotion started; a recovery restores it. |
| `--error <message>` | For record and group-recover --state: the reason of the state, stored redacted. |
| `--intent <kind>` | For record: the side effect about to start, distribute or configure; its completing state records its result. |
| `--except <deployment-id>` | For rollback-target: a deployment that is not its own target. |
| `--field <path>` | For show and group-show: print one value, e.g. sources.workload.commit. |
| `--instance <family>` | For plan, and for show, record and recover of a deploy id: the instance family of the deployment, e.g. mmo-server. |
| `--group <group-id>` | For plan: the release group the deployment belongs to. |
| `--release <release-id>` | For plan and group-plan: the signed private release it deploys; its sources and images come from the manifest. |
| `--ssh-key-path <path>` | For build: replaces the registered SSH key of each workload node. |
| `--engine-first` | For group-plan: no colour of the deploy id serves, so the engine rolls out before its content candidate. |
| `--operation <id>` | For group-plan with --release: the supervised deploy operation the group belongs to. |
| `--skip-content-release` | For group-plan: the runtime keeps the content release that serves, with its live changes; the group has no content step. |
| `--step <step>` | For group-step: the release step, e.g. engine.built. |
| `--begin` | For group-step: record the intent of the step before its side effect. |
| `--done` | For group-step: record that the step ended. |
| `--failed` | For group-step: record that the step failed; --error says why. |
| `--result <list>` | For group-step: the result of the step, key=value,...; names and digests only. |
| `--retention-days <days>` | For prune-plan and prune-apply: the retention period; nothing is eligible without it. |
| `--plan <digest>` | For prune-apply: the digest of the reviewed retention plan. |
| `--reference <backup>` | For group-restore-point: the backup that restores the data of the release. |
| `--verified-by <operator>` | For group-restore-point: the operator who verified the restore point. |
| `--dry-run` | For configure: resolve and check, create nothing. For verify: report, record nothing. |
| `-h, --help` | display help for command |

---

## underpost private-release

A private production release: signed plan, private source acquisition, pinned public dependency reads, local build, private transfer and evidence. It never reads a public source repository, pushes, dispatches a workflow or publishes a package or image.

**Usage:** `underpost private-release [options] <operation> [subject]`

### Arguments

| Argument | Description |
| --- | --- |
| `operation` | plan: pin every source of a production release from private repositories (unsigned); approve: sign the plan; bundle: write a signed Git bundle of its control-plane source; acquire: read its sources and make its product checkouts on the control host; prepare-context: install the packages of the product commands its deploy runs on the control host, each context in its own sandbox and directory (nothing when the plan needs none); dependencies: resolve its public dependencies and base images through the egress proxy on the build node of the plan (public reads: approve it apart); build: build every image on that build node, then check each archive and sign the manifest here; transfer: send each image to the image-import action of each node of the plan; verify: check signatures, control host, execution contexts and transfers; host-operation: run one product command of the plan in its execution context, for the deploy; deploy: run the release group of the workload on the control node; show: print the release; status: print its stages, operations and release groups, and what resume does next (reads only); follow: print the log of an operation until it ends (reads only); resume: from the workstation, follow an open operation or send the stages the release still needs, never a deploy; cancel: stop an open operation; recover: close its stopped release group; publish-control-plane: publish one reviewed engine commit to a named branch of engine-control-private; the commit need not be in the public engine; builders: rank the build node candidates of a deployment and say what keeps each from building; prune: remove the archives, source packs, checkouts and context trees of the releases of a deployment that no active, rollback or incoming release needs, and the builder layer cache, on this host (the signed records stay); builder-check: print the build node report of this host and fail when it cannot build; builder-setup: install the pinned tools of the build stage on this host (each fleet sync runs it on a node that holds private-release-build); deployer-evidence: print the staging audit policy, or with --audit the deployer Role, admission policy and checks that the staging audit log proves. |
| `subject` | The deploy id (plan, builders and prune) or the release id (every other operation). |

### Options

| Option | Description |
| --- | --- |
| `--workload-node <nodes>` | For plan: the nodes that run the pods, comma-separated; every workload node of the production placement by default. The plan keeps them: the images, the pods and the volumes of the release go there. The nodes of the release Jobs take the images too, when the release group runs any. |
| `--instances <list>` | For plan: the instance families the release builds; every family by default. |
| `--commit <list>` | For plan: an exact commit per source, <source>=<sha>,...; the head of its branch otherwise. |
| `--branch <branch>` | For plan and publish-control-plane: the branch channel of the private engine sources (control plane, shared configuration, workload source and configuration) instead of main. The plan reads products at the commits of the deployment lock. |
| `--profile <profile>` | For plan: connected (default: dependencies read through the egress proxy) or offline (no network at build). |
| `--build-node <node>` | For plan: auto (the eligible node with the most free memory) or the id of an eligible node. The plan keeps it: dependencies and build run there, and this coordinator checks and signs what it returns. |
| `--json` | For builders, prune and status: print one JSON document. For follow: one JSON line per log chunk with its byte offset, then the result. |
| `--operation <id>` | For follow: the operation, the newest by default. For cancel: the operation to stop. |
| `--from <offset>` | For follow: the byte offset of the log to start from, 0 by default. |
| `--active-only` | For prune: keep the active releases alone; a rollback must build or transfer again. |
| `--field <path>` | For show: print one value, e.g. checkouts. For builders: print the named fields, e.g. node,eligibility. With --node, for plan, show and approve: print one value of the plan alone on stdout, e.g. releaseId or digest; the progress goes to stderr. |
| `--audit <file>` | For deployer-evidence: the JSON-lines audit log of the staging deploy and recover. |
| `--namespace <namespace>` | For deployer-evidence: the deployment namespace of the deployer. |
| `--allow-service-accounts <list>` | For deployer-evidence: the ServiceAccounts a release pod may run as, comma-separated. |
| `--allow-secrets <list>` | For deployer-evidence: the Secrets a release pod may mount, comma-separated. |
| `--credential <id>` | For approve, bundle and build: the linked identity credential that signs, when several are linked. |
| `--node <node>` | Sends the stage to the private-release runner of this control node, as the root-workstation authority: plan, show, approve, acquire, prepare-context, dependencies, build, transfer and verify. plan needs --branch and --build-node; every other stage needs --deploy-id; approve signs the plan here; each stage after approve needs --expect-plan. deploy and cancel go to root of the control node instead; status and follow need --deploy-id only; resume needs --deploy-id and --expect-plan. Ctrl-C ends the output here, never an operation the node accepted. |
| `--restore-point <reference>` | For deploy: the verified backup the release group records. Only a group with a step that cannot be undone needs one. No deploy restores it. |
| `--restore-point-verified-by <operator>` | For deploy: the operator who verified the restore point. |
| `--replicas <n>` | For deploy: the pods of each component; --init and --recover need it. |
| `--init` | For deploy: start the first deployment of a target that has none. |
| `--recover` | For deploy: start from a stopped or inconsistent target. |
| `--discard-live-changes <release>` | For deploy: the active content release whose live changes stop serving, or active for the one the engine serves. Without it, live changes stop the deploy. Needs --discard-reason. |
| `--discard-reason <text>` | For deploy: why the live changes stop serving, in one plain line. |
| `--skip-content-release` | For deploy: keep the content release that serves, with its live changes: no content candidate and no promotion. |
| `--debug` | For deploy: print every line of each step, here and in the log of the control node. |
| `--host-operation <name>` | For host-operation: the operation of the plan, e.g. validate-domains. |
| `--deploy-id <deploy-id>` | With --node: the deployment of the release. |
| `--expect-plan <digest>` | The plan digest the authority approved: a stage refuses another plan. |
| `--plan-document` | For show: print the exact plan document between markers. |
| `--signature <file>` | For approve: a signature of the plan made on a workstation; - reads stdin. |
| `--bundle <file>` | For acquire: a signed bundle of the control-plane source, instead of its remote. |
| `--out <file>` | For bundle: the bundle file to write. |
| `--dry-run` | For publish-control-plane: stage, scan and print the receipt; push nothing. For prune: measure, remove nothing. |
| `--expect-head <commit>` | For publish-control-plane: the remote head of the reviewed dry run, or empty. |
| `--source-commit <commit>` | For publish-control-plane: the engine commit of the reviewed dry run; HEAD must be it. A publication needs it. |
| `--receipt <file>` | For publish-control-plane: write the receipt to this new file and sign it with the master key. |
| `--master-key <file>` | For publish-control-plane with --receipt: the master key; the linked one otherwise. |
| `-h, --help` | display help for command |

---

## underpost auth

Authentication and authorization: one signed policy (engine-private/deploy/conf.identity.json) with one root-workstation authority and the account bindings of every other actor: (node, Unix account, one ssh-login key) -> grants (role + scope) -> operations. Every command is decided before its action runs. OpenSSH and sudoers take the bindings of each node (reconcile, which wireguard --sync runs on every node); Kubernetes, GitHub and MAAS keep their own authorization.

**Usage:** `underpost auth [options] [command]`

### Options

| Option | Description |
| --- | --- |
| `-h, --help` | display help for command |

### Commands

| Command | Description |
| --- | --- |
| `bootstrap [options]` | Creates the trust root once, as root on the root workstation: the policy with its one authority, the trust anchor, the master key link and the applied state. A second authority is refused. |
| `login [options] [profile]` | Logs in the binding of this Unix account on this node: the login key signs a short-lived session. A revoked key, a changed binding or a new policy revision ends it. |
| `profiles` | Lists the auth profiles of this user and the selected one. |
| `use <profile>` | Selects an auth profile of this user. |
| `logout [profile]` | Ends a session of this user. |
| `whoami` | Prints the actor of this process: principal, node, Unix account, key, grants and policy revision. |
| `status` | Prints the auth state of this host: policy, authority, trust anchor, bindings of each node and links. |
| `doctor` | Checks the auth state of this host and prints the access that bypasses the policy. |
| `check [options] <operation>` | Prints the decision of one operation for this actor and one target. Records nothing. |
| `guard [options] <cli> [argv...]` | Decides one command line of a product CLI before it runs: its catalog names the operation. Records the decision; a denial exits non-zero. |
| `link [options] <credential>` | Links a credential of the policy to a local key of this user: a signing key, or a service login key. |
| `users` | The principals and their account bindings. |
| `accounts` | The Unix accounts of a node: the ones of the principals, the console accounts and the retired ones. |
| `roles` | The roles and the operations each grants. |
| `operations` | The operation catalog of the CLI. |
| `reconcile [options]` | Applies the verified policy on this host, as root: the applied state and the trust anchor, then the account, authorized_keys block and sudoers file of each binding of this node. Unknown keys and sudoers rules are reported, never removed; a node that holds one is not converged. wireguard --sync runs it on every node. |
| `trust` | The authority keys this host trusts (root only). |
| `confirm [options] <request>` | Signs one destructive invocation of one actor on one node with the master key: it expires and runs once. |
| `clusters` | The clusters whose ServiceAccount tokens identify workloads. |
| `workloads` | The workloads: a ServiceAccount of a pinned cluster and the exact operations it runs. |
| `authority` | Rotates the master key of the root-workstation authority. |
| `help [command]` | display help for command |

---

## underpost auth bootstrap

Creates the trust root once, as root on the root workstation: the policy with its one authority, the trust anchor, the master key link and the applied state. A second authority is refused.

**Usage:** `underpost auth bootstrap [options]`

### Options

| Option | Description |
| --- | --- |
| `--master-node <node-id>` | The node document of the root workstation, this machine. |
| `--master-user <user>` | The Unix account of the authority: root. (default: "root") |
| `--master-key <file>` | The master SSH key: a private key, or its .pub with the key in the SSH agent. |
| `--confirm-fingerprint <SHA256:...>` | The fingerprint of the master key, read out of band. |
| `--dry-run` | Prints the checks and the fingerprint to confirm, writes nothing. |
| `-h, --help` | display help for command |

---

## underpost auth login

Logs in the binding of this Unix account on this node: the login key signs a short-lived session. A revoked key, a changed binding or a new policy revision ends it.

**Usage:** `underpost auth login [options] [profile]`

### Arguments

| Argument | Description |
| --- | --- |
| `profile` | The profile name. (default: "default") |

### Options

| Option | Description |
| --- | --- |
| `--key <file>` | The login key of the binding: a private key, or its .pub with the key in the SSH agent. |
| `--ttl <duration>` | The session lifetime: <n>m, <n>h or <n>d (8h for a human, 1h for a service). |
| `-h, --help` | display help for command |

---

## underpost auth profiles

Lists the auth profiles of this user and the selected one.

**Usage:** `underpost auth profiles [options]`

### Options

| Option | Description |
| --- | --- |
| `-h, --help` | display help for command |

---

## underpost auth use

Selects an auth profile of this user.

**Usage:** `underpost auth use [options] <profile>`

### Arguments

| Argument | Description |
| --- | --- |
| `profile` | The profile to select. |

### Options

| Option | Description |
| --- | --- |
| `-h, --help` | display help for command |

---

## underpost auth logout

Ends a session of this user.

**Usage:** `underpost auth logout [options] [profile]`

### Arguments

| Argument | Description |
| --- | --- |
| `profile` | The profile; the selected one by default. |

### Options

| Option | Description |
| --- | --- |
| `-h, --help` | display help for command |

---

## underpost auth whoami

Prints the actor of this process: principal, node, Unix account, key, grants and policy revision.

**Usage:** `underpost auth whoami [options]`

### Options

| Option | Description |
| --- | --- |
| `-h, --help` | display help for command |

---

## underpost auth status

Prints the auth state of this host: policy, authority, trust anchor, bindings of each node and links.

**Usage:** `underpost auth status [options]`

### Options

| Option | Description |
| --- | --- |
| `-h, --help` | display help for command |

---

## underpost auth doctor

Checks the auth state of this host and prints the access that bypasses the policy.

**Usage:** `underpost auth doctor [options]`

### Options

| Option | Description |
| --- | --- |
| `-h, --help` | display help for command |

---

## underpost auth check

Prints the decision of one operation for this actor and one target. Records nothing.

**Usage:** `underpost auth check [options] <operation>`

### Arguments

| Argument | Description |
| --- | --- |
| `operation` | An operation id (auth operations list). |

### Options

| Option | Description |
| --- | --- |
| `--scope <dimension=values>` | The target: deployIds, environments, instanceIds or nodeIds with comma-separated values. Repeat for each dimension. |
| `-h, --help` | display help for command |

---

## underpost auth guard

Decides one command line of a product CLI before it runs: its catalog names the operation. Records the decision; a denial exits non-zero.

**Usage:** `underpost auth guard [options] <cli> [argv...]`

### Arguments

| Argument | Description |
| --- | --- |
| `cli` | The command of a product CLI: a key of the packageBin of its catalog. |
| `argv` | The command line of the product CLI, after --. |

### Options

| Option | Description |
| --- | --- |
| `--deploy-id <deploy-id>` | The deployment the command acts on: the target of the decision. |
| `--env <env>` | The environment the command acts on. |
| `-h, --help` | display help for command |

---

## underpost auth link

Links a credential of the policy to a local key of this user: a signing key, or a service login key.

**Usage:** `underpost auth link [options] <credential>`

### Arguments

| Argument | Description |
| --- | --- |
| `credential` | A credential id of the policy. |

### Options

| Option | Description |
| --- | --- |
| `--key <file>` | A .pub file (through the SSH agent) or the private key file. |
| `--dry-run` | Checks the key, writes nothing. |
| `-h, --help` | display help for command |

---

## underpost auth users

The principals and their account bindings.

**Usage:** `underpost auth users [options] [command]`

### Options

| Option | Description |
| --- | --- |
| `-h, --help` | display help for command |

### Commands

| Command | Description |
| --- | --- |
| `list` | Lists the principals with their keys and bindings. |
| `show <principal>` | Shows one principal and the SSH accounts reconcile writes for it. |
| `add [options] <principal>` | Adds a principal, its keys and one account binding with its login key and one scoped grant, in one signed revision. |
| `grant [options] <principal>` | Gives an account binding one more scoped grant, more scope values of a grant or another privilege. |
| `revoke [options] [id]` | Revokes a principal, a credential, a binding (--node --user), one grant of a binding or the values of a scope. A revoked key never returns. |
| `rotate-key [options] <principal>` | Replaces the login key of a binding in one revision; the old key is revoked when no binding uses it. |
| `help [command]` | display help for command |

---

## underpost auth accounts

The Unix accounts of a node: the ones of the principals, the console accounts and the retired ones.

**Usage:** `underpost auth accounts [options] [command]`

### Options

| Option | Description |
| --- | --- |
| `-h, --help` | display help for command |

### Commands

| Command | Description |
| --- | --- |
| `list [options]` | Lists the Unix accounts of this node and how each one differs from the policy. For the fleet: wireguard --cmd "auth accounts list". |
| `add [options] <user>` | Declares an account for a login at the machine, with no privilege and no SSH, in one signed revision. The next wireguard --sync of the node makes it. For a login with a key: auth users add. |
| `retire [options] <user>` | Declares an account that has to go, in one signed revision. The next wireguard --sync of the node removes it. Its home stays, owned by root. |
| `password [options]` | Gives the console accounts and the administrators of this node their passwords, as root. |
| `help [command]` | display help for command |

---

## underpost auth roles

The roles and the operations each grants.

**Usage:** `underpost auth roles [options] [command]`

### Options

| Option | Description |
| --- | --- |
| `-h, --help` | display help for command |

### Commands

| Command | Description |
| --- | --- |
| `list` | Lists the roles, the credential purposes and the privileges. |
| `show <role>` | Lists the operations a role grants. |
| `help [command]` | display help for command |

---

## underpost auth operations

The operation catalog of the CLI.

**Usage:** `underpost auth operations [options] [command]`

### Options

| Option | Description |
| --- | --- |
| `-h, --help` | display help for command |

### Commands

| Command | Description |
| --- | --- |
| `list` | Prints every operation: class, effect, provider, risk, scopes, capabilities, roles and routes. |
| `map <domain>` | Prints the operations of one domain. |
| `help [command]` | display help for command |

---

## underpost auth reconcile

Applies the verified policy on this host, as root: the applied state and the trust anchor, then the account, authorized_keys block and sudoers file of each binding of this node. Unknown keys and sudoers rules are reported, never removed; a node that holds one is not converged. wireguard --sync runs it on every node.

**Usage:** `underpost auth reconcile [options]`

### Options

| Option | Description |
| --- | --- |
| `--dry-run` | Prints each change, writes nothing. |
| `-h, --help` | display help for command |

---

## underpost auth trust

The authority keys this host trusts (root only).

**Usage:** `underpost auth trust [options] [command]`

### Options

| Option | Description |
| --- | --- |
| `-h, --help` | display help for command |

### Commands

| Command | Description |
| --- | --- |
| `install [options]` | Adds the authority key to the trust anchor of this host. |
| `remove [options]` | Removes an authority key from the trust anchor of this host; the last key stays. |
| `help [command]` | display help for command |

---

## underpost auth confirm

**Usage:** `underpost auth confirm [options] <request>`

### Arguments

| Argument | Description |
| --- | --- |
| `request` | The confirmation request a node wrote when it refused a destructive operation. |

### Options

| Option | Description |
| --- | --- |
| `--ttl <duration>` | How long the confirmation lives: <number>m, at most 30m (default 10m). |
| `--master-key <file>` | The master key that signs, instead of the linked one. |
| `-h, --help` | display help for command |

---

## underpost auth clusters

The clusters whose ServiceAccount tokens identify workloads.

**Usage:** `underpost auth clusters [options] [command]`

### Options

| Option | Description |
| --- | --- |
| `-h, --help` | display help for command |

### Commands

| Command | Description |
| --- | --- |
| `pin [options] <cluster>` | Pins the issuer and the signing keys of a cluster in one signed revision, with the JWKS digest and capture time. A key the JWKS no longer lists stays until the last token it signed expires. |
| `help [command]` | display help for command |

---

## underpost auth workloads

The workloads: a ServiceAccount of a pinned cluster and the exact operations it runs.

**Usage:** `underpost auth workloads [options] [command]`

### Options

| Option | Description |
| --- | --- |
| `-h, --help` | display help for command |

### Commands

| Command | Description |
| --- | --- |
| `add [options] <workload>` | Registers a workload in one signed revision. |
| `revoke [options] <workload>` | Revokes a workload in one signed revision: its token identifies no workload after it. |
| `help [command]` | display help for command |

---

## underpost auth authority

Rotates the master key of the root-workstation authority.

**Usage:** `underpost auth authority [options] [command]`

### Options

| Option | Description |
| --- | --- |
| `-h, --help` | display help for command |

### Commands

| Command | Description |
| --- | --- |
| `stage [options]` | The current master key signs a revision that names its successor; every host that applies it trusts both. |
| `commit [options]` | The successor signs a revision in which it is the authority key; the old key is retired for good. |
| `help [command]` | display help for command |

---
