# Runtime binding

An item id names a Cyberia item. A CID names one immutable Object Layer definition. The item
catalog decides which definition the runtime runs for each item. This explains how a binding
changes, how a snapshot freezes it, and how the engine keeps one authority.

## Identities

| Name                 | What it is                                                     | Changes                    |
| -------------------- | -------------------------------------------------------------- | -------------------------- |
| `itemId`             | The stable logical identity of an item (`coin`, `skin.worker`) | Never                      |
| `objectLayerCid`     | The content identity of one definition                         | Never: a change is new CID |
| `CyberiaItemCatalog` | `itemId → objectLayerCid`: the definition the runtime runs     | Only through a bind        |

One item runs one definition at a time. Over its life an item can run several CIDs, and several
items can run one CID.

## One authority

Ordinary content names items by item id only: quests, actions, entity-type defaults, sagas and
maps. None of them selects a CID. The world load resolves each item id through the catalog,
`src/projects/cyberia/instance/world-data.js`, so the game server, the client and every tool run the same
definition.

```text
quest, action, entity default, map
        ↓ itemId
CyberiaItemCatalog
        ↓ objectLayerCid
Object Layer definition
```

## Revisions and binds

A Studio save, a procedural candidate, a content import and a render rebuild each publish a
definition. Publishing never moves an item. A bind moves it:
`bindItem` in `src/projects/cyberia/catalog/object-layer-catalog.js` is the one write of a binding.

A bind names the definition the caller saw the item run, `expectedCid` (empty for an unbound
item). The catalog updates only while the item still runs it, so of two moderators who saw the same
definition, the second bind answers 409 and changes nothing. A bind of the definition the item
runs already changes nothing. The definition must be stored and published, and not archived.

Each bind appends to the history of the item in the same write: the new and the previous CID,
what bound it (`studio`, `procedural`, `content`, `snapshot`, `revise`, `seed`, `import`), who, and
when. An `import` also keeps its `provenance`: the authority host, who stored the definition there
and when, and the warnings the moderator confirmed.

| Path                                      | Publishes             | Binds                                                       |
| ----------------------------------------- | --------------------- | ----------------------------------------------------------- |
| Studio save                               | A new revision        | Never. **Bind as Runtime Version** in the Studio or catalog |
| Procedural candidate                      | A draft revision      | Never. A promotion binds                                    |
| Procedural promotion                      | The approved revision | In one transaction with the candidate status and the audit  |
| Content import                            | The artifact item     | An absent item, or with `--rebind` a differing one          |
| Snapshot restore                          | The snapshot item     | Always: the snapshot is authoritative for what it restores  |
| `cyberia content object-layer` operations | The written item      | The item the operator wrote                                 |
| Object Layer import                       | A cache copy          | Optional: the item the moderator chose, under its binding   |

An Object Layer import (`src/projects/cyberia/catalog/object-layer-import.js`) takes a definition by
its CID, read from the authority origin of the deploy, or by its document: the data of one definition,
exactly `{ item, stats, render }`. A request names a CID, a search text or a document, never a URL.
The definition is enough: its render names the primary render and its layout on IPFS, and the import
cuts the render frames out of that render (`AtlasSpriteSheetGenerator.sourceFromRender`). It refuses
content whose bytes do not hash to the CID, another profile, an unknown item type, invalid stats, a
render that IPFS does not hold under its CIDs or that does not decode within the limits, and an
archived definition. A document the authority does not hold is published there first. The import
stores a `cache` copy, the render frames and the atlas on this host and pins the render, so no world,
no catalog read and no Object Layer Viewer asks the authority for it again. A bind is optional:
without one, the definition joins the live content and no item moves. An import again stores nothing
twice; an import that failed resumes where it stopped.

After a bind, the engine asks every registered game server to reload its object layers. A
promotion publishes first: a definition is immutable, so a bind that a later step refuses leaves
nothing to undo.

## What a world runs

A content database holds one catalog, so one binding per item serves every world of the release.
No world binds an item on its own. Four layers decide what a player gets for an item:

| Layer     | Source                                                 | Decides                                     |
| --------- | ------------------------------------------------------ | ------------------------------------------- |
| Canonical | The Object Layer authority, by CID                     | What a definition is, for good              |
| Release   | The catalog of the served release                      | Which definition each item runs now         |
| World     | The warm set of the world, and what placement resolves | Which definitions the game server holds     |
| Stack     | The `olCid` a stack was granted with                   | What the player owns; a bind never moves it |

