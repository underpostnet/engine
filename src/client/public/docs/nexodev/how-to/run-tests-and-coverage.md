# Testing and Coverage

Every test run — a laptop, a CI container, a pod on the cluster — goes through
`underpost test`. There is one runner (Vitest), one project table
(`packages/underpost-cli/src/server/build/testing.js`), and one coverage output (`coverage/lcov.info`).

---

## Layout

The filesystem answers one question: **which domain owns this behaviour?** The
project table answers the other: **when does this test run?** The directory is
`test/<domain>/<level>/`, and it is the selector — nothing enumerates test files
by name, and no directory name carries an execution order.

```text
test/
  underpost/                         engineering platform: CLI, delivery, infrastructure
    unit/
    integration/                     platform APIs over a real server and database
      security/                      SELinux, systemd units, SOPS secret store, Socket audit
      network/                       WireGuard edge transport
      cluster/                       instance clustering, node placement
      ingress/                       gateways, ingress, routes, traffic plans
      observability/                 monitoring, deploy monitor, events, remediation
    audit/                           whole-tree platform invariants
    e2e/                             public routes and the menu journey in a real browser
      scenarios/                     event rehearsals (`node bin event`, never collected)
  object-layer/                      canonical identity, lifecycle, render, purge
    unit/
    support/                         the cross-language identity vectors
  item-ledger/                       registration, indexing, ownership, provenance
    unit/
    integration/                     against a live EVM
  cyberia/                           runtime, studio, engine and CLI
    unit/
    integration/                     content releases on a real MongoDB, the product CLI
    e2e/                             the human journey and WebSocket load on a running stack
    support/                         procedural content, engine and skin fixtures, saga content, player sessions
  cryptokoyn/unit/                   wallet identity, signatures, account record
  ecosystem/                         the relationships between domains
    contract/                        API contract, cross-domain reads, docs and structured data
    integration/                     what one domain publishes and another serves
  support/                           platform helpers: mongod, binaries, shell harness

cyberia-hardhat/test/                Solidity contracts (delegated, see below)
```

A domain only carries the levels it needs. MongoDB and the blockchain are
integration boundaries, not domains: a Cyberia content release on a replica set
is `cyberia/integration`, and ItemLedger against a chain is
`item-ledger/integration`.

`test/support/` holds only what a platform suite uses: every repository ships it. A
helper that only one domain uses lives in `test/<domain>/support/`, so it ships only
with that domain. The catalog unit test fails on a helper in `test/support/` that no
platform suite uses.

`test/underpost/e2e/scenarios/` holds the rehearsals `node bin event <id> --e2e-test`
loads. They break real hosts, so no project collects them; `EVENT_E2E.scenarioDirectory`
in `packages/underpost-cli/src/cli/event.js` is the only thing that names that directory.

---

## Domains

| Domain         | Owns                                                                 |
| -------------- | -------------------------------------------------------------------- |
| `underpost`    | Shared CLI, infrastructure, delivery, operational platform behaviour |
| `object-layer` | Canonical registry and protocol: identity, lifecycle, render, purge  |
| `item-ledger`  | On-chain registration, indexing, ownership and provenance            |
| `cyberia`      | Runtime, Game Studio, engine, CLI, content and releases              |
| `cryptokoyn`   | CKY finance hub: wallet surface and account record                   |
| `ecosystem`    | Cross-domain contracts and integration boundaries                    |

A test that verifies a relationship between two domains belongs to `ecosystem`,
never to whichever domain is under development.

---

## Levels

| Level         | Guarantees                                                                    |
| ------------- | ----------------------------------------------------------------------------- |
| `unit`        | Business logic, every collaborator in memory. No database, process or browser |
| `integration` | One real boundary: a database, a spawned process, a served API, a binary      |
| `contract`    | The interface between independently owned components                          |
| `e2e`         | A complete workflow, through a real browser or a running server               |
| `audit`       | Platform, security and operational invariants over the whole tree             |

Each level up gives a different guarantee, never the same assertions again. A
unit test proves the logic; the integration test above it proves the boundary;
the contract test proves the interface; the end-to-end test proves the journey.
A temporary directory is not a boundary: a suite that writes a fixture under
`mkdtemp` is still a unit test.

