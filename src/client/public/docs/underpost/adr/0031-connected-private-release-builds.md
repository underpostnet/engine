# ADR 0031 — Connected private release builds, release product checkouts and a host trust root

## Status

Accepted for the code on 2026-12-07. It replaces decision 6 of
[ADR 0030](0030-private-release-manifest-and-control-plane-source.md) (an offline build for every release) and amends
its decisions 4, 5 and 8. The tests use local repositories, real Git, real SSH signatures and a local egress proxy. No
image was built, no node or cluster changed.
[ADR 0032](0032-identity-policy-trust-anchor-and-operation-authorization.md) amends decision 7: the trust root is a
projection of a verified identity policy. Amended on 2026-12-20: decision 3 (a network namespace in place of a named
Podman network) and decisions 9 and 10. [ADR 0046](0046-a-private-release-builds-on-a-selected-build-node.md) amends
decisions 3 and 9 on 2026-12-21: the build runs on the build node of the plan, with the resources of each image.

## Context

- ADR 0030 made every release build offline, but the three release Dockerfiles download Node, OS packages, npm
  packages and Go modules. The build refused them all: no private release could build.
- A public dependency download is a read. The private channel must keep private source out of public repositories
  and publish nothing; it does not need to forbid dependency reads.
- The runbook asked the operator to move every product checkout of the control host, while `acquire` also fetched
  every source into the release: two models of one thing.
- The allowed signers lived in `engine-private`, a source the release reads: it could not be its own trust root.

## Decision

1. **Two build profiles, `connected` by default.** The plan records the profile. `connected` reads the public
   endpoints of the dependency policy; `offline` (optional) reads nothing during the build and needs a complete cache.
   Both write the same manifest evidence.
2. **One dependency policy per product.** The catalog declares the public endpoints by category
   (`capabilities.build.endpoints`, categories in `DEPENDENCY_CATEGORIES`) and the pinned downloads (`artifacts.files`,
   the existing contract of LAMPP), here the Node archive per platform. The plan records the policy with its revision.
3. **Egress enforcement outside the Dockerfile.** A connected build joins a network namespace that holds the loopback
   interface only: `underpost-release` in the evidence. Rootless Podman builds on no named network. The one way out is a
   forwarder on that loopback, which passes each connection to the socket of the egress proxy. The proxy tunnels HTTPS
   to port 443 and forwards plain `GET`/`HEAD` to policy hosts only, and logs each request. The builder pulls the base
   images in that namespace too: the host rule refuses its traffic, loopback included. Dependency reads of root use the
   same proxy on the host loopback. Each read has an environment that holds no credential. The namespace, the proxy
   and its log are on the build node of the plan.
4. **One release-bound dependency step.** `private-release dependencies <release>` checks each Dockerfile against its
   profile, each lockfile against its manifest, integrity and registries, pulls each base image by its fixed tag and
   records its digest, and records the Node pin. The build pulls no base and checks each base id first.
5. **Mode-aware Dockerfile rules.** `connected` refuses an unknown host, a download with no `sha256sum` check, a piped
   remote script, a mutating `npm install` and Go settings that skip checksums; `offline` refuses every network read;
   both refuse a publication and a moving base tag. The staged CLI install is the one recorded limitation.
6. **Release product checkouts.** `acquire` makes a detached worktree of each product in the release. The deploy reads
   products only there: `UNDERPOST_RELEASE_SOURCES` drives `productCheckoutPath` of the runtime, the one resolver of
   product trees. The operator moves only the control-plane runner and `engine-private`.
7. **A host trust root.** Release signatures verify against `release/allowed_signers` in the config root of the
   control host, put there out of band.
8. **No install in a production pod.** A production Release Job runs its image as built.
9. **The capabilities of a package installation.** A build drops every capability, then adds `CHOWN`, `DAC_OVERRIDE`,
   `FOWNER`, `FSETID`, `SETFCAP`, `SETGID` and `SETUID` in the user namespace of the builder. With none, `dnf` cannot
   write `/usr/lib64`. `no-new-privileges`, the resource limits of the image in the plan and the rootless account
   stay.
10. **The CLI archive carries its workspace packages.** `package --stage-cli` bundles `@underpostnet/runtime`, which no
    registry holds. The build stages this archive in the context of each image.

## Alternatives considered

- **Keep the offline build as the default.** Rejected: the first release does not need an air gap, and it would need
  every input staged in a form each Dockerfile reads.
- **A host firewall.** Not taken: a namespace with one proxy needs no change of the host firewall and logs each
  request.
- **Rewrite each `FROM` as a digest build argument.** Not taken: the dependency step records the digest, tags it
  locally, and the build checks the id before it starts with `--pull=never`.

## Consequences

- The engine image installs its deploy manifest with `npm ci`. `cyberia release build` writes
  `conf/dd-cyberia/package-lock.json` beside the manifest (`underpost package --write-manifest --lockfile`): npm
  resolves it against the engine workspaces and the engine lockfile.
- `cyberia-server` and `cyberia-client` change their Dockerfiles (pinned Node checksum, OS repositories on
  `dl.rockylinux.org`) in their own repositories.
- A stage that installs OS packages pins `baseurl` to a policy host: a mirror list names random hosts. The dependency
  step refuses a Dockerfile that does not.
- OS packages install the newest version of the pinned repositories; the SBOM records each. The staged CLI package
  resolves its dependencies with no lockfile. Both are recorded limitations in `dependencies.json`.

## Verification

- `test/underpost/unit/build-inputs.test.js`, `private-release-manifest.test.js`, `image-build.test.js`,
  `prepare-host.test.js`; `packages/underpost-runtime/test/{catalog,release}.test.js`.
- `test/underpost/integration/security/private-release.test.js`: acquisition with product checkouts, the dependency
  step with no credential and a write-once record, a lockfile refused before any read, and the egress proxy.
