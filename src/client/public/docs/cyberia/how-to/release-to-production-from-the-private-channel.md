# Release Cyberia to production from the private channel

> **NO-GO.** No live run of this procedure has passed. Each gate below needs its own operator approval. The gates
> marked _blocked_ wait for evidence that does not exist yet; do not run a step whose gate is blocked.

This runbook takes the engine `dd-cyberia` and the instances `mmo-server` (`cyberia-server`) and `mmo-client`
(`cyberia-client`) to production on the private channel. The control host builds every image and loads it into the
workload nodes; nothing goes to Docker Hub, npm or a public repository. [Deploy a Cyberia
release](deploy-a-release.md) explains each deploy stage; [Deployment
configuration](../../nexodev/reference/deployment-configuration.md) is the reference of the descriptor, the
publishers and the pod check.

| Label             | What the step changes                                                      |
| ----------------- | -------------------------------------------------------------------------- |
| read-only         | nothing: it reads and reports                                              |
| local             | files and checkouts of the machine that runs it                            |
| local commit      | a commit in a local checkout only                                          |
| private Git write | the `main` branch of one existing private repository, after your approval  |
| provider          | a credential at its provider                                               |
| host              | one named host, after your approval                                        |
| cluster           | images on the workload nodes, Kubernetes objects, traffic and Release Jobs |

## The three checkouts of the control host

| Path                              | Role                                                                     | Changed by                                    |
| --------------------------------- | ------------------------------------------------------------------------ | --------------------------------------------- |
| `/home/dd/engine`                 | control plane: the canonical `underpostnet/engine` at an approved commit | you, at gate G7, to one exact commit          |
| `/home/dd/engine/engine-private`  | shared private configuration and the SOPS store                          | you, at gate G4 (encrypted manifests only)    |
| `engine-cyberia-private@<commit>` | workload source the image is built from                                  | the source publisher (G6); read by the deploy |

The deploy never pulls over `/home/dd/engine`: every script checks that it stands at `CONTROL_PLANE_COMMIT` and
stops otherwise. The descriptor reads the tip of `engine-cyberia-private/main` and refuses it unless its
`Underpost-Generator` trailer names that same control-plane commit. Workers hold no checkout and no GitHub
credential: they receive images by digest.

## Repositories and publications

You create, name, archive and delete private repositories by hand; no command does. Every publication writes the
`main` branch of an existing private repository as a plain fast-forward of the head it read, in a scratch repository:
no checkout of yours changes, and a remote that moved rejects it. Its receipt names the destination, branch, source,
generator commit, remote and expected head, tree id, every added, modified and removed path, the scan and the
workflows a push would start. A workflow that would write outside the repository refuses the publication.

| Repository                                   | Role                       | Publisher                                                   |
| -------------------------------------------- | -------------------------- | ----------------------------------------------------------- |
| `underpostnet/engine-cyberia-private`        | private source channel     | `node bin/build dd-cyberia --channel private --source-sync` |
| `underpostnet/engine-cyberia-config-private` | workload configuration     | `node bin/build dd-cyberia --conf`                          |
| `underpostnet/cyberia-*-private`             | product sources            | `node bin/cyberia release publish --channel private`        |
| `underpostnet/engine-private`                | shared configuration, SOPS | a reviewed commit and push of yours                         |

A replaced branch tip does not remove a credential from the history, clones or caches: rotate it (G1).

## Gates

Each gate is its own approval; one approval never implies the next. Record the command, host, actor, time, result and
evidence of each.

| Gate | Where        | Command                                                                                                                                              | Label             | Status  |
| ---- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- | ------- |
| G0   | test host    | `node bin package dd-cyberia --install`, then `node bin test <project> --itc` one project at a time                                                  | local             | blocked |
| G1   | providers    | rows 1 to 8 of the credential incident record, GitHub tokens first                                                                                   | provider          | ready   |
| G2   | control host | `node bin secret status --env production --args audit=cluster` on every control-plane node                                                           | read-only         | ready   |
| G3   | workstation  | review the changed paths, then commit them on a local candidate branch of engine, engine-private and products                                        | local commit      | ready   |
| G4   | control host | `node bin secret setup --env production --args workload=dd-cyberia --dry-run`, then without it; commit, push                                         | private Git write | ready   |
| G5   | workstation  | `node bin/build dd-cyberia --conf --dry-run`, then `--expect-head <remoteHead>`                                                                      | private Git write | ready   |
| G6   | workstation  | `node bin/cyberia release publish --channel private`; `node bin/build dd-cyberia --channel private --source-sync`; each `--dry-run` first            | private Git write | ready   |
| G7   | control host | the exact-commit checkout below                                                                                                                      | host              | ready   |
| G8   | control host | `node bin deployment build <deployment>` (inside G9)                                                                                                 | host              | ready   |
| G9   | control host | `CONTROL_PLANE_COMMIT=<commit> REPLICAS=<approved> RESTORE_POINT=<backup> RESTORE_POINT_VERIFIED_BY=<operator> ./deploy/dd-cyberia/release-group.sh` | cluster           | ready   |
| G10  | candidate    | a failure before promotion on the candidate colour, a restart of the old pods, then `deployment group-recover`                                       | cluster           | ready   |
| G11  | control host | delete `underpost-config` once the G2 inventory names no consumer and no retained revision                                                           | cluster           | blocked |

- **G0** is blocked on this workstation: `cyberia:unit`, `cyberia:integration` and `ecosystem:contract` go over the
  memory reserve of the test runner. Run them on a host with more free memory.
- **G1** rotates credentials (rows 1 to 8). Row 9 (`underpost-config`) is G11 and row 10 (the configuration channel)
  is G5: neither is a rotation.
