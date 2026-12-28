# Source releases

How a product repository is released from an exact source revision: the source channel it is
fetched from, the source lock that pins the revision, the release profile that says what releasing
it means, and the two execution primitives a profile may use.

## Source channels

A source channel selects only the repository a revision is fetched from:

| Channel   | Product repository            | Engine source repository           |
| --------- | ----------------------------- | ---------------------------------- |
| `public`  | `underpostnet/<name>`         | `underpostnet/engine-<id>`         |
| `private` | `underpostnet/<name>-private` | `underpostnet/engine-<id>-private` |

The channel is provenance. It is never a lifecycle, an environment or a target: a release from
the private channel is a production release. One resolver names the product repository of a
channel:

```bash
underpost source-release repository underpostnet/cyberia-content --channel private
# underpostnet/cyberia-content-private
```

The engine pair is resolved in `deploy/lib/host.sh` (`engine_source_repo`), because it names the
repository that makes the CLI runnable.

A release resolves every repository to an exact 40-character revision before it runs. A branch
is never a release input.

## The source lock

A deployment repository pins the exact revision of every source it ships in `underpost.lock.json`.
A repository never pins itself, so the deployment repository holds the lock and pins all the others.

```json
{
  "lockVersion": 2,
  "sources": {
    "cyberia-content": {
      "repository": "underpostnet/cyberia-content",
      "revision": "04f978b0c3b704b22d29813d291fab1240cb1991",
      "artifact": { "digest": "sha256:6768c5c7…" }
    },
    "cyberia-server": {
      "repository": "underpostnet/cyberia-server",
      "revision": "70efab747c44561a9ec39874cfae0c24b96c2b38"
    }
  }
}
```

| Field            | Holds                                                                        |
| ---------------- | ---------------------------------------------------------------------------- |
| `lockVersion`    | The version of the document: `2`                                             |
| `sources.<name>` | One entry per repository, by repository name, in name order                  |
| `repository`     | The public `owner/name`; the source channel resolves the private counterpart |
| `revision`       | The exact 40-character commit                                                |
| `artifact`       | For a repository that builds an artifact: its `sha256` `digest`              |

A revision and a digest are the identity of a source. A version label is not: the revision fixes the
package version, and two builds of one version can differ. Repositories released together never share
a version number.

The lock names no channel: the same lock deploys from either channel. A reader refuses an unknown
field, a moving reference and a private repository name. `packages/underpost-runtime/src/release.js` reads,
writes and checks it; a product CLI writes it from its checkouts and checks an installed artifact
against it.

## Versions and identities

Each version-like identifier has one job:

| Identifier                                                  | Identifies                                                | Changes                                                             |
| ----------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------- |
| The Underpost version (`package.json`, `Underpost.version`) | A release of the Underpost toolchain and engine           | At an Underpost release: `underpost release` sets every copy        |
| A source revision                                           | The exact source of one repository                        | At each commit; the lock pins each repository on its own            |
| An artifact digest                                          | The exact bytes of an artifact                            | With the content: the revision and the digest are its identity      |
| A product package version                                   | A packed tarball                                          | Only for a distribution that needs one                              |
| A schema version                                            | A persisted format: a package, a layout, a record, a lock | Only when that format changes; a migration reads the version before |
| An algorithm version                                        | The rules a seed derives deterministic output from        | Only when the output for the same seed must change                  |

A version label never decides equality: a revision or a digest does. A digest or a fingerprint of the
inputs replaces a counter that only marks outputs as old. A product repository keeps its own release
model, and repositories released together never share a version number.

## Release profiles

| Profile               | Means                                                             | Credentials                 | Artifact            |
| --------------------- | ----------------------------------------------------------------- | --------------------------- | ------------------- |
| `application-release` | Source sync, configuration, image rollout and readiness           | The deploy's own            | Runtime image       |
| `data-release`        | Content built in a Release Job, ingested, validated and activated | The `data-release` Secret   | Content in MongoDB  |
| `container-release`   | An OCI image, pulled from CI or built on the host                 | Registry, where required    | OCI image digest    |
| `source-sync`         | The exact revision checked out on the node                        | Git, on the host only       | Filesystem snapshot |
| `package-release`     | A Core or Builder package: built, tested, packed and verified     | Publication, where approved | Package tarball     |

A product catalog names the profile of each repository in `releaseRepositories`. The build of a
repository stays in its own package scripts, Makefile and Dockerfile.

A `package-release` never deploys an application, and a publication never starts a deployment.

## Package projections

The Core, Runtime and Builder packages are npm workspaces of the engine. One product repository distributes the
three, each from the directory of its workspace (`repository.directory` of its manifest), and the channel resolver
names it like any product repository:

| Package                     | Workspace                    | Public repository        | Private repository               |
| --------------------------- | ---------------------------- | ------------------------ | -------------------------------- |
| `underpost`                 | `packages/underpost-cli`     | `underpostnet/underpost` | `underpostnet/underpost-private` |
| `@underpostnet/runtime`     | `packages/underpost-runtime` | `underpostnet/underpost` | `underpostnet/underpost-private` |
| `@underpostnet/pwa-builder` | `packages/pwa-builder`       | `underpostnet/underpost` | `underpostnet/underpost-private` |

