# @underpostnet/runtime

The runtime foundation of Underpost applications. The Underpost CLI and each product runtime (LAMP, Express, Cyberia)
depend on it; it depends on no other Underpost package and needs no global installation.

## Entry points

| Subpath                               | Gives                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@underpostnet/runtime/logging`       | `loggerFactory`, `loggerMiddleware`, `redactSensitiveText`, `traceOperation`                                                                                                                                                                                                                                                                                                                                 |
| `@underpostnet/runtime/process`       | `ProcessController`, `runCommand`, `runCommandSync`: an argument vector, no shell, no privilege elevation, a timeout, an abort signal, a bound on the output (`MAX_OUTPUT_BYTES`) and `inherit` for a terminal; `exitWithParent` ends a child with its caller; `npmGlobalRoot` names the global npm root; `loadEnvFile` records the keys an env file sets, and `shellEnvFactory` gives back the shell values |
| `@underpostnet/runtime/provider`      | `providerFactory`: loads an optional peer dependency from the installation of a package or from the global npm root, in the declared range, or stops with the `npm install -g` command; `satisfiesRange`, `versionParts`                                                                                                                                                                                     |
| `@underpostnet/runtime/config`        | `readConfJson`, `loadConfServerJson`, `resolveConfSecrets`, `getInstanceContext`, `getCapVariableName`, `normalizeInstanceTopology`, `configRejectionFactory`; the instance readers; the deploy env files with their OCI overlay (`deployEnvContentFactory`) and the base port (`deployBasePortFactory`)                                                                                                     |
| `@underpostnet/runtime/http`          | `listenPortController`, `listenServerFactory`, `closeRuntimeServers`, `hostPortsFactory`, `localHostAddress`, the development proxy addresses, `proxyErrorStatusFactory`, `proxyTargetFactory`; `deployHostPortsFactory` (the host ports of a deploy); `etcHostFactory` (an owned `/etc/hosts` block); `downloadToFile`                                                                                      |
| `@underpostnet/runtime/routes`        | the routes a deploy serves: the API, socket and metrics paths, the public trees, the status pages and the documents an edge route intercepts                                                                                                                                                                                                                                                                 |
| `@underpostnet/runtime/path-routes`   | the path routes of a host: the validation of `pathRoutes` and the route plan the edge compiles and the runtime forwards by                                                                                                                                                                                                                                                                                   |
| `@underpostnet/runtime/launcher`      | `buildRuntime`, `loadRuntimeModule`, `runtimeRegistryFactory`                                                                                                                                                                                                                                                                                                                                                |
| `@underpostnet/runtime/catalog`       | `loadDeployCatalog`, `loadProductCatalogs`, `EMPTY_CATALOG`, `PLATFORM_RUNTIME_CATALOGS`, `loadProductHook`, `PRODUCT_HOOKS`                                                                                                                                                                                                                                                                                 |
| `@underpostnet/runtime/status`        | the runtime status, the internal status endpoint and its owner process, `isOciRuntime`                                                                                                                                                                                                                                                                                                                       |
| `@underpostnet/runtime/state`         | `containerStateStore`, `dotenvStoreFactory`                                                                                                                                                                                                                                                                                                                                                                  |
| `@underpostnet/runtime/storage`       | `storageRootsFactory`, `writeStorageFile`, `contentDigest`                                                                                                                                                                                                                                                                                                                                                   |
| `@underpostnet/runtime/retry`         | the retry policy: transient failures, backoff with jitter, `withRetry`, `CircuitBreaker`                                                                                                                                                                                                                                                                                                                     |
| `@underpostnet/runtime/release`       | the Source Release contract: channels, profiles, release ids, exact revisions and the deployment source lock; the release store and the read side of a release workspace (`ReleaseWorkspace`); the code graph paths; `STAGED_CLI_PACKAGE`                                                                                                                                                                    |
| `@underpostnet/runtime/repository`    | repository naming: the repository roles, the engine-family names, the name parser, the workload id of a reference, the engine source of a channel, the configuration repository and the private counterpart of a product repository                                                                                                                                                                          |
| `@underpostnet/runtime/git`           | `runGit`, `cloneRepository`, `pushRepository`, `githubCredential`, `credentialFileToken`, `initLocalRepo`, `safeGitOutput`, `fetchRevision`                                                                                                                                                                                                                                                                  |
| `@underpostnet/runtime/mongodb`       | how a client reaches the MongoDB replica set: names, port, replica set, authentication database, `resolveMongoReplicaHosts`; no credential, no driver, no provisioning                                                                                                                                                                                                                                       |
| `@underpostnet/runtime/mongo-archive` | the `mongodump --archive` format: `readMongoArchive`, `inspectMongoArchive`, `mongoArchiveTap`, `restoreMongoArchive` through a given client, `inventoryDefects` of two inventories; the optional peer `bson` loads with the first read                                                                                                                                                                      |
| `@underpostnet/runtime/backup`        | the sealed backup store: AES-256-GCM parts, the manifest as commit point, `writeBackup`, `listBackups`, `readBackupStream`, `verifyBackup`, `pruneBackups`, `DR_BACKUP_PROFILE`                                                                                                                                                                                                                              |
| `@underpostnet/runtime/object-store`  | the object store of the backups and artifacts: `objectStore()`, Cloudinary or a local directory; the optional peers `cloudinary` and `jszip` load with the first Cloudinary call                                                                                                                                                                                                                             |
| `@underpostnet/runtime/zip`           | `readZipEntry`, `zipFromLocalFiles`, `extractZipTo`                                                                                                                                                                                                                                                                                                                                                          |
| `@underpostnet/runtime/edge`          | the roles of a node and their capabilities (`NODE_CAPABILITIES`, `roleHasCapability`), the fixed identity of the WireGuard edge (`UNDERPOST_EDGE`), `hostAddressesFactory`, `tunnelAddressFactory`                                                                                                                                                                                                           |
| `@underpostnet/runtime/service-dns`   | the names of Kubernetes objects: `serviceDnsName`, `kubernetesLabelName`, `colourServiceName`, `trafficServiceName`                                                                                                                                                                                                                                                                                          |

No other path is exported.

## Roots and environment

Every path resolves from an explicit root:

- `buildRuntime({ root })` and `runtimeRegistryFactory(root)` take the application root.
- A deploy without a product catalog, and a product catalog that names no runtime, take the catalog of the platform
  runtime (`src/runtime/express/catalog-express.js` under the root).
- `loadProductHook(deployId, hook, { root })` loads a hook from the module the catalog names under
  `capabilities.hooks`. The module must be a file of the product directory.
- The configuration reader takes `root`, else `UNDERPOST_APP_ROOT`, else the working directory.
- The storage roots follow the XDG base directories of the effective user, or of the `sudo` caller.
- `UNDERPOST_LOG_DIR` sets the log file directory (with `ENABLE_FILE_LOGS=true`).
- Git reads its credential from an explicit token, else `GITHUB_TOKEN` or `GH_TOKEN`, and sends it to an HTTPS GitHub
  host only, as a header of that one command; it never writes it into a remote URL or a Git configuration. The
  repository identity comes from `GITHUB_USERNAME`, `GITHUB_ORG_NAME` and `GITHUB_EMAIL`.

## Container state

`container-state.env` in the state root, or the file `UNDERPOST_CONTAINER_STATE_FILE` names, with
`container-state-schema=2`. A lock directory beside the file serializes each read-modify-write. A lock appears
with its owner (a staged directory renames onto the lock path). A lock older than 10 seconds, or held by a process
that no longer runs, is stale: a waiter moves it aside, checks its owner, and removes it, so it never removes a newer
lock. A write replaces the file through a temporary file and a rename. A reader refuses a newer schema.

Temporary bridge: when `UNDERPOST_LEGACY_STATE_FILE` names the `.state` of a global installation, that file stays
the source of truth for the CLI of an earlier container stage. It goes when no deployed image starts a global CLI.

## Release

This package is the projection of `packages/underpost-runtime` of the canonical repository `underpostnet/engine`. An
export copies it, with Core and the other package, to `packages/underpost-runtime` of `underpostnet/underpost` (public source
channel) or `underpostnet/underpost-private` (private source channel), with the source commit in `export.json`. The projection repository publishes the package
after its own CI passes. The canonical root manifest, `underpost-engine`, is private and is never published.

- The version is the `version` of this manifest; the export manifest is `export.json` of the projection.
- The package registry and its visibility are release inputs (`UNDERPOST_PACKAGE_REGISTRY`,
  `UNDERPOST_PACKAGE_VISIBILITY`). The source channel and the environment never select them.
- The release manifest of an `underpost run template-deploy` run records the version, the tarball integrity and the
  range checks of the set: `underpost`, `@underpostnet/runtime` and `@underpostnet/pwa-builder`.

## Tests

```bash
npm ci
npm test
```
