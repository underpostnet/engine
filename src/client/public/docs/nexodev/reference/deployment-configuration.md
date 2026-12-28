# Deployment configuration and descriptors

A production workload pod reads one immutable ConfigMap and one immutable Secret, both named by its deployment
descriptor. It clones no repository and holds no GitHub credential. This page lists what each class of
configuration is, where it lives, and what the descriptor records.

## Configuration classes

`packages/underpost-cli/src/server/runtime/config-guard.js` holds the one allowlist. A path outside it is never
published, and a credential in an allowlisted file refuses the publication.

| Class     | Paths                                                                                            | Source                                          | Reaches the pod as                  |
| --------- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------- | ----------------------------------- |
| runtime   | `conf/<id>/conf.*.json`, `conf/<id>/package.json`, `replica/<id>-*/conf.*.json`                  | `engine-<id>-config-private` at an exact commit | the ConfigMap                       |
| generated | `conf/<id>/client-bundle.json`                                                                   | the bundle the deploy publishes                 | the ConfigMap                       |
| secret    | `.env*` and `*.env` files, keys, key files, passwords, `scopes/`, `users/`, `nodes/`, `secrets/` | the encrypted store of engine-private           | the Secret (environment files only) |
| host      | every other path: `deploy/`, `build/`, `instances/`, `docker-compose/`, `storage*.json`          | engine-private                                  | never                               |

A secret written into a runtime file is a finding by path, line and rule: a private key, a provider token, a URL with
a password, or a literal written to a sensitive name. `env:NAME` references, `${NAME}` placeholders, Kubernetes
object names and version ranges are not findings. No finding prints the value.

## The publishers

`node bin/build <id> --conf [--dry-run] [--expect-head <commit|empty>]` publishes the runtime files of the deploy at
the HEAD of engine-private to `engine-<id>-config-private`. `node bin/build <id> --channel private --source-sync
[--dry-run] [--expect-head <commit|empty>]` publishes the assembled template to `engine-<id>-private`. Both run one
publisher:

- The destination must exist, be private, not be archived, answer under its own name and have the role of its name.
- It writes the branch `PUBLICATION_BRANCHES` names for that role (`main`), never the default branch of the moment.
  `--branch <name>` names another branch channel; `private-release publish-control-plane` and `plan` take the same
  option.
- It builds the whole projection in a scratch repository and index: no checkout, index or local ref changes.
- The new commit has the observed remote head as its parent, and records `Underpost-Source`,
  `Underpost-Generator` (the engine commit that ran it) and `Underpost-Role` trailers.
- It pushes `<commit>:refs/heads/<branch>` as a plain fast-forward: no force, mirror, tag, delete or prune. A remote
  that moved rejects it. `--expect-head` must equal the remote head; a branch that does not exist needs `empty`. A dry
  run prints the value to give.
- It refuses credential paths (plaintext `.env*`, key files), credential content (configuration) or a gitleaks finding
  (source), and a push that would start a workflow that writes outside the repository.

`node bin private-release publish-control-plane --branch <branch> [--dry-run]` publishes the tracked files of one
committed engine commit, without the excluded paths of its projection (`.github`), to that branch of
`engine-control-private` (role `control-plane-source`) through the same publisher. Only the authority runs it.

- `--branch` is required: it never infers a branch.
- A publication takes `--expect-head <commit|empty>` and `--source-commit <commit>` from the dry run. HEAD must be that
  commit, and the checkout must be clean.
- The commit need not be in the public engine: a private release does not wait for a public pull request.
- An unchanged projection publishes nothing (`unchanged`).
- `--receipt <file>` writes the receipt to a new file and signs it with the master key (`--master-key`, else the linked
  one), SSH namespace `underpost-control-plane`.

The receipt names the destination, branch, role, source (with the source tree of a control-plane publication), the
projection version and its excluded paths, generator, remote and expected head, tree id, file count,
added, modified and removed paths, the scan with its tool and config digest, the workflows a push starts, and the new
head. No command creates, renames, archives, deletes or changes the visibility of a repository: the operator does it.