---

## Selectors

Each domain and level pair is a Vitest project. The project id is
`<domain>:<level>`, and `<domain>:<level>:<area>` where a level runs in ordered
areas, so a selector needs no second lookup table.

| Selector                        | Runs                                          |
| ------------------------------- | --------------------------------------------- |
| `cyberia`                       | every Cyberia project                         |
| `cyberia:unit`                  | one project                                   |
| `underpost:integration`         | the five ordered areas                        |
| `underpost:integration:ingress` | one area                                      |
| `ecosystem:contract`            | the cross-domain contracts                    |
| `item-ledger:contract`          | `cyberia-hardhat/test` — delegated, see below |
| `all`, or no argument           | every project                                 |

```bash
underpost test                          # every project, in order
underpost test underpost,ecosystem      # the platform and the contracts between domains
underpost test underpost:integration:ingress  # one area
underpost test cyberia:unit --grep shape      # one project, filtered by test name
underpost test item-ledger:contract     # Solidity contracts, on Hardhat's EVM
underpost test --watch --no-coverage    # local iteration
underpost test --list                   # what a selector resolves to
underpost test --footprint balanced     # two workers, on a machine with capacity to spare
underpost test --diagnose               # peak memory and CPU of each batch
```

An unknown selector fails with the list of valid ones. A mistyped selector must
never produce a green run over zero tests.

---

## Changed-source selection

`--changed` runs what a change can break, and nothing else. The mapping from a
source path to the domains it reaches is `TEST_IMPACT` in
`packages/underpost-cli/src/server/build/testing.js` — one table, read by the CLI and by CI alike.

```bash
underpost test --changed                # the working tree and the index, against HEAD
underpost test --changed origin/master  # everything a branch changed
underpost test --changed --print        # print the selector instead of running it
```

The model is deterministic, not a dependency graph:

| Change                              | Selects                                               |
| ----------------------------------- | ----------------------------------------------------- |
| `src/projects/cyberia/…`            | `cyberia`                                             |
| `src/api/object-layer/…`            | every domain that reads the protocol, and `ecosystem` |
| `packages/underpost-cli/src/server/domain/…`               | `ecosystem` and every product domain                  |
| `packages/underpost-cli/src/server/network/…`, `deploy/…`  | `underpost`                                           |
| `vitest.config.js`, `test/support/` | `all` — it decides how everything runs                |
| anything the table does not map     | `all`                                                 |

An incomplete model over-tests; it never under-tests. A path no rule matches
widens to every domain rather than selecting none.

---

## Execution order

Order is execution policy, so it lives in the project table and never in a
directory name. The runner splits a selection into batches and runs them one at
a time, in ascending `groupOrder`. A lower group completes before a higher group
starts. In the `ci` footprint, Vitest sequences the groups itself, and equal
values run in parallel.

```text
groupOrder  1        2                    3                   4…8                      9              10
            audit    every :unit project  ecosystem:contract  security → network →     integration    e2e
                                                              cluster → ingress →      projects
                                                              observability
```

A gateway assertion that fails because SELinux denied a bind is a security
failure surfacing at the ingress layer, so the lower area has to have run — and
passed — before the higher one is worth reading.

Unit and contract projects can run their files in parallel (`parallel: true`).
Every other project runs its files one at a time: those suites bind ports, drive
databases, spawn processes or read the deploy tree, and cannot share a worker.
The footprint decides if a parallel project uses that permission.

> `groupOrder` starts at 1, never 0. Vitest routes a project left on the
> default `0` with a single worker into a bucket it appends _after_ every
> ordered group — which silently runs the first project last.

---

## Batches and footprints

`underpost test` runs the full suite on a small workstation without exhausting
its CPU or memory. Every batch runs in a fresh Vitest process. When the process
exits, the operating system releases its memory, so the next batch starts clean.
The runner itself only starts processes and records what happened.

```text
node bin test
  → execution plan           testExecutionPlanFactory, packages/underpost-cli/src/server/build/testing.js
  → batch 1 → fresh Vitest process → blob → exit
  → batch 2 → fresh Vitest process → blob → exit
  → …
  → merge → final test report, coverage/lcov.info, coverage/<key>/, coverage threshold
```

