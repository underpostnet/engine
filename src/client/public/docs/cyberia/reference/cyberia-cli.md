# Cyberia CLI

`cyberia` (`bin/cyberia.js`) is the command of the Cyberia product. Use it for MMO content and runtime worlds;
use `underpost` for the shared platform, deployment and infrastructure. `cyberia` runs only its own commands: a
platform command is an `underpost` command. `cyberia host` stops with `unknown command 'host': it is an underpost
command, run \`underpost host\``, and runs nothing. An infrastructure read that `cyberia`needs runs as a capability of`underpost contract`(see [ADR 0023](../../underpost/adr/0023-product-boundary-and-package-identities.md)), so the`underpost`package must be installed beside it, or`UNDERPOST_BIN` must name its executable.

```bash
node bin/cyberia.js <command> [subcommand] [options]
# or, installed globally:
cyberia <command> [subcommand] [options]
```

Two groups hold the content lifecycle: `content` holds what exists and how it works, and `instance`
holds the runtime worlds. Each other command is a domain or operational interface of its own.
`--help` on a command prints its subcommands and options from the command registry, and a test
checks the tables below against that registry.

| Command           | Purpose                                                                  |
| ----------------- | ------------------------------------------------------------------------ |
| `content`         | Content lifecycle: artifact, sagas, imports, items, audio, releases      |
| `instance`        | Runtime worlds: their list, their snapshots and their presentation hints |
| `chain`           | Hyperledger Besu network and the ERC-1155 `ObjectLayerToken` lifecycle   |
| `player`          | Player records: held stacks                                              |
| `ipfs`            | IPFS storage of Object Layer definitions                                 |
| `runtime-indexes` | The indexes of the runtime records                                       |
| `cache`           | The platform cache of this host                                          |
| `debug`           | One process of the development topology in this terminal                 |
| `run-workflow`    | Named operational scripts                                                |
| `release`         | Product source repositories: build, lock and publish them                |
| `stats`           | Signed stats and progression rules                                       |
| `stat-contract`   | The runtime contract files of the server, the client and the content     |

| Command                | Does                                                                      |
| ---------------------- | ------------------------------------------------------------------------- |
| `content status`       | Print the identity of the content artifact                                |
| `content audit`        | Classify every label the database or a backup names, against the artifact |
| `content import`       | Add the foundation, a saga with the world it joins, or the global content |
| `content saga`         | List and inspect the sagas, check what one needs, place its providers     |
| `content object-layer` | Import, rebuild and drop object layers                                    |
| `content audio`        | Import audio assets and bind them to maps                                 |
| `content catalog`      | The item catalog: the definition each label runs on                       |
| `content map-registry` | Compare the map owners with the maps and worlds of a catalog              |
| `content skill`        | Migrate the stored skill documents to skill ids                           |
| `content population`   | Migrate and prune the map populations of the Procedural Engine            |
| `content release`      | Build, validate, promote and roll back the versioned content data         |
| `content baseline`     | Capture and restore production content baselines                          |
| `content source`       | Export the content a production baseline served into `cyberia-content`    |
| `content workspace`    | Inspect, import, drop or reset the content workspace of this host         |
| `content lifecycle`    | One content cycle across the hosts of a deployment: stages and journal    |
| `instance list`        | List the worlds with their maps, conf link and sagas                      |
| `instance snapshot`    | Export, import or drop a world and its documents as a backup directory    |
| `instance hints`       | The presentation hints of a world                                         |

`release` builds the product source repositories; `content release` builds the content data
releases. `content import` only adds: it never replaces a stored document or a world.
`instance snapshot --import` restores a backup and replaces the documents it holds.

Most data commands resolve the target DB from `DEFAULT_DEPLOY_ID` / `DEFAULT_DEPLOY_HOST` /
`DEFAULT_DEPLOY_PATH` in the `--env-path` file (default `./.env`). Without that file, they come from the
process environment, as in a pod, which receives its environment from a Secret. `--dev` forces the deploy's
`.env.development` (localhost IPFS, etc.); `--mongo-host` overrides the Mongo host.

`content import`, `content workspace import` and `instance snapshot --import` take `--docker-stack` in a container of
the Docker stack only: the environment of the container names the database, so the flag excludes `--env-path`,
`--mongo-host` and `--dev`.

---

## `cyberia content object-layer` — object layer

Import, rebuild and drop object layers in MongoDB and IPFS; `--client-public` keeps the asset tree in step.

```bash
cyberia content object-layer [item-id] [options]
```

| Option                                                | Description                                                                     |
| ----------------------------------------------------- | ------------------------------------------------------------------------------- |
| `--import`                                            | Import item-id(s), comma-separated: from `--instance`, else from the asset tree |
| `--instance <code>`                                   | Source `--import` from that instance backup of the content artifact             |
| `--import-types [types]`                              | Batch import by type (e.g. `skin,floors`) or `all` from the asset tree          |
| `--to-atlas-sprite-sheet [dim]`                       | Rebuild the render and publish the definitions that name it                     |
| `--sync`                                              | Bring stored layers in line with the profile; derive their renders again        |
| `--upscale <px-factor>`                               | Pixels per cell of the upscaled derived render; alone, rebuilds the render      |
| `--normalize-stats`                                   | Clamp the stats of every layer the action writes to its item type's bounds      |
| `--random-stats`                                      | Regenerate the stats of every layer the action writes at random                 |
| `--min-stat <n>` / `--max-stat <n>`                   | Narrow the range the two flags above may leave (default `-100`/`100`)           |
| `--show-frame [dir_frame]`                            | View one frame (e.g. `08_0`; default `08_0`)                                    |
| `--show-atlas-sprite-sheet`                           | Save and open the primary render of the bound definition                        |
| `--drop` `--confirm <deploy-id>`                      | Bootstrap only: drop existing data before importing (or standalone)             |
| `--release <release-id>`                              | Work on one candidate release database instead of the workspace                 |
| `--client-public`                                     | Keep the asset tree consistent with the action (see below)                      |
| `--env-path <path>` · `--mongo-host <host>` · `--dev` | env / DB / dev overrides                                                        |

```bash
# Restore specific items from an instance backup: the backup is the authority for the item
cyberia content object-layer hatchet,sword --instance FOREST --import

# Import specific items from the asset tree
cyberia content object-layer hatchet,sword --client-public --import --env-path ./engine-private/conf/dd-cyberia/.env.development

# Batch import by type, or everything, from the asset tree
cyberia content object-layer --client-public --import-types skin,floors
cyberia content object-layer --client-public --import-types all

# Atlas / inspect
cyberia content object-layer hatchet --to-atlas-sprite-sheet
cyberia content object-layer hatchet --show-frame 08_0

# Rebuild the render. The scope is an item-id, an instance, or everything.
# The upscale factor is part of the render metadata: a new factor publishes a new definition.
cyberia content object-layer hatchet --to-atlas-sprite-sheet --upscale 40
cyberia content object-layer --instance TEST --upscale 20
cyberia content object-layer --to-atlas-sprite-sheet

# Bring stored items in line with the current profile, stats and schema, and derive their
# upscaled render and idle preview again from the primary render
cyberia content object-layer hatchet --sync
cyberia content object-layer --sync --instance FOREST
cyberia content object-layer --sync

# Balance stats on every layer an action writes
cyberia content object-layer --sync --instance FOREST --normalize-stats
cyberia content object-layer hatchet --client-public --import --random-stats --normalize-stats --max-stat 10

# Bootstrap only: drop an item from MongoDB, then import it again from the asset tree
cyberia content object-layer hatchet --drop --confirm dd-cyberia
cyberia content object-layer hatchet --client-public --import

# Bootstrap only: drop an item and its asset folders
cyberia content object-layer hatchet --drop --confirm dd-cyberia --client-public
```

`--drop` runs the same purge as the Object Layer management view's purge action
(`src/api/object-layer/object-layer.purge.js`): the definition, its render frames, its atlas and
render files, its IPFS pin records and MFS paths, and the labels bound to it. A definition
ItemLedger registers is kept and reported. When ItemLedger does not answer, the drop removes
nothing and names the registration-safety policy.

MongoDB holds every frame: the Object Layer editor and every `ol` action write there only.
`--client-public` keeps `src/client/public/cyberia/assets/<type>/<item-id>/` and the host's built
copy consistent with the action:

- `--import` without `--instance`, and `--import-types`, read the asset tree.
- Each item the action writes (an import, `--sync`, `--to-atlas-sprite-sheet`) has its folder
  replaced with its stored frames and `metadata.json`.
- `--drop` removes the folder of each dropped item.

