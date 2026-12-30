# Deploy a Cyberia release

The deploy procedure: what a bootstrap does, what a normal deploy does, the stages it runs
through, the game server topology it lands on, and how to verify the result.

## Bootstrap and normal deploys

| Operation                             | Bootstrap (explicit, `--confirm <deploy-id>`)        | Normal deploy                    |
| ------------------------------------- | ---------------------------------------------------- | -------------------------------- |
| Create databases, indexes             | yes                                                  | idempotent only                  |
| Seed or import content                | yes                                                  | into a new release database only |
| `cyberia content object-layer --drop` | yes                                                  | never                            |
| `cyberia content workspace drop`      | yes; keeps player records unless `--include-runtime` | never                            |
| `cyberia instance snapshot --drop`    | yes                                                  | never                            |
| Touch player or runtime state         | only with `--include-runtime`                        | never                            |

The first deploy on the release layout has no active release: the new pod serves the workspace
until Stage G promotes the first validated release. The content collections a runtime database
held before the layout stay where they are and are no longer read.

## Deploy stages

`deploy/dd-cyberia/sync-deploy.sh` runs these stages in order. A failing stage stops the deploy.
The deploy runs no tests: CI tests the source, and the source carries its coverage reports in `docs/coverage/`.
Nothing before Stage E changes what players see: a candidate that fails stops the deploy before it.