The footprint sets how much of the machine a run can use:

| Footprint        | Batch                   | Workers        | Files of one project              | Concurrent tests |
| ---------------- | ----------------------- | -------------- | --------------------------------- | ---------------- |
| `safe` (default) | one project per process | 1              | one at a time                     | 1                |
| `balanced`       | one project per process | 2              | together where `parallel` permits | 2                |
| `ci`             | the whole selection     | Vitest default | together where `parallel` permits | Vitest default   |

```bash
underpost test                          # safe: one project after another
underpost test --footprint balanced     # a machine with capacity to spare
underpost test --footprint ci           # a CI runner that owns its machine
```

`safe` puts machine stability before speed. The core count of the machine is
never a local default. The footprint reaches Vitest through
`UNDERPOST_TEST_FOOTPRINT`, so a direct `npx vitest run` also applies `safe`.

### The host budget

A local footprint also sets a budget, a share of the host for each batch. The
runner reads the memory and CPUs of the host, or the limit of its container,
and logs the budget when the run starts.

| Footprint        | Memory of one batch | Host reserve | Threads    | Priority  |
| ---------------- | ------------------- | ------------ | ---------- | --------- |
| `safe` (default) | 30%                 | 5%           | 50% of CPU | `nice 10` |
| `balanced`       | 50%                 | 3%           | 75% of CPU | `nice 5`  |
| `ci`             | no limit            | no limit     | no limit   | unchanged |

- The runner samples the process tree of the batch four times a second. When the
  tree holds more memory than its share, the runner stops the batch with
  SIGKILL.
- When the available memory of the host falls below the reserve, the runner
  also stops the batch. The cause can be another application. The reserve keeps
  the desktop responsive in all cases.
- The batch starts at the lower priority. Every process that it starts gets
  the same priority.
- `GOMAXPROCS` limits the threads of esbuild. A value that you set wins.
- `UNDERPOST_MEMORY_RESERVE_MB` replaces the reserve share with a fixed amount: a
  whole number of MB below the memory of the host. Another value stops the run.
  The run logs a reserve that differs from the share. A lower reserve gives the
  batch memory that the rest of the host needs; it does not show that the batch
  fits. The shares are the resource profiles of
  `packages/underpost-cli/src/server/runtime/resource-governor.js`, which the client build uses too.

A stopped batch gets the status `over-budget`. The report gives the memory that
the runner measured. The run continues with the next batch, and the run fails.

### The run directory

Each run writes to `.vitest/test-runs/<run-id>/`:

```text
.vitest/test-runs/20260930T180855.123Z-4242/
  manifest.json          selector, footprint, batches, the status of each batch and of the merge
  blobs/batch-001.blob   results and raw coverage of batch 1
  blobs/batch-002.blob
  results/batch-001.json test results of batch 1, as JSON
  logs/batch-001.log     everything batch 1 wrote to the console
  logs/merge.log         the output of the merge
```

The runner keeps the five newest runs. It deletes older runs before a new run
starts. `manifest.json` records each batch before it starts and after it ends.
An interrupted run leaves the batches it did not reach as `pending`, so a resume
can continue from the manifest.

### Failures

A failed batch does not stop the run. The runner records it and continues with
the next batch. After the last batch, the merge builds the final report from
every blob. The run passes only when every batch and the merge passed.

| Status        | Meaning                                                            |
| ------------- | ------------------------------------------------------------------ |
| `passed`      | The batch passed.                                                  |
| `failed`      | Tests failed. The batch wrote its report.                          |
| `error`       | The runner failed before it wrote a report.                        |
| `killed`      | SIGKILL stopped the batch, often the kernel out-of-memory killer.  |
| `signaled`    | Another signal from outside stopped the batch.                     |
| `over-budget` | The runner stopped the batch at its memory budget or host reserve. |
| `timeout`     | The batch ran longer than `--batch-timeout` minutes.               |
| `interrupted` | The operator stopped the run. The next batches stay `pending`.     |
| `skipped`     | A delegated project whose directory this tree does not ship.       |

