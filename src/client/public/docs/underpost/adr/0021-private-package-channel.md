# ADR 0021 — Private package channel

## Status

Proposed on 2026-12-03. A loopback rehearsal with Verdaccio 7.1.3 passed on 2026-12-03. Nothing in this ADR is
deployed: the production registry, its hostname, its credentials and the first publication each need their own
approval. It extends [ADR 0020](0020-platform-package-topology.md) decisions 3 and 4. The package names and repositories of this record are superseded by
[ADR 0023](0023-product-boundary-and-package-identities.md): `@underpostnet/runtime` and `@underpostnet/pwa-builder`, in
`underpostnet/underpost`.

## Context

- **Three canonical names.** ADR 0020 keeps `underpost` (unscoped), `@underpost/runtime` and
  `@underpost/pwa-builder`. The operator decision of 2026-12-03 keeps these names: Core is not renamed to fit a
  registry.
- **npm routes by scope.** npm sends a scoped name to the registry of its scope (`@underpost:registry`), and an
  unscoped name to the default registry only. A private `underpost` therefore needs a private registry as the
  default registry of each install that reads it.
- **The public registry.** On `registry.npmjs.org`, a private package must be scoped; an unscoped package is always
  public.
- **GitHub Packages.** Its npm registry holds scoped packages only. It cannot hold `underpost`.
- **Lockfiles.** A lockfile records the `resolved` URL of each package. A lockfile is stable only when the
  registry hostname is stable. `replace-registry-host=always` rewrites every host, the public one included.
- **Dependency confusion.** A registry that proxies the public registry must never serve a public package under a
  name of ours: `underpost` exists on the public registry.

## Comparison

| Registry                 | Unscoped `underpost` | Auth from CI and image builds              | Immutable versions               | Audit            | Backup and restore      | Cost and limits                                 |
| ------------------------ | -------------------- | ------------------------------------------ | -------------------------------- | ---------------- | ----------------------- | ----------------------------------------------- |
| npmjs.com (private)      | No (scoped only)     | Tokens; OIDC for public publish only       | Yes (no republish of a version)  | Limited          | Not ours                | Paid organization                               |
| GitHub Packages          | No (scoped only)     | `GITHUB_TOKEN`, PATs                       | Yes                              | GitHub audit log | Not ours                | Included                                        |
| Verdaccio (self-hosted)  | Yes                  | htpasswd users, JWT tokens; per-name rules | `unpublish` off by configuration | Server logs      | Storage directory       | Free; we operate it                             |
| AWS CodeArtifact         | Yes                  | IAM, OIDC from Actions; 15 min to 12 h     | Yes; origin controls per package | CloudTrail       | Managed                 | Per GB and request; AWS account                 |
| Google Artifact Registry | Yes (to verify)      | Short-lived OAuth tokens                   | Yes                              | Cloud Audit Logs | Managed                 | Per GB; Google Cloud project                    |
| Sonatype Nexus CE        | Yes                  | Users, tokens                              | Configurable                     | Server logs      | Blob store and database | Free: 40,000 components, 100,000 requests a day |
| JFrog Artifactory        | Yes                  | Users, tokens, OIDC                        | Yes                              | Yes              | Managed or ours         | Commercial                                      |
| Cloudsmith               | Yes                  | Tokens, OIDC                               | Yes                              | Yes              | Managed                 | Commercial                                      |

## Decision (proposed)

1. **Verdaccio is the package channel.** It holds all three names with no rename, it runs on infrastructure we
   operate, and it costs no license. AWS CodeArtifact is the managed alternative: choose it when the operator
   prefers no registry to operate, at the cost of an AWS account and short-lived tokens in every consumer.
2. **One stable hostname.** The registry has one HTTPS name that never changes. Every lockfile records it. A move
   of the registry keeps the name.
3. **Our names are local only.** `underpost` and `@underpost/*` resolve from the registry storage only, with no
   proxy to the public registry. Every other name proxies to `registry.npmjs.org`. This stops dependency confusion.
4. **Access.**
   - Read: one read-only token for each consumer class: operator machines, CI, image builds.
   - Publish: the release workflow of each projection only.
   - Revoke a token by its consumer class; no token is shared between classes.
   - No anonymous access: every name, ours and proxied, needs an authenticated user.
   - No self-registration: the operator provisions each user.
   - Tokens expire: JWT with a lifetime of 1 h, and no legacy token.
5. **Retention.** Only a registry administrator can unpublish our names; no release identity can. A published
   version is immutable: a bad version gets a deprecation and a new version.
6. **Backup.** Back up the storage directory and the configuration after each publication, and once a day. Restore
   is rehearsed before the first production use.