A release records the engine commit it projects from and the revision of the projection, apart. The engine-source
pair of a deploy id (`engine-<id>-private`) is not the mapping of a package. `packages/underpost-cli/src/server/release/package-projection.js`
holds the table.

## The release lifecycle

`underpost run template-deploy` is the one lifecycle orchestrator. Besides its pull request and publish modes, it has
three stored plan modes that take the channel and the environment as two separate inputs. They are stages of a plan,
not [deployment operations](../reference/cluster-lifecycle.md#deployment-targets-and-operations):

```bash
underpost run template-deploy --plan --channel private --env validation --all-configs
underpost run template-deploy --execute --plan-id <plan-id> [--build-images]
underpost run template-deploy --deploy-plan --plan-id <plan-id> --deploy-id <deploy-id> --env validation
```

| Mode            | Does                                                                                                                                                          | Writes                                    |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `--plan`        | Resolves every source to its revision through the channel, plans each deploy from its catalog, lists every stage and what it writes                           | The plan record in the state root         |
| `--execute`     | Refuses a stale plan, then runs the local stages: deploy manifests and their diff, image build contexts, local images, package dry runs, the release manifest | A run directory of the plan; local images |
| `--deploy-plan` | Checks a validation deployment: a plan for validation from a clean commit, a run that built the image, a validation target                                    | Nothing                                   |

The plan id is the digest of its inputs; a commit, a working-tree change, a lockfile or a catalog change makes a new
plan. A blocked plan (an incomplete dependency plan, a stale image lockfile) does not execute. The private channel
applies to `validation` only here: a release from the private channel is a production release, and a production
release is a separate request. Publication and production deployment are never stages of this lifecycle.

## The release workspace

A data release builds from a workspace the host fetches into the release store
(`UNDERPOST_RELEASE_STORE`, `/home/dd/release-store` by default):

| Path                        | Holds                                                   |
| --------------------------- | ------------------------------------------------------- |
| `<release-id>/release.json` | What the release is built from: source, channel, inputs |
| `<release-id>/source/`      | The source at exactly its revision, with its history    |
| `.engine/`                  | The engine a Release Job runs                           |

The fetch passes the Git credential in the child environment and configures no remote, so the
workspace holds no credential. The workspace is read only from the moment it exists. A retry of
the same release reuses it; another revision needs another release id.

The store is a cache of exact revisions, and only the host writes it. After a release commits, the
host removes every workspace but that release's; a release that needs its workspace again fetches
the same revision:

```bash
underpost source-release prune <release-id>
```

## The Release Job

A release that runs in the cluster runs in a `batch/v1` Job, never in a serving pod. The Job:

- runs one command of the product CLI once, with no retry of its own: the catalog of the deployment must name it,
  and `node` gets it as arguments that no shell parses;
- runs as the workload of its deployment: the ServiceAccount `<deploy-id>-release` with no role and no API token, a
  projected token for the policy audience, and the trust files of the host read only;
- runs the deployed image, pinned to the node that holds the release store;
- runs the engine revision the deploy runs, not the CLI its image was published with: the host
  stages the tracked files of that revision, with the deploy's `conf.*.json` files and package
  manifest, at `.engine/`, and the Job copies them over its image's engine and installs the
  dependencies;
- reads the release store read only, through a `hostPath`: the host gives the store the container
  label (`container_file_t` where SELinux enforces) and opens every entry to any reader, since the
  Job runs as the image's user;
- reads one Secret: the `app apply` projection of one configuration scope;
- gets its environment, its deploy id and the https origins of the domain APIs it reads (`--domain-origin`) as
  environment entries, and no other value.

```bash
underpost app apply --env production --args deploy-id=dd-cyberia,scope=data-release
underpost source-release job <release-id> --deploy-id dd-cyberia --scope data-release \
  --image <deployed-image> --domain-origin object-layer=https://objectlayer.org -- runtime-indexes --apply
```

The `data-release` scope entitles the deploy identity, the database credentials and the domain
service key, and nothing else: no GitHub credential and no host configuration.

## Container releases

`underpost image --release --image-name <repository> --revision <sha>` names the image of an exact
revision by digest. On the public channel it pulls the image CI pushed as `latest`; with
`--path <checkout>` it builds the image on the host. That build stages this engine as
`underpost-cli.tgz` in the checkout, as CI does, and removes it after. On this host the image
lands where the runtime reads it: CRI-O shares root Podman's storage, containerd imports it with
its digests.

`underpost run instance --source-revision <sha> [--build-path <checkout>]` deploys an instance on
that digest. Its pods run on the workload nodes of the placement, which are not always the build
host. The run streams the build into the runtime of each other workload node: a kubeadm or k3s
node through its SSH peer in `deploy/nodes` (`--ssh-key-path` replaces the peer key), a kind node
through its container. An archive load never keeps the build digest, and one archive gives the
same digest in every store. So the release pins the digest that every workload node resolves, and
refuses a release when no digest is common to all of them.