At the end, the runner prints one row per batch: the batch, its projects, status,
exit code, signal and duration. A killed batch writes no blob, so the merge of
the other batches can pass. The run still fails.

When the run fails, the runner then prints what went wrong:

- Each failed test, with its project, file and error. A suite that fails to load
  is one failure.
- For a batch that wrote no results (killed, over-budget, timeout, error), the
  end of its log. An over-budget batch also gives its reason.
- For the merge, the failed coverage threshold, or the end of its log.

Read `logs/` and `results/` in the run directory for the complete output. On
GitHub Actions, the runner also writes one annotation for each of the first ten
failed tests, and the report to the job summary.

Ctrl+C stops the running batch and the run. A second Ctrl+C sends SIGKILL. When
a batch ends, the runner kills every process the batch left behind.

Vitest keeps the modules it transformed in `node_modules/.vitest-cache` between
runs. A cached module does not see a directory added after the cache was written:
a new `src/api/<api>/` directory then fails with `Unknown variable dynamic import`.
Run `npx vitest --clearCache` once, then run the tests again.

### Diagnosis

`--diagnose` adds the peak resident memory and the CPU time of each batch to
the manifest and to the final table. The runner samples them from `/proc`, for
the batch process and all its descendants. It also passes `--logHeapUsage` to
Vitest and `DEBUG=vitest:coverage` to each process, which logs the time of each
coverage step. Use it to find the project that exhausts a machine, not on every
run.

---

## Workflows

| Stage            | Runs                                                                       |
| ---------------- | -------------------------------------------------------------------------- |
| Local change     | `npm run test:changed` — the affected domains only                         |
| Pull request     | the same selection, from the merge base, with the coverage gate            |
| Push to `master` | the platform, the contracts and every product domain, with the gate        |
| Release          | the above, plus the delegated contract suites and the infrastructure audit |

End-to-end and audit projects stay small and separately addressable. They are
not the regression mechanism: a behaviour that a unit or integration test can
prove is proven there.

---

## Delegated projects

A project with a `delegate` in the table runs on its own runner instead of as a
Vitest project, as a batch of the last group. `item-ledger:contract` is one: Hardhat
owns Solidity compilation and the EVM the suites run against, so Vitest cannot
collect them.

The project compiles with `hardhat build`, then runs the suites — plain
`node:test` files — on Node's own runner rather than through `hardhat test`.
Hardhat pins a reporter with no machine-readable output; Node's runner composes
reporters, so one run prints readably and emits the JUnit XML the dashboard
ingests.

A delegated project whose directory is absent is skipped with a warning rather
than failing: `item-ledger:contract` runs in the nested `cyberia-hardhat`
checkout, and a tree without it has no contract suites.

Solidity coverage is Hardhat's own instrumentation and is not merged into
`coverage/lcov.info` — run `npm run coverage` in `cyberia-hardhat/` for it.

---

## Product contexts

A product owns the test projects in the directories its catalog lists in
`templatePaths`. The product template ships these paths and the base template
drops them. `dd-cyberia` lists `test/cyberia`, `test/object-layer`,
`test/item-ledger` and `test/cryptokoyn`, so it owns every project in them.

A project that no product owns ships with the base template, so the base
template must also carry the sources of that project. The catalog unit test
fails when a project tests sources that the base template drops.

A product project runs only in its product context. The context is active when
the product catalog is present and `package.json` declares every package the
catalog pins in `packageDependencies`.

| Checkout                                          | `dd-cyberia` context                                                  |
| ------------------------------------------------- | --------------------------------------------------------------------- |
| Engine repository                                 | inactive, unless the run names the product with `--product-context`   |
| `node bin/build dd-cyberia --coverage` (CI build) | active: the build installs the catalog pins before it runs the suites |
| `engine-cyberia` repository                       | active: the product manifest declares the pins                        |

Outside its context, `node bin test` skips the product projects and logs a
warning with the missing packages. To run them in an engine checkout, name the
product:

```bash
node bin test cyberia --product-context dd-cyberia
node bin test ecosystem --product-context dd-cyberia
```

