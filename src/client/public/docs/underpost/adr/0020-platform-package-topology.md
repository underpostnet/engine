# ADR 0020 — Platform package topology

## Status

Accepted as the working baseline on 2026-12-01; the Phase 0B answers of 2026-12-02 close its open decisions. [ADR 0023](0023-product-boundary-and-package-identities.md)
supersedes its package names and repositories.
Every gated operation stays open until its own approval: token revocation, permission repair, credential
rotation, production manifests, repository creation and rulesets, publication, renames and deprecations, and
deployment. It extends [ADR 0019](0019-cli-execution-context-and-core-boundary.md) and
supersedes part of it (see Supersession). The package names and repositories of this record are superseded by
[ADR 0023](0023-product-boundary-and-package-identities.md): `@underpostnet/runtime` and `@underpostnet/pwa-builder`, in
`underpostnet/underpost`.

## Context

- **One artifact, three names.** `underpost`, `@underpostnet/underpost` and `@underpost/underpost` are the
  same package at version 4.5.0: 62 dependencies, 798 files, 12.0 MB unpacked, with SLSA provenance.
  `underpostnet/pwa-microservices-template`, `underpostnet/pwa-microservices-template-ghpkg` and the
  organization mirror `underpost/pwa-microservices-template-ghpkg` publish them. `underpost-engine`, the name
  of the engine manifest, is not published. `@underpost/pwa-builder` is free.
- **The release chain.** A merged change on `underpostnet/engine` runs `npmpkg.ci.yml`. It rebuilds the
  template repository with a copy (`npm run build:template`), pushes it, and dispatches the `engine-*` CI. A
  `v*` tag on the template runs `publish.ci.yml`, which publishes `underpost`. `ghpkg.ci.yml` renames the
  package to `@underpostnet/underpost`, pushes the `-ghpkg` repository and dispatches `mirror-to-org.yml`. The
  copy records no source commit.
- **Four products in one package.** The published package is the infrastructure CLI, the client build, the
  application runtime and the application template:
  - The `express`, `lampp` and `wp` images and the root `Dockerfile` run `npm install -g underpost`, then
    `underpost start`.
  - The Cyberia images install `underpost-cli.tgz`, the `npm pack` of the engine checkout: 3,319 files and
    147 MB unpacked, tests and graph output included.
  - `underpost new` copies the global installation as the template of a new project; `underpost install`
    copies its `node_modules`.
- **The install graph (2026-12-01).** The 62 dependencies resolved to 603 packages; after the removals of
  2026-12-01, 59 resolve to 594.
- **Product manifests (2026-12-01).** A generated product manifest was the whole engine dependency set plus the
  `packageDependencies` of its catalog. `engine-lampp` carried every engine dependency although its hosts run PHP
  only. Its MariaDB is reached by the `mysql` and `mariadb-dump` binaries, never by a Node driver.
- **The storage (2026-12-01).** `.underpost/` held engineering documents and also the fallback host store
  (`.env`), the fallback state store (`.state`), development TLS keys (`ssl/`), the change-set journal and logs.

## Decisions

