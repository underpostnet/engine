# ADR 0023 — Product boundary and package identities

## Status

Accepted on 2026-12-04 for the local implementation of the 5.0.0 boundary PRD. Phase B is complete: Cyberia imports
no Core module. Nothing is published or deployed. It supersedes the package names and repositories of
[ADR 0020](0020-platform-package-topology.md), [ADR 0021](0021-private-package-channel.md) and
[ADR 0022](0022-application-and-machine-output-contracts.md).

## Context

- **Two scopes, two owners.** The npm scope `@underpost` belongs to the mirror organization, which publishes
  `@underpost/underpost` and `@underpost/cyberia` from its own workflows. The canonical source owner is
  `underpostnet`.
- **Three repositories for one release set.** Core, Runtime and Builder release together and are tested together;
  each projection named a repository of its own.
- **Core held product branches.** `run cluster` installed IPFS for `dd-cyberia` and chose two Cyberia development
  images; the version bump named four Cyberia files; the data release scope named `DB_NAME_CYBERIA*`; the EIP-712
  domain defaulted to `Cyberia`, in a Core module that imports `ethers`, which Core does not declare.
- **Cyberia ran Core in its own process.** `bin/cyberia.js` imported 16 Core implementation paths, rerouted any
  Core command into the Commander program of Core, and the Cyberia package published a second `underpost` binary.

## Decision

1. **Package identities.** Runtime and Builder are `@underpostnet/runtime` and `@underpostnet/pwa-builder`. No new
   package uses `@underpost/*`; the old records stay as they are.
2. **One product repository.** `underpostnet/underpost` holds Core, Runtime and Builder, each at the directory of its
   workspace: `repository.directory` of each manifest is that directory, and the publication contract checks it.
   `underpost package --export <id>` writes the preview of the whole repository with a private root manifest whose
   workspaces are those directories (`export.json` schema 2).
3. **Product capabilities are catalog data.** A product catalog declares `capabilities`, and Core reads them:
   `ipfs` (`{ replicas }`), `images` (`[{ instance, environment, name }]`), `release.versionFiles`
   (`[{ file, patterns, optional? }]`, with pattern names of Core) and `database.keys` (`DB_NAME_` keys of its data
   release). A product catalog declares `schemaVersion: 1` and a `displayName`, and holds no credential.
   `@underpostnet/runtime/catalog` refuses another format version, an unknown capability or a value of the wrong
   shape (`ERR_UNDERPOST_CATALOG`). A version file stays inside the paths of its product or the private configuration
   of its deploy, by its name and by its real path; it is no symbolic link, and exists unless it is optional. The
   bump reads and writes it with `O_NOFOLLOW`, and never creates it. The database names of a data release are checked
   as MongoDB names and must be distinct before a Secret is written.
4. **The EIP-712 domain names its product.** `typedDataDomain` lives with SIWE in
   `src/runtime/express/security/typed-data.js` and needs `name`, `version`, `chainId` and `verifyingContract`.
5. **The CLI contract.** `underpost contract --json` prints `{ schemaVersion, cli, contract: { name: 'underpost-cli',
major: 1 }, capabilities, commands }`. Each capability has a descriptor: `description`, `readOnly`, `idempotent`,
   `requires`, `timeoutMs` and its `input` and `output` JSON Schemas. The schema files in
   `packages/underpost-cli/src/cli/contract/` are the only source of the descriptors and of the input checks.
   `underpost contract run <capability>` reads one request on stdin, `{ schemaVersion: 1, requestId, capability,
input }`, and prints one envelope on stdout: `{ schemaVersion, requestId, capability, ok: true, data }` or
   `{ ..., ok: false, error: { code, message } }`. Exit 0 is success, 1 a failed capability, 2 a request refused
   before it ran (`ERR_UNDERPOST_UNKNOWN_CAPABILITY`, `ERR_UNDERPOST_CONTRACT_MAJOR`, `ERR_UNDERPOST_INVALID_INPUT`).
   The capabilities are `cluster.placement`, `cluster.placements` (several placements in one process), `edge.state`
   (the node identity, the enrolled nodes, the tunnel context and the link health of this host) and `sandbox.state`
   (the Development Sandbox sessions, one endpoint of the live session, and the session that serves an address).
   All of them read only. A new capability or a new optional field stays in major 1; a removed or renamed capability, another meaning
   or type of a field, or a new mutation of a capability is major 2. `contract run` ends when its caller ends.
