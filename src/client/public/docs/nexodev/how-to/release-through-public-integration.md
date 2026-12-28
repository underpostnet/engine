# Release through public integration

The public path takes a change into `underpostnet/engine` through a pull request, and from there to public
artifacts and production. It is separate from the private channel: see [Release Cyberia to production from the
private channel](../../cyberia/how-to/release-to-production-from-the-private-channel.md).

| Stage                 | Trigger                                                       | Writes                                                            |
| --------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------- |
| Pull request          | `node bin run template-deploy --pr`                           | a pull request branch, never `master`                             |
| Merge                 | a reviewer merges on GitHub                                   | `master` of `underpostnet/engine`                                 |
| Projection and builds | `npmpkg.ci.yml` on the merge                                  | `pwa-microservices-template`, then each public `engine-<id>` (CI) |
| Images                | `docker-image.*.ci.yml`, dispatched                           | Docker Hub `underpost/*`, from `underpostnet` only                |
| Production            | `engine-<id>.cd.yml` with `source-channel=public`, dispatched | the production cluster, by image digest                           |
| Packages              | a `v*` tag on the publisher repository                        | npm, from the canonical publisher only                            |

## Rules

- No workstation pushes `master`. Branch protection refuses it; this rule holds without it.
- Public CD pulls the image CI pushed and runs it by digest. The host never rebuilds a public image.
- An organization mirror under `underpost` replicates only: it publishes no package and no image (see [Mirror and
  publish repositories](mirror-and-publish-repositories.md)).
- An npm version is immutable. `publish.ci.yml` and `publish.cyberia.ci.yml` fail when the version is already on
  npm: set a new version, never skip.

## Packages

| Package                     | Workspace                    | Publisher today              | Target publisher         |
| --------------------------- | ---------------------------- | ---------------------------- | ------------------------ |
| `underpost`                 | `packages/underpost-cli`     | `pwa-microservices-template` | `underpostnet/underpost` |
| `@underpostnet/runtime`     | `packages/underpost-runtime` | none                         | `underpostnet/underpost` |
| `@underpostnet/pwa-builder` | `packages/pwa-builder`       | none                         | `underpostnet/underpost` |

`underpost@4.5.0` is on npm from a build older than the workspaces. The next coordinated release takes a new version
for all three; Runtime and Builder publish before the CLI that depends on them. The release plan (`underpost run
template-deploy --plan`) blocks the packages layer when a workspace is off the root version or an internal range
is not `^<version>`.
