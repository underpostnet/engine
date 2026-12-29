# GitHub Project Setup

This guide sets up a new Underpost project and its GitHub development environment. At the end, an
Issue opens a development, a typed branch holds it, a pull request integrates it, and a GitHub
Project tracks both. The daily procedure is in [the development lifecycle](github-development-lifecycle.md).

Commands marked **new** come with the development lifecycle. All other commands existed before it.
For the options of a command, read the [CLI reference](../../nexodev/reference/underpost-cli.md).

## The four records

| Record       | Role                                                               | Lives in                         |
| ------------ | ------------------------------------------------------------------ | -------------------------------- |
| Issue        | The record of the work: what, why, the acceptance criteria.        | The repository it changes        |
| Branch       | The workspace of the work: `<type>/<slug>`.                        | Git, then `origin`               |
| Pull request | The review and integration record into the default branch.         | The repository                   |
| Project      | The tracking layer: Status, Priority and type across repositories. | The organization, or the account |

GitHub Projects track Issues and pull requests, never branches. The Development section of an Issue
connects the branch and the pull request to it.

## Choose what you create

Three commands create three different things. Use the one that matches the goal.

| Goal                             | Command                                               | What it writes                                                                                                                                                        |
| -------------------------------- | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A new application                | `underpost new <app-name>`                            | `./<app-name>`: a copy of the installed engine, a Git repository with one commit, the conf of `dd-<app-name>`, a client build. Then it starts the development server. |
| A deployment of the engine       | `node bin new --deploy-id dd-<conf-id>`               | `./engine-private/conf/dd-<conf-id>/` and its env files, in the engine checkout.                                                                                      |
| The repositories of a deployment | `node bin new --deploy-id dd-<conf-id> --build-repos` | The deployment, and two local Git repositories: `../engine-<conf-id>` and `../engine-<conf-id>-private`, each with `origin` set.                                      |

`--build-repos` creates no GitHub repository. Create both on GitHub (step 2). Keep
`engine-<conf-id>-private` private: it holds the configuration and the env files. The public
`engine-<conf-id>` receives only what the CI build publishes.

## 1. Create the local project

For a new application:

```bash
npm install -g underpost
underpost new my-app --template ./application-template-1.0.0.tar.gz
cd my-app
underpost install               # npm ci against the lockfile of the application
```

For a deployment of the engine, from the engine checkout:

```bash
cd /home/dd/engine
node bin new --deploy-id dd-my-app --build-repos
```

## 2. Create the GitHub repository

1. On GitHub, select **+** (top right), then **New repository**.
2. Set the **Owner** and the **Repository name**: `my-app`, or `engine-my-app` and `engine-my-app-private`.
3. Set **Visibility**: **Public** for an application or `engine-<conf-id>`, **Private** for `engine-<conf-id>-private`.
4. Leave **Add a README file**, **.gitignore** and **license** off. The first push fills the repository.
5. Select **Create repository**.

Read the repository back to check that the credential reaches it:

```bash
underpost github repo underpostnet/my-app
```

## 3. Connect the Git remote

```bash
underpost init . --origin underpostnet/my-app
underpost status --remote-url
```

`init` keeps an existing repository, sets the commit identity of `GITHUB_USERNAME` and `GITHUB_EMAIL`,
and points `origin` at the repository.

## 4. Make the first commit and set the default branch

```bash
git branch -M master
git add .
underpost cmt . chore bootstrap 'add the project base'
underpost push .
underpost github repo underpostnet/my-app    # "defaultBranch": "master"
```

GitHub makes the first branch you push the default branch. To change it later: **Settings** →
**General** → **Default branch** → switch icon → select the branch → **Update**. The lifecycle reads
the default branch from the repository, so a fork that uses `main` works the same way.

## 5. Create the central Project

Create one Project for the whole ecosystem.

1. Open the organization page (`https://github.com/underpost`), select **Projects**, then **New project**.
2. Select the **Board** template. Name it `Underpost`. Select **Create project**.
3. Note the number in the URL: `https://github.com/orgs/underpost/projects/<number>`.

An Issue can be in a Project only if the auto-add workflow (step 13) can add it. The docs of GitHub
do not say that an organization Project can auto-add items from a personal account. `underpostnet`
is a personal account. If the auto-add workflow does not list a repository of `underpostnet`, create
the Project on the account instead: profile → **Projects** → **New project**.

Tell the CLI which Project to report on. Write the values in `./.env` or in the global Underpost store:

```bash
GITHUB_PROJECT_NUMBER=<number>
GITHUB_PROJECT_OWNER=underpost   # optional: GITHUB_ORG_NAME (default underpost) otherwise
```

## 6. Configure the statuses and fields

Open the Project, then **⋯** (top right) → **Settings**.

1. Under **Fields**, select **Status**. Set the options, in this order: `Backlog`, `Ready`,
   `In Progress`, `In Review`, `Done`. Remove `Todo`.
