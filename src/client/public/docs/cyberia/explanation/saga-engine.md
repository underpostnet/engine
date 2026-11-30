# Saga Engine

The Saga Engine is the Cyberia Studio view that takes a saga from a narrative idea to a saga that
runs on the database a host serves. It decides and tracks what a saga needs. The domain engines do
the work they own:

| Owner                  | Owns                                                                                                                            | Never owns                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Saga Engine            | The narrative context, the generations, the revisions, the approvals, the runs, the topology candidate, the completeness report | Pixels, item candidates, map populations, quest rules, live worlds and universes |
| `cyberia-content`      | The canonical saga packages, the generator and its prompts, the content rules, the compiler, the build                          | Runtime candidates, CID bindings, workflow state                                 |
| Content lifecycle      | The content source, its commits, the artifact build, the content releases and their snapshots                                   | Workflow state, Studio work in progress                                          |
| Procedural Engine      | Item candidates, their review and promotion, map populations and their publication                                              | Narrative definitions, quest progression, dialogue authoring                     |
| Instance Studio        | The topology of a world: its maps, portals, layout cells and spawn                                                              | The content of a map                                                             |
| Universe Studio        | The topology of a universe: its members, cells and links                                                                        | The content of a world                                                           |
| Action Engine          | The detail of quests, actions, dialogues and skills                                                                             | Saga-wide orchestration                                                          |
| `cyberia-saga` backend | The saga records, the memberships, the synchronization and the completeness report                                              | Procedural implementation                                                        |
| `cyberia-server`       | Gameplay and simulation                                                                                                         | Content generation and Studio workflow state                                     |

The Saga Engine works only through the contracts of these owners: it opens the owner editor, or
calls the owner operation. It never writes a content checkout, builds an artifact or releases
content. **Download JSON** in the package editor saves the approved package: commit it to
`cyberia-content` through its own workflow.

## A saga is not a world

A saga is a narrative layer over shared content. It is not an instance, a map or a namespace that
owns content:

- A world can host maps of several sagas.
- Several sagas can use one map, one item, one NPC skin and one environment item.
- A saga uses a definition of the foundation or of another saga by its id. It never defines it again.
- A saga never claims an item or a map it names, and editing or regenerating one saga never deletes
  or overwrites what another uses.

Membership is derived, never listed twice (`src/projects/cyberia/saga/saga-associations.js`). A map
belongs to the saga that defines it, to every stored saga that lists it as its map or its place, and
to every saga whose quests and actions stand on it. An item belongs to the saga that defines it, to every stored saga
that names it, and to the sagas of the maps and worlds that carry it. The report shows these
memberships on each row, with the worlds that hold each map.