| Stage | Name                   | Content                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A     | Source synchronization | Production: the signed private release verified (`private-release verify`): control plane, engine-private and product checkouts at its commits with private remotes only, every image on its nodes; no checkout changes. Another environment: the control plane checked at `CONTROL_PLANE_COMMIT` and every product repository from one source channel at the revision the deployment lock pins                                                                                                                                                     |
| B     | Immutable artifacts    | Catalog install, release id `v<version>-<commit>-<content revision>`, the engine image built from a staged context of exact commits (`deployment build`), checked, described by its SBOM and provenance, and loaded into each workload node by digest                                                                                                                                                                                                                                                                                               |
| C     | Configuration          | `app load`, `validate-domains`, manifests, then one immutable ConfigMap and one immutable Secret of the deployment descriptor. Outside production: the locked content artifact and the [client bundle](#client-bundle) first                                                                                                                                                                                                                                                                                                                        |
| D     | Data                   | A Release Job makes the indexes of the runtime records the ones their models declare; a record that refuses a unique index stops the deploy and names the key. The host prepares the locked revision; a Release Job builds its artifact once, imports the foundation then each instance as durable steps, makes every definition canonical at the Object Layer authority as durable tasks, and validates it, with the data-release Secret alone. A rerun resumes the release. A third Job stops the deploy when the active release has live changes |
| E     | Application rollout    | Starts the new colour from the image digest and mounts the ConfigMap and Secret of its descriptor; the pod clones nothing and runs the client of its image (production) or restores the client bundle; blue/green traffic switches when it is Ready, then each pod is checked against the descriptor                                                                                                                                                                                                                                                |
| F     | Readiness              | Engine API, Object Layer authority; outside production, the TypeDoc entry of the client bundle                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| G     | Promotion              | Promote the release, wait until the runtime serves it and the game server is ready, then prune the databases, the release store and, outside production, the client bundles                                                                                                                                                                                                                                                                                                                                                                         |

Stage B never pulls an image. In production, `node bin deployment build` takes the image the private release built
offline and transferred, and checks its digest on each node. In another environment it builds the image on the control
host from the workload source and the locked product sources at their exact commits, with no Git credential and no
environment file in the build. Every pod and Release Job of the deploy runs its digest.

In production, the release pins the game checkouts with the files their build wrote, so Stage C builds them in another
environment only. `DEPLOY_START` names the state that the target must have: `sync` (a colour serves), `init` (no
deployment) or `recover` (stopped or inconsistent). When no colour serves, Stages E and F run before the content
candidate of Stage D: the candidate publishes its definitions to the Object Layer authority, which the engine serves.
Stage G waits for the game server only when it answered before the rollout.

Set `SKIP_CONTENT_RELEASE=1` to deploy the runtimes only. The content candidate of Stage D and the promotion of
Stage G do not run; the index sync still runs. The new pod serves the release that is already active, with its live
changes: the engine reads the content artifact from the database of that release, not from its image. The deploy
records that release, waits until the new pod serves it, and verifies the deploy. A release group then has no content
step. `DISCARD_LIVE_CHANGES` needs a promotion, so the deploy refuses it with `SKIP_CONTENT_RELEASE=1`. A private
release sets it with `private-release deploy --skip-content-release`.

A live change is a change to the active release that its build does not hold
([Live changes](../explanation/content-releases.md#live-changes)). The promotion stops serving it, so
Stage D stops the deploy before the rollout and names the changed content.
[Export the live content](#export-the-live-content) to keep the changes. To promote and stop serving
them, set `DISCARD_LIVE_CHANGES=active`, or the id of the active release, and `DISCARD_REASON=<reason>`. With no
live change, the discard changes nothing. The reason must not be empty. It holds letters, digits, spaces and
`._:/=,@+-` only, and does not start with `-`. The ledger records both with the changes.

`REPLICAS` sets the pod count of each colour. It has no default: name the count of your capacity plan. Stage E and a
switch back render this count.

## Client bundle

In production the engine image builds the client once, TypeDoc included, from the locked sources
(`client: 'image'` in the build capability of the catalog). The pod runs `underpost start <deploy-id>
production --run`: it installs, builds and restores nothing. The host builds no client and no bundle.

In another environment the host builds the clients of the deploy once, in Stage C. Every pod restores that build. A
pod never builds the client and never runs TypeDoc.

The public website lists the worlds of the content artifact, and a production build reads only the
artifact the lock pins. Git does not carry that artifact, so the host builds it first, from the
pinned `cyberia-content` checkout, in a transient systemd unit:

- a dynamic user that exists only for the build, with no capability;
- an empty environment, the system read-only, `/home` and `/root` hidden, and a private `/tmp` as the
  only writable path;
- no address of the host or its networks but its DNS resolvers, so the package registry answers and
  no local service does.

The repository's own `npm ci` runs there with no install script, and refuses a Node runtime the
`engines` of the repository reject; then `cyberia-content.js build`. As in the Release Job, no
Secret reaches the content code. The unit returns `dist/` as a tar. The host accepts only files and
directories inside it, up to 512 MiB and 50,000 entries, swaps it in for the `dist/` of the checkout
and runs `cyberia release verify`. Anything else stops the deploy there. The Release Job of Stage D
builds the same revision and checks the same lock digest, so both builds are the artifact the lock
pins.

`node bin pwa bundle push` runs the client build as a managed task:
`client --env production --docs build --build-zip`. The task builds the client assets, the SSR views,
the TypeDoc site of the engine version and the ZIP of each route. It runs below the priority of the
pods, and only when the host has memory above its reserve. Then the push checks each route tree,
records the SHA-256 of each ZIP and each part, and uploads the parts to the object store. The manifest
goes last. A failure publishes nothing and stops the deploy before Stage E.

The objects of one bundle:

```text
underpost/client-bundles/<deploy-id>/<release-id>/<build-id>/parts/<route>/<sequence>
underpost/client-bundles/<deploy-id>/<release-id>/<build-id>/manifest.json
```

A reference pins one bundle: `<release-id>/<build-id>@sha256:<manifest digest>`. Stage E gives it to
every pod as `underpost start --bundle <reference>`, and `client-bundle.json` in the ConfigMap of the
deployment names it. The pod checks every part, every ZIP and every route tree before it replaces `public/`. A
bundle that does not verify fails the pod start. The pod never falls back to a build.

The host keeps a record of each build, published or failed:
`/home/dd/client-bundles/<deploy-id>/<release-id>/<build-id>/build.json` (status, sources, resources,
manifest) and `build.log`. `UNDERPOST_CLIENT_BUNDLE_RECORDS` moves it.

Stage G keeps the bundles both colours restore and the two newest bundles. It removes the other bundles
and their records.

| Variable       | Default             | Effect                                                                                                   |
| -------------- | ------------------- | -------------------------------------------------------------------------------------------------------- |
| `BUNDLE_MODE`  | `1`, production `0` | `0` has a development pod build the client. A production deploy refuses `1`: its image holds the client. |
| `BUNDLE_SPLIT` | `8`                 | Part size in MB                                                                                          |

## Export the live content

`cyberia content source export-live` turns the content production serves into `cyberia-content`
source. It reads a **production content baseline**: a capture of the active release in the object
store. Git never carries the database. A [content lifecycle](run-a-content-lifecycle.md) runs these
steps across the hosts and records each one.

On the production control host:

1. Capture a baseline. The capture reads the active release database, the File documents its content
   references, the ledger row of the release and the CIDs player stacks hold. It reads no player
   profile, no session and no credential. The member names of the replica set resolve only in the
   cluster, so the capture opens a `kubectl port-forward` to the primary for its run and closes it:

   ```bash
   node bin/cyberia content baseline capture --env-path ./engine-private/conf/dd-cyberia/.env.production
   node bin/cyberia content baseline verify --env-path ./engine-private/conf/dd-cyberia/.env.production
   ```

On the development host:

2. List the baselines, then restore the one to review. The restore downloads and verifies it, and
   refuses the replica set it was captured from:

   ```bash
   node bin/cyberia content baseline list --dev
   node bin/cyberia content baseline restore <baseline-id> --dev --confirm <baseline-id>
   ```

3. Preview the export and write it. The export reads the baseline only, so the workspace needs no
   reset first:

   ```bash
   node bin/cyberia content source export-live --baseline <baseline-id> --dev
   node bin/cyberia content source export-live --baseline <baseline-id> --apply --dev
   ```

4. Review `git diff` in `cyberia-content`, run its tests, and commit. Put the `Baseline:` line the
   export prints in the commit message: it records the provenance of the change.
5. Build, lock and publish the source release: `cyberia release build --node-name <node> --commit`,
   `cyberia release lock --commit`, `cyberia release publish --channel private`.
6. Deploy with `DISCARD_LIVE_CHANGES=<active-release-id>` and
   `DISCARD_REASON="exported to cyberia-content <revision>"`. The live changes are now source, but the
   guard compares the release with its build, so it still names them. The promotion records the
   discard, the changes and the reason in the audit trail of both releases.

### Consistency of a baseline

The capture reads the `dbHash` of the release database on the primary before and after every
stream. Equal hashes prove that no content write landed in the window; the Files and the owned CIDs
are read inside the same window. A capture that sees a write fails, records the failure, and
captures again (`--attempts`, 3 by default). The manifest records both hashes.

### What the export does

The export restores the release database of the baseline into a scratch release database,
`<content partition>-capture-<baseline-id>`. It then imports the absent content of the content
artifact: the documents a newer schema adds, such as economies and markets. A document production
holds stays as production holds it. Every check of `content release validate` runs, except the
canonical check, because nothing is published. Each world is exported into a temporary directory.

The scratch copy then takes the global content production must keep: each definition an item
binding or a player stack names that no exported world snapshot and no artifact composition
carries. The CIDs players own come from the baseline. A definition the copy lacks is imported from
the Object Layer authority, with its render from IPFS, by the checks of an import. The export prints
each definition it adds and why, each one it cannot resolve, and how many published definitions
nothing keeps; those stay out.

The change of each world and of `global/` against `cyberia-content` is printed. `--apply` replaces
the instance directories and `src/content/global/`, and refuses while one of them has uncommitted
changes. A second run with no change in production writes the same files. The scratch database and
its map registry rows are removed at the end. Nothing is committed or published automatically.

### Baseline lifecycle

| Command                                   | Where            | What it does                                                           |
| ----------------------------------------- | ---------------- | ---------------------------------------------------------------------- |
| `content baseline capture`                | control host     | Captures the active release; `failed` when it cannot prove consistency |
| `content baseline list`                   | any              | `available`, `failed` or `incomplete`, size, verified                  |
| `content baseline inspect [id]`           | any              | Release, source revision, consistency, scope, streams, verifications   |
| `content baseline verify [id]`            | any              | Reads every part, checks the archive inventory, records the result     |
| `content baseline download [id]`          | development host | Downloads and verifies into `~/.cache/underpost/content-baselines`     |
| `content baseline restore <id> --confirm` | development host | Restores the release database, its Files and its ledger row            |
| `content baseline prune [--dry-run]`      | any              | Removes baselines beyond `--keep` (5) and failed captures              |

A baseline is a backup of the `content-baseline` profile: the format, the seal, retention and
verification are those of [DB and Backup Management](../../nexodev/how-to/manage-databases-and-backups.md).
The capture runs its dump in a client pod, never in the `mongod` container.

## Failure and revert

A failure from Stage E until the game server is ready in Stage G restores what served before the
deploy, in this order:

1. The content release this deploy promoted is rolled back: `content release rollback --from <id>`,
   which does nothing unless that release is the active one.
2. Traffic returns to the colour that served before:
   `underpost run promote --deployment <deployment> --rollback --recover`, which only routes to a colour
   that is deployed and Ready. That colour keeps its own image digest, ConfigMap, Secret version and client
   bundle: no prune removes a bundle a colour restores. Its pods are checked against the descriptor of the
   previous deployment before the route changes.

A rollback brings back a release this deployment served before, even one that was not built from an
exact source revision. A failure after the commit point, in prune, fails the deploy and leaves the
new release serving. The cache follows the served data: each bound release database
has its own cache keys, so a rollback reads the values of the release it restores.

## Source channels

`CYBERIA_SOURCE_CHANNEL` selects the repository every source is fetched from; the stages are the
same on both channels.

| `CYBERIA_SOURCE_CHANNEL` | Engine                   | Product repositories |
| ------------------------ | ------------------------ | -------------------- |
| `private` (default)      | `engine-cyberia-private` | `<name>-private`     |
| `public`                 | `engine-cyberia`         | `<name>`             |

A release from the private channel serves production like any other. The deploy reads every source
repository and pushes none. To publish to the public repositories, run
[`cyberia release publish`](../reference/cyberia-cli.md#cyberia-release--product-repositories) by hand.

A deploy ships the revisions `underpost.lock.json` of the deployment checkout pins, as it is:
nothing in the deploy writes the lock. To ship a change, run `cyberia release lock --commit` and
publish the deployment. A content release id is the same from either channel, so the same revision
is one release.

The CD workflow `engine-cyberia.cd.yml` takes the channel and `REPLICAS` as inputs and runs in the
`production` environment, one run at a time. Set its protection rules in the repository settings.

## Release commands on the live deployment

`deploy/dd-cyberia/content-release.sh <status | validate <id> | live-changes | promote <id> [--discard-live-changes <active-id> --discard-reason <why>] | rollback | retire | prune>`
runs one release command in a Release Job, on the image the live colour serves, with the
data-release Secret alone. Kubernetes removes the Job a day after it ends.

## Player commands on the live deployment

`deploy/dd-cyberia/player.sh player <command> [args]` runs a player command in a Release Job.
It uses the live engine image and the data-release Secret.
Use `held` to inspect held stacks and `rebind-held` to update their definition bindings.
The Job log streams to the terminal.

## Engine, game server and client images

`deploy/dd-cyberia/sync-deploy.sh` builds the engine image on the control host with `node bin deployment build`: a
staged context of the private workload source at the commit of its descriptor and of `cyberia-deployment` and
`cyberia-content` at their locked commits, built with `src/runtime/engine-cyberia/Dockerfile.staged`, the control-plane
engine packed as the image CLI. It loads the image into each workload node as `localhost/engine-cyberia@<digest>`. The
pods and Release Jobs run it by digest and never pull it.

`deploy/cyberia-server/deploy.sh` and `deploy/cyberia-client/deploy.sh` deploy their instance family from its own
deployment descriptor (`deploy/lib/instance-release.sh`): the revision the deployment lock pins, an image built from a
staged context of that revision, one immutable Secret per instance, the candidate colour, then the promotion.
`REPLICAS` sets the pod count of the instance and has no default. `deploy/dd-cyberia/release-group.sh` runs the engine,
the server and the client as one release group. The game server scales by world, not by replica: see the
topology below.

## Game server topology

`cyberia-server` holds the authoritative world in memory: one Deployment per
[release instance](./run-the-docker-stack-locally.md#release-instances) (`/`, `/test`). Each replica
runs its own copy of the world, and each process reports itself to the
[server registry](../explanation/server-registry.md) under its own id. The registry groups the
replicas of one Deployment into one logical endpoint, so `/` and `/test` show as two worlds.

| Event                   | Behaviour                                                                                                                                                                            |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Start                   | Readiness answers 503 until the world is loaded; the server then reports to the registry                                                                                             |
| Content promotion       | The engine hot-reloads one replica of each logical endpoint; the other replicas follow with their reload loop; players stay connected                                                |
| Replacement (`SIGTERM`) | The server refuses new sessions, reports `draining`, readiness turns 503, connected players get `CYBERIA_DRAIN_TIMEOUT_SEC` (25 s, inside the 30 s grace period), then it shuts down |
| Registry                | A world takes new sessions while one of its replicas is ready; a process that stops reporting expires after 60 s                                                                     |

A guest on a draining server reconnects to a ready replica of the same public URL. An account player gets
`session_end {reason: "server_restart"}`, and the drain commits its final state and releases the
lease. The client then resumes on the new server with its resume ticket, without the portal
([resume](../explanation/accounts-and-persistence.md#resume-after-a-dropped-connection)).
The portal and the engine API are stateless and follow the blue/green rollout of Stage E.

## Verification

| Tier                  | Command                                        | Covers                                                                                                                                                                           |
| --------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `underpost:audit`     | `npx vitest run --project underpost:audit`     | Runtime dependency closure. It runs alone, and it tells host saturation from an application defect                                                                               |
| `cyberia:unit`        | `npx vitest run --project cyberia:unit`        | Validation checks, publication, pruning, deploy script order                                                                                                                     |
| `ecosystem:contract`  | `npx vitest run --project ecosystem:contract`  | Single writer, API extensions, local domain addresses, module boundaries                                                                                                         |
| `cyberia:integration` | `npx vitest run --project cyberia:integration` | A real MongoDB replica set: the runtime index sync, build, validate, promote, roll back, prune, restart, concurrent promotion, runtime isolation, one data source for every role |

`cyberia:integration` starts `mongod` as a one-member replica set through `test/support/mongod.js`.
It needs MongoDB 5.0 or later: `UNDERPOST_MONGOD_BIN`, or `mongod` on PATH. Without one the project
reports those tests as skipped, never as passed. It needs no container and no credentials: the suite
clears `DB_USER`, `DB_PASSWORD` and `DB_AUTH_SOURCE`.

```bash
UNDERPOST_MONGOD_BIN=/path/to/mongod npx vitest run --project cyberia:integration
```