The context of a named product is active when the checkout holds each package
the catalog pins, at a version of its range. The run reads `node_modules` and
changes no manifest and no lockfile. When a pin is absent, the run is refused
and prints the command that installs the pins with no change of the manifest.
`UNDERPOST_PRODUCT_CONTEXT=dd-cyberia` in the shell gives the same context.

A platform suite that loads a product module gates only that part, with
`cyberiaContext` from `test/support/product-context.js`. Import the product
module only when the context is active: a static import fails before the skip
applies.

```js
const { AtlasSpriteSheetService } = cyberiaContext
  ? await import('../../../src/api/atlas-sprite-sheet/atlas-sprite-sheet.service.js')
  : {};

describe.skipIf(!cyberiaContext)('the render of a definition', () => {
  // …
});
```

---

## Coverage

`@vitest/coverage-v8` replaces `c8`. The reporters are `text` (local),
`lcovonly` (Coveralls), `json` (merging across CI jobs) and `html` (the report a
deploy publishes). `lcov.info` and `coverage-final.json` are written to
`coverage/`, so `coveralls < ./coverage/lcov.info` is unchanged; the HTML report
is written to `coverage/<key>/`, where `key` is the domains the selection spans
joined with `-` — `node bin test underpost,ecosystem` writes
`coverage/underpost-ecosystem/`, `node bin test cyberia` writes
`coverage/cyberia/`, and a run that spans every domain writes `coverage/all/`.
Two selections never overwrite each other's report on a host that publishes both.

Coverage is scoped to the files a run actually loads rather than all of `src`.
The client bundles and generated assets under it are shipped, not executed by
any suite, and instrumenting them would report a floor no test can move.

Each batch measures the sources of the whole selection, not only those of its
own project. A source that another project loads counts as it does in one
process. A batch writes no coverage report: its blob holds the raw coverage, and
the merge writes every report once. `COVERAGE_ENFORCE` and `COVERAGE_MIN` gate
only the merge, because a batch holds partial coverage. The runner deletes
`lcov.info` before the first batch, so Coveralls always reads the merge of the
last run.

### Floor, target and the Coveralls status

`UNDERPOST_TESTING` (`packages/underpost-cli/src/server/build/testing.js`) holds two numbers:

| Value               | Percent | Effect                                                  |
| ------------------- | ------- | ------------------------------------------------------- |
| `coverageThreshold` | 80      | A gated run fails below it, on line coverage.           |
| `coverageTarget`    | 90      | The aim. It never fails a run; it ends the yellow band. |

The reports colour coverage below 80% red, from 80% to 90% yellow, and from 90% green.

Coveralls computes its own percentage: covered lines and covered branches over all
lines and branches, so it reads lower than the line coverage. Its commit status
`coverage/coveralls` comes from the repository settings on coveralls.io, not from a
workflow. Set these in each repository that reports to Coveralls:

- **Coverage threshold for failure**: `80`. A build below 80% fails.
- **Coverage decrease threshold for failure**: `100`. A drop above 80% does not fail.

### The client docs block

A client declares its whole documentation surface in `conf.client.json`, under
`docs`:

```json
"docs": {
  "canonical": true,
  "typedoc": {
    "name": "CYBERIA Online",
    "entryPoints": ["./src/server", "./src/api"],
    "out": "./public/studio.cyberiaonline.com/docs/",
    "readme": "./src/client/public/docs/cyberia/overview/index.md"
  },
  "coverage": [
    { "id": "cyberia", "label": "Cyberia coverage", "suite": "cyberia" },
    { "id": "hardhat", "label": "Hardhat coverage", "path": "./cyberia-hardhat" }
  ],
  "references": ["./src/client/public/docs/cyberia"],
  "integrations": {
    "object-layer": "https://objectlayer.org/",
    "item-ledger": "https://itemledger.com/"
  }
}
```

- `typedoc` overrides the engine default `typedoc.json`, the only TypeDoc file
  the engine keeps. A product declares its own options here.
- `references` names the domain directories the client publishes, each one
  `src/client/public/docs/<domain>`. `node bin/build <deploy-id>` copies only these
  into the deploy repository. The build reads them to any depth. A document's
  path is its identity, `<domain>/<category>/<slug>`: the build publishes it at
  `/docs/<domain>/<category>/<slug>.md` and writes the navigation to
  `/docs/manifest.json`. The navigation names the domains the client's `/docs` view
  navigates: `DOCS_VIEWS` of `packages/underpost-cli/src/server/build/docs.js` declares them per client,
  and every domain has exactly one view.