## The sealed environment

`node bin secret setup --env <env> --args workload=<id>` seals the environment of every consumer of the workload into
the existing SOPS store and its `.sops.yaml` recipients. Each consumer has its own per-deploy Secret of
`NAMESPACE_RESOURCES`:

| Consumer              | Source files                                     | Encrypted file                                     | Pods read it      |
| --------------------- | ------------------------------------------------ | -------------------------------------------------- | ----------------- |
| the workload          | `conf/<id>/.env.<env>*` and the replica overlays | `secrets/<env>/workloads/<id>.enc.yaml`            | mounted as files  |
| each custom instance  | `conf/<id>/instances/<instance>/env/<env>.env`   | `secrets/<env>/workloads/<id>-<instance>.enc.yaml` | through `envFrom` |
| the data-release Jobs | `conf/<id>/.env.<env>` and its `.oci` overlay    | `secrets/<env>/releases/<id>.enc.yaml`             | through `envFrom` |

Each key is classified. The workload keeps the `runtime` and `app` keys of `CONFIG_OWNERSHIP` and the keys the product
catalog declares in `capabilities.environment.keys`, and drops the keys of the `host`, `cron`, `baremetal` and
`publishing` owners, except `DEFAULT_DEPLOY_ID`, `DEFAULT_DEPLOY_HOST` and `DEFAULT_DEPLOY_PATH`. An instance keeps
exactly the keys its runtime reads, as the catalog lists them in `capabilities.environment.instances.<runtime>`. The
data-release Jobs keep exactly the `data-release` scope of `SCOPE_ENTITLEMENTS` and the database names of the catalog.
Any other key is dropped when an owner or the catalog names it. A key nothing names, an instance without its file and a
runtime the catalog lists no keys for stop the seal; `--dry-run` names each key by class, per consumer, never a value.

Commit the files: the Git blob id of a file at an engine-private commit is the version a deploy references, with the
blob id of `secrets/.sops.yaml` at that commit as its recipient policy. A file that is not sealed to every recipient of
that policy stops the deploy. The blob id derives from ciphertext sealed with random nonces, never from a value. A new
value is a new commit and a new version; the previous version stays in the history and its Secret stays in the
cluster.

## Immutable objects

| Object    | Name                                     | Namespace     | Identity annotation             |
| --------- | ---------------------------------------- | ------------- | ------------------------------- |
| ConfigMap | `<id>-<env>-conf-<digest 16>`            | the workloads | `underpost.net/config-digest`   |
| Secret    | `<id>-<env>-env-<version 16>`            | the workloads | `underpost.net/secret-revision` |
| Secret    | `<id>-<env>-data-release-<version 16>`   | the releases  | `underpost.net/secret-revision` |
| Secret    | `<id>-<instance>-<env>-env-<version 16>` | the workloads | `underpost.net/secret-revision` |

`node bin deployment configure` creates them: the first three for a workload deployment, one Secret per instance for
an instance deployment. Each Secret also carries `underpost.net/secret-store` (`sops`), `underpost.net/secret-reference`
and `underpost.net/secret-recipients` (the blob id of the recipient policy). The data-release and instance Secrets hold
one key per variable.

Both are `immutable: true` and created with `kubectl create` from stdin: no manifest file, no command argument and no
`last-applied-configuration` annotation holds a value. An object of that name with the same annotation is reused;
any other refuses the deploy. The config digest covers the sorted paths and SHA-256 of the non-secret files only.

The pod mounts both, with its own annotations through the Downward API, as one read-only projected volume at
`/home/dd/configuration`. The ConfigMap carries `underpost/config.json`, the canonical manifest whose SHA-256 is its
digest; the Secret carries `underpost/secret.json`, its non-secret version. The pod annotations name the deployment,
the config digest, the Secret name, version and recipient policy, and the workload commit. The pod command runs
`underpost deployment check-pod /home/dd/configuration` first: it compares each mounted file with the manifest, the
Secret with the annotations, the image (`/home/dd/engine/.underpost-image.json`) with the workload commit, refuses a
host-only key in a mounted environment file and any repository or SOPS credential, and exits non-zero on a problem.
Only then does it copy the mount into `/home/dd/engine/engine-private` and run `underpost start <id> <env> --build
--run --skip-pull-repo-base --skip-pull-private-repo --bundle <reference>`. A production pod refuses any clone. A
production manifest without a descriptor is refused.

