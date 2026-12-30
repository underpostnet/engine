# Cyberia Local Content Development

How a developer creates, imports, edits, validates and tests Cyberia content on one machine.
[Content releases](../explanation/content-releases.md) holds the content model and the production stages. This
guide does not change them. It shows how to use them locally, and how to work without them.

---

## Two modes

| Mode              | Content the runtime serves | When                                   |
| ----------------- | -------------------------- | -------------------------------------- |
| Fast development  | The workspace database     | Every day. No release is active        |
| Release rehearsal | A promoted local release   | Before a production release, on demand |

```
FAST DEVELOPMENT                        RELEASE REHEARSAL

create / edit                           workspace
    ↓                                       ↓
workspace  ◀──┐                         build candidate (--from workspace)
    ↓         │                             ↓
load / test   │                         validate (the build does it)
    ↓         │                             ↓
modify ───────┘                         promote → active local release → test
                                            ↓
                                        rollback, or retire → the workspace serves again
```

Every reader reads what the runtime serves: players, moderators, the Studio and the game servers.
Promotion is the only step that changes it, and it is always an explicit command.

## What runs

### Local infrastructure

`engine-private/conf/dd-cyberia/.env.development` names the services the engine reaches:

| Service                   | Address                  | Variable                         |
| ------------------------- | ------------------------ | -------------------------------- |
| MongoDB replica set `rs0` | `127.0.0.1:27017`        | `DB_HOST`, `DB_REPLICA_SET`      |
| Valkey                    | `127.0.0.1:6379`         | `VALKEY_HOST`, `VALKEY_PORT`     |
| IPFS API and IPFS Cluster | `127.0.0.1:5001`, `9094` | `IPFS_API_URL`, `IPFS_CLUSTER_…` |

