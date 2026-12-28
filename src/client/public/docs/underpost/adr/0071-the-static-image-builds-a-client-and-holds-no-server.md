# ADR 0071 — The static image builds a client and holds no server

## Status

Accepted for the code on 2026-12-27. The build steps ran on a workstation with Caddy 2.11.9. No container image was made yet.

## Context

- A route of `dd-static` was one repository or one redirect. A PWA client of the platform had one way to production: a
  deployment with the Express runtime.
- The staging host needs the client only. Its API is the one of another deployment.
- The Builder of the clients is a package with no server in its dependencies.

## Decision

1. **A static route names one repository, one client or one redirect.** `client` is a client of `conf.client.json` of the same
   deployment. `apiBaseHost` names the host of its API.
2. **The release puts the configuration in the build context.** `sites/conf/` has the client routes of `conf.server.json`, and the
   clients and views that they use. A route field that needs a server, such as `apis`, `db` or `ws`, stops the plan.
3. **One stage builds the clients.** It installs the locked dependencies with no install script, then runs the Builder. With no
   client route, it does nothing.
4. **The final stage takes the files only.** It has Caddy and the public tree. It has no Node.js, no npm package and no Express.
5. **The public tree has the path of each other deployment.** The status pages of the platform come from it with no new code.

## Consequences

- The build reads the npm registry, so its network policy names `registry.npmjs.org`.
- The API must have the static host in its `origins`.
- The files of a client have no hash in their name. Caddy sends `max-age=0`, and the browser asks for each file again.
- A change of a client needs a new release of `dd-static`.
