# ADR 0049 — A release group carries the components of its release

## Status

Accepted for the code on 2026-12-22. No node has run the Express baseline yet. It amends the release group of
[ADR 0030](0030-private-release-manifest-and-control-plane-source.md) and the build policy of
[ADR 0031](0031-connected-private-release-builds.md).

## Context

- Only `dd-cyberia` could run a private release. The release group had one fixed graph: the engine, the
  runtime-indexes Job, the content release, the game server and the game client. A group without one of them could
  never reach `verified`.
- The deploy ran `deploy/<deploy-id>/release-group.sh`. No other deploy had one, and `deploy/target.sh` already chose
  between a product script and a generic script for every other host operation.
- The platform runtime had a second id for the same runtime.
- The Express catalog declared no build endpoints and no Node pin, so the build policy of an Express deploy refused it.
  Its Dockerfile downloaded Node without a checksum and ran `npm install`.

## Decision

1. **One runtime id.** `express` is the id of the platform runtime. `PLATFORM_RUNTIMES` of
   `packages/underpost-runtime/src/catalog.js` is the one table of platform runtimes, with their catalogs and
   modules. No other id names the runtime.
2. **The scope of a group.** A group records `scope`: the components it carries. The group of a release carries the
   image of each component of its manifest, and the step components that its catalog declares in
   `capabilities.releaseGroup.components`. A step of a component outside the scope does not exist in the group. A step
   that depends on one takes the dependencies of that step. A group always carries `engine`. A group recorded without a
   scope carries every component, so the records written before this decision read as before.
3. **The release group capability.** A deploy runs a private release only when its catalog declares
   `capabilities.releaseGroup`. The Express runtime declares `{ components: [] }`, so a deploy without a product
   catalog, or a product that runs the Express runtime without naming it, carries the engine only. Cyberia declares
   `{ components: ['data', 'content'] }`. The plan refuses a deploy without the capability.
4. **One script resolution.** `release-group` is a host operation of `deploy/target.sh`, as `deploy`, `init`,
   `package`, `state` and `sync-deploy` are. `private-release deploy` runs `deploy/target.sh <deploy-id>
release-group`. It runs `deploy/<deploy-id>/release-group.sh` when the product owns one, else
   `deploy/lib/generic/release-group.sh`.
5. **The Express baseline.** The generic script runs the engine steps of the group. It verifies the release, checks the
   deploy state, plans the group, records the restore point, resolves, builds and distributes the engine, then
   configures it. The rollout checks each pod against the deployment before the traffic moves. Every public route of
   `conf.server.json` must then answer. A failure after the traffic switch routes back to the colour that served. The
   script refuses the content release flags.
6. **Shared colour helpers.** `live_colour`, `serving_colour` and `wait_for_http` are in `deploy/lib/host.sh`. They
   have no Cyberia content concept.
7. **The Express build policy.** The Express catalog declares the build endpoints and the Node distribution of each
   platform, with its SHA-256. A product that runs the Express runtime takes each pin it does not declare itself. The
   Dockerfile checks the Node archive against the pin and runs `npm ci` on the lockfile of the workload source.

## Alternatives considered

- **An alias for the second id.** It keeps two ids for one runtime, so every reader must normalize them.
- **A script path in the catalog.** It gives a second rule beside `deploy/target.sh` for the same choice.
- **A generic copy of the Cyberia deploy script.** It keeps the content stages of one product in every deploy.

## Consequences

- A new Express deploy needs its configuration only. It needs a project script only for steps that the engine does
  not have.
- The Cyberia path runs the same steps as before. Its group records the scope `engine, data, content, server, client`,
  or the same scope without `content` when it keeps the content release that serves.
- A configuration that names another id for the Express runtime no longer loads. The code must reach the nodes
  before the renamed configuration.

## Verification

- `test/underpost/unit/release-group.test.js`: a group of the engine alone reaches `verified`, a group without a scope
  reads as before, and the plan refuses an unknown component or a scope without the engine.
- `test/underpost/unit/express-release-group.test.js`: the order of the generic script, its start flags, its route
  back to the colour that served, its refusal of the content release flags, and the scope of `dd-core` and
  `dd-cyberia`.
- `test/underpost/unit/prepare-host.test.js` and `test/underpost/unit/generic-target.test.js`: `release-group` is a
  generic operation, and the generic script runs without `sudo` or a login shell.
- `packages/underpost-runtime/test/catalog.test.js`: the release group capability and the Express pins.
