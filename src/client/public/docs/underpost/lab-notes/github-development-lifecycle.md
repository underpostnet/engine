# GitHub Development Lifecycle

This guide takes one development from its Issue to production:

**Issue → branch → commit → pull request → CI → merge → continuous deployment**

It assumes the setup of [GitHub Project Setup](github-project-setup.md). Commands marked **new** come
with the development lifecycle. All other commands existed before it. For the options of a command,
read the [CLI reference](../../nexodev/reference/underpost-cli.md).

## Responsibilities

| Step                                      | Owner                                                     | Never does                                             |
| ----------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------ |
| Record the work                           | The Issue, from an Issue Form                             | —                                                      |
| Publish the branch, open the pull request | `node bin run template-deploy --pr --issue <n>` (**new**) | Push `master` or `engine-private`, dispatch a workflow |
| Validate the pull request                 | `pull-request.ci.yml` (**new**), `coverall.ci.yml`        | Read a secret, publish, deploy                         |
| Integrate                                 | The merge into `master`                                   | —                                                      |
| Publish the template and the engines      | `npmpkg.ci.yml`, started by the merge                     | Deploy without a request                               |
| Deploy                                    | `engine-<conf-id>.cd.yml`, on request only                | Start on a push                                        |

## Development types

| Type        | Branch         | Issue label        | Typical commit types                                | Pull request title default |
| ----------- | -------------- | ------------------ | --------------------------------------------------- | -------------------------- |
| Feature     | `feat/<slug>`  | `type: feature`    | `feat`, `test`, `docs`                              | `feat: <Issue title>`      |
| Change      | `chg/<slug>`   | `type: change`     | `refactor`, `perf`, `style`, `build`, `infra`, `cd` | `refactor: <Issue title>`  |
| Bug fix     | `fix/<slug>`   | `type: fix`        | `fix`, `test`                                       | `fix: <Issue title>`       |
| Maintenance | `chore/<slug>` | `type: chore`      | `chore`, `ci`, `build`, `docs`, `test`              | `chore: <Issue title>`     |
| Experiment  | `exp/<slug>`   | `type: experiment` | any                                                 | `feat: <Issue title>`      |

The branch type classifies the development. The commit type classifies one commit. A Feature branch
can hold a `test` commit. The slug is lowercase kebab-case: `feat/spatial-index`, `fix/412-dispatch-ref`.
An Issue title that is already a Conventional Commit subject becomes the pull request title as it is.

## 1. Create the Issue

On the repository that the work changes, **Issues** → **New issue** → select the form of the
development type. Write the title as a Conventional Commit subject:

```text
feat(cyberia): add spatial entity indexing
```

Fill **Summary**, **Context**, **Acceptance criteria** and **Priority**, then **Create**. The form sets
the type label.

## 2. Select the development type

Use the table above. One rule decides it: a new capability is a Feature; a different behavior of an
existing capability is a Change; a defect is a Bug fix; work that changes no product behavior is
Maintenance; work that you can discard is an Experiment.

## 3. Check the Issue in the Project

Open the Project. The auto-add workflow puts the Issue in `Backlog`. If it is not there, add it from
the Issue sidebar: **Projects** → select the Project. Set **Priority**, then move it to `Ready`.

## 4. Create the branch

Start from the current `master`:

```bash
cd /home/dd/engine
git switch master
underpost pull .
git switch -c feat/spatial-index
```

The pull request mode links this branch to the Issue when it first publishes it (step 9). To link the
branch at once instead, create it from the Issue: sidebar **Development** → **Create a branch** →
name `feat/spatial-index` → **Create branch**, then:

```bash
underpost fetch . --prune
git switch feat/spatial-index
```

Move the Issue to `In Progress`.

## 5. Work locally

```bash
npm run dev                 # the development server
node bin test --changed     # the tests that the change can break
```

Commit small steps. Keep one theme in each commit.

## 6. Commit with Conventional Commits

```bash
git add src/projects/cyberia/
underpost cmt . feat cyberia 'add spatial entity indexing' --issue 123      # new: --issue
git add test/cyberia/
underpost cmt . test cyberia 'cover spatial entity indexing' --issue 123
underpost status --log 2
```

`underpost cmt` writes `type(scope): <emoji> description`. `--issue 123` adds the footer
`Refs: underpostnet/engine#123`: a bare number takes the GitHub `origin` of the repository. Name
another repository as `--issue underpost/cyberia-server#45`.

## 7. Issue references and the change summary

| Keyword                 | Where                             | Effect at the merge into the default branch                               |
| ----------------------- | --------------------------------- | ------------------------------------------------------------------------- |
| `Refs: owner/repo#123`  | Commit footer, pull request body  | A cross-reference only. The Issue stays open.                             |
| `Closes owner/repo#123` | The body of the last pull request | Links the pull request, and closes the Issue at the merge.                |
| `Fixes`, `Resolves`     | Same as `Closes`                  | Same as `Closes`. GitHub reads `close`, `fix`, `resolve` and their forms. |

