# Complete a saga with Auto Run

Take a saga, even an empty one, from its metadata to the database this host serves and to every game
server that runs it: a validation, two Auto Runs, two approvals, a final review and the publication.
Each run starts only when you start it. The model is in [Saga Engine](../explanation/saga-engine.md#the-seven-phases);
the run records are in [the reference](../reference/saga-engine.md#runs).

## Before you start

- Your role is moderator or admin.
- The host has the `cyberia-content` sources. An engine image carries them.
- Only the optional AI run needs an `ANTHROPIC_API_KEY` in the environment of the host: a key of the
  Anthropic Console.
- The host mounts the Procedural Engine APIs, and its database is a replica set.

## Open the workflow

1. Open **Cyberia Studio**, then **Cyberia Saga Engine**.
2. In **Sagas**, click **Open workflow** on the card of the saga. You have one workflow per saga: a
   second click opens the same one. For a new saga, use **New saga**: its code and name, then
   **Generate Saga** (an optional premise and narrative options), **Start manually** or **Import JSON**
   ([Author a saga](author-a-saga.md#steps)).
3. The header shows the seven phases and the next action. Click a phase to open its tab.
4. In **Narrative and generation**, write the description: the short summary players read. The premise
   (the situation of the saga, its conflict and its stakes) shows there read-only: **Generate Saga**
   takes it. The AI reads both; a manual package needs neither.

## Validate the metadata

1. Write, paste or upload the package in **Semantic package**. **Save draft** makes it the newest
   revision.
2. Click **Validate** (or **Save and validate** while the editor holds unsaved changes), or
   **Validate revision N** in **Metadata review**. The validation calls no LLM and changes no package:
   the content rules against the foundation, every other saga and the runtime contract, every metadata
   gate of the completeness report, and the identity of each item the procedural run needs. When the
   only blockers are items the foundation or another saga defines but this host does not bind, as after
   `cyberia content import --saga <code> --saga-engine-only` on an empty workspace, it binds each one to
   that definition, with no render, then validates again.
3. Read the result in **Metadata review** or beside the editor. Each finding links to its place in the
   package:
   - **Blocks**: a broken reference, a wrong item role, a hostile bot with no attack, a collect target
     no reachable source gives, a map that breaks the composition contract, a market or an economy
     that neither the world nor the foundation defines. Fix it in **Semantic package** or **World
     drafts**, then validate again. A market profile or an economy that the world lacks and the
     foundation defines needs no fix: the validation reads it from the foundation, and the publication
     writes it.
   - **Blocks** on an item with no identity: neither this host nor the content artifact defines it, or
     the catalog binds a missing definition. Correct the package, or the binding in the item catalog.
   - **Warning**: it never blocks, such as a definition no gameplay path uses, or a recommended
     capability such as a market. Keep it, or remove the definition with **Clean Package**.
4. Read **Procedural input** in **Metadata review**: it is ready when every item has an identity. It
   counts how the procedural run draws each render (existing render, item generation or primitive
   fallback), and it lists the items the validation bound.
5. A valid revision is approved. Click **Continue to Procedural**. **Download JSON** in **Semantic
   package** saves the approved package as `<saga-code>.json`: commit it to `cyberia-content` through
   its own workflow. A new revision makes the approval outdated: validate again.

## Clean the package

1. Save the editor of **Semantic package**. In **Metadata review**, click **Clean Package** in **Refine
   package**. It shows for each package that has definitions, calls no LLM and changes nothing.
2. Read the preview: the count of each usage, each definition it removes with the reason (unused and
   safe to remove, or an identical duplicate with its survivor), each definition it keeps that you
   should know about (named by a definition with no gameplay path, referenced outside the package, a
   possible duplicate, or kept because its external usage is unknown), each reference it changes, each
   unused dialogue with the definition it comes from, and the content check of the cleaned package. A
   definition that a catalog binding, a stored document, another saga or an instance snapshot names
   stays, with its dialogue. A package with nothing safe to remove reads **No safe removals found**
   and says why each definition the validation may report stays: a character a quest names stays
   until a map composes it or the quest names another one.
3. Click **Apply as revision N**. It shows only when the cleanup removes something. The cleaned package
   becomes the next revision and is validated at once. The earlier revision stays in the workflow.
   **Close** drops the preview.

## Generate or refine with AI

This is optional: a valid package needs no AI. **Metadata review** offers the operations the newest
revision allows: **Generate Saga** for an empty package, its one generation entry point; and **Refine
package** for any other package: **Add Content with AI**, **Rework with AI**, **Clean Package**, and
**Repair with AI** when a definition of the package clears one of its blocking findings or warnings. A finding another domain owns says so, with a button that opens its
editor: the target world's market and economy (World drafts, the Market or the Economy editor), the
foundation of cyberia-content, or the item catalog. A repair, an addition and a rework each give a proposal; it becomes a revision only
when you accept it. One operation runs at a time, and the other operations stay off until it ends.
Its card shows its name, the revision it reads, its status, its step, its newest event, how long it
runs, and the requests, tokens and estimated cost of its LLM calls. **Activity** lists every event with
the provider and the model that answered; a usage or a cost the API did not report reads "not
reported". The card updates by itself while the operation runs.

### Repair a package

1. Validate the newest revision. When a definition of the package or a world draft clears a blocking
   finding or a warning, such as an unused item, an action that names a market no source holds, or an
   economy that refuses a buyback item, click **Repair with AI**. It asks for no option. A world change
   is a draft of the economy, the market or the conf of the target world: the publication writes it
   through its owner.
2. The repair applies the schema migration and the safe composition repairs, then asks the LLM for the
   smallest correction of each finding. It may change the definitions linked to a finding and the maps
   of their biomes, for example to make an unused item the depleted state of a node a map composes. It
   keeps the name, the story and every other definition, and it removes nothing.
3. When the proposal is ready, its card lists the definitions the LLM changed and added, the changed
   JSON paths, the metadata gates on the proposal, and the findings of the revision it read that it
   resolves and keeps, with any new one. **Repaired** or **Partially repaired** says how many findings
   of its request it clears, and each finding the LLM could not correct shows with its reason. The
   findings below the card stay those of the current revision until you accept the proposal. A repair
   that changes nothing gives no proposal: the card reads **Repair · Changed nothing**, with each
   finding it could not correct, and the same repair does not run again until the package, the world
   or the foundation changes. A repair that changes paths and clears none reads **Repair · Failed**.
   Correct them in **Semantic package**, or give an instruction with **Rework with AI**.
4. Click **Accept Repair as revision N**: the proposal becomes the revision, and its validation and
   procedural input run at once. The review then shows the findings of the new revision: you need no
   Validate and no reload. **Open in Semantic package** shows it in the editor with its differences
   first; **Reject Proposal** drops it.

### Add content to a package

1. In **Metadata review**, click **Add to request** on each recommendation you want the addition to
   meet, such as the market, buyback and burn recommendations. The button reads **Remove from request**
   once it is in, and **Add Content with AI** shows how many the request holds.
2. Click **Add Content with AI**. The workspace opens in place of the review. Under **What would you
   like to add?**, describe the addition, for example a new map connected to the saga progression. A
   request needs a text, a recommendation, or both. **Remove** takes a recommendation out.
3. Click **Add content to revision N**. The addition asks for no narrative option: it keeps the name,
   the story, the factions, the naming and every definition of the saga, and it removes nothing.
4. Review its proposal as a repair. It also lists each conflict it found: an existing definition it
   kept, because the addition would change what it does. Click **Accept Additions as revision N**: the
   validation runs at once, and a recommendation disappears only when the new revision meets it.

### Rework a package

1. In **Metadata review**, click **Rework with AI**. The workspace opens in place of the review.
2. Write what to change, or leave it empty to bring the package in line with the rules. You can ask for
   a full redesign: the rework may change the name, the story and any definition, and keeps the saga
   code.
3. Set the **Narrative options of this rework** if you want them: lore and setting, tone and culture,
   factions and naming pools. Each one is optional, an empty one takes its default, and the next rework
   starts empty again. The generation records the options it ran with.
4. Click **Start rework**, or **Back to Metadata review** to leave without a request.
5. When the proposal is ready, review it as a repair: **Accept Rework**, open it in the editor, or
   reject it. A revision saved while the rework runs makes its proposal stale: it never replaces that
   revision.

### Generate an empty package

1. **New saga** starts the generation with **Generate Saga**. For an empty package, **Metadata review**
   shows the same entry point: the premise and, collapsed, **Narrative customization**: the lore
   source, the space context, the tone, the cultural exposure, the factions and the naming pools. Each
   one is optional: an empty one takes the default of the content source, and empty inputs let AI
   invent the saga. Click **Generate Saga**. The premise is saved to the narrative context; the options
   travel with the run only.
2. **Generation progress** shows below the review while the run works: its state, what the LLM
   composes now, and the timeline of each phase: the metadata audit, the schema migration, the
   composition repair, the generation and repair, the content rules and the metadata readiness. While
   the LLM answers, the badge reads **Waiting for response** with what the request composes, the time
   since it was sent and the last heartbeat of the worker. **Pause** and **Stop** control the run. The
   event history lists each request when it is sent and when it is answered. The generation step and
   the summary show the requests of the run, their tokens and their estimated cost. **Narrative and
   generation** lists the generation with the effective settings it ran with.
3. The run repairs each finding a definition of the package clears. A map whose biome
   has one floor or one portal takes it in a new revision, with no LLM call. A repair may add, change
   or remove definitions. Each change is a new revision; yours stay. The store does not change before
   the publication.
4. When the run needs you, the card **Needs human decision** says why, and **Inspect** opens what the
   step works on. For **Revision N fails a content rule**, fix it in **Semantic package**, save, then
   **Resume**.
5. When the run ends, compare its revision with the earlier ones in **Semantic package**
   (**Differences**), edit it if you need, then validate it. **Failed** means the LLM, the network or
   the host failed after its retries, such as a missing or refused key; a failed request never makes a
   revision. The run reports **No progress** instead of sending a request it sent before, and it stops
   at its LLM budget.
6. A run that leaves the package empty shows **Retry generation** in **Metadata review**, with the
   premise and the effective settings the run froze; a premise the generation invented shows in the
   premise field. Keep them to retry the same saga, or change them. When the server refuses a start,
   the saga stays with the inputs you entered and the reason: correct them and click **Generate Saga**
   again. A new request never creates a second workflow, and a start while a run holds answers that
   run. After **Reset workflow**, **Generate Saga** shows the premise of the saga and, until the page
   reloads, the options of its last generation.

## Review the world drafts

1. Open **World drafts**, or click **Review the world drafts** in the summary of the AI run. The tab shows
   the target world and the economy it runs before and after the publication.
2. Each draft shows what the publication does with it, its checks, the base it was made from, and its
   changes from the stored document. A warning names each other world or action that the change
   reaches.
3. Click **Edit** to change the document or the reason. The code stays the same. Click **Reject** to
   drop the draft: the publication then keeps the stored document as it is.
4. Each decision is a new revision, and the report checks it again. Approve the new revision.

## Run the procedural work

1. In **Procedural Auto Run**, click **Start Procedural Auto Run** and confirm. It works on the
   approved revision only, and it writes nothing players see:
   - the maps, items and entity-type defaults the database lacks reach the Procedural Engine as drafts;
   - each item no map places, and each item several maps place, gets one render with no LLM and no
     approval: its **existing artwork**, else a **Genesis Template** render of its type that the run
     approves, else a **fallback render** under the semantics of its definition: the frames of a live
     definition of its item type in a new palette and contour (**item-type reference mutation**),
     else one shape in one color (**primitive fallback**). Every map that places a shared item uses
     that one render;
   - it checks each stored map: a live map that holds its whole composition, every render, and passes
     every placement check is reused as it is, and its step reads **Ready — no changes required**
     with the live revision it validated;
   - it populates every other map through the Procedural Engine. An entity that no entity-type default
     matches gets a draft default in the worlds of its map. The population first reuses and rebinds
     what the map holds, repairs invalid overlaps, and grows the grid to at least 64 × 64 cells and
     where the composition does not fit; then it adds only what is still missing;
   - it proposes the provider cell of each quest and action on the final placements, with its
     dialogues.
2. The run holds only for a decision that is yours:
   - **Composition incomplete** or **Placement invalid** on a map population: the blocker names the
     cause. **Inspect** opens it. Finish it in the Procedural Engine, then **Resume**. A map step is
     required: **Continue without this step** stays off for it. A population that ended **Ready**
     never holds the run, and one that changed after its run starts again.
   - **Outdated** on a reused map: the live map failed a check after the plan, for example a
     placement with no item. Stop the run and start it again: its plan populates the map.
   - A quest or an action that another saga links to another provider: resolve it in **Providers and
     sync**, then **Resume**.
   - A provider that no map places: add it to the composition of a map of the saga, then run the
     metadata again.
   - An item with no identity, on a revision approved before the procedural input check: stop the
     run, then validate the revision again in **Metadata review**.
   - An item whose fallback render breaks its render contract: author it in the Object Layer
     Studio, then **Resume**.
   - A map blocked on **Revision … of …: the content store holds no definition for it** after a
     cleanup of the content store: click **Resume**. The run plans again, draws each lost shared
     render again, and starts again each map that ended blocked on it. **Reset procedural run** also
     works: the new run draws the lost renders before any map reads them.
   - The content artifact or the runtime contract changed after the approval: validate the revision
     again, then start the run.
   - **Candidate readiness** blocked: the last step checks every gate of the revision with what the
     run made, as the final review reads it. Each blocker names its cause, such as **Missing required
     world render — no active or valid candidate render** or **Render candidate exists but is not
     bound to this item/revision**, and opens the view that resolves it. Fix each one, then
     **Resume**: the check runs again. A primitive fallback and a pending publication never block it.
3. The run ends **Ready** only when every current population ended ready, every render has a valid
   candidate, every quest and action has a provider, and the candidate readiness passes.
   **Procedural readiness** measures the work of the Procedural Engine alone. Click **Open the
   procedural review**.

## Review the procedural candidate

1. **Procedural review** shows the candidate as the game server will run it: each map with its result,
   each render with its state, and each entity the maps compose with the entity default the runtime
   picks for it. Its table lists each item the entity carries, the lists that name it (live, dead,
   drop, inventory), whether it wears or only carries it at spawn, its drop chance and its render.
2. Check each hostile bot. A red card says why it cannot fight: it wears no weapon, or no item it
   wears triggers an attack skill. Click **Open in the package** or **Open in the Entity Engine** to
   fix it; the approved package is read only, so a package change needs a reset of the workflow.
3. Check the dead and drop items of each resource and bot: each one the player sees needs its
   render. Check **Map audio**: a map of the saga with no audio of its own takes the default audio
   when the saga publishes; give it its own in the Map Engine to replace it.
4. Click **Approve the procedural candidate**. The approval checks the candidate and the live
   dependencies again and binds this run and its readiness snapshot. A map draft you edited in the Map
   Engine after the run shows as edited and refuses the approval: start the Procedural Auto Run again.
   It keeps your edit, checks it, and gives the candidate a new snapshot to approve. Once approved, the
   procedural candidate is read only.

## Run the world topology

1. Open **World Topology**, then **World Topology Auto Run**, and click **Start World Topology Auto Run**, then confirm. It works on the
   approved procedural candidate of the approved revision and writes only the topology candidate. It
   starts from the live worlds and universes with every edit the candidate holds, so a database that
   holds an imported world keeps that world and its universe and takes only what the saga adds:
   - the world of the saga takes each map of the saga no other world holds; a new world spawns on the
     first map, on the free cell nearest its centre;
   - a new world takes the whole Portal Connector ring. A live world keeps its portals and reaches each
     map players miss from the spawn through one exit of a reached map: a free portal entity, else a
     portal no route needs (a portal within one map, or a second route), else a route the new map
     continues. The Portal Connector rings the new map from there. The same inputs give the same
     portals, and no repair cuts a route between two maps;
   - each new map or world takes the first free layout cell; every saved cell, portal and link stays;
   - the world stays in the live universe that holds it. A world in no universe joins the universe you
     chose in the Universe Studio, else the one universe the owners of its places share, linked to each
     of them, else a universe of its own code with no link: players launch it directly. The candidate
     keeps that universe from run to run, and the world belongs to it alone.
2. The run ends **Ready** for one approval, or **Blocked** on an error that names its exact reason.
   It never waits for you, and you skip none of its steps. Click **Open the topology review**: the
   **World Topology Review** view opens on the candidate of this workflow, also when it is blocked.
   Its address names the workflow and the view, so a refresh or a link opens the same review. Run it
   again whenever you want before the approval: it keeps your edits and writes nothing when the
   candidate already holds what the saga needs.

## Review the world topology

1. The **World Topology Review** card shows the status of the candidate, its revision and digest, and
   a summary: the world, its required maps, the spawn, the target universe and why, the live and
   candidate universe memberships of the world, the portal changes, the required maps the spawn
   reaches, and the count of blockers and warnings. A world in two universes shows each universe with
   its state and what to do. Below it, the review shows
   what the run chose automatically, and each world and universe with its graph before (live) and after (candidate): its maps or worlds,
   portals or links (green added, dashed red removed, dashed amber redirected, thick
   red invalid; each edge names its change too), its layout cells and its spawn. Under each graph, the
   changes are listed by kind, and **Reachability** names the maps players reach from the spawn.
2. Editing is optional. To change a document, click **Edit in the Instance Studio** or **Edit in the
   Universe Studio**. The
   Studio opens on the candidate: its banner reads **Saga topology review**. Change the maps, portals,
   layout or spawn of a world, or the members, cells and links of a universe, then click **Save to
   topology candidate**: the save writes the next candidate revision and checks it again, and the
   Studio returns to the review, which shows the saved candidate. Save as many documents as you need:
   a save is no approval. The name, description, tags, status, thumbnail and conf stay as they are;
   edit them after the publication. To put a world that belongs to no universe in another universe,
   add it to that universe in the Universe Studio: the candidate names it as your choice, and the next
   run takes the world out of every other universe of the candidate. A world that a live universe
   holds stays there.
3. Click **Approve World Topology** once the review reads **Ready for approval**. While it waits, the
   text under the button says why: a blocker or a stale candidate. The one approval covers every
   change of the candidate, the warnings included. The approved candidate is read only: to change it,
   reset the workflow. A refusal of the server shows in the card with its reason. A second click
   approves nothing twice.
4. Click **Review final publication**: the Final Review opens.

## Approve the Final Review

1. Open **Final Review**. The summary shows **Ready for approval**, or **Blocked** with each blocking
   finding listed under **Blocking findings**.
2. Read the counts: blocking findings, warnings, affected maps, affected worlds, universe changes and
   external configuration changes. Read the five parts the publication includes. A warning, such as
   a fallback render, is a quality note: expand the warnings to read each one if you want.
3. Read the maps the summary names: the publication changes the structure of each one, and the
   foundation or another saga owns it too. The approval covers them. Tick **List world for players**
   when players must launch the world of the saga from the world list. The publication never lists a
   world on its own.
4. Optional: open **View publication details** to check the stage readiness, the maps, the provider
   cells, the items, the item catalog bindings, the publication impact and the history. A link with several provider cells shows a
   choice there, with the recommended cell first. The procedural candidate is approved already: its
   map drafts open read only (see [Edit a draft from a review](#edit-a-draft-from-a-review)).
5. Click **Approve Final Review**. The approval binds what the review showed. The Saga Engine opens
   **Publication**.

The approved Final Review never changes. If live content the workflow depends on changes after it,
the workflow is stale and the publication refuses to start: reset the workflow
([Recover a stale workflow](#recover-a-stale-workflow)).

## Publish to the live database

1. In **Publication**, read **Publish revision N to the live database**. No game server needs to run.
2. Optional: tick **Request hot reload on currently active game servers**. The reload request comes
   after the database publication and never holds it.
3. Click **Publish to Live Database**. The card shows the operation that runs and how many are done.
4. Read the two results:
   - **Database publication**: **Published** once the saga is stable. **Needs recovery** when an
     operation holds after a write: fix the cause it names, then click **Resume publication**. It
     continues from that operation; no operation is skipped. A held map population shows **Open in
     the Procedural Engine**. **Failed** means the preflight refused
     and nothing was written: fix what it names, such as a render approval in the Procedural Engine,
     then publish again. A refusal that names a reset needs a reset of the workflow.
   - **Runtime**: **Waiting for game server boot** when no game server runs the world: the next
     cyberia-server that starts loads the published revision. **Reload requested** while a game server
     has not confirmed its request. **Server running the published revision** once each serving game
     server reports the published world version. **Reload failed** keeps the database as published:
     click **Request hot reload** to ask again, or restart the game server.
5. Optional: open **Game servers** in the runtime to see each world, endpoint and process, and
   **Publication details** to see each operation and its events.

A world takes new sessions only through a ready process on the published version. Before you call it
playable, launch it, enter a session, move and interact once.

## Edit a draft from a review

A link in a review opens the editor of the staged draft of the workflow, never the live document:

- A saga definition opens in **Semantic package**: a save makes a new revision.
- A map the run drafts opens in the Map Engine with the banner **Saga Draft — saga name · map code**.
  It opens even when no live map exists. **Save** stores the grid and the placements in the workflow
  draft; the live map does not change. Then run the Procedural Auto Run again and approve the
  procedural review. Once the procedural review is approved, the banner reads **Read only** and a save
  is refused. The audio is locked there: edit it once the map is published. **Back without saving**
  returns to the procedural review.
- A world or universe opens in its Studio on the topology candidate.
- A live document the saga does not change shows its editor disabled, with the reason. Open that editor
  from the Studio menu to edit the live document.

The content lifecycle carries published content to the content source and the releases
([Run a content lifecycle](run-a-content-lifecycle.md)). The Saga Engine never commits, builds or
releases content.

## Control a run

These controls apply to the saga generation, the procedural run and the topology run. The toolbar
shows only the controls that apply to the run now. **Metadata review** starts the saga generation: its
panel has no start of its own. The publication has only **Publish to Live Database** and
**Resume publication**: every database operation is required.

- **Pause** stops at a safe boundary: the running LLM request ends first, then nothing more runs. The
  badge reads **Pausing** until then. **Resume** continues from the last recorded step; a revision you
  saved during a metadata run makes it plan again from it.
- **Continue without this step** skips the step that waits for you. Its findings stay in the summary,
  and the run cannot end ready without it. A required step cannot be skipped: every step of the
  topology run is required.
- **Stop** ends the run and stops its LLM request at once; an answer that arrives later is discarded.
  The badge reads **Stopping**, then **Stopped**. Every revision stays, and what the Procedural Engine
  made stays there.
- **Reset saga generation**, **Reset procedural run** and **Reset topology run** in the header remove a
  run that does not work, while its stage is not approved. A reset of the topology run discards the
  topology candidate with your edits, so the next run starts from the live worlds and universes.
  The confirmation lists what the reset does first: the generation it stops, each map population it
  supersedes (an open population the run made: its run stops, it is cancelled, its drafts stay),
  each one that stays (yours, published or publishing) and the topology candidate it discards. A
  second reset does nothing, and the next run starts from the live maps.
- **Remove workflow** removes the workflow; every map, item, render, quest, action, dialogue, skill,
  map population and published record stays.

## Recover a stale workflow

An approved stage never changes. A workflow becomes **Stale** when live content it depends on changes
after its Procedural Auto Run started: a world of the saga moves to another revision, a map of the saga
changes its grid or placements, a universe now holds its world (or no longer does), an economy or market it drafts changes, or the content artifact
changes. A change to any other document leaves the workflow as it is.

1. The header shows **Stale: live content changed**, with each change and its expected and current
   version. Each started phase reads **Stale**. No run, approval or publication continues, and the
   approved stages stay readable.
2. Click **Reset Workflow**, then confirm. The workflow starts again at revision 1. Each open map
   population its procedural run made is superseded, and its drafts stay as history. Live content
   stays as it is.
3. Run the workflow again from Metadata. The new workflow reads the current live state: a world that a
   live universe holds now stays in that universe, and no second universe is made for it.

To change an approved stage on purpose, reset the workflow the same way.
