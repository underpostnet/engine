# ADR 0077 — The public chain is one run, and its CD asks for a plan

## Status

Accepted for the code on 2026-12-28. Unit and integration tests cover it. GitHub did not run it yet.

## Context

- Production releases go through the private channel ([ADR 0030](0030-private-release-manifest-and-control-plane-source.md)). The public
  workflows still held a second way to deploy.
- Each step of the public chain started the next one with a dispatch. The first run was green when a later one failed.
- Five engine CI files held the same steps, and one of them had other steps. The list of the engines was in three places.
- The CD request went to the engine repository, and its guard names the workload source repository. So it never ran.
- A CD job printed the output of the host in a public log.
- The tests of a public repository ran after its push. A tree with a failed suite was already public, and its package,
  mirror and CD did not wait.

## Decision

1. **One run holds the chain.** `npmpkg.ci.yml` calls `packages.ci.yml`, `engine.ci.yml`, `ghpkg.ci.yml` and
   `mirror-to-org.yml` as reusable workflows. `needs` starts a step only after the success of the step before it.
2. **The CD workflows are the only list of the engines.** The chain reads `engine-*.cd.yml` of its checkout.
3. **A repository opts in when it exists.** The chain skips an absent engine, package or mirror repository with a notice.
4. **The CD asks for a plan.** It sends one `private-release` request for the stage `plan`. The operator approves the plan
   on the root workstation. The grant of the CD holds the role `private-release-operator` for its own deployment.
5. **The log holds no word of the host.** The first step masks the connection. The request client prints the result, the
   request id and the release id. It prints a generic line on each failure.
6. **An instance family has no CD of its own.** The release group of its deployment delivers it.
7. **Two test gates stand before the public pushes.** The job that builds a tree clones the commit to push, installs it
   from its lockfile and runs every suite the tree carries. The push is a later step of the same job.
   - The gate of the template stops the whole chain.
   - The gate of the npm packages runs their suites alone, packs them, installs the tarballs in an empty project and starts
     the CLI. It stops the push and the mirror of the packages only.
   - The gate of an engine runs the suites of the template and of its product. It stops the push, the package, the mirror
     and the CD of that engine only.
   - A gate holds no token. The gate of a tree names no suite: `test` with no selector is the only list. The test workflow
     of each public repository runs the same selection.
8. **Docker Hub holds eight images**: `underpost-engine`, `static`, and the `cyberia-client`, `cyberia-server` and
   `engine-cyberia` images with their `-dev` variants.

9. **The npm packages have a repository of their own.** `underpostnet/underpost` holds `underpost`,
   `@underpostnet/runtime` and `@underpostnet/pwa-builder` at the directories they have in the engine, with one lockfile
   for the three. The chain writes it with `underpost package --export`; `export.json` names the engine commit and the run.
10. **One tag publishes them.** A `v*` tag of that repository runs `publish.ci.yml`: Runtime, then Builder, then the
    CLI. The workflow checks every version before the first publication. A version already on npm from the same commit is
    skipped, so a run that stopped can continue; one from another commit stops it.
11. **Each npm name has one publisher.** The account `underpostnet` publishes `underpost`, `cyberia` and the scope
    `@underpostnet`. The organization mirrors publish the scope `@underpost`: the runtime, the Builder, the CLI and
    Cyberia. The publication of a source starts its mirror, and the tag there runs the same workflow on the same commit.
    The runner writes the name and the repository into the manifest. The template is a private package and publishes
    nothing.
12. **The platform image holds its application.** `underpost-engine` installs the CLI and the Builder from npm, and holds
    `dd-default` built. So the image comes after the publication of its version.

## Consequences

- The private release needs no public merge, workflow, package or image.
- A gate runs when the tree did not change too: a chain never continues from a tree that fails.
- The chain takes the time of the template suites, then the time of the slowest engine.
- The packages wait for the gate of the template: its suites cover their code too.
- Every npm name of version 4.5.0 gets the next versions: an installation under any of them continues to update.
- The CLI and Cyberia depend on `@underpostnet/runtime`, under every name. `@underpost/runtime` and `@underpost/pwa-builder`
  are copies for the readers of that scope.
- A mirror that publishes holds a publishing secret until its packages have a trusted publisher.
- A leaked CD key can make a plan of one deployment. It cannot approve, build or deploy.
- No CD runs before the policy holds its `service:cd-<repository>` principal.
- The executor keeps its actions `deploy-target` and `deploy-instance`. No workflow sends them.
- The workflows of a product repository call `node packages/underpost-cli/bin`: its root binary can be the one of the
  product, which refuses a platform command.
- `template-deploy --cd` takes no `--sync`, `--init` or `--build-bundle`: the plan and the release own these choices.
