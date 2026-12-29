# Organization Mirroring and Publishing

The personal account `underpostnet` holds the source repositories. The organization `underpost` holds a
force-synced mirror of each package repository. Both publish to npm: the account under the scope
`@underpostnet` and without a scope, the organization under the scope `@underpost`. Three pieces make that
work: the mirror workflow, the publish workflows, and the Actions secrets of the repositories.

---

## Repositories

| Source (`underpostnet`)            | Mirror (`underpost`)               | Holds                                           |
| ---------------------------------- | ---------------------------------- | ----------------------------------------------- |
| `underpost`                        | `underpost`                        | The CLI, the runtime and the Builder.           |
| `engine-cyberia`                   | Not mirrored.                      | The Cyberia product.                            |
| `engine-ghpkg-cyberia`             | `engine-ghpkg-cyberia`             | The Cyberia product, under the scoped name.     |
| `pwa-microservices-template`       | Not mirrored.                      | The base application. It publishes no package.  |
| `pwa-microservices-template-ghpkg` | `pwa-microservices-template-ghpkg` | Its GitHub Pages site. It publishes no package. |

### npm names

One release of a version publishes ten names. Each name has one publisher, because npm accepts a version
once.

| Content     | `underpostnet`, without a scope | `underpostnet`, with its scope | `underpost`, from the mirror |
| ----------- | ------------------------------- | ------------------------------ | ---------------------------- |
| The CLI     | `underpost`                     | `@underpostnet/underpost`      | `@underpost/underpost`       |
| The runtime | None.                           | `@underpostnet/runtime`        | `@underpost/runtime`         |
| The Builder | None.                           | `@underpostnet/pwa-builder`    | `@underpost/pwa-builder`     |
| Cyberia     | `cyberia`                       | `@underpostnet/cyberia`        | `@underpost/cyberia`         |

- The names of one row hold the same files. Only the name and the repository in the manifest differ.
- Each CLI and each Cyberia package depends on `@underpostnet/runtime`. A CLI finds the Builder under the name
  `@underpostnet/pwa-builder` only: install that name for client builds.
- GitHub Packages holds the scoped names too, each one under its owner.

`packages.ci.yml` writes `underpost` from the engine, and `ghpkg.ci.yml` writes `engine-ghpkg-cyberia` from
`engine-cyberia`.

---

## Mirror workflow

`.github/workflows/mirror-to-org.yml` lives in `underpostnet/engine` only. For each repository in
`vars.MIRROR_REPOS` it clones `underpostnet/<repo>` with `--mirror` and force-syncs
`refs/heads/*` and `refs/tags/*` into `underpost/<repo>`, pruning refs the source no longer has.

`packages.ci.yml` and `ghpkg.ci.yml` call it after their push, so a mirror never copies a state whose
build has not finished. A dispatch from the UI or from `gh workflow run` also starts it. Input `repos`
narrows the set; without it, `vars.MIRROR_REPOS`.

```bash
gh workflow run mirror-to-org.yml -R underpostnet/engine                         # every repository
gh workflow run mirror-to-org.yml -R underpostnet/engine -f repos="engine-ghpkg-cyberia"
```

| Input                    | Where            | Purpose                                                                                   |
| ------------------------ | ---------------- | ----------------------------------------------------------------------------------------- |
| `vars.MIRROR_ORG`        | Actions variable | Target organization. Default `underpost`.                                                 |
| `vars.MIRROR_REPOS`      | Actions variable | Space-separated repository names. Default: the three mirrored repositories above.         |
| `secrets.MIRROR_TOKEN`   | Actions secret   | PAT: read on the sources; contents and `workflow` write on the organization repositories. |
| `secrets.GIT_AUTH_TOKEN` | Actions secret   | Fallback credential when one PAT already covers both accounts.                            |

Rules the job applies:

- It mirrors only into a repository that exists and that the token reaches. Create the
  organization repository to opt it in, and add its name to `vars.MIRROR_REPOS` if it is not a default.
- The credential reaches git through `gh auth setup-git`, never through a URL or git config.
- A mirror must accept force pushes on every branch: a branch protection rule on the mirror
  breaks the sync. Pushing `.github/workflows` changes needs the `workflow` scope.
- One repository syncs once at a time: a second run of the same repository waits.

---

## Publish workflows

A `v*` tag starts the publish workflow of its repository. Each one runs three jobs:

| Job               | Runs in                   | Does                                                                |
| ----------------- | ------------------------- | ------------------------------------------------------------------- |
| `npm`             | The source and the mirror | Publishes the names of its repository on npm, with provenance.      |
| `github-packages` | The source and the mirror | Publishes the scoped names on GitHub Packages. Never for `cyberia`. |
| `mirror`          | The source only           | Starts `mirror-to-org.yml` of the engine for its repository.        |

