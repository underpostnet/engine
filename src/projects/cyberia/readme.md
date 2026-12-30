<div align="center">

  <img src="https://www.cyberiaonline.com/apple-touch-icon-precomposed.png" alt="CYBERIA Network Object Layer Engine"/>

<h1>CYBERIA</h1>

**Network Object Layers**

_Stackable Rendering Layers as a Unified Tokenized Reality_

</div>

<!-- Tech stack -->
<div align="center">

<a target="_top" href='https://download.rockylinux.org/pub/rocky/9/'><img alt='rockylinux' src='https://img.shields.io/badge/Rocky Linux v9.8-100000?style=flat&logo=rockylinux&logoColor=white&labelColor=10b981&color=727273'/></a> <a target="_top" href='https://www.npmjs.com/package/npm?activeTab=versions'><img alt='npm' src='https://img.shields.io/badge/npm v11.6.2-100000?style=flat&logo=npm&logoColor=white&labelColor=CB3837&color=727273'/></a> <a target="_top" href='https://nodejs.org/download/release'><img alt='nodedotjs' src='https://img.shields.io/badge/node v24.15.0-100000?style=flat&logo=nodedotjs&logoColor=white&labelColor=5FA04E&color=727273'/></a> <a target="_top" href='https://pgp.mongodb.com/'><img alt='mongodb' src='https://img.shields.io/badge/mongodb_server v7.0-100000?style=flat&logo=mongodb&logoColor=white&labelColor=47A248&color=727273'/></a>

</div>

<!-- CI/CD and health -->
<div align="center">