2. Select **+ New field**. Name it `Priority`, type **Single select**, options `P0`, `P1`, `P2`, `P3`. Save.
3. Add the built-in fields to the view: in the board, **⋯** of the view → **Fields** → check
   **Repository**, **Labels**, **Linked pull requests** and **Priority**.
4. Optional: in the view menu, set **Group by** to `Status` and **Sort by** to `Priority`.

| Status      | Meaning                                                    | Set by                       |
| ----------- | ---------------------------------------------------------- | ---------------------------- |
| Backlog     | Recorded, not yet triaged.                                 | Auto-add, then people        |
| Ready       | Triaged: type, priority and acceptance criteria are clear. | People                       |
| In Progress | A development branch exists.                               | People                       |
| In Review   | The pull request is open.                                  | People                       |
| Done        | The Issue is closed, or the pull request is merged.        | Built-in workflows (step 13) |

The development type is the Issue label (step 10). The repository is the built-in **Repository** field.

## 7. Configure the ruleset of `master`

**Settings** → **Rules** → **Rulesets** → **New ruleset** → **New branch ruleset**.

1. **Ruleset name**: `master`. **Enforcement status**: **Active**.
2. **Target branches**: **Add target** → **Include default branch**.
3. **Bypass list**: **Add bypass** → add **Repository admin**. `release --deploy` commits and pushes the
   release to `master` directly; the bypass lets it. Leave the list empty when releases go through a
   pull request.
4. Check these rules:
   - **Restrict deletions**.
   - **Block force pushes**.
   - **Require linear history**: squash merges keep it.
   - **Require a pull request before merging**. Set the required approvals (`0` for one maintainer).
     Check **Require conversation resolution before merging**. Under the merge types, allow **Squash**.
   - **Require status checks to pass before merging**. Add the checks `Branch, title and Issue`
     (`pull-request.ci.yml`) and `Coverall Test` (`coverall.ci.yml`). A check appears in the search
     after it ran once.
5. Select **Create**.

Then **Settings** → **General** → **Pull Requests**:

- Check **Allow squash merging**, with the default message **Default to pull request title and commit details**.
  The title becomes the subject of the squash commit, and the change summary reads it.
- Uncheck **Allow merge commits** and **Allow rebase merging** for a linear history. The change summary
  also reads merge commits and rebases, if you keep them.
- Check **Automatically delete head branches**.

## 8. Issue Forms

`.github/ISSUE_TEMPLATE/` holds one Issue Form per development type, and `config.yml` turns blank
Issues off. Each form sets the label, a Conventional title prefix and the branch prefix:

| Form             | Label              | Title prefix | Branch         |
| ---------------- | ------------------ | ------------ | -------------- |
| `feature.yml`    | `type: feature`    | `feat:`      | `feat/<slug>`  |
| `change.yml`     | `type: change`     | `refactor:`  | `chg/<slug>`   |
| `fix.yml`        | `type: fix`        | `fix:`       | `fix/<slug>`   |
| `chore.yml`      | `type: chore`      | `chore:`     | `chore/<slug>` |
| `experiment.yml` | `type: experiment` | `feat:`      | `exp/<slug>`   |

The table comes from `DEVELOPMENT_TYPES` of `packages/underpost-cli/src/server/github/development-lifecycle.js`. A test keeps
the forms equal to it. For a new repository, copy the directory.

A form can add its Issues to a Project: add `projects: ["underpost/<number>"]` at the top of each form.
It works only for people with write access to the Project. Without that access, use auto-add (step 13).

## 9. Pull request template

`.github/pull_request_template.md` holds the sections of a pull request: Summary, Technical details,
Testing, Compatibility and breaking changes, Operational and deployment impact, Acceptance criteria.
Its first block, between `<!-- underpost:development:start -->` and `<!-- underpost:development:end -->`,
names the Issue and the development type. The pull request mode (**new**) writes that block, and
rewrites only that block on a repeated run.

## 10. Repository labels

**Issues** → **Labels** → **New label**. Create the five type labels: `type: feature`, `type: change`,
`type: fix`, `type: chore`, `type: experiment`. An Issue Form applies only labels that exist. Keep
`dependencies`, `engine` and `ci`: `dependabot.yml` applies them.

## 11. GitHub Actions permissions and secrets

**Settings** → **Actions** → **General**:

1. Under **Actions permissions**, select **Allow underpostnet, and select non-underpostnet, actions
   and reusable workflows**. Check **Allow actions created by GitHub** for `actions/*`. List
   `coverallsapp/github-action@*`, `docker/*` and `gitleaks/gitleaks-action@*`. No CD workflow uses an SSH action:
   each one sends a signed request to the executor of the host.
2. Check **Require actions to be pinned to a full-length commit SHA**. Every workflow already pins its
   actions, with the release in a comment. Dependabot (`github-actions`) updates both.
3. Under **Workflow permissions**, select the read-only option (read access for `contents` and
   `packages` only). Uncheck **Allow GitHub Actions to create and approve pull requests**. Each
   workflow declares its own permissions.