6. **Cyberia calls Core as a subprocess.** `src/projects/cyberia/stack/underpost-cli.js` resolves the executable
   (`UNDERPOST_BIN`, else the `underpost` package of its module resolution, else
   `ERR_CYBERIA_UNDERPOST_NOT_FOUND`), reads the contract once per executable, refuses another major or a missing
   capability before the capability runs, and runs the CLI through `@underpostnet/runtime/process`: no shell, an
   environment allowlist, the request on stdin, bounded output, and a stop on a timeout or an abort signal. An
   asynchronous call runs in a process group of its own: a stop ends the group, and SIGINT or SIGTERM of the caller
   stops the call, then ends the caller on that signal. It takes exactly one envelope, whose `requestId` is the
   correlation id of the call, and never retries. Generic primitives come from `@underpostnet/runtime` (`channelRepository`,
   `githubSlug`, `inventoryDefects`). `runUnderpostCommand` runs a public `underpost` command of an operator workflow
   with its output on the terminal; `underpostCommandJson` runs one with `--json` and takes its one document. Neither
   is a contract call.
7. **One binary per package.** `cyberia` exposes `cyberia` only, and runs only its own commands: the in-process
   reroute into Core is gone. An unknown command that an installed `underpost` serves gets the message
   `run \`underpost <command>\``; it never runs.
8. **The boundary is a test.** `underpost package --edges` finds every import edge between the owners of the
   checkout with one esbuild metafile: each workspace package, each product, the application (the paths of the
   application template) and the engine. `test/ecosystem/contract/product-boundary.test.js` compares the forbidden
   edges it finds with none: a forbidden edge fails it. Core, Runtime and Builder name no product in code, except the
   test project table and the documentation views of this checkout. The `underpost` export map holds only the subpaths
   that `bin/build.js` of the engine uses.
9. **Product hooks are a contract.** A catalog names the module of each hook it gives under `capabilities.hooks`:
   `composeStacks`, `instanceEnv` or `ssrData`. `loadProductHook` of `@underpostnet/runtime/catalog` imports the
   export the hook names (`composeStacks`, `buildInstanceEnv`, `ssrData`) and checks its type. The module must be a
   file of the product directory, by name and by real path, and not a symbolic link. Core and the Builder ask for a
   hook by name and hold no product file name; a product without the hook gets the default.
10. **Who owns an operation decides how a product reaches it.** Underpost owns every operation on shared platform
    state: the release store, the deploy data, the cluster, images, databases, the sandbox and the node. A product
    runs it through a public `underpost` command (`client sync-data-deploy`, `source-release workspace`, `sync`,
    `discard --root`, `graphify <path> --out`, `image --build --target --build-arg --build-secret-env`,
    `image --digest`, `package --stage-cli`, `package --write-manifest`, `db --forward-primary`, `db --snapshot`,
    `db --db-hash`), never through a module of Core. A command that a product reads prints one JSON document with
    `--json`, its logs go to stderr, and a failure exits non-zero. A read that needs the resolution of Underpost is a
    capability of the contract. A primitive with no platform state, such as a name rule, a file format or a git or
    process call on the own checkout of the product, is a Runtime export: `edge`, `service-dns`, `backup`,
    `object-store`, `zip`, `release` (the read side of a release workspace, the graph paths, the engine repository
    names) and `git` (`safeGitOutput`, `fetchRevision`).

## Alternatives considered

