# ADR 0019 — CLI execution context and core boundary

## Status

Accepted. It extends [ADR 0013](0013-command-execution-and-privileges.md) and
[ADR 0014](0014-operational-cli-domains.md). [ADR 0020](0020-platform-package-topology.md) supersedes decision 3
for `new` and for the global installation as a resource root; decision 2 is transitional until ADR 0020
decision 8 is complete.

## Context

- The CLI read `./engine-private` from the working directory. A command run outside the engine checkout
  failed: `underpost wireguard --connect-uri` from `/home/dd` reported no identity in
  `./engine-private/deploy/nodes`.
- Six modules derived the root of their scripts as `options.dev ? '.' : $(npm root -g)/underpost`. Each
  derivation started `npm`.
- Runners changed the working directory of the process with `shellCd('/home/dd/engine')`.
- Every command loaded the client build: `src/index.js` imported the client and static domains, `run.js`
  the client bundle, `deploy.js` and `path-routes.js` route helpers of the client build, and the mailer the
  SSR module. `esbuild`, `favicons`, `html-minifier-terser`, `sitemap` and `marked` loaded at startup.
- `get-traffic` probed one public URL at a time with a blocking `curl`. It printed nothing until every probe
  ended, and it showed a failed cluster read as `missing`.
- `src/server/network/dns.js` held three domains: the IP addresses, the nftables firewall and the dynamic
  DNS.
- `socketsecurity --fix --ci` kept a partial remediation in the work tree when the gate failed.

## Decisions

1. **One execution context.** `executionContextFactory` of `src/server/runtime/environment.js` resolves the
   package root (`CLI_ROOT`, from the module location), the workspace root, the host configuration root and
   the caller directory. A workspace is a directory with `package.json` and `engine-private/` or
   `underpost.config.js`. The workspace root comes from the first source that names one:
   `--project-dir`, `UNDERPOST_PROJECT_DIR` of the shell, the nearest workspace at or above the caller
   directory, `UNDERPOST_PROJECT_DIR` of the host configuration store. A named root that is not a workspace
   is an expected error: exit code 3.
2. **The kernel enters the workspace once.** The `preAction` hook makes the workspace root the working
   directory before a project command runs, and loads its `.env` when no host store exists. The relative
   paths of a project command resolve from the workspace root. The repository commands act on the caller
   directory and never enter: `new`, `clone`, `fetch`, `pull`, `push`, `sync`, `discard`, `init`, `status`,
   `cmt`, `merge-dependabot`, `github dispatch|repo|pr-check` and `root`. No runner changes the working
   directory; a child process gets `cwd`. Transitional: ADR 0020 decision 8 resolves every path from the
   immutable execution context, and the kernel stops entering the workspace when the ratchet of
   `test/underpost/audit/workspace-paths.test.js` reaches zero.
3. **Scripts resolve from the package that runs.** `resourceRootFactory(dev)` returns the workspace with
   `--dev`, else `CLI_ROOT`. Superseded for `new` by ADR 0020 decision 1: `new` unpacks a pinned template archive and never copies the global
   installation. Until that lands, `new` still copies it.
4. **The client build loads on demand.** `Underpost.client` and `Underpost.static` load their module on the
   first call. The bundle runners and the mailer load the client build when they run. The routes of the
   static documents a build writes are a contract of `src/server/network/view-routes.js`: the build writes
   them and `deploy` routes them, and neither side needs the other. The audit
   `test/underpost/audit/cli-core-boundary.test.js` fails when the startup graph of `bin/index.js` reaches
   `src/client-builder/`, a browser module other than `CommonJs.js`, a client build package or `workbox-*`.
5. **The traffic report has two phases.** `src/server/ops/traffic-report.js` reads the cluster in seven list
   calls, whatever the number of hosts, and prints the inventory. It then probes each public URL once in a
   bounded pool, and prints again. A failed read has a cause (`not-installed`, `forbidden`, `unauthorized`,
   `no-context`, `timeout`, `unreachable`, `invalid-response`, `failed`); its facts are `unknown`, and the
   command exits 3. A route shows its controller state. Ctrl+C stops the probes, prints what finished and
   exits 130. `--json` keeps stdout for one JSON document.
6. **IP, firewall and DNS are three modules.** `ip.js` (`Underpost.ip`), `firewall.js`
   (`Underpost.firewall`) and `dns.js` (`Underpost.dns`, the dynamic DNS of the `dns` cron job). The `ip`
   command keeps its firewall flags: remote payloads run them with node CLIs of every version. The firewall
   runs `nft` through the privilege boundary, writes `ip6` rules for an IPv6 address, and refuses a bad
   address, an empty address list or a bad port list before it changes a rule.
7. **The local data has an inventory.** Superseded by
   [ADR 0020](0020-platform-package-topology.md) decision 2: `.underpost` holds documents only.
8. **A remediation is one change.** `socketsecurity --fix` does not start over uncommitted changes to
   `package.json`, `package-lock.json` or `.socket/manifest.json`, and restores them when the audit after it
   fails `--fail-on`.

## Alternatives considered

- **Anchor each `./engine-private` path to the workspace root.** About 380 source lines and as many test
  fixtures address these relative paths. One entry per command gives the same result. Rejected for now.
- **The `@underpost/pwa-builder` package in this change.** The published `underpost` package is the template:
  the CLI, the application runtime and the client build in one. The server runtime renders SSR with the client
  build modules, and pods build or restore client bundles with the global CLI. A split needs three packages
  (infrastructure CLI, client build, application runtime), image and template changes, and a release in which
  every node runs a CLI that knows both layouts. Deferred.
- **A `firewall` command beside the `ip` flags.** Two surfaces for one action, while remote payloads use `ip`.
  Rejected.
- **Retries of a traffic probe.** A probe is one observation, and `curl` follows the redirects. Rejected.

## Consequences

- On the operator laptop, `underpost --version` starts in 0.68 s instead of 0.79 s, with a peak RSS of
  150 MB instead of 172 MB. The startup graph holds 125 modules instead of 138.
- `UnderpostClient` and `UnderpostStatic` are no longer named exports of the package entry. A program
  imports `src/cli/client.js` or `src/cli/static.js`.
- `wireguard --connect-uri` prints the absolute key path, so the command works from any directory.

## Known limitations

- By default, the host configuration store stays in the global npm installation; a host without one uses the
  user configuration root, never a workspace. `--config-dir` and `UNDERPOST_CONFIG_DIR` name another root; ADR 0020
  decision 9 sets the roots.
  The CronJobs do not mount the store: an `envFrom` Secret carries its values.
- `mongoose`, `cloudinary`, `jszip` and `clipboardy` still load at startup; ADR 0020 decision 5 names their
  providers and system tools. `socket.io`, `nodemailer`, `express` and `morgan` no longer do.
- The static IPv4 binding of `ip.js` still embeds `sudo`.
- `run shared-dir` gave every file mode 2775, private keys included. It now keeps a file private when only
  its owner can read it; files it made readable before stay readable. `permissions repair` plans their repair
  (ADR 0020 decision 10).

## Verification pending

- `get-traffic` on a live cluster: route states, EndpointSlices and the read count.
- A node with `UNDERPOST_PROJECT_DIR` in its host configuration, running a project command from `/root`.
- `socketsecurity --fix --ci` on a checkout with a fixable advisory.

## Deferred work

- The client build package and its versioned plugin contract (ADR 0020 decisions 6 and 7).
- A Grafana dashboard of workload delivery.
- The decomposition of `run.js` by domain.
- One remediation policy across the product packages.