4. Under **Fork pull request workflows from outside collaborators**, require approval for all outside collaborators.

Secrets: **Settings** → **Secrets and variables** → **Actions**. Distribute them with
`underpost secret rotate` ([Rotating GitHub Actions secrets](../../nexodev/how-to/manage-secrets-with-sops.md#rotating-github-actions-secrets)).

| Secret                                                                    | Used by                                          | Needs                                                                                                                                       |
| ------------------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `GIT_AUTH_TOKEN`                                                          | `npmpkg`, `packages`, `engine`, `ghpkg`, publish | Contents write on the template, `underpost`, `engine-*` and ghpkg repositories; Actions write on `engine` and `engine-*`; `write:packages`. |
| `GIT_EMAIL`                                                               | CI commits                                       | The commit email.                                                                                                                           |
| `NPM_TOKEN`                                                               | `publish.ci.yml`, `publish.cyberia.ci.yml`       | Publish rights on the packages without a trusted publisher.                                                                                 |
| `SSH_HOST`, `SSH_USERNAME`, `SSH_PRIV_KEY`, `SSH_PORT`, `SSH_KNOWN_HOSTS` | `engine-*.cd.yml`                                | The executor of the deploy host: the CD account of the repository, its key and the host key.                                                |
| `DOCKER_HUB_USERNAME`, `DOCKER_HUB_ACCESS_TOKEN`                          | `docker-image*.ci.yml`                           | Push rights on the images.                                                                                                                  |

The pull request workflows (`pull-request.ci.yml`, `coverall.ci.yml`) read no secret. They run with
a read-only job token, so the code of a pull request reaches no credential.

The local credential of the pull request mode (**new**) is `GITHUB_TOKEN` (or `GH_TOKEN`, or the
Underpost env store), as for every GitHub operation of the CLI. Use a fine-grained token for the
repository owner with **Contents**, **Issues**, **Pull requests** and **Workflows**: read and write. GitHub
refuses the push of a branch that changes `.github/workflows` without **Workflows**. **Metadata**: read
comes with them. To read the Project Status as well, the token needs read access to Projects:
`read:project` on a classic token. Without it, the CLI warns and goes on.

## 12. Connect Issues and pull requests to the Project

- An Issue joins the Project through auto-add (step 13), through the `projects` key of its form, or by
  hand: in the Issue sidebar, **Projects** → select the Project.
- A branch joins its Issue when GitHub creates it from the Issue. In the Issue sidebar, **Development**
  → **Create a branch** → set the name `<type>/<slug>`. The pull request mode (**new**) does the same
  for a branch that `origin` does not hold yet.
- A pull request joins its Issue through `Closes owner/repo#<n>` in its body, or **Development** in the
  sidebar. A `Refs` keyword references the Issue and does not link the pull request.

For a development across repositories, keep one central Issue in the repository that integrates the
work last. The pull requests of the other repositories say `Refs <central>`. Only the last one says
`Closes <central>`. To track each part on its own, open one Issue per repository and list them in the
central Issue as `owner/repo#<n>`.

## 13. Automatic additions and status transitions

Open the Project, then **⋯** → **Workflows**.

1. **Auto-add to project**: select the repository, set the filter `is:issue,pr is:open`, **Save and turn on workflow**.
   GitHub Free allows one auto-add workflow per Project; Team allows five. Auto-add adds new and updated
   items only. Add existing Issues by hand or in bulk.
2. **Item closed**: set Status to `Done`. It is on by default.
3. **Pull request merged**: set Status to `Done`. It is on by default.
4. Optional: **Auto-archive items** with `is:closed updated:<@today-14d`.

People move an item to `Ready`, `In Progress` and `In Review`. The CLI writes no Project field. A
repository token cannot write an organization Project, and the native workflows cover the additions
and `Done`.

## 14. Validate the setup

1. Open an Issue with the **Feature** form: title `feat(docs): validate the lifecycle`. Check the label
   `type: feature`, and check that the Project shows it in `Backlog`.
2. Create the branch, commit and open the pull request, from the engine checkout:

   ```bash
   git switch master && underpost pull .
   git switch -c feat/validate-lifecycle
   echo "lifecycle check" > lifecycle-check.md
   git add lifecycle-check.md
   underpost cmt . docs lifecycle 'validate the lifecycle' --issue <n>     # new: --issue
   node bin run template-deploy --pr --issue <n> --dry-run                  # new: plan only
   node bin run template-deploy --pr --issue <n>                            # new
   ```

3. On GitHub, check that:
   - the Issue shows the branch and the pull request under **Development**;
   - the pull request targets `master` and its body says `Closes underpostnet/engine#<n>`;
   - `CI | Pull request protocol` and `CI | Coverall` run, and no publication workflow runs.
4. Run the pull request mode again. It prints `Pull request  unchanged`.
5. Close the pull request without merging, and delete the branch: **Delete branch** on the pull request page.
   Close the Issue as **Not planned**. Delete the local branch: `git switch master && git branch -D feat/validate-lifecycle`.