- **A public Core API for Cyberia.** It makes the implementation of Core a SemVer promise.
- **A subprocess for every Core import.** Pure functions and codecs then pay a process per call.
- **A hook for every capability.** Data covers the five capabilities. A hook is only for a value that is code: a
  compose stack, an instance env or the SSR data of a client.
- **Keep three repositories.** Three release workflows and three trusted publishers for one release set.
- **Keep `@underpost/*`.** The mirror organization owns the scope, so the publisher stays ambiguous.

## Consequences

- An application, an image or a product source that imports `@underpost/runtime` or `@underpost/pwa-builder` stops
  resolving until it imports the new names. Every image lockfile that vendors the runtime was relocked
  (`underpostnet-runtime-<version>.tgz`).
- A pod of a product checkout no longer gets `underpost` from that checkout: `npm link` of the product publishes
  `cyberia` only, and the pod keeps the `underpost` of its image.
- `cyberia <underpost command>` stops with an unknown command: run `underpost <command>`.
- Each Cyberia read of a placement starts the CLI once: 421 ms at p50 and 455 ms at p95 on the operator laptop, and
  833 ms for the first call, which reads the contract too. A batch of 20 placements takes 418 ms in one process.
- No import runs from Cyberia into a Core module (35 at the start of Phase B). No static import runs from Core to a
  product, and Core loads no product module by file name. The instance readers
  of the configuration, the deploy env files and their OCI overlay, the base port, the host ports of a deploy, the
  project path of an instance, the `/etc/hosts` block writer and the proxy route matcher moved to
  `@underpostnet/runtime/config` and `@underpostnet/runtime/http`.
- A content baseline reads MongoDB through `db --snapshot` and `db --db-hash`: Underpost resolves the credentials and
  runs the dump in its client pod, and Cyberia never holds a database credential. The archive passes through a local
  file, so the host needs free space for one dump of the release database.
- Each Cyberia read of the edge or the sandbox starts the CLI once, as a placement read does.
- Cyberia runs its commands through `@underpostnet/runtime/process`: an argument vector, no shell, and `inherit` for
  the terminal. A package script of the catalog is a shell line, so it runs as npm runs it: `sh -c`. The env file
  record and `shellEnvFactory` moved to the same module.

## Verification

- `packages/underpost-runtime/test/catalog.test.js`: a product that is not Cyberia declares every capability; an
  unknown capability or a wrong shape stops the loader. A hook loads from its declared module; a missing module, a
  symbolic link, an export of the wrong type and a path out of the product are refused.
- `packages/underpost-runtime/test/process.test.js`: `inherit` writes the output to the terminal; the env file record
  gives back the shell values.
- `test/underpost/unit/product-capabilities.test.js`: IPFS replicas, development images, version file scope, data
  release keys and database names, for a product that is not Cyberia.
- `test/cyberia/unit/catalog-capabilities.test.js`: the Cyberia declarations give the values Core had.
- `test/cryptokoyn/unit/wallet-identity.test.js`: two product identities sign apart; a domain without its name fails.
- `test/underpost/integration/cli-contract.test.js`: the documents against their schemas, one envelope, the batch,
  the edge and sandbox reads, the refusals and their exit codes.
- `test/underpost/unit/client-sync-data-deploy.test.js`, `test/underpost/integration/graphify.test.js` (`--out`,
  `--json`) and `test/cyberia/integration/content-baseline.test.js` (the capture through the `db` reads).
- `test/ecosystem/contract/underpost-cli-contract.test.js`: resolution, contract checks before a run, no shell, the
  environment allowlist, the protocol errors, timeout, abort, output bound, no retry, SIGINT and SIGTERM of the
  caller, the process group after a timeout, and a child that ends when its caller is killed.
- `test/underpost/unit/import-edges.test.js`: the policy of each kind of edge, for two products that are not Cyberia.
- `test/ecosystem/contract/product-boundary.test.js` and `test/underpost/unit/package-projection.test.js`.
