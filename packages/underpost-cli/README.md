# underpost

The Underpost infrastructure CLI: hosts, clusters, deployments, releases, data and the operator commands of the
platform. It owns no application runtime: the product runtimes (Express, LAMP, Cyberia) and the PWA Builder are
packages of their own.

## Command line

```bash
underpost --help
underpost --version
```

A command runs in a workspace: the directory of `--project-dir`, `UNDERPOST_PROJECT_DIR`, or the nearest workspace at
or above the working directory. The scripts and manifest templates a command runs come from this package.

## Dependencies

| Kind      | Packages                                                                                                 |
| --------- | -------------------------------------------------------------------------------------------------------- |
| Mandatory | `@underpostnet/runtime`, `axios`, `commander`, `dotenv`, `fs-extra`, `ignore-walk`, `js-yaml`, `shelljs` |

The optional providers are peer dependencies that npm does not install. Every subpath imports with no provider. A
command that needs one loads it with its first operation: from the installation of the CLI, else from the global npm
root. When it is absent or out of range, the command stops with a capability error (`ERR_UNDERPOST_PROVIDER`) and
prints the install command. Run it, then run the first command again:

```text
[provider] the client bundle needs @underpostnet/pwa-builder ^4.5.0 (not installed). Install globally, then run the
command again: npm install -g '@underpostnet/pwa-builder@^4.5.0'
```

| Provider                | Packages                                         | Commands                                          |
| ----------------------- | ------------------------------------------------ | ------------------------------------------------- |
| PWA Builder extension   | `@underpostnet/pwa-builder`, `esbuild`, `marked` | `client`, `static`, `pwa`, package analysis, docs |
| Data services provider  | `mongoose`, `bson`                               | `db`, backups and restores                        |
| Object storage provider | `cloudinary`, `jszip`                            | the Cloudinary object store, `fs`                 |
| Release tooling         | `bumpp`                                          | `release` version bumps                           |
| Development proxy       | `express`, `httpxy`                              | the development proxy, the `baremetal` callback   |

System tools replace two packages: `unzip` extracts the `baremetal` firmware, and `wl-copy`, `xclip`, `xsel` or
`pbcopy` write the clipboard.

## Entry points

`underpost` gives the `Underpost` namespace; `underpost/cli` gives the command line program. The other subpaths are
the extension surface of the product operator tools (`bin/cyberia.js`, the product stacks): one subpath per module,
`underpost/<path of the module in src/, without .js>`. No other path is exported.

## Development launchers

`src/dev/` holds the launchers of a workspace in development: `watch.js` restarts a runtime entry when a source
changes, `proxy.js` is the development proxy, `client-dev.js` and `client-build.js` serve and build a client, and
`api.js` starts the API server of a split development.

## Release

This package is the projection of `packages/underpost-cli` of the canonical repository `underpostnet/engine`. An
export copies the workspace to `underpostnet/underpost` (public source channel) or `underpostnet/underpost-private`
(private source channel), with the source commit in `export.json`. The projection repository publishes the package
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