7. **Credentials.**
   - No token is in `.npmrc` of a repository, a lockfile, an image layer or a log.
   - A channel install writes a user configuration in a scratch directory that names the variable
     `UNDERPOST_PACKAGE_REGISTRY_TOKEN`; npm expands it. `underpost` writes no token.
   - An image build gets the token as a build secret (`--secret`), never as a build argument.
8. **Inputs.** The registry (`UNDERPOST_PACKAGE_REGISTRY`) and the package visibility
   (`UNDERPOST_PACKAGE_VISIBILITY`) are explicit release inputs. The source channel (`--channel`) and the
   environment never select them. The release manifest records both.
9. **Flows.**
   - Local: the operator sets the two variables and a read token; `npm ci` reads the channel.
   - CI: the workflow reads the token from a repository secret, or from OIDC with CodeArtifact.
   - Image build: the context carries the lockfile; the build mounts the token as a secret for `npm ci` only.
10. **Lockfiles wait for the channel.** The Core and template lockfiles that depend on our packages are generated
    only after the channel works from a clean environment: no workspace link, no developer cache.

## Rehearsal configuration

The rehearsal ran on `127.0.0.1` with test-only users and storage in a scratch directory. A production registry adds
HTTPS behind a trusted proxy (`trustProxy` names that proxy only), durable storage with a tested restore,
monitoring, and a recovery owner.

```yaml
storage: ./storage
listen: 127.0.0.1:4873
web:
  enable: false
auth:
  htpasswd:
    file: ./htpasswd
    max_users: -1
    algorithm: bcrypt
    rounds: 10
uplinks:
  npmjs:
    url: https://registry.npmjs.org/
packages:
  'underpost':
    access: $authenticated
    publish: underpost-publisher
    unpublish: underpost-registry-admin
  '@underpostnet/*':
    access: $authenticated
    publish: underpost-publisher
    unpublish: underpost-registry-admin
  '**':
    access: $authenticated
    publish: underpost-registry-admin
    unpublish: underpost-registry-admin
    proxy: npmjs
security:
  api:
    legacy: false
    jwt:
      sign:
        expiresIn: 1h
  web:
    sign:
      expiresIn: 1h
publish:
  allow_offline: false
  check_owners: true
middlewares:
  audit:
    enabled: false
max_body_size: 50mb
```

- Our names have no `proxy`: a public package of the same name is never served.
- No user publishes a proxied name: `underpost-registry-admin` is the administrator identity, not a release identity.
- A user gets a token on the login endpoint with its password once; npm then sends the token only.

## Alternatives considered

- **GitHub Packages for everything.** It needs the rename of Core to `@underpost/underpost`. Rejected by the
  operator decision of 2026-12-03.
- **Split channels.** Scoped packages on GitHub Packages, `underpost` elsewhere. Two registries, two auth
  contracts and two backups for one release. Rejected.
- **GitHub Actions artifacts.** Short-lived, and no `npm ci` reads them. Not a channel.
- **Vendored tarballs.** The images vendor the workspace tarballs (`file:vendor/…`) until the channel exists. A
  tarball changes with every source change of its package, so each image lockfile changes with it. It is a bridge,
  not a channel.

## Consequences

- `underpost package --lock-package` resolves a projection that depends on another projection through the channel,
  and refuses when no channel is configured or the channel refuses the token. A lockfile with a credential or
  another registry host fails.
- The application template holds its lockfile, resolved through the channel. With no channel the template has no
  lockfile, and the release manifest is not complete.
- The publication stage reads the registry first. A version that is present is a success only when its integrity
  is the one of the local tarball; another integrity fails the stage.
- The plan of `underpost run template-deploy` lists the package and image publication stages as gated until the
  channel and the image registry are configured.

## Verification

Done on 2026-12-03, outside production:

- The channel configuration refuses a registry URL with a credential, plain HTTP off loopback and a missing
  visibility. The scratch user configuration names the token variable, never the token. The lockfile check finds a
  foreign registry host and a credential.
- Loopback rehearsal (Verdaccio 7.1.3, the configuration above):
  - Anonymous and forged-token reads of the three names, their tarballs and a proxied name: 401.
    Self-registration: 409.
  - The reader cannot publish, unpublish or deprecate (403). The publisher cannot unpublish (403), publish a public
    name (403), or publish a present version again, with the same bytes or other bytes.
  - The reader sees only the published version of `underpost`; the public registry holds 202 versions of that name.
  - The registry integrity of each package equals its preview tarball and the release manifest of the run.
  - Two resolutions of the Core lockfile and of the template give the same bytes. Every `resolved` URL is the
    channel, with no credential.
  - Clean rooms (no user configuration, no cache, the read token only) install the Core projection with `npm ci`,
    the CLI with `npm install -g`, and an application with `underpost new` and `underpost install`. Every request
    went to the channel.
  - No token or password is in a log, a lockfile, a tarball or a record.
- A production registry is not done: it needs its own approval.