- `integrations` names the application root of each domain the client links to
  but does not publish. A link into that domain opens in that application's
  `/docs` view. `test/ecosystem/integration/domain-landing.test.js` fails on a link
  that no published domain and no integration serves.
- `canonical` marks the one client whose merged options `node bin/build <deploy-id>`
  writes to the product repository root as `typedoc.json`.
- `coverage` declares the HTML reports the client publishes.

A client with a `docs` block also publishes the API view, `/api-docs`. The runtime
that mounts the APIs builds its OpenAPI document at startup and serves it at
`/api/v1/openapi.json`. The document covers every route the host serves from its
own authority: each API in `apis` that `consumes` does not name, and the routes of
each `apiExtensions` entry.

A route documents its method, path parameters, JSON body and auth guard by itself.
A `#swagger` comment in its router adds the rest. Each line sets one OpenAPI value
with a JavaScript literal:

```js
/*
  #swagger.summary = 'Create user'
  #swagger.path = '/user'
  #swagger.method = 'post'
  #swagger.requestBody = {
    required: true,
    content: { 'application/json': { schema: { $ref: '#/components/schemas/userRequest' } } },
  }
*/
```

A comment that sets `path` and `method` describes that operation. Its `path` can
also name one value of a path parameter, such as `/user/auth` of `/user/{id}`. Any
other comment sets document fields, such as `#swagger.components.schemas.<name>`.

The `/docs` view authorizes the API view with the session token of the app. Swagger
UI then sends the token on each operation of a bearer scheme. When the app writes a
new token at login, refresh or logout, the view authorizes again. A login in the API
view logs the app in, as the login form does, so the app and the API view keep one
session.

### The TypeDoc site

The TypeDoc site of a client is served at `/docs/engine/<version>/`. A full
production build generates it. Every other build keeps the site that was last
published, and logs when there is none. `--docs` changes this:

```bash
node bin client <deploy-id> --docs build        # generate and publish it in this build
node bin client <deploy-id> --docs-only         # only the documentation, no client assets
node bin client <deploy-id> '' <host> / --docs watch   # development preview of one client
node bin client <deploy-id> --env production --docs skip
```

TypeDoc is not a dependency of the engine. Only a client with a `docs` block runs
it. The task fetches `typedoc@latest` with `npm exec`, and npm keeps it with its
TypeScript peer in the npm cache. The fetch needs the npm registry.
`UNDERPOST_TYPEDOC_PACKAGE` sets another spec, such as `typedoc@0.28.20`. The run
record and the client bundle record the TypeDoc version that built the site.

A watch builds no client assets and publishes nothing. It runs the preview of one
client at `/docs/engine/preview/`, and TypeDoc rebuilds it on every change. Ctrl+C
(SIGINT) or SIGTERM stops TypeDoc and removes the preview. A preview never
replaces a published version, and a zip build leaves it out.

TypeDoc runs in its own process, in the `heavy` resource profile:

- One TypeDoc runs on the host at a time. Another waits and logs `TASK_DEFERRED`
  with the holders of the lock. A TypeDoc that outlives its build keeps the host
  until it ends: the log shows its holder as not alive, with its process group.
- It starts only when the host can give it, above its reserve, the memory that
  its resource history asks for. Otherwise the build logs `TASK_REJECTED`, with
  the memory that is available.
- Where systemd manages the host, TypeDoc runs in a transient scope, and the
  kernel enforces its memory limit. The log shows the limits that the kernel
  reports. Elsewhere, the runner samples the process and stops it at its budget.
- V8 gets 80% of the budget as its heap, so TypeDoc collects garbage before the
  limit stops it. The heap in the log is that limit, not a measurement.

Each client keeps the resource history of its TypeDoc workload in
`docs/engine/.typedoc-run.json`. A workload is one set of TypeDoc options and the
program that they compile; a change of either starts a new history.