`deployment configure` reads `engine-<id>-config-private` at the tip of `main` and refuses it unless its
`Underpost-Source` is the engine-private commit the deployment resolved.

An instance pod reads its environment only through `envFrom` of its immutable Secret, never `underpost-config`. Its
annotations name the deployment, `underpost.net/component: instance`, the Secret name, version, recipient policy and
key names, and the product commit. Before its process it runs `underpost deployment check-pod /home/dd/configuration`,
which reads the annotations through the Downward API and refuses a missing Secret key, a host-only key and any
repository or SOPS credential. `deployment verify` checks that each container runs the image digest of the descriptor
and that the pod reads no other Secret. A Release Job reads the data-release Secret of its engine deployment
(`--deployment`, or the newest verified one), runs as the service account `underpost-release`, which holds no role, and
mounts no service account token. Outside production, a Release Job and an instance still read their `app apply`
projection.

## Image build

`node bin deployment build <deployment>` builds the image of a resolved deployment on the control host:

1. It writes each source at its exact commit into a staged context with `git archive`: no `.git`, and every `.env*`
   file removed and listed. A workload stages its workload source and the release repositories its catalog `build`
   capability names, with the Dockerfile that capability names; an instance stages its product repository with its own
   Dockerfile. No checkout of the host changes.
2. It refuses a Dockerfile that clones, fetches, calls GitHub, mounts a build secret or declares a credential
   argument, and a context with a credential path, a link outside it or a gitleaks finding. The scan uses the
   `.gitleaks.toml` of the control-plane checkout: a source never names its own rules.
3. It records the `distribute` intent, then builds with no build secret and `--pull=never`.
4. It checks the local image before any other node gets it: the environment, labels and history of its configuration,
   and every path of every layer, a file a later layer deletes included. It refuses a credential path; the public CA
   certificates of the OS packages are the one exception.
5. It writes a CycloneDX 1.5 SBOM (RPM and npm packages) and an in-toto statement with an SLSA v1 provenance predicate:
   subject = the image digest; dependencies = the source commits and trees, the control-plane commit of the CLI, the
   base image digests and the lockfile digests; builder = the control host and the Podman and Underpost versions. No
   SLSA level is claimed. Both and the scan report are stored in `<state root>/lifecycle/images/<image>/<digest>/`.
6. It loads the image into each workload node and records `built` and `distributed` with the digest each node reports.

## Release group

`node bin deployment group-plan <id>` writes one release group in `<state root>/lifecycle/release-groups/<id>/<env>/`:
an append-only record that references the deployment descriptors of the engine, the server and the client, and records
the data-release Jobs and the content release. Each step records its intent (`group-step --begin`) and its result
(`--done` or `--failed`). A step begins only when the steps it depends on are done, in the order the deploy scripts
need:

| Step                                                       | Depends on                                        |
| ---------------------------------------------------------- | ------------------------------------------------- |
| `engine.resolved` → `built` → `distributed` → `configured` | the previous step                                 |
| `data.runtime-indexes` (cannot be undone)                  | `engine.configured`, and a recorded restore point |
| `content.candidate`                                        | `data.runtime-indexes`                            |
| `engine.candidate-ready`                                   | `content.candidate`                               |
| `content.promoted` → `engine.verified`                     | the previous step                                 |
| `server.resolved` … `server.configured`                    | the previous step                                 |
| `server.candidate-ready` → `promoted` → `verified`         | `server.configured` and `engine.verified`         |
| `client.resolved` … `client.verified`                      | the previous step                                 |