Rules:

- A commit uses `Refs`, never a closing keyword. A closing keyword in a commit closes the Issue when the
  commit reaches the default branch, whatever pull request holds it.
- The pull request that completes the Issue says `Closes`. One step of a development across
  repositories says `Refs` (`--keep-issue-open`), and only the last pull request says `Closes`.
- GitHub reads closing keywords only in a pull request that targets the default branch.

You never write the `Change-Summary:` trailer by hand. The pipeline makes the change summary from
the subjects of the commits that a merge brings: each Conventional subject and each `[scope] subject`
is one entry. It carries the summary to `pwa-microservices-template` and to each `engine-*`
repository as the `Change-Summary:` trailer of their commits. `node bin release --change-summary`
reads it back.

```bash
node bin release --change-summary --from-n-commit 2 --format message
```

## 8. Publish the branch

The pull request mode publishes the branch. Before the first pull request, you can publish by hand:

```bash
underpost push .
```

A plain push leaves the branch unlinked when GitHub did not create it from the Issue (step 4).

## 9. Open or update the pull request (new)

```bash
node bin run template-deploy --pr --issue 123 --dry-run    # plan: reads only
node bin run template-deploy --pr --issue 123
```

```text
Branch        feat/spatial-index → master  https://github.com/underpostnet/engine/tree/feat/spatial-index  (push)
Issue         Closes underpostnet/engine#123  https://github.com/underpostnet/engine/issues/123  (linked)
Pull request  created #130  https://github.com/underpostnet/engine/pull/130
Project       underpost#1  In Progress
```

The pull request mode checks everything first, and writes only after every check passed:

1. `origin` is the root repository, `underpostnet/engine` or `underpost/engine`, and the credential can push to it.
2. The default branch comes from the repository metadata.
3. The branch is one of the five types, and it is not the default branch.
4. The Issue exists and is open. An Issue of another repository is allowed under `underpostnet` and
   `underpost`, named in full: `--issue underpost/cyberia-server#45`.
5. The work tree holds no uncommitted change, and `engine-private` holds no unpublished change or commit.
6. The secrets scan (`npm run security:secrets`) finds nothing.
7. `origin` holds no commit of the branch that the checkout lacks.

Then it links a branch that `origin` does not hold yet to the Issue, pushes the branch, and opens the
pull request with the title, the template and the Issue keyword. It adds the type label. If the
Project is configured (`GITHUB_PROJECT_NUMBER`), it reports the Status of the Issue.

It never pushes `master`, never pushes `engine-private` and never dispatches a workflow. It takes no
deploy path and no `--build`.

| Situation                                            | Behavior                                                                                                   |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `--pr` on the default branch                         | Refused: create a development branch.                                                                      |
| No `--issue`, an unknown or a closed Issue           | Refused before any write.                                                                                  |
| A branch outside `feat chg fix chore exp`            | Refused.                                                                                                   |
| `origin` is not the root repository                  | Refused.                                                                                                   |
| Uncommitted changes, or unpublished `engine-private` | Refused: commit or discard them; publish private configuration from `master` in publish mode.              |
| `origin` ahead of the branch                         | Refused: `underpost pull .` first.                                                                         |
| The branch and `origin` diverged                     | Refused. `--force` replaces the remote branch while it holds what the checkout fetched (force-with-lease). |
| An open pull request exists                          | Updated: the managed block of the body only. The title and the rest of the body stay.                      |
| A closed pull request exists                         | Refused: reopen it on GitHub and rerun, or use a new branch.                                               |
| A merged pull request exists                         | Refused: start a new branch from `master`.                                                                 |
| No credential, no push access, or GitHub refuses it  | Refused, with the step that needed it.                                                                     |
| The linked branches or the Project are unreadable    | A warning; the pull request still opens.                                                                   |
| The branch is on `origin` and not linked             | A warning: GitHub links only a branch that it creates. The `Closes` keyword links the pull request.        |

A repeated run with no new commit prints `unchanged` and writes nothing.

## 10. Review the pull request

Check the title: a squash merge commits it, and the change summary reads it. Fill **Summary**,
**Technical details**, **Testing**, **Compatibility and breaking changes**, **Operational and deployment
impact** and **Acceptance criteria**. Edit outside the managed block: a rerun keeps your text. Move
the Issue to `In Review`.

## 11. CI validation

Two workflows run on the pull request, with a read-only token and no secret:

- `CI | Pull request protocol` runs `node bin github pr-check` (**new**): the branch, a Conventional
  title and an Issue keyword. Run it locally:

  ```bash
  node bin github pr-check --branch=feat/spatial-index --title='feat(cyberia): add spatial entity indexing' --body='Closes underpostnet/engine#123'
  ```

- `CI | Coverall` runs the tests that the change can break.

No publication workflow starts on a pull request.

## 12. Resolve review comments