- A completed run records its peak memory. In a scope the kernel reports it
  (`memory.peak`) for every process of the workload, and the log names the source
  `kernel`. Elsewhere the runner samples the RSS of the process tree (`sampled`).
  A run that ends before its first sample has no peak (`unmeasured`).
- A run that the memory limit stopped records only that the workload needs more
  than that limit.
- A run that host pressure, a timeout or an operator stopped records nothing about
  the memory.
- The next run asks for the larger of the peak and that limit, plus 25%.

The scope also asks for a CPU quota. The kernel enforces it only when the systemd
manager has the `cpu` controller. A user manager often gets `memory` and `pids`
only, until an administrator delegates `cpu` to it (a `Delegate=` drop-in for
`user@.service`). Without the controller, the log shows `quotaUnavailable` and the
priority that applies instead, such as `nice 10`. A priority is not a quota.

TypeDoc writes to a staging directory. The site replaces the published one only
when it is complete, so a failed, stopped or killed run keeps the published site.
The next run removes what a killed run left, and restores a version that an
interrupted replacement moved away. A new version appears in one rename. A
replacement of the same version takes two renames: for that moment the path is
absent. Documents and coverage reports are published per folder in the same way.

A full build rebuilds the client root in place. It keeps `docs/engine` and the
roots of other clients below it. An interrupted full build leaves the client
incomplete until the next build.

At the end, the build logs `Client build`: the wall time, the CPU time of the
build process with the average cores it gives, and its peak RSS. Each TypeDoc
result adds the same values for its run, with the limits that it ran under.

`UNDERPOST_RESOURCE_ISOLATION=required` refuses a task that the kernel cannot
limit. `off` uses the sampling runner only. A lower `UNDERPOST_MEMORY_RESERVE_MB`
admits a task with memory that the rest of the host needs, and the build logs
`RESOURCE_RESERVE_OVERRIDE`. A failure of a requested build (`--docs build`,
`--docs-only`, `--docs watch`) fails the command. In `auto`, the build logs the
failure and continues.

### Publishing the HTML reports

Each `coverage` entry is one report, served at `/docs/coverage/<id>` and offered
as one entry of the docs menu:

- `suite` names a selection; the report is the one `node bin test <suite>` writes
  to `coverage/<key>/`. A deploy shows the run it names, never the last run a host
  happened to make: `dd-core` declares `underpost,ecosystem` — the `coverall.ci.yml`
  selection — and `dd-cyberia` declares `cyberia`.
- `path` names another tree that produces its own report under `coverage/`
  (`html/`, `lcov-report/` or flat) — Hardhat's Solidity coverage, from
  `npm run coverage` in `cyberia-hardhat/`.

The reports are produced by the build stage and travel with the deploy artifact;
no workload container ever runs a test runner to obtain one.

- `node bin/build <deploy-id> --coverage` runs `node bin test <suite>` for every
  suite the deploy ids' reports name, then assembles the template. Without the
  flag, whatever the run directories already hold is bundled as-is.
- `node bin/build <deploy-id> --channel private --source-sync` runs the same suites. It pushes
  `engine-<id>-private`, the source a sync deploy runs (`deploy/target.sh dd-core sync-deploy`
  runs `engine-core-private`), so that source carries the reports of its own run. A
  failed suite stops the publish.
- `--no-coverage` runs no suite. The build bundles the reports the run directories
  already hold, and a report the run directories do not hold is not bundled.
- Assembly copies each report into the artifact at `docs/coverage/<id>`, which
  is published with the deploy source (`engine-<id>` / `engine-<id>-private`).
- The client build (`node bin client <deploy-id>`) publishes each report at
  `/docs/coverage/<id>`, preferring the run output over the bundled artifact.
  When neither is present it writes a static "report unavailable" page naming
  the command that produces it.

A container that generated its own report would spend minutes of its build phase
on a test runner, and every expected non-zero exit of the suite latched
`container-status=error`, failing a healthy rollout at the deployment monitor.

---

## Migrating a Mocha suite

`globals: true` keeps `describe`, `it` and the hooks global, and Chai stays the
assertion library, so most files move unchanged. Four things do not:

