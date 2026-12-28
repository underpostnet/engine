# Server registry

The server registry is the list of the live game server processes and the worlds they serve. Each
process reports itself; discovery groups the replicas of one deployment into one logical endpoint.
The registry names what serves a world now. It owns no world, no universe, no profile and no
content.

---

## Reports

Each game server process reports to `POST /api/v1/cyberia-server-registry` at startup and every 20
seconds:

| Field          | Source                                                                     |
| -------------- | -------------------------------------------------------------------------- |
| `serverId`     | The process: the host name and a random suffix. A restart is a new process |
| `url`          | `CYBERIA_PUBLIC_URL`: the public origin and the base path of the world     |
| `instanceCode` | `INSTANCE_CODE`                                                            |
| `name`         | The name of the loaded instance                                            |
| `state`        | `ready`, or `draining` once the process stops taking sessions              |
| `seq`          | The number of the report in this process; it only rises                    |
| `build`        | A digest of the binary of the process: replicas of one build share it      |
| `releaseId`    | The content release its world was last built from; empty for the workspace |
| `worldVersion` | The version of the world it runs: the digest of its last world load        |
| `reloaded`     | The last reload request it ran: `{ id, ok, message }`                      |

The engine upserts the document of `serverId` only above its stored `seq`. A report that arrives late
answers `stale` and changes nothing, so a ready report still in flight never undoes a draining one, and
an older world version never overwrites a newer one.
A document expires 60 seconds after its last report (a TTL index on `lastSeen`); every read also
skips a document past that age.

`instance-build-manifest` writes `CYBERIA_PUBLIC_URL` to the server env from the deploy conf:
`https://server.cyberiaonline.com` for `/` and `https://server.cyberiaonline.com/test` for `/test` in
production. A process without it, or without `CYBERIA_SERVER_API_KEY`, stays off the registry.

### Validation and security

- The route guard checks `CYBERIA_SERVER_API_KEY` in constant time and fails closed. A client never
  holds the key.
- `url` is an https origin with an optional one-segment base path. The engine refuses credentials, a
  query, a fragment, a nested path, an IP literal, a single-label name and a cluster name
  (`.svc`, `.cluster.local`, `.local`, `.internal`). Outside production a loopback http origin
  passes, for the local stack.
- The engine dials registry endpoints only for a hot reload, and only these validated public URLs.
  Studio has no free-text server URL.
- Field lengths are capped, and the platform rate limit covers the route.

---

## Replicas and logical endpoints

Replicas of one deployment report one `url` and keep one document each. Discovery groups the live
processes by world and `url`:

| Live processes behind the endpoint | Status      | Takes new sessions |
| ---------------------------------- | ----------- | ------------------ |
| At least one `ready`               | `available` | Yes                |
| Only `draining`                    | `draining`  | No                 |
| None                               | absent      | No                 |

