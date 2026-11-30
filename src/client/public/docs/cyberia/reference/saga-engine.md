# Saga Engine reference

The API, the records, the generation settings, the runs, the report and the contract coverage of the
Saga Engine. The model is in [Saga Engine](../explanation/saga-engine.md).

## API

The base is `/api/v1/<api>`. Every route of `cyberia-saga-workflow` needs a moderator, and every
route of a workflow answers its own moderator only: a workflow of another moderator answers 404. A
saga that `cyberia-content.config.js` names in `ignoreSagas` answers 409 on every route: its seed, its
creation and each operation of its workflow. `POST /` with no `package` refuses with 409 a code the
content source holds a seed of: create it from that seed (`GET /seed/:code`, then `POST /` with the
package). No route but `POST /` creates a workflow.

| Method and path                         | API                     | Does                                                                                                                       |
| --------------------------------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `GET /`                                 | `cyberia-saga-workflow` | Lists the persisted workflows of the moderator, newest change first, without those of an ignored saga. Paginated.          |
| `GET /options`                          | `cyberia-saga-workflow` | The generation options of the content source. See [Generation settings](#generation-settings).                             |
| `POST /`                                | `cyberia-saga-workflow` | Opens the workflow of the moderator on `{ sagaCode }`, or creates it with `{ package }` or a blank saga `{ context }`.     |
| `GET /seed/:code`                       | `cyberia-saga-workflow` | The seed the content source holds for a saga, to create the saga from. Creates nothing. 404 without one.                   |
| `GET /:id`                              | `cyberia-saga-workflow` | Checks the live dependencies, then reads a workflow: phases, next action, stale state, locks, candidates, runs.            |
| `DELETE /:id`                           | `cyberia-saga-workflow` | Removes the workflow record; every resource of another domain stays. 409 while it works or its publication is pending.     |
| `POST /:id/reset`                       | `cyberia-saga-workflow` | Supersedes its open map populations, then starts it again at revision 1. 409 while it works or its publication is pending. |
| `PUT /:id/context`                      | `cyberia-saga-workflow` | Sets fields of the narrative context. 400 for a value no option takes, or another saga code.                               |
| `POST /:id/generations`                 | `cyberia-saga-workflow` | Queues a rework `{ rework, narrative? }`, a repair `{ repair: true }` or an addition `{ addition }`. 409 while one runs.   |
| `GET /:id/generations/:attempt/review`  | `cyberia-saga-workflow` | The changes and the metadata gates of a proposal, with no LLM. 409 for no proposal.                                        |
| `POST /:id/generations/:attempt/accept` | `cyberia-saga-workflow` | The proposal becomes the next revision, validated at once. 409 for no proposal, or a newer revision.                       |
| `POST /:id/generations/:attempt/reject` | `cyberia-saga-workflow` | No revision takes the proposal.                                                                                            |
| `GET /:id/generations/:attempt`         | `cyberia-saga-workflow` | Reads a generation with its frozen request and its stage results.                                                          |
| `POST /:id/generations/:attempt/cancel` | `cyberia-saga-workflow` | Cancels a generation that waits, or stops the one that runs.                                                               |
| `POST /:id/generations/:attempt/retry`  | `cyberia-saga-workflow` | Resumes a failed or cancelled generation. 409 for a refused request, an invalid or a stale package.                        |
| `GET /:id/candidates/:revision`         | `cyberia-saga-workflow` | Reads a candidate with its package and its world drafts.                                                                   |
| `POST /:id/candidates`                  | `cyberia-saga-workflow` | Saves `{ package, drafts?, parent }` as the next revision; without `drafts` it keeps the parent's.                         |
| `POST /:id/diff`                        | `cyberia-saga-workflow` | Lists the changes of `{ package }` from the candidate `{ revision }`.                                                      |
| `POST /:id/validate`                    | `cyberia-saga-workflow` | Validates the newest `{ revision }` with no LLM; a valid one becomes approved. See [Validation](#validation).              |
| `GET /:id/cleanup`                      | `cyberia-saga-workflow` | The cleanup preview of the newest revision, with no LLM; changes nothing. See [Cleanup](#cleanup).                         |
| `POST /:id/cleanup`                     | `cyberia-saga-workflow` | Saves the previewed cleanup `{ revision, proposal }` as the next revision, then validates it.                              |
| `PUT /:id/exclusions`                   | `cyberia-saga-workflow` | Leaves the report row `{ key }` out with a `{ reason }`; an empty reason takes it back.                                    |
| `GET /:id/report?revision=`             | `cyberia-saga-workflow` | The completeness report of a candidate, the newest by default.                                                             |
| `GET /:id/procedural-review`            | `cyberia-saga-workflow` | The procedural candidate of the approved revision. See [Procedural review](#procedural-review).                            |
| `POST /:id/procedural/approve`          | `cyberia-saga-workflow` | Approves the procedural candidate `{ runId, snapshot }` once its readiness gives that snapshot again and no draft moved.   |
| `GET /:id/topology`                     | `cyberia-saga-workflow` | The topology candidate, checked on the live state. See [Topology candidate](#topology-candidate).                          |
| `POST /:id/topology/approve`            | `cyberia-saga-workflow` | Approves the candidate `{ revision, digest }` once its checks hold. Idempotent.                                            |
| `GET /:id/topology/:kind/:code`         | `cyberia-saga-workflow` | A world (`instances`) or universe (`universes`) of the candidate, as a Studio edits it.                                    |
| `PUT /:id/topology/:kind/:code`         | `cyberia-saga-workflow` | Saves `{ document, revision }` of a document into the candidate. Never the live document.                                  |
| `POST /:id/topology/portals`            | `cyberia-saga-workflow` | What `{ mapCodes, portals, playerSpawn }` connect on the maps of the candidate.                                            |
| `POST /:id/topology/portal-connect`     | `cyberia-saga-workflow` | `{ mapCodes, portals, playerSpawn }` with each map the spawn misses connected as the proposal connects it.                 |
| `GET /:id/topology/world-preview/:code` | `cyberia-saga-workflow` | The preview of a world of the candidate at `?revision=` (PNG).                                                             |
| `GET /:id/final-review`                 | `cyberia-saga-workflow` | The Final Review: summary, digests, approval, report and impact. See [Final Review](#final-review).                        |
| `POST /:id/final-review/approve`        | `cyberia-saga-workflow` | Approves `{ review, impact, providers?, list? }` the Final Review showed. 409 when it changed.                             |
| `GET /:id/maps/:code/draft`             | `cyberia-saga-workflow` | The map draft of the workflow, as the Map Engine edits it. See [Saga draft context](#saga-draft-context).                  |
| `PUT /:id/maps/:code/draft`             | `cyberia-saga-workflow` | Saves `{ grid, entities, revision, baseRevision }` into the map draft. Never the live map.                                 |
| `GET /:id/runtime`                      | `cyberia-saga-workflow` | The game servers of the last publication, from the registry; null before one. See [Runtime](#runtime).                     |
| `POST /:id/runtime/reload`              | `cyberia-saga-workflow` | Asks each live game server of those worlds that runs another world version to reload. 409 before a publication.            |
| `POST /:id/runs/:run`                   | `cyberia-saga-workflow` | Starts the run `metadata`, `procedural`, `topology` or `publication` on `{ revision, narrative?, reload? }`: [Runs](#runs) |
| `GET /:id/runs/:run`                    | `cyberia-saga-workflow` | Reads the run; null when it never ran.                                                                                     |
| `GET /:id/runs/:run/events`             | `cyberia-saga-workflow` | The events after `?afterSequence=`, at most `?limit=` (200).                                                               |
| `POST /:id/runs/:run/pause`             | `cyberia-saga-workflow` | Pauses the run after the operation that runs.                                                                              |
| `POST /:id/runs/:run/resume`            | `cyberia-saga-workflow` | Resumes a paused run, one that waits, or a publication that wrote; `{ skip: true }` continues without its step.            |
| `POST /:id/runs/:run/stop`              | `cyberia-saga-workflow` | Stops the run after the operation that runs.                                                                               |
| `GET /:id/runs/:run/reset`              | `cyberia-saga-workflow` | The impact of a reset; null when the run never ran. See [Reset](#reset).                                                   |
| `POST /:id/runs/:run/reset`             | `cyberia-saga-workflow` | Removes a run and supersedes what it made. 409 while it works, once its stage is approved, or on a stale workflow.         |
| `GET /catalog`                          | `cyberia-saga`          | A page of the saga catalog of the host. Moderator. See [Catalog](#catalog).                                                |
| `GET /sources`                          | `cyberia-saga`          | The sagas of each item, map, quest, action and dialogue code.                                                              |
| `GET /sync/:code`, `POST /sync/:code`   | `cyberia-saga`          | Checks or synchronizes a stored saga ([Synchronize a saga](../how-to/synchronize-a-saga.md)).                              |
| `GET /report/:code`                     | `cyberia-saga`          | The completeness report of a saga of the served artifact. Moderator.                                                       |

A request that conflicts with the stored state answers 409; an unknown workflow, candidate,
generation or run answers 404. A host without the `cyberia-content` sources answers 409 to an open, a
generation, a check and a metadata run. A content source that validates against another runtime
contract than the engine answers 409 to the options, so to every open, generation and metadata run.

## Deploy configuration

The host mounts `cyberia-saga-workflow` beside `cyberia-saga`, outside the content partition: its
records are Studio workflow, never content. Building its router starts the worker of the host: one
loop runs the generations, another advances the runs. The procedural run and the publication need the
Procedural Engine APIs, the content APIs and `cyberia-global-map-code-registry` on the same host, on
one MongoDB replica set: the saga import writes in a transaction. The portal lists the `SagaEngineCyberia`,
`SagaGraphCyberia`, `SagaPackageCyberia`, `SagaReportCyberia`, `SagaAutoRunCyberia` and
`AutoRunCyberia` components, the `cyberia-saga-workflow` service and the `/cyberia-saga-engine`
route.

The worker of the host and the content CLI it runs read `ANTHROPIC_API_KEY`, a key of the Anthropic
Console, from the environment of the engine: the app secret of the deployment. The content CLI fixes
the LLM, the Anthropic Messages API on one model; no route takes or answers the provider, the model or
its settings.

## Catalog

`GET /api/v1/cyberia-saga/catalog` lists every saga of the content source checkout, the served
artifact, the workspace database and the workflows, one row per saga code, the most recently changed
first. A saga the content configuration ignores has no row. `cyberia content saga list` and `inspect`
print the same rows.

| Query       | Takes                                                                        |
| ----------- | ---------------------------------------------------------------------------- |
| `q`         | Text the saga code or name contains                                          |
| `source`    | `present` or `absent` in the content checkout                                |
| `artifact`  | `present` or `absent` in the artifact                                        |
| `workspace` | `in-sync`, `differs`, `stored` (no build to compare) or `absent`             |
| `release`   | A release id: only the sagas that release database stores                    |
| `instance`  | A world code: only the sagas whose maps or places it holds, or its own world |
| `workflow`  | `none`, or the stage of the workflow                                         |
| `page`      | The page, from 1                                                             |
| `limit`     | Rows per page, 1 to 50; 10 by default                                        |

The answer is `{ data, total, page, limit, releases, capabilities }`. A row is:

| Field       | Holds                                                                                  |
| ----------- | -------------------------------------------------------------------------------------- |
| `color`     | The badge color of the saga, `#rrggbb`, or empty for a hue of its code                 |
| `lifecycle` | `seedAvailable`, `domainImported`, `workflowExists` and `workflowActive`, each apart   |
| `source`    | `present` and the file time                                                            |
| `artifact`  | `present`                                                                              |
| `workspace` | The `status` of the record against the artifact and its `updatedAt`                    |
| `release`   | With a `release` query: `releaseId` and `present`                                      |
| `workflow`  | The workflow of the moderator: `_id`, `stage`, `generation`, `updatedAt`               |
| `counts`    | `maps`, `places`, `items`, `quests`, `actions`, `dialogues`; null where no build tells |
| `shared`    | The map codes another saga lists, and the count of its items another saga lists        |
| `instances` | The worlds that hold one of its maps or places, and its authoring world                |
| `placement` | `maps` stored, `quests` and `actions` placed, each as `{ done, total }`                |
| `updatedAt` | The newest change of its record, its workflow or its source file                       |

In the API a row shows the workflow of the signed-in moderator; `cyberia content saga list` shows the
newest workflow of any moderator. `releases` are the newest 20 releases of the ledger.

`GET /api/v1/cyberia-saga/colors` answers `{ [code]: '#rrggbb' }` for each saga that has a badge color:
the `saga.color` of the newest revision of its newest workflow, else of its stored record, its artifact
record or its source package. The first of them that holds the saga decides, so a revision with no
color gives the badge the hue of its code again. A row of the catalog takes the same color. The route
is public and writes nothing.
`capabilities` says whether the host has a content source and an artifact.

## Workflow record

| Field                | Holds                                                                                                            |
| -------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `sagaCode`           | The saga of the workflow; it never changes                                                                       |
| `createdBy`          | The moderator; the pair with `sagaCode` is unique                                                                |
| `baseline`           | What the workflow opened on: `kind` (`content`, `published`, `uploaded`, `shell`), `digest`, `stable`            |
| `context`            | The narrative context: `prompt`, `saga`, `reuse`, `sagas`                                                        |
| `generations`        | Each generation: `attempt`, `status`, `request`, `provenance`, `state`, `steps`, `lease`, `heartbeatAt`, `error` |
| `candidates`         | Each revision: `kind`, `package`, `drafts`, `digest`, `generation`, `parent`                                     |
| `validation`         | The last check: `revision`, `digest`, `ok`, `findings` with their `path`, `checkedAt`                            |
| `approval`           | The approved revision, a valid one: `revision`, `digest`, `by`, `at`                                             |
| `dependencies`       | The baseline of the live dependencies ([Live dependencies](#live-dependencies)); null before a procedural run    |
| `exclusions`         | The report rows left out: `key`, `reason`, `actor`, `at`                                                         |
| `metadataRun`        | The metadata run that runs or ran ([Runs](#runs)); null before the first one                                     |
| `proceduralRun`      | The procedural run that runs or ran; null before the first one                                                   |
| `proceduralApproval` | The approved procedural candidate: `runId`, `snapshot` of its readiness check, `dependencies`, `by`, `at`        |
| `topology`           | The topology candidate ([Topology candidate](#topology-candidate)); null before the first topology run           |
| `topologyApproval`   | The approved topology candidate: `revision`, `digest`, `dependencies`, `by`, `at`                                |
| `topologyRun`        | The topology run that runs or ran; null before the first one                                                     |
| `reviewApproval`     | The approved Final Review ([Final Review](#final-review)); null before the first approval                        |
| `publicationRun`     | The publication that runs or ran; null before the first one                                                      |
| `stale`              | When a live dependency changed after the baseline: `at`, `changes`; null while none did                          |
| `history`            | Each operation: `action`, `actor`, `at`, `detail`                                                                |

A decided proposal holds who decided it and when: `decidedBy`, `decidedAt`.

A workflow opens on the package of the content source (`content`), else on the stable publication of
the saga (`published`), else on the uploaded `package` (`uploaded`), else on the empty package of a
new saga (`shell`). `sagaCode` defaults to `package.saga.code`, and the two must match. An upload of a
saga that exists is revision 2, kind `uploaded`, over that baseline; an equal package adds nothing.
When the workflow of the moderator exists, an upload of its newest package opens it, and an upload of
another package gets 409 and changes nothing. `baseline.stable` is the
stable publication the next publication of the workflow writes over, `{ digest, publicationId,
revision }`, or null; a complete publication moves it to itself.

A candidate `kind` is `content` (the package of the content source), `published` (the stable
publication of the saga), `shell` (the empty package of a new saga), `uploaded` (a package a moderator
uploaded), `migrated`, `composed` (the composition repair of an AI run), `generated`, `edited` or
`cleaned` (an applied cleanup). A
digest is the sha256 of the canonical JSON of a package: the bytes its content file holds. A revision with world drafts digests the package and its drafts together.

Each world draft is `{ domain, code, data, reason, base }`:

| Field    | Holds                                                                                          |
| -------- | ---------------------------------------------------------------------------------------------- |
| `domain` | `market`, `economy` or `conf`                                                                  |
| `code`   | The stable code: of the market or the economy, or of the target world for a conf               |
| `data`   | The document. A market or an economy has `data.code` equal to `code`; a conf has `economyCode` |
| `reason` | Why the revision drafts it                                                                     |
| `base`   | What the store held when the draft was made: a revision, an economy code for a conf, or null   |

A body with a malformed draft, or two drafts of one document, gets 400. A workflow keeps its newest 24 candidates; it never drops
the approved one or the newest generated one.

### Live dependencies

The first procedural run start on the approved revision records the baseline in `dependencies`, in the
write that starts the run: `revision` (the approved revision), `scope` (`world`, `instances` (the
world and each world that owns a map or a place of the saga), `maps`, `economies` and `markets` the
revision drafts), `entries`, their `digest` and `at`. The approved revision is locked from then on
(`revisionLocked`); a validation sets `dependencies` to null. Each entry is `{ key, kind, code,
version }`:

| `kind`     | `version`                                                                      |
| ---------- | ------------------------------------------------------------------------------ |
| `artifact` | The `contentDigest` of the served content artifact                             |
| `contract` | The digest of the runtime contract                                             |
| `instance` | The revision of a world of the scope; null for a world the database lacks      |
| `map`      | `placementsDigest` of a map of the saga (its grid and entities); null for none |
| `universe` | The revision of each universe that holds a world of the scope                  |
| `conf`     | The `economyCode` of the conf of the world (`''` for none); null for no conf   |
| `economy`  | The revision of an economy the revision drafts                                 |
| `market`   | The revision of a market the revision drafts                                   |

What a workflow expects is the baseline, with the `baseRevision` of each world and universe of the
topology candidate it does not name (`universe:<code>` null for a universe the publication creates).
`proceduralApproval`, `topologyApproval` and `reviewApproval` record the `digest` of the baseline in
`dependencies`, and each approval predicate requires it.

The check reads the same documents now. A change is `{ key, kind, code, expected, current, message }`:
a version that differs, a universe that now holds a world of the scope (`expected` absent), or one
that no longer holds one (`current` absent). The first change sets `stale` `{ at, changes }` and
records `workflow.stale`; a stale workflow stays stale until `POST /:id/reset`. The check runs on
`GET /:id`, before each run start and each plan of a run, on each read of the topology review and the
Final Review, before each approval, and while the publication has written nothing (`not-started`,
`preparing`, `failed`). A worker ends a run of a stale workflow (`run.outdated`).

A locked stage takes no change: `assertOpen` answers 409 for a save, a validation, a generation, a
context or exclusion change while the approved revision is locked; a map draft save or a procedural run
start or reset while the procedural approval holds; a topology save or a topology run start or reset
while the topology approval holds; and any change of a stale workflow but a stop, a pause, a removal
or a reset. `locks` in the workflow view names why each of `metadata`, `procedural`, `topology` and
`review` takes no change, or `''`.

The view of a workflow adds `drafts`, the world drafts of the newest revision; `phases`, each `{ id, label, status }` for `metadata`,
`procedural`, `proceduralReview`, `topology`, `topologyReview`, `review` and `publication` with the status `todo`, `ready`,
`active`, `waiting`, `approval`, `attention`, `approved`, `done`, `published` or `stale` (`topologyReview`
follows the stored checks of the candidate: `approval` when it is ready, `attention` when it is blocked;
on a stale workflow every phase that started is `stale`); `next`, the next action in words; `stale`
and `locks` ([Live dependencies](#live-dependencies)); `approved`, whether the approval
covers the newest revision; `topology`, the `revision`, `digest`, `source`, `universe`, `runId`, `checks` and newest
`edits` of the candidate with `current` (it stands on the approval and its procedural run);
`topologyApproved`, whether the topology approval covers the candidate as it is; `finalReviewApproved`,
whether the Final Review approval covers it; `publicationState`, the database publication state of the
last publication ([Publication](#publication)); `contentStatus`, the content lifecycle: `draft`,
`review` (the newest revision is approved), `approved` (its Final Review is approved), `publishing`,
`published` (the publication of the approved revision made the saga stable) or `publication-failed`; and `capabilities.sources` (the host runs the content CLI). No game server
changes `contentStatus`: the runtime is [its own view](#runtime). A list row holds `stage` (`stale`, `empty`,
`generating`, `failed`, `draft`, `findings`, `checked`, `approved`, `published`), `approval` and
`runs`: the `status` and `label` of each run.

## Generation settings

A generation request is the narrative context of the workflow. A rework adds the narrative options of
that request (`narrative` of `POST /:id/generations`), and so does the metadata run of an empty package
(`narrative` of `POST /:id/runs/metadata`). The workflow keeps the premise and the identity, never the
narrative options, and an option a request leaves out takes its default. A repair and an addition take
no narrative option, and neither does a metadata run on a package with definitions: a body that names
one is refused (400). `GET /options` answers the values the content source offers
(`cyberia-content saga options`); the content source also checks each value it is sent, so the engine
holds no copy of the rules.

| Field              | Takes                                                              | Empty                         |
| ------------------ | ------------------------------------------------------------------ | ----------------------------- |
| `prompt`           | The premise: the situation, conflict and stakes of the saga        | A premise from the lore       |
| `loreSource`       | A lore document of the content source (`src/content/lore/<id>.md`) | `foundation`: the world index |
| `spaceContext`     | `physical`, `mixed`, `hyperspace`                                  | Random                        |
| `tone`             | `adventure`, `politics`, `tragic`, `comedy`                        | Random                        |
| `factionContext`   | Comma-separated foundation confederations                          | The confederations stay apart |
| `characterContext` | Comma-separated naming pools                                       | A random subset               |
| `culturalExposure` | `cosmopolitan`, `local`                                            | Random                        |

`prompt`, `saga` (`code`, `name`, `description`), `reuse` and `sagas` are the context; the six other
fields are the narrative options. A context with another field, or `narrative` with another option,
such as `model`, `temperature`, `thinkingLevel` or `timeout`, is refused (400).

`rework` (`{ instruction?, source? }`) makes a generation a rework: theme, rework, then package. The
LLM reads the whole newest revision, or the text `source` of a package that does not parse, and the
instruction (4000 characters at most; empty brings the package in line with the rules). The request
holds `rework` (the instruction), `source`, and `world`, the target world of the newest revision, when it
reworks that revision; the view of a workflow leaves `source` out. It may return world drafts. Its package
is a proposal in the generator state: the generation ends `proposed` with no `candidate`, and its
rework call names `added`, `changed` and `removed`. A revision saved after it started fails it `stale`.

`{ repair: true }` repairs the newest revision. The request holds `saga`, `reuse`, `sagas`, `repair`
(each error and warning row with `repairableByMetadata`, as `{ target, problem, findingId, document }`:
the saga definition it names, and the world document a draft of which may clear it) and `world`, the
target world, whenever the candidate compiles; no narrative option. A repair may return world drafts,
as an addition and a rework do. Its base is the newest revision with the schema migration and
the safe composition repairs, applied with no LLM. Its steps are repair, then package: no theme. Its
scope (`repairScope` of cyberia-content) is each target, each definition linked to a target by a
reference in either direction, and each map whose biome holds one of them. The repair returns only the
definitions of its scope it corrects, and the definitions a correction needs; every other definition
and the identity stay. A finding of an unused definition that a world runs holds `evidence`, each
`{ source, text, document }`: the entity default or the map placement of an instance snapshot that
names it (`usageEvidence`). The answer names each finding it cannot correct in `unresolved`, as
`{ definition, reason }`. The generation keeps the key of its request (`requestKey`: the revision digest,
the findings, the world, the content artifact, the runtime contract and the generator commit). It ends `proposed` like a rework, with its
`outcome`. 409 for a revision with no finding a repair corrects and nothing to migrate or compose: the
message names the owner of each blocking finding, `not-repairable-in-this-stage`, or
`needs-domain-context` when this host lacks a context a finding needs. 409 too for a request whose key
a repair that changed nothing already ran.

The `outcome` of a repair is `{ status, asked, resolved, remaining, changed, reason }`: `status` is
`repaired`, `partially-repaired`, `no-op` or `failed`; `resolved` and `remaining` list the finding ids
it targets; `changed` counts the changed paths. A repair that changes nothing fails `unchanged` with
outcome `no-op`; one that changes paths and resolves none fails `unresolved` with outcome `failed`.
Neither makes a proposal or a revision.

`{ addition: { instruction?, findings? } }` extends the newest revision (`startAddition`): `instruction`
(4000 characters at most) is what to add, and `findings` lists the report row keys of the
recommendations it meets, at most 50, each a warning of a metadata gate with remedy `generate`. The
request holds `saga`, `reuse`, `sagas`, `addition` (the trimmed instruction and each finding with its
`key`, `id`, `gate`, `category`, `level`, `message`, `definition` and `path`) and `world` when the
revision compiles; no narrative option. Its base is the newest revision after the schema migration. Its
steps are addition, then package: no theme. The answer adds definitions, replaces each existing
definition it extends, and may name `conflicts` (`{ definition, conflict, resolution }`); every other
definition and the identity stay. 400 with neither an instruction nor a finding, for another field, or
a finding no addition meets; 409 for a finding the newest revision no longer holds. It ends `proposed`
like a rework.

`GET /:id/generations/:attempt/review` answers `{ attempt, operation, revision, changes, ok, errors,
warnings, findings, outcome, unresolved, conflicts }`: `changes` lists each JSON path the proposal
changes from the revision it read (`POST /:id/diff`); `ok`, `errors` and `warnings` are the metadata
gates on the proposal with its world drafts and the foundation baseline, as a validation reads them;
`findings` compares them, by report row key, with the findings of the revision it read (`resolved`,
`remaining`, `introduced`); `outcome` is `{ asked, resolved, status }`, the findings of that revision a
repair targets or an addition selects and how many the proposal resolves (`status` `all`, `some` or
`none`); `unresolved` lists each finding the LLM could not correct, with its reason; and `conflicts`
lists those of an addition. `POST .../accept` appends the package with its world drafts as a
`generated` revision whose parent is the revision it read, then validates it as `POST /:id/validate`
does (`acceptAndValidate`); a repeated accept answers the same revision. A new repair, addition or
rework rejects the proposal that waits.
`GET /options` answers the values of each option and `contract`, the SHA-256 of the runtime contract
the content source validates against. A browser names a lore document by its id, never by a path. The
content source answers the steps of a request (`steps`) and, for a request with a theme step, the
request with each default it leaves empty (`effective`): `loreSource` `foundation`, and one random draw
of `spaceContext`, `tone`, `characterContext` and `culturalExposure`; an empty `factionContext` stays
empty (the confederations stay in the background). A queued generation and a metadata run freeze
both: a retry runs the same steps and settings, and `generations[].request` shows them. The theme step
reads the lore and invents a premise the request leaves empty once; every later stage reads them from
the generation state.

## Generation

| Status      | Means                                                         |
| ----------- | ------------------------------------------------------------- |
| `queued`    | Waits for a worker, or for `retryAt` after a step that failed |
| `running`   | A worker holds its lease and runs a step                      |
| `paused`    | The run that started it paused: it holds before its next step |
| `proposed`  | A repair or a rework waits for a moderator: accept or reject  |
| `completed` | Its package is the candidate `candidate`                      |
| `rejected`  | A moderator, or a newer repair or rework, rejected it         |
| `failed`    | It ended without a candidate: `error.code` says why           |
| `cancelled` | A moderator cancelled it                                      |

| `error.code` | Means                                                                                   |
| ------------ | --------------------------------------------------------------------------------------- |
| `step`       | A step failed three times on a transient error; `retryable`, a retry resumes it         |
| `refused`    | The generator refuses the request, or `ANTHROPIC_API_KEY` is missing or refused         |
| `invalid`    | Its package fails the content rules: `findings` lists them, its state keeps the package |
| `stale`      | A moderator saved a revision after `newest`, the newest revision when it was queued     |
| `unchanged`  | Its package equals the revision it read: no proposal, and the message says what stays   |
| `unresolved` | A repair changed paths and resolved none of its findings: no proposal                   |

The steps are `theme`, `composition`, `maps`, `quests`, `dialogues`, `actions`, `abilities`, `repair`
and `package`. A lease lasts two minutes and a running step renews it, and `heartbeatAt`, every five
seconds; a renewal that finds a cancel kills the step and its LLM request. A worker stores a result
only while it holds the lease and no cancel waits; a run-owned generation adds its candidate only
while its metadata run holds and no stop waits. One step runs at most 20 minutes. A step that fails on
a transient error waits 30 seconds, then 60, before it runs again. The provenance holds the content
version, the artifact and checkout revisions and the `contract` digest. `pauseRequestedAt` holds a
pause of its run: the worker ends the running step, then holds the generation `paused`.

A completion generation completes the package of `baseRevision` with the `coverage` of its request:
`objectives` (quest objective types), `capabilities` (action capabilities) and `obtain` (definition
ids that need a source). Its `repair` lists each finding to correct as `{ target, problem }`, with the
id of the saga definition it names. Its state holds the base package; the composition is that package,
and a stage runs only for a gap. A definition of the base keeps every field it has; the repair replaces
only its targets. `runId` names the metadata run that asked for it, and the new candidate names the
base revision as `parent`.

Each step holds `call`, the LLM call it made, or null, and `calls`, the calls of its earlier attempts:

| Field          | Holds                                                                |
| -------------- | -------------------------------------------------------------------- |
| `template`     | The prompt template: `theme`, the stage or `repair`                  |
| `purpose`      | What the call asks for, in words                                     |
| `targets`      | The gaps it completes or the definitions it repairs                  |
| `promptDigest` | The first 12 hex digits of the SHA-256 of its system prompt          |
| `sentAt`       | When it was sent: the step records it at once                        |
| `respondedAt`  | When it was answered; null while it waits or after a failure         |
| `failedAt`     | When it failed; null otherwise                                       |
| `attempts`     | The requests the call took, retries included                         |
| `usage`        | `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens` |
| `cost`         | `usd`, the estimate at the list prices, and `pricing`, their version |
| `provider`     | The provider that answered: `anthropic`                              |
| `model`        | The model that answered                                              |
| `stopReason`   | Why the answer ended, as the API names it                            |
| `added`        | The definition ids the step added                                    |
| `changed`      | The definition ids the step replaced with a corrected version        |

`usage` and `cost` stay null until the API reports them: an absent value is never zero.

### Activity

The view of a workflow gives each generation its `activity` (`generationActivity`), derived on each
read from the generation record and the workflow history: nothing is stored twice. `events` lists the
events oldest first, each `{ id, seq, at, type, severity, summary, workflowId, attempt, operation,
revision, digest }` with `step`, `durationMs` and `details` where they apply. `revision` and `digest`
name the revision the generation read; `operation` is `repair`, `addition`, `rework` or `generate`.

| `type`                  | From                                                                    |
| ----------------------- | ----------------------------------------------------------------------- |
| `operation.queued`      | `createdAt`                                                             |
| `operation.started`     | The first step started on its first attempt                             |
| `step.started`          | A later step started                                                    |
| `llm.retry`             | A step started again after a failed attempt                             |
| `llm.request.started`   | `sentAt` of a call: its template, targets, prompt digest, provider      |
| `llm.response.received` | `respondedAt` of a call: its usage, cost, attempts, model, stop reason  |
| `llm.request.failed`    | `failedAt` of a call                                                    |
| `step.completed`        | `finishedAt` of a done step, with its log                               |
| `step.failed`           | `finishedAt` of a failed step, with its error and log                   |
| `proposal.ready`        | `finishedAt` of a proposal                                              |
| `proposal.accepted`     | `decidedAt` of an accepted proposal                                     |
| `proposal.rejected`     | `decidedAt` of a rejected proposal                                      |
| `operation.completed`   | `finishedAt` of a generation of an AI run that made its revision        |
| `operation.failed`      | `finishedAt` and `error`; a warning for `unchanged`                     |
| `repair.<outcome>`      | `finishedAt` of a repair that ended with no proposal: `no-op`, `failed` |
| `operation.cancelled`   | `finishedAt` of a cancelled generation                                  |
| `validation.completed`  | The first validation of its revision after the decision, in the history |

`validation.completed` says whether the validation approved the revision and, for the last validation,
whether its procedural input is ready: each is its own result.

`usage` is the `llmUsage` of the generation: `calls`, `requests` (each provider attempt), the token
counts, `costUsd`, `pricing`, `unmeasured` (calls with no reported usage) and `unpriced` (calls with
no reported cost). A call record holds no prompt and no answer.

## Content commands

The engine runs these `cyberia-content` commands in the source checkout, in a child process:

| Command                           | Does                                                                                                                          |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `saga options [--request <file>]` | Prints the generation options; with `--request`, its `problems` and its `effective` request.                                  |
| `saga step --state <file>`        | Runs the next step and writes the state back; prints `saga-call ` and the call before each LLM call. Exit 2: refused request. |
| `saga migrate --file <file>`      | Prints `{ package }`: the package in the current schema; `{ saga }` alone gives the empty package.                            |
| `saga check --file <file>`        | Prints `{ findings, compiled, context }`.                                                                                     |

## Validation

`POST /:id/validate` takes `{ revision }`: the newest revision, as the moderator saw it. It validates
that revision with no LLM and changes no package: the cyberia-content rules against the foundation,
every other saga and the runtime contract, and every row of a metadata gate of its completeness report
(`metadata`, `composition`, `narrative`, `gameplay`, `economy`, `input`). When every error row is a row
of remedy `prepare`, it first stores the definition the content artifact holds for each item and binds
its label (`prepareInput`), then validates again. It records `validation`:

| Field           | Holds                                                                                                                                                                                                                             |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `revision`      | The revision it validated, and its `digest`                                                                                                                                                                                       |
| `ok`            | No error row: the package compiles and every metadata gate holds                                                                                                                                                                  |
| `findings`      | Each error row, `{ id, message, path, key, level }`: the definition, its JSON path and its report row, with its owner: `findingId`, `ownerDomain`, `repairScope`, `requiredContext`, `repairableByMetadata` and the editor `link` |
| `warnings`      | Each warning row, in the same form, `addable` when an addition meets it: a warning never blocks                                                                                                                                   |
| `repairs`       | How many findings a repair corrects: each error and warning a definition of the package clears                                                                                                                                    |
| `readiness`     | The procedural input, `{ ready, counts, items }` (see below)                                                                                                                                                                      |
| `prepared`      | Each item it bound, `{ itemId, source, cid }`: `source` is `foundation` or a saga code                                                                                                                                            |
| `contentDigest` | The content digest of the served artifact it read                                                                                                                                                                                 |
| `contract`      | The digest of the runtime contract it read                                                                                                                                                                                        |
| `checkedAt`     | When                                                                                                                                                                                                                              |

`readiness.items` holds each `item:<itemId>` row a render needs, `{ itemId, itemType, source, strategy,
prepare, message }`. `strategy` is a key of `RENDER_STRATEGIES`: `existing-artwork` (an active render),
`genesis-template` (a generator makes its type), `mutate-item-type-ref` (the live content holds more
than one frame of its type other than the item: `referencePools` of `procedural/fallback.js`),
`primitive-fallback`, or `invalid` (no identity: a row of the `input` gate). An item that holds a
fallback render keeps the strategy that drew it;
`counts` counts each strategy, and `ready` holds while no item is `invalid`.

A valid revision becomes the approved revision (`approval`), the one authorization of the procedural
run; an invalid one leaves no approval. A manual, uploaded or generated package takes the same
validation, and the procedural run checks it again when it starts: it refuses with 409 when a live
dependency changed (the workflow is then stale), or when the revision fails its validation now. A
locked revision takes no new revision. 409 for a revision that is not the newest, a locked revision, a
stale workflow, while the AI run works, or when a new revision arrives during the validation.

The report reads each market profile and economy that the candidate names, its world lacks and the
foundation defines from the foundation baseline: no revision drafts it, no LLM writes it, and the
publication writes it with the world drafts. Unused definitions are warnings; only an applied cleanup
removes them.

## Cleanup

`GET /:id/cleanup` reads the newest revision with no LLM and changes nothing (`cleanupPreview`). It
answers `{ revision, digest, proposal, complete, definitions, rewrites, references, dialogues, counts,
check }`:

| Field         | Holds                                                                                                 |
| ------------- | ----------------------------------------------------------------------------------------------------- |
| `proposal`    | The sha256 of the cleaned package; empty when nothing changes                                         |
| `complete`    | Whether every external source was read: the artifact and each of its instance snapshots               |
| `definitions` | Each definition `{ id, usage, reason, survivor?, references? }`                                       |
| `rewrites`    | Each reference it changes, `{ id, field, from, to }`: `to` is the survivor, or empty when it drops it |
| `references`  | The foundation references of the package no definition names after the cleanup                        |
| `dialogues`   | Each unused dialogue, `{ code, definition, removed }`                                                 |
| `counts`      | `before`, `after` and the count of each usage                                                         |
| `check`       | `{ ok, findings }`: the content check of the cleaned package                                          |

`usage` is `used`, `referenced`, `externally-referenced`, `unused`, `redundant-identical`,
`possible-duplicate` or `usage-unknown`. `referenced` is a definition the validation reports unused or
invalid that a definition that stays names: it stays. `usage-unknown` is a definition no path of the
saga uses while an external source cannot be read (`complete: false`). The external sources of an item label are its catalog binding, each stored entity-type
default, map, quest, action and skill the revision does not compile, each other saga, and each
instance snapshot of the content artifact. `POST /:id/cleanup` takes `{ revision, proposal }`, saves
the cleaned package as revision `cleaned` with the world drafts of its parent, and answers the workflow
after its validation. 400 without both fields; 409 for another newest revision, while the AI run works,
with nothing to clean, for a proposal the newest revision no longer gives, or a cleaned package that
fails the content rules; 409 on a preview of a revision that does not compile.

## Runs

`metadataRun`, `proceduralRun`, `topologyRun` and `publicationRun` share one record. The worker advances one
operation per tick under a two-minute lease and records the step and its events in one write.

| Status              | Means                                                                    |
| ------------------- | ------------------------------------------------------------------------ |
| `queued`            | Waits for the worker to plan it                                          |
| `running`           | The worker advances its steps                                            |
| `paused`            | A moderator paused it; it resumes from its last recorded step            |
| `waiting_for_human` | No step can run, and a blocked step needs a moderator (`waiting`)        |
| `ready_for_review`  | Every step is done or skipped; `summary.outcome` says how it came out    |
| `failed`            | A step failed for good (`failed` step), or the run could not plan        |
| `cancelled`         | A moderator stopped it, or its approval no longer holds (`run.outdated`) |

| Outcome       | Run         | Means                                                             |
| ------------- | ----------- | ----------------------------------------------------------------- |
| `ready`       | metadata    | Every metadata gate holds, and no step waits for a decision       |
| `ready`       | procedural  | Every population ready, every render valid, every link a provider |
| `ready`       | topology    | The candidate has no error                                        |
| `blocked`     | all         | A blocker or a decision remains; `summary.blockers` names it      |
| `no_progress` | metadata    | A generation closed no gap                                        |
| `published`   | publication | Every operation is done: the saga is stable                       |

| Field      | Holds                                                                                                                                                                     |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `config`   | The generator configuration a metadata run froze at start; null for the other runs                                                                                        |
| `basis`    | The revision it works on (`revision`, `digest`), the `newest` candidate it saw, the `procedural` run a topology run or a publication stands on, and the `world` it writes |
| `seed`     | A seed of the workflow and the revision: the map populations it creates take seeds from it                                                                                |
| `steps`    | Each step: `id`, `phase`, `title`, `reason`, `status`, `decision`, `after`, `output`, `findings`                                                                          |
| `sequence` | The last event sequence; the events stay on the server (the newest 1000)                                                                                                  |
| `request`  | A pause or a stop the worker applies at its next safe boundary (`requested` in the view)                                                                                  |
| `summary`  | The outcome, `label`, `revision`, `digest` and what each run reads, below                                                                                                 |

A start takes `{ revision }`: the newest revision for a metadata run, the approved one for the other
runs. A publication also takes `review`: the `review` digest of the report the final review showed,
`topology`: the `digest` of the approved topology candidate the final review showed,
`providers`: the cell the final review approves for a quest or an action, each
`{ kind, code, mapCode, cellX, cellY }`, `maps`: the codes of the shared maps whose structural
changes the final review approves, and `list`: the world of the saga when the moderator lists it. A
link it does not name takes the cell the procedural run proposed.
The procedural run refuses to start while the metadata run holds, and when a metadata gate of the
approved revision fails: the 409 names the first blocker, such as a map with no floor. The topology run
refuses while another run holds, and until the procedural run of the approved revision ended `ready`.
The publication refuses while any run holds, until the procedural run of the approved revision ended
`ready`, and until the topology approval covers the candidate whose digest it names. A step marked
`required` holds a mandatory requirement: a resume with `skip` answers 409 for it. The `visual` steps
of a procedural run, every step of a topology run and the `verify`, `listing` and `stable` steps of a
publication are required.

A pause holds the generation of a metadata run at its next step boundary: the run stays `running`
with `requested: 'pause'` until that generation holds, then it is `paused`. A stop cancels that
generation at once. A run that pauses or ends leaves no step `running`.

### Reset

`GET /:id/runs/:run/reset` answers `sagaResetImpact`: `run` `{ id, status, revision }`, `working`
(the run works: a reset answers 409), `generation` (the attempt of the generation that still runs,
else null) and `populations`. Each population the `visual` steps of a procedural run name is
`{ populationId, mapCode, status, superseded, reason }`:

| Population                | `superseded` | Reset                                                   |
| ------------------------- | ------------ | ------------------------------------------------------- |
| Open, made by the run     | `true`       | Its own run stops, it is cancelled, and its drafts stay |
| Open, made by a moderator | `false`      | Stays: `A moderator made it: their work stays`          |
| `published`, `publishing` | `false`      | Stays                                                   |
| `cancelled`               | `false`      | Stays: already superseded                               |

`POST /:id/runs/:run/reset` computes the same impact again and applies it, then removes the run and
records `run.reset`. A second reset finds no run and answers null. A reset deletes no record. A run
whose stage holds an approval, and every run of a stale workflow, answers 409: `POST /:id/reset` is the
one reset there. It supersedes each population the procedural run made the same way, then replaces the
workflow with its first state.

### Metadata run

| Step       | Comes after      | Does                                                                                   |
| ---------- | ---------------- | -------------------------------------------------------------------------------------- |
| `audit`    |                  | Content findings with their remedy, references, the migration change set, the coverage |
| `migrate`  |                  | Only when `saga migrate` changes the package: adds it as a `migrated` revision         |
| `compose`  | `migrate`        | Only when a safe composition repair waits: a `composed` revision                       |
| `generate` | the steps before | A full generation of an empty package, then completions and repairs; at most three     |
| `check`    | the steps before | Checks the revision; findings hold the run for a moderator                             |
| `validate` | `check`          | The metadata readiness of the report                                                   |

The metadata run is the initial generation of an empty package (**Generate Saga**): it starts only on a
moderator's request, with the narrative context of the workflow and the `narrative` options of the
start, each one it leaves out at its effective default (its `config`), and it approves nothing. A
validation approves its revision. A package with definitions takes a repair, an addition or a rework
instead. A start while the run holds answers that run.

`CyberiaSagaWorkflowService.generateSaga` is the one client operation of Generate Saga: `POST /`
opens the workflow of the moderator on the saga (a repeated request opens the same one), a premise it
changes goes to `PUT /:id/context` while the package is empty, then `POST /:id/runs/metadata` starts
the run with `{ revision, narrative }`. A workflow whose package holds definitions starts no run. A
refused start keeps the workflow: the same operation starts it again.

The `audit` output lists `repairs`: each error row a definition of the package clears, as
`{ target, problem, findingId }`, and
`world`: the target world `code`, its `economyCode` (`stored`, `next`) and the `drafts` of the
revision with the foundation baseline, and `compositions`: each map with its `status` and how many
`problems` it has. The `compose` step adds each safe composition repair (`compositionRepairs`: a map the
saga defines that lacks a floor or a portal its biome has exactly one definition of) to the
composition of its map, as `{ entity, count: 1 }`, with the `composition.repaired` event and
`output.repaired`, each `{ mapCode, role, entity }`; or it records `composition.checked`. A repair request holds `world`, the snapshot of the target world:
`code`, `economyCode`, `documents` (each `{ domain, code, base, stored, foundation, draft }`) and
`shared.economies`, the economies other worlds run. `output.generations` of the `generate` step lists
each generation the run started with its `base`, the `requirements` and `repairs` it asked for, its
`outcome` (`candidate`, `invalid`, `stale`) and its `candidate`. `output.waiting` holds the LLM call
in flight, with `heartbeatAt`, while the step runs; `output.stalled` is true when a generation changed
nothing, led back to the gap of an earlier generation, or would repeat a request a completed generation
answered. A request key, the SHA-256 of the revision digest, requirements, repairs, world, content
artifact, runtime contract and generator commit, names each request: no run sends the key of a `completed` generation again. The request of a generation that
ended `invalid` or `stale` runs again. `output.usage` holds the `calls`, the `requests`, the token counts, `costUsd`,
`unproductiveUsd` (generations that changed nothing), `pricing`, `unmeasured`, `unpriced` and the cost
of each `stages` ([Activity](#activity)). At
5 USD the step starts no generation and asks a moderator. A generation that ended `refused`, or failed three
times, fails the step and the run. The `llm.sent`, `llm.answered`, `llm.retry` and `llm.failed` events
record each call with its stage, try, purpose, targets, prompt digest and times. The summary holds
`dimensions` (the metadata gates), `blockers`, `decisions`, `warnings`, `compositions` (the
`compositions` of the report, each with the `repaired` entries of the `compose` step), `coverage`,
`pending` (the report rows the publication writes) and `usage`. Its `label` is `Ready for approval ·
revision <n>`, `Blocked · <gate>: <first blocker of that gate>`, `Needs human decision · <first
decision>`, or `No progress · …`.

### Procedural run

| Step           | Comes after            | Does                                                                                                                               |
| -------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `preflight`    |                        | The approval holds, no live dependency changed, no metadata dependency remains; the maps, renders and drafts                       |
| `renders`      | `preflight`            | The item policy once per item no map or several maps place: a generation, else the fallback render                                 |
| `visual:<map>` | `preflight`, `renders` | One per map of the saga: `reuse`, or `populate` through a map population and its run; `renders` only for a map that shares an item |
| `providers`    | each `visual`          | Previews the provider cell and dialogues of each quest and action; writes nothing                                                  |
| `validate`     | `renders`, `providers` | The procedural readiness: the work of the Procedural Engine alone                                                                  |
| `readiness`    | `validate`             | The candidate readiness: every gate of the revision; a blocker holds it (`required`)                                               |

The `preflight` output lists `drafts`: the codes of the maps the database lacks and the ids of the
items the catalog does not bind, and `shared`: the items without a render that several maps of the
saga place. The run stores none of them. A map population holds its draft map
in `context.map` (`draft: true`, at the revision the saga import stores it with), the draft item
definitions in `context.drafts`, by item id, each `{ cid, data }` with the CID the import gives it,
and the entity-type defaults of the revision in `context.defaults`; its `contentDigest` covers the
composition, those defaults and the shared artwork. Each target of a shared item uses the cid of its
`renders` entry as its authored definition (`resolution: 'author'`). An item generation of an unbound
item starts from that draft, and a target of a drafted item generates while the catalog binds nothing.
The runtime audit of a map population takes each draft as bound, as the saga import binds it before
the population publishes; the publication of the population checks the binding the item runs then,
and keeps an asset whose item runs its revision already at that binding.

The `preflight` output also holds `audio` (`seeds`, `kept`, `missing`, `recorded`): the maps of the
saga with no audio configuration of their own, which the publication gives the default audio, the maps
that keep theirs, each code of the default audio the audio bank lacks, and the missing codes the
records of the cyberia-audio checkout hold (`CYBERIA_AUDIO_ROOT`, else `cyberia-audio` in the engine).
The publication imports a recorded code; a missing code the records lack, with a map to seed, is a
blocker of the run.

`output.items` of the `renders` step lists each item with its `jobId`, `state` and `source`, a key of
`RENDER_STRATEGIES` (`existing-artwork`, `genesis-template` or `primitive-fallback`):

| State        | Means                                                                                                                                                                |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pending`    | Not looked at yet                                                                                                                                                    |
| `generating` | Its item generation runs                                                                                                                                             |
| `fallback`   | The fallback render (`cid`, `itemType`, `cause`, `fallback`); `source` is `mutate-item-type-ref` or `primitive-fallback`: no generator, template or valid generation |
| `approved`   | An approved candidate of its item generation (`candidateId`, `cid`): the run approves its first valid candidate                                                      |
| `rendered`   | Its bound definition has a render                                                                                                                                    |
| `refused`    | `defect: 'metadata'`: no source defines it, so the metadata review resolves it; `defect: 'authoring'`: its fallback breaks a contract, and a moderator authors it    |

`fallback` holds the draft `cid`, the `shape`, `color`, `colorSource`, `seed`, `version`,
`contractVersion` and the `semantics` it took (`binding`, `draft`, `content` or `baseline`). A
`render.fallback` event records each one.

An `approved` or `fallback` entry counts only while `revisionStates` (`object-layer-catalog.js`) reads
its `cid` as `stored`: the content store holds the definition and its render frames. Each other state
is a key of `REVISION_GAPS`: `missing` (no definition) or `unrendered` (no render frames). The step
reads each entry again at each pass. A lost entry starts again at `pending`. An approved candidate whose
revision is lost is never kept. An item generation of the run whose every settled candidate names a lost
revision is deleted and created again. A generation that another actor made is `refused` with
`defect: 'authoring'`. A `render.stale` event names the record, the `cid` and its state. A `visual`
step whose shared render is lost plans the run again, so no population reads it. A population whose
current run ended blocked, and was requested before the content store held a shared render it places
(the revision `createdAt`), starts again.

The preflight output lists each map `{ code, stored, gaps, problems, decision }`: `gaps` names what the
live map lacks (its placements when it is not stored, each composition entry the live placements fall
short of, with its placed and asked counts, renders),
and `problems` counts the blockers of the map integrity contract (`liveMapIntegrity`) on the live map.
A map with no gap and no problem is `reuse`; any other is `populate`.

A `visual` step records `outcome`, `state`, `label` and `target`:

| `state`    | `label`                                                       | `target`                                                |
| ---------- | ------------------------------------------------------------- | ------------------------------------------------------- |
| `reused`   | `Ready — no changes required · live map revision N validated` | `{ kind: 'live', mapCode, revision, placements }`       |
| `draft`    | `Ready — draft available`, ` · with warnings`                 | `{ kind: 'draft', populationId, runId, draftRevision }` |
| `decision` | `Needs human decision · <reason>`                             | the draft target                                        |
| `blocked`  | the label of the population run                               | the draft target                                        |
| `outdated` | `Outdated · the live map changed after the plan`              | null                                                    |
| `failed`   | `Failed · <status>`                                           | the draft target                                        |

A running population has the draft target with its run id and `draftRevision` 0 until it drafts.
`placements` is the sha256 of the grid and the placements of the live map: a new name, description or
tags keeps it. A reused map also records `integrity`, the output of `mapIntegrity` on the live map. A population records
`populationId`, `document` (`{ state, revision }`: `new` for a map the publication creates, else
`stored`, and the map revision its draft starts from), `runId`, `populationRevision`, `integrity` (the output of its `validate` step), `levels`
(each readiness level of its run: `id`, `met`, `warnings`, `detail`), `reconciliation` and `owners`. The
map card names each level apart (`Artwork ready`, `Renderable`, `Placement valid`, `Composition
complete`, `Runtime valid`), so a map whose placement checks pass never reads as passing a check it
failed. A population is outdated when its `contentDigest` differs, or when its
draft base revision differs from the live revision of the map. A population run is
current (`isRunCurrent`) when it ended `ready_for_review` with an outcome, under the `PLANNER_VERSION`
and `POLICY_VERSION` of today, and the population and its draft are at the revisions of its `basis`.
A current run that ended `ready` completes the step; one that ended `blocked` holds it, with each
blocker of its summary as a finding. A run that is no longer current starts again
(`population.outdated`). An outdated population the run made is cancelled; while its own run holds,
the step first asks it to stop (`population.outdated`).

`reconciliation` (`reconciliationOf` of the population run) holds `grid` `{ from, to }`, the counts
`reused`, `rebound`, `relocated`, `replaced`, `removed`, `unresolved`, `created` (entities),
`tiles` (floor) and `excess`, `overlaps` `{ resolved, invalid, visual }`, `resizes`, `reviewed` (each
change of a human placement), `structural` (a growth or a reviewed change) and `composition`, each
entry `{ key, name, count, before, after }`. `owners` lists the foundation or the other sagas that
own the map too: the source that defines it, and each other stored saga that lists it as its map or
its place. A shared map with a structural change adds a warning.

The `providers` step plans the synchronization of the saga over the state the publication leaves: each
map as its population drafts it, the documents and dialogues of the revision, and the items the
revision, the populations and the renders bind. `output.links` lists each quest and action
`{ kind, code, skin, outcome, source, chosen, candidates, conflicts, detail }`: `source` is `kept`
(the cell its document keeps), `single` (its one cell) or `recommended` (the first of several, a
warning). `output.dialogues` lists each dialogue link with its `actionCode` and `outcome`. A
`conflict` is a decision; `omitted` and `failed` are blockers. The `providers.planned` event records
the counts. The `validate` step records `output.procedural`, `{ outcome, label }`. The `readiness` step
builds the report of the revision with the run ([Report](#report)) and records `output.readiness`
(`candidateReadiness`): `status` (`ready` or `blocked`), `label`, `revision`, `counts` (`error`,
`warning`, `pending`), `blockers` (each `{ ref, key, gate, message, link }`, at most 50) and
`snapshot`, the sha256 of the revision and its digest, the run id, each map result
with its target and the cid each item renders with. It records `readiness.ready`, or blocks with
`readiness.blocked` and a finding per blocker. The summary holds `outcome` (`ready` only when both
readinesses are), `label`, `procedural`, `readiness`, `maps` (each `{ code, populationId, outcome,
state, label, target, integrity, reconciliation, owners }`), `renders`, `providers` (the step output),
`blockers`, `decisions` and `warnings`.

### Procedural review

`GET /:id/procedural-review` answers once the procedural run of the approved revision ended ready:
`revision`, `runId`, `snapshot` (the readiness snapshot of the run), `readiness` (`status`, `label`,
`counts`), `approval`, `approved`, `maps` and `renders` (the summary of the run), `entities` and
`audio`. Each entity a map of the saga composes is `{ entity, entityType, itemIds, source, owned,
behavior, default, lifecycle, inventory, combat, link }`: `default` is the entity default the runtime
picks (`resolveEntityDefaultBuild`), `lifecycle` its `live`, `dead`, `drop` and `inventory` items,
`inventory` the rows of `resolveEntityInventory` with the `type` and the `render` of each item, and
`combat` its `worn` items, `weapons`, `attacks` and `problems` (`combatReadiness`). Each map of `audio`
is `{ mapCode, state, defaultMusic, events, link }`: `state` is `kept` for a map with an audio
configuration of its own, `seed` for a map of the saga with none, which the publication gives the
default audio (`defaultConf`), and `inherit` for a place of another source with none.

The review also holds `edited`: each map population of the run that is gone, or whose revision, draft
or run changed after the run, such as a Map Engine edit, as `{ code, populationId, message }`; after
the approval its message names the reset. `locked` names why the candidate takes no change, or `''`.
`GET /:id/maps/:code/draft` holds `locked` too, and `PUT` answers 409 while it is set.

`POST /:id/procedural/approve` takes the `runId` and the `snapshot` the review showed, runs the
candidate readiness again and records `proceduralApproval` with the `procedural.approved` history
entry. Another run, another snapshot, an edited population, a candidate that changed since its check or
a live dependency that changed answers 409. A new Procedural Auto Run keeps the edit and checks it. The
approval holds while the procedural run, its outcome, its readiness snapshot and the baseline stay as
approved (`proceduralApproved`); the World Topology Auto Run starts only then, and its candidate stands
on it. A second approval of the approved candidate writes nothing.

### Topology run

| Step              | Comes after                  | Does                                                                                                           |
| ----------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `preflight`       |                              | Reads the approved revision, the maps of its procedural run and the live worlds and universes; names the scope |
| `instance:<code>` | `preflight`                  | Reconciles the maps, portals, layout cells and spawn of one world of the scope                                 |
| `universes`       | `preflight`                  | Resolves the universe of the world of the saga and reconciles it, its cell and its links                       |
| `validate`        | each `instance`, `universes` | Makes the candidate from a fresh read of the source, writes it unless it holds it, checks it                   |

The scope is the world of the saga (the instance shell of the compiled revision), each world that
owns a map of the saga and each world the candidate holds. Each document starts from its candidate
entry as it is, else from the live document; a live document that moved makes the workflow stale. The
proposal makes every choice itself, with no LLM:

- A portal the candidate added that the maps no longer resolve goes (`<world>:resolved`); every live
  portal stays.
- A world with no portal takes the whole `connectPortals` ring, seeded `<approved digest>:<world>`
  (`<world>:ring`). In any other world, `reachRepair` reaches each required map no player reaches
  through one exit of a reached map: a free portal entity, else the entity of a portal no route needs,
  else the entity of a route the new maps continue to its old target; the nearest region, a portal
  within one map, member order and cell order break ties. `connectPortals` rings the missed maps from
  that exit. A repair is taken only when it reaches the map, keeps every route between two maps and
  adds no runtime error. The `<world>:reach:<map>` decision names the exit, the ring and each map
  `unsatisfied` names.
- `targetUniverse` resolves `universe` `{ code, origin }`: the live universe that holds the world
  (`member`), else the one the candidate names (`chosen` by a moderator, or an earlier resolution),
  else the one the owners of its places share, with a link to each (`related`), else a universe of
  its own code with no link (`own`). Owners in several universes leave the world outside. The world
  leaves every other universe of the candidate (`<world>:leaves:<universe>`): an entry that then holds
  what the live universe holds goes, and so does a new universe with no member. `<world>:universe`
  names the target, once a run joins it or the target changes.

The `validate` output holds `revision`, `digest`, `kept` (the candidate held the proposal already),
`checks` (the stored checks of the candidate, below) and `automatic`, the decisions the candidate
keeps. A kept candidate writes its checks only when they changed. The summary holds `outcome`,
`label`, `candidate`, `errors`, `warnings` and `automatic`. A new approval, or another procedural run,
ends the topology run (`run.outdated`). A reset of the topology run, before the topology approval,
sets `topology` and `topologyApproval` to null too; its impact names that `candidate`.

### Topology candidate

| Field       | Holds                                                                                                                                         |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `revision`  | The candidate revision: each write moves it                                                                                                   |
| `digest`    | sha256 of the source, the universe and each document with its base revision                                                                   |
| `source`    | The approved `revision` and `digest`, the `procedural` run, and the `fingerprint` of the maps, worlds and universes it read                   |
| `universe`  | The universe of the world of the saga: `code`, `origin` (`member`, `chosen`, `related`, `own`); null when none resolves                       |
| `instances` | Each world: `code`, `baseRevision` (null for a world the publication creates), `base`, `document`, its entry `revision`, `savedBy`, `savedAt` |
| `universes` | Each universe, in the same form                                                                                                               |
| `decisions` | What the proposals decided on their own, each `{ key, subject, message }`; a newer one replaces one of its key; none waits for a moderator    |
| `checks`    | The checks of its last write or read: `status`, `label`, `errors`, `warnings`, 100 entries each at most                                       |
| `edits`     | Each write: `revision`, `action` (`generated`, `saved`), `target`, `actor`, `at`                                                              |

A world `document` holds `cyberiaMapCodes`, `portals`, `mapLayout` and `playerSpawn`; a universe
`document` holds `instances` and `links`. `GET /:id/topology` answers the candidate with `universe`,
`memberships` (`world`, `live`: the live universe that holds it or null, `candidate`: each universe of
the candidate that holds it with its `state`), `approval`, `approved`, `current` (it stands on the
approval and the procedural run), `stale`, `locked`, `automatic`, `checks` (`stale` on a stale
workflow) and `documents`: each `{ kind, code, name, state, baseRevision, revision, draftRevision, diff, findings,
before, after }`, a world also with `entry`, `reachable`, `required` and `maps`. A read stores fresh
checks when they changed, so the workflow view and the run card agree with the review. A removed map,
member or link, a change of a world the saga does not own, and a world in no universe are warnings:
the approval covers them. A required map no player reaches is an error that names its repair or the
constraint that stops it, and so is a map of the saga in no world (`<world>:map:<map>:omitted`), a
world in two universes (`<world>:universes`, each universe with its state) and a world of the saga
moved out of the live universe that holds it (`<world>:universe:<universe>`); a universe of one member
needs no link. A document `state` is
`new`, `draft`, `applied` (the live document holds it) or `persisted`. `before` and `after` are
`{ nodes, edges, spawn? }`: each node on its layout cell, each edge with its `key` (the source
endpoint of a portal, the pair of a link), its `change` (`added`, `removed`, `redirected`,
`unchanged`) and its `flag` (`invalid`). A finding is `{ level, key, subject, message }` with the
level `error` or `warning`.

The draft routes answer the draft view a Studio reads: `code`, `document` (the fields of the Studio),
`state`, `revision`, `baseRevision`, `draftRevision` and `topologyRevision`; a world also `conf`,
`variants`, `preview`, `persistedMapCodes` and `maps` (each with `state`, `populationId`,
`draftRevision`); a universe also `persistedMembers`, `members` and `view`; each view `locked`. A save
takes the `document` and the entry `revision` it read (0 for a document the candidate does not hold):
another revision answers 409, a field outside the topology that differs answers 400, a universe save
that moves the world of the saga out of the live universe that holds it answers 400, and an instance
code the host does not hold answers 404. A universe save that holds the world sets `universe` to it
(`chosen`); a save of the target that leaves it out sets `universe` to null. A save keeps every other
entry and its place. A save answers 409 while the candidate is stale, the topology is approved, the
workflow is stale, or a topology run or a publication works.

`POST /:id/topology/approve` takes the `revision` and `digest` the review read. Another revision or
digest, a stale candidate or workflow, a run that works or checks that are not `ready` answer 409. It
stores `topologyApproval` (`revision`, `digest`, `dependencies`, `by`, `at`) and records
`topology.approved`. An approval of the candidate the approval covers already writes nothing and
answers the review again; of two concurrent approvals, one writes. The approved candidate takes no
write.

### Final Review

`GET /:id/final-review` answers 409 before the topology approval. It reads the completeness report of
the approved revision and the publication impact once, and answers:

| Field        | Holds                                                                                              |
| ------------ | -------------------------------------------------------------------------------------------------- |
| `revision`   | The approved revision                                                                              |
| `summary`    | `blockers`, `counts`, `includes`, `stages` and `decisions`                                         |
| `review`     | The review digest of the saga import: each document and world draft against the database           |
| `impact`     | The impact digest: `plan` without `servers` and `effects`                                          |
| `approval`   | The stored Final Review approval, or null                                                          |
| `state`      | `{ status, reason, digest? }`: one of `blocked`, `ready`, `approved`, `applied` or `stale` (below) |
| `operations` | The publication plan: `digest` and `steps`, each `{ id, title, operation }`                        |
| `report`     | The completeness report of the approved revision                                                   |
| `plan`       | The publication impact (below)                                                                     |

`blockers` lists each blocking finding as text: the stale state of the workflow (the read checks the
live dependencies first), each blocking row of the candidate readiness, a candidate that changed after
the procedural approval, each map population the publication check of the Procedural Engine refuses
(`populationBlockers`: an undecided item, a kept binding that moved, a map that moved, a working-graph
defect), each write of the publication a later operation cannot follow (`publicationCollisions`,
below), and an approved topology that no longer holds. Once the publication wrote, the live state
holds its own writes: `blockers` is empty and `counts.blocking` is 0. `counts` holds `blocking`,
`warnings`, `fallbacks`, `maps` (the maps that publish), `worlds`,
`universes` (the universes that change) and `external` (the world drafts that create or update a
document). `includes` names five parts: `content`, `procedural`, `bindings`, `world` and `topology`,
each `{ id, label, detail }`. `stages` holds `metadata`, `procedural` and `topology`, each `{ id,
label, ready, detail }`, read at its exact approval. `decisions` holds `sharedMaps` (each `{ code,
owners }`, which the approval covers), `providers` (each link with more than one cell) and `listing`
(`{ world, listed }`).

`POST /:id/final-review/approve` takes `{ review, impact, providers?, list? }`. It reads the Final
Review again; another digest, a blocker, a run that works, a stale workflow, a cell
no link offers or a world other than the world of the saga answers 409. A malformed cell or code
answers 400. The approval is `{ revision, digest, proceduralRun, snapshot, topologyRevision,
topologyDigest, review, impact, providers, maps, list, plan, dependencies, by, at }`: `providers` holds
the cell of each link, chosen or proposed, `maps` each shared map whose structure the publication
changes, and `plan` the digest of the publication plan of those choices ([Publication
plan](#publication-plan)). It holds while the approved revision, the procedural run, its readiness
snapshot, the topology candidate and the baseline are the ones it names (`finalReviewApproved`). The
history records `review.approved`. An approval of the approved review with its digests answers it
again and writes nothing; any other answers 409.

`state` is the one state of the review (`FINAL_REVIEW_STATES`), and an approval never shows with a
blocker:

| `status`   | The review                                                                                       |
| ---------- | ------------------------------------------------------------------------------------------------ |
| `blocked`  | No approval, and `reason` is the first blocker                                                   |
| `ready`    | No approval and no blocker: Ready for approval                                                   |
| `approved` | The approval holds: no blocker, and the read gives the approved `review`, `impact` and `plan`    |
| `applied`  | The publication of the approval wrote: the approval is the plan it applies                       |
| `stale`    | A stale workflow, an approval an earlier stage no longer holds, a blocker or a digest that moved |

A `stale` state from a digest names it in `digest`: `{ name, approved, current }`, with `name`
`review`, `impact` or `plan`. A read that finds an approval stale before the publication writes marks
the workflow stale (a `review` change): only a reset continues.

`publicationCollisions` (`saga-procedural-review.js`) reads what each write of the publication leaves
for the next one. The map population checks read the store before the saga import, so it checks the
import and each earlier population against the drafts of each population, in plan order: a stored
entity-type default the import rewrites or another population edits; a conf scalar the import or
another population sets to another value; the fields of a world another population or the approved
topology changes; and a world the import creates or moves. The references of a conf never meet: each
population merges its own over the conf stored then. The Final Review and the preflight give it the
import effects of the impact; the procedural approval checks the populations against each other only.

The impact (`plan`) holds `review` (the content review
digest), `topology` (`revision`, `digest`, `status`, `label`), `saga` (`families` of the import,
`record`, `renders`, `fallbacks`, `populations`, `providers`, `items`, the items whose binding
changes, `world` and `listed`, whether the world of the saga is listed), `maps` (each `{ code, state, revision, created, populationId, publishes, bindings, portals,
preview, instance }`), `bindings` (the catalog binding plan: each item whose current render candidate
the publication binds, `{ itemId, source, previous, target }`, with `source` `render`, `fallback` or
`map` and `previous` '' when unbound; an item that runs its candidate already is not in it), `instances` (each `{ code, name, revision, created, candidate, content,
topology, sagas, runtime }`: `content` names why the world is content-affected, `topology` what the
candidate changes, `sagas` the other sagas that use its maps, `runtime` whether its game servers
reload), `universes` (each `{ code, state, revision, candidate, changed, members, links, layout,
instances, consumers, runtime: false }`), `runtime` (the worlds whose game servers reload) and
`servers` (each live process of those worlds: `serverId`, `instanceCode`, `url`, `state`, `build`,
`releaseId`, `worldVersion`, `seq`, `lastSeen`). `effects` holds what the saga import writes that a
later operation reads: `world` (`{ code, created, moves, economy: { from, to } }`, where `moves` is a
conf link that moves its revision), `rows` (each stored entity-type default it rewrites, `{ id,
entityType, liveItemIds }`) and `topology` (the worlds whose topology the publication changes).

### Saga draft context

`GET /:id/maps/:code/draft` reads the map draft of the workflow: the draft of the map population of its
procedural run for the map `:code` (`getDraft`), with `context` (`workflowId`, `sagaCode`, `name`,
`populationId`). `mapId` is null when no live map exists. A map the run does not draft answers 404.
`PUT /:id/maps/:code/draft` takes `{ grid, entities, revision, baseRevision }`: `revision` names the
draft revision the editor read. An approved procedural review, a stale workflow, a stale revision, a
closed population or a run that works answers 409. A save records `draft.saved`. The live map never
changes. The read holds `locked`: why a save answers 409, or `''`.

In a workflow report and procedural review, each link opens the draft context (`draftLink`): a link of
a row whose definition the package holds opens `package`; `instance-engine` opens `topology-review`; a
`map-engine` link of a map the run drafts carries `draft: true`. Any other link to a live editor
(`action-engine`, `entity-engine`, `item-catalog`, `economy-engine`, `market-engine`, `map-engine`)
carries `live`, the reason the review opens no editor for it.

### Publication

| Step               | Comes after                  | Required | Does                                                                                                                                                                          |
| ------------------ | ---------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `preflight`        |                              |          | No live dependency changed; the approval, the procedural result, every render approval, each map population and the topology hold; the store, impact and plan are as approved |
| `saga`             | `preflight`                  | Yes      | Imports the saga into the served database, moving differing documents; lists no map in the world                                                                              |
| `renders`          | `saga`                       | Yes      | Binds each approved render and each fallback render of the procedural run                                                                                                     |
| `population:<map>` | `saga`                       | Yes      | Publishes the map population through the Procedural Engine; waits its commit                                                                                                  |
| `providers`        | `renders`, each `population` | Yes      | Writes the approved provider cells and dialogue links through the synchronization                                                                                             |
| `audio`            | `providers`                  | Yes      | Imports each default audio code the bank lacks from the records, then seeds the default audio of each map with none                                                           |
| `instances`        | `audio` or `providers`       | Yes      | Writes the approved topology of each world, in one map registry transaction                                                                                                   |
| `universes`        | `instances`                  | Yes      | Writes the approved topology of each universe                                                                                                                                 |
| `verify`           | `universes`                  | Yes      | The live worlds and universes hold the approved topology, and each drawn item resolves to a render                                                                            |
| `listing`          | `verify`                     | Yes      | Lists the world the approval lists; a listed world is kept. Only when it lists a world                                                                                        |
| `stable`           | `listing` or `verify`        | Yes      | Makes the published package the stable definition of the saga: the database publication ends here                                                                             |
| `reload`           | `stable`                     | No       | Only with `reload: true`: asks each live game server of a changed world to reload, records the runtime, and ends                                                              |

The start takes `{ revision, reload? }` and answers 409 until the Final Review of that revision is
approved. Its `config` copies the approval: `review`, `impact`, `topology`, `providers`, `maps`,
`list`, `plan`, and `reload`. A resume never skips a required step: `{ skip: true }` on one answers 409.
`publicationState` of the workflow view derives from the run: `not-started`, `preparing` (queued, or
the preflight), `writing`, `verifying` (`verify` or `stable`), `published` (the `stable` step is done),
`failed` (the run failed before a write) or `recovering` (the run waits, or ended after a write).

The preflight runs every non-mutating check before the first write. It compares the review digest of
the saga import (`reviewDigest`: the content plan, each document and world draft with its status
against the database and the revision it would replace, and the economy the stored conf of the world
names) with the `review` of the approval, the digest of the impact with its `impact`, and the digest of
the publication plan it builds again with the `plan`: another digest fails the publication before any
write. So does a map population the publication check of the Procedural Engine refuses
(`populationBlockers`, as the Final Review reads it): a population whose revision, draft revision or
run changed after the procedural run, an undecided item, a kept binding that moved, a map that moved,
or a working-graph defect. The `saga` step imports into the target world of the approved revision. It
creates or updates each drafted market and economy under its code, and sets `economyCode` of the conf
from the conf draft. The preflight output holds `saga`, `fallbacks`, `providers`, the cells the
publication links, `shared`, the confirmed shared maps, `listing`, the worlds it lists, and `import`:
`entries`, each entry of the content plan and the conf economy with its `status`, the version it writes
(`target`) and the version it replaces (`base`) (`contentPlanEntries`), and `bindings`, each catalog
binding the import moves (`{ itemId, from, to }`). So do a reused map whose `placements` are not the
`target.placements` of its step, or that fails a check of `liveMapIntegrity`, and, after the review
digest, a candidate whose readiness is not `ready` now or whose `snapshot` differs from the one its
`readiness` step recorded.

Before it writes, the `saga` step plans the import again: each entry must be as `import.entries` holds
it, or in sync with its `target` (an earlier try of the step wrote it) (`unplannedEntries`). Any other
entry holds the step with each key, the version planned and the version stored (`changed`), and
nothing writes over it. It records `moved`, each map the import moved to the next revision (`{ code,
from, to }`). A `population:<map>` step reads its `operation.expected`: the population at another
revision holds the step. It moves the draft base of its population along the map move
(`followImportedMap`, the `population.rebased` event) and each kept binding along a binding move of
`import.bindings` that the catalog holds now (`followImportedBindings`, the
`population.bindings_followed` event); a kept binding at any other definition holds the step with the
definition kept and the definition bound. It then asks for one publication at the planned revision,
with every change of the population accepted and the game server reload left to the `reload` step
(`reload: false`), and records its id (`requested`). That publication closing before its commit
(`preflight_failed`, `cancelled_before_commit`) holds the step with its `error.message`; a resume asks
once more. A failed phase a retry clears runs again at most three times (`retries`). The `renders` step binds a fallback render only while its item runs
no render (`promoted`). The `providers` step previews the synchronization with those cells; a cell
that no longer resolves as reviewed holds the step (`changed`). It then applies with the revisions the
preview read (`providers.linked`, `counts`). Publishing again finds each document `in-sync` and each
link `kept`, and writes nothing.

The preflight output also holds `topology` (the approved `revision`, `digest` and the entries it
applies), `impact` (the `plan` of the [Final Review](#final-review)) and `versions`, the world version of each
world a live server runs or the impact reloads. The `saga` step records `world` (`code`, `from`, `to`:
the revision of the world before and after the import). The `instances` and `universes` steps record
`written` (`{ code, from, to }`) and `kept` (a document that holds the approved topology already). A
document accepts the topology only at its approved `baseRevision`, or at the `to` revision of the
`saga` step of the world of the saga, with its topology fields equal to its approved `base`: anything
else holds the step. The `verify` step records `topology`, the live documents that no longer hold
the approval, `unrendered`, the items of `visuals` (each item a row of the review draws: an
`item:<itemId>` row that is not `unused`) that `bindingProblems` finds with no published definition,
render or atlas on this host, and `items`. Either holds the step (`content.unrendered`); a resume
verifies again. The `listing` step then moves each world of `listing` to the status `published` at its
next revision (`world.listed`), and records `listed` and `kept`, the worlds listed already. The
`reload` step runs after the `stable` step: it reads the world version of the impact runtime, of each
world whose version changed since the preflight and of the listed world, asks each live process of
those worlds that runs another version for a reload (`requestWorldReloads`, ids `<run>:<attempt>`),
and records `worlds`, `versions` (the version a process must report), `unplanned` (the worlds beyond
the impact), `requested` (each `{ serverId, instanceCode, id }`), `status` and `states`, the runtime
of each world at that moment ([Runtime](#runtime)). Its events are `reload.requested` and
`runtime.recorded`. It never waits and never holds: a world with no process is `awaiting-boot`, and a
registry that does not answer ends the step with a warning (`failed`).

The preflight refuses a saga record another workflow publishes (`pending` names another workflow) and a
record whose `stable.digest` is not the one the workflow writes over (`baseline.stable`, or none). Its output holds `stable`: the `digest` of the package the record will hold
(`recordPackage`), its `schemaVersion`. The `saga` step writes the saga record
only under that guard (`stableGuard`) and names the publication `pending`: `{ workflowId,
publicationId, revision, digest, startedAt }`. The `stable` step runs last and is required: it moves the
record from `pending` to `stable` (`commitStable`) and moves `baseline.stable` of the workflow to it.
A retry finds the publication stable (`status: 'kept'`) and writes nothing. A publication that holds or
fails keeps the earlier `stable` definition, and no other workflow writes the record until it completes.

#### Publication plan

`publicationPlan` (`saga-publication-plan.js`) builds the steps of the publication from the workflow
and the Final Review choices. Each step after `preflight` holds `operation`: `domain` (the service that
owns the write), `resources` (what it writes, by kind and code), `expected` (the version each resource
must be at before the write: the review digest for `saga`, `{ populationId, revision, draftRevision }`
for `population:<map>`, each `{ code, baseRevision }` for `instances` and `universes`) and `payload`
(the digest of what it writes). `publicationPlanDigest` digests every step but `reload`: a runtime
request is in no digest. The Final Review approval binds the digest; the preflight runs the plan only
while the digest it builds again is that one.

#### Failure categories

A step that waits for a human records `error.category`, and the run view labels it
(`SAGA_FAILURE_CATEGORIES`): `precondition` (Recovery required: a resource is not at the version the
plan expects; the written operations stay, nothing writes over the change, and a reset starts again on
the live state), `decision` (Needs human decision: the default), `validation` (Validation failed: a
resource breaks its contract, such as an item with no usable render in `verify`), `discrepancy` (Check
discrepancy: the preflight passed the operation, and its domain refused it later, such as a map
population the Procedural Engine refused after earlier writes), `stale` and `draft`. A held step names
the editor of its resource in `error.link`, such as `{ view: 'procedural', populationId }` for a map
population: the publication view opens it.
A transient failure has `retryable: true` and no category: the step tries again after a wait, and the
view names it a retryable failure. The `saga`, `population:<map>`, `instances`, `universes`, `verify`
and `listing` steps refuse a resource another writer changed with `precondition`.

The summary holds `operations`, each `{ id, title, status, output }`, `stable` (the stable definition),
`warnings`, `world`, the world of the saga, `listed`, whether the impact found it listed or the listing
step listed it, and `runtime`, `{ status, worlds, requested }` of the reload step, null without one:
the runtime when the publication ended. The live runtime is [its own view](#runtime).

#### Runtime

`GET /:id/runtime` reads the runtime of the last publication of the workflow once its `stable` step
is done: the worlds its `reload` step recorded, else the ones its impact reloads and the one it lists.
Each one must run the version the database gives now: the version a process that boots loads. It
answers `{ publicationId, revision, world, content, requested, status, convergence, worlds,
checkedAt }`: `content` is `{ status: 'published', stable }`, and each world is `{ code, expected,
published, changed, status, convergence, listed, available, processes, endpoints }`. `changed` says the world moved after the publication;
`available` says a ready process takes new sessions. Each process is `{ serverId, url, name, state,
seq, build, releaseId, worldVersion, current, status, reload, reloaded, startedAt, lastSeen }`, and each
endpoint `{ url, processes, ready, draining, stale, converged }`.

| Process status     | Means                                                  |
| ------------------ | ------------------------------------------------------ |
| `ready`            | A fresh report, state `ready`, on the version          |
| `draining`         | State `draining`: its sessions only; it is never asked |
| `reload-requested` | A request it has not reported since                    |
| `reload-pending`   | It reported since the request, with no outcome of it   |
| `reload-failed`    | Its outcome of the request is `ok: false`              |
| `outdated`         | Another version, with no request open                  |
| `unverifiable`     | It reports no world version                            |
| `stale`            | Its last report is older than the registry TTL (60 s)  |

| World status       | Means                                                          |
| ------------------ | -------------------------------------------------------------- |
| `awaiting-boot`    | No process: the next one that starts loads the published world |
| `ready`            | Every live process is ready                                    |
| `partial`          | Some live processes are ready                                  |
| `reload-requested` | None is ready; a request waits to be seen                      |
| `reload-pending`   | None is ready; a request waits for its outcome                 |
| `loaded`           | None is ready; each live process runs the version and drains   |
| `degraded`         | None is ready; a process failed, is outdated or unverifiable   |
| `stale`            | Every process stopped reporting                                |

`status` is the status of every world when they agree, `partial` when they differ, and `not-required`
with no world. `convergence` is the runtime state a moderator reads (`worldConvergence`): over the
processes that are not stale and not draining, `reloaded` when each one is `ready`, `reload-failed`
when one failed, `reload-requested` while a request waits, else `not-requested`; `awaiting-boot` with
no such process, and `stale` when every process is stale. The `convergence` of the publication is the
most urgent one of its worlds, `not-required` with none. `POST /:id/runtime/reload` asks each live process that is `outdated`, `reload-failed`, or
whose request waited longer than three report intervals and a rebuild, for its next attempt, records
`runtime.reload` in the history when it asks one, and answers the runtime with `asked`. A process with
an open request is not asked twice. Neither route changes the content of the publication.

#### Stable saga definition

The `CyberiaSaga` record holds the definition fields a publication imported and:

| Field     | Holds                                                                                                                                       |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `stable`  | The last complete publication: `revision`, `digest`, `schemaVersion`, `publicationId`, `workflowId`, `publishedBy`, `publishedAt`, `source` |
| `pending` | The publication of a workflow that wrote the record and has not completed; null otherwise                                                   |

A workflow records the stable publication beside its baseline (`baseline.stable`). With no package in
the content source, it opens on the stable publication: the package `recordPackage` rebuilds from the record,
whose digest must equal `stable.digest`, else the open refuses with 409. A record with `pending`
refuses every open with 409: resume that publication first.

## Report

A report is `{ saga, source, statuses, generatedAt, gates, counts, rows, compositions, usage, graphs,
sync, coverage, world, review }`. `usage` holds `items`, each `{ itemId, owned, definition?, status,
label, path, reason, render }` (`status` is `used`, `dependency`, `unused`, `invalid`,
`outdated` or `unresolved`; `render` is `{ state, label, reason, cid }`, the render state of
`renderState`), and `documents`, each saga entity, dialogue or skill no valid path reaches. Each
`usage` item is a row `usage:<itemId>` of the gameplay gate, each document a row
`usage:<kind>:<id>`. `compositions` lists each map of the saga against the composition contract
of the Procedural Engine: `{ mapCode, own, biome, status, roles, problems }`. `status` is `passes` or
`blocked`; `roles` counts the entities of each entity type the composition asks for; each problem is
`{ rule, ref, message, role?, candidates? }`, and a missing `role` lists the definitions of that role in
the biome of the map (`candidates`). Each problem is a row of category `composition` in the
composition gate, with the key `composition:<map>:<rule>:<ref>`; a map that passes has one `ok` row.
These rows are `mandatory`: an exclusion never waives them. `review` is the review digest of the candidate against the database: the
publication starts with it. A row a saga definition can correct names it in `definition`; a row a
world draft can correct names it in `draft` (`<domain>:<code>`). `world` holds the target world
`code`, its `economyCode` (`stored`, `next`) and `drafts`: each world draft with `op` (`create`,
`update`, `none`), its `base`, the `current` base of the store, and its `changes` from the stored
document (at most 50 of `total`). Each draft has a row of category `world` in the economy gate, and a
warning row with the key suffix `:impact` when the change reaches another world or action.
`coverage` is the gameplay coverage of the package: `objectives` and `capabilities` (`covered`,
`missing`, `uses`), `quests` (`roots`, `unreachable`), `items` (`unobtainable`, `ingredients`),
`providers` and the `requirements` of a completion; null when the package does not compile. Each of
`capabilities.uses` is `{ id, status, actions, reason }` with `status` `implemented`, `required`,
`recommended`, `not-applicable` or `invalid`, and has a row `coverage:capability:<id>` of the gameplay
gate: `ok` when implemented or not applicable, else a warning. The completion requirements are the
required and recommended service capabilities. A source other
stored content gives counts only on a map of the saga world: the maps and places of the saga and the
maps its stored instance holds. A terminal, a quest or an entity no such map places gives a player
of the world nothing. An `item:<itemId>` row exists for each item the saga names and for each item
a gameplay path reaches, such as the dead state and the drops of the entity default a composed
entity runs; the graph picks that default as the runtime does (`resolveEntityDefaultBuild`). It holds
the `itemType` of the item. An item with no identity is a mandatory row of the `input` gate:
`missing-binding` with remedy `prepare` when the foundation or another saga of the artifact defines it,
else `broken`, or `missing-object-layer`. Each
hostile bot a map of the saga composes has a mandatory row `combat:<entity>` of the gameplay gate in
the `providers` category (`combatReadiness`): as the game server spawns it, it must wear a weapon
inside the weapon stat bounds, an item it wears must trigger a manual skill that aims at a direction,
the only way a bot deals damage, and that skill must fire at a spawn chance above 0. A weapon it only
carries counts for neither. The row names the default the bot runs, what it wears, and for each attack
its projectile, its damage per hit (the base of the bot at its level, the layers it wears and the layer
of the projectile, floored as `StatBreakdown` does) and its chance to fire (the `projectileSpawnChance`
of the world conf, raised by intelligence, capped by `maxChance`). Each relationship whose item cannot
play its role is a row `role:<source>:<relationship>:<itemId>` of the gameplay gate (`graph.roles`).
A collect target that is world content or a skill has the coverage problem `not-carried`, and a
completion never asks a source for it. Every row reads the
compiled package; a document of the saga the database lacks, or stores in another version, is
`pending`. A row is
`{ key, category, gate, subject, status, level, remedy, message, link }`, with `field`, `source`,
`sagas`, `instances`, `place`, `candidates`, `conflicts` or `exclusion` where they apply. A map row
of a place has `place: true` and the source that owns it.

A stored map the saga composes reads its live placements through `liveMapIntegrity`. Each
composition entry it places fewer times than it asks for is a row `placement:<map>:<entity>` of the
visual gate, and each blocker of the integrity contract a row `integrity:<map>:<ref>` of the spatial
gate. `candidates` of `buildReport` are the `visual` outputs of the procedural run of the same
revision. A row is `pending` while a current candidate draft holds the map (`state: 'draft'`, the
population open, its run current and `ready`); a placement row also needs the draft to place the
whole count. The `map:<map>` row names the live check and the candidate.

`graphs` holds `narrative`, `gameplay` and `composition`, each `{ nodes, edges }`. A node is
`{ id, kind, label, status, source, link }`: a definition id, `saga:<code>`, `dialogue:<code>` or
`instance:<code>`. An edge is `{ from, to, type }`, with `count` on a `composes` edge.

| Graph         | Edge types                                                                                                                                                                                                                |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `narrative`   | `starts`, `offers`, `provides`, `unlocks`, `collect`, `kill`, `talk`, `reward`, `greets`                                                                                                                                  |
| `gameplay`    | `map`, `place`, `composes`, `carries`, `runs`, `drops`, `dead-state`, `offers`, `provider`, `objective`, `reward`, `sells`, `prices`, `crafts`, `consumes`, `buys-back`, `burns`, `lists`, `triggers`, `summons`, `shows` |
| `composition` | `owns`, `place`, `composes`, `shares`, `in world`, and the reference field of an entity to an item                                                                                                                        |

| Level      | Means                                |
| ---------- | ------------------------------------ |
| `error`    | Blocks its gate                      |
| `warning`  | Needs attention; blocks nothing      |
| `pending`  | The publication writes it            |
| `excluded` | Left out on purpose, with the reason |
| `ok`       | Ready, or a dependency that exists   |

| Status                 | Means                                                                         |
| ---------------------- | ----------------------------------------------------------------------------- |
| `foundation`           | The foundation defines it                                                     |
| `defined`              | This saga defines it                                                          |
| `shared`               | Another saga defines it, or shares it                                         |
| `missing-definition`   | A semantic definition or a stored document is missing                         |
| `missing-binding`      | The item has no runnable catalog binding                                      |
| `missing-object-layer` | The binding names a definition that is missing, a draft or archived           |
| `missing-render`       | No active render and no valid candidate, or no atlas for the active render    |
| `invalid-render`       | A render candidate fails its contract, or carries another item id             |
| `stale-render`         | A render candidate of another revision or of an outdated draft                |
| `fallback`             | A valid fallback render the publication binds: a quality warning              |
| `missing-map`          | The map is not stored                                                         |
| `missing-placement`    | A composed entity or a provider stands on no map                              |
| `missing-provider`     | A quest or an action has no chosen provider                                   |
| `missing-dialogue`     | A dialogue group or a quest talk mapping is missing                           |
| `missing-relationship` | An objective, a talk or a provider has nothing behind it                      |
| `unused`               | No valid gameplay path uses it: a warning; for an item, no render is required |
| `invalid-capability`   | The runtime cannot run a capability: a handler, a market, a policy            |
| `invalid`              | Content that breaks a rule, or a stored document that differs                 |
| `pending`              | Pending publication: the publication writes it                                |
| `ready`                | Ready                                                                         |
| `published`            | Published by its map population                                               |

The gates, in order, are `metadata`, `composition`, `narrative`, `gameplay`, `items`, `economy`,
`input`, `visual`, `spatial`, `integration` and `runtime`. The metadata gates are `metadata`,
`composition`, `narrative`, `gameplay`, `economy` and `input`
([The completeness report](../explanation/saga-engine.md#the-completeness-report)).
A gate is `blocked` when a row of it is an error, else `warning` when a row is a warning, else
`pending` when the publication still writes a row, else `pass`. Only an error blocks: a warning gate
needs attention, such as a fallback render, and never stops a run.

| Remedy     | Means                                                 |
| ---------- | ----------------------------------------------------- |
| `generate` | A generation or a map population makes it             |
| `decide`   | A moderator chooses                                   |
| `prepare`  | The validation stores the definition its source holds |
| `broken`   | A reference names nothing on this host                |
| `publish`  | The publication writes it                             |
| `sync`     | Synchronize the saga                                  |
| `excluded` | Left out on purpose                                   |

## Contract coverage

Each Quest and Action field of the runtime model, through the content pipeline:

| Field                                                                  | Schema (`cyberia-content`)      | Generator stage                  | Compiler                              | Runtime model   | Editor                         |
| ---------------------------------------------------------------------- | ------------------------------- | -------------------------------- | ------------------------------------- | --------------- | ------------------------------ |
| Quest `code`, `title`, `description`                                   | `id`, `name`, `description`     | quests                           | slug, name, description               | `CyberiaQuest`  | Action Engine                  |
| Quest `prerequisiteCodes`, `unlocksQuestCodes`                         | `prerequisites`, `unlocks`      | quests                           | slugs                                 | `CyberiaQuest`  | Action Engine                  |
| Quest `steps[].id`, `description`                                      | `steps[]`                       | quests                           | as is                                 | `CyberiaQuest`  | Action Engine                  |
| Quest objective `type`, `itemId`, `quantity`                           | `type`, `target`, `quantity`    | quests                           | a character target becomes its skin   | `CyberiaQuest`  | Action Engine                  |
| Quest `rewards[]`                                                      | `rewards[]`                     | quests                           | item slugs                            | `CyberiaQuest`  | Action Engine                  |
| Quest source map and cell                                              | forbidden                       | forbidden                        | null                                  | `CyberiaQuest`  | Synchronization                |
| Quest `revision`                                                       | —                               | —                                | —                                     | `CyberiaQuest`  | Each save                      |
| Action `code`, `label`                                                 | `id`, `name`                    | actions                          | slug, name                            | `CyberiaAction` | Action Engine                  |
| Action `dialogCode`, `questDialogueCodes`                              | `provider`, quest `talk`        | dialogues                        | `default-<skin>`, `quest-talk-<code>` | `CyberiaAction` | Action Engine, synchronization |
| Action `shopItems[]`                                                   | `shop[]`                        | actions                          | item, price, quantity                 | `CyberiaAction` | Action Engine                  |
| Action `craftRecipes[]` with `fee`                                     | `recipes[]`                     | actions                          | outputs, ingredients, time, fee       | `CyberiaAction` | Action Engine                  |
| Action `storageSlots`                                                  | `storageSlots`                  | actions                          | as is                                 | `CyberiaAction` | Action Engine                  |
| Action `buybackItems`, `burnItems`                                     | `buyback`, `burn`               | actions, with the economy policy | slugs                                 | `CyberiaAction` | Action Engine                  |
| Action `market` (`marketCode`, `selection`, `itemIds`, `listingModes`) | `market` of a foundation market | actions, with the markets        | slugs                                 | `CyberiaAction` | Action Engine                  |
| Action source map and cell                                             | forbidden                       | forbidden                        | null                                  | `CyberiaAction` | Synchronization                |
| Saga `mapCodes`                                                        | map definitions                 | maps                             | slugs                                 | `CyberiaSaga`   | Package                        |
| Saga `placeCodes`                                                      | `places`                        | —                                | slugs                                 | `CyberiaSaga`   | Package                        |

The objective types and the action capabilities come from the runtime contract (`QUEST_STEPS_TYPES`
and `ACTION_CAPABILITIES` of `SharedDefaultsCyberia.js`): `collect`, `talk` and `kill`; `shop`, `craft`,
`storage`, `market`, `buyback`, `burn`, `talk` and `quest-talk`. The content rules
also check the quest graph: an unlock is a prerequisite of the quest it unlocks, a prerequisite of
the same saga unlocks the quest it gates, no chain of prerequisites loops, and a kill targets a
character that spawns as a bot. The dialogue moods come from the runtime contract too.
