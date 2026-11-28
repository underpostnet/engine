# Entity Profile

**Module:** `src/api/cyberia-entity` · `src/api/cyberia-instance-conf`

---

## Overview

An **Entity** is any object in the Cyberia Online game world — players, bots, NPCs, resource nodes, terrain tiles, portals, and skill-spawned projectiles. Every entity is represented as an ordered stack of **Object Layer** item IDs, a position on the grid, a type discriminator, and a runtime state.

---

## CyberiaEntity Schema (MongoDB)

```
CyberiaEntity {
  entityType:         String  // see Entity Type Registry below
  initCellX:          Number  // initial grid column
  initCellY:          Number  // initial grid row
  dimX:               Number  // width in cells (default: 1)
  dimY:               Number  // height in cells (default: 1)
  color:              String  // RGBA fallback color (no active OL texture)
  objectLayerItemIds: [String] // ordered list of ObjectLayer item IDs
  portalSubtype:      String  // portal only: inter/intra fixed or random mode
  respawnDurationMs:  Number  // wait after death, or after a loot token is consumed (min 1000, default 3000)

  // Bot-specific (ignored for non-bot entities)
  spawnRadius:  Number  // max wander / respawn radius in cells
  aggroRange:   Number  // optional attack-range override in cells
  maxLife:      Number  // maximum HP (0 = immortal)
  lifeRegen:    Number  // HP regeneration per tick
}
```

---

## Entity Type Registry

| `entityType`   | Behavior                      | Map-placed | Description                                           |
| -------------- | ----------------------------- | ---------- | ----------------------------------------------------- |
| `player`       | interactive                   | no         | Local (self) player                                   |
| `other_player` | interactive                   | no         | Remote players in AOI                                 |
| `bot`          | `hostile` / `passive`         | yes        | AI-controlled bot                                     |
| `skill`        | `skill`                       | no         | Runtime-spawned projectile (created by skill system)  |
| `coin`         | `coin`                        | no         | Runtime-spawned collectible (dropped on entity death) |
| `floor`        | static                        | yes        | Terrain tile (walkable)                               |
| `obstacle`     | static / `destructible`       | yes        | Collision tile (blocks movement)                      |
| `portal`       | static                        | yes        | Zone transition trigger                               |
| `foreground`   | static / `overhead-occlusion` | yes        | Foreground decoration layer, drawn over every entity  |
| `resource`     | extractable                   | yes        | Exploitable world object (drops items on extraction)  |

---

## Runtime entity (Go)

The server keeps no struct per entity type. Each map holds an entity table (`game/world`): every entity is a numeric `EntityID` with one slot, a component mask, and one array per component. A system reads only the components it needs.

| Component    | Fields                                         | Carried by                          |
| ------------ | ---------------------------------------------- | ----------------------------------- |
| `EntityData` | `Kind`, `DrawOrder`, `Flags`                   | every entity                        |
| `Transform`  | `Pos`, `Size` (grid units)                     | every entity                        |
| `Appearance` | `Layers` — OL stack `{ ItemID, Active, Quantity }` | every entity                    |
| `Vitals`     | `Life`, `MaxLife`, `RespawnAt` (zero while alive) | players, bots, resources         |
| `Motion`     | `Direction`, `Mode` (IDLE, WALKING, TELEPORTING) | entities that move                 |
| `Agent`      | `Behavior`, `CasterID`, `ActionCode`           | bots                                |
| `Portal`     | `TargetMap`, `TargetCell`                      | portals                             |

Server-only side tables, keyed by `EntityID`, hold what never goes on the wire:

| Side table | Holds                                                                                                     |
| ---------- | --------------------------------------------------------------------------------------------------------- |
| `Mortal`   | `BaseMaxLife`, `LifeRegen`, `RespawnDuration`, pre-death layers, damage ledger                            |
| `Session`  | a connected player: `PlayerID`, display name, map, path, AOI, `Coins` (single source of truth), frozen state, `InputQueue`, `InputConsumedThrough` |
| `Brain`    | a bot: path, spawn center and radius, aggro range, pursuit target, lifetime, `Coins`, drop item           |

