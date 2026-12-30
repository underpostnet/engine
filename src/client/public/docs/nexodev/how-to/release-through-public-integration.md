# Release through public integration

The public path takes a change into `underpostnet/engine` through a pull request, and from there to public
artifacts. It is separate from the private channel: no private release waits for a public merge, workflow, package or
image. See [Release Cyberia to production from the private
channel](../../cyberia/how-to/release-to-production-from-the-private-channel.md).

| Stage           | Starts with                                        | Writes                                                          |
| --------------- | -------------------------------------------------- | --------------------------------------------------------------- |
| Pull request    | `node bin run template-deploy --pr --issue <n>`    | a pull request branch, never `master`                           |
| Merge           | a reviewer merges on GitHub                        | `master` of `underpostnet/engine`                               |
| Public chain    | the merge, or `node bin run template-deploy`       | the template, the npm packages, each `engine-*` and the mirrors |
| Packages        | a `v*` tag on the publisher repository             | npm and GitHub Packages                                         |
| Images          | `docker-image.*.ci.yml`, dispatched                | Docker Hub `underpost/*`                                        |
| Release request | `template-deploy --cd` or `ssh-deploy`, dispatched | one release plan on the control node, not approved              |

## The public chain

One run of `npmpkg.ci.yml` in `underpostnet/engine` holds the whole chain. Each step needs the success of the step
before it.

```text
npmpkg.ci.yml   merged pull request → test gate → pwa-microservices-template
                                                    ├─ packages.ci.yml  test gate → underpost → mirror-to-org.yml
                                                    ├─ ghpkg.ci.yml   pwa-microservices-template-ghpkg → mirror-to-org.yml
                                                    └─ engine.ci.yml  test gate → engine-<id>, one for each engine-<id>.cd.yml
                                                         ├─ ghpkg.ci.yml   engine-ghpkg-<id> → mirror-to-org.yml
                                                         └─ engine-<id>.cd.yml, only when the dispatch names dd-<id>
```

- The CD workflows of the checkout are the only list of the engines. `node bin release --generic-target <deploy-id>`
  adds one.
- A repository that does not exist is skipped with a notice. Create `underpost`, `engine-<id>`, `engine-ghpkg-<id>` or
  an organization mirror to add it to the chain.
- Each gate clones the commit to push, installs it from its lockfile and runs every suite the tree carries. The push
  comes after it.
- A template that fails stops the whole chain: nothing is pushed.
- The gate of the npm packages runs their suites, then installs their tarballs in an empty project. It stops only the
  packages repository and its mirror.
- One engine that fails stops only its own push, package, mirror and release request. Its gate runs the suites of the
  template and of its product.
- To repeat a gate, run `node packages/underpost-cli/bin test --no-coverage` in a clone of the assembled tree. A database
  suite is skipped without `UNDERPOST_MONGOD_BIN`.
- `packages.ci.yml`, `engine.ci.yml` and `ghpkg.ci.yml` also take a dispatch, to build one repository again.

## Images

| Image                                                      | Workflow                                   | Content                                              |
| ---------------------------------------------------------- | ------------------------------------------ | ---------------------------------------------------- |
| `underpost/underpost-engine`                               | `docker-image.ci.yml`                      | Express baseline: the CLI, the Builder, `dd-default` |
| `underpost/static`                                         | `docker-image.static.ci.yml`               | Caddy baseline: the client of `dd-default`, as files |
| `underpost/cyberia-client`, `underpost/cyberia-client-dev` | `docker-image.cyberia-client[.dev].ci.yml` | the game client                                      |
| `underpost/cyberia-server`, `underpost/cyberia-server-dev` | `docker-image.cyberia-server[.dev].ci.yml` | the game server                                      |
| `underpost/engine-cyberia`, `underpost/engine-cyberia-dev` | `docker-image.engine-cyberia[.dev].ci.yml` | the content engine                                   |

`docker-image.ci.yml` installs the packages of its version from npm: publish them first.

No other image goes to Docker Hub. The images of a private release stay on the control node and its workers.

## Request a private release

The public CD is optional. It asks the control node for the plan of a private release and stops there:

```bash
node bin run template-deploy --cd --deploy-id dd-core   # the chain, then the request
node bin run ssh-deploy --deploy-id dd-core             # the request only
```

The plan pins the private sources of `--branch` (default `main`). The operator approves it on the root workstation and
continues with the private release. The credential of the workflow can request a plan of its own deployment and nothing
else: it cannot approve, build or deploy.

The log of a public repository is public. The workflow masks the host, the account and each word of `known_hosts`
before any other step. It prints the result, the request id and the release id. The journal of the control node holds
the reason of a failure.

## Rules

- No workstation pushes `master`. Branch protection refuses it; this rule holds without it.
- An organization mirror under `underpost` holds the exact commits of its source. It publishes the npm scope
  `@underpost`, and no image (see [Mirror and publish repositories](mirror-and-publish-repositories.md)).
- An npm version is immutable. `publish.ci.yml` and `publish.cyberia.ci.yml` refuse a version that is on npm from another
  commit: set a new version.

## Packages

One `v*` tag of `underpostnet/underpost` publishes its three packages, in this order:

| Order | Package                                | Workspace                    | Install                                                       |
| ----- | -------------------------------------- | ---------------------------- | ------------------------------------------------------------- |
| 1     | `@underpostnet/runtime`                | `packages/underpost-runtime` | npm installs it with the packages that need it                |
| 2     | `@underpostnet/pwa-builder`            | `packages/pwa-builder`       | `npm install -g @underpostnet/pwa-builder`, for client builds |
| 3     | `underpost`, `@underpostnet/underpost` | `packages/underpost-cli`     | `npm install -g underpost`                                    |

The run then mirrors the tag, and `underpost/underpost` publishes the same packages under `@underpost`.

`cyberia` comes from `engine-cyberia` and `@underpostnet/cyberia` from `engine-ghpkg-cyberia`, whose mirror publishes
`@underpost/cyberia`. They depend on the packages of Underpost: publish them after.

To publish a version:

1. Set the version on a clean `master` with `node bin release --build <version>`. It raises the engine, the three
   packages, the ranges between them, the image lockfiles and every versioned file. `--dry-run` lists the files.
2. Commit the result on a branch and merge it through a pull request.
3. Wait for the chain: `export.json` of `underpostnet/underpost` names the engine commit of the release.
4. Push the tag `v<version>` to `underpostnet/underpost`. The tag must name the version of the three packages.
5. Read the summary of the run.

A run that stopped can start again: it skips a version that is on npm from the same commit. The release plan (`underpost
run template-deploy --plan`) blocks the packages layer when a workspace is off the root version or an internal range is
not `^<version>`.

To read the tree before a release, write it outside the checkout:

```bash
node bin package --export underpost --out ../underpost-packages
```