[![Node.js CI](https://img.shields.io/github/actions/workflow/status/underpostnet/engine-cyberia/docker-image.engine-cyberia.ci.yml?branch=main&label=Node.js%20CI)](https://github.com/underpostnet/engine-cyberia/actions/workflows/docker-image.engine-cyberia.ci.yml) [![Test](https://img.shields.io/github/actions/workflow/status/underpostnet/engine-cyberia/coverall.cyberia.ci.yml?branch=main&label=Test)](https://github.com/underpostnet/engine-cyberia/actions/workflows/coverall.cyberia.ci.yml) [![Coverage Status](https://coveralls.io/repos/github/underpostnet/engine-cyberia/badge.svg?branch=main)](https://coveralls.io/github/underpostnet/engine-cyberia?branch=main) [![Socket Badge](https://socket.dev/api/badge/npm/package/cyberia/4.5.0)](https://socket.dev/npm/package/cyberia/overview/4.5.0)

</div>

<!-- Distribution and package -->
<div align="center">

[![Version](https://img.shields.io/npm/v/cyberia.svg)](https://www.npmjs.com/package/cyberia) [![Downloads](https://img.shields.io/npm/dm/cyberia.svg)](https://www.npmjs.com/package/cyberia) [![jsDelivr](https://data.jsdelivr.com/v1/package/npm/cyberia/badge)](https://www.jsdelivr.com/package/npm/cyberia) [![License](https://img.shields.io/npm/l/cyberia.svg)](https://www.npmjs.com/package/cyberia)

</div>

Cyberia is an MMORPG extension built on the Underpost Platform. The platform owns the
toolchain, deployment surface, PWA delivery, and base infrastructure. Cyberia adds a three-service MMO
runtime: `engine-cyberia`, `cyberia-server`, and `cyberia-client`.

`engine-cyberia` is the **sidecar-backed data layer**: a Node.js sidecar that owns content,
validation, persistence, the gRPC/REST data services, and asset metadata. It backs the authoritative
Go server and the WASM client with data — it does not run the simulation or the presentation.

---

## Ecosystem at a glance

```text
                         ┌───────────────────────────────────────────────┐
                         │              UNDERPOST PLATFORM               │
                         │  toolchain · deploy · PWA build · static      │
                         │  delivery · cluster/image/db · monitoring     │
                         │                                               │
                         │   underpost CLI  ──▶  builds & deploys all    │
                         └───────────────────────────────────────────────┘
                                            │  hosts / delivers
                                            ▼
   ╔═══════════════════════════════ CYBERIA MMO ═══════════════════════════════════╗
   ║                                                                               ║
   ║   ┌──────────────────┐   gRPC    ┌──────────────────┐   WebSocket             ║
   ║   │  engine-cyberia  │ ────────▶ │  cyberia-server  │ ───────────┐            ║
   ║   │     (Node.js)    │           │       (Go)       │            │            ║
   ║   │                  │           │                  │            ▼            ║
   ║   │ content          │           │ authoritative    │    ┌──────────────────┐ ║
   ║   │ validation       │           │ simulation       │    │  cyberia-client  │ ║
   ║   │ persistence      │           │ world tick       │    │    (C / WASM)    │ ║
   ║   │ gRPC/REST data   │           │ AOI replication  │    │                  │ ║
   ║   │ asset metadata   │           │                  │    │ rendering        │ ║
   ║   └──────────────────┘           └──────────────────┘    │ input            │ ║
   ║            │                                             │ prediction       │ ║
   ║            └──────────────── REST (content/assets) ─────▶│ presentation     │ ║
   ║                                                          └──────────────────┘ ║
   ╚═══════════════════════════════════════════════════════════════════════════════╝

   One source of truth per concern:
     content & world config ── engine-cyberia
     real-time world state  ── cyberia-server
     presentation & input   ── cyberia-client
```

---

## 1. Toolchain and base infrastructure

Underpost Platform is the operational backbone and the source of truth for deploy IDs, runtime
selection, host/path layout, generated client assets, and environment resolution.

| Area            | What it owns                                                                         |
| --------------- | ------------------------------------------------------------------------------------ |
| Toolchain       | `underpost` CLI, build, deploy, release, metadata, secrets, environment selection    |
| Infrastructure  | bare metal, LXD, Kubernetes, K3s, kubeadm, images, SSH, runners                      |
| Data operations | MongoDB, MariaDB where needed, backups, cron, monitoring                             |
| Delivery        | static build, SSR views, PWA packaging, service worker generation, host/path routing |

`underpost` is the shared control surface for everything infrastructural. Cyberia-specific work belongs
in the `cyberia` CLI, never in parallel platform commands. When a concern already exists in `underpost`,
reuse it instead of forking a Cyberia variant.

---

## 2. PWA workflow

Every deployed client ships as a static application shell with PWA support. The pipeline has exactly two
inputs:

- the deploy `ssr` configuration in `underpost.config.dd-*.js` (or `conf.ssr.json`)
- the service worker source in `src/client/sw/CoreServiceWorker.js`

Everything else — `index.html` pages, `sw.js`, the precache list — is **generated** during the client
build. Treat them as outputs only; never hand-edit them.

Runtime service-worker behavior:

| Request       | Strategy                         |
| ------------- | -------------------------------- |
| static assets | stale-while-revalidate           |
| API `GET`     | network-first + short cache      |
| API mutations | network-only + background replay |
| navigation    | network-first + fallback shells  |

Fallback selection: offline network → offline fallback view; origin/server failure → maintenance
fallback view. Only fallback-marked views are guaranteed precached.

---

## 3. Cyberia MMO extension

### Responsibility split

| Service          | Owns                                                                      | Must not own                                  |
| ---------------- | ------------------------------------------------------------------------- | --------------------------------------------- |
| `engine-cyberia` | content, validation, persistence, gRPC/REST data services, asset metadata | authoritative simulation, render policy       |
| `cyberia-server` | authoritative simulation, world tick, gameplay mutation, AOI replication  | content authority, presentation metadata      |
| `cyberia-client` | rendering, input, prediction, interpolation, presentation                 | authoritative world state, gameplay authority |

Two boundaries are non-negotiable:

- Do not move authoritative logic into the client.
- Do not move content-authority logic into the Go runtime.

### Data flow

```text
engine-cyberia ──gRPC──▶ cyberia-server ──WebSocket──▶ cyberia-client
engine-cyberia ──REST──────────────────────────────▶ cyberia-client
```

### `engine-cyberia` as the sidecar-backed data layer

`engine-cyberia` is the only Cyberia service that owns content-backed data and asset metadata.

- Boot-time world configuration flows from `engine-cyberia` to `cyberia-server` over gRPC `GetFullInstance`.
- Client-facing assets, object layers, dialogues, and presentation hints flow from `engine-cyberia` to `cyberia-client` over REST.
- Simulation never migrates into the sidecar, and presentation policy never migrates out of the client.

### Runtime / health model

Three supervised processes run in parallel, each with its own monitor and reconnect loop. Gameplay is live only when all three are healthy at once.

```text
        ┌──────────────────────────────────────────────────────────────┐
        │                    SUPERVISION (parallel)                    │
        │                                                              │
        │   engine-cyberia        cyberia-server        cyberia-client │
        │   ┌────────────┐        ┌────────────┐        ┌────────────┐ │
        │   │  monitor   │        │  monitor   │        │  monitor   │ │
        │   │ +reconnect │        │ +reconnect │        │ +reconnect │ │
        │   └─────┬──────┘        └─────┬──────┘        └─────┬──────┘ │
        │         │                     │                     │        │
        │         └──────────┬──────────┴──────────┬──────────┘        │
        │                    ▼                     ▼                   │
        │            all three up & connected?                         │
        └────────────────────────────┬─────────────────────────────────┘
                                      │
                ┌─────────────────────┼─────────────────────┐
                ▼                     ▼                     ▼
          ┌───────────┐        ┌───────────┐         ┌───────────┐
          │  HEALTHY  │        │ DEGRADED  │         │  STANDBY  │
          │ all 3 up  │        │ ≥1 service│         │ gameplay  │
          │ gameplay  │        │ reconnect-│         │ paused    │
          │ live      │        │ ing / down│         │ until all │
          │           │        │           │         │ 3 healthy │
          └───────────┘        └───────────┘         └───────────┘
```

| State      | Meaning                                                              |
| ---------- | -------------------------------------------------------------------- |
| `healthy`  | all three Cyberia services are up and connected                      |
| `degraded` | at least one service is reconnecting or unavailable                  |
| `standby`  | gameplay is paused because the full three-service set is not healthy |

---

## User commands

Use `underpost` for platform, infrastructure, build, and deploy. Use `cyberia` for MMO content and
extension workflows. Both share the same helpers — never duplicate config, env, or path logic.

### Platform (underpost)

```bash
# Bootstrap a new app (local app serves on http://localhost:4001)
underpost new app-name

# Build the client bundle / static + PWA output
underpost client
npm run build            # node bin client

# Deploy and operate
underpost deploy <deploy-id>
underpost monitor
```

### Cyberia (cyberia) — `bin/cyberia.js`

| Group          | Command                                  | Purpose                                                  |
| -------------- | ---------------------------------------- | -------------------------------------------------------- |
| `ol`           | `cyberia content object-layer [item-id]` | ObjectLayer import, procedural generation, atlas/sprite  |
| `instance`     | `cyberia instance [instance-code]`       | export / import / drop a Cyberia instance and its data   |
| `client-hints` | `cyberia instance hints [instance-code]` | per-instance presentation hints (palette, camera, icons) |
| `chain`        | `cyberia chain <sub>`                    | Hyperledger Besu + ERC-1155 ObjectLayerToken lifecycle   |
| `run-workflow` | `cyberia run-workflow <name>`            | named maintenance/build scripts from `scripts/`          |

Common examples:

```bash
# Object layer content
cyberia content object-layer hatchet,sword --client-public --import # import specific items from the asset tree
cyberia content object-layer --client-public --import-types skin    # batch import by type (or: all)
cyberia content object-layer hatchet --to-atlas-sprite-sheet        # build atlas sprite sheet
cyberia content object-layer --drop --client-public                 # drop data and asset folders

# Instance data
cyberia instance snapshot FOREST --export ./backup
cyberia instance snapshot FOREST --import ./backup
cyberia instance snapshot FOREST --drop

# Presentation hints
cyberia instance hints cyberia-main --seed-defaults

# Chain / token lifecycle
cyberia chain deploy --chain-id 777771
cyberia chain status
cyberia chain register / mint / transfer / burn / pause / unpause

# Content artifact (the cyberia-content checkout or CYBERIA_CONTENT_ROOT)
cyberia content status
cyberia content audit --dev
cyberia content import --dev
cyberia content import --saga <saga-code> --dev
cyberia content import --saga <saga-code> --instance <instance-code> --dev
cyberia content saga list --dev
cyberia content saga check <saga-code> --dev
cyberia content workspace import --dev
cyberia content workspace reset --confirm <deploy-id> --dev
cyberia instance list --dev

# Content lifecycle across the hosts of a deployment
cyberia content lifecycle start --saga <saga-code>
cyberia content lifecycle doctor <cycle-id>
cyberia content lifecycle handoff <cycle-id>

# Product repositories: build, pin in the deployment lock, publish
cyberia release build --node-name <node> --commit
cyberia release lock --commit
cyberia release publish --channel public

# Named workflows
cyberia run-workflow build-server-dashboard
```

### Run the MMO services

One terminal per process, with the development env of each world:

```bash
cyberia debug                                  # list the processes
cyberia debug engine-cyberia                   # Node.js data/content services
cyberia debug gateway                          # the game origins, routed by world path
cyberia debug cyberia-server /                 # Go authoritative simulation, one world
cyberia debug cyberia-client / --build         # C / WASM presentation, built first
```

---

## Operational guardrails

- Prefer one source of truth for config, deploy IDs, runtime selection, startup behavior, and generated assets.
- Reuse existing helpers and conventions instead of creating parallel implementations.
- Do not duplicate parsing, env resolution, or path normalization logic across modules.
- Treat generated artifacts (`sw.js`, static pages, atlases, README, manifests) as outputs only.
- Host-level changes must be idempotent, reversible, and explicit; validate before mutating; keep
  orchestration scripts safe to rerun.
- `engine-private/` is a private external dependency. Reference it only as private input; never assume
  its contents exist locally.