1. **Four products, one source.** `underpostnet/engine` stays the canonical source. Each product has one
   authoritative location and its own version:
   - **Infrastructure Core** (`underpost`): `packages/underpost-cli/`.
   - **PWA Builder** (`@underpost/pwa-builder`): `packages/pwa-builder/`.
   - **Product runtimes**: a family, not one shared package. Each product owns its runtime code, the
     dependencies that runtime imports and its deployment configuration: `engine-lampp` with `dd-lampp` (LAMP,
     WordPress, MariaDB), the Cyberia repositories with `dd-cyberia` (with `sharp` and the asset pipeline). A
     containerized runtime ships as a versioned OCI image with pinned base images, addressed by digest; the image
     starts its own entry point, never `underpost start` from a global Core. An npm artifact exists only for a
     runtime component reused outside its image.
   - **Application template**: a versioned archive with a digest, from `underpostnet/pwa-microservices-template`
     until a replacement is approved. `underpost new` unpacks a pinned version into an empty directory and records
     it and its Builder version; it never copies the global installation. `underpost install` leaves for `npm ci`
     against the manifest of the application. The template never publishes or renames Core.

   Core orchestrates a workload through infrastructure interfaces (workload identity, backup and restore jobs,
   storage, readiness, a provider adapter with its version) and imports no application driver. Removing a driver
   from Core removes no MariaDB or MongoDB operation.

   A product runtime depends on the runtime foundation, never on the CLI. The foundation is a third package,
   `@underpost/runtime` (`packages/underpost-runtime/`), with its own version, lockfile, tests and projection
   (`underpostnet/underpost-runtime`). Its subpaths are `logging`, `process`, `config`, `http`, `launcher`, `catalog`,
   `status`, `state`, `storage`, `git` and `mongodb`; no other path is exported. Core and each product runtime depend
   on it; it depends on no other Underpost package, takes every root explicitly and grants no host-admin operation:
   `sudo` elevation, shell strings and host file operations stay in Core, which installs its execution policy into the
   runtime command runner. Reviewed on 2026-12-03:
   - `process` runs an argument vector, never a shell string, with an optional directory, environment, timeout and
     abort signal, and a bound on its output (`MAX_OUTPUT_BYTES`, or `maxOutputBytes`).
   - `git` takes its credential from an explicit token, else `GITHUB_TOKEN` or `GH_TOKEN`, and sends it only to an
     HTTPS GitHub host, as a header of one command; a remote URL loses its credential. The operations only Core calls
     (pull, fetch, default branch, first parent) stay beside the product ones: one implementation scopes the credential.
   - `mongodb` is how a client reaches the replica set: the service and StatefulSet names, the port, the replica set,
     the authentication database and the member hosts. Core provisions to it, and the Express data layer and the
     Cyberia CLI connect by it. It holds no credential, loads no driver and provisions nothing: the storage class,
     the data root and the database name rule are in Core (`mongo-bootstrap.js`). The Builder does not depend on it. The ownership map of the 17 shared modules is in the
     private engineering context (`engineering/inventory/runtime-foundation-ownership.json`).

   The platform owns the `express` runtime; a product catalog declares its own (`runtimes`), and the launcher checks
   the id, keeps the module inside the product directory, refuses a runtime of another product and checks
   `createApp`. Implemented for `dd-lampp`: its runtime lives in `src/projects/lampp/runtime/`, starts from its own
   entry point, and its graph holds its own modules only (`lampp:contract`); its image installs
   `@underpost/runtime` from the lockfile. The `express` runtime and Cyberia still reach the CLI.

   `underpost` is the only canonical Core package. `@underpostnet/underpost` and `@underpost/underpost` are
   compatibility identities: first-party consumers move to `underpost`, the published versions stay available,
   and both names are deprecated with a pointer to `underpost` after a release approval. No forwarding package
   exists unless a real consumer needs one.

2. **`.underpost/` holds engineering documents only.** Allowed: `prd/`, `engineering/` (plans, reviews, test
   reports, sanitized incident reports), `github/`, and the metadata that organizes them. Never: env files,
   secrets, keys, certificates, state, locks, caches, logs, journals, extension code or extension locks, or an
   audit with per-path or ACL detail. Canonical shared documents live in the documentation tree; one document has
   one owner. Implemented: no code reads or writes operational data in `.underpost/`. `underpost permissions
audit` reports a private file there that another user can read.
3. **Distribution repositories are projections.** After the engine CI passes on a commit, an export job
   projects each changed package with `git subtree split` into its repository: `underpostnet/underpost`,
   `underpostnet/underpost-runtime` and `underpostnet/pwa-builder`. A package imports only its own files, Node built-ins and its declared
   dependencies. The projection carries its own lockfile and passes `npm ci`, its tests, a packed dry run and a
   clean-room install without the engine. Its tarball has an allowlist. No root `pwa-builder/` source tree exists
   beside `packages/pwa-builder/`. Each export commits
   `export.json`: the source repository and commit, the package path, the run id and URL, the export tool
   version, the package version, the SHA-256 of the lockfile and the digest of the tarball. A ruleset refuses
   direct pushes. An organization mirror follows its projection one way and publishes nothing.