The development cluster provides them at those addresses, with the gateway, TLS and the
`/etc/hosts` entries ([Bringing up the full stack locally](../reference/cyberia-cli.md#bringing-up-the-full-stack-locally)):

```bash
node bin run cluster --env development --deploy-id dd-cyberia
```

The Compose stack of `engine-private/conf/dd-cyberia/docker-compose/cyberia` is the container
alternative. It publishes Valkey on host port `32079`, so set `VALKEY_PORT` to match:

```bash
node bin docker-compose --deploy-id dd-cyberia --docker-compose-id cyberia --up
```

It serves the same domains on the same ports as the development engine below: one engine
container publishes the port block of `conf.server.json`, so `http://localhost:4014`
is the Object Layer authority there as well. Its nginx also answers each domain by name —
`http://objectlayer.org/` — for the browser and for every container, which is what
`node bin/cyberia run-workflow docker:up` maintains the `/etc/hosts` block for. The Cyberia
data plane (the WASM client's `/api/` and `/assets/`, the game server's `engine-cyberia`) is
answered by `services.cyberiaonline.com`, the host that owns the Cyberia APIs. The stack is generated;
[Run the Cyberia Docker stack locally](./run-the-docker-stack-locally.md) shows how, and how to
run it on images built from this workspace.

The replica set is required: content promotion runs in a transaction.

### Development engine

```bash
node bin/cyberia debug engine-cyberia    # npm run dev dd-cyberia
```

The engine builds the clients, then starts one runtime per host of `conf.server.json`. The
`Runtime network` log names the local port of each host:

| Host                         | Local address    | Serves                                               |
| ---------------------------- | ---------------- | ---------------------------------------------------- |
| `services.cyberiaonline.com` | `localhost:4004` | Portal, Studio, content and runtime APIs, gRPC 50051 |
| `www.cyberiaonline.com`      | `localhost:4006` | The public website, static                           |
| `objectlayer.org`            | `localhost:4014` | The Object Layer authority                           |
| `itemledger.com`             | `localhost:4011` | ItemLedger                                           |
| `cryptokoyn.net`             | `localhost:4008` | CKY finance, wallet UI                               |
| `underpost.net`              | `localhost:4001` | Journal                                              |

A development build addresses every other domain on its local port. The `apiHosts` of a client
(`conf.client.json`) name the owner domain; the build resolves each owner to `localhost:<port>`
through the same port map the proxy routes by. No development request reaches a public origin.
The runtime accepts those local origins, and the same hosts over plain HTTP through the dev proxy
(`npm run dev:proxy dd-cyberia`, with `/etc/hosts` entries).

The engine side resolves the same way: with no `OBJECT_LAYER_API_ORIGIN`, a cross-domain call
goes to the owner host of this deploy on its local port. Every API path is `/api/v1/<api>`.

### Verify the local domain services

```bash
curl http://localhost:4013/api/v1/object-layer?limit=1              # the authority answers
curl http://localhost:4004/api/v1/cyberia-content-release/active    # what the runtime serves
node bin/cyberia content release status --dev                    # the release ledger
```

`/active` answers `"serving": false` and the workspace database while no release is active. That
is fast development mode.

### Debug run

`node bin/cyberia debug` runs each process of the development topology in its own terminal, on
this host. Without a target, it lists the processes:

| Terminal                                          | Listens on                               | Serves                       |
| ------------------------------------------------- | ---------------------------------------- | ---------------------------- |
| `node bin/cyberia debug engine-cyberia`           | `localhost:4004`, gRPC `localhost:50051` | The engine                   |
| `node bin/cyberia debug gateway`                  | `localhost:8083`, `localhost:8082`       | The game origins             |
| `node bin/cyberia debug cyberia-server /`         | `localhost:8093`                         | `http://localhost:8083`      |
| `node bin/cyberia debug cyberia-server /test`     | `localhost:8103`                         | `http://localhost:8083/test` |
| `node bin/cyberia debug cyberia-client / --build` | `localhost:8092`                         | `http://localhost:8082`      |
| `node bin/cyberia debug cyberia-client /test`     | `localhost:8102`                         | `http://localhost:8082/test` |

Each game process runs the development env that `instance-build-manifest` writes for its world:
`engine-private/conf/dd-cyberia/instances/<id>/env/development.env`. The builder of that env sets
its origins again from the current `PORT` of `.env.development`, so a port change needs no new
manifest build. The command changes only what this host changes: the local engine address, the
port, and no container status reports. The first world of a runtime listens on the development port
of the runtime plus 10, the second plus 20.

The gateway answers the development origins of `conf.instances.json` and sends each world path to
its process, over HTTP and WebSocket, as the cluster gateway does. The client of `/test` opens
`ws://localhost:8083/test/ws`. The engine sends the hot-reload gRPC trigger (`:50052`) to the world
at `/` only. A world under a path gets the REST trigger through the gateway. A world path whose
process does not run answers 504 with the command that starts it.

`--build` builds the client bundle (`make -f Web.mk clean all`) before it serves it. It puts on
`PATH` the Emscripten SDK that `EMSDK` names in the development env of the client, as the client
`Dockerfile.dev` does. Set `EMSDK_PYTHON` there too when the system Python is too old for the SDK.
Build once, then start the other client worlds.

Each server loads its world over gRPC from what the engine serves and reports itself to the
[server registry](../explanation/server-registry.md). An account launch needs a
[universe](../explanation/universe.md) of the world.
Create it in the Studio universe editor and select its worlds.

Open the portal at `http://localhost:4004` and press Play: the launch bridge opens
`http://localhost:8082` with a ticket. A direct visit to `http://localhost:8082` offers Continue as
guest and Sign in. **TRAVEL** in the universe map opens `http://localhost:8082/test`. A world
whose server does not run shows as offline.

## Daily development

1. Start the local infrastructure.
2. Start the engine: `node bin/cyberia debug engine-cyberia`.
3. Verify the local domain services (above).
4. Import the release content:

   ```bash
   node bin/cyberia content workspace import --dev
   ```

   It imports the foundation, the release sagas, then the release instances
   ([Release content](../explanation/content-artifact.md#release-content)). The source is the
   content artifact: build it first with `node bin/cyberia-content.js build` in
   `./cyberia-content`. The import upserts into the workspace and keeps the documents' ids. Each
   Object Layer of an instance backup is published at the local authority: the canonical definition
   lands in the `objectlayer` database, the workspace keeps a `cache` copy and the
   `itemId → olCid` binding. Nothing is dropped. The import needs no Release Job: it is not a
   release and promotes nothing.

   Starting the engine imports nothing: a new database holds no saga and no Saga Engine workflow
   until you import or create one. To work on a saga in the Saga Engine, create its workflow with
   `content import --saga <code> --saga-engine-only`, or in Studio with Create from seed (see
   [Author a saga](author-a-saga.md)). A saga that `cyberia-content.config.js` names in `ignoreSagas`
   stays in the checkout and exists for no import, workflow or publication.

   To build a world from the foundation alone, import only the foundation. Every foundation map
   arrives without entities, and every item without render. In the Studio, paint the items and
   place the entities.

5. Create or update Object Layers. Use the Studio at `http://localhost:4004/object-layer-engine`
   (sign in as a moderator), or the CLI: `node bin/cyberia content object-layer <item-id> --client-public --import --dev`.
   Both write to MongoDB through the same path: draft → the local authority → `olCid` → cache copy.
   Only `--client-public` also touches `src/client/public/cyberia/assets`. The
   authority is the only writer of published definitions. A Cyberia database never holds an
   authoritative one.

6. Bind `itemId → olCid`. A CLI write binds the item to the definition it published; a Studio save
   never binds. Bind in the **Cyberia Item Catalog** view or the Studio banner, or over REST, with
   the cid the item runs now (empty when unbound):

   ```
   POST http://localhost:4004/api/v1/cyberia-item-catalog
     { "itemId": "hatchet", "objectLayerCid": "bafkrei…", "expectedCid": "bafkrei…" }
   ```

   The catalog is the one runtime authority: quests and actions name items by item id. See
   [Manage runtime bindings](manage-runtime-bindings.md).

7. Load the instance. The runtime serves the workspace, so a game server of the
   [debug run](#debug-run) runs the content as it is. It reloads every
   `ENGINE_GRPC_RELOAD_INTERVAL_SEC` of its env; a hot reload from the Studio applies a change at
   once.
8. Validate:

   ```bash
   node bin/cyberia content release validate --dev
   ```

   With no release named, every check runs on the workspace: catalog bindings, canonical CIDs at
   the authority, map labels, atlas renders, instance conf and maps, economies, schemas.
   `node bin/cyberia content catalog check --dev` checks each world as the game server receives it.
   Each finding names the missing or invalid dependency.

9. Test in the client, the Studio or the server dashboard.
10. Modify and go back to step 5. Nothing has to be built or promoted.

A restart of the engine changes no data. Startup never drops a database, never re-imports an
instance, never reseeds the workspace and never promotes a release.

## Release rehearsal

Run the production content lifecycle against the local runtime when a change must be checked as a
release.

```bash
node bin/cyberia content release build local-1 --from workspace --dev   # copy, publish, validate
node bin/cyberia content release promote local-1 --dev                  # serve it
node bin/cyberia content release status --dev
node bin/cyberia content release rollback --dev                         # the release before it
node bin/cyberia content release retire --dev                           # the workspace serves again
node bin/cyberia content release prune --keep 0 --dev                   # drop retired databases
```

| Command                       | Effect                                                                                                                                                                                                                                  |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `build <id> --from workspace` | Copies the workspace into `<DB_NAME_CYBERIA_CONTENT>-<id>`, drafts left out; publishes what is not yet at the authority; validates                                                                                                      |
| `live-changes`                | Names the Studio edits on the active release that its build does not hold                                                                                                                                                               |
| `promote <id>`                | One transaction: the active release retires, `<id>` turns active. The running engine follows within 15 s and reloads every registered game server. Refuses while the active release has live changes, unless they are discarded by name |
| `rollback`                    | Promotes the release that was active before the current one                                                                                                                                                                             |
| `retire`                      | Retires the active release with no successor. The runtime serves the workspace again; `rollback` re-promotes the release                                                                                                                |
| `prune --keep <n>`            | Drops old releases beyond `n`: database and ledger entry. A building, validated or active release, the rollback target and the renders players own always stay                                                                          |

While a release is active, Studio edits change that release live, as in production. The workspace
keeps what it held, and `retire` serves it again. A Studio edit made on the release stays in the
release database: `cyberia instance snapshot <code> --export <dir> --release <id>` carries it out. The next
`promote` refuses until `--discard-live-changes <active-release-id> --discard-reason <reason>` stops
serving it. `cyberia content source export-live` turns the content of a production baseline into
source; see [Export the live content](./deploy-a-release.md#export-the-live-content).

A local release serves development only: a production runtime promotes only a release built from
an exact source revision. To rehearse a deploy release, prepare the locked revision into a local
store and build it in this process:

```bash
node bin/cyberia content release prepare rehearsal-1 --channel private --store /tmp/release-store
node bin/cyberia content release build rehearsal-1 --from source --store /tmp/release-store --dev
```

A release id is lower-case letters, digits and dashes. Production uses
`v<version>-<commit>-<content revision>` with dashes for dots, such as `v3-4-5-8b4d643-04f978b0`,
from either source channel. A local id such as `local-1` never collides with it.

## Reset

Each reset needs `--confirm dd-cyberia` and is never part of startup or of a deploy. Inspect first:
it reports each Cyberia collection by cleanup scope, the workflows of each moderator, and what every
cleanup keeps. `--dry-run` on `content workspace drop` and `reset` reports what each database loses.

```bash
node bin/cyberia content workspace inspect --dev
node bin/cyberia content workspace reset --confirm dd-cyberia --dry-run --dev
node bin/cyberia content workspace reset --confirm dd-cyberia --dev
```

`content workspace reset` empties the content collections, purges the Object Layer definitions, then
imports the release content of the artifact: it rebuilds the workspace, it does not leave it empty.
`drop` only empties. The commands below remove one part each.

| Command                                                                     | Removes                                                                                |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `node bin/cyberia instance snapshot test --drop --confirm dd-cyberia --dev` | Every workspace document of that instance                                              |
| `node bin/cyberia content workspace drop --confirm dd-cyberia --dev`        | Every content collection of the workspace and the Files only they referenced           |
| `… workspace drop --include-runtime …`                                      | Also the player records: profiles, sessions, tickets, friendships, quest progress      |
| `… workspace drop --include-saga-engine …`                                  | Also the Saga Engine workflows of every moderator. Development hosts only              |
| `node bin/cyberia content object-layer --drop --confirm dd-cyberia --dev`   | Object Layer documents and their atlas assets; a definition ItemLedger registers stays |
| `node bin/cyberia content release prune --keep 0 --dev`                     | Old release databases, except the protected ones                                       |

A clean slate for the Saga Engine is `drop --include-saga-engine`, then `content workspace import`
and a new workflow for each saga you work on. Users and moderators, platform collections, lifecycle
journals and registries stay through every reset. Reimport after a partial reset with
`content workspace import`. A canonical definition at the authority is never removed by a Cyberia
reset: the next import finds it there and keeps its `olCid`. An interrupted drop resumes when you
run the same command again.

## Cache

Every host keeps what it serves in Valkey through the platform cache; MongoDB stays the source
of truth. Keys start with `cache:<NODE_ENV>:<host><path>:`, so development values never mix
with production values on a shared Valkey, and every host of the deploy has its own.

| Value                                           | Policy                  | Invalidated by                                  |
| ----------------------------------------------- | ----------------------- | ----------------------------------------------- |
| Object Layer lists and definitions by key       | 5 min                   | Publication, lifecycle, delete, catalog binding |
| The render File an item label resolves to       | 5 min                   | The same writes, and every atlas write          |
| Cyberia instance and map lists, one by code     | 30 s                    | Every write to the instance or the map          |
| Client hints by instance code                   | 30 s                    | Expiry                                          |
| Render, metadata, upscaled render, idle preview | For good, by render cid | Never: a cid names one content                  |
| Render File bytes                               | For good, by File id    | Never: a File id names its bytes                |

A write over the API invalidates its namespace once it commits. A CLI import, a workspace drop and
a saga publication write MongoDB directly, then invalidate the content namespaces of the host:
instances, maps, client hints and Object Layer lists. Saga workflows are never cached. To see
what Valkey holds, and to invalidate by hand:

```bash
node bin/cyberia cache status --dev
node bin/cyberia cache clear --scope content --dev   # the content namespaces only
node bin/cyberia cache clear --dev                   # every value of this host
```

A content clear gives each content namespace a new version and leaves the others. A host clear
removes every cached value of this host in this environment. Neither touches a database. When
Valkey does not answer, the command holds the invalidation back and says so: the engine serves the
old values until their TTL ends. The
Valkey server runs with `--maxmemory 256mb --maxmemory-policy allkeys-lru` (compose and the
Kubernetes StatefulSet): every key is a cache entry or a TTL-bound guest identity. An evicted cache
entry loads again; an evicted guest identity acts as an expired one
([guest identities](../explanation/accounts-and-persistence.md#guest-identities)).

## Dependency failures

A content dependency that fails never reads as valid empty content.

| Answer                    | Meaning                          | Where it shows                                                                                          |
| ------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `200` with `[]`           | Valid, empty                     | An empty grid, an empty manifest                                                                        |
| `404`                     | The definition does not exist    | `resolveObjectLayer` answers `null`; validation: `<cid>: unknown to the Object Layer authority`         |
| `503`, other `5xx`        | The dependency is unavailable    | A write: `Object Layer <cid> is kept as a draft: … answered 503`; validation: `<cid>: … answered 503`   |
| No connection             | Local routing or service failure | The same messages with `fetch failed`; in the browser, a grid overlay and a notification naming the URL |
| Wrong CID for the content | Reference or content defect      | `cacheCanonical` refuses; validation: `<cid>: content hashes to …`                                      |

In the browser, a service answer that is not JSON is reported with its URL and status, and the
management grids show the failure in place of rows.

## Local and production

| Step       | Local                                              | Production (`deploy/dd-cyberia/sync-deploy.sh`)       |
| ---------- | -------------------------------------------------- | ----------------------------------------------------- |
| Source     | Workspace, edited in place                         | The locked revision, fetched into a release workspace |
| Candidate  | `content release build local-<n> --from workspace` | A Release Job: `content release build --from source`  |
| Validation | The build, or `content release validate`           | The build; the deploy stops on a failure              |
| Promotion  | `promote`, by hand                                 | Stage G, after readiness                              |
| Back       | `rollback` or `retire`                             | `deploy/dd-cyberia/content-release.sh rollback`       |

The two never share a database, an authority or a release id.
