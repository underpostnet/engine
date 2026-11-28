# Action System

**Module:** `src/api/cyberia-action` · `src/api/cyberia-dialogue`

---

## Overview

The Action System defines how NPC entities interact with players. An **Action** is a spatial payload attached to a map entity that the player activates by tapping the NPC. Actions drive dialogue, quest grants, shops, assembly, NPC vaults, buyback, burn and market terminals.

> **Implementation status — Alpha:** every capability of the schema runs end to end. The Go server binds
> actions to entities at instance init and owns every transaction; the C client renders one tab per
> capability. `talk` and `quest-talk` validate dialogue completion, grant quests and advance `talk`
> objectives ([Dialogue Interaction Protocol](#dialogue-interaction-protocol-talk--quest-talk)). `shop`
> sells for a currency ([Shop Transaction Flow](#shop-transaction-flow)). `craft` runs timed, refundable
> assemblies with a quoted fee ([Craft Transaction Flow](#craft-transaction-flow)). `storage` opens a
> per-player NPC vault ([NPC Vault](#npc-vault)). `buyback`, `burn` and `market` follow the
> [off-chain economy](off-chain-economy.md#market). The `freeze_start`/`freeze_end` WS messages protect a
> modal; the dialogue freeze rides on the `dlg_*` frames.

---

## Data Model

### CyberiaAction Schema

```
CyberiaAction {
  code:         String  // stable unique, location-scoped slug
  label:        String  // NPC overhead nameplate (there is no `type` field —
                        // see Action Capabilities below)

  // Spatial origin — NPC entity cell providing this action
  sourceMapCode: String
  sourceCellX:   Number
  sourceCellY:   Number

  // Identity — the NPC skin is derived from the `default-<skin>` dialogue code
  // (no stored field); 'talk' objectives match the talked-to bot's active skin.

  // Quest award — NOT stored on the action. The quest(s) this action awards are
  // the CyberiaQuest documents whose (sourceMapCode, sourceCellX, sourceCellY)
  // match this action's cell; the runtime offers the next acceptable one.

  // Dialogue
  dialogCode:        String    // greeting dialogue shown on tap
  questDialogueCodes: [{       // the quest talk of each quest, bound to the skin this action's bot wears
    questCode:  String
    dialogCode: String
  }]

  // Type-specific payloads:
  shopItems: [{
    itemId:      String  // ObjectLayer item ID being sold
    priceItemId: String  // currency item ID (default: 'coin')
    priceQty:    Number  // price quantity
  }]

  craftRecipes: [{
    outputItems: [{ itemId: String, qty: Number }]
    ingredients: [{ itemId: String, qty: Number }]
    craftTimeMs: Number  // assembly duration; the server clamps it to 0..60000
    fee:         Number  // coins per assembly; unset, the economy decides
  }]

  storageSlots: Number  // NPC vault capacity in slots, clamped to 64; 0 disables the capability

  buybackItems: [String]  // items this merchant buys back
  burnItems:    [String]  // items this terminal burns

  market: {
    marketCode:   String    // the CyberiaMarket profile this terminal opens; '' opens none
    selection:    String    // policy: every item its policy lets list | items: itemIds only
    itemIds:      [String]  // the items of selection 'items'
    listingModes: [String]  // fixed | auction: the modes a seller lists in here
  }

  revision: Number  // rises with each write; a save names the revision it read
}
```

The market profile holds the shared rules: scope, modes, durations, auction raise, fees and limits.
The terminal holds only its local listing rules ([market](off-chain-economy.md#market)).

### CyberiaDialogue Schema

```
CyberiaDialogue {
  code:    String  // grouping key (e.g. "wason-intro")
  order:   Number  // 0-based sequence within the group
  speaker: String  // display name above the dialogue line
  text:    String  // dialogue line content
  mood:    String  // emotion hint: neutral | angry | sad | happy | ...
}
```

A single `code` groups many ordered dialogue lines. The C client fetches all lines for a given code in one request, then displays them sequentially.

---

## Action Capabilities

An action has **no type**. Its capabilities are whatever payloads are populated,
resolved per player at interaction time — one action can be a shop and a
quest-talk giver at once.

| Capability   | Active when                                                    | Payload                                                  |
| ------------ | -------------------------------------------------------------- | -------------------------------------------------------- |
| `talk`       | `dialogCode` is set — the greeting of the NPC                  | `dialogCode`                                             |
| `quest-talk` | CyberiaQuests are bound to this action's cell                  | quests bound by cell, `dialogCode`, `questDialogueCodes` |
| `shop`       | `shopItems[]` is non-empty — player buys items with a currency | `shopItems[]`                                            |
| `craft`      | `craftRecipes[]` is non-empty — player assembles outputs       | `craftRecipes[]`                                         |
| `storage`    | `storageSlots > 0` — player banks items in an NPC vault        | `storageSlots`                                           |
| `buyback`    | `buybackItems[]` is non-empty — the merchant pays coins        | `buybackItems[]`                                         |
| `burn`       | `burnItems[]` is non-empty — the terminal burns for salvage    | `burnItems[]`                                            |
| `market`     | `market.marketCode` is set — players list, buy and bid         | `market`                                                 |

`ACTION_CAPABILITIES` of `SharedDefaultsCyberia.js` is the one list of these capabilities. The runtime
contract of cyberia-content carries its ids as `actionCapabilities`.

The item policy of the economy must allow `buyback`, `burn` and `market` too: a list never grants
what the policy refuses ([off-chain economy](off-chain-economy.md#market)). The interact modal
shows one tab for each capability. `GET /api/v1/cyberia-action/:id/diagnostics` tells for each
world of the action map which item each capability can use there, and why the others are blocked
([diagnostics](off-chain-economy.md#diagnostics)).

### Editing an action

A save names the `revision` it read. Another revision answers `409`: another editor or a saga sync
changed the action, so the editor reloads it. After a save the editor reads the stored action
again. The action editor groups the economy capabilities in three sections:

- **Shared Market** — the profile the terminal opens, with its scope, modes, durations and fees, and
  a link to the Market editor. It changes none of them.
- **Local Terminal Rules** — the selection, the items and the listing modes of this terminal.
- **Other Interaction Capabilities** — the vault slots, buyback and burn. The shop and the recipes
  come from content; a save keeps them.

**Effective Capabilities** under them shows the diagnostics of each world.

---

## Action–Quest Integration

The Action System and Quest System are linked by **cell** (the action and the
quest it awards share `sourceMapCode/sourceCellX/sourceCellY`) and by the NPC's
active **skin** (which `talk` objectives match):

```mermaid
graph LR
    Quest["CyberiaQuest\nsource cell: (12,10)\nstep.objective: { type: 'talk', itemId: 'wason' }"]
    Action["CyberiaAction\nsource cell: (12,10)\nquestDialogueCodes: [{ questCode, dialogCode }]"]
    Progress["CyberiaQuestProgress\nstep.objectiveProgress[i].current++"]

    Quest -->|same source cell| Action
    Action -->|player completes dialogue| Progress
```

**Talk objective satisfaction flow:**

1. Player taps NPC → interaction bubble shown.
2. Player taps interaction bubble → `modal_interact` opens; the offered quest is the one bound to the NPC's cell.
3. Accepting is explicit: the **Take Quest** button sends `quest_accept` and the server grants the acceptable quest bound to that cell (prerequisites met, not active/completed).
4. Talk objectives advance only after the player reads every line of a dialogue (`dlg_complete`), validated server-side; never by a button. Only the quest talk advances a quest: the dialogue an action maps to it in `questDialogueCodes`, bound to the skin the bot of that action wears. Every bot that wears that skin gives it, and a greeting never advances a quest.

---

## Shop Transaction Flow

An action carrying a non-empty `shopItems[]` is a **vendor** — there is no type
flag. The catalog reaches the two runtimes on their own transports: the Go
server receives it with the world over gRPC (`CyberiaActionMessage.shop_items`),
the C client fetches it by action code over REST and renders the **Shop** tab.
Only the server prices a purchase.

A live vendor also lights the **action-provider** capability bit
(`InteractionFlagAction`), so it carries the same overhead attention icon,
orbiting particles, and coloured interaction-column border as a pending
action-talk — the player can see there is something to do before tapping.

```mermaid
sequenceDiagram
    participant P as Player (C client)
    participant G as Go Server
    participant E as Engine (Node.js)

    E-->>G: getFullInstance → CyberiaAction { shopItems: [...] } (world build)
    G-->>P: AOI bot block → actionCode + action-provider capability bit
    P->>E: GET /api/v1/cyberia-action/code/:code (interaction modal opens)
    E-->>P: CyberiaAction { label, dialogCode, questDialogueCodes, shopItems }
    Note over P: Shop tab leads the strip and opens active.<br/>Two columns of cards: item slot, name,<br/>price icon + qty, Buy (wallet icon)

    P->>P: Buy → quantity picker (◀ / ▶ #N, 1..10, capped by what the player<br/>can pay) with a running total, then Cancel or Buy
    P->>G: shop_buy { entityId, itemId, quantity }
    Note over G: vendor bound to entity? row on sale?<br/>entity inside the player's AOI?<br/>held(priceItemId) >= priceQty × quantity?
    G->>G: FreezePlayer("interact") — no kill mid-trade
    G->>G: removePlayerItem(priceItemId, priceQty × quantity)
    G->>G: addPlayerItem(itemId, quantity) + collect-objective reconcile
    G-->>P: shop_ack { entityId, itemId, quantity, ok, reason }
    G-->>P: AOI self-player block → authoritative inventory
    Note over P: the card holds until the grant lands, then the<br/>currency's "-N" pop + expend spray play, and the<br/>item flies from the picker's slot into its<br/>inventory slot ("+N" pop)
```

The picker deliberately waits for the grant before animating: a first copy has
no inventory slot until the server delivers it, so launching the flight on the
button press would aim at the bar's fallback centre instead of the item's own
slot. Waiting also fixes the ordering — the spend is seen leaving before the
goods arrive.

Binary uplink opcode: `shop_buy` `0x1C` — `[u8 kind][str entityId][str itemId][u8 quantity]`.
The quantity is clamped server-side to `[1, shopBuyMaxQty]` (10); a client that
sends 0 means one unit. A purchase is all-or-nothing: an unaffordable total is
rejected rather than partially filled.

Rejection reasons on `shop_ack`: `no_vendor`, `not_for_sale`, `out_of_range`,
`insufficient_funds`.

`shop_ack` is notify-only, and only a rejection is surfaced (as a toast). The
inventory itself always arrives through the AOI self-player block, so a dropped
ack costs the player nothing.

---

## NPC Vault

An action with `storageSlots > 0` makes its NPC a vault terminal. Each player owns its own vault at
each terminal, keyed by the action code, with the fixed `storageSlots` capacity (clamped to 64, the
client grid). The player's [personal storage](player-storage.md) is a separate container that opens
from the own profile. Both share the transfer rules, and every withdrawal needs a free bag slot
([inventory capacity](inventory-capacity.md#grant-paths)).

The server owns every move (`game/content/storage.go`):

1. The client sends `item_move { from, fromSlot, to, toSlot, qty, entityId }`; `entityId` names the
   terminal of a vault move.
2. The server checks that the terminal is a live vault inside the player's view, that the target slot
   is open and takes the item, that a worn stack may come off, and that the bag and the wallet fit.
3. A move that breaks a rule changes nothing. There is no ack: the next snapshot carries the bag,
   `self.vaults` and `self.storage`.
4. A withdrawal to the bag advances the collect objectives it satisfies.

An account player keeps its vaults in its profile; a guest loses them with the session
([accounts and persistence](accounts-and-persistence.md)).

---

## Craft Transaction Flow

An action with a non-empty `craftRecipes[]` is an **assembler**. The recipes reach the Go server with
the world over gRPC and the C client by action code over REST, which renders the **Craft** tab. The
client addresses a recipe by its index and never decides whether an assembly is affordable
(`game/content/craft.go`).

```mermaid
sequenceDiagram
    participant P as Player (C client)
    participant G as Go Server

    P->>G: craft_item { entityId, recipeIndex, quote }
    Note over G: assembler bound and in view? recipe at the index?<br/>quote == CraftFee? outputs fit the bag?<br/>every ingredient and the fee held?
    alt a check fails
        G-->>P: craft_ack { reason }
    else every check passes
        G->>G: remove the ingredients and the fee
        G->>G: arm the timer (craftTimeMs, clamped to 0..60000)
        G-->>P: snapshot self.craft (the running assembly)
        alt the timer elapses (phaseLifecycle)
            G->>G: grant the outputs + collect-objective reconcile
        else craft_cancel, or the session ends
            G->>G: refund the ingredients and the fee
        end
    end
```

- The fee is the recipe `fee`, else the economy rule ([craft fee](off-chain-economy.md#craft-fee)).
  The client shows it on the recipe card and sends it as `quote`.
- An assembly is all-or-nothing. It holds the bag slots of its ingredients and outputs, so its payout
  and its refund always fit.
- One assembly runs per player at a time. A running assembly blocks a trade.
- Rejection reasons on `craft_ack`: `quote_changed`, `inventory_full`, `no_stack`,
  `insufficient_funds`.

---

## Dialogue Interaction Protocol (talk / quest-talk)

Tapping an interaction bubble opens the Raylib-native **`modal_interact`** modal
(top half of the screen). It has a tab strip — **shop** (vendor catalog, shown
only when its action carries `shopItems`), **quest** (mission interface, shown
only when the entity provides quest codes), **stack** (active item slots), and
**stats** (six-stat stack totals) — over a fixed bottom bar of right-aligned
integration buttons (**Chat**, **Integration**) that open the JS overlay. The
paired `modal_dialogue` (bottom half) carries the talk flow.

Capability tabs lead the strip. One rule, `default_tab`, picks the tab the modal
opens on: Quest while the NPC holds an actionable quest for the player (the quest
bit of its interaction flags: a quest to accept, or a step it advances); else the
first tab of the strip: Shop for a vendor, else the first other action tab, else
Quest, else Stack. A player opens on the trade that runs with it, else on its
Profile. The strip wraps into rows of at most four tabs, and the rows share the
tabs evenly, so no tab clips its icon or its label. Because the catalog resolves
through an async REST fetch after the modal is already open, the active tab
follows the rule until the catalog lands or the player picks a tab; after that it
never moves by itself. Switching tabs plays a pop-in transition, during which
content taps are ignored.

The client is identical for `talk` and `quest-talk`; the **server** branches after
`dlg_complete`. The client never declares the action type, quest code, or quest
dialogue codes — the server resolves the bound action from its own
`entityId → CyberiaAction` cache, and the quest talk from its
`(questCode, skin) → dialogCode` index (both bound at instance init).

### Wire messages

| Direction | Message        | When                                 | Payload                                      |
| --------- | -------------- | ------------------------------------ | -------------------------------------------- |
| C → S     | `dlg_start`    | `modal_dialogue` opens               | `{ entityId, itemId }`                       |
| C → S     | `dlg_complete` | player reads all lines, closes       | `{ entityId, itemId, dialogCode }`           |
| C → S     | `dlg_cancel`   | player dismisses early (✕ / outside) | `{ entityId, itemId }`                       |
| S → C     | `dlg_ack`      | after `dlg_complete` is processed    | `{ questGranted, objectivesDone, quests[] }` |

Binary uplink opcodes: `dlg_start` `0x17`, `dlg_complete` `0x18`, `dlg_cancel`
`0x19` (JSON aliases of the same names are also accepted).

`dlg_ack` is notify-only — it carries the affected quest snapshot entries the
client upserts into its local `quest_store` (Quest Journal); it never gates
simulation state.

### Provider freeze

A dialogue is one step of a provider session, not the whole of it: the interact
modal stays open afterwards with its shop and quest tabs live. So when the
talked-to entity has a bound `CyberiaAction`, `dlg_complete` / `dlg_cancel`
re-bridge the freeze to `"interact"` instead of thawing, and `shop_buy` asserts
the same freeze before it mutates anything. The player therefore cannot be
killed anywhere inside a provider session, whether or not the client
re-asserted the freeze itself.

The client half holds up its end for as long as a modal is open. `modal_interact`,
`inventory_modal` and `modal_instance_map` each own a freeze reason
(`"interact"`, `"inventory"`, `"instance-map"`) and call
`local_player_keep_freeze()` every frame they stay open — without that renewal
the 30-second freeze watchdog auto-sends `freeze_end`, and a player browsing a
shop longer than that would silently become killable. A modal closing over
another one that still owns a freeze re-bridges to it rather than ending the
freeze, so there is never a thawed frame between them.

### Server `dlg_complete` handling

1. Validate `player.activeDialogueEntityID == msg.entityId`; drop otherwise.
2. Clear the dialogue context and thaw the player (modal protection off).
3. Read the active skin of the bot. A greeting → ack only.
4. `quest-talk`: `dlg_complete` NEVER grants — it advances every active quest
   whose **current step** has a `{ type: 'talk', itemId == bot active skin }`
   objective, when the finished dialogue is the quest talk bound to that skin.
   No other dialogue advances it, and a talk with no bound quest talk never
   completes. Granting is a separate explicit `quest_accept`, which
   grants the acceptable quest bound to the NPC's cell. On quest completion,
   deliver rewards (FCT); successors are NOT auto-granted (the player accepts
   each from its NPC).

> **Dialogue-code contract.** The C client fetches dialogue groups at
> `/api/v1/cyberia-dialogue/code/default-<itemId>`, so the code it reports on
> `dlg_complete` is `default-<skin>`, the NPC's active skin, or the quest talk the server sends for
> the bot (`questTalkDialogCodes`). Only the quest talk advances a talk objective.

### Freeze semantics

| Event                              | Player state              |
| ---------------------------------- | ------------------------- |
| `modal_interact` open              | Active (no freeze)        |
| `dlg_start` sent                   | Frozen — immune to damage |
| `dlg_complete` / `dlg_cancel` sent | Unfrozen                  |

---

## Spatial Binding and Instance Init

`sourceMapCode + sourceCellX + sourceCellY` links an Action to a specific entity cell in a specific map. During instance initialization:

1. `game/sim/instance_loader.go` reads each `CyberiaEntity` at its `initCellX/initCellY`.
2. For entities with matching Action source coordinates, the Go server attaches the Action payload to the runtime entity.
3. The entity's `entityStatus` is set to `action-provider` (ESI id=8) — the bouncing chat icon renders above its nameplate.

---

## Dialogue System

Dialogue groups allow multi-line sequential NPC speech:

```json
[
  {
    "code": "wason-intro",
    "order": 0,
    "speaker": "Wason",
    "text": "Young traveler... you've finally arrived.",
    "mood": "neutral"
  },
  {
    "code": "wason-intro",
    "order": 1,
    "speaker": "Wason",
    "text": "The village is in danger. I need your help.",
    "mood": "sad"
  },
  {
    "code": "wason-intro",
    "order": 2,
    "speaker": "Wason",
    "text": "Collect 5 herbs from the forest and return to me.",
    "mood": "neutral"
  }
]
```

The C client fetches the full `code` group sorted by `order`, then renders lines one at a time in `modal_dialogue.c`. The player advances through lines by tapping.

---

## Indexes

```javascript
// CyberiaAction
{ code: 1 }           // unique
{ sourceMapCode: 1, sourceCellX: 1, sourceCellY: 1 }

// CyberiaDialogue
{ code: 1 }
{ code: 1, order: 1 }
```

---

## Example Action Document

```json
{
  "code": "TEST-loc-fallback-map-0-18-16",
  "label": "Punk",
  "sourceMapCode": "TEST-map-0",
  "sourceCellX": 18,
  "sourceCellY": 16,
  "dialogCode": "default-punk",
  "questDialogueCodes": [],
  "shopItems": [{ "itemId": "tim-knife", "priceItemId": "coin", "priceQty": 10 }],
  "craftRecipes": [],
  "storageSlots": 0
}
```

This is a vendor of the `TEST` instance: the `punk`-skinned NPC on
`TEST-map-0` at (18, 16) sells `tim-knife` for 10 coins.