4. **One release authority per package.** The projection publishes its package after its own CI passes, on an
   explicit version tag, with npm trusted publishing and provenance verified after publication. The template
   repository stops publishing the CLI. A release manifest records the source commit, the Core, Builder,
   runtime and template versions, the build artifact schema and the export run. A failure blocks every later
   step; no mixed version set is published. Publishing moves from the long-lived `NPM_TOKEN` to npm trusted
   publishing (OIDC, `id-token: write` on the publishing job only) after a non-production validation.

   A publication never starts a deployment. A deployment is its own request and names the product
   configuration, the source commit, the image or artifact digest, the release manifest, the environment, the
   actor and approval, and the rollback target; production jobs use GitHub Environments with required reviewers
   where the plan allows them.

5. **Core dependencies follow one rule.** A package is a mandatory Core dependency only when the kernel needs
   it, a default infrastructure command needs it, or several Core domains share it and no built-in replaces it.
   A package that one specialized command needs goes into an optional provider grouped by domain, or becomes a
   declared system-tool prerequisite. `underpost package --dependency-inventory` prints the evidence. The
   proposal:

   | Owner                                  | Dependencies                                                                                                               | Resolved packages |
   | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ----------------- |
   | Core (`underpost`)                     | 10: `commander`, `fs-extra`, `dotenv`, `shelljs`, `winston`, `colors`, `json-colorizer`, `js-yaml`, `axios`, `ignore-walk` | 105               |
   | PWA Builder (`@underpost/pwa-builder`) | 13: `esbuild`, `favicons` (with `sharp`), `html-minifier-terser`, `sitemap`, `marked`, `jszip`, the 7 `workbox-*`          | —                 |
   | Data services provider                 | `mongoose`: `db`, `metadata`, backups and restores                                                                         | —                 |
   | Object storage provider                | `cloudinary`, `jszip`: the Cloudinary driver; the `file:` driver stays in Core                                             | —                 |
   | Notifications provider                 | `nodemailer`: event mail                                                                                                   | —                 |
   | Core system tools                      | `unzip` replaces `jszip` for `baremetal` firmware; `wl-copy`, `xclip` or `pbcopy` replace `clipboardy`                     | —                 |
   | Product runtimes and template          | 32: `express` and its middleware, `socket.io`, `validator`, `iovalkey`, `@grpc/*`, the browser libraries, …                | —                 |

   `morgan`, `split-file` and the `mariadb` driver were removed on 2026-12-01: nothing loads them in the engine,
   in the LAMP workload or in the Cyberia repositories.

   Every Core subpath imports with no provider installed. A feature loads its provider through
   `@underpostnet/runtime/provider`, which reads the ranges of the `peerDependencies` of the package that asks. It takes
   the package from the installation of the CLI, else from the global npm root, and checks the range in both. Without
   it, the command stops with `ERR_UNDERPOST_PROVIDER`: the feature, every missing package with its
   range, the installed version if one is out of range, and the `npm install -g` command. It installs nothing. After
   that command, the same operation runs, also for a CLI installed as a project dependency (2026-12-29).

6. **The builder is an extension and a tool.** `@underpost/pwa-builder` has a programmatic API, a
   `pwa-builder` binary that works without Core, and an extension entry that adds `underpost pwa build`,
   `pwa static` and `pwa bundle`. The runtime consumes a versioned build artifact (schema version, project,
   source commit, build id, Builder version, environment, file manifest with hashes, route and view metadata,
   asset paths, service worker metadata) and imports no build module. `client`, `static` and the bundle runners
   stay as adapters: without the extension they name the package and the install command, and install nothing.

   The Builder imports no host module. `@underpost/pwa-builder/host` holds its port: ten named capabilities, each
   with the members of its contract (`CAPABILITIES`), and the capabilities each operation needs (`OPERATIONS`). A
   host installs whole capabilities (`installBuilderHost`), and the Builder reads each one at call time. Standalone,
   it has `identity`, `logging`, `locks` (none) and `project` (the configuration directory of the application); an
   operation that needs another one refuses before it starts, with its name. A basic build needs no Git, object
   store, release id, host lock or deployment service. The Builder conforms to the application it builds:
   `loadApplicationContract(root)` loads the build manifest contract, the naming helpers, the API path and the
   view routes from that application, and refuses a build manifest schema it does not write. In the engine,
   `packages/underpost-cli/src/server/build/pwa-builder.js` installs the CLI capabilities, loads the contract from the CLI root, and is the
   only module of Core that imports the Builder. The Builder owns static generation and its preview
   (`@underpost/pwa-builder/static`); `underpost static` is its adapter. `underpost pwa build|static|bundle` runs
   the Builder with the CLI capabilities, through the `client`, `static` and bundle adapters.

