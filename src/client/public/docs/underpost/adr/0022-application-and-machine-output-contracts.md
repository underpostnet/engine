# ADR 0022 — Application, Builder and machine-output contracts

## Status

Accepted on 2026-12-03 for the local implementation. Nothing is committed, published or deployed. It extends
[ADR 0020](0020-platform-package-topology.md) (package topology) and [ADR 0021](0021-private-package-channel.md)
(the template lockfile of the channel). The package names and repositories of this record are superseded by
[ADR 0023](0023-product-boundary-and-package-identities.md): `@underpostnet/runtime` and `@underpostnet/pwa-builder`, in
`underpostnet/underpost`.

## Context

- **The template reached Core.** `src/db/mongo/mongo-collection-operations.js` imported `restoreMongoArchive` from
  `underpost/server/storage/mongo-archive`. The import reach of the template therefore declared `underpost` as an
  application dependency, and every application installed the operator CLI.
- **The archive codec has three callers.** Core reads archives for backups (`db`), the application data layer restores
  staged archives, and Cyberia restores content baselines. The codec imports only Node built-ins and loads `bson` on
  the first read.
- **The Builder survived `--omit=dev`.** Core declares `@underpost/pwa-builder` as an optional peer. With Core in the
  production tree and the Builder in `devDependencies`, npm flags the Builder `devOptional`, and a production install
  keeps it.
- **JSON stdout carried log lines.** The terminal transport of the logger wrote every level to stdout. A
  `--json` command that runs a child process printed `info run:` before its document.
- **The runtime map said "locked" for a stale tarball.** It checked the image manifest against the plan. It did not
  compare the vendored workspace tarball with the integrity in the image lockfile. Only the image context did.

## Decision

1. **The archive codec is a Runtime Foundation capability: `@underpost/runtime/mongo-archive`.** It is generic,
   product-agnostic and has no Core dependency. `bson` is an optional peer of the runtime: the module imports with
   no provider; the first read names the provider when it is absent. Core, the application data layer and Cyberia
   import the subpath. Core no longer exports `./server/storage/mongo-archive` and no longer declares `bson`.
2. **An application never depends on Core.** The template declares `@underpost/runtime` and its own libraries in
   `dependencies`, and `@underpost/pwa-builder` in `devDependencies` only. With no Core in the tree, no optional peer
   edge reaches the Builder, so `npm ci --omit=dev` installs neither. Core keeps the Builder as an optional peer:
   `provider.js` reads its range, and a Core command without the Builder stops with `ERR_UNDERPOST_PROVIDER`.
3. **`--json` stdout is one document.** `routeLogsToStderr` of `@underpost/runtime/logging` moves every terminal
   transport of the process to stderr, those created before it too. The CLI calls it before any action whose
   options include `--json`. Human output does not change.
4. **Vendored tarball freshness is its own fact.** `vendoredArtifactsFactory` packs each vendored workspace and
   compares name, version and SHA-512 integrity with the image lockfile entry: `current`, `stale`, `missing` or
   `unverified` (no SHA-512 integrity to compare). Each row also carries the source identity: directory, commit and
   whether the directory has uncommitted changes. The runtime map prints each row; the image context refuses any
   status other than `current`. Lock consistency (`matchesPlan`) stays a separate field.

## Alternatives considered

- **Archive codec as application code.** Core and Cyberia read archives too: three copies.
- **Archive codec stays in Core.** The application keeps a Core dependency, or loses staged restores.
- **A Runtime provider that imports Core.** It inverts the boundary and brings Core back into the application.
- **Drop the optional peer on the Builder.** A second mechanism for one provider, and npm stops checking the range.
  With decision 2 no application tree has the edge.
- **Mark a dirty source `unverified`.** It refuses every local image build during development. The release manifest
  already requires an exact commit; the map reports `dirty` beside the status.

## Consequences

- The runtime package exports one more subpath and declares one optional peer. Its projection lockfile and every
  image lockfile that vendors it were relocked.
- An application created before this change keeps `underpost` in its manifest until it updates its template.
- A script that read log lines from the stdout of a `--json` command reads them from stderr.
- The runtime map packs each workspace once per run, in a scratch directory it removes.

## Verification

- `packages/underpost-runtime/test/mongo-archive.test.js`: a hand-encoded archive, plain, gzip and byte by byte; the
  refusal of a non-archive before any codec loads; the provider message when `bson` is absent (skipped in the engine
  workspace, which has `bson`).
- `packages/underpost-runtime/test/logging.test.js`: a logger created before `routeLogsToStderr` moves to stderr.
- `test/underpost/integration/application-template.test.js`: the template manifest has no `underpost`, the Builder
  is a development dependency only, and no template file imports Core.
- `test/underpost/integration/cli-json-output.test.js`: `package --export --json` and
  `package --application-template --json` parse as one document; a refusal keeps stdout empty.
- `test/underpost/integration/vendored-artifacts.test.js`: same bytes are `current` and stable; other bytes of the
  same version are `stale` and the image context refuses them; another version, no entry and no SHA-512 integrity.