- **G2** prints the encryption providers of each kube-apiserver, samples the stored Secrets of the workload namespace
  in etcd by prefix, lists every subject a binding lets read Secrets, and names every object that still reads
  `underpost-config`. It prints types, counts and names, never a value.
- **G3** makes the exact inputs: never reset, clean or overwrite a worktree to make one, and push nothing public.
- **G4** seals each consumer: the engine, every instance (`mmo-server`, `mmo-client` and their variants) and the
  data-release Jobs. The dry run names the kept, dropped and unclassified keys of each; an unclassified key stops it.
- **G5** publishes only the allowlisted runtime files of engine-private HEAD, from the engine-private commit the
  control host will hold.
- **G6**: a push to `engine-cyberia-private/main` starts only the read-only template test; the publisher refuses any
  workflow that would write outside the repository.
- **G8** runs inside G9: each deployment builds its image from a staged context, checks it and writes its SBOM and
  provenance before any other node gets it.
- **G9** needs `REPLICAS` from your capacity plan and a verified backup as the restore point: the runtime-indexes Job
  cannot be undone. Live changes of the active content release stop the run before the rollout; discarding them
  (`DISCARD_LIVE_CHANGES`, `DISCARD_REASON`) is a separate decision, never part of the standard command.
- **G11** may stay pending while a retained rollback revision still reads `underpost-config`.

Never run `node bin wireguard --sync` for this release: it has no role-aware, exact-commit plan.

## The exact-commit control host (G7)

1. Name the control host and check its checkouts: `git -C /home/dd/engine remote get-url origin` is
   `underpostnet/engine`, and `git -C /home/dd/engine status --porcelain` and the same for `engine-private` print
   nothing. Report and keep any change; do not discard it.
2. `git -C /home/dd/engine fetch origin` and `git -C /home/dd/engine/engine-private fetch origin`: no checkout yet.
3. `git -C /home/dd/engine checkout --detach <approved control-plane commit>` and
   `git -C /home/dd/engine/engine-private checkout --detach <approved engine-private commit>`.
4. Check `git rev-parse HEAD` and `git rev-parse HEAD^{tree}` of both against the approved values.
5. `node bin deployment plan` (run by the scripts) refuses a workload source whose `Underpost-Generator` is not the
   control-plane commit, and `deployment configure` refuses a configuration projection whose `Underpost-Source` is
   not the engine-private commit.
6. Pass `CONTROL_PLANE_COMMIT=<approved control-plane commit>`: every script checks it and never replaces the
   checkout. Workers hold no checkout and no Git credential; they receive images by digest.

## The deployment descriptor

A release group (`deployment group-plan`) references the descriptors of the engine, the server and the client, and
refuses a step whose dependencies are not done or a promotion while a component differs from its pins. The engine
deploy writes one descriptor before any change and records each stage: `planned`, `resolved` (control
plane, workload source, engine-private and product commits), `built`, `distributed` (the digest each node reports),
`configured`, `applied`, `ready`, `promoted`, `verified`. Before each side effect it records an intent:
`distribute` before the images reach the nodes, `configure` (with the object names) before the immutable objects
exist. A failure records the last change that did not happen: `failed-before-host-change`,
`failed-before-kubernetes-change` or `failed-before-promotion`; from `applied` on it records `rollback-started`, then
`rolled-back` or `rollback-failed`. A second deploy of `dd-cyberia` is refused while one is open, and one process at a
time changes the record.

Each pod mounts its ConfigMap, its Secret and its own annotations read-only. Before the engine starts,
`underpost deployment check-pod` compares the mounted configuration with its digest, the Secret with its version and
recipient policy, and the image with the workload commit, and refuses any repository or SOPS credential. A pod that
fails the check exits and never becomes Ready.

## Verify

| Check                     | Command                                                                  | Label     |
| ------------------------- | ------------------------------------------------------------------------ | --------- |
| Routes and serving colour | `underpost run --namespace production get-traffic --json`                | read-only |
| Images on the nodes       | `underpost image --ls --nodes <workload nodes>`                          | read-only |
| Content release           | `./deploy/dd-cyberia/content-release.sh status`                          | read-only |
| Deployment                | `node bin deployment show dd-cyberia`                                    | read-only |
| Release group             | `node bin deployment group-show dd-cyberia`                              | read-only |
| Retention plan            | `node bin deployment prune-plan dd-cyberia`                              | read-only |
| Live pods match           | `node bin deployment verify <deployment id> --colour <colour> --dry-run` | read-only |

`verify` reads the live pods: each container runs the digest its node reported, each pod mounts the objects of the
descriptor. `--dry-run` records nothing; it does not skip the read.

## Recovery

| Situation                             | Action                                                                                                                     |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| The engine rollout or readiness fails | The script restores the previous colour and content release and verifies the previous pods against their descriptor        |
| The control host stops during G9      | `RECOVER_DEPLOYMENT=<deployment id> ./deploy/dd-cyberia/sync-deploy.sh` (cluster)                                          |
| Recovery prints `recovery-required`   | The cluster is left as it is. Read `node bin deployment show <id>`, decide, then record the state with `deployment record` |
| A content release must stop serving   | `./deploy/dd-cyberia/content-release.sh rollback` (cluster)                                                                |
| An image build fails                  | Nothing changed in the cluster: fix the source and run the gate again                                                      |

Recovery reads the serving colour, the pods of the candidate colour and the objects an open intent named. It records a
failure only for what it can see did not happen, rolls back only to a previous verified deployment, and records
`recovery-required` for anything else, an unreadable cluster included. It is safe to run again.