`group-plan --engine-first` writes a group for a target where no colour serves. There, `engine.candidate-ready` depends
on `data.runtime-indexes`, `content.candidate` on `engine.candidate-ready`, and `content.promoted` on
`content.candidate`: the candidate publishes its definitions to the Object Layer authority, which the engine serves.

`group-plan --skip-content-release` writes a group that keeps the content release that serves, with its live changes.
It has no content step: `engine.candidate-ready` depends on `data.runtime-indexes`, and `engine.verified` on
`engine.candidate-ready`. The group refuses `content.candidate` and `content.promoted`, and its state skips
`content-ready`.

The first value a step pins (control-plane commit, engine-private commit, image digests, configuration digest, Secret
revisions, content release) is the value of the group: a later component with another value is refused. A promotion
step (`engine.candidate-ready`, `content.promoted`, `server.promoted`, `client.promoted`) begins only when
`group-check` finds no difference: every component descriptor belongs to the group and matches its pins, and each data
step succeeded on the pinned image and data-release Secret. The group state derives from its steps: `planned`,
`resolved`, `built`, `distributed`, `configured`, `data-release-complete`, `content-ready`, `candidate-ready`,
`promoted`, `verified`. `group-recover` records `failed-before-*` when no step promoted anything and none cannot be
undone (a component whose deployment closed as `failed-before-*` promoted nothing), `rolled-back` when every promoted
component rolled back, `rollback-started` when each can, and
`recovery-required` otherwise: an open step of a deployment that is not closed, the runtime-indexes Job done, or a promoted component without a previous
verified deployment. A group that is `recovery-required` stays open and refuses the next plan. After you check it,
close it with `group-recover <id | group> --state <final state> --error <what you checked>`. The group is no transaction: it never claims to undo a data change. A writer that read an older
revision of the group is refused.

## Retention

`node bin deployment prune-plan <id> [--retention-days <n>]` is read-only. It lists the immutable ConfigMaps and
Secrets of the workload (metadata only) and the images the lifecycle store holds evidence of, and protects each one the
active or previous verified deployment, the serving verified release group or one of the two before it, an open
deployment, or a live
Pod, ReplicaSet, controller revision, Job or CronJob references. Without `--retention-days` nothing is eligible. The
last line is the plan digest. `node bin deployment prune-apply <id> --plan <digest>` reads everything again, refuses a
plan whose digest changed, and deletes only the eligible ConfigMaps and Secrets; it never deletes an image.

The images and artifacts of private releases follow one retention rule
([ADR 0047](../../underpost/adr/0047-a-private-release-keeps-three-releases-and-reclaims-the-rest.md)): it keeps the
active release (a pod runs it, or its group is the newest verified one), the rollback releases (the verified groups the
prune plan keeps before it) and the incoming release (an open group, or the newest release no group deploys yet). The
pod of a finished Job runs no release.
`node bin private-release prune <id> [--dry-run] [--active-only]` removes the OCI archives, source packs and checkouts
of every other release of the lifecycle store of this host, and the builder layer cache; the signed records stay.
`node bin image --prune --include-local [--active-only]` removes the images of every other release from each node
runtime.

## Private release

A production release of the private channel is one signed record in the lifecycle store of the control host:
`<state root>/lifecycle/releases/<id>/production/<release id>/`. `node bin private-release` runs its phases; each
phase writes its own file once, and no file changes after it is written.

