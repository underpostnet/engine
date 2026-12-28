# @underpost/runtime

The runtime foundation of Underpost applications. The Underpost CLI and each product runtime (LAMP, Express, Cyberia)
depend on it; it depends on no other Underpost package and needs no global installation.

## Entry points

| Subpath                       | Gives                                                                                  |
| ----------------------------- | -------------------------------------------------------------------------------------- |
| `@underpost/runtime/logging`  | `loggerFactory`, `loggerMiddleware`, `redactSensitiveText`, `traceOperation`           |
| `@underpost/runtime/process`  | `ProcessController`, `runCommand`, `runCommandSync` (no shell, no privilege elevation) |
| `@underpost/runtime/config`   | `readConfJson`, `loadConfServerJson`, `resolveConfSecrets`, `getInstanceContext`       |
| `@underpost/runtime/http`     | `listenPortController`, `listenServerFactory`, `hostPortsFactory`                      |
| `@underpost/runtime/launcher` | `buildRuntime`, `loadRuntimeModule`, `runtimeRegistryFactory`                          |
| `@underpost/runtime/catalog`  | `loadDeployCatalog`, `loadProductCatalogs`, `EMPTY_CATALOG`                            |
| `@underpost/runtime/status`   | the runtime status, the internal status endpoint, `isOciRuntime`                       |
| `@underpost/runtime/state`    | `containerStateStore`, `dotenvStoreFactory`                                            |
| `@underpost/runtime/storage`  | `storageRootsFactory`, `writeStorageFile`, `contentDigest`                             |
| `@underpost/runtime/git`      | `runGit`, `cloneRepository`, `pushRepository`, `githubCredential`, `initLocalRepo`     |
| `@underpost/runtime/mongodb`  | the MongoDB replica set topology: names, port, replica set, `resolveMongoReplicaHosts` |

No other path is exported.

## Roots and environment

Every path resolves from an explicit root:

- `buildRuntime({ root })` and `runtimeRegistryFactory(root)` take the application root.
- The configuration reader takes `root`, else `UNDERPOST_APP_ROOT`, else the working directory.
- The storage roots follow the XDG base directories of the effective user, or of the `sudo` caller.
- `UNDERPOST_LOG_DIR` sets the log file directory (with `ENABLE_FILE_LOGS=true`).
- Git reads its credential from `GITHUB_TOKEN` or `GH_TOKEN`, and the repository identity from `GITHUB_USERNAME`,
  `GITHUB_ORG_NAME` and `GITHUB_EMAIL`.

## Container state

`container-state.env` in the state root, or the file `UNDERPOST_CONTAINER_STATE_FILE` names, with
`container-state-schema=2`. A lock directory beside the file serializes each read-modify-write; a lock older than
10 seconds, or held by a process that no longer runs, is removed. A reader refuses a newer schema.

Temporary bridge: when `UNDERPOST_LEGACY_STATE_FILE` names the `.state` of a global installation, that file stays
the source of truth for the CLI of an earlier container stage. It goes when no deployed image starts a global CLI.

## Tests

```bash
npm ci
npm test
```
