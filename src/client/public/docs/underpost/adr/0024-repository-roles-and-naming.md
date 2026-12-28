# ADR 0024 — Repository roles and naming

## Status

Accepted for the code on 2026-12-05: the resolver, the shell twins, the deploy scripts, the workflows and the
documentation use the target names. No repository is renamed: the renames of steps A and B need the approval of the
operator, each on its own, and a deploy of this code waits for both (see Consequences).

## Context

- **One suffix, two roles.** `-private` named the private source of a product (`cyberia-server-private`) and the
  configuration of a PWA workload (`engine-cyberia-private`). A reader could not tell the role from the name.
- **A `test` name served production.** Every PWA workload deployed to production from `engine-test-<id>` on the
  private source channel. The name, an option (`--private-test-repo`) and a function (`updatePrivateEngineTestRepo`)
  said test.
- **Parsers disagreed, and names were built by hand.** The JS and shell parsers read `engine-test-private` as two
  different deploys, and six modules composed names with template strings.
- **The target reuses a live name.** It gives `engine-<id>-private` to the private source, which holds the
  configuration until step A renames it. GitHub redirects a renamed repository until a repository takes its old name.

## Decision

1. **Roles.** A repository has one role: `canonical-monorepo`, `product-projection`, `organization-mirror`,
   `private-source-channel`, `workload-source`, `workload-config`, `package-projection` or `deployment-product`. Role,
   source channel, environment and visibility are independent. A name outside the engine family gives its product and
   channel only; the repository catalog declares its role.
2. **One resolver, one scheme.** `@underpostnet/runtime/repository` composes and parses every engine-family name:

   | Role                     | Name                         |
   | ------------------------ | ---------------------------- |
   | `canonical-monorepo`     | `engine`                     |
   | `workload-source`        | `engine-<id>`                |
   | `private-source-channel` | `engine-<id>-private`        |
   | `workload-config`        | `engine-<id>-config-private` |
   | `workload-config`        | `engine-private` (shared)    |
   | `package-projection`     | `engine-ghpkg-<id>`          |

   `engineSourceRepoFactory(id, channel)`, `configRepoFactory(id)` and `channelRepository(slug, channel)` are its
   factories. `deploy_id_from_repo`, `engine_source_repo` and `pod_private_repo` in `deploy/lib/host.sh` are the
   shell twins; a test keeps them equal.

3. **No legacy names.** The resolver has no alias, no scheme switch and no `test` channel. The option is
   `--channel private` (ADR 0025), the function `updatePrivateEngineSourceRepo`. The Git-backup role is gone: backups are sealed
   archives in the object store.
4. **Workload ids.** An id is never `engine`, `private`, `config` or `ghpkg`, never starts with `ghpkg-` and never ends
   with `-private` or `-config`, so each name has one role.
5. **No cross-role write.** A private-source publish refuses a history whose HEAD has no `package.json`, which is what
   a configuration repository holds.
6. **Two renames, in order.** Step A renames the five `engine-<id>-private` configuration repositories to
   `engine-<id>-config-private`. Step B renames `engine-test-<id>` to `engine-<id>-private`, only when step A has freed
   the name. Every other repository keeps its name.
7. **Catalog.** The desired catalog lists every managed repository with its role and policies.
   `underpost github repos validate | reconcile | plan` check it against this resolver, the observed state of both
   owners and the references of the checkout.

## Alternatives considered

- **Keep the old names and document them.** No migration, but `-private` keeps two roles and `test` keeps naming a
  production source.
- **A migration scheme with aliases.** It lets old and new names coexist, but it keeps the legacy names in the code.
  Refused: the cutover freezes deploys instead.
- **A collision-free target** (for example `engine-<id>-source-private`). No collision, but it breaks the
  `<project>-private` rule of the product repositories.

## Consequences

- Until step A, a deploy of this code fails: `engine-<id>-config-private` does not exist. Between steps A and B, a
  private-channel clone of `engine-<id>-private` gets the configuration through the redirect, and its build fails.
  Freeze deploys and `--source-sync` from the first rename until this code runs on every host.
- A host keeps `ENGINE_SRC_REPO` and `ENGINE_SRC_PRIVATE_REPO` in its configuration store. Set them to the new names
  at the cutover.
- `engine-test` and `dd-test` keep their names: `test` is a workload id there, not a channel.

## Verification

- `packages/underpost-runtime/test/repository.test.js`: roles, names, ids, factories and refusals.
- `test/underpost/unit/prepare-host.test.js`: the shell parser answers what the JS parser answers.
- `test/underpost/unit/conf-resolution.test.js`: the private-source publish and its refusal.
- `test/underpost/unit/repository-catalog.test.js`: catalog validation, reconciliation and the reference scan.