| File                         | Written by              | Holds                                                                                                                                                                                                                                                                    |
| ---------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `plan.json`, `.sig`          | `plan`, `approve`       | the exact commit and tree of each source, the build profile, the dependency policy and its revision, lockfile digests, components with their build resources, nodes, the build node and its candidates, the execution contexts, live visibility, previous verified group |
| `sources/<name>.git`         | `acquire`               | each source at its commit, from its private remote or the signed control-plane bundle                                                                                                                                                                                    |
| `checkouts/<product>`        | `acquire`               | a detached worktree of each product: the trees the host stages of the deploy read through `UNDERPOST_RELEASE_SOURCES`                                                                                                                                                    |
| `acquired.json`              | `acquire`               | the commit, tree and bundle digest each source gave on the control host                                                                                                                                                                                                  |
| `contexts/<context id>/`     | `prepare-context`       | the host execution context of the product: the source tree with its locked packages, its Node runtime, the install log, the egress log and `receipt.json`; absent when the plan names no context                                                                         |
| `dependencies.json`          | `dependencies`          | each base image by tag, id and registry digest, the pinned Node archive, each lockfile with its packages and registries, the recorded limitations                                                                                                                        |
| `egress.jsonl`               | `dependencies`, `build` | one line per request of the egress proxy: time, method, host, port and decision                                                                                                                                                                                          |
| `images/<component>.oci.tar` | `build`                 | the OCI archive of each image                                                                                                                                                                                                                                            |
| `images/<component>.json`    | `build`                 | the plan digest and the receipt of each checked image: a build that stopped resumes after it                                                                                                                                                                             |
| `images/receipts.json`       | `build`                 | what the build node returns per image: digest, platform, archive size and SHA-256, sources, Dockerfile digest, inventory, resources and times                                                                                                                            |
| `images/builder-report.json` | `build`                 | the builder report of the build node                                                                                                                                                                                                                                     |
| `manifest.json`, `.sig`      | `build`                 | the plan fields and digest, the build (profile, policy revision, network, build node, cache, receipts and egress log digests, resolved dependencies), and per image its digest, platform, context, archive, SBOM and provenance digests, build node, resources and times |
| `reclaimed.json`             | `prune`                 | what a release prune removed and when: no other stage runs the release again                                                                                                                                                                                             |
| `transfers.jsonl`            | `transfer`              | one line per image and node: the archive SHA-256 and the digest the node reported                                                                                                                                                                                        |

- **Sources.** The source policy reads only the private repositories the plan names, on `github.com`, over HTTPS or
  SSH. A public-channel name, another host, a host alias, a local path or a repository outside the plan fails closed.
  It reads the effective URLs of every checkout: each fetch and push URL, `insteadOf` rewrites and submodule URLs. Git
  reads a source with no global, system or environment configuration. A public source repository is never a fallback.
- **Identities.** The control plane (`engine-control-private`) and the workload source (`engine-<id>-private`) are two
  identities. Their trailers are lineage: both must name one engine commit. The manifest is the release identity.
- **Dependencies.** The dependency policy is the `build.endpoints` (`[{ host, category }]`) and `artifacts.files` of
  the product catalog. A read is a read: the policy names no write endpoint, and no build step or dependency read gets
  a credential. The egress proxy lets HTTPS reach port 443 and plain HTTP `GET`/`HEAD` reach the policy hosts only.
  The dependency stage checks each lockfile of the sources. It checks the hosts of a lockfile only when the policy names
  an `npm-registry` endpoint: without one, the build installs no npm package.
- **Profiles.** `connected` (default) builds in a network namespace with the loopback interface only
  (`underpost-release` in the evidence), whose one way out is the egress proxy. `offline` builds with `--network none` and the dependency cache, mounted read-only at
  `/opt/underpost-deps`. Both pull no base image (`--pull=never`); each base must have the id the dependency step
  recorded.
- **Dockerfile rules.** Every profile refuses a publication and a base named by `latest` or no tag. `connected`
  refuses a download from a host outside the policy or with no `sha256sum` check in the same instruction, an OS package
  installation in a stage that pins no `baseurl` to a policy host, a downloaded script run by a shell, an npm install under a policy with no `npm-registry` endpoint, a mutating `npm install`, and Go settings that skip checksums or fetch module sources
  directly. `offline` refuses every network read. The staged CLI install is the one recorded exception: it resolves
  the CLI dependencies with no lockfile.
- **Signatures.** SSH signatures, namespace `underpost-release`, verified against the `release/allowed_signers` file of
  the config root of the control host. The CLI writes that file from the verified policy when it checks a signature. The
  plan needs the `release-approval` key of a person, and the manifest the `release-manifest-signing` key of the builder
  service ([Identity and authorization](identity-and-authorization.md)). Each phase refuses a policy that this host
  did not verify, and the CLI guard records its decision; the manifest records the actor, executor, approval and builder
  credentials and the policy revision in `build.authorization`.