```bash
underpost cmt . fix cyberia 'keep the index after a reload' --issue 123
node bin run template-deploy --pr --issue 123
```

The rerun pushes the new commits and rewrites the commit list of the managed block. Resolve each
conversation on GitHub.

## 13. Merge into `master`

When the checks pass, select **Squash and merge**. Keep the title. Select **Confirm squash and merge**.
The merge closes the Issue when the body says `Closes`. The built-in workflows move the Issue and the
pull request to `Done`.

## 14. The root pipeline

The merge pushes `master`, and the push starts `npmpkg.ci.yml`:

1. The job `merged-pull-request` asks GitHub which merged pull request introduced the pushed commit.
2. When one did, `pwa-microservices-template` runs: it summarizes the commits of the push (`--since`
   the commit before the push), builds the template, commits it with the summary, and pushes it.
3. Then it dispatches each `engine-*.ci.yml` with the same summary.

The commit message never decides the run. A push to `master` that no merged pull request brought,
such as `release --deploy`, starts no publication: its sender dispatches `npmpkg.ci.yml` itself.

| Merge type   | Commits of the push             | Entries of the summary                                       |
| ------------ | ------------------------------- | ------------------------------------------------------------ |
| Squash       | One: the pull request title     | The title, when it is a Conventional subject                 |
| Merge commit | The merge commit and the branch | Each branch commit; the `Merge pull request` subject is none |
| Rebase       | The rebased commits             | Each commit                                                  |

When `before` is not in the history (a rewritten `master`), the summary falls back to the head commit.

Follow the run on **Actions** → **CI | Publish npm repository package**.

## 15. The downstream builds

Each `engine-<conf-id>.ci.yml` builds `dd-<conf-id>` from the engine, commits the result to
`engine-<conf-id>` with the summary, and pushes it. `engine-cyberia` also dispatches `ghpkg.ci.yml`.
The push of `pwa-microservices-template` starts its own `ghpkg.ci.yml`, which publishes
`pwa-microservices-template-ghpkg` and dispatches its organization mirror. Follow them on **Actions**
of `underpostnet/engine` and of `underpostnet/pwa-microservices-template`.

## 16. When CD runs

CD runs only on request. A merge builds and packages; it deploys nothing. Request a deployment from
`master`, after the merge:

```bash
git switch master && underpost pull .
node bin run template-deploy                                      # build chain only, no CD
node bin run template-deploy --cd --deploy-id dd-cyberia --sync   # build chain, then CD sync-and-deploy
node bin run template-deploy --cd --deploy-id dd-core --init      # build chain, then CD init
node bin run ssh-deploy --deploy-id dd-core --sync                # CD only, on the published build
node bin run ssh-deploy --deploy-id dd-core --deployment <id>     # CD only: reconcile one verified deployment
```

`--deploy-id` names a runtime deployment, never a repository or a configuration id. Without `--sync` and
`--init` the operation is `deploy`: the published state, deployed again. `--sync` is `sync-and-deploy`. `--init`
is the first deployment of a target that has none. The targets and the effect of each operation are in
[the cluster lifecycle reference](../../nexodev/reference/cluster-lifecycle.md#deployment-targets-and-operations).

Publish mode publishes `master` only. On any other branch it stops before the secrets scan, the push
and the dispatch. It pushes `engine-private` only to a private repository. `--force` replaces a remote
branch only while it holds what the checkout fetched. The dispatch carries `change_summary` and, with `--cd`,
`deploy_id`, `deploy_conf_id` and `deploy_operation`. Only the engine CI of `deploy_conf_id` receives the
`deploy_id`, and it dispatches `engine-<conf-id>.cd.yml` after its build. `ssh-deploy` dispatches that CD
workflow alone, and only in the workload source repository: the engine repository runs no production CD.
Before it dispatches, also with `--dry-run`, it reads the workflow file on the default branch and refuses a dispatch
the file does not take. A changed CD workflow therefore needs one `template-deploy` before `ssh-deploy` can use it.
`--plan`, `--execute` and `--deploy-plan` are stages of a stored release plan, not deployment
operations. A `release.cd.yml` run starts only from an explicit dispatch. It starts the image build of the engine and
reaches no host: a node takes a release only through its fleet sync.

## 17. Close the lifecycle

- The Issue is closed by the `Closes` merge, or close it by hand as **Completed**.
- The Project item is `Done`.
- For a development across repositories, close the central Issue with the last pull request.

## 18. Delete the branches

With **Automatically delete head branches** on, GitHub deletes the remote branch at the merge.
Otherwise, delete it:

```bash
underpost push . --delete feat/spatial-index
```

Then clean the checkout:

```bash
git switch master
underpost pull .
underpost fetch . --prune
git branch -d feat/spatial-index    # a merge commit
git branch -D feat/spatial-index    # a squash merge: Git cannot see it merged; check the pull request first
```

Delete a local branch only after the pull request page says **Merged**.
