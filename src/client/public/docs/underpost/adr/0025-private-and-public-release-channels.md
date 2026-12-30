# ADR 0025 — Private and public release channels

## Status

Accepted for the code on 2026-12-05. No live run of the private path has passed yet.

## Context

- A private runbook pushed `master` of the public `underpostnet/engine` before a private deploy. Branch protection
  refuses that push, and a private validation is no public integration.
- One flag both selected a channel and pushed a repository (`--update-private`); three other booleans selected a
  channel (`--private`, `--private-source`, a script switch).
- The npm publishers skipped a version already on npm without an error, so a new build under an old version never
  published and nothing said so.

## Decision

1. **Three pipelines.** Private source-channel promotion, private deployment, and public integration with its
   release are separate, each with its own commands and writes
   ([release operations](../../nexodev/reference/release-operations.md)).
2. **No workstation pushes a protected branch.** Public integration is a pull request
   (`node bin run template-deploy --pr`). An audit test rejects a push of `master` or `main` in runbooks, scripts and
   workflows, and any Git push, publication or dispatch in the private deploy scripts.
3. **One channel selector.** `--channel public|private` selects a channel and grants no write. A write has its own
   operation: `release publish` and `--source-sync` push Git, each with a dry run that prints every destination;
   `--source-sync` refuses the public channel, which only CI writes from a merged pull request.
4. **Images by channel.** The public channel runs the image CI pushed to Docker Hub, by digest. The private channel
   builds each image on the control host and loads it into the workload nodes, by digest; it never pushes an image.
5. **Immutable versions.** A publisher fails on a version already on npm.

## Alternatives considered

- **Keep `--update-private` and document it.** One flag would still select and write at once.
- **Push the validation commit to a private branch of `underpostnet/engine`.** A private branch of a public repository is
  public.
- **Candidate archives** (a snapshot of the working trees, copied to the host). Rejected on 2026-12-05: the private
  channel reads the private GitHub repositories at exact commits, and Git already holds the history and integrity of
  each source.

## Consequences

- The private channel reads and writes the private GitHub repositories of ADR 0024 only (operator decision,
  2026-12-05).
- Today Stage C of `sync-deploy.sh` pushes the deploy configuration, and `engine-private/deploy` with its keys and
  passwords, to the private configuration repository, and each pod clones it and the engine source when it starts.
  The target contract: the control host materializes each configuration revision as immutable, digest-named
  Kubernetes objects, pods clone nothing, and a rollback restores image, configuration, bundle, content release and
  traffic together. A live rollback test proves it.
- The next coordinated npm release needs a new version: `underpost@4.5.0` is taken.

## Verification

- `test/underpost/audit/release-side-effects.test.js`
- `test/underpost/unit/image-build.test.js`, `test/cyberia/unit/content-release.test.js`