- **Build node.** `plan --build-node auto|<node id>` selects one control or worker node whose document assigns
  `private-release-build` and that fits the plan. The dependency and build steps run there. On another node they run
  from a signed handoff of the plan and the acquired sources, and the control host checks each returned archive and
  receipt before it signs the manifest ([ADR 0046](../../underpost/adr/0046-a-private-release-builds-on-a-selected-build-node.md)).
- **Resources.** `capabilities.build.resources.<component>` of the catalog gives `memory`, `cpus`, `disk` and
  `timeoutMinutes` of one image build; each value it omits takes 4g, 2, 10g or 90. The plan records them in bytes and
  milliseconds. The images build one at a time, so a build node needs the largest image, with 15% of the builder filesystem kept free. The build node checks them before each image and prunes its layer cache first when the image does not fit; an image that still does not fit does not start.
- **Images.** The image digest is the manifest digest of the OCI archive: every store that loads the archive reports
  it.
- **Deployment.** `deployment plan --release <id>` and `deployment group-plan --release <id>` bind a descriptor and a
  group to the release. The descriptor takes its sources, configuration commit and image from the manifest; a group
  refuses a component of another release. A production Release Job runs its image as built and installs nothing.

## Deployment descriptor

Each deployment has one descriptor in the lifecycle store of the control host:
`<state root>/lifecycle/deployments/<id>/<env>/<deployment id>.json`, written atomically with a digest of its
canonical content. It holds references only.

| State                             | Recorded when                                                                                                                                                 |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `planned`                         | before any change; names the previous verified deployment                                                                                                     |
| `resolved`                        | the sources: from the release manifest, or the private control plane, its lineage, the workload source of the same engine commit, engine-private and products |
| `built`, `distributed`            | the image digest, and the digest each workload node reports                                                                                                   |
| `configured`                      | the ConfigMap and Secret exist                                                                                                                                |
| `applied`                         | before the rollout of the candidate colour                                                                                                                    |
| `ready`                           | every pod of the colour runs the digest and mounts the objects                                                                                                |
| `promoted`, `verified`            | the content release serves and the game server is ready                                                                                                       |
| `failed-before-host-change`       | no image reached a node                                                                                                                                       |
| `failed-before-kubernetes-change` | images on nodes, no Kubernetes object                                                                                                                         |
| `failed-before-promotion`         | immutable objects, no traffic                                                                                                                                 |
| `rollback-started`                | a failure from `applied` on                                                                                                                                   |
| `rolled-back`                     | traffic and content are restored and the previous pods verify                                                                                                 |
| `rollback-failed`                 | a step of the rollback failed; the rollback can start again                                                                                                   |
| `recovery-required`               | the observed state does not say what happened; only an operator moves it on                                                                                   |

Before a side effect the descriptor records an intent in `operations`: `distribute` before the images reach the
nodes, `configure` with the names of the objects before they exist. Its completing state, or a state that ends or
suspends the run, records its result. Writes are atomic and fsynced; one process at a time changes the records of a
deploy id (host lock `deployment-<id>-<env>`).

A placeholder example of the main sections:

