# ADR 0074 — A production image holds the client, and a pod only runs it

## Status

Accepted for the code on 2026-12-27. The tests check the pod command, the build inputs and the Dockerfile of each deployment. No
image was built with this rule for the Express runtime yet.

## Context

- The Express image had the engine only. Each pod installed the packages and built its clients when it started.
- A start took minutes and memory, needed the npm registry, and failed on an error that only a build can have.
- The Cyberia image and the static image built their content already ([ADR 0071](0071-the-static-image-builds-a-client-and-holds-no-server.md)).
- A production deploy assigned the ports again from the route table. The sealed environment kept the old port, so a new
  route of one deployment stopped the next pod of another one.

## Decision

1. **Each staged image builds the clients of its deployment.** This is a rule of the contract, not an option of a catalog.
2. **A production pod runs `underpost start <deploy-id> production --run`.** `--build` refuses to run in a production pod.
3. **The published configuration is an input of the platform image.** The build context has it in `workloadConfig/`, at the commit
   that the deployment mounts. The last stage of the image does not have it.
4. **The deployment resolves its configuration once.** The image and the pods read the same commit. No option changes it later.
5. **The published configuration has complete replicas.** Each replica has its `conf.*.json` and its `package.json`, because its
   client builds in the image and its server runs in the pod of its deployment.
6. **An immutable deployment keeps the ports of its committed configuration.** Its rollout does not run `deploy --sync`.
7. **A development deployment keeps its two ways.** Its pod builds the client, or restores the bundle of the host.

## Consequences

- An error of a client stops the release at its build. Production does not change.
- The image build takes the time and the memory of the client build: 5 GiB for the Express image, as for Cyberia.
- The runtime stage of the Express image has no `sudo`.
- A change of `conf.client.json` or `conf.ssr.json` needs a new image, so a new release.
- After `client --sync-env-port`, seal the environment of each deployment that has a new port.