A stack is usable in a world only when its `olCid` is the definition the world runs for its item.
Otherwise it stays held, untouched, until a world runs its definition. Clients draw every
definition by its CID, so a held stack, or one no served release holds, still shows as itself. See
[Content a player brings](game-server.md#content-a-player-brings).

The skill of an item is the `CyberiaSkill` document of its label in the served release. A release
holds one skill document per label (`triggerItemId` is unique) and one binding per label, so the
label names one definition and one skill there. A stack runs that skill only where it runs its
definition. The warm content of a world wins: its skill of a label is the one that runs, and a skill
resolved for a player only adds a label the world does not warm. Each entry of `skills[]` holds a
`skillId`, a lowercase slug no other entry of the document holds, and a `logicEventId`; release
validation (`skills`) and the engine refuse a document whose skill id is missing or repeats, or whose
handler is no skill logic. An activation names a manual skill by its id, so release validation also
refuses a manual skill id that two documents define with another handler or another summon.

## Snapshots

A complete instance snapshot (`instances/<code>/` of the content artifact, with `object-layers/`)
is frozen runtime state. `object-layers/<itemId>.json` is the definition the item ran when the
snapshot was exported: that file set is the binding state of the snapshot.

- `cyberia instance snapshot <code> --export` writes, for each item the world load names, the definition
  the catalog binds it to now. The baseline and global entity-type defaults count: a world with no
  `player` row of its own runs the baseline player items. Quests and actions travel with item ids only.
- `cyberia instance snapshot <code> --import` restores each definition exactly and binds the item to it,
  whatever the item ran before. This is an explicit restore, not runtime wiring.

A quest or an action inside a snapshot may still carry `objectLayerCid`, as frozen state. The
content repository accepts such a pin only when it equals the binding of the snapshot itself. The
import drops it: ordinary documents name items by item id.

## Global content

A definition is visual content: it needs no world to stay available. An item a player owns, an
equipped item, or a definition a moderator imported and bound to no item can belong to no
foundation, saga or instance snapshot. `CyberiaGlobalContent` keeps such a definition: one row per
CID with why it stays (`import`, `catalog` or `owned`), who registered it, when, and where it came
from. The definition, its render, its bindings and the stacks that hold it stay with their owners;
a row only references the CID.

| Concept                       | Owns                                                                |
| ----------------------------- | ------------------------------------------------------------------- |
| Object Layer definition       | The immutable visual content and its render                         |
| Global content                | That Cyberia keeps a definition with no world                       |
| `CyberiaItemCatalog`          | The definition each item id runs                                    |
| Player stack                  | The definition the stack was granted with (`olCid`)                 |
| Entity type default           | How a placed world entity behaves                                   |
| Foundation, saga and snapshot | Content inheritance, thematic dependency and instance configuration |

An entity type default is never a way to keep a definition: it configures a placed entity, and a
visual definition does not make one. A global definition with no binding shows by its CID; a moderator
binds it to an item id later. A stack keeps its `olCid`: a later bind of its item id never rewrites
it, so the stack shows what it was granted with.

An import registers the definition it imports. `cyberia content source export-live` registers, on
its scratch copy of the production content baseline, each definition an item binding or a player stack names that no
world snapshot and no artifact composition carries, then writes every row to
`src/content/global/<cid>.json` of `cyberia-content`: the canonical payload, the render bytes the
definition names, the item ids bound to it, and the row. Nothing else is registered: a definition
nothing keeps stays out.

## Releases

A release starts from an empty database and imports its content: the foundation, the release
sagas, the global content, then the release instances. The global content and each snapshot set
the bindings of what they hold, after the foundation and the sagas: a frozen binding replaces a
composition. The previous database is never an input. To keep a binding a moderator made while a
release ran, export it before the next release:

```text
runtime: coin → CID-B  →  instance snapshot --export  →  snapshot: coin → CID-B  →  release  →  coin → CID-B
```

Without an export, the next release runs what its snapshot holds, and the binding made live goes.

## Resolution by CID

A world warms the definitions its content names. An item a world does not warm resolves when it
arrives: the game server asks the engine for the item content (`GetItemContent`), and the client
draws any definition by CID through `/atlas-sprite-sheet/layout/:cid` and `/render/:cid`. The
engine answers from the atlas of the release, else from IPFS, and accepts IPFS bytes only when they
hash to the CID the definition names, within one block. A render is kept by its CID in the cache,
and concurrent reads of one CID share one load. A global definition resolves with no instance, no
entity type default and no request to the Object Layer authority. Its gameplay stays with the world:
stats, actions, drops and behavior come from the content of the world that runs the item.

## Consistency

| Check                           | What it finds                                                                                                                                                  |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cyberia content catalog check` | Each world, as the game server receives it: items unbound, bound to a definition this host does not store, to a draft or an archived one, and without an atlas |
| `catalog check --ipfs`          | How each bound definition is stored, by category: binding, content, MFS and pin                                                                                |

See [Manage runtime bindings](../how-to/manage-runtime-bindings.md).