| Workflow                 | Source                              | Mirror                           |
| ------------------------ | ----------------------------------- | -------------------------------- |
| `publish.ci.yml`         | `underpostnet/underpost`            | `underpost/underpost`            |
| `publish.cyberia.ci.yml` | `underpostnet/engine-ghpkg-cyberia` | `underpost/engine-ghpkg-cyberia` |
| `publish.cyberia.ci.yml` | `underpostnet/engine-cyberia`       | None.                            |

So a release needs a tag in the three sources only. The mirror job copies the tag, and the tag starts the
same workflow in the organization:

```text
tag v<version> of underpostnet/underpost
  → npm: @underpostnet/runtime, @underpostnet/pwa-builder, @underpostnet/underpost, underpost
  → mirror-to-org.yml → tag v<version> of underpost/underpost
      → npm: @underpost/runtime, @underpost/pwa-builder, @underpost/underpost
```

GitHub starts no workflow when one push brings more than three tags. This can occur at the first sync of an
old mirror: delete the tag of the release in the mirror, then run the mirror workflow again.

The mirror holds the exact commit of its source. The workflow writes the name and the repository into the
manifest in the runner only: npm refuses a provenance whose `repository.url` is not the repository that
runs, and GitHub Packages accepts only the scope of the owner.

Before the first publication, each `npm` job asks the registry for every `<name>@<version>` of its
repository. It skips a version of the same commit, so a run that stopped can start again. It fails on a
version of another commit, and on a tag that names another version: set a new version and publish a new tag.

### Credentials of npm

npm uses the trusted publisher of a package first. A new package has none, so its first version needs
`NPM_TOKEN`. After the first publication:

1. On npmjs.com, open **Settings** → **Trusted Publisher** of the package.
2. Name the repository that publishes it and the workflow. For `@underpost/runtime`: `underpost/underpost` and
   `publish.ci.yml`.
3. Delete `NPM_TOKEN` from the repository when each of its packages has a trusted publisher.

The `github-packages` job uses `GIT_AUTH_TOKEN` when the repository holds it, else the job token. The job
token cannot write a package that another repository created. `GIT_AUTH_TOKEN` needs `write:packages`.

---

## Secrets

`underpost secret rotate --args secret=` writes an Actions secret to the repositories `repos=` names, or to
the ones of a deploy, under either account; see
[SOPS Age Secret Management](manage-secrets-with-sops.md#rotating-github-actions-secrets).

| Secret           | Repositories of `underpostnet`                        | Repositories of `underpost`         | Use                                                             |
| ---------------- | ----------------------------------------------------- | ----------------------------------- | --------------------------------------------------------------- |
| `GIT_AUTH_TOKEN` | `engine`, `underpost`, `engine-ghpkg-cyberia`         | `underpost`, `engine-ghpkg-cyberia` | pushes of the chain, start of the mirror, GitHub Packages       |
| `GIT_EMAIL`      | `engine`                                              | None                                | commit email of the chain                                       |
| `NPM_TOKEN`      | `underpost`, `engine-cyberia`, `engine-ghpkg-cyberia` | `underpost`, `engine-ghpkg-cyberia` | npm publish, for a package with no trusted publisher            |
| `MIRROR_TOKEN`   | `engine`                                              | None                                | pushes to the organization, when `GIT_AUTH_TOKEN` has no access |

Declare the values once, in the host configuration, and sync them from there:

```bash
# engine-private/deploy/scopes/host.env.production
GITHUB_TARGET_TYPE=user            # or org
GITHUB_USERNAME=underpostnet
GITHUB_ORG_NAME=underpost
GITHUB_SECRET_TOKEN=github_pat_... # repo (+ admin:org for level=org)
# engine-private/deploy/scopes/publishing.env.production
NPM_TOKEN=npm_...
```

```bash
# The npm token goes to the five package publishers only.
node bin secret rotate --args "secret=NPM_TOKEN,source=host,repos=underpostnet/underpost|underpostnet/engine-cyberia|underpostnet/engine-ghpkg-cyberia|underpost/underpost|underpost/engine-ghpkg-cyberia" --dry-run

# GIT_AUTH_TOKEN has no place in the host configuration: pipe it.
printf %s "$GIT_AUTH_TOKEN" | node bin secret rotate --args "secret=GIT_AUTH_TOKEN,repos=underpostnet/engine|underpostnet/underpost|underpostnet/engine-ghpkg-cyberia|underpost/underpost|underpost/engine-ghpkg-cyberia"

# GitHub reserves the GITHUB_ prefix, so CI reads GITHUB_EMAIL from the GIT_EMAIL secret.
node bin host get GITHUB_EMAIL --plain | node bin secret rotate --args "secret=GIT_EMAIL,repos=underpostnet/engine"

# The mirror credential lives where the mirror workflow runs.
printf %s "$MIRROR_TOKEN" | node bin secret rotate --args "secret=MIRROR_TOKEN,repos=underpostnet/engine"
```

Drop `--dry-run` to write. Repositories the credential cannot reach are reported and skipped.