A quest or an action holds one source map and cell. Several sagas share it only when they agree on
its provider skin and map; otherwise the synchronization refuses it
([Synchronize a saga](../how-to/synchronize-a-saga.md#one-provider-for-each-quest-and-action)).

## Places

A saga may play on a map that another saga or the foundation defines. Its package names that map in
`places`, by its definition id. The compiler gives the saga record `placeCodes` beside `mapCodes`, the
maps the saga defines:

- The source that defines a place stays its owner. The saga compiles no document of it, and an
  import never copies or replaces it.
- The saga gains a membership of the map, not its ownership. Several sagas can name one place.
- A quest or an action whose provider stands on a place takes that map as its source map.
- A place joins no world. Which world holds a map stays a decision of the Instance Studio.
- Removing a place from a package removes only that membership.

## Import into a world

`content import --saga <code>`, and the publication of a workflow, add a saga to a world and never
replace one. The default world is
the authoring world named after the saga: a convenience, not a world the saga owns. `--instance`
adds the saga to another world, such as a shared one. The import keeps every stored setting, map,
portal and reference, and adds only what is missing. A map that another world owns stays there,
because a map has one owner world. The import report names each world, conf and map operation
([CLI reference](../reference/cyberia-cli.md#import-a-saga)).

## The catalog

The first view of the Saga Engine is one list: one row per saga of the host, with your workflow on it.
A workflow belongs to one moderator and one saga code, so a saga shows once for you, and another
moderator has a workflow of their own. A row reads each source on its own and never merges them into
one status:

| Source         | Tells                                                                                |
| -------------- | ------------------------------------------------------------------------------------ |
| Content source | The package exists in the `cyberia-content` checkout and can be edited               |
| Artifact       | The served artifact holds the compiled saga                                          |
| Workspace      | The `CyberiaSaga` record: imported as built, different from the build, or not stored |
| Release        | A selected content release holds the saga                                            |
| Workflow       | The stage of your Saga Engine workflow on the saga                                   |

Each row keeps four states apart: the seed is available (the content source holds its package), the
domain documents are imported (the workspace stores its record), your workflow exists, and that
workflow is active (it holds a revision to work on). A row also shows the counts, the maps and items
the saga shares, the worlds that hold its maps, and how many of its maps are stored and its quests
and actions placed. Each row has one main action: **Open workflow** for a workflow that exists,
**Create from seed** for a seed, else **Create workflow**. A create opens the same workflow when you
repeat it. A workflow always opens on Metadata, also from its address after a refresh. **Remove
workflow** removes it. A stored saga also opens without a workflow (**Report**): its report, its
relationship graphs and its synchronization. A host with a packed artifact and no content source
shows the catalog and opens each saga, but it cannot edit a package or generate.

### Ignored sagas

`cyberia-content.config.js` names in `ignoreSagas` each saga whose seed stays in the checkout while
it is not ready: its package may name definitions that no source defines yet. The content validator
checks only that its package parses, the artifact leaves it out, and `cyberia-content validate`
reports it. For the engine it does not exist: no catalog row, no listed workflow, and no import,
workflow creation, operation or publication; each refusal names the configuration. A run of its
workflow waits. Remove its code from the list to work on it again: that imports nothing and creates
no workflow.

## Relationship graphs

The report holds three graphs of the saga, each derived from validated content and stored documents:

- **Narrative**: the quests the saga starts with, who offers each quest and action, the quests each
  one unlocks, what each objective asks for, the rewards, and who speaks.
- **Gameplay**: each typed relationship from the saga to its items and documents, valid or not (see
  [Gameplay use](#gameplay-use)).
- **Content and worlds**: the maps the saga owns and its places, what each map composes, the items
  each entity carries, the other sagas that share a map, and the worlds that hold each map.

The graphs never draw the portal graph of a world: that is the Instance Studio's. A table of the same
relationships is the accessible alternative to each graph.

## The seven phases

```text
1. Metadata review → 2. Procedural Auto Run → 3. Procedural review → 4. World Topology Auto Run
→ 5. World topology review → 6. Final review → 7. Publication
```

| Phase                   | Makes the saga                                | Done when                                                     |
| ----------------------- | --------------------------------------------- | ------------------------------------------------------------- |
| Metadata review         | Valid and accepted as metadata                | The validation of the newest revision finds no blocker        |
| Procedural Auto Run     | Drawn, placed and linked, as drafts           | The procedural run of the approved revision ends ready        |
| Procedural review       | Accepted as procedural content                | A moderator approves that run with its readiness snapshot     |
| World Topology Auto Run | Placed in its worlds and universes, as drafts | The topology run of the approved procedural candidate ends    |
| World topology review   | Accepted as topology                          | A moderator approves the exact topology candidate revision    |
| Final review            | Accepted as a whole                           | A moderator approves the Final Review                         |
| Publication             | Durable content on the live database          | The saga is stable: every required database operation is done |

The game servers are not a phase. Content and runtime are separate: a saga is published with or
without a running game server, and its runtime is the state of each game server, from the registry.
A hot reload is optional and follows the publication.
A moderator works on a saga with these operations only:

| Stage        | Operation                                                        | LLM |
| ------------ | ---------------------------------------------------------------- | --- |
| Metadata     | Add Content with AI, Rework with AI, Repair with AI              | Yes |
| Metadata     | Clean Package, Validate                                          | No  |
| Intermediate | Approve the procedural candidate, approve the topology candidate | No  |
| Intermediate | Edit a draft in its domain editor (optional)                     | No  |
| Final review | Approve Final Review                                             | No  |
| Publication  | Publish to Live Database, request a hot reload (optional)        | No  |

The Procedural Auto Run and the World Topology Auto Run make every deterministic choice themselves: a
moderator approves a whole candidate, never a portal, a link or a layout cell.

The header of a workflow shows the seven phases, each a link to its view, the current one, and the
next action. It shows the saga badge in the `color` of the package identity, or in a hue of the code
when the package names none. While the package takes changes, the badge color control of the header
saves a new revision with only that color changed; an edit of `saga.color` in the package editor does
the same. Each badge of the Studio repaints when a revision changes the color, and a generation
keeps the color of the revision it starts from. Five work areas hold the phases: **Metadata** (the metadata review with the optional AI
run, the narrative, the package and the world drafts), **Procedural** (the Procedural Auto Run and its
review), **World Topology** (the topology run and its review), **Final Review** (the summary and its
approval, the completeness report, the relationships and the providers) and **Publication** (the
publication action, the database and runtime results, and the publication details). Each area shows the state of its run and its review, and its tab
carries the state of the area, so a moderator sees where work waits without opening it. A moderator
starts each run. No run starts another, and no review advances on its own. A run counts only on what it
serves: the AI run on the newest revision, the procedural run on the approved one, the topology run on
the approved procedural candidate, and the publication on the approved Final Review. Each
approval binds an exact revision and digest, and an approved stage no longer changes
([Approvals, live dependencies and reset](#approvals-live-dependencies-and-reset)).

The header and each area show one status for each phase:

| Status            | Means                                                                |
| ----------------- | -------------------------------------------------------------------- |
| Not started       | Its prerequisites do not hold yet                                    |
| Ready             | It can start: its run, or the publication                            |
| Running           | Its run or generation works                                          |
| Waits for you     | Its run is paused, or waits for a decision or a proposal             |
| Awaiting approval | A valid candidate waits for its one approval                         |
| Needs attention   | A blocker or a failure: a blocked candidate is never Not started     |
| Approved          | An approval holds: the stage is read only                            |
| Done              | Its run ended with its candidate                                     |
| Published         | The database holds the saga as its stable definition                 |
| Stale             | A live dependency changed after the approval: only a reset continues |

The procedural review shows the procedural candidate as the runtime will run it: each map with its
result, each render with its state, and each entity the maps compose with the entity default the
runtime picks for it, its live, dead, drop and inventory items with the spawn state, type and render
of each, and its combat readiness, beside the audio of each map. A moderator adjusts a saga entity in
its package definition, and a map draft in the Map Engine or the Procedural Engine, each in the saga
draft context ([below](#the-saga-draft-context-of-the-editors)). The approval binds the procedural run and the snapshot of its readiness check, and the
approval runs the check again first. A map draft edited after the run shows as edited and refuses the
approval: run the Procedural Auto Run again, which keeps the edit and checks it. Once approved, the
review is read only: its editors open no draft, and the Procedural Auto Run takes no new start.

Each run ends with an outcome its validated outputs give, never with the steps the worker visited:

| Outcome              | Means                                                        |
| -------------------- | ------------------------------------------------------------ |
| Ready                | The exit criteria of the run hold                            |
| Ready for approval   | A metadata run ready: every metadata gate holds              |
| Needs human decision | Every gate holds, but a decision of a step waits             |
| Blocked              | A dependency the run could not resolve; its blockers name it |
| No progress          | A generation closed no gap of the saga                       |
| Published            | The database holds the saga as its stable definition         |

A run that holds shows **Running**, **Waiting for response** while an LLM request is in flight,
**Pausing** or **Stopping** until the worker applies the request, **Paused**, **Needs human
decision** while a step waits for a moderator, or **Failed** when the provider, the network or the
application failed for good. A stopped run shows **Stopped**, and no step of a paused, stopped or
failed run shows running. A publication shows its own database state instead
([the publication](#the-publication)). A topology run never waits for a moderator: it ends ready for
one approval or blocked, and the topology review resolves a blocker. Map populations show the same
words.

## Approvals, live dependencies and reset

Live content is the persisted domain documents: worlds, universes, maps and every other document a
workflow reads. A workflow holds its own candidates apart from them: the revisions of the package,
the map population drafts of its procedural run and its topology candidate. An approval names an
exact candidate and the live context it was checked on. Live content changes only at the publication.

- **An approved stage is immutable.** Once a moderator approves the procedural review, the world
  topology review or the Final Review, the candidate of that stage takes no save, run or reset of its
  run, and its approval never moves to another candidate. The approved revision of the metadata review
  locks once the Procedural Auto Run starts on it: from then on it takes no save, validation or AI
  operation. Before that, an AI operation or a save on a validated revision makes a new revision to
  validate. A locked stage stays readable, and the Studios open its documents read only.
- **The baseline.** The first Procedural Auto Run of the approved revision records the live
  dependencies of the workflow: the content artifact and the runtime contract, the world of the saga,
  each world that owns a map or a place of the saga, each map of the saga, each universe that holds one
  of those worlds, the conf of the world, and each economy and market the revision drafts. Each one has
  its revision, or a fingerprint of what the saga reads of it: the grid and placements of a map, the
  economy of a conf, the digest of the artifact and of the contract. A new name of a map changes none. The topology candidate adds the revision
  each of its worlds and universes starts from. Each later approval records the digest of that
  baseline.
- **Stale.** Before a run starts or plans, before each approval, on each read of the workflow, the
  topology review and the Final Review, and before the publication writes, the workflow compares its
  baseline with the live state. A dependency that changed (a new revision, a universe that now holds
  a world of the saga or no longer holds one, a document created or deleted, another content
  artifact) makes the workflow **Stale**: the header names each change with its expected and current
  version, and no run, approval or publication continues. A change to any other document never
  touches the workflow. A workflow never merges a live change into its candidate. The check stops
  once the publication writes, since the publication itself changes those documents.
- **Reset Workflow** is the one recovery. It supersedes each open map population the procedural run
  made (its drafts stay as history), then starts the workflow again at revision 1 under the same id:
  its candidates, approvals, runs, topology candidate and stale state go. Live content, published
  records and other workflows stay. The new workflow reads the current live state: a universe that
  holds its world now is the universe its topology reuses.

## Workflows

A workflow (`cyberia-saga-workflow`) belongs to one moderator on one saga: workflow data only. The
package a saga starts from is the package of the content source (its seed),
`cyberia-content/src/content/sagas/<code>.json`, else the last complete publication the saga record
holds, else the empty package of a new saga.

A workflow exists only once a moderator creates it, in one of two ways: `cyberia content import
--saga <code> --saga-engine` or `--saga-engine-only`, or the Saga Engine, from a JSON package (a seed
loads into the same form) or as a blank saga. No engine start, worker, list or read creates one, and
no start imports a seed: a new database holds no saga and no workflow. A blank saga whose code the
content source holds a seed of is refused: create it from that seed.

- A moderator has one workflow per saga code. Opening a saga again answers the same workflow, and
  another moderator works in their own. Every route of a workflow answers its moderator only.
- The saga code of a workflow never changes. A package or a context of another saga is refused.
- A workflow opens the package of the content source as revision 1, valid or not, else the stable
  publication, else the empty package of a new saga: its code, name and description, and no
  definition. It records that baseline, its digest and the stable publication it writes over. A
  package that differs from the stable publication opens with that difference in its history and in
  the Publication area. A publication that has not completed refuses a new workflow.
- A complete publication makes its package the stable definition of the saga in the runtime, and the
  next publication of the workflow writes over it. A failed or held publication keeps the earlier
  stable definition. Two workflows never overwrite each other: a
  publication writes the saga record only while it holds the stable definition its workflow writes
  over and no other workflow publishes.
- Each candidate is a revision of the package: the content source, the empty package, a migration, a
  repair, a generation, or a moderator save. A candidate never changes; a new one is a new revision.
- A check runs the content rules on one revision and stores its findings, each with its JSON path.
- The approval names one revision and its digest. Once the procedural run starts on it, the revision
  is locked: a reset of the workflow is the one way to change it.
- **Reset** of a run removes its plan and events and stops its generation that still runs. Only a run
  whose stage holds no approval resets, and never on a stale workflow. Before it
  resets, it shows its impact: the generation it stops and what it does to each map population the
  run worked on. An open population the run made is **superseded**: its own run stops, it is
  cancelled, and its drafts stay as history. A population a moderator made, a published one and one
  that publishes stay. The reset applies the same list again, so a second reset does nothing. Nothing
  is deleted: every revision, the approval, item generations, published records and the history stay.
  The next run starts from the live maps and the approved revision.
- **Remove workflow** deletes the workflow record: its revisions, generations, approval and runs.
  Maps, items, renders, quests, actions, dialogues, skills, map populations, item generations, the
  stored saga and the content source stay. A worker that still runs for the workflow writes nothing
  more.
- The history records each operation, its actor and its time. A cancel or a new generation deletes
  none of it.

`cyberia content saga consolidate --apply` merges the workflows a moderator kept for one saga before a
workflow was unique, so the unique index builds: every revision once, by digest, every generation, the
newest check, and the whole history.

## Generations

The generator of `cyberia-content` composes a saga in steps: the theme, six stages (composition,
maps, quests, dialogues, actions, abilities), the repair, then the package. The LLM is the Anthropic
Messages API on one model the content CLI fixes: no request, workflow or view chooses the provider,
the model or its settings. The activity of a generation names the provider and the model that answered
each call. A generation is a durable job:

- The request and its provenance (content version, artifact and checkout revisions, runtime contract)
  freeze when it is queued.
- A worker of the host claims it with a lease and runs one step at a time through
  `cyberia-content saga step`. It stores a result only while it holds the lease and no cancel waits.
- A worker that dies loses its lease when it expires. The next claim resumes at the first step not
  done: a completed stage never runs again.
- One LLM call tries a rate limit (it waits the `retry-after` the answer names), a 5xx answer, a lost
  connection or an answer that is not JSON two more times. A step that still fails, or times out,
  runs again after a doubling wait, up to three times. A refused request and a missing
  `ANTHROPIC_API_KEY` fail at once. A failed request never makes a revision.
- A cancel kills the running step and its LLM request within five seconds; an answer that arrives
  later is discarded. A pause of the run that started the generation lets the running step end, then
  holds the generation until the run resumes.
- Each step records its LLM call: the purpose, the definitions it targets, when it was sent and
  answered, the attempts, the token usage the API reports with its estimated cost, the provider, the
  model and why the answer ended, and the definitions it added and changed. A step that runs again
  keeps the calls of its earlier attempts, so the usage of a generation counts each one. The cost is an
  estimate at the list prices the content CLI names, never a bill; a usage or a cost the API did not
  report stays absent, never zero. The call is recorded when it is sent, so the
  view shows a request in flight with its elapsed time and the last heartbeat of its worker. The
  prompt template and the digest of its system prompt are diagnostics. The prompt itself, the model
  reasoning and the key never leave the content CLI.
- The LLM proposes and the content rules decide. A package that passes them is the next candidate,
  while the generation and its run still hold. A package with findings fails the generation, which
  keeps the findings and the package: **Open in the package editor** puts it there to fix by hand. A
  package whose newest revision a moderator replaced while it ran also fails: a generation never
  buries a newer edit.

The settings of a generation are narrative options of `cyberia-content`: the lore document, the space
context, the tone, the factions, the naming pools and the cultural exposure. **Generate Saga** and a
rework take them, collapsed under **Narrative customization** with the values the content source
offers, empty by default. A workflow never keeps them, so one request never leaks its options into the
next. A repair and an addition take none: the package gives their narrative. The content source checks
each value and refuses any other field. It resolves each option a request leaves empty once: the
foundation lore, and one random draw of the space context, the tone, the naming pools and the cultural
exposure; the factions stay in the background. A generation freezes that effective request, so a retry
runs the same settings, and the generation record shows them
([Generation settings](../reference/saga-engine.md#generation-settings)). The content source must
validate against the runtime contract of the engine: the options refuse a content source that
validates against another one.

The **premise** steers the generation: the situation of the saga, its conflict and its stakes. An
empty premise lets the generator invent one from the lore source. The premise and the narrative options
are the inputs of the initial generation: they change only while the package is empty, in **Generate
Saga**. **Narrative and generation** shows the premise read-only. The **description** is the short
summary players read; the generation keeps it.

A completion is a generation over an existing candidate. It runs the same stages, but the base
package is its composition, and a stage runs only for a gap the request names: quests for a missing
objective type, actions for a missing capability or a source an item lacks, and the dialogues those
need. A definition of the base keeps every field it has: a stage only adds the fields it lacks. The
repair then replaces each saga definition a finding names with its corrected definition, and adds the
definitions a correction needs. It reads the definitions the targets name, the foundation
definitions an unknown foundation reference may name, the target world when an economy finding needs
it, and the dialogue moods. It changes no other definition and no world document: each change is in
the revision it makes.

The LLM key stays in the environment of the server. The browser never calls the generator.

## The completeness report

The report is deterministic: it reads the package as `cyberia-content saga check` compiles it, and
what the host stores. It gives one row per dependency with its status, what resolves it, and the
editor that owns it:

| Gate        | Checks                                                                                                  |
| ----------- | ------------------------------------------------------------------------------------------------------- |
| Metadata    | The content rules: schema, references, duplicates, the quest graph, interactions                        |
| Narrative   | Quest gates that exist, a first quest, every quest reachable, a talker behind each talk, lines          |
| Gameplay    | Objective and capability coverage, sources, kill targets; a gameplay use of each saga item and document |
| Items       | Each item the saga names bound to a published definition; the items of each skill runnable              |
| Economy     | Each market, buyback, burn and listing of an action runs in the world of the saga                       |
| Visual      | A render for each item a gameplay path uses; the entities each map composes, placed                     |
| Spatial     | Maps stored and in a world; each provider composed by a map of the saga and placed                      |
| Integration | Each quest and action at its provider cell, without ambiguity or conflict; quest talk dialogues         |
| Runtime     | Each objective type, capability and skill handler the runtime runs                                      |

The rows read the candidate: what its package compiles to, and what the publication writes. A
document of the saga the database lacks, or stores in another version, is **pending publication**:
the publication writes it. A pending row never blocks a gate, so a valid candidate reads **Valid
candidate — pending publication**, not invalid metadata.

The economy gate runs each action of the candidate through the rules of the economy domain, in the
world of the saga as the publication leaves it: the economy its conf names, and an economy or a market
the saga compiles over the stored one. A market action whose profile does not exist, a buyback or a
burn of an item the economy refuses, and a listing the market cannot take are errors: the runtime
cannot run them. A dialogue the saga compiles is read from the candidate; a line whose mood the
runtime does not have is an error. A row that a saga definition can correct names it, so a repair can
correct it.

The gameplay coverage reads the runtime contract: the objective types `collect`, `talk` and `kill`,
and the action capabilities `shop`, `craft`, `storage`, `market`, `buyback`, `burn`, `talk` and
`quest-talk`. The runtime runs each of them, `craft` and `storage` among them. A saga covers them
across its quests and actions, not in each one; one action may offer several capabilities. The report
classifies how the saga uses each capability, with its reason: `implemented` (an action offers it and
a map places its provider; a market names a profile the store, a draft or the foundation holds),
`invalid` (offered, but no map places the provider, or the market profile does not exist), `required`
(its gameplay needs it: `talk` and `quest-talk` for quests, a shop when every provider only talks),
`recommended` (it would use it: every world runs an economy, so a market, a buyback and a burn always
apply) or `not-applicable` (`quest-talk` of a saga with no quest). A shop is never a market. A
generation completes each required and recommended service capability; the warnings never block. An item is
obtainable only at a root a player reaches: a drop of an entity a map of the saga places, a shop or a
recipe of an action whose provider a map places, the reward of a quest the quest graph reaches, or a
source other stored content gives. A recipe makes its output once each ingredient is obtainable; a
recipe loop gives nothing. A source that only an unplaced entity or terminal gives blocks the gameplay
gate, as no source does. Each item an offer takes from a player needs a source too: a recipe
ingredient, a barter price (the wallet pays a coin price), and each item an action buys back, burns or
lists on its market, so every offer of the saga works. The row of such an item names the saga action
that takes it: the run completes a source for it, and Repair with AI corrects that action. A repair
places a node or a character of the foundation or of another saga that gives the item before it
defines a new source, and a new definition that repeats the item label of another source is that
definition.

A row that a moderator leaves out on purpose keeps the reason and stops blocking its gate.

### Gameplay use

Every item the saga defines must have a gameplay use. The gameplay graph starts at the saga with its
maps, its places and its quest and action links, and follows typed relationships: a map composes an
entity, an entity carries an item, an entity runs its default and drops or turns into an item, a quest
asks for or gives an item, an action sells, prices, crafts, consumes, buys back, burns or lists an
item, an item triggers a skill that summons an item, and an action or an item shows a dialogue. A
relationship counts only from a valid source: a quest the quest graph reaches whose provider a map
places, an action whose provider a map places, a default a composed entity runs. The world of the saga
also runs the baseline defaults of the content after its own, as the runtime does: the saga reaches
each baseline default, so the player skin, its weapon and what that weapon summons are shared
dependencies of every saga. An item triggers the skill the candidate defines for it, else its stored
skill, as the world load selects it (`worldSkills`): a foundation weapon a saga bot wears reaches the
projectile its stored skill summons, and that projectile needs a render. A raw item id is no proof of
use, and a cycle the domain allows is fine.

| Item                 | Means                                                                          |
| -------------------- | ------------------------------------------------------------------------------ |
| Valid candidate item | The saga defines it, and a valid path reaches it                               |
| Shared dependency    | Another source defines it, and a valid path reaches it: the saga never owns it |
| Unused               | The saga defines it, and no candidate document names it                        |
| Invalid relationship | Only a document a player cannot reach names it, such as an unreachable quest   |
| Outdated reference   | Only the stored version of a document the candidate replaces names it          |
| Unresolved reference | A document names an item no definition and no binding gives                    |

Each relationship to an item also names the role the item plays there, and the item type must fit
it (`ITEM_ROLES`, `itemRoleProblem`). A collect target, a shop item, a recipe line, a buyback, a burn
and a market item are an item stack: a skin, a breastplate, a weapon, a resource or a consumable. A
drop, a carried item, a quest reward and a shop price are an item stack or the wallet coin: a coin drop
scatters a coin token, a coin reward credits the wallet, a coin price debits it, and a price in another
item is a barter. Only the wallet item `coin` is of type `coin` (`walletIdentityProblem`). World content
(floor, obstacle, portal, foreground, static) and a skill are never held. A layer is a type its entity type shows. A manual skill runs
only from an item an entity wears. A drop of an entity that never dies (a provider, a static) never
scatters. Each relationship that breaks its role is an error row of the gameplay gate, even when
another path reaches the item, with the revision, the source, the item and its type, the role, the rule
and the repair. An override of an entity default that names no item of its lists is an error too.

A collect target counts as obtainable only from a source a player meets: a drop of the default the
runtime picks for a composed entity (`resolveEntityDefaultBuild`) that can die, a shop or a recipe of a
placed terminal, or a reward of a reached quest. The content rules of `cyberia-content` refuse the same
roles in a package, so a generation that names world content as a drop fails its check and repairs it.

An entity the saga defines that no map composes, a dialogue no reached action or item shows, and a
skill of an item the saga defines whose trigger item has no use are unused documents too. Each is a warning of the gameplay gate:
the runtime runs without it, and no validation, generation, repair or import removes it. Only
[Clean Package](#clean-package) removes it, after a moderator reviews its
preview. A shared item stays where it is: the saga only stops naming it.

### Render states

Each item a gameplay path uses needs a render. The state of its render reads the live catalog and the
candidate of the procedural run of the revision, the same way in the completeness report, the visual
gate, the candidate readiness and the final review:

| State                  | Means                                                                                                                       | Row      |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------- | -------- |
| Active render          | The catalog binds it to a definition with a render and an atlas                                                             | Ready    |
| Valid render candidate | An approved render the publication binds                                                                                    | Pending  |
| Valid fallback render  | The fallback the publication binds: a quality warning, never a decision                                                     | Warning  |
| Missing                | No active render and no valid candidate                                                                                     | Blocking |
| Invalid                | A candidate fails its render contract, carries another item id, or a map population places the item with another definition | Blocking |
| Stale                  | A candidate of another revision, or of a draft the run no longer holds                                                      | Blocking |
| Not required           | No gameplay path uses the item                                                                                              | Ready    |

A candidate counts only after its stored definition passes the render contract for its item. A map
population that ran proves no render on its own: the render is the artwork of its current draft.

Each map row says which state it measures. The rows of a live map read the stored map through the
map integrity contract of the Procedural Engine: **Missing in the live map** names a composition
entry the map does not place enough times, and **Invalid in the live map** names a placement that
fails a check. When the procedural run of the revision has a current candidate draft for the map, the
row is pending: the draft fills it and the publication writes it. An outdated, cancelled or blocked
draft never stands for the map. The map row names the live check and the candidate: a draft, the
live map the run reused, or none.

## World drafts

A saga runs in one target world: the instance its package names. That world holds three documents
the saga depends on: the market profiles its terminals open, the economy its conf names, and the conf.
A candidate revision can hold a **world draft** of each of them next to its package. A draft has its
domain (`market`, `economy` or `conf`), its stable code, the document, the reason, and the base it
was made from: the stored revision of a market or an economy, or the economy code of a conf.

- A draft is data of the revision. The digest of the revision covers it. The store does not change
  before the publication. Repair with AI, Add Content with AI and Rework with AI may each propose
  drafts; an accepted proposal keeps them as data of its revision.
- The report checks the package with its drafts over the stored world. The owner of each document
  checks the draft: the market domain checks a market profile, the economy domain checks an economy
  and each item policy, and a conf must name an economy that the store or a draft holds. A market
  draft keeps the code that an action names.
- A draft made from a base that the store no longer holds is an error. Edit the draft.
- A draft that changes an economy another world runs, or a market another action opens, gets a
  warning that names them: the publication changes them too.
- The foundation defines documents that a world can use. When the candidate names a market or an
  economy that neither the store nor the candidate holds, and the foundation defines it, the draft is
  the foundation document under the same code. The run never copies it under another code.
- The world runs the skill of each item it names: what its defaults and the baseline wire, and what
  its actions and quests name. A skill neither the store nor the candidate holds comes from the source
  that defines its trigger item, the foundation or another saga of the content artifact. The report
  shows it as pending, and the publication writes it. A stored skill stays as it is.
- A moderator drafts a world document in this tab: an economy coded as the world, a conf that selects
  it, or a market under the code an action names. No LLM drafts one.

The **World drafts** tab shows the target world, the economy it runs before and after the
publication, and each draft by domain. Each draft shows what the publication does with it (creates
it, updates it, or no change), its checks, its base, and its changes from the stored document.
**Edit** and **Reject** save a new revision with the changed drafts, and the report checks it again.
An edit records the base that the tab showed.

A talk objective needs its quest talk, `quest-talk-<quest code>`, on the action of the talked NPC.
The game server binds that dialogue to the skin the NPC wears, so every bot that wears the skin gives
it. No other dialogue completes the objective, so the report blocks a talk without its quest talk.

## The metadata review

The metadata review has two paths. Both end with the same validation. An empty package takes one
generation entry point, **Generate Saga**, with its premise and its narrative options; **Retry
generation** once a run left the package empty, with the settings that run froze. While the run works,
its progress shows below the review; the review offers no other start. Any other package always shows
**Refine package**: **Repair with AI**, **Add Content with AI**, **Rework with AI** and **Clean
Package** (no LLM). Repair with AI is off only when the validation of the newest revision finds nothing
it takes, and the review says why.

| Operation   | Purpose                                                   | Changes                                               | Narrative options |
| ----------- | --------------------------------------------------------- | ----------------------------------------------------- | ----------------- |
| Repair      | The smallest correction of the findings                   | The definitions linked to a finding; removes none     | Never             |
| Add Content | New content and capabilities in the saga as it is written | New definitions, and what connects them; removes none | Never             |
| Rework      | A redesign as the moderator asks                          | Any definition; only the saga code stays              | Optional          |

The three AI operations read the same context: the package, the foundation, the runtime contract and
the target world (its economy, its markets, its configuration and the economies other worlds run).
Each one may also return world drafts: a market profile, an economy or the configuration of the target
world ([World drafts](#world-drafts)). A draft is a proposal, never a write: the publication writes it
through its owner, at the revision the draft read, and a store that changed meanwhile makes it stale.

- **Validate.** The moderator writes, uploads or edits the package in the package editor, and
  validates the newest revision. The validation calls no LLM and changes no package: the cyberia-content
  rules against the foundation, every other saga and the runtime contract, and every metadata gate of
  the completeness report, the [procedural input](#procedural-input) included. An error blocks; a
  warning, such as an unused definition or a recommended capability, does not. A valid revision becomes
  the approved revision, and the moderator continues to the Procedural Auto Run, which locks it
  ([Approvals, live dependencies and reset](#approvals-live-dependencies-and-reset)). **Save and validate** saves the unsaved changes of
  the editor first, so the validation reads what the editor shows. The package editor names the saga
  and the revision it shows, and opens on the exact document of that revision. A finding at a path the
  document does not hold shows on the nearest node that it holds. A revision the editor cannot read
  shows an error with **Try again**, and the editor keeps what it holds.
- **Generate Saga.** The optional initial generation (the metadata run) composes an empty saga. Each
  change is a new revision with its change set: the moderator compares it in the package editor, edits
  it, and validates it like any other revision. The run approves nothing.
- **Repair with AI.** A conservative correction of the newest revision: each blocking finding, and each
  warning, that a definition of the saga package or a world draft clears
  ([Finding owners](#finding-owners)). The schema
  migration and the safe composition repairs apply first, with no LLM. Then the LLM gets each of those
  findings, with the definitions it may change: each definition a finding names,
  the definitions linked to it by a reference in either direction, and the maps of their biomes, where
  a definition gets its place in the world. It returns only the definitions it corrects, with the
  smallest change, and a new definition only when a correction needs it. An unused definition gets
  the use its role and the definitions linked to it name, such as the depleted state of a node a map
  composes; the repair never removes it. When an instance snapshot of a world runs the definition, as
  the dead item of an entity default of a resource node, the finding carries that evidence, and the
  repair expresses it in the package: a harvest of the node and a composition entry of its map. It
  names each finding it cannot correct with its reason. The identity, the story and every other
  definition stay. No theme step runs and no narrative option applies.
- **Add Content with AI.** An extension of the newest revision. The moderator writes what to add, such as
  a new map, characters, quests, recipes or services, and adds recommendations of the validation to the
  same request: **Add to request** shows on each warning new content meets, such as a recommended market,
  buyback or burn. One request holds the text and every selected recommendation. The LLM reads the whole
  package and takes its narrative from it: its tone, factions, naming, biomes and style. It returns each
  new definition with what it depends on, and each existing definition it extends to connect the new
  content, whole. It never returns the saga identity, renames no id and removes no definition; a
  definition it leaves out stays. An existing definition it cannot extend without changing what it does
  is a conflict it names in the proposal, and that definition stays. No theme step runs and no narrative
  option applies. A new map composes what its biome holds, enough for the Procedural Engine to populate
  it; its placements, portals and world stay with their own stages.
- **Rework with AI.** A redesign of a package that exists. The LLM reads the whole newest revision, or
  the text of an upload that does not parse, with the instruction of the moderator and the narrative
  options of the rework, and returns the whole package. Only the saga code stays.

Repair and Add Content take no originality or setting guidance: they keep the saga as it is written.

### Finding owners

Each blocking finding and each warning names the domain that owns its correction, from the canonical
schemas and the document it concerns, never from an LLM answer:

| Owner                  | Finding                                                             | Repair with AI                                         |
| ---------------------- | ------------------------------------------------------------------- | ------------------------------------------------------ |
| Saga package           | A definition of the saga is wrong or unused                         | Yes                                                    |
| Saga package           | A definition names a market, an economy or a region no source holds | Yes, it names one the foundation defines               |
| Foundation             | The same, and the foundation defines no definition of that kind     | No: add it to cyberia-content                          |
| Economy, Market, World | A market profile, an economy row or the world conf refuses the saga | Yes: a world draft, or a change of the saga definition |
| Item catalog           | An item has no Object Layer binding                                 | No: Validate binds it, or the item catalog             |
| Other domains          | Procedural, topology, provider and runtime rows                     | No: the editor of that domain                          |

Ownership and eligibility are two fields: an economy finding stays owned by the economy, and the
economy persists its document; Repair with AI only proposes the draft. A world in no universe is no
finding of the metadata review: World Topology places it in a universe, and its universe market opens
there (a `pending` row).

A finding has a stable id: its report row and its message. It names the context a repair reads: the
foundation definitions of the kind it references, or the target world. A host that does not hold that
context, such as a foundation without an artifact, marks it `needs domain context`. The metadata review
groups the findings by owner, with the editor of each owner and what Repair with AI takes of them.

A repair records its outcome against the findings it targets:

| Outcome                      | What happened                                                                            |
| ---------------------------- | ---------------------------------------------------------------------------------------- |
| Repaired                     | The proposal clears every finding it targets                                             |
| Partially repaired           | It clears some: the review names each one it clears and each one that keeps its identity |
| Changed nothing              | The answer changed no path: no proposal, no revision, every finding stays                |
| Failed                       | It changed paths and cleared none: no proposal                                           |
| Not repairable in this stage | Another domain owns each finding: the repair does not start                              |
| Needs domain context         | This host does not hold a context a finding needs: the repair does not start             |

A repair that changed nothing does not run again on the same revision, findings, world, content
artifact and runtime contract: change one of them, or give an instruction with Rework with AI.

A repair, an addition and a rework each end as a proposal, never a revision on its own: `queued`,
`running`, `proposed`, then `completed` when the moderator accepts it or `rejected`; `failed` or
`cancelled` when it stops. One operation runs at a time per workflow: a second request gets 409. The
review shows the operation, its progress and the revision it reads while it runs. Once the server holds
the proposal, its review shows its changes from the revision it read, the definitions the LLM added,
changed and removed, the metadata gates on it with no LLM, and its findings against those of that
revision: the ones it resolves, the ones it keeps and the new ones, by report row. It says how it meets
the findings its request names: all, some or none of them, and each finding the LLM could not correct,
with its reason. An operation whose package equals the revision it read gives no proposal: it ends
`unchanged`, so a no-op never reads as a correction. The findings of the
current revision stay under their own revision: a proposal never clears them. **Accept Repair**,
**Accept Additions** or **Accept Rework** makes the proposal the next revision, and the validation runs on
it at once, with its procedural input: the moderator reads the new findings with no Validate and no
reload. A revision saved while it runs makes it stale: it never replaces that revision. A newer
operation rejects the proposal that waits.

The operation card of the review and each generation of **Narrative and generation** show one
activity, the same for Generate, Repair, Add Content and Rework. The server derives it on each read
from the generation record and the workflow history: the operation queued and started, each step, each
LLM request sent, answered, failed or tried again with its usage and cost, the proposal ready, accepted
or rejected, the validation of the accepted revision, and the failure or the cancel. A generation that
ends, a proposal accepted, a revision validated, a revision approved and a ready procedural input are
each their own event. The view reads the workflow again only while an operation runs, so the activity
updates by itself and survives a reload. It shows no prompt and no answer.

No other action calls the LLM: not a validation, a cleanup, a save, an upload, a review or a download.

### Procedural input

An approved revision is a complete input for the Procedural Auto Run: every item it names or a
gameplay path reaches has one identity. A saga item has its draft definition; any other item has its
catalog binding. Each item row of the `input` gate that has no identity blocks the approval, and no
exclusion waives it:

| Row                             | Means                                                             | Remedy    |
| ------------------------------- | ----------------------------------------------------------------- | --------- |
| Missing runtime item binding    | The foundation or another saga of the artifact defines it         | `prepare` |
| Missing runtime item binding    | Neither this host nor the content artifact holds a definition     | `broken`  |
| Missing Object Layer definition | The catalog binds a definition that is missing, draft or archived | `decide`  |

When the only blocking findings of a revision are rows the validation prepares, it prepares them
first: the content import stores each definition as its source holds it, with no render, and binds its
label (`materializeObjectLayers`). A bound label never changes, so a moderator's definition stays. The
validation then reads the revision again. A second validation prepares nothing. A package with any
other blocker prepares nothing. A workspace that `cyberia content import --saga <code> --saga-engine-only`
opened holds no foundation documents, and the first validation gives the saga what its procedural run
needs.

Each item with an identity has a render strategy: its **existing render**, an **item generation** where
a generator makes its type, an **item-type reference mutation** where the live content holds
definitions of its type, or the **primitive fallback**. The validation stores the procedural input
of the revision (each item with its source, type and strategy) and the items it prepared. Renders,
placements and topology stay with the procedural run.

The Procedural Auto Run validates the approved revision again when it starts, and its baseline names
the content artifact and the runtime contract it read. When either changes after that, the workflow is
stale: reset it, and the new workflow validates on them.

### Clean Package

**Clean Package**, in **Refine package** of the metadata review, gives a deterministic proposal for
the newest revision, with no LLM. It shows for each package that has definitions. Its preview changes
nothing. It classifies each definition of the package:

| Usage                                   | Means                                                                                                           | Removed |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ------- |
| Used in the saga                        | A gameplay path uses it, the saga offers it, or a definition that stays names it and no check reports it unused | No      |
| Named by a definition, no gameplay path | A definition that stays, or an invalid relationship, names it, but the validation reports it unused or invalid  | No      |
| Referenced outside the package          | A catalog binding, a stored document, another saga or an instance snapshot names it                             | No      |
| Unused, safe to remove                  | No gameplay path, no definition that stays and no external source names it                                      | Yes     |
| Identical duplicate                     | Every field but its id equals another definition of its kind                                                    | Yes     |
| Possible duplicate                      | It shares its name with another definition, or the external usage of an identical one is unknown                | No      |
| Kept: external usage unknown            | No path of the saga uses it, and an external source cannot be read                                              | No      |

The validation and the cleanup answer two questions. The validation reads the saga: a warning such as
"Unused Saga entity — no map of the saga composes it" says no gameplay path of this saga uses the
definition. The cleanup reads what removing it breaks: a quest that names a character no map composes
keeps it (**Named by a definition, no gameplay path**), and the validation warning stays until a map
composes it or the quest names another one.

The reference index of cyberia-content gives the references between definitions. An art direction
match is visual: it never keeps a definition, and the cleanup drops it from the definitions that stay.
A definition that only removed definitions name is removed too. An identical duplicate keeps the first
id, or the one that runs outside the package, and each reference moves to it. The preview lists each
removal and each kept definition with the reason, the references it moves or drops, the foundation
references no definition names after it, each unused dialogue with the definition it comes from, the
definition counts before and after, and the content check of the cleaned package.

A preview that removes nothing reads "No safe removals found", says why each definition the validation
may report stays, and offers no apply. Each count comes from the preview. Applying a preview
saves the cleaned package as the next revision (`cleaned`) and validates it, with its procedural input. The earlier revision stays in the workflow. A recommended capability, such as a
market, is no definition: the cleanup never removes it.

A saga enters the metadata review in one of three ways, and each one is a workflow revision that the
same validation reads: a new saga on the empty package (**Generate Saga** starts its generation in the
same action; **Start manually** leaves it empty), a JSON package a moderator uploads (kept as
the first revision as given, or as revision 2 over a saga that exists), and the content source package
that `cyberia content import --saga <code> --saga-engine` opens for a moderator. An upload over a
workflow of the moderator that holds another package changes nothing: the moderator opens that
workflow, or chooses another code.

A market profile or an economy that the candidate names, its world lacks and the foundation defines
is part of the candidate with no LLM call and no revision: the report, the validation and the
publication impact read it from the foundation baseline, and the publication writes it.

## The AI run

The AI run composes an empty package and makes it valid, complete and runnable as metadata. It never
draws or places anything.

```text
metadata audit → schema migration → composition repair → generation and repair → content rules → metadata readiness
```

- **Metadata audit.** The content findings of the revision, each with the remedy that clears it (the
  migration, else a repair or a moderator), its foundation references, the change set of the
  migration, the gameplay coverage (the objective types, capabilities and item sources it lacks), and
  the findings a repair corrects. The content rules check each foundation reference: a missing or
  mistyped foundation definition is a metadata finding, never a placement problem. Each map of the
  saga is checked against the composition contract of the Procedural Engine, on the candidate: the
  map composes a valid floor and a portal, and each entry and item is one the population can process.
  A schema-valid package, or an LLM answer, never proves that.
- **Composition repair.** A map the saga defines that lacks a floor or a portal, in a biome with
  exactly one definition of that role, takes that definition as a composition entry, with no LLM
  call. The run then plans again from that revision and checks it in full. A biome with several
  definitions of the role is a choice: the generation repairs it, else a moderator chooses in the
  package editor. A map another source owns changes there.
- **Schema migration.** `cyberia-content saga migrate` normalizes the package to the current schema.
  A package it changes is the next revision, with its change set; a removed field is a warning, and
  the revision before keeps it. The LLM never migrates a schema.
- **Generation and repair.** An empty package gets a full generation. A package with a gap gets a
  completion of that gap, and each error of a metadata gate that names a saga definition or a world
  document gets a repair, under the settings the run froze when it started. The repair reads a
  snapshot of the target world: each document it may draft as the store holds it, as the foundation
  defines it and as the candidate drafts it, and the economies other worlds run. A missing foundation definition is
  repaired in the saga: with an existing definition, or with a new one the saga owns; the foundation
  never changes. Each LLM call is an event of the run: when it is sent and when it is answered, with
  its stage, purpose, targets, try, time and estimated cost. The step ends when no gap remains, or
  after three generations. It also ends with **No progress** when a generation changes nothing, when
  it leads back to a gap an earlier generation met, or when the run would send a request again that a
  completed generation answered: the same revision, gaps and world. Each generation repairs the
  content findings its own stages made before it ends. A package that still fails the content rules
  counts against that budget and never becomes a revision; the run sends its request again, and so
  does a later run. A provider failure that outlasts its retries fails the run.
  The run counts the tokens and the estimated cost of its requests, apart from the cost of
  generations that changed nothing. At 5 USD it starts no more generations and asks a moderator.
- **Content rules.** A revision with findings no repair could close holds the run for a moderator:
  fix it in the package editor, then resume.
- **Metadata readiness.** The metadata, composition, narrative, gameplay and economy gates of the
  report, and each map with its composition: its status, the entities of each type it asks for, the
  repairs the run made, and each problem with what fixes it and a way to its definition. The run ends
  **Ready for approval** only when each gate holds and no step waits for a decision. An exclusion
  never waives a composition problem.

The moderator then validates the revision in Metadata review. The approval records the exact revision
and digest; it is the one authorization of the procedural run.

## The procedural run

The procedural run gives the approved revision its renders, its map populations and the provider of
each quest and action through the Procedural Engine and the synchronization of the saga. It never
changes the semantics of the saga.

```text
preflight → item renders, each map → providers → procedural readiness → candidate readiness
```

The procedural run writes nothing the game runtime reads. A map the database lacks, the definition of
an item the catalog does not bind, and the entity-type defaults of the revision reach the Procedural
Engine as **drafts** of the revision: the map as the saga import will store it, and the definition
with the CID the import will give it. A map population and an item generation hold their drafts; only
the publication stores them. A map the database lacks is a **new map document**: its population
drafts it at revision 1, its automatic run works and audits on that draft as the publication will
store it, and the map step shows the document as new. The map populations a run makes belong to its
workflow: a run of another workflow never adopts, stops or cancels them.

- **Preflight.** No live dependency of the workflow changed, the revision compiles, and its metadata lacks no dependency, its map compositions and item
  identities included: else the run refuses to start, and the moderator goes back to the metadata
  review. A map step is required: a moderator fixes its population, and never continues without
  it. It reads each map of the saga with what it lacks, the items of the saga and of the foundation
  without a render that no map of the saga composes or several of its maps compose, and the drafts.
  A map with no audio of its own takes the default audio at the publication. A default code the audio
  bank lacks comes from the records of the cyberia-audio checkout; only a code neither holds blocks
  the run.
- **Item renders.** An item no map places, and an item several maps place, takes the item policy of
  the Procedural Engine once, never a placement on a map, with no LLM and no moderator. Each render
  names its source, in priority order. **Existing artwork**: a render its bound definition has stays.
  **Genesis Template**: an approved render of its item generation stays; else an item generation
  draws it from the Genesis Template of its type, and the run approves its first technically valid
  render. The spec of the generation holds the draft definition of an item the catalog does not bind,
  so the generation reads no stored definition. The seed of that generation comes from the item alone,
  so every workflow that needs the item asks for one generation of it. **Fallback render**: an item
  no generator and no Genesis Template draws, or whose generation made no valid render, gets the frames
  of a live definition of its item type in a new palette and contour (**item-type reference
  mutation**), else one shape in one color (**primitive fallback**), under the semantics of its
  definition or draft. Its `source` names the strategy. The publication binds each render; a
  moderator replaces one with better artwork in the Object Layer Studio, but never has to. An item no source defines is a defect of the metadata
  review: the step sends the moderator back to it. Only an item whose fallback breaks a render contract
  waits for authored artwork. A render counts only while the content store holds its revision with
  its render frames. A cleanup of the content store removes revisions and keeps the procedural records
  that name them: the step skips such a record, and deletes its own item generation when every
  candidate of it names a lost revision. Then it draws the render again, and the timeline shows
  **Render lost from the content store**.
- **Shared items.** Each map population that places a shared item uses the one render of the item
  renders as its authored definition, so two maps never draw or bind two definitions of one item. A
  map that shares an item starts after the item renders. Its own placements stay independent of the
  other maps. A shared render that the content store lost after the item renders never reaches a
  population: the run plans again and draws it. A population whose run ended **Blocked**, and was
  requested before the content store held a shared render it places, starts again.
- **Maps.** The preflight checks each stored map against the map integrity contract (see
  [Map integrity](procedural-engine.md#map-integrity)). A map whose live placements meet the
  composition, pass every check and have every render is **reused**: the map step checks the live map
  again and names the revision it validated. It makes no population and no draft. A map that lacks a
  placement or a render, or fails one check (an unassigned placement, an invalid overlap, a footprint
  past the grid, a grid under 64 × 64 cells, a missing portal), gets its population, frozen on the
  composition, the defaults and the drafts of the approved revision, and its automatic run. An open
  population of the map with the same composition and defaults, based on the live revision of the
  map, is reused. An outdated one the run made is cancelled, and its drafts stay; when its own run
  holds, the run stops it first. In
  the population, an entity that no default matches gets a draft default from the type default of the
  content baseline, and the run reconciles what the map holds before it adds anything: it reuses and
  rebinds placements, repairs invalid overlaps and grows the grid where the composition does not fit.
- **Map outcome.** A population run is current when it ended on what the population holds now, under
  the placement rules of today. A current run that ended **Ready** completes the map. A current run
  that ended **Blocked** holds the step with its own blockers: **Composition incomplete** or
  **Placement invalid** is never done. A run that a later change or older rules outdated starts
  again. A paused or waiting run holds the step for a moderator. The step records what the population
  reconciled, and the foundation or the other sagas that own the map too.
- **Map result.** Each map step ends in one state, with the resource that holds it:

  | Result                          | Meaning                                                                | Inspect                     |
  | ------------------------------- | ---------------------------------------------------------------------- | --------------------------- |
  | **Ready — no changes required** | The live map passes every check at the revision the step names         | The live map                |
  | **Ready — draft available**     | A current population run ended ready on its draft                      | The draft of the population |
  | **Needs human decision**        | The population run is paused or waits for a moderator                  | The population              |
  | **Blocked**                     | The population run ended blocked, or the map cannot have a population  | The population              |
  | **Outdated**                    | A reused live map fails a check after the plan: stop and start the run | —                           |
  | **Failed**                      | The population run the step started failed                             | The population              |

  **Inspect** opens the Procedural Engine on the target the server records: the map step of the
  population draft, or the live map with its revision and preview. A step with no target says so.

- **Providers.** Once every map is populated, the synchronization of the saga previews the provider of
  each quest and action on the final placements, over the documents of the revision, and writes
  nothing. A link takes the cell its document keeps, else its one provider cell, else the first of
  several as a **recommendation** the final review can change. Each action takes the default dialogue
  of its provider and the talk of each quest that provider gives. A link that another saga holds with
  another provider waits for a moderator; a provider no population places blocks the run.
- **Procedural readiness.** **Ready** only when every current population ended ready, every render has a
  valid candidate and every quest and action has a provider. This readiness measures the work of the
  Procedural Engine alone: it never stands for the candidate.
- **Candidate readiness.** One check of every gate of the revision with what the run made, on the same
  report the final review shows: the gameplay graph, each render, map, provider, dialogue and runtime
  contract. A blocking row of any gate holds the step for a moderator, with each finding and the view
  that resolves it; resume after the fix and the check runs again. A warning, such as a primitive
  fallback, and a pending publication never block it. The step records a snapshot of the exact inputs it checked: the
  revision and its digest, the run, each map result and the cid each item renders with. The final
  review opens only on a ready candidate.

A new revision, or a new approval, ends the procedural run: what the Procedural Engine made stays
there, and the next run reuses what still fits.

## World topology

A saga changes maps, and maps belong to worlds; worlds belong to universes. The world topology is the
layer between them, and it has two levels, each with its owner:

| Level            | Holds                                                          | Owner           |
| ---------------- | -------------------------------------------------------------- | --------------- |
| World (instance) | Its maps, the portal edges between them, layout cells, spawn   | Instance Studio |
| Universe         | Its worlds, their layout cells, the links players travel along | Universe Studio |

Three coordinate spaces stay apart. A placement cell is a position inside one map. A map layout cell
is the place of a map in the graph of its world. A member cell is the place of a world in the graph of
its universe. A layout cell never moves a portal or an entity, and two nodes side by side are not
connected: only a portal or a link connects.

The runtime reads a portal edge by its source endpoint: the game server drops an edge whose maps are
not in the world, or whose source cell holds no portal entity, and binds one target to one portal
entity. A portal mode (`inter-portal`, `intra-portal`) lands near a portal entity of the target map; a
random mode (`inter-random`, `intra-random`) lands anywhere on it. `inter-` modes lead to another map,
`intra-` modes to the same map. A new player spawns on the fixed cell of the spawn, else on a random
cell of a random map. A map belongs to one world at most. A world belongs to one universe at most; the
engine reads the universe for each account launch and each travel, and no game server reads it.

### The topology run

```text
preflight → each world of the scope → universes → topology candidate
```

The topology run reads the approved revision, the maps of its ready procedural run as they will be
published (each population draft, else the live map), the live worlds and universes, and the current
topology candidate. Its scope is the world of the saga, each world that owns a map of the saga, and
each world the candidate holds. It reconciles three inputs: the live documents, the candidate with
every automatic and manual change of the workflow, and what the saga needs. Each document starts from
its candidate entry, else from its live document. A live document that moved after the candidate took
it makes the workflow stale: the run never merges it. The run then adds the least the saga needs,
the same way for the same inputs, so a database that holds an imported world takes only the missing
part of the saga:

- **Maps.** The world of the saga takes each map of the saga no other world holds; a map another world
  holds stays there. A membership is never removed on its own.
- **Spawn.** A world with no spawn spawns on the first map of the saga, on the free cell nearest its
  centre. A spawn that resolves stays.
- **Portals.** A portal the candidate added that the maps no longer resolve goes; every live portal
  stays. The Portal Connector (`cyberia-portal-connector.js`, the one the Instance Studio runs)
  connects the maps of the saga a player cannot reach from the spawn, seeded by the approved digest
  and the world, so the same maps give the same portals. A world with no portal takes the whole ring:
  each map leads to the next, and every other portal entity gets an edge by its subtype. Any other
  world keeps its portals and, for each map it misses, takes one exit of a map players reach, in this
  order: a free portal entity; else the entity of a portal no route needs (a portal within one map,
  or a second route between two maps); else the entity of a route, which the new maps continue to its
  old target. Within each kind, a map in the same region comes first, then a map in a connected region
  (the regions of the content), then the first in map order and the first cell; never because two maps
  sit side by side. The Portal Connector rings the missed maps from that exit. A repair is taken only
  when it reaches the map, keeps every route between two maps, and adds no runtime error. An edge
  lands on a portal entity of the next map, or anywhere on it when that map has none or the exit is
  random. An explicit subtype is kept: an `intra-` entity never starts a ring edge. When no exit
  works, the checks name the exact reason: no map players reach has a portal entity that leaves it,
  or every exit is a route the new map cannot continue.
- **Layout.** Every saved cell stays. A new node takes the first free cell of the default grid; the
  other nodes keep the cells the editor shows them on.
- **Universe.** A world belongs to one universe. The candidate names that target universe and why,
  and keeps it from run to run: the live universe that holds the world (it is reused as it is); else
  the universe a moderator chose in the Universe Studio; else the one universe the owners of its places
  share, linked both ways to each of them (a place is a declared relationship); else the universe of
  the world's own code, with one member and no link, so accounts launch it. A universe is never made
  because its code matches the world while another universe holds it: the world leaves every other
  universe of the candidate, and a new universe left with no member goes. Shared items or Object Layer
  definitions never link two worlds: a world loads a definition it does not warm by its CID. Owners of
  its places in several universes leave the world outside, and the checks warn.

Each change is an automatic decision of the candidate, shown as **Chosen automatically**; the one
approval of the candidate covers it.

The run writes the **topology candidate** of the workflow: the topology fields of each world and
universe of its scope, and the live revision each one starts from. No live world or universe changes.
A run that finds the candidate it would make writes nothing: a second run on the same inputs adds no
portal, cell or member, and stores its checks only when they changed. A new approval or procedural
run ends the topology run and makes the candidate stale; the next run reconciles that candidate
again. Before the topology approval, **Reset topology run** discards the candidate with every edit,
so the next run starts from the live worlds and universes. Once approved, the candidate changes only
through a reset of the workflow.
Every step of the run is required: **Continue without this step** never shows for it.

### The checks

The candidate is checked on the live state each time it is read, approved or published:

| Level   | Means                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Error   | A rule the runtime or the registry breaks: a map of the saga no player reaches, a portal outside the world or off a portal entity, a mode against its maps, a target off a portal entity, a source with two edges, a spawn off the world, a layout cell two nodes share, a map with two owners, a world in two universes, a world moved out of the live universe that holds it, a universe of two wallets |
| Warning | A portal entity that leads nowhere, a map no saga needs that no player reaches, a member of a universe of several worlds that no link reaches, a spawn in an obstacle, a defect the live documents hold already, a removed map, member or link, a change of a world the saga does not author, a world in no universe                                                                                      |

A universe of one world needs no link: a direct launch enters a world, and a link is only the travel
between two members. A portal entity that leads nowhere is a warning: only a required map the spawn
does not reach through the portals the runtime resolves blocks. That error names its repair (the
World Topology Auto Run connects it) or the constraint that stops it. The candidate is **Ready for
approval** with no error. It stores its checks at each write and each read, so the run card, the
review and the workflow agree: the workflow shows **World topology review** as **Awaiting approval**
on a ready candidate and **Needs attention** on a blocked one. A world in two universes names each
universe with its state (live, changed in the candidate, or new) and the action that resolves it.

### The topology review

The **World Topology** area holds two views: **World Topology Auto Run** and **World Topology Review**,
as the **Procedural** area holds its run and its review. **Open the topology review** on the run card
opens the review view; the address names the workflow and the view, so a refresh opens the same
review.

The review starts with one card: the status of the candidate, its revision and digest, a summary (the
world, its required maps, the spawn, the target universe and why, the live and candidate universe
memberships of the world, the portal changes, the required maps the spawn reaches, the count of
blockers and warnings, and the candidate revision and digest), the blockers with the Studio that edits
each one, and one primary action. A
blocked candidate keeps its review open: it shows the blocker and why the approval waits. Below
the card, each world and universe shows its graph before (live) and after (candidate), each change
by kind (maps, portals, layout, spawn; members, links, layout) and its reachability from the entry. A
layout move is never shown as a portal change. **Edit in the Instance Studio** and **Edit in the Universe Studio** open the
document in the Studio on the candidate: the Studio saves its topology fields to the candidate and
keeps every other field as it is; the live document changes only at the publication. A save names the
entry revision it read, writes the next candidate revision, checks it again and keeps every other
entry of the candidate; the server answers only once the candidate is stored. A save is no approval.
The portal connection of the Instance Studio keeps the portals of the form there and adds only what
the maps miss, the way the run does.
Back in the Saga Engine, the workflow is read again, so the review shows the saved candidate. A
universe save that holds the world names the universe a moderator chose; a save never moves the world
out of the live universe that holds it. **Approve World Topology** binds the exact candidate revision
and digest, and covers every change of the candidate. The digest covers the approved metadata
revision, the procedural run, the target universe and the live documents the candidate starts from.
The server checks the candidate and the live dependencies before it records the approval; it refuses
a stale revision or workflow, and a second approval of the same candidate writes nothing. The approved
candidate is read only: the Studios open it with no save. Once it holds, the primary action is
**Review final publication**.

A map of the saga in no world blocks the candidate: players could not reach it.

## The Final Review

The Final Review is one summary and one approval. One server read gives the summary and its details
together, so they never disagree.

The summary answers three questions:

1. **Is the candidate ready?** It is ready when no live dependency of the workflow changed, the
   candidate has no blocking finding on the snapshot the procedural approval binds, each map
   population passes the publication check of the Procedural Engine (no undecided item, no kept
   binding that moved), and the approved topology still holds on the live state. When it is not, the
   summary lists each blocking finding: the publication never finds a decision for the first time.
2. **What does the publication change?** The counts: blocking findings, warnings, affected maps,
   affected worlds, universe changes and external configuration changes. Then each part of the
   publication: saga content and shared dependencies; procedural maps, populations, item renders and
   catalog bindings; quest, action, provider and dialogue bindings; world and economy configuration;
   world topology and universe membership.
3. **What does the moderator do?** **Approve Final Review**.

A warning, such as a fallback render, is a quality note: it never blocks. The summary counts the
warnings, and a collapsed list shows each one.

The approval covers every change the summary shows. It names each map that the foundation or another
saga owns too and whose structure the publication changes, and asks no separate confirmation for it.
An unlisted world of the saga takes **List world for players**, an option: the publication never
lists a world on its own.

**View publication details** opens the rest: the readiness of each stage at its exact approval, each
map with its source, checks, reconciliation and structural changes, each quest and action with its
provider cell (a link with several cells takes a choice here), each item with its gameplay use and
render, the item catalog bindings, the publication impact, the provenance and the history.

**The item catalog bindings.** The catalog binds each item to one definition for the whole release.
The binding plan lists each item the release binds: the definition it runs now and the render
candidate it runs after, from an item generation, a fallback render or the artwork of a map
population. The impact digest covers the plan, so a binding that another moderator moves after the
approval makes the publication refuse to start. The publication binds
each item through the catalog with the definition it read as the expected one, so it never overwrites
a concurrent binding. The Metadata readiness comes from the
validation of the approved revision, never from an AI run.

**The approval.** The approval binds the approved revision, the procedural run and its readiness
snapshot, the topology candidate, the review digest (each saga document and world draft against the
database), the impact digest (everything the publication writes and reaches, without the live game
servers), the publication plan digest, the baseline of the workflow, and the choices: the provider
cells, the shared maps it covers and the listed world. The approved Final Review never changes: a
second approval with the same digests writes nothing, and any other is refused. The Completeness,
Relationships and Providers views stay in the Final Review area for diagnostics.

**The publication plan.** Before the first write, the publication has one immutable plan: each
operation with the domain that owns it, the resources it writes, the version each resource must be at,
and the digest of what it writes. The details show it. The approval binds its digest, and the
publication runs that plan unchanged: it never plans again after the approval.

**One state.** The Final Review shows one state: **Blocked**, **Ready for approval**, **Approved**,
**Approved · the publication applies it** or **Stale**. An approval never shows with a blocker. Before
the publication writes, a read that finds a blocker or another digest shows **Stale** with the reason
and the digest that moved, and makes the workflow stale: a reset starts again on the live state. After
the publication writes, its own writes never count against the approval: the review names no blocker,
and the publication shows what holds it.

**Writes that meet.** Each map population check reads the store before the saga import writes. The
Final Review and the preflight also check what each write leaves for the next one
(`publicationCollisions`): a stored default the import rewrites and a population edits, a conf scalar
the import and a population set to different values, a world the topology and a population both
change. These block before the first write. The references a population and the import add to one
conf never meet: each population merges its own over the conf stored then.

## The publication

The publication writes the approved Final Review to the live database this host serves. It is one
action: **Publish to Live Database**. A running game server is not necessary. The publication never
commits, builds, releases or exports content: the content lifecycle does that.

The preflight runs every check that writes nothing before the first write. It refuses a live
dependency that changed (the workflow is then stale: reset it), a store, an impact or a plan that
changed after the Final Review, a render that lost its approval, a map population that changed after
its review or that the Procedural Engine would refuse, a reused map whose placements changed, a
candidate whose readiness snapshot changed, and a topology that no longer holds. The publication then
writes, in dependency order, each operation through its owner:

1. The saga import writes the documents of the revision, its items, entity-type defaults, world
   drafts, saga record and world with its conf. It lists no map in the world: the topology does.
2. The Procedural Engine binds each approved render and each fallback render.
3. The Procedural Engine publishes each map population onto its stored map.
4. The synchronization of the saga writes the provider cells and dialogue links the approval holds.
5. Each world takes its approved maps, portals, layout and spawn, in one map registry transaction.
6. Each universe takes its approved members, cells and links.
7. The verification checks that the live worlds and universes hold the approved topology, and that
   each item a gameplay path draws resolves to a rendered definition.
8. The listed world joins the world list.
9. The saga becomes stable: the database publication ends here.

Every database operation is required. A step that holds shows its reason, and **Resume publication**
continues from it after the fix; a publication that ended after a write resumes the same way. No
control skips a step, so a partial write is never reported as published. Each operation is idempotent
and checks its resources just before it writes: a restart of the worker or a resume continues from the
last recorded step and writes nothing twice. A published revision publishes once: a reset of the
workflow publishes another one.

The publication tells its own writes from the writes of others. A resource at the version the plan
expects, or at the version an earlier operation of this publication wrote, is written. The saga import
may bind an item again; a map population that keeps the artwork of that item follows the new binding,
as its draft follows the map revision the import made. A resource at any other version is a change of
another writer: the operation stops as **Recovery required**, names the resource, the version the plan
expects and the version it found, and writes nothing over it. The written operations stay, and a
reset of the workflow starts again on the live state, reusing what the publication wrote. A world or
universe accepts the topology only at the revision the approval read, or at the revision this
publication's own saga import left it at.

A step that waits shows why: **Needs human decision** (no deterministic resolution exists),
**Recovery required** (a precondition no longer holds), or **Validation failed** (a resource breaks its
contract). A transient failure is a **Retryable failure**: the step tries again on its own.

No game server reloads during the database publication: each map population publishes with its
reload left to the end, so a game server never loads a half-published world.

The database publication has its own state:

| State         | Meaning                                                          |
| ------------- | ---------------------------------------------------------------- |
| `not-started` | No publication of the approved revision.                         |
| `preparing`   | The preflight reads the approval and what each operation writes. |
| `writing`     | An operation writes the database.                                |
| `verifying`   | The verification or the stable step runs.                        |
| `published`   | The saga is stable: every required operation is done.            |
| `failed`      | The preflight refused: nothing was written.                      |
| `recovering`  | An operation holds, or the run ended, after a write: resume it.  |

## The runtime after a publication

The runtime is apart from the database publication. A published saga stays published whatever its
game servers do, and a reload failure never rolls the database back.

**Request hot reload on currently active game servers** is optional. When the moderator selects it,
the publication adds one last step after the stable step: it asks each live game server of a changed
world to reload, and ends. It never waits for a process. A registry that does not answer ends the step
with a warning. After the publication, **Request hot reload** asks again.

Each world takes one runtime state from the registry, on each read
([the server registry](server-registry.md#reload-requests)):

| State              | Meaning                                                                    |
| ------------------ | -------------------------------------------------------------------------- |
| `awaiting-boot`    | No live process takes sessions: the next game server that starts loads it. |
| `not-requested`    | A live process runs an older world version, with no reload request.        |
| `reload-requested` | A process has a reload request with no outcome yet.                        |
| `reloaded`         | Each serving process reports the published world version.                  |
| `reload-failed`    | A process reports that its last reload failed.                             |
| `stale`            | Every process of the world stopped reporting.                              |

A process counts as reloaded only by its own report: the request id it ran and the world version it
runs. A request alone never counts. A draining process never counts as serving, and a request never
goes to it. The publication takes the most urgent state of its worlds. **Game servers** in the
runtime details shows each endpoint and each process.

## The saga draft context of the editors

An editor that a review link opens works on the staged draft of the workflow, never on the live
document. The server checks the moderator and the draft on each read and each write.

| Resource                                        | Staged in                        | Editor                       |
| ----------------------------------------------- | -------------------------------- | ---------------------------- |
| A definition of the saga package                | The candidate revision           | Semantic package             |
| The grid and placements of a map the run drafts | The map population of the run    | Map Engine (`?saga=`)        |
| The items and renders of a map population       | The map population of the run    | Procedural Engine            |
| A world or universe of the topology             | The topology candidate           | Instance or Universe Studio  |
| An economy, market or world conf                | The world drafts of the revision | World drafts, Repair with AI |

The Map Engine opens a map the saga drafts even when no live map exists. A save names the draft
revision it read and stays in the workflow: run the Procedural Auto Run again, which checks it. Once
the procedural review is approved, or the workflow is stale, the draft is read only: the banner says
why, and a save is refused. The audio is not part of a draft: the Map Engine locks it there. A banner names the saga and the map, and **Back without saving**
returns to the view the editor came from.

A live document the saga does not change has no draft. Its link shows the editor disabled, with the
reason. Open that editor from the Studio menu: there it edits the live document, as before. A draft
that the server cannot read is an error: an editor never falls back to the live document.

## Runs are durable

A worker advances each run one operation at a time under a lease, and records each step and its
events before it lets the lease go. A moderator pauses, resumes or stops a run at any time; a paused,
waiting or ended run resets. A pause applies at a safe boundary: the running LLM request ends first,
then nothing more runs and no revision is made. A stop cancels the generation of the run at once, and
no answer of the stopped work is stored. The view reads a run every 2.5 s only while it works; it
stops reading once the run is paused, waits for a moderator or ends, and it never paints an older read
over the answer to a moderator request. A branch that waits for a moderator leaves the independent branches
running; the run asks for the moderator once nothing else can run. A revision saved during a metadata
run makes it plan again from that revision, and a package the run makes never buries it.

## Content in the engine images

The engine images carry `cyberia-content` at the revision the deployment lock pins: its artifact, its
sources and their runtime dependencies, without git history. A pod generates, migrates and checks
sagas with the same CLI as a development host, and its workflows live in MongoDB.
`ANTHROPIC_API_KEY`, a key of the Anthropic Console, reaches the engine through the app secret of the
deployment; the engine passes it to the content CLI through the environment, never in an argument, an
event or a log. Rotate it in the secret: the next step reads the new key.

## State boundaries

| State                 | Means                                                   | Changes                        |
| --------------------- | ------------------------------------------------------- | ------------------------------ |
| Editor content        | Unsaved edits in the browser                            | Nothing on the server          |
| Workflow              | One per moderator and saga: context, revisions, history | Nothing outside the workflow   |
| Run                   | Its plan, steps, events and summary                     | Only through each domain       |
| Candidate             | A generated or edited package                           | Nothing until it is published  |
| Approval              | The exact revision a moderator accepted as metadata     | Opens the procedural run       |
| Topology candidate    | The topology fields of each world and universe to write | Nothing until it is published  |
| Topology approval     | The exact topology candidate a moderator accepted       | Opens the Final Review         |
| Final Review approval | The candidate, topology and impact a moderator accepted | Opens the publication          |
| Runtime generation    | The world version each changed world runs after it      | Each game server, on request   |
| Draft                 | A map, an item definition or a default to store         | Only the Procedural Engine     |
| Fallback render       | The minimum render of an item nothing else draws        | Bound only by the publication  |
| Content source        | The file in `cyberia-content`                           | The source of the next build   |
| Item candidate        | A revision under review in the Procedural Engine        | Never the active binding       |
| Approved item         | An exact CID a human approved                           | Not yet the binding            |
| Promoted item         | The active item-to-CID binding                          | The item the runtime runs      |
| Map population draft  | Proposed items, defaults and placements                 | Never the live map             |
| Published population  | The map, items and defaults its publication committed   | The runtime content of the map |
| Content release       | An immutable artifact, imported and promoted            | The content production serves  |

The Saga Engine publishes only on a moderator's request, through the operation of each owner, to
the database the host serves. It never commits, builds an artifact, releases content or deploys: the
content lifecycle carries published content to the content source and the releases.