An item id names the definition the Cyberia item catalog binds it to (`CyberiaItemCatalog`,
resolved through `src/projects/cyberia/catalog/object-layer-catalog.js`). Definitions are immutable: a
write through `ol` stores changed content as a draft, publishes it at the Object Layer authority,
and binds the item to it only after the authority stored it: an `ol` write is an operator's
explicit bind. When the authority does not answer, the draft stays, the item keeps its definition
and the command fails. See
[One Object Layer writer](../explanation/domain-boundaries.md#one-object-layer-writer).
Every writing flow first runs the idempotent identity migration, which moves a legacy collection
(unique item id, `sha256`, `data.ledger`) to the content identity model and binds every label that
has one published definition; a label with several definitions and no binding must be bound
explicitly (`POST /api/v1/cyberia-item-catalog { itemId, objectLayerCid, expectedCid: '' }`).

`--sync` works on the definitions the catalog binds, in scope: an item-id, an instance, or every
label. For each one it:

1. Composes the definition again under the current Cyberia profile, stat contract and Object
   Layer schema, with `--normalize-stats` or `--random-stats` applied. A definition whose identity
   changes is written and its label rebinds; its render frames and atlas carry over. An unchanged
   definition writes nothing.
2. Derives the upscaled render and the idle preview again from the primary render.
3. With `--client-public`, writes the item's folder in the asset tree.

Every flow that writes (`--import`, `--import-types`, `--sync`, `--to-atlas-sprite-sheet`,
`--drop`) then reaches what draws and serves the written labels:

- It connects to the host's Valkey, so each write invalidates the engine caches it changes. A
  running engine serves the new labels, atlases and map previews at once.
- It draws again the preview of each map that places a written label. A new picture replaces the
  preview File and a replaced File no map names is deleted; an unchanged picture keeps its File,
  so a rerun writes nothing.
- It brings the stored world preview of each world that holds one of those maps in line
  ([world pictures](../explanation/universe.md#world-pictures)).
- It asks each registered game server to reload its object layers (`incremental`), when the
  runtime serves the content database the write went to. A workspace write behind an active
  release reaches no reader: the runtime serves the release.

Quests and actions name items by item id, so every world that names a rebound item runs its new
definition after the reload. A browser keeps the item pictures it loaded until the page reloads.

---

## `cyberia instance` — runtime worlds

```bash
cyberia instance list [--release <release-id>] --dev
```

Lists each world of the workspace, or of one content release: its status, revision, maps, whether
its conf is linked, and the sagas whose maps or places it holds. Writes nothing. Prints JSON.

`instance snapshot` exports, imports or drops a world and its maps, entities, actions, quests,
object layers and map audio. An import restores a backup: it replaces the documents the backup
holds. To add a saga to a world, use `content import --saga` instead.

```bash
cyberia instance snapshot <instance-code> [options]
```

| Option                                                | Description                                                                               |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `--export [path]`                                     | Export to a backup directory; `./cyberia-content/src/content/instances/<code>` by default |
| `--import [path]`                                     | Import from a backup directory (upsert, preserves UUIDs); the artifact backup by default  |
| `--client-public`                                     | With `--import`: also write the frames and metadata of each item to the asset tree        |
| `--conf`                                              | With `--export`/`--import`: only `cyberia-instance.json` + `-conf.json`; leaves the rest  |
| `--drop` `--confirm <deploy-id>`                      | Bootstrap only: drop all documents associated with the instance code                      |
| `--release <release-id>`                              | Import into, or export from, one content release database                                 |
| `--sync-entities`                                     | Drop the conf's gone references, rewrite placed entities, report the skills               |
| `--env-path <path>` · `--mongo-host <host>` · `--dev` | env / DB / dev overrides                                                                  |

The command works on the one instance it names. The default export writes into the instance
sources of the `cyberia-content` checkout; the command fails when the content root is a packed
artifact and no path is given. An import or a drop ends with a reconciliation of the map registry
of the catalog it wrote ([`cyberia content map-registry`](#cyberia-map-registry--map-owners)).

```bash
cyberia instance snapshot FOREST --import
cyberia instance snapshot FOREST --import --client-public
cyberia instance snapshot FOREST --export
cyberia instance snapshot FOREST --import ./backups/FOREST
cyberia instance snapshot FOREST --import --release v3-4-0-8b4d643
cyberia instance snapshot FOREST --drop --confirm dd-cyberia
```

An export is a projection of the database. It writes a full copy of the world, then replaces the
backup directory with it, so the next import brings back only what the world still references. A
failed export leaves the directory as it was. Each item travels as the definition the catalog binds
when the export runs; a binding to a CID that no stored definition holds fails the export. An export
into the `cyberia-content` checkout names each item that the release worlds bind to different
definitions: export each of those worlds again. Each Object Layer travels as its
definition (`object-layers/`, without host state such as `origin`), its render frames, its atlas
and the atlas Files, each with the fields its schema declares: a field the database still holds
from an older shape stays out of the backup. A backup holds no `ipfs/` directory: the render payloads are the primary render
and its metadata, and the definition's `_data.json` is its canonical bytes, which only the Object
Layer authority pins. The import pins the render again and checks that IPFS assigns the CIDs the
definition names; a mismatch fails that item. It then has the authority pin the canonical bytes
again, and pins every quest and action reference to its definition.

An atlas that is not the render its definition names — a render at another density than its
metadata describes, or bytes that hash to another CID — is not restored. The import rebuilds the
render from the backup's render frames and publishes the definition that names it. The quest and
action references to the backup definition move to the rebuilt one. An item with neither a valid
atlas nor render frames fails.

The restored definition binds its label. No other definition of the label is removed: content
that pins another cid keeps it, so two instances can run two definitions of one label. The import
reads no ItemLedger.

`instance snapshot --import`, `content object-layer --instance --import` and `content workspace import` use the same
restore. It keeps the render frames in MongoDB only. With `--client-public`, `instance snapshot --import`
and `content object-layer --instance --import` also write the frames and `metadata.json` of each item to
`src/client/public/cyberia/` and `public/<host><path>`. Every write is a no-op when the database already holds it, so the round trip is stable:
export, import and export again write the same bytes. A backup of an older shape (`ledger`,
`sha256`, raw IPFS payloads, an atlas the render contract does not describe, parent references to
render frames and atlases) migrates in one import and one export. One more import and export sets
the field order of the render Files and the timestamps of the content that pins moved; from then
on the bytes stay the same.

A backup carries audio too. `cyberia-map-audio-confs/<map-code>.json` holds each map's bindings —
that configuration belongs to the map, so it travels with the instance and `--drop` removes it with
the map. The assets those bindings name travel as copies in `cyberia-audio/<code>.json` with their
WAV beside them in `files/`, because a `CyberiaAudio` document is global: the import upserts it by
code and leaves other instances' bindings alone, and `--drop` never removes one. A binding whose
asset is missing is kept as written — the code is the whole reference, so importing the asset later
is all it takes to make it play.

A backup also carries the entity-type defaults the instance's conf **references**, under
`cyberia-entity-type-defaults/<_id>.json`. `CyberiaInstanceConf.entityDefaults` holds
`CyberiaEntityTypeDefault` ids, never copies of the documents, and both directions travel by that
id: the export writes exactly the referenced documents, and the import restores them under their
original `_id` so the references keep resolving.

A referenced document is an **instance row** of that world. A document no conf references is a
**global row**: every world runs it after its instance rows and the content baseline, and no export
of an instance carries it. `--sync-entities` links nothing: a global row needs no reference. It
drops a reference whose document is gone, reports two references that answer one build, and
rewrites each placed entity to carry what the row it resolves to wears. Re-running changes nothing.

Skills are **derived, never stored**. The `cyberia-skill` collection is deployment-wide and owns
the definitions; an instance runs the ones whose `triggerItemId` is an item id its own content
names. That content is four things and no more: what its maps place, what its entity-type defaults
wire, what its vendor and assembler catalogs trade, and what its quests ask for or pay out. The
canonical `ENTITY_TYPE_DEFAULTS` count alongside the instance's own, so a world referencing no
player default still holds `atlas_pistol_mk2` and keeps its projectile skill rather than being
disarmed.

That last source is why `hatchet` belongs to a world whose maps place no hatchet: a quest objective
or a shop shelf names one, so a player there can come to hold it and fire it. `--sync-entities`
reports the resolved list, the export writes exactly those documents to
`cyberia-skills/`, and the boot payload sends exactly those to the simulation — one rule, so the
three can no longer disagree. Nothing is written to the instance conf, which carries no
`skillConfig` field: a stored list was a second answer to the same question, and it was the one
that went stale.

The Instance engine has the same action as a button, syncing against the map codes currently
selected.

```bash
cyberia instance snapshot FOREST --sync-entities --dev
```

A reference cannot outlive its document. Deleting an entity-type default unlinks it from every
conf first, and both `--export` and `--import` compact the instance's references — dropping any
whose document is gone — so a backup never carries a dangling id and restoring one never recreates
it. Saving a default in the Entity engine compacts the collection too. What is exported is
therefore exactly what resolves.

That reference is what scopes a default to a world. Membership used to be inferred by matching item
ids, and two instances built on the same art therefore matched each other: exporting one dragged in
the other's wiring, and importing it overwrote the original by an `(entityType, liveItemIds)`
"natural key". An id names one document, so neither is possible. A backup written before the change
still embeds the documents in its conf; importing it converts them to references against the
documents in that same backup, creating any it cannot find.

An instance that references nothing is complete, not empty: it runs on the canonical
`ENTITY_TYPE_DEFAULTS`, and referenced documents override only the entity types they cover.

Those documents are also where a world's starting inventory comes from, and an entity has exactly
one. It carries the **union** of every id its default names — `liveItemIds`, `deadItemIds`,
`dropItemIds` and the inventory-only `inventoryItemsIds` — deduplicated. Nothing stores which slots
are worn: the three lifecycle lists are discriminators, and the runtime activates the ones the
context calls for, which is why the whole union is seeded (the server activates a slot that is
already there rather than appending one). Spawn state is alive, so the live ids are the active
ones; everything else is carried empty, a coin balance included.

`overrideItemsIdsState` is the one adjustment to that derivation, per id: `active` forces the spawn
state — a skin the equipment rules would otherwise leave inactive — `quantity` sizes a stack,
which is how a drop bundle declares how many tokens it scatters, and `dropChance` (0–1) says how
often the id actually scatters when the entity dies. It never adds an id; the union decides
membership, an override only what a member starts as.

`dropChance` is meaningful only for an id the build carries in `dropItemIds`; on any other row it is
inert, and the resolver reports 1 there so the simulation reads one field and never a missing one.
Saying nothing means 1, which is what every world did before the field existed, and each drop id is
rolled independently — a build can pair a common drop with a rare one and have both decided on their
own. A deliberate 0 survives, because the wire field is explicitly optional: absent and zero are
different answers.

`inventoryItemsIds` is therefore only for what no lifecycle state ever activates. The instance holds
no item list of its own: it names entity-type defaults, and the items follow from them, so there is
exactly one place to read or change a starting kit.

A world that references no document runs on the foundation baseline for every entity type
([Content artifact](../explanation/content-artifact.md#document-families)). To change a baseline row
for one world, author a document in the Entity engine and reference it from that instance.

---

## `cyberia instance hints` — presentation hints

Manage the per-instance `CyberiaClientHints` document (palette, camera, status icons, interpolation).
These are presentation overrides only — never an instance or server identifier.

```bash
cyberia instance hints [instance-code] [options]
```

| Option                                                | Description                                     |
| ----------------------------------------------------- | ----------------------------------------------- |
| `--seed-defaults`                                     | Upsert canonical presentation-hint defaults     |
| `--export [path]`                                     | Export the hints document to JSON               |
| `--import [path]`                                     | Upsert hints from a JSON file                   |
| `--drop`                                              | Remove the hints document for the instance code |
| `--env-path <path>` · `--mongo-host <host>` · `--dev` | env / DB / dev overrides                        |

```bash
cyberia instance hints cyberia-main --seed-defaults
cyberia instance hints cyberia-main --export ./client-hints-cyberia-main.json
```

---

## `cyberia content audio` — audio assets and map audio

Imports recorded [`cyberia-audio`](https://github.com/underpostnet/cyberia-audio) assets into MongoDB and binds
them to a map. Every recording is a pair — `<name>.wav` and its `<name>.json` manifest — and the pair is the unit
of import: a WAV with no manifest beside it is skipped. Produce the pair with `cyberia-audio sfx coin` or
`cyberia-audio music combat`.

```bash
cyberia content audio [audio-code] [options]
```

| Option                                                | Description                                                          |
| ----------------------------------------------------- | -------------------------------------------------------------------- |
| `--import`                                            | Import WAV + manifest pairs; all of them when no code is given       |
| `--records-path <path>`                               | Records directory to import from (default: cyberia-audio `records/`) |
| `--map <map-code>`                                    | Target `cyberia-map` code to read or configure                       |
| `--set-default-music <audio-code>`                    | Default background music for `--map`                                 |
| `--set-event <logic-event-id:audio-code>`             | Bind an asset to a logic event (e.g. `combat`, `shoot`); repeatable  |
| `--env-path <path>` · `--mongo-host <host>` · `--dev` | env / DB / dev overrides                                             |

```bash
# Import every recorded asset, or a single one
cyberia content audio --import
cyberia content audio combat --import

# Configure a map, then read back what it resolved to
cyberia content audio --map FOREST --set-default-music exploration \
  --set-event projectile:shoot --set-event coin_drop_or_transaction:coin
cyberia content audio --map FOREST
```

An asset is identified by its `code` alone — `cyberia-audio` stores what a sound _is_ (`code`, `fileId`,
`manifest`) and never what it is for. `manifest.bus` is the `src/audio-module/<bus-id>/` directory the module
was authored in — the asset's natural route, recorded as provenance; a map binding decides where it actually
plays. Configuration lands in `cyberia-map-audio-conf`, one document per map code,
holding `defaultMusic`, a single `events` list and volume/loop/crossfade `settings`. Each binding is the same
pattern the skill model uses — a semantic `logicEventId` resolving to an `audioCode`:

```js
{ logicEventId: 'combat', audioCode: 'combat', settings: { bus: 'music', loop: true, crossfadeMs: 800 } }
{ logicEventId: 'hit', audioCode: 'hit' }
```

`bus` is one vocabulary with one spelling — `music` and `sfx`, declared once in
`SharedDefaultsCyberia.AUDIO_BUSES`. The same two ids name the `cyberia-audio/src/audio-module/<bus-id>/`
directory an asset is authored in, the argument `cyberia-audio <bus-id> <id>` dispatches on, the `bus` a
recorded manifest carries, and the route a binding's `settings.bus` selects.

The event vocabulary is centralized the same way: `SharedDefaultsCyberia.AUDIO_LOGIC_IDS` declares the
events a binding may answer and the bus each one naturally routes to, `cyberia-server-defaults` holds the seed's
bank (`DEFAULT_AUDIO_BANK`) and its bindings (`DEFAULT_AUDIO_BINDINGS`, expanded by `buildAudioEventBindings`),
and `cyberia-client/src/audio/audio_events.h` holds the same ids for the emitting side. A binding naming an
unknown event, or an asset the bank does not carry, throws at import rather than playing silence.

The default bank binds `projectile`, `coin_drop_or_transaction`, `drop`, `item-pickup`, `victory`, `level-up`,
`death`, `heal`, `hit`, `portal`, `ui-click` and `footsteps` as one-shots, and `combat`, `boss`, `portal-cooldown` and
`craft` as music. `victory` is a cue rather than a bed: completing a quest is an event, and holding the
bus for it would take the map's music away for the length of a flourish. `hit` follows the server's damage events, so it sounds for any entity in view rather than
only for the player; `level-up` and `death` arrive as server `audio_event` broadcasts, so a level gained or a defeat sounds for every viewer in reach; `ui-click` follows a tap the interface accepted.

`item-pickup` fires where every route into the inventory bar converges — world loot flying in, a quest
reward, a purchase, an assembly output — so one emission covers them all. It is deliberately plainer than
`coin`, which stays the reward gesture reserved for currency.

`craft` is a held bed rather than a cue, the same shape as `portal-cooldown`: it takes over the map's music
for exactly as long as a recipe's assembly bar charges, loops seamlessly while the player waits, and releases
back to the map on completion. Both holds are arbitrated in `audio/audio_context.c`, which is also what makes them
outlive a combat exchange instead of being cut by it — the modal owns the bar and only reports whether one is
running.

Two cues are about the crowd rather than about one event, because sounding them per entity buries the bus.
`heal` is a milestone: regeneration ticks constantly and in small amounts, so it sounds only when an entity's
life crosses back above zero, 25%, 50% or 75%, once per snapshot however many entities crossed. `footsteps`
is a cadence: one gait cycle repeats for as long as anything with feet is walking in view, at one rate for the
whole scene rather than one per walker.

Portal audio follows the authoritative teleport charge, never the map code: `onPortal` holds `portal-cooldown` as
a bed for as long as the charge runs, and completing it fires the `portal` one-shot while the departing map's
bindings are still resident. An intra-map portal moves the player without changing maps, so watching the map code
was silent for exactly that case; stepping off the pad drops the bed without sounding the jump.

Whether a binding behaves as a bed, a one-shot or a transition follows from the logic event that fires it and the
settings it carries, not from a classification stored twice. The code is checked against the imported assets, so
an unimported one is rejected rather than stored as a dangling name. Bindings merge by `logicEventId`: naming an
event replaces that binding and leaves the others in place. `--map` on its own prints the current configuration
and writes nothing.

The seed is the exception, and deliberately so: it states a map's complete binding set, so re-running it
converges. A binding whose logic event the bank no longer declares — a renamed cue, for instance — is dropped and
logged, instead of surviving as a name the client would keep asking the engine to resolve.

`settings.bus` selects `music` or `sfx` on the binding. It does not classify the asset.
A binding stated without settings keeps the settings it has, or takes the natural routing of its event: a music
event loops on the music bus, and a one-shot plays once with no crossfade. Other omitted settings inherit client or
map defaults. Supported overrides include volume, loop, crossfadeMs, pitch, pan, and priority.

Record the bank and seed one instance from the engine repository root:

```bash
cyberia run-workflow seed-audio --records-only
cyberia run-workflow seed-audio --instance my-instance --dev --mongo-host 127.0.0.1
```

The first command records thirteen WAV and manifest pairs and touches no database.
The second also upserts generic File references, CyberiaAudio metadata, and the audio configuration of one
instance's maps: it reads that instance's own `cyberiaMapCodes` and scores every one of them with the same bank,
bindings and default bed. `--instance <instance-code>` is required unless `--records-only` is set. Every map falls
back to the `exploration` bed; what makes a place sound different is the event that fires there. The instance must
exist and declare at least one map, or the run fails without writing anything.

The seed states each map's whole configuration, so re-running converges rather than accumulating: a bed is
reassigned and a binding the bank no longer declares is dropped.

The Studio map editor edits the same configuration. Its Audio section picks one asset per event, with `idle` as the
default music, and saves the complete binding set of the map. **Seed default** writes to one map what the seed writes
to each map of an instance. It does not record or import the bank, so an asset the collection does not hold is refused.
It reuses the existing engine environment resolution. Full seeding requires that deployment configuration and MongoDB.
Use `--records-path` to select the output directory.
An asset's generic File `_id` is derived from its code and the bytes themselves, so re-importing an unchanged
bank rewrites nothing, and a changed render lands on a new `fileId` while the blob it replaced is deleted in the
same step. That is what keeps the client honest: it fetches a WAV as `/api/v1/file/blob/<fileId>` and caches it, so
new bytes under a reused id would go on playing the old sound. `cyberia-audio.fileId` is registered in
`src/api/file/file.ref.json`, which is the list `underpost db clean-fs` treats as the complete set of File
references — a blob no registered field points at is deleted by that sweep. Deleting an asset, through the API or
by restoring an instance over it, deletes its blob with it. Interrupted imports can be rerun safely.

Recording produces nothing for the client to ship: `cyberia-client` bundles no WAV and fetches every asset from
engine-cyberia by code, so an asset is reachable only once it is seeded.

The client resolves `logicEventId → audioCode → fileId → /api/v1/file/blob/:fileId` and caches decoded WAVs.
Missing remote content uses the generated local bank. Unknown effects become silence.
Regenerate the local bank before building the client after changing audio content.

---

## `cyberia chain` — Besu + ObjectLayerToken

Hyperledger Besu IBFT2 network and ERC-1155 `ObjectLayerToken` (CKY) lifecycle.

### Network

```bash
cyberia chain deploy [options]            # deploy IBFT2 network to Kubernetes
cyberia chain generate-manifests [opts]   # generate manifests without deploying (same options)
cyberia chain remove [--namespace besu] [--clean-keys] [--clean-manifests]
```

Key `deploy` options: `--validators <n>` (4) · `--chain-id <id>` (777771) · `--block-period <s>` (5) ·
`--epoch-length <n>` (30000) · `--besu-image <img>` · `--node-port-rpc <port>` (30545) ·
`--node-port-ws <port>` (30546) · `--namespace <ns>` (besu) · `--pull-image` · `--skip-generate` ·
`--skip-wait`.

### Contract

```bash
cyberia chain compile
cyberia chain test
cyberia chain deploy-contract --network besu-k8s   # deploys ObjectLayerToken, mints initial CKY
```

### Keys

```bash
cyberia chain key-gen                                       # new secp256k1 deployer key
cyberia chain set-coinbase --private-key 0xYOUR_KEY
cyberia chain set-coinbase --from-file ./engine-private/eth-networks/besu/<address>.key.json
```

### Tokens

```bash
cyberia chain register --cid bafkrei... --supply 1               # 1 = NFT, >1 = semi-fungible
cyberia chain register --item-id hatchet --from-db --supply 1    # the current Cyberia definition of the item
cyberia chain batch-register --from-db --items '[{"cid":"bafkrei...","supply":1},{"itemId":"wood","supply":500000}]'
cyberia chain bind     --cid bafkrei...                          # index an existing registration, no transaction
cyberia chain index    [--follow 5000] [--confirmations 0]       # project events into ItemLedger (idempotent, checkpointed)
cyberia chain reconcile                                          # correct projected balances against the chain
cyberia chain mint     --token-id 0 --to 0xABCD... --amount 1000000000000000000000
cyberia chain transfer --from 0x... --to 0x... --token-id 0 --amount 1000
cyberia chain burn     --token-id 0 --address 0x... --amount 500
cyberia chain balance  --address 0xABCD... --token-id 0
cyberia chain status   [--network besu-k8s]                     # chain id, block, supply, pause state
cyberia chain pause   [--network besu-k8s]                      # owner-only transfer freeze / resume
cyberia chain unpause [--network besu-k8s]
```

The token id is the canonical content digest as a uint256 (`uint256(contentHash)`), never derived from the item id or from the CID text.
`--from-db` resolves the CID the item catalog binds to the label. Every registration is recorded as an
ItemLedger binding (`chainId + contractAddress + tokenId → olCid`); `chain index` projects the
contract's events into registrations, transfers and balances, `chain reconcile` checks the balances
against the chain.

---

## `cyberia content release` — versioned content

The data release of `cyberia-content`. A deploy never drops content: it builds a candidate release
into its own database, validates it, and promotes it by pointer.
[Content releases](../explanation/content-releases.md) holds the model;
[Local content development](../how-to/develop-content-locally.md) the daily workflow around it.

| Subcommand                                 | Description                                                                                                                                                                                                                                                   |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prepare <release-id> --channel <channel>` | On the host: fetch the revision the deployment lock pins, from the channel's repository, into a read-only workspace (`--store`)                                                                                                                               |
| `build <release-id>`                       | Build, ingest (the foundation, the release sagas, then each instance), publish and validate a release `--from source` (the prepared workspace), `backups` (the local artifact) or `workspace`; a failed release resumes, `--reset` starts its candidate again |
| `validate [release-id]`                    | Run every check again and record the report; with no release named, check the workspace                                                                                                                                                                       |
| `live-changes`                             | Name the live changes of the active release that its build does not hold; exits 1 when there are any                                                                                                                                                          |
| `inspect <release-id>`                     | The stage that stopped a release, its waiting, blocked and failed tasks, and its audit trail                                                                                                                                                                  |
| `promote <release-id>`                     | Serve a validated release; running engines rebind and reload the game servers. Refuses while the active release has live changes, unless they are discarded (see below)                                                                                       |
| `rollback`                                 | Serve the release that was active before the current one                                                                                                                                                                                                      |
| `retire`                                   | Stop serving the active release: the workspace serves again; `rollback` re-promotes it                                                                                                                                                                        |
| `status`                                   | List the ledger and the active release                                                                                                                                                                                                                        |
| `prune [--keep n]`                         | Drop old releases: their databases and ledger entries; never a building, validated or active release, the rollback target, or a render a player owns                                                                                                          |
| `activate`                                 | Bind this process to the active release                                                                                                                                                                                                                       |
| `rebase [--apply]`                         | Point each release at its database under the configured content base, after the base database was renamed; prints the plan without `--apply`                                                                                                                  |

```bash
cyberia content release prepare v3-4-5-8b4d643-04f978b0 --channel private
cyberia content release build v3-4-5-8b4d643-04f978b0 --from source        # in the Release Job
cyberia content release build local-1 --from backups --instances test --dev
cyberia content release build local-2 --from workspace --dev
cyberia content release validate                      # the workspace, before any build
cyberia content release retire                        # back to the workspace after a local rehearsal
cyberia content release live-changes                  # what the next promotion stops serving
cyberia content release promote v3-4-5-8b4d643-04f978b0
cyberia content release rollback
```

`build --from source` runs the repository's own `npm ci`, `npm test` and `npm pack` on a copy of
the workspace, with no Secret in their environment, then checks that the artifact has the locked
digest and revision. A release carries the worlds the deploy serves: one instance per variant of
`conf.instances.json`. `/` serves `amethyst-strata-expansion`, and `/test` serves `test`. A
production runtime promotes only a release built from an exact source revision.

A promotion stops serving the live changes of the active release. `promote` and `build --promote`
refuse while there are any, unless the operator discards them:
`--discard-live-changes <release-id> --discard-reason <reason>`. It takes the id of the active
release, or `active`, and the reason must not be empty. The ledger records both with the changes in an audit
entry. To keep the changes, export them first with `content source export-live`.

```bash
cyberia content release promote v3-4-5-8b4d643-04f978b0 \
  --discard-live-changes v3-4-4-1a2b3c4-04f978b0 --discard-reason "the hotfix is in the next release"
```

## `cyberia content baseline` — production content baselines

A capture of what the active release serves, in the object store, for review on a development host.
Git never carries it. [Export the live content](../how-to/deploy-a-release.md#export-the-live-content)
holds the workflow.

| Subcommand                             | Description                                                                                                                                                                      |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `capture [--attempts <n>]`             | On the production control host: capture the active release database, its Files, its ledger row and the CIDs players own                                                          |
| `list`                                 | The baselines of this deployment: `available`, `failed` or `incomplete`, size, verified                                                                                          |
| `inspect [baseline-id]`                | Release, source revision, consistency proof, scope, streams and verifications                                                                                                    |
| `verify [baseline-id]`                 | Read every part, check checksums, seal and archive inventory, record the result                                                                                                  |
| `download [baseline-id]`               | Download and verify into `UNDERPOST_BASELINE_CACHE` (`~/.cache/underpost/content-baselines`)                                                                                     |
| `restore <baseline-id> --confirm <id>` | With `--dev`: restore into the sandbox MongoDB the release database under its local name, its Files by id and its ledger row, and read them back; refuses the source replica set |
| `prune [--keep <n>] [--dry-run]`       | Remove baselines beyond `--keep` (5), and failed or abandoned captures                                                                                                           |

## `cyberia content source` — the content source

The `cyberia-content` checkout of this host, reconciled with the content production served.

| Subcommand                                | Description                                                                                                                                                                                                     |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `export-live [--baseline <id>] [--apply]` | Export every world and the global content of the release a production content baseline captured into `cyberia-content`, read by the current models. Restore the same baseline first. Writes only with `--apply` |

```bash
cyberia content source export-live --dev                  # the newest production baseline: what changes
cyberia content source export-live --apply --dev          # write it as source
```

With `--cycle`, the command takes the baseline of the cycle and needs `--apply`. It records the
baseline, the release it served, the files it wrote and the digest of the source tree.

## `cyberia content workspace` — the content workspace

The content database of this host: the documents the portal authors and serves while no release
is active.

| Subcommand | Description                                                                                                                                                 |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `inspect`  | Report the Cyberia collections of this host by cleanup scope, the Saga Engine workflows of each moderator, and every collection a cleanup keeps. Reads only |
| `import`   | Import the release content of the artifact: its foundation, the release sagas, then the release instances. Adds what is absent and keeps what is stored     |
| `drop`     | Bootstrap only: empty the content collections and the File documents only they referenced. Needs `--confirm <deploy-id>`                                    |
| `reset`    | On a development host (`--dev`): `drop` with the Object Layer purge, then `import` and check the workspace. Needs `--confirm <deploy-id>`                   |

```bash
cyberia content workspace inspect --dev
cyberia content workspace drop --confirm dd-cyberia --dry-run --dev                        # what each database loses and keeps
cyberia content workspace drop --confirm dd-cyberia --dev
cyberia content workspace drop --confirm dd-cyberia --include-saga-engine --dry-run --dev  # the workflows too
cyberia content workspace drop --confirm dd-cyberia --release local-1 --dev
cyberia content workspace reset --confirm dd-cyberia --dry-run --dev
cyberia content workspace reset --confirm dd-cyberia --dev
cyberia content workspace import --dev
```

`drop` empties a workspace; `reset` rebuilds it from the artifact. A cleanup works over the Underpost
collection operations (`underpost db collection empty`, the same code) by scope:

| Scope          | Collections                                                                                       | Taken by                                       |
| -------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `content`      | Each `cyberia-*` API the host mounts that is neither runtime state nor an item definition         | `drop`, `reset`                                |
| `runtime`      | The player records: players, sessions, tickets, drops, market listings and claims, quest progress | `--include-runtime`                            |
| `object-layer` | Item definitions, render frames, atlases, their Files, IPFS pins and MFS paths, by the purge      | `reset`, `content object-layer --drop`         |
| `saga-engine`  | The Saga Engine workflows of every moderator, in the main database                                | `--include-saga-engine`, development host only |

Every cleanup keeps users and moderators, platform collections, content releases, lifecycle
journals, the server and map registries and the procedural records. A File goes only when no
registered collection of any database of the host references it. The Object Layer purge keeps
each definition ItemLedger registers, and keeps them all while ItemLedger does not answer.

The plan (`--dry-run`, and the `plan` of every run) names the server, each database with each
collection it empties, its documents and File references, the purge, the workflows of each
moderator, and each collection it keeps with its class. The target resolves again before the first
write and must still be the one the plan read. Databases take no single transaction: the `result`
names each step it `completed`, the step that `failed` and the steps that `remain`, and the command
exits 1. Run the same command again to complete it; a completed cleanup finds nothing to do. A drop
of the workspace then invalidates the content caches of the host (`cache`).

`content audit` compares the stored labels with the artifact; `inspect` reports what each
collection holds and who owns it. Neither writes. `reset` refuses without `--dev`; `drop` is never
part of a deploy; `--include-saga-engine` refuses without `--dev` and with `--release`.

With `--dev`, `content baseline restore`, `content workspace drop` and `reset`, and
`content source export-live` write only to the MongoDB of a Development Sandbox session of this host
(`underpost sandbox up`): the development database of the deploy must be the address of its MongoDB
forward. They refuse any other database before they write.

## `cyberia content lifecycle` — content lifecycle

One cycle of content maintenance and release across the hosts of a deployment, from the
infrastructure backup to the runtime convergence.
[The content lifecycle](../explanation/content-lifecycle.md) holds the model;
[Run a content lifecycle](../how-to/run-a-content-lifecycle.md) the workflow.

| Subcommand                           | Description                                                                                                                                                                                     |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `start`                              | Start a cycle of this deployment and print its plan; `--saga`, `--instance`, `--map`, `--item` name its scope. With `--dev`, a development rehearsal                                            |
| `list`                               | The cycles of this deployment, newest change first                                                                                                                                              |
| `doctor [cycle-id]`                  | Report this host: node, role, tunnel, contexts, targets, checkouts, target database, permitted stages; with `--dev`, its Development Sandbox. With a cycle, record its preflight the first time |
| `plan <cycle-id>`                    | The state of each stage, whether this host may run it, and the next stage with the commands that ran and those left                                                                             |
| `handoff <cycle-id>`                 | The plan as text for the operator of the next host                                                                                                                                              |
| `share <cycle-id>`                   | On the control node: open one cycle to one workstation peer until Ctrl+C, expiry or revocation (`--peer-id`, `--port` 7735, `--hours` 8) and print the `CYBERIA_LIFECYCLE_SHARE` to set         |
| `revoke-share <cycle-id> <share-id>` | On the control node: end an open share (`--reason`); its service refuses every request from then on                                                                                             |
| `verify <stage> --cycle`             | Verify a stage from the records its domain owns and record the evidence; `--backup`, `--baseline` name the record                                                                               |
| `inspect <cycle-id>`                 | The stored cycle with the newest events of its journal (`--events <n>`, 50)                                                                                                                     |
| `cancel <cycle-id>`                  | Stop a cycle (`--reason`): it takes no stage and no operation after this                                                                                                                        |

```bash
cyberia content lifecycle start --saga amethyst-strata-expansion
cyberia content lifecycle doctor dd-cyberia-202611051200-a1b2c3
cyberia content lifecycle handoff dd-cyberia-202611051200-a1b2c3
cyberia content lifecycle verify infrastructure-backup --cycle dd-cyberia-202611051200-a1b2c3
cyberia content lifecycle inspect dd-cyberia-202611051200-a1b2c3 --events 20
```

`plan`, `handoff`, `list` and `inspect` change nothing. `doctor` changes no content. Every lifecycle
command exits 0 when it succeeds, 1 when it fails and 3 when a precondition blocks it.

The cycle lives in the runtime database of the production deployment. On the control node, each
command reaches the primary through a forward it opens and closes, in the MongoDB namespace of
[the placement](../../nexodev/how-to/place-resources-in-namespaces.md); `--namespace` overrides it. A workstation sets
`CYBERIA_LIFECYCLE_SHARE` to the value that `share` prints: its commands then read the cycle and
record their stages through the share, and `--mongo-host` and `--dev` address only the data of the
command. Through a share, `start`, `list` and `cancel` refuse: they run on the control node. A
development drop or reset in a cycle refuses the replica set the baseline of the cycle came from. A
reset in a cycle also refuses until the content artifact is the build of the committed live export of
the cycle. A cycle that started under another stage order is `superseded`: every command refuses it
but `cancel`.

Each stage completes for one execution target: the deployment, the Development Sandbox of one
workstation, or its `cyberia-content` checkout. `plan`, `handoff` and `doctor` evaluate the cycle
against the targets this host observes. `content baseline restore` and `content workspace reset`
refuse to run again for a target they are complete for, unless you pass `--new-attempt`.

These commands take `--cycle <cycle-id>` and record what they do in the journal of the cycle:
`content baseline capture`, `verify` and `restore`; `content workspace import`, `drop` and `reset`;
`content source export-live`; `content import`; `content saga sync`; `content release validate`;
`release build`, `lock` and `publish`. A command that runs a stage first checks that this host may
run it and that the stage before it is complete. Any other command needs a host that takes a
context in the cycle. A refused stage records a blocked event.

## `cyberia release` — product repositories

Builds the product repositories, pins them in the deployment lock and publishes them. Each
repository, its release profile and its code graph directory come from `releaseRepositories` in
`src/projects/cyberia/catalog-cyberia.js`.

| Repository           | Profile             | `release build` writes                                                                                      |
| -------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------- |
| `cyberia-content`    | `data-release`      | the code graph, then `dist/` and `artifacts/cyberia-content-<version>.tgz`, with its own `pack`             |
| `cyberia-audio`      | `source-sync`       | the code graph                                                                                              |
| `cyberia-hardhat`    | `source-sync`       | the code graph, then `test/support/object-layer-identity-vectors.json` and `README.md`                      |
| `cyberia-deployment` | `source-sync`       | the `dd-cyberia` conf and package manifest, the runtime images and the manifests                            |
| `cyberia-server`     | `container-release` | the code graph, instance manifests, deploy scripts, `README.md`, Dockerfiles, the CD workflow               |
| `cyberia-client`     | `container-release` | the code graph, status pages, instance manifests, deploy scripts, `README.md`, Dockerfiles, the CD workflow |

| Subcommand                        | Description                                                                                                                                                                                                                                                                                                                                  |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list [--profile <p>] [--locked]` | Print `<name> <repository> <profile>`; `--locked` prints only the repositories the lock pins, with the revision as a fourth field                                                                                                                                                                                                            |
| `build [names...]`                | Set the [release instances](../how-to/run-the-docker-stack-locally.md#release-instances) in `conf.instances.json`, then build the named repositories. A build of a game checkout takes `--node-name <node>`, the node its production manifests name, or `--dev`. With no names: the runtime contract, every repository, then the secret scan |
| `lock`                            | Pin the committed revision of every repository but the deployment, and the content artifact, in `underpost.lock.json` of the deployment                                                                                                                                                                                                      |
| `verify`                          | Exit non-zero unless the installed content artifact is the one the lock pins                                                                                                                                                                                                                                                                 |
| `publish [names...]`              | Push the named checkouts (default: all of them) to the repositories of `--channel public` or `--channel private` (required), and track them as origin; the deployment goes last. `--dry-run` prints each destination with its branch, remote head and local head, tracks it as origin and lists the commits it lacks, with no push           |
| `clean [names...]`                | Discard every change not committed in the checkouts a build writes: the game, Hardhat and deployment checkouts. Commits stay                                                                                                                                                                                                                 |

```bash
cyberia release build --node-name <node> --commit     # the contract, every repository, the secret scan
cyberia release lock --commit                         # pin what the build committed
cyberia release publish --channel private --dry-run  # each destination: branch, remote head, local head
cyberia release publish --channel private            # to the private counterparts
cyberia release publish cyberia-server --channel public  # one checkout, to its public repository
cyberia release -f publish cyberia-server --channel private  # force push: it can rewrite the history
cyberia release list --locked                         # <name> <repository> <profile> <revision>
cyberia release build cyberia-server cyberia-client --dev --no-graphify   # what a deploy outside production builds
cyberia release verify                                # the content check of the image build
cyberia release build cyberia-audio --commit          # only the code graph of cyberia-audio
```

`-f`, before or after the subcommand, forces the operation; only `publish` reads it, and pushes with
`-f`. `--commit` commits what a build or a lock writes. `lock` refuses a checkout with changes that are
not committed, and a content artifact built at another revision than its checkout. The deployment
holds the lock and pins no revision of its own: a deploy takes it at its branch tip, and every
other repository at the revision it pins. `publish` pushes the deployment only after every
other checkout it publishes. The lock format is the platform
[source lock](../../nexodev/explanation/source-releases.md#the-source-lock).

The code graphs are on for Cyberia. `build` builds each graph that is not fresh, in
`docs/graphify-out/`, and commits it with `--commit`. `lock` refuses a graph that is stale at the
revision it pins. `publish`, also with `--dry-run`, refuses a graph that is stale at the revision the
lock pins, and pushes nothing. `--no-graphify`, before or after the subcommand, skips the graphs for
that stage; `--graphify` turns them on. See
[Generate Code Graphs](../../nexodev/how-to/generate-code-graphs.md) for the toolchain, the
freshness rules and the fixes.

## `cyberia content catalog` — item bindings

```
cyberia content catalog reconcile --dev
cyberia content catalog check [--instance <codes>] [--ipfs] --dev
```

| Command     | Does                                                                                                                                                                                                                    |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reconcile` | Asks the Object Layer authority about every binding and unbinds an item whose definition it no longer offers: archived, a draft, or unknown. Idempotent. Also `POST /api/v1/cyberia-item-catalog/reconcile` (moderator) |
| `check`     | Reads each world as the game server receives it and reports every item that cannot run. `--ipfs` also checks how each bound definition is stored: binding, content, MFS and pin. Exits 1 on an error                    |

The bindings themselves change in the **Cyberia Item Catalog** view or over REST: `POST
/api/v1/cyberia-item-catalog { itemId, objectLayerCid, expectedCid }` binds while the item runs
`expectedCid` and answers 409 otherwise; `GET /unbound?q=` lists the items a bind can add;
`GET /:itemId/history` and `GET /:itemId/diagnostics` (moderator) read the history and the IPFS
state. See
[Manage runtime bindings](../how-to/manage-runtime-bindings.md).

## `cyberia player` — player records

```
cyberia player held [--universe <code>] --dev
cyberia player rebind-held <item-id> [--universe <code>] [--apply] --dev
```

| Command       | Does                                                                                                                                   |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `held`        | Lists the held stacks of every profile: universe, world, label, definition, reason, and the stack, unit and profile counts             |
| `rebind-held` | Gives the held stacks of a label the definition the catalog binds now, in the profile and its worlds. Skips every profile in a session |

`rebind-held` reports without `--apply`. See
[the player service reference](player-service.md#operator-commands) and
[Enable player accounts](../how-to/enable-player-accounts.md#held-stacks).

## `cyberia content skill` — skill documents

```
cyberia content skill migrate [--apply] --dev
```

Gives each stored skill without a `skillId` the id of a free compiled skill of the same trigger item
and handler, from the foundation and the sagas of the content artifact. A skill no compiled skill
matches takes the slug of its trigger item and its name (or its handler), so two items never share an
id by chance. Two skills of one document never share an id, and an id a skill holds never changes.
The command removes the `logicEventIds` list. One skill id must name one definition (one handler and
one summoned entity) in the whole collection: the report lists each conflict under `conflicts`, the
command then writes nothing and exits 1. Prints the report as JSON and writes nothing without
`--apply`. A second run changes nothing. Run it before the engine serves skills: a skill without an
id cannot run (see [the skill model](../explanation/game-server.md#skills)).

## `cyberia content population` — map populations

```
cyberia content population migrate [--apply] --dev
```

Moves every version 2, 3, 4 or 5 map population of the Procedural Engine to the current version.
Each strategy takes its resolution, and each palette reference its global id with the same colors.
Each publication asset names its revision and its result, and the plan takes its manifest hash. Of a
version 2 or 3 record, a kept item keeps the CID it read, with the binding revision that bound it; an
excluded item is removed and the active work of its runs stops; every entity-default change is kept
in full for review, and the default it names joins the defaults workspace; a publication before its
commit is cancelled. Then it moves every job spec stored before the global palettes: its templates
take their palette roles and its palettes their global ids, with the same colors, seeds and run. A
job whose items still generate waits for a later run. No binding, CID or default changes. A record of
another earlier version stays outdated and read-only: delete it. The command reads the content
artifact. Prints the report as JSON and writes nothing without `--apply`. Exits 1 while a record
stays outdated or a job waits or cannot be mapped. A second run changes nothing. See
[the Procedural Engine reference](procedural-engine.md#migration).

```
cyberia content population prune [--apply] [--retention-days <days>] --dev
```

Clears the working copies of every map population closed for longer than the retention window (14
days by default): its map draft and its instance, universe and default drafts, with each draft
thumbnail that no content or release database and no population draft references. A published
population keeps its publication record and its targets, and takes `draftsPrunedAt`. An open
population, one whose publication runs or waits for its reload, or one a live worker lease holds,
stays as it is; `--apply` checks each condition again in its write. Prints what it clears, with the
bytes each record held and the files it deletes and keeps, and what the window keeps, as JSON; writes
nothing without `--apply`. A second run clears nothing. See
[Working copies after publication](../explanation/procedural-engine.md#working-copies-after-publication).

## `cyberia runtime-indexes` — runtime record indexes

```
cyberia runtime-indexes [--apply] --dev
```

Compares the indexes of the runtime records with the ones their models declare: players, sessions,
tickets, social links, quest progress, world drops, market listings and claims, the operator trail,
the server and map registries, the content release ledger and the Procedural Engine records
(`CYBERIA_RUNTIME_APIS`). Each model lists `toDelete`, the count of unkeyed records, `toDrop`, the
stored indexes no model declares, and `toCreate`, the declared keys not stored. An unkeyed record
has no value in a required field of a unique key that covers every record, such as a profile
without `universeCode` or quest progress without `player`. No read reaches it, and the index keys
all of them under `null`, so two of them stop its build.

`--apply` deletes the unkeyed records and gives their count in `deleted`. Then it syncs each model
with Mongoose `syncIndexes`: it drops `toDrop`, then builds `toCreate`, unique, compound and TTL
alike. Two records that share a complete unique key stop that model, and `error` holds the MongoDB
message with the key: the sync deletes no record that a read reaches. Prints JSON, and exits 1
while something differs or an error remains. A second run changes nothing.

These collections hold no index that a model does not declare, so the sync owns all of their
indexes but `_id_`. Platform collections such as `users` build their own indexes and stay out. A
content release database syncs its indexes when it is built. The deploy runs
`runtime-indexes --apply` in Stage D, on the deployed image, before the rollout
([deploy a release](../how-to/deploy-a-release.md)).

## `cyberia content map-registry` — map owners

```
cyberia content map-registry [--release <release-id>] [--apply] --dev
```

Compares the map owners of the [map registry](../explanation/map-registry.md) with the maps and
instances of the catalog the host serves: the active release, else the workspace. `--release` takes
the catalog of one release. Prints the changes and the defects as JSON, and exits 1 on a defect. It
writes only with `--apply`, in one transaction; a run without a change writes nothing.

## `cyberia ipfs` — IPFS storage

```
cyberia ipfs migrate [--apply] --dev
```

Moves IPFS storage to the CID-first layout: one registry record per CID, every stored definition
listed under `/object-layer/cid/<cid>/`, no listing by item id. Prints the report as JSON; it
writes only with `--apply`. See [IPFS storage](../../object-layer/explanation/ipfs-storage.md).

## `cyberia content` — content artifact and sagas

The artifact of the content root (`CYBERIA_CONTENT_ROOT`, the `cyberia-content` checkout by default)
is the only content source. These commands show its identity, audit serialized content against it,
import it and follow its sagas. See [Content artifact](../explanation/content-artifact.md). Content
is authored, generated, validated, built and packed in the `cyberia-content` repository, with its
own CLI. A command that needs no content never resolves the content root.

```bash
cyberia content status
cyberia content audit --dev
cyberia content audit --backup ./backups/FOREST,./backups/TEST
cyberia content import --dev --dry-run
cyberia content import --dev
cyberia content saga list --dev
cyberia content saga inspect amethyst-strata-expansion --dev
cyberia content saga check amethyst-strata-expansion --dev
cyberia content import --saga amethyst-strata-expansion --dry-run --dev
cyberia content import --saga amethyst-strata-expansion --dev
cyberia content import --saga amethyst-strata-expansion --instance cyberia-main --dev
cyberia content import --saga amethyst-strata-expansion --saga-engine --dev
cyberia content import --saga amethyst-strata-expansion --saga-engine-only --moderator admin --dry-run --dev
cyberia content saga sync amethyst-strata-expansion --dev
cyberia content saga sync amethyst-strata-expansion --apply --dev
cyberia content saga consolidate --dev
cyberia content saga consolidate --apply --dev
```

| Subcommand            | Description                                                                                                                                                                                                                  |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`              | Print the artifact identity                                                                                                                                                                                                  |
| `audit`               | Classify every label the database (or `--backup <dirs>`) names or stores, and plan each artifact label                                                                                                                       |
| `import`              | Add the foundation; `--saga <code>` adds one saga and the world it joins (`--saga-engine` also creates its Saga Engine workflow); `--global` restores the global content; `--release <id>` writes into that release database |
| `saga list`           | Every saga of the content checkout, the artifact, the workspace and the Saga Engine workflows, with the state of each source; filters as in the API                                                                          |
| `saga inspect <code>` | One saga: each source, its worlds, its counts, its shared maps and items, and its placement                                                                                                                                  |
| `saga check <code>`   | The gates and the blocking rows of the completeness report of a saga of the artifact; exits 1 while a gate is blocked                                                                                                        |
| `saga sync <code>`    | Plan the provider of each quest and action of a stored saga; `--apply` writes it; exits 1 while a provider waits for a choice, conflicts or fails                                                                            |
| `saga consolidate`    | Merge the Saga Engine workflows each moderator kept for one saga into one; `--apply` writes the merge. Run it before the runtime index sync                                                                                  |

`import` writes Object Layer definitions and their catalog bindings, entity-type defaults, skills,
maps, quests, dialogues, market profiles and actions, in that order. An Object Layer item is
planned by identity against the definition its label is bound to: absent, in sync, or differs. A
label or a document that differs is reported and kept; `--rebind` moves it to the artifact, and a
rebound label gets a new definition beside the earlier one. A rebind of a quest, an action, a map
or a market writes only the revision it planned against. Render, quest and action sources, and
placed maps stay as Studio set them. `--dry-run` plans and writes nothing. After a write to the
workspace it invalidates the content caches of the host; the report names them in `cache`. The
command prints its report as JSON and exits 1 on an error or a lost rebind.

`content import --saga` imports one saga of the artifact into the domain. `content workspace import`
imports the whole release content of the artifact: the foundation, every release saga and every
release instance.

### Import a saga

`content import --saga <code>` adds a saga to a world. It never restores a snapshot and never
replaces a world.

| Record                   | When absent                                                           | When stored                                                                 |
| ------------------------ | --------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `CyberiaSaga`            | Inserted                                                              | Kept; a record that differs is reported, and `--rebind` writes it           |
| The world                | Created: the authoring world, or a named one with `--create-instance` | Kept with every setting; it takes the saga maps it lacks and a new revision |
| Its conf                 | Created with the runtime defaults                                     | Kept; it takes the entity-type defaults it lacks                            |
| A saga map               | Inserted                                                              | Kept with its entities, grid and metadata                                   |
| A map another world owns | —                                                                     | Stays in that world: the report names it in `ownedElsewhere`                |
| A place of the saga      | —                                                                     | Joins no world                                                              |

The default world is the authoring world named after the saga. `--instance <code>` adds the saga to
another world; a world that does not exist is refused with exit 1, unless `--create-instance`. The
saga record, the documents of the saga, the world, its conf and the map registry change in one
transaction: a failure writes none of them, and a rerun completes the import. Two imports at once
store each document once. The Object Layer items of the saga publish before the transaction.

The report holds `artifact`, `database`, `served` when the host serves a content release instead of
this database, `saga`, `targetInstance` (`created`, `confLinked`), `instanceConf` (`created`,
`defaultsAdded`, `defaultsPresent`), `maps` (`attached`, `alreadyAttached`, `ownedElsewhere`),
`places`, `families` (per family: `inserted`, `inSync`, `differsKept`, `rebound`, `conflict`),
`conflicts`, `registry` and `errors`.

#### Create the saga in the Saga Engine

The import writes the saga record and its document shells, but a moderator works on a saga in the
Saga Engine through a workflow, and each moderator has their own. No start, list or read creates a
workflow: only this command or Create from seed in the Saga Engine does. Two options create it:

| Command                                           | Domain documents | Saga Engine workflow |
| ------------------------------------------------- | ---------------- | -------------------- |
| `content import --saga <code>`                    | Imported         | None                 |
| `content import --saga <code> --saga-engine`      | Imported         | Ensured              |
| `content import --saga <code> --saga-engine-only` | Skipped          | Ensured              |

The workflow belongs to `--moderator <username>` (`admin` by default), a user with the moderator or
admin role. It opens on the seed the content source holds, else the stable publication of the saga,
else the empty package. `--saga-engine-only` writes no domain document, world, conf or map registry
entry. The two options take `--saga` and author in the workspace: no `--release`. They exclude each
other: the command refuses both with exit 1. A saga that `cyberia-content.config.js` names in
`ignoreSagas` is refused in all three modes, with exit 1. A rerun creates nothing new: `sagaEngine.status` is `in-sync` when the
newest revision of the workflow is that package. A workflow with another revision keeps it:
`differs` names both digests, and a package replaces it only from the Saga Engine. `--dry-run` reports
`planned` and writes nothing.

The report adds `sagaEngine`: `context` (`<host><path>`), `database` (the database of the workflows),
`moderator`, `status` (`planned`, `created`, `in-sync`, `differs`), `workflowId`, `revision`, `digest`
and `source` (`kind`: `content`, `published` or `shell`; `digest`). `--saga-engine-only` reports
`documents: "skipped"` beside `database`, `dryRun` and `sagaEngine`. The workflows live in the main
database of the host, so Studio lists them whichever content release the host serves.

## `cyberia cache` — platform cache

```bash
cyberia cache status --dev
cyberia cache status --metrics-url http://localhost:4000/metrics --dev
cyberia cache clear --scope content --dry-run --dev
cyberia cache clear --scope content --dev
cyberia cache clear --dev
```

| Subcommand | Description                                                                                                          |
| ---------- | -------------------------------------------------------------------------------------------------------------------- |
| `status`   | What Valkey holds for this host in this environment, the content data the engine serves, and the measurements        |
| `clear`    | `--scope host` (default): remove every value of this host. `--scope content`: invalidate the content namespaces only |

`status` reads no cached value. It reports Valkey connectivity, each namespace with its scope
(`content` or `host`), version, keys and the content data its keys belong to, the content data the
engine serves (the active content release, else `base`) and `matches` when every cached content key
belongs to it, and the invalidations this process holds back (`pending`). With `--metrics-url`, it
reads the metrics endpoint of the running engine: per namespace, reads by outcome, the hit ratio, the
mean load and write times, provider errors, bypasses and invalidations, applied and held back.

The content scope is the instance, map, client hint and Object Layer namespaces, each declared by
its owner. A content clear gives each one a new version: no key is scanned, and every other
namespace stays. A host clear scans and removes every key of the host. `--dry-run` counts and
changes nothing. MongoDB is untouched. A write the engine owns invalidates its own namespaces after
it commits; an import, a workspace drop and a saga publication invalidate the content scope.

A Valkey that does not answer holds an invalidation back in the process. That process applies it once
Valkey answers again; a process that ends first loses it, and the values stay until their TTL ends:
30 seconds for mutable data, 5 minutes for registries. A key named by an immutable identity, such as
a render by CID, is never stale. `clear --scope content` exits 1 while an invalidation is held back.
Saga workflows, revisions, approvals and publications are never cached. See [the development
cache](../how-to/develop-content-locally.md#cache).

## `cyberia debug` — debug run

```
cyberia debug
cyberia debug engine-cyberia
cyberia debug gateway
cyberia debug cyberia-server [path]
cyberia debug cyberia-client [path] [--build]
```

Runs one process of the dd-cyberia development topology in this terminal, on this host. `[path]`
is the world path of a game process, `/` by default. Without a target, it lists every process, the
port it listens on and the origin it serves.

| Target           | Runs                                                                                                                                                    |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `engine-cyberia` | `npm run dev dd-cyberia`                                                                                                                                |
| `gateway`        | The game server and client origins of `conf.instances.json`, routed by world path (HTTP and WebSocket)                                                  |
| `cyberia-server` | The world server of `[path]` with its development env, on its local port, against the local engine                                                      |
| `cyberia-client` | The world client of `[path]` with its development env, on its local port; `--build` builds the bundle first with the SDK that `EMSDK` of that env names |

See [the debug run](../how-to/develop-content-locally.md#debug-run).

## `cyberia run-workflow` — operational scripts

Named scripts from the `scripts/` directory for seeding and build maintenance.

| Subcommand            | Description                                                                                                               |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `validate-domains`    | Check API ownership, content partitions, views and components (`--env production`)                                        |
| `dev-env [images...]` | Reset the Docker stack, build its images from `--source local` or `clone`, then run it; `--test`, `--reset`, `--no-build` |
| `e2e <runtime>`       | Check the stack, then play and author on it in a visible browser; `debug` or `docker` selects the runtime                 |
| `test`                | Controlled WebSocket load against the server of the world at `/`                                                          |
| `seed-universe`       | Create the universe of the Docker stack; nothing while a universe holds its code or one of its worlds                     |
| `docker:<action>`     | The compose action on the Cyberia stack: `generate`, `up`, `down`, `restart`, `logs`, `status`, `reset` and more          |

```bash
cyberia run-workflow dev-env --source clone --channel private
```

`dev-env` and `seed-universe` are described in [Run the Cyberia Docker stack locally](../how-to/run-the-docker-stack-locally.md), and `e2e` in
[Run the human journey](../how-to/run-the-human-journey.md).

---

## Bringing up the full stack locally

```bash
node bin run cluster --env development --deploy-id dd-cyberia
```

One command. It starts the control plane, deploys MongoDB, IPFS and Valkey, installs the Gateway API control plane, and deploys `dd-cyberia` behind it. It removes no cluster and no data. `--dry-run` prints the stages.

A first bring-up on a host that holds an old cluster adds `--reset --confirm-reset <token>`. `--reset --dry-run` prints the token and what the reset removes. A reset removes the cluster runtime of the host and runs no data operation: see [Cluster](../../nexodev/reference/cluster-lifecycle.md#cluster).

What the `development` environment gives:

- **Gateway API + Envoy Gateway**, with **HTTP/3 (QUIC) on by default** beside HTTP/2 and HTTP/1.1.
- **Self-signed, locally trusted TLS** for every hostname in `conf.server.json`, plus the matching `/etc/hosts` entries — so a local Chromium reaches `https://www.cyberiaonline.com` through the real data plane.
- **The gateway static tier seeded** with the portal's `/404`, `/offline` and `/maintenance` documents before the routes are applied, then refreshed from the running container once it is Ready. See [Architecture → Edge tier](../explanation/architecture.md).

The run ends with a gateway status report: listener and route conditions, the workloads behind them, and an HTTPS probe of every route hostname.

### With the MMO services

`--instance-id` brings up custom instances from `engine-private/conf/dd-cyberia/conf.instances.json` in the same run:

```bash
node bin run cluster --env development --deploy-id dd-cyberia --instance-id mmo-server
node bin run cluster --env development --deploy-id dd-cyberia --instance-id mmo-server,mmo-client
```

Each id runs only where `dd-cyberia` declares it, and only once the portal workload has rolled out — `cyberia-server` dials the engine's gRPC ClusterIP for its world configuration at boot, so the content authority has to be serving first. `mmo-server` names the whole variant family (`amethyst-strata-expansion`, `test`); `mmo-server-test` names one variant.

`server.cyberiaonline.com` and `play.cyberiaonline.com` are hosts of `dd-cyberia`, so `node bin tls reconcile --deploy-id dd-cyberia` issues them the same self-signed certificates as the portal hosts, and they are written into the same `/etc/hosts` pass: the three services are reachable over TLS from a local browser without further setup. In production the same command creates their cert-manager Certificates instead.

To place the static documents again without redeploying — after rebuilding the portal client, for instance:

```bash
node bin deploy dd-cyberia development --sync-static --kubeadm
```

---

## Operational rules

- Preserve public CLI entrypoints and command names unless a change is intentionally breaking.
- Reuse existing helpers for config loading, env resolution, path normalization, and deploy selection.
- Prefer one source of truth for generated manifests, deploy IDs, runtime choice, and asset metadata.
- Treat generated artifacts (atlases, manifests, status pages) as outputs only; never hand-edit them.
- `engine-private/` is a private external dependency; never assume its contents exist locally.
