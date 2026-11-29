# Quest System

**Module:** `src/api/cyberia-quest` · `src/api/cyberia-quest-progress`

---

## Overview

The Quest System is a **chain/tree-structured progression framework** linking NPC entities, player actions, map coordinates, and item rewards. Quests are the primary mechanism for guided player progression in Cyberia Online.

Quests are defined server-side as MongoDB documents and delivered to the client through the Engine REST API. Progress is tracked per-player in `CyberiaQuestProgress` documents.

> **Implementation status — Alpha (talk / collect / kill):** The Quest and QuestProgress MongoDB schemas and Engine REST API (`src/api/cyberia-quest`, `src/api/cyberia-quest-progress`) are defined and seeded. The Go server fetches quest definitions at instance init and evaluates **all three** objective types authoritatively: `talk` (on `dlg_complete`), `kill` (on victim death, matched by the victim's active skin), and `collect` (idempotent inventory reconcile on item/coin gain). It grants quests — gated by `prerequisiteCodes` (AND logic) — advances steps, delivers rewards via FCT, and unlocks successors on completion. Live progress is pushed to the client over the `dlg_ack` envelope outside the dialogue flow. The game server stays the authority for quest progress. In account mode it commits the active and completed quests of the profile with the rest of the player state and loads them at the next session ([accounts and persistent players](accounts-and-persistence.md#write-guarantees)); a guest's quests end with its session. The C client surfaces it through the **Quest Journal** and the **action tab** (offer + reward item slots), populated from the engine REST metadata endpoint `GET /api/v1/cyberia-quest/code/:code`.

---

## Data Model

### CyberiaQuest Schema

```
CyberiaQuest {
  code:              String   // stable slug, e.g. "TEST-bounty-quest-alpha"
  title:             String
  description:       String

  // Spatial origin — the NPC/entity cell that grants this quest
  sourceMapCode:     String
  sourceCellX:       Number
  sourceCellY:       Number

  // Chain / tree unlock structure
  prerequisiteCodes: [String] // AND logic — all must be completed to unlock
  unlocksQuestCodes: [String] // quests activated on completion (chain or tree)

  // Ordered linear step sequence
  steps: [{
    id:          String
    description: String
    objectives: [{
      type:     String  // 'collect' | 'talk' | 'kill'
      itemId:   String  // semantic target (see Objective Types below)
      quantity: Number  // default: 1
    }]
  }]

  // Rewards granted on quest completion
  rewards: [{
    itemId:   String
    quantity: Number
  }]
}
```

### CyberiaQuestProgress Schema

```
CyberiaQuestProgress {
  player:     ObjectId // the CyberiaPlayer profile; the profile names the world
  questCode:  String   // references CyberiaQuest.code
  status:     String   // 'active' | 'completed'; an abandoned quest has no record

  stepProgress: [{
    stepId: String
    objectiveProgress: [{
      current:  Number  // current count toward objective
      required: Number  // denormalized from quest definition
    }]
  }]

  startedAt:   Date
  completedAt: Date | null
}
```

**Completeness is always computed, never stored.** A step is complete when all `objectiveProgress[i].current >= objectiveProgress[i].required`. The active step is always the first step where not all objectives are done.

---

## Objective Types

| `type`    | `itemId` semantics                                             | Completion trigger                                                                                                                         |
| --------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `collect` | ObjectLayer item ID that must appear in the player's inventory | Player inventory holds `>= quantity` of `itemId` (coins via the flat balance) — reconciled on every gain                                   |
| `talk`    | Active **skin** item ID of the NPC to interact with            | Player completes a `dlg_complete` whose NPC active skin `=== itemId` and whose `dialogCode` is the quest talk an action binds to that skin |
| `kill`    | Skin item ID of the target entity (e.g. `"scp-2040"`)          | Player kills an entity whose active skin matches `itemId`                                                                                  |

---

## Quest Graph (Chain and Tree)

Quests form a **directed acyclic graph** via `prerequisiteCodes` → `unlocksQuestCodes`:

```mermaid
graph LR
    A["intro-quest\n(no prerequisites)"]
    B["village-quest\n(requires: intro-quest)"]
    C["forest-quest\n(requires: intro-quest)"]
    D["final-quest\n(requires: village-quest AND forest-quest)"]

    A -->|unlocksQuestCodes| B
    A -->|unlocksQuestCodes| C
    B -->|unlocksQuestCodes| D
    C -->|unlocksQuestCodes| D
```

**AND logic on prerequisites:** A quest only becomes available when **all** listed `prerequisiteCodes` are completed.

**Tree branching:** A quest can list multiple `unlocksQuestCodes`, enabling parallel quest branches that reconverge later.

---

## Quest Lifecycle

```mermaid
sequenceDiagram
    participant P as Player
    participant G as Go Server
    participant E as Engine (Node.js)
    participant DB as MongoDB

    P->>G: Tap NPC + Take Quest (quest_accept) — quest bound to the NPC's cell
    G->>G: Grant the quest in memory
    G-->>P: dlg_ack { quests }

    loop For each game event (kill / collect / talk)
        G->>G: Advance the objective in memory
        G-->>P: dlg_ack { quests }
    end

    Note over G: All steps complete
    G->>G: Complete the quest, grant the rewards, offer the successors
    G-->>P: Reward items (inventory grant + reward notification)

    Note over G,E: Account mode only
    G->>E: CommitPlayerState { state, quests_changed } (gRPC)
    E->>DB: Replace the CyberiaQuestProgress records of the profile in one transaction
```

---

## Spatial Binding

Each `CyberiaQuest` can declare `sourceMapCode + sourceCellX + sourceCellY`, linking it to the map entity at that cell. This binding is used during instance initialization:

- `game/sim/instance_loader.go` reads `CyberiaEntity.initCellX/initCellY` and correlates with quest `sourceCellX/sourceCellY` to assign quest-granting behaviors to the correct NPC entity at world construction time.
- The `ObjectLayerEngineModal` (Engine UI) allows editors to assign quest codes to entity cells visually.

---

## Reward Delivery

On quest completion, `cyberia-server` grants every `rewards[].{itemId, quantity}` as one exchange
([inventory capacity](inventory-capacity.md#fit-rule)). Coins go to the flat wallet; items land on
their inventory stacks.

- Rewards that do not fit the bag wait. The quest stays `active` with every step done, and its
  snapshot entry carries `rewardsHeld`. The client shows a toast and a journal line that ask for a
  free slot.
- Each tick the server completes every held quest whose rewards now fit, then sends the update.
- The client shows a granted reward in the reward notification and the loot flight. No item FCT
  plays.

---

## Step Progression Rules

1. Steps are always processed in **declared order** — step N cannot advance until step N-1 is complete.
2. Within a step, all objectives must be satisfied (any order).
3. Quests do not fail — they remain `active` until completed or explicitly abandoned.
4. The `required` count is **denormalized** from the quest definition into each `objectiveProgress` record at quest grant time, enabling O(1) progress checks without re-fetching the quest definition.

---

## Quest Journal (client)

The C client keeps a local `quest_store` (in `cyberia-client/src/ui/quest_store.c`)
populated from two server sources — **no extra REST calls**:

- `init_data.quests[]` — the player's active/completed snapshot on connect.
- `dlg_ack.quests[]` — live upserts as quests are granted or completed.

The **Quest Journal** modal (`ui/quest_journal.c`) renders this store on the
right side below the map info modal: a four-section tree (Active / Quests to
Take / Completed / Failed), each section independently collapsible via the
shared `ui_toggle` component, each with its own pagination cursor. Quests to
Take lists each quest whose prerequisites the player completed, with where its
provider offers it. The interaction
bubble column on the left is collapsible by the same toggle pattern. Both panels
default collapsed on screens narrower than 600 px. Collapse state is not
persisted across sessions.

Each server quest snapshot entry carries `{ code, status, activeStep, stepId,
objectives, rewardsHeld }`: the step the quest is on and the count of each of
its objectives (`type`, `itemId`, `current`, `required`). The client takes the
title and the step list from the quest metadata, and resolves where each
objective leads in the world ([quest navigation](game-client.md#quest-navigation)).

---

## Indexes

```javascript
// CyberiaQuest
{ code: 1 }  // unique
{ sourceMapCode: 1, sourceCellX: 1, sourceCellY: 1 }

// CyberiaQuestProgress
{ player: 1, questCode: 1 }  // unique
```

---

## Example Quest Document

```json
{
  "code": "wason-intro",
  "title": "Meet Wason",
  "description": "Find the village elder to begin your journey.",
  "sourceMapCode": "cyberia-village",
  "sourceCellX": 12,
  "sourceCellY": 8,
  "prerequisiteCodes": [],
  "unlocksQuestCodes": ["wason-collection"],
  "steps": [
    {
      "id": "step-talk",
      "description": "Speak with Wason.",
      "objectives": [{ "type": "talk", "itemId": "wason", "quantity": 1 }]
    }
  ],
  "rewards": [{ "itemId": "health-potion", "quantity": 2 }]
}
```