Level, XP and progression freeze sit in a progression side table in `game/content`. The client mirrors the same table: its `game_state` has one array per component.

---

## ObjectLayer State

Each entity carries an ordered stack of `ObjectLayerState` entries:

```go
type ObjectLayerState struct {
    ItemID   string  // references ObjectLayer.data.item.id
    Active   bool    // equipped/activated (only activable types can be true)
    Quantity int     // inventory quantity (for stackable items)
}
```

The **active layers** determine the entity's rendered appearance and mechanical stats. The `Active` field is managed by the equipment rules.

---

## Equipment Rules

Equipment rules govern which item types may be simultaneously active on a character:

```javascript
EQUIPMENT_RULES_DEFAULTS = {
  activeItemTypes: [...WEARABLE_ITEM_TYPES], // skin, breastplate, weapon: only these types may be activated
  onePerType: true, // at most one active item per type
  requireSkin: true, // player must always have an active skin if they own any
};
```

**Validation on `item_activation` request:**

1. Reject if `item.type` not in `activeItemTypes`.
2. If `onePerType`, deactivate any currently active item of the same type before activating the new one.
3. If `requireSkin`, ensure a skin remains active after the change.

Three ideas stay apart. `data.item.activable` is a fact of the item definition: the item is of a type an
entity wears (`WEARABLE_ITEM_TYPES`, `isActivableItemType`). The content rules set it from the item
type and refuse any other value, and the client offers **Equip** only for an activable item. The
equipment rules of a world decide which activable types a player of that world may wear. `active` is
the runtime state of one carried stack: worn now or not. A skill, a consumable, a resource, the coin and
world content are never activable: a manual skill runs from a worn trigger item, an automatic skill
runs on held units, an event skill on its gameplay event. A change of `activable` makes a new
definition with a new CID; the catalog binds the label to it and the old definition stays.

---

## Z-Order Rendering

The C client composites layers bottom-to-top by `item.type`:

```
z-order  type
──────   ───────────────────
  0      floor / obstacle / portal / foreground
  1      skin  (base character body)
  2      breastplate (armor overlay)
  3      weapon (weapon overlay)
```

`layer_z_priority()` in `world/layer_z_order.c` maps item type → z-order integer. Multiple layers of the same type are rendered in declared order within that z-level.

---

## Stat Aggregation

Players, bots, NPCs, and resources share the same progression and stat module.
Bots, NPCs, and resources have frozen XP. Their authored level selects the same base curve as players.

```text
Effective = max(floor, Base(Level) + ActiveOL + Temporary)
```

Each active layer with positive quantity contributes once. Each OL stat is an integer in `[-100, +100]`.
The server applies floors after the full sum. Equipment rules control active slots and item types.

The self snapshot carries `level`, `xp`, `levelXp`, `nextLevelXp`, and four stat arrays.
Other living entities carry `level` and `effectiveStats`. `statsSum` is an uncapped display summary.
The overhead HUD and the Stats tab display the server values. XP and level never belong to `data.stats`.

---

## Entity Status Indicator (ESI)

The Go server computes a status `u8` per entity each AOI tick. The C client renders the corresponding icon above the entity nameplate.

```go
// Status constants (game/content/entity_status.go) — MUST stay in sync with JS STATUS_ICONS array
StatusNone              = 0  // skill/coin bots, world objects
StatusPassive           = 1  // passive bot
StatusHostile           = 2  // hostile bot
StatusFrozen            = 3  // player in FrozenInteractionState
StatusPlayer            = 4  // normal alive player
StatusDead              = 5  // dead / respawning entity
StatusResource          = 6  // static exploitable resource
StatusResourceExtracted = 7  // depleted resource (respawning)
StatusActionProvider    = 8  // NPC with available actions (bouncing chat icon)
```

---