An endpoint also names its `build` when every live process behind it runs one, else `''`, and lists
the `releases` its processes serve. One release in that list means the replicas converged on it;
several mean a promotion still spreads (see [content releases](content-releases.md#serving-a-release)).

So `/` and `/test` show as two logical worlds whatever the replica count. A replica that restarts or
drains changes only its own document; the deployment stays available while another replica is
ready. The ticket endpoint issues a launch only for a world with an `available` endpoint
(`503` otherwise), so a draining endpoint is never offered for a new session.

---

## Reads

| Endpoint                                      | Access    | Answer                                                                          |
| --------------------------------------------- | --------- | ------------------------------------------------------------------------------- |
| `GET /api/v1/cyberia-server-registry`         | Public    | Logical endpoints: `instanceCode`, `url`, `name`, `status`, `ready`, `draining` |
| `GET /api/v1/cyberia-server-registry/servers` | Moderator | Every live process with its `serverId`, `state`, `seq` and times                |
| `GET /api/v1/cyberia-universe/instance/:code` | Public    | The universe of a world, with the best endpoint of each member                  |

The public reads hold no process name and no internal address.

The world selection of the portal reads the first endpoint once for each page of worlds. It never asks a game server:

| Registry                  | Card          | Play |
| ------------------------- | ------------- | ---- |
| `available`               | `Online`      | Yes  |
| `draining`                | `Maintenance` | No   |
| No endpoint for the world | `Offline`     | No   |
| No answer                 | `Unknown`     | Yes  |

With no answer, the launch decides: the ticket endpoint refuses a world that has no server.

---

## Hot reload

`reloadContentServers` triggers one hot reload per logical endpoint, at its public URL. The trigger
reaches one replica of the endpoint; the other replicas follow with their reload loop
(`ENGINE_GRPC_RELOAD_INTERVAL_SEC`). The instance editor triggers the endpoints of its instance and
shows the outcome of each one.

### World versions

The world version of an instance is the digest of everything a game server loads for it: the instance
(its maps, portals and spawn, never its layout cells), its conf, the revision of each map, its skills,
entity-type defaults, the definition each of its items is bound to, its economy, actions, quests and
markets. The world load sends it, and the engine computes the same digest from the database
(`worldVersion` in `instance-data.js`). A process that runs the version the database holds now runs the
current world. A process reports its version after its first load, so a process that starts after a
change loads that change before it takes a session.

### Reload requests

A reload request reaches one process, never one URL. The engine writes it on the document of the
process (`reload { id, mode }`); the answer to the next report of the process carries it until a report
names it in `reloaded`. The process runs each request once, then reports its new world version and the
outcome at once. A process that is busy with another reload leaves the request unrun, and the next
answer asks again. The engine never creates a document for a request: a process past its TTL is not
asked.

A saga publication asks for reloads this way (`requestWorldReloads` in `world-convergence.js`), after
the saga is stable, and never waits for an answer. The runtime of a world is derived from the
registry documents on each read (`worldRuntime`): nothing else stores it. A process is fresh while its
last report is younger than the TTL, whether or not the TTL monitor removed its document yet.

| Process status     | The process                                                              |
| ------------------ | ------------------------------------------------------------------------ |
| `ready`            | Reports in time, takes sessions and runs the version its world must run  |
| `draining`         | Takes no new session and ends after its players leave: it is never asked |
| `reload-requested` | Has a request it has not seen: it has not reported since the request     |
| `reload-pending`   | Reported since the request, with no outcome of it yet                    |
| `reload-failed`    | Reported that its last request failed                                    |
| `outdated`         | Runs another version, with no request open                               |
| `unverifiable`     | Reports no world version: its build is older than this contract          |
| `stale`            | Its last report is older than the TTL: it serves nobody                  |

| World status       | Its processes                                                            |
| ------------------ | ------------------------------------------------------------------------ |
| `awaiting-boot`    | None: the next process that starts loads the world as the database holds |
| `ready`            | Every live process is ready                                              |
| `partial`          | Some live processes are ready                                            |
| `reload-requested` | None is ready, and a request waits to be seen                            |
| `reload-pending`   | None is ready, and a request waits for its outcome                       |
| `loaded`           | None is ready, and each live process runs the version: they all drain    |
| `degraded`         | None is ready, and a process failed, is outdated or reports no version   |
| `stale`            | Every process stopped reporting                                          |

A process is ready only by its own report: never by a request, a URL or another replica. An endpoint
groups the processes of one URL and counts each status; it is converged only when each live process
that does not drain runs the version. A request id is `<publication>:<attempt>`: an outdated process,
a failed request and a request that waited three report intervals and a rebuild take the next attempt,
and an open request is never asked twice. A process of a world that did not change is never asked.

---

## Tests

| Test                                                 | What it proves                                                                                                                                                        |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/cyberia/unit/server-registry.test.js`          | The public endpoint validation                                                                                                                                        |
| `test/cyberia/unit/world-convergence.test.js`        | Each process status from its own report, each world status from its processes                                                                                         |
| `test/cyberia/integration/universe-registry.test.js` | Idempotent reports, late reports, replicas, drain, expiry, the guarded route, reload requests and the runtime of replicas, draining, silent, late and older processes |
| `cyberia-server/engine_client/registry_test.go`      | Ready then draining reports with rising sequence numbers, no report without a URL or key, one run of each reload request with its outcome and new world version       |