7. **The extension contract and its trust boundary.**
   - **Manifest.** The `underpost` field of the extension `package.json` names `extensionApi` (an integer),
     its entry module and its command names; a JSON Schema validates it. `peerDependencies.underpost` names the
     Core range. Core checks both, apart.
   - **Installation.** `underpost extension install|list|update|remove` asks for approval, installs into a
     staging directory under `extensionRoot`, verifies the integrity and the provenance when the registry has
     one, runs no lifecycle script unless approved, then renames into place. A failed update keeps the
     previous version. An audit log records each change. A system install takes only an allowlisted publisher.
   - **Two records.** The installation registry of a machine says what is installed. The extension lock of a
     workspace, versioned with it, says which exact version, source, integrity, API level, Core range and Node
     range a build expects. Neither lives in `.underpost/`.
   - **Loading.** Core reads the manifests at startup and runs no extension code. It imports an entry only when
     its command runs, after the checks. An extension cannot replace a Core command or a command of another
     extension. A missing, incompatible or damaged extension prints a diagnostic and never stops Core; the
     loader reports the path, version, API level, compatibility and integrity.
   - **Trust.** An extension is Node.js code in the Core process, with the privileges of that process. The
     frozen API object and the integrity hash are not a sandbox; installing an extension grants it code
     execution. An untrusted extension needs a separate process and operating-system isolation.
8. **Paths resolve from an immutable context, not from the working directory.** Every path resolves from
   `cliRoot`, `callerCwd`, `workspaceRoot`, `hostConfigRoot`, `userConfigRoot`, `stateRoot`, `cacheRoot`,
   `logRoot` or `extensionRoot`; every child process gets `cwd`. A ratchet audit counts the paths that resolve
   from the working directory and the changes of it; the kernel stops changing the working directory when the
   count reaches zero. A versioned workspace manifest becomes the workspace marker, with the current markers
   kept during the migration.

   Core reads a workspace through one contract. `packages/underpost-cli/src/server/runtime/workspace-contract.js` names the
   workspace modules Core reads: the configuration (`underpost.config.js`, `underpost.cluster.config.js`), the
   Underpost catalog, the documentation anchors, the data services provider (`src/db/`, the file references) and the
   notifications provider (`src/mailer/`). Core imports none of them statically; an operation loads one when it
   needs it, from the root it names, else the working directory, else the workspace that holds the CLI. A workspace
   without it refuses that operation, with its name. `underpost package --boundary` lists the forbidden imports (a
   file outside the sources, a private subpath of a workspace package), the allowed public imports by package, and
   the modules that compute an import.