```json
{
  "schema": 1,
  "deploymentId": "dep-20270101T000000000Z-0a1b2c",
  "deployId": "dd-example",
  "env": "production",
  "channel": "private",
  "state": "verified",
  "previous": { "deploymentId": "dep-20261231T000000000Z-3d4e5f", "image": "localhost/engine-example@sha256:<hex>" },
  "sources": {
    "engine": { "repository": "<owner>/engine-example-private", "commit": "<40 hex>" },
    "shared": { "repository": "engine-private", "commit": "<40 hex>" }
  },
  "configuration": {
    "source": { "repository": "<owner>/engine-example-config-private", "commit": "<40 hex>" },
    "digest": "<64 hex>",
    "configMap": { "name": "dd-example-production-conf-<16 hex>", "uid": "<uid>" },
    "secret": {
      "name": "dd-example-production-env-<16 hex>",
      "store": "sops",
      "reference": "workloads/dd-example",
      "revision": "<40 hex>",
      "recipients": { "path": "secrets/.sops.yaml", "revision": "<40 hex>" }
    }
  },
  "artifacts": {
    "image": {
      "reference": "localhost/engine-example@sha256:<hex>",
      "digest": "sha256:<hex>",
      "nodes": [{ "node": "<node>", "digest": "sha256:<hex>" }]
    },
    "bundle": { "reference": "<release>/<build>@sha256:<hex>" },
    "content": { "release": "<release id>" }
  },
  "rollout": { "colour": { "candidate": "green", "previous": "blue" }, "pods": [{ "name": "<pod>", "node": "<node>" }] }
}
```

## Commands

| Command                                                                          | Does                                                                     |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `node bin deployment plan <id> [--instance <family>] [--group <group>]`          | writes a `planned` descriptor and prints its id                          |
| `node bin deployment record <id \| deployment> --state <state> [...]`            | records a state and what it produced (`--bundle`, `--colour`, ...)       |
| `node bin deployment build <deployment> [--ssh-key-path]`                        | builds, checks and distributes the image; writes its SBOM and provenance |
| `node bin deployment configure <deployment> [--dry-run]`                         | creates the immutable ConfigMaps and Secrets                             |
| `node bin deployment verify <deployment> [--colour] [--dry-run]`                 | compares each pod with the descriptor                                    |
| `node bin deployment recover <id \| deployment> [--instance <family>]`           | closes a deployment whose run stopped, from its record and the cluster   |
| `node bin deployment show <id \| deployment> [--instance <family>]`              | prints a descriptor                                                      |
| `node bin deployment rollback-target <id>`                                       | prints the newest verified deployment                                    |
| `node bin deployment group-plan <id> [--engine-first]`                           | writes a release group and prints its id                                 |
| `node bin deployment group-step <group> --step <step> --begin\|--done\|--failed` | records one step of a release group                                      |
| `node bin deployment group-check <group>`                                        | prints what stops a promotion of the group                               |
| `node bin deployment group-restore-point <group> --reference --verified-by`      | records the verified restore point an irreversible step needs            |
| `node bin deployment group-show <id \| group>`                                   | prints a release group                                                   |
| `node bin deployment group-recover <id \| group> [--state --error]`              | closes a release group whose run stopped, or one an operator checked     |
| `node bin deployment prune-plan <id> [--retention-days]`                         | prints the read-only retention plan and its digest                       |
| `node bin deployment prune-apply <id> --plan <digest>`                           | deletes the eligible objects of an unchanged reviewed plan               |

`recover` reads the record and the cluster: the colour the traffic Service routes to, the pods of the candidate
colour and the objects an open `configure` intent names. Before any side effect it records the failure from the record;
after one it needs the observation. It records `failed-before-kubernetes-change` or `failed-before-promotion` for
what it sees did not happen. From `applied` on, when the serving colour is the candidate or the previous one and a
previous verified deployment exists, it records `rollback-started` and prints the previous deployment, colours,
content releases and image as `KEY=value` lines; `RECOVER_DEPLOYMENT=<deployment> ./deploy/dd-cyberia/sync-deploy.sh`
reads them and restores the previous descriptor. Anything else, an unreadable cluster included, is
`recovery-required`; an instance family from `applied` on is always `recovery-required`. `node bin deployment
check-pod <mount>` runs inside a production pod only. `node bin run instance --deployment <deployment>` rolls out the
candidate colour of an instance family and stops at `ready`; `node bin run instance-promote --deployment <deployment>`
promotes it and records `promoted`, and with `--rollback` routes each instance back to its previous
colour.

The private channel runbook runs them: [Release Cyberia to production from the private
channel](../../cyberia/how-to/release-to-production-from-the-private-channel.md).