## Per-EntityType Defaults

Every entity type resolves against a default build. The foundation baseline supplies one per entity
type ([Content artifact](content-artifact.md#document-families)). A `CyberiaEntityTypeDefault`
document no instance conf references is a global row: every world runs it. A document an instance
conf references is an instance row of that world, and replaces the baseline for the types it covers:

| Field               | Description                                                                                                                                                                  |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `liveItemIds`       | ObjectLayer item IDs applied when entity is alive with no explicit items assigned                                                                                            |
| `deadItemIds`       | ObjectLayer item IDs for dead/ghost/respawning state                                                                                                                         |
| `dropItemIds`       | Items scattered on death as tokens the damage contributors race to collect                                                                                                   |
| `inventoryItemsIds` | Items the entity carries that no lifecycle state activates                                                                                                                   |
| `behavior`          | Runtime behavior of a bot: passive, hostile, provider or provider-static. Of a foreground: overhead-occlusion. Of an obstacle: destructible. Of loot: consume-on-pickup-heal |

A world runs its instance rows in conf order, then the baseline of the types they leave out, with a
global row of the same build in place of its baseline row, then the other global rows, oldest first.
The most specific match wins, and the earlier row wins a tie. No map save and no sync links a row to
an instance.

---

## Bot Entity Profile

A bot is an entity with an `Agent` component (`Behavior`, `CasterID`, `ActionCode`) and a `Brain` side-table row (`SpawnCenter`, `SpawnRadius`, `AggroRange`, path, pursuit target). Its respawn instant is `Vitals.RespawnAt`; the wait is the `respawnDurationMs` of its map entity.

**Bot behaviors:**

| Behavior  | AI Actions                              | Description              |
| --------- | --------------------------------------- | ------------------------ |
| `hostile` | pathfind to player, attack              | Aggressive enemy bot     |
| `passive` | random wander                           | Non-aggressive world NPC |
| `skill`   | move in direction, despawn on collision | Projectile entity        |
| `coin`    | static, collectible                     | Coin drop entity         |

**Foreground behaviors:**

A foreground behavior is presentation only. The server sends it in the snapshot, and the client runs it.

| Behavior             | Client action                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| (empty)              | Normal: drawn at full opacity over every entity                                                                           |
| `overhead-occlusion` | Roof: fades to the hidden opacity while the centre of the local player is inside it, and back to 1 when the player leaves |

The client hints `overheadOcclusionHiddenOpacity` (default `0`, the roof disappears) and `overheadOcclusionFadeMs`
(default `300`) set the hidden opacity and the fade duration.

---

## Resource Entity Profile

Resource entities have a specific lifecycle:

```
Alive (StatusResource)
  → Projectile damage brings life to 0
    → dropItemIds scatter as tokens the damage contributors race to collect
    → Objective XP goes to each player with a large enough damage share
    → Entity transitions to StatusResourceExtracted
      → Respawn timer starts
        → Entity returns to StatusResource
```

The respawn timer of a bot, a resource or a destructible obstacle is the `respawnDurationMs` of its
map entity, set in the Paint tab of the map editor. A player waits the default 3000 ms.

---

## Destructible Obstacle Profile

An obstacle whose entity-type default binds `destructible` shares the resource damage and drop
path, and keeps the obstacle rules for collision:

```
Alive (blocks its cells, sends life and maxLife)
  → Projectile damage brings life to 0
    → dropItemIds scatter as tokens the damage contributors race to collect
    → deadItemIds replace the live items; with none, the client draws nothing
    → The cells become walkable
      → Respawn timer starts, the same timer as a resource
        → Once no player or bot stands in the cells, the obstacle returns and blocks them again
```

- The behavior binds only when the obstacle carries every `liveItemIds` of the most specific
  default it matches. An obstacle that matches no default stays ordinary, whatever the first
  obstacle default binds.
- Life is the `maxLife` of the placed map entity, else `entityBaseMaxLife`. Obstacle stats stay
  zero and an obstacle has no level.
- A depleted obstacle earns no XP and grants no quest credit.
- An ordinary obstacle sends `maxLife` 0, takes no damage and never stops blocking.
- A world reload restores every obstacle, as it restores every resource.

---

## World Loot and Consumables

A consumable heals its `resistance` stat as life, never past `maxLife`. The green "+N" shows the life
it restored. Two paths consume one, and both apply the same server effect:

| Path           | Trigger                                                              | Unit spent                             |
| -------------- | -------------------------------------------------------------------- | -------------------------------------- |
| World loot     | A collector that misses life reaches a token that consumes on pickup | The token; nothing enters an inventory |
| Zero-waste use | The missing life of a holder takes the whole heal of a held unit     | One unit of the stack                  |

A world loot token shows one item, bound or not; an item without a render draws the `LOOT` colour. It
is collectable at once, blocks nothing and goes to the first living, unfrozen player or loot-collecting
bot on it. The `loot` entity-type default its item matches decides what collecting it does:
`consume-on-pickup-heal` consumes it, no behavior grants it to the inventory. A collector at full life
keeps the item of a consuming token, with the same pickup animation as any granted loot.

A skill document links a consumable to the `zero-waste-auto-consume-heal` logic, the way the coin
links to `coin_drop_or_transaction`. The skill summons the consumable itself. It is an automatic skill:
the server runs it every tick on each stack a player or loot-collecting bot holds, active or not, and
no activation ever fires it ([skills](game-server.md#skills)).

```
World build (every map, every build)
  → each `loot` entity the map places becomes a token on its cell; a map holds no other world loot
Collected consuming token
  → back on its cell after the respawnDurationMs of its map entity
Held unit (each tick)
  → consumed once maxLife − life ≥ its heal and the consume cooldown is over
Any consumption
  → item_consume { entityId, itemId, behavior } goes to every viewer;
    consume-on-pickup-heal plays the green heal aura on the consumer
```

- A map places loot as a `loot` entity in the Paint tab of the map editor: one item, one cell, and
  its respawn time.
- The foundation baseline supplies the loot default of `consumable.med-gel`, which consumes on
  pickup, to a world that references no loot default.
- A granted token of an item that never consumes does not come back. A token that shows more than one
  item is skipped and logged.
- A consumption starts the consume cooldown, timed by the action cooldown rule and sent as
  `self.consumeReadyInMs`.
- Death drops keep their rules: only damage contributors collect them, after the launch window, and
  they expire after 45 seconds.

---

## Entity Lifecycle Diagram

```mermaid
stateDiagram-v2
    [*] --> Alive : Spawned by instance_loader
    Alive --> Dead : Life reaches 0 (combat/skill)
    Alive --> ResourceExtracted : Life reaches 0 (resource type)
    Alive --> Depleted : Life reaches 0 (destructible obstacle)
    Dead --> Alive : Respawn timer elapsed
    ResourceExtracted --> Alive : Respawn timer elapsed
    Depleted --> Alive : Respawn timer elapsed and its cells are clear
    Alive --> Frozen : Player opens modal (FrozenInteractionState)
    Frozen --> Alive : Player closes modal
    Alive --> [*] : Entity removed from AOI
```

---

## Coin Balance Architecture

Coins use a **flat + display split** design to avoid O(N) inventory traversal:

| Field                         | Type               | Purpose                                                                                            |
| ----------------------------- | ------------------ | -------------------------------------------------------------------------------------------------- |
| `entity.Coins`                | `uint32`           | **Single source of truth** — all economy operations read/write this field O(1)                     |
| `coinItemId ObjectLayer slot` | `ObjectLayerState` | **Display only** — `Active: false`, `Quantity = Coins`, synced by `syncCoinOL()` on every mutation |

The `coin` item type is never activable. The inventory UI renders it with the non-activable badge,
pinned outside the bag. Coins take no inventory slot ([inventory capacity](inventory-capacity.md#model)).