9. **Storage roots.**

   | Domain             | System scope                           | User scope                            |
   | ------------------ | -------------------------------------- | ------------------------------------- |
   | Host configuration | `/etc/underpost/`                      | —                                     |
   | User configuration | —                                      | `$XDG_CONFIG_HOME/underpost/`         |
   | State              | `/var/lib/underpost/`                  | `$XDG_STATE_HOME/underpost/`          |
   | Logs               | `/var/log/underpost/` or journald      | `$XDG_STATE_HOME/underpost/logs/`     |
   | Cache              | `/var/cache/underpost/`                | `$XDG_CACHE_HOME/underpost/`          |
   | Extensions         | `/usr/local/lib/underpost/extensions/` | `$XDG_DATA_HOME/underpost/extensions` |
   | Development TLS    | none                                   | `$XDG_DATA_HOME/underpost/tls/`       |

   Production TLS keys stay in their secret and certificate lifecycle; the development TLS root holds local
   material only, with owner-only keys. `underpost root --json` shows each root, its source and the effective and
   `sudo` identities. Implemented:

   - The user roots follow the scope user: under `sudo`, the caller, never root; what the CLI creates there
     belongs to the caller.
   - The host configuration root is `UNDERPOST_CONFIG_DIR`, else the global installation, else the user
     configuration root; no fallback is in a workspace.
   - The container state store is `container-state.env` in the state root, with a schema version (2) and a lock
     around each read-modify-write. The legacy `.state` of a global installation is named only by
     `UNDERPOST_LEGACY_STATE_FILE`, which the CLI and the legacy `src/server.js` entry set: the published CLI of an
     earlier container stage reads only that file, so it stays the source of truth and each write goes to it first.
     An image that starts its own entry point sets nothing and uses the state root only. The bridge goes when no
     deployed image starts a global CLI.
   - Development TLS is in `tlsRoot`, change-set journals in `stateRoot/change-sets`, with absolute paths.

10. **Permissions are audited and repaired by class.** `underpost permissions audit` classifies each file of the
    private trees by its content, reads its mode and its named and default ACL entries, and reports what allows
    more than its class needs. A secret, a directory that holds one, and the Git data of a private tree are
    owner-only with no extended entry. The group reads the rest, through the owning group and no named entry. A
    directory keeps its search bit; a file keeps an execute bit only when it is a program. Only a directory the
    operator approves with `--shared` keeps group write, its set-group-ID bit and its default entries; a secret in
    it stays owner-only. An entry another user owns goes back to the owner of its tree in a root run only. `underpost permissions repair` is a plan; with `--apply` it is one transaction: a host
    lock per root, a backup that must name every audited path, a record with checkpoints before the first change,
    an identity check of each path, a stop at the first failure, and an audit after that ends `incomplete` while a
    secret stays reachable. An interrupted repair blocks the next one until `underpost permissions rollback`
    restores and verifies the backup. A repair does not revoke a copied credential: rotation is a separate plan,
    one credential at a time.
11. **A security remediation is one transaction.** It runs in a Git worktree under the state root, with a durable
    transaction record written first; it promotes the change only when every gate passes and recovers a stale
    transaction on the next run. One versioned policy covers every package: severity threshold, scope, accepted
    exceptions with an owner and an expiry, and supply-chain alerts apart from vulnerabilities.
12. **Product dependencies come from the product catalog.** The catalog of a product declares the exact direct
    dependency set of each target, not additions to the engine set, with roles: runtime, build, test, optional
    provider, native module and system tool, and the dynamic imports that static analysis cannot see. `dd-lampp`
    gets a catalog. A dependency follows the component that imports it, not the repository that holds the code
    today; two products that import one package each declare it. Each target has its own lockfile, updated by an
    explicit reviewed command; a build installs with `npm ci` and fails when no matching lockfile exists. A root
    `overrides` entry is scoped to the package that needs it. `underpost package` stays the only mechanism that
    generates product manifests. Implemented: `underpost package <id> --plan` (schema 2) counts unique packages
    apart from overlapping roles, lists exclusions with a reason, and is complete only when every package is
    declared, every configured runtime resolves and every computed import is named in the catalog. `--lock` writes
    the image manifest and lockfile of a product in `src/projects/<id>/image/`; `--image-context` writes a build
    context that installs with `npm ci --omit=dev` and refuses a manifest that does not match the plan. The
    catalog pins the downloads of an image (`artifacts`: a SHA-256 pin and the digest the publisher publishes); the
    context carries them as `artifacts.json`, and the Dockerfile names none. The lifecycle `--execute` writes the
    catalog-exact manifest of each complete plan, and its difference from `engine-private/conf/<id>/package.json`,
    to its run directory. The cron deploy runs the Core Job runtime (`src/runtime/core-job/`): an image of
    `underpost` and its job entry only (105 resolved packages), selected by the `deployList` of its catalog. Each
    workload starts its own image; `underpost package --runtime-map` prints the map from the catalogs, and
    `--switch-plan <dir>` writes the switched manifests, their diff and their checks outside the checkout.
    Pending: the switch itself; it waits for image digests and a validation deployment (Iteration 3).