| Mocha                                             | Vitest                                                    |
| ------------------------------------------------- | --------------------------------------------------------- |
| `before` / `after`                                | `beforeAll` / `afterAll`                                  |
| `describe(name, function () { this.timeout(n) })` | `describe(name, { timeout: n }, () => {})`                |
| `this.skip()` inside a test                       | destructure the context: `it(name, ({ skip }) => skip())` |
| `this.skip()` inside a hook                       | `describe.skipIf(condition)(...)` — skips at collection   |
| `.mocharc.json` `spec` + `c8 --exclude` arrays    | a project per domain and level                            |

`this` is not a suite context in Vitest: an arrow function is safe everywhere,
and a `function ()` callback gains nothing.

---

## In-cluster execution

Two ways to run on the cluster, both writing Allure results to the same claim
the dashboard reads.

**Inside an existing deployment's pods** — `--deploy-list` execs into every pod
of each deploy and re-enters as `underpost test <suite> --itc`. `--itc` means
"this is the execution context; run here" and is what stops the recursion.

```bash
underpost test underpost:integration --deploy-list dd-core,dd-cyberia --namespace default
```

**As a Job** — for a run that owns its lifetime and outlives no pod.

```bash
underpost test underpost:integration --job --image underpost/engine:v4.5.0
underpost test --job --image underpost/engine:v4.5.0 --dry-run   # print the manifest
```

The Job carries `backoffLimit: 0` and `restartPolicy: Never`: a test run is a
diagnostic, and a crash loop would hide the failure it exists to report.

---

## Allure dashboard

```bash
underpost test --dashboard                              # NodePort 32350
underpost test --dashboard --host nexodev.org           # also routed at /allure
underpost test --dashboard --dry-run                    # print the manifests
```

`--dashboard` applies a PVC, the report server, a NodePort Service, and — when
`--host` is given — an HTTPProxy that rides the certificate already issued for
that host instead of needing one of its own.

The server watches the results directory rather than being pushed a report, so
a Job that writes its results and exits needs no callback and no ordering
against the dashboard's own lifecycle. `--allure` on any run writes into it.

```text
underpost test --allure ──▶ allure-results/ ──▶ allure-pvc ──▶ allure ──▶ /allure
   (local, pod, or Job)                          (shared)      (watches)   (dashboard)
```

Allure is a reporter and a static report server: no operator, no CRDs, and
nothing to install ahead of the tests. Testkube would add in-cluster scheduling
and run history on top, at the cost of a Helm-installed control plane; the Job
path above covers dynamic triggering without it.

---

## CI

| Workflow                                 | Push to `master`                                                       | Pull request                    |
| ---------------------------------------- | ---------------------------------------------------------------------- | ------------------------------- |
| `coverall.ci.yml`                        | `underpost,ecosystem`                                                  | `--changed` from the merge base |
| `coverall.cyberia.ci.yml`                | `underpost,ecosystem,object-layer,item-ledger:unit,cryptokoyn,cyberia` | `--changed` from the merge base |
| `pwa-microservices-template-test.ci.yml` | no selector: every suite the repository carries                        | —                               |
| `npmpkg.ci.yml`, `engine.ci.yml`         | no selector, on the assembled tree, before its push                    | —                               |

The workflows run the default `safe` footprint. A workflow on a large runner can
pass `--footprint ci`: one process for the whole selection.

A pull request resolves its selector with `node bin test --changed <base> --print`,
so CI reads the same impact model the CLI does and no workflow carries a path
list of its own. A push to the release branch runs the broad selection with the
coverage gate: fast feedback is a pull-request concern, and it never replaces
release validation.

`coverall.ci.yml` is the one job that runs the suites of an engine pull request.
The Node 26 lane of `pull-request.ci.yml` installs and loads the native packages
only, and `pwa-microservices-template-test.ci.yml` skips the engine.

The platform job measures the platform and the contracts, and the cyberia job the
whole tree, so the two badges read the same metric over the surfaces each product
ships. The base template drops the test directories of every product; the
projects of a product then match no files, which is not an error as long as
another project has some.

The `cyberia-hardhat` repository runs its own workflow,
`cyberia-hardhat.test.ci.yml`, on Hardhat's own tasks and its own lockfile. In the
engine workspace, `underpost test item-ledger:contract` is the entry point.
