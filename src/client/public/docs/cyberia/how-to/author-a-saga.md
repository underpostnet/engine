# Author a saga

Start from a narrative idea, generate a saga, review its package, resolve what it still needs and
publish it to the database this host serves. The model is in [Saga Engine](../explanation/saga-engine.md); the routes and
records are in [the reference](../reference/saga-engine.md).

## Before you start

- Your role is moderator or admin.
- The host has the `cyberia-content` sources: `./cyberia-content`, or the path `CYBERIA_CONTENT_ROOT`
  names, with its `src/` and its `node_modules`. A host with a packed artifact only shows the report
  of a stored saga.
- `ANTHROPIC_API_KEY`, a key of the Anthropic Console, is in the environment of the server.

## Steps

1. Open **Cyberia Studio**, then **Cyberia Saga Engine**.
2. **Sagas** lists every saga of the host once: each card shows its seed in the content source, its
   build, its import, its world and your workflow, each apart. Its main action opens your workflow
   (**Open workflow**) or creates it (**Create from seed**, **Create workflow**); the workflow opens on
   Metadata. **Report** shows a built saga without a workflow. To start a new saga, use **New saga**.
   Enter the **Code** and the **Name**: the code names the saga for good. The form checks the code as
   you type: a code the content source holds a seed of shows **Create from seed**, a saga this host
   holds shows **Open its workflow**, and your own workflow on the code shows **Open your workflow**.
   Then choose how to start:
   - **Generate with AI** (the default): an optional **Premise** and, collapsed, **Narrative
     customization**. Click **Generate Saga**: it creates the saga and starts its generation in one
     action, and opens its progress on Metadata. Leave the premise and the options empty to let AI
     invent the saga. When the server refuses the start, the saga stays with the premise and the
     options you entered: start it again from **Metadata review**.
   - **Start manually**: **Create empty package** creates the saga with an empty package to write by
     hand. While it stays empty, **Metadata review** also offers **Generate Saga**.
   - **Import JSON**: upload or paste a saga package. The card reads its code, name and
     definitions; it asks for a code only when the package names none. **Import JSON** creates the
     saga: it keeps the package as you gave it as the first revision, and validates it with no LLM.
     When your workflow of that saga holds another package, nothing changes: **Open the existing
     workflow**, or change `saga.code` in the JSON. Text that does not parse stays in the card: fix it,
     or enter a code and click **Rework the text with AI**.

   `cyberia content import --saga <code> --saga-engine` or `--saga-engine-only` creates the same
   workflow from the CLI ([CLI reference](../reference/cyberia-cli.md#import-a-saga)). A saga that
   `cyberia-content.config.js` names in `ignoreSagas` has no card and no workflow: remove it from the
   list to work on it.

3. In **Narrative and generation**, set the context the AI reads: the description (the summary players
   read), the definitions to reuse and the related sagas whose definitions it may use. The premise (the
   situation, conflict and stakes a generation builds from) shows read-only: it changes in **Generate
   Saga** while the package is empty. The list below shows each generation with the effective
   narrative settings it ran with. The generation runs in the background, also with the
   page closed. Its activity shows its status, its step, its newest event and the usage and cost of its
   LLM requests; **Activity** lists each event with its log. **Cancel** stops it; **Resume** runs a
   failed or cancelled generation again from the first step it did not finish.
4. In **Semantic package**, review the candidate in the JSON editor. The chip at the start of the bar
   names the saga and the revision the editor shows. The definitions list groups them by kind with what
   each one names; click a name to show it. **Compare** lists the changes against another revision, the
   generated one by default. **Save draft** keeps your edits as a new revision. When a revision cannot
   be read, an error shows above the editor: click **Try again**.
5. Click **Validate** (**Save and validate** saves your edits first). The validation calls no LLM. Each
   finding opens at its JSON path: a blocking one stops the saga, a warning does not. Correct the
   package and validate again until it passes. A valid revision is approved
   ([Complete a saga with Auto Run](complete-a-saga-with-auto-run.md#validate-the-metadata)). AI is
   optional: in **Metadata review**, **Generate Saga** composes an empty package with its premise and
   narrative options. A package with definitions shows **Refine package**: **Repair with AI**
   corrects the findings with the smallest change, **Add Content with AI** extends the saga as you ask
   and meets the recommendations you add to its request, and **Rework with AI** redesigns the package
   as you ask, with the narrative options of that rework. Each gives a proposal: accept it as the next
   revision, validated at once, open it in the editor, or reject it
   ([Generate or refine with AI](complete-a-saga-with-auto-run.md#generate-or-refine-with-ai)).
6. **Download JSON** saves the approved package as a file. Click **Continue to Procedural** in
   **Metadata review**.
7. In **Procedural Auto Run**, run the procedural work of the approved revision.
8. In **Completeness**, read the report. Work through the blocking rows; each one opens the editor
   that owns it:
   - a missing render opens the map population or the item generation job of the Procedural Engine,
     or starts one for the exact item id;
   - a missing placement opens or starts the map population of the map;
   - a quest, an action or a dialogue opens in the Action Engine;
   - a market or an item policy opens in the market or the economy editor;
   - a map in no world opens the Instance Studio.

   Leave a row out on purpose with **Exclude…** and a reason.

   **Relationships** shows the narrative graph and the content and world graph of the saga. Select a
   node to see what it leads to and comes from, and open its editor. **Table** lists the same
   relationships.

   A pending row is a difference between the candidate and the database: the publication writes it.

9. In **Final review**, read the result, then **Publish** it to the database this host serves. After
   the publication, choose each provider that several entities could be in **Providers and sync**,
   and click **Synchronize** ([Synchronize a saga](synchronize-a-saga.md)). The content lifecycle takes
   published content to the content source and to production
   ([Run a content lifecycle](run-a-content-lifecycle.md)); the Saga Engine never does.

## Shared content

To play on a map of another saga, name it in `places` of the package (`"places": ["map.<code>"]`),
then validate and save it. The saga gains the map as a place; the other saga stays its owner, and no
world takes the map until the Instance Studio adds it.

The report shows the sagas and the worlds that share each map, item, quest, action and dialogue. A
change to a shared map or item reaches each of them: read the row before you change it in the
Procedural Engine or the Map Studio. Never duplicate a shared item or map to make a saga look
complete.