13. **One lifecycle orchestrator.** `run template-deploy` is the only one. Its PR mode creates or updates the
    branch and the pull request and never publishes or deploys; its publish mode publishes the default branch.
    `--plan --channel <c> --env <e>` reads every input and stores only its record; `--execute --plan-id`
    runs the local stages of a fresh plan; `--deploy-plan` checks a validation deployment and applies nothing. A plan
    of uncommitted sources is `local-dirty` with the digest of its changes, never an exact source release. A run
    records its state after each stage change, with an event log that rebuilds the record. A stage is `pending`,
    `running`, `succeeded`, `failed`, `skipped`, `cancelled` or `uncertain`; a run is `succeeded` only when every
    stage succeeded, and `partial` when a stage was not requested. A signal stops the stage that runs and its process
    group (SIGTERM, a grace time, then SIGKILL) and cancels the later stages. `--resume <run-id>` keeps a stage only
    when its inputs and artifacts verify; an external stage that stopped while it ran is queried, never repeated. The
    plan validates three layers apart (packages, images, deployments), and the release manifest binds the set
    (`release-manifest.js`). A validation deployment record holds the
    actor, the environment, the source, the image digest, the previous ready digest, the readiness result and the
    rollback result; `--rollback` names the newest earlier ready digest. `--apply` is absent by default and refuses
    until the deployment manifests start the product images (decision 12). The
    channel and the environment are two inputs: the private channel applies to `validation` only, and publication
    and production deployment are never stages of it. No
    `run template` alias exists until the stage plan exists: PR, validation, build, export, release and deploy as
    a declared graph, an affected-only fan-out with a full-build fallback and a recorded reason for each selection,
    one immutable build context per run, idempotent stages that promote from staging, and a record of every
    dispatch. Until the impact graph is reliable, every merge builds every product; an unknown impact always
    means a full build. A merge or a publication never starts a deployment.
14. **Compatibility.** A removed export or flag waits for a major version, or one minor version with a
    deprecation warning. The firewall flags of `ip` stay: remote payloads run them with CLIs of other versions.

## Alternatives considered

- **Optional dependencies or `import()` alone.** npm installs optional dependencies by default, and a lazy
  import keeps the package in the install graph. Rejected.
- **A copy as the export.** It loses the provenance of each file. Rejected for `git subtree split`.
- **One provider per library.** Providers group a domain with its own lifecycle. Rejected.

## Consequences

- A Core install resolves 105 packages instead of 594.
- The application images and `underpost new` stop depending on the `underpost` npm package.
- `engine-lampp` and the Cyberia repositories install only what their runtimes import: 6 direct dependencies for
  `dd-lampp` (2026-12-02) instead of 59.

## Supersession

This ADR replaces these parts of [ADR 0019](0019-cli-execution-context-and-core-boundary.md):

- Decision 3, for `new`: `new` unpacks a pinned template archive (decision 1) instead of copying the global
  installation; the global installation stops being a resource root for templates and runtimes.
- Decision 2 becomes transitional: the kernel enters the workspace until every path resolves from the immutable
  context (decision 8).
- The known limitation on the default host configuration store: decision 9 sets the roots.
- Decision 7, the inventory of the local data: `.underpost/` holds documents only (decision 2), and the permission
  audit covers its private files.

The rest of ADR 0019 stays accepted.

## Gated operations

Each needs its own approval after its dry run: rotating the tokens, the
permission repair of the host, each credential rotation, rewriting production
`engine-private/conf/*` manifests, repository creation and rulesets, publication, package renames and
deprecations, and production deployment.

## Verification

Done on 2026-12-02, outside production:

- `@underpost/runtime` and `@underpost/pwa-builder` are workspaces with 0 imports across their boundaries. Each
  export preview (`export.json`, no remote, no commit) passed a clean room: `npm ci`, the package tests and
  `npm pack`, with the tarball integrity of the export record (runtime 13 files, Builder 11).
- The engine depends on each workspace by its folder (`file:packages/<name>`), and its tarball ships their
  sources: an installed tarball resolves them with no registry, and npm installs their own dependencies for the
  platform. A bundle was rejected: it carried the `esbuild` and `sharp` binaries of one platform.

- The `dd-lampp` image, built from its own context with `npm ci --omit=dev` (6 direct and 70 resolved packages),
  pinned base images and pinned downloads, ran without `underpost`, `npm` or a CLI module. It served a static site
  and a fresh WordPress install against MariaDB, answered its readiness check, and stopped on `SIGTERM`.
- The permission policy, rehearsed on a fixture of the 6,323 audited entries with 18 foreign-owned ones: the
  operator run, then the root run, left no finding; Git kept working; both rollbacks restored the first state.

- The LAMP image again, after its hardening: WordPress 7.1.5 and its plugins from archives checked against the
  digests their publishers publish, the XAMPP script patched at build time, `wp-config.php` at 0640 for root and
  the Apache group, and no download at start. The lifecycle `--execute` of a `dd-lampp` plan built it by digest.

Done on 2026-12-03, outside production:

- `underpost package --boundary` reports 0 forbidden imports for Core, the runtime package and the Builder. Core
  reads the workspace through its contract (decision 8).
- The `pwa-builder` binary built an application with no Underpost module, from its own configuration directory, and
  generated a static page; each option that needs a host capability refused with its name.

Done on 2026-12-03, continuation, outside production:

- The Express runtime starts from `src/runtime/express/server.js` and reads its configuration only. Its modules left
  Core for `src/runtime/express/`; the route contracts that Core and the runtime share (API, socket and metrics
  paths, view routes, path routes), the retry policy and the Source Release contract are subpaths of the runtime
  package. From its entry point, every API (Cyberia included) and the gRPC server, the runtime reaches 0 modules of
  Core, of the Builder and of the LAMP runtime; the audit declares each of its computed imports.
- `pwa-builder bundle <deploy-id>` writes a deterministic archive of the built clients with a manifest of each file
  digest, with no host; `bundle push` and `bundle pull` refuse with the capabilities they lack.
- Core moved into `packages/underpost-cli/` with its scripts, manifest templates and workflows. The root manifest
  is private and depends on each workspace by a SemVer range. Core starts with 8 packages: `mongoose`,
  `cloudinary` and `jszip` load with their commands as optional peer dependencies, and system tools replace
  `clipboardy`. The product operator tools import Core by its exported subpaths.

- The export previews of Core, the runtime package and the Builder: each tarball matches its `export.json`; the
  runtime and Builder previews pass their tests after `npm ci` outside the checkout; Core installs into an empty
  application from the tarball set with no optional provider, and `--help` and `--version` answer. A dirty preview
  records `local-dirty` and the digest of its files.
- The `dd-core` image context installs with `npm ci` from its lockfile outside the checkout, and its Express entry
  serves the built client, answers readiness and stops on `SIGTERM`.
- The application template archive (`underpost package --application-template`): the same files give the same
  bytes. `underpost new <app> --template` wrote it into an empty directory with its record; `underpost install`
  installed it with `npm ci`; the standalone Builder built and bundled it, and its Express entry served it.
- `run template-deploy --execute` of a `dd-lampp` and `dd-core` plan ran every local stage, the template included.

Pending:

- The lockfiles of Core and of the template: `@underpost/runtime` and `@underpost/pwa-builder` resolve from no
  registry until the private artifact channel exists. The clean rooms used a registry fixture of the tarballs.
- The workflow changes of 2026-12-01 (`npm ci`, the exact `safe.directory`, `--github-env`) and the Node 26 lane in
  an Actions run.
- The Express and Cyberia images from their contexts, and the switch of the deployment manifests to the images.
- An image digest in a release manifest, its SBOM and provenance, and a rollback to an earlier digest.
