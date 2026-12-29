# Release Cyberia to production from the private channel

> **NO-GO.** No live run of this procedure has passed. Each step is one gate: get its approval before you run it.

This runbook deploys the engine `dd-cyberia` and the instances `mmo-server` (`cyberia-server`) and `mmo-client` (`cyberia-client`) to production as one private release. It writes only private repositories. It reads approved public dependencies, and it publishes nothing. The public path is a separate process: [Release through public integration](../../nexodev/how-to/release-through-public-integration.md).

[Deploy a Cyberia release](deploy-a-release.md) explains each deploy stage. [Deployment configuration](../../nexodev/reference/deployment-configuration.md) is the reference for the release manifest, the dependency policy and the descriptor.

## Hosts

| Host         | Checkout                                                                    | Runs                                                                 |
| ------------ | --------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Workstation  | `/home/dd/engine`: your development checkout, `engine-private` and products | Commits, product builds, the private publications and the fleet sync |
| Control host | `/home/dd/engine`: the control-plane runner and its `engine-private`        | The release stages and the deploy, as root through the executor      |
| Build node   | `/home/dd/engine`: the control-plane runner and its `engine-private`        | The dependency and build steps of a plan that names it               |
| Fleet nodes  | `/home/dd/engine`: the control-plane runner and its `engine-private`        | Their role services. They receive images by digest over WireGuard.   |

The fleet sync moves the control host and each fleet node to one source and branch. The workstation runs it over SSH and is never a target.

Root on the workstation sends each release stage to the account `private-release-runner` of the control host, and the deploy to its root account. The executor runs both as root. The release store is in the state root of root there: `/root/.local/state/underpost/lifecycle`. Root of a fleet node has no principal of its own: run a protected command there with `node bin wireguard --nodes <CONTROL_NODE> --cmd '<command>'` on the workstation, one command per `--cmd`.

Steps 6 to 9 and 20 run on the control host. From step 21, root on the workstation sends each release stage to the private-release runner of the control host, and the runner runs it there. The release store is `/root/.local/state/underpost/lifecycle`, never the home directory of `private-release-runner`: that account is a binding of the executor, not a Unix user that runs the stage.

## Old and new commands

| Before the refactor                                                                                   | Now                                                                                                                                                                                                | Step   |
| ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| `node bin/cyberia release build --commit`                                                             | `node bin/cyberia release build --node-name <WORKLOAD_NODE> --commit`                                                                                                                              | 13     |
| `node bin/cyberia release lock --commit`                                                              | No change                                                                                                                                                                                          | 13     |
| `node bin/cyberia release publish` with the retired private flag                                      | `node bin/cyberia release publish --channel private`                                                                                                                                               | 14     |
| `node bin/build dd-cyberia` with the retired private-update flag                                      | `node bin/build dd-cyberia --conf`, then `node bin/build dd-cyberia --channel private --source-sync`                                                                                               | 15, 16 |
| None                                                                                                  | `node bin private-release publish-control-plane --branch <name>`                                                                                                                                   | 17     |
| `node bin push engine-private underpostnet/engine-private`                                            | Add `--branch main`                                                                                                                                                                                | 18     |
| `node bin wireguard --sync --repo-engine … --repo-engine-private …`                                   | The same with `--branch main` and both expected heads, from the workstation                                                                                                                        | 5, 19  |
| `RUN_QUIET_DEBUG=1 DISCARD_LIVE_CHANGES=active DISCARD_REASON="…" ./deploy/dd-cyberia/sync-deploy.sh` | `node bin private-release` `plan`, `approve`, `acquire`, `prepare-context`, `dependencies`, `build` and `transfer`, then `deploy` with `--discard-live-changes active --discard-reason "<reason>"` | 21–26  |
| `install`, `printf` and `chmod` of `release/allowed_signers`                                          | `node bin auth trust install` once; the signers come from the verified policy                                                                                                                      | 6, 21  |
| `node bin ssh --user <user> --host <host> --user-add` to register an account and its key              | `node bin auth users add <principal> --node <node> --user <user> --ssh-key <key>`, then `node bin wireguard --sync`                                                                                | 10, 21 |

[ADR 0025](../../underpost/adr/0025-private-and-public-release-channels.md) names the retired flags.

## Labels and rules

| Label             | What the step changes                                                        |
| ----------------- | ---------------------------------------------------------------------------- |
| read-only         | Nothing. It reads and reports.                                               |
| local             | Files and checkouts of the host that runs it.                                |
| local commit      | A commit in a local checkout only.                                           |
| private Git write | The `main` branch of one existing private repository.                        |
| public read       | Downloads from the endpoints of the dependency policy. It publishes nothing. |
| provider          | A credential at its provider.                                                |
| backup            | A sealed backup in the object store.                                         |
| host              | One named host.                                                              |
| cluster           | Images on nodes, Kubernetes objects, traffic and Release Jobs.               |

- Record the command, host, actor, time, result and evidence of each step.
- When a command has `--dry-run`, run it first. Give the `expectHead` it prints to `--expect-head`: the remote head, or `empty` for a branch that does not exist yet.
- If a step shows a change that you did not make, stop. Keep the change and report it.
- A native command appears only where no CLI command does the work.
- Never run `npm publish`, `docker push`, `podman push`, a public `git push` or a public workflow dispatch. Never push the engine: the private projections carry its commit.
- You create, name, archive and delete private repositories by hand.
- Do not push the engine to a private repository with `node bin push`: it carries `.github`, and no workflow audit or trailer protects it. Use the publication commands.

## Branch channel

The four private engine sources use the branch `main` by default. To release from another branch, give one name to each command of the channel:

| Step     | Command                                                                     |
| -------- | --------------------------------------------------------------------------- |
| 2, 9, 18 | `node bin push engine-private underpostnet/engine-private --branch <name>`  |
| 4, 17    | `node bin private-release publish-control-plane --branch <name>`            |
| 5, 19    | `node bin wireguard --sync … --branch <name> --expect-engine-head …`        |
| 10       | `node bin pull engine-private underpostnet/engine-private --branch <name>`  |
| 15       | `node bin/build dd-cyberia --conf --branch <name>`                          |
| 16       | `node bin/build dd-cyberia --channel private --source-sync --branch <name>` |
| 21       | `node bin private-release plan dd-cyberia --branch <name>`                  |

A command that writes no branch, such as `secret setup`, takes no `--branch`. The first publication to a new branch needs `--expect-head empty`. The plan records the branch of each source. It reads the products at the commits of the deployment lock, so product branches do not change.

## Part 1. Normalize the environment

Do this part once, before the first release. Each step is safe to run again.

### 1. Check the private repositories — read-only, workstation

```bash
node bin github repos observed underpostnet
```

Each repository must exist, be private and not be archived:

- `engine-private`, `engine-control-private`, `engine-cyberia-private`, `engine-cyberia-config-private`
- `cyberia-content-private`, `cyberia-audio-private`, `cyberia-hardhat-private`, `cyberia-deployment-private`, `cyberia-server-private`, `cyberia-client-private`

If one is missing, create it by hand: private and empty. The release reads the branch channel of the four `engine-*` repositories and `main` of `cyberia-deployment-private`. It reads each other product at the commit that the deployment lock pins.

### 2. Put `engine-private` on the branch channel — private Git write, workstation

```bash
node bin status engine-private --changes      # must print nothing
node bin push engine-private underpostnet/engine-private --branch main
```

The push is a fast-forward. If the branch diverged, it fails and changes nothing. With another [branch channel](#branch-channel), push to that branch.

### 3. Check the private configuration — read-only, workstation

```bash
node bin secret setup --env production --args store=legacy --dry-run
node bin secret setup --env production --args workload=dd-cyberia --dry-run
```

1. The first command lists each manifest of the old store (`secrets/<namespace>/`) and its new path (`secrets/production/<resource>/<id>`). A name that the catalog does not know stops it.
2. The second command lists the kept, dropped and unclassified keys of each consumer of `dd-cyberia`. Each consumer must show `"problems": []`.

Neither command needs the Age key or writes a file. Step 9 runs the second one for real.

### 4. Publish the control plane — private Git write, workstation

Commit the engine first (step 12). Then:

```bash
node bin private-release publish-control-plane --branch <name> --dry-run
node bin private-release publish-control-plane --branch <name> --expect-head <remoteHead> \
  --source-commit <source.commit> --receipt <new file>
```

It writes the tracked files of the committed engine, without `.github`, to the branch channel of `engine-control-private`. The commit need not be in the public engine. The control host runs this source from step 5 on.

### 5. Move the fleet to the new control plane — host and cluster, every node

Run it on the workstation:

```bash
node bin wireguard --sync --repo-engine underpostnet/engine-control-private --repo-engine-private underpostnet/engine-private --branch main --expect-engine-head <CONTROL_HEAD> --expect-engine-private-head <PRIVATE_HEAD> --dry-run
node bin wireguard --sync --repo-engine underpostnet/engine-control-private --repo-engine-private underpostnet/engine-private --branch main --expect-engine-head <CONTROL_HEAD> --expect-engine-private-head <PRIVATE_HEAD>
```

`<CONTROL_HEAD>` is the `newHead` that step 4 printed, and `<PRIVATE_HEAD>` the commit that step 2 pushed: full commits. The sync infers no branch and no head. On each node, it installs the packages of the Core CLI only, in a staged copy that becomes active after every check. Your `engine-private` checkout must be that commit, on `main`, tracking `origin/main`.

1. The first command prints the changes of each checkout. Each node must print nothing: the sync discards changes and untracked files. Ignored files, such as the product checkouts, stay.
2. The dry run prints the script of each node. It refuses a branch that `engine-control-private` or `engine-private` does not hold, before it reaches a node.
3. Each node receives the pair as two Git bundles and switches both checkouts with Git alone, so the CLI of its `rollback` branch never runs. Then it installs the new CLI and records the source pair and the branch for its next host preparation.
4. Then each node reconciles its role services: the tunnel and forward proxy of the hub, the CronJobs and the event dispatcher of the control node.
5. No node receives a GitHub token: the workstation reads both repositories with its own node-local secret. The sync refuses an `engine-private` commit that holds a GitHub credential.
6. A node that fails does not stop the others. Run the step again: each step of the sync can run again.
7. `<CONTROL_NODE>` is the name of the node document of the control host in `engine-private/deploy/nodes`, and `<WORKER_NODE>` the name of a worker node there. The last command installs the product packages there.

To go back, run the fleet sync with `--repo-engine underpostnet/engine-control-private` and the branch that the nodes ran before. The local `rollback` branch of each node keeps the old commit.

### 6. Install the trust anchor — host, control host

The trust anchor holds the master key of the root-workstation authority. [Identity and
authorization](../../nexodev/reference/identity-and-authorization.md) makes the authority once with `auth bootstrap`,
as root on the workstation. Read the master key fingerprint there (native: no CLI command makes a key):

```bash
ssh-keygen -l -E sha256 -f /root/.ssh/underpost-master.pub                 # workstation, as root
```

Copy `underpost-master.pub` to the control host. As root there, give the fingerprint that you read on the workstation.
Then make the key of the release builder, as root on the control host, and copy its `.pub` file to the workstation:

```bash
node bin auth trust install --public-key underpost-master.pub --fingerprint <SHA256:…> --dry-run
node bin auth trust install --public-key underpost-master.pub --fingerprint <SHA256:…>
ssh-keygen -t ed25519 -N '' -f /root/.ssh/release-builder -C service:release-builder   # native: it signs unattended
```

- The command refuses a key whose fingerprint is not the one you give, and runs as root only.
- `/root/.ssh/release-builder` is the key of `service:release-builder`: it signs each build manifest, and only the control host holds it. The rootless account `underpost-builder` runs Podman and holds no key.
- The build stage scans each build context with `gitleaks`. Each fleet sync runs `private-release builder-setup` on
  each node that holds `private-release-build` (step 10). It installs the pinned version when the host does not run it,
  and checks its SHA-256 first.
- From now on, each protected command of this host is denied for an account without a binding (step 10).
- No principal key signs the policy. The master key stays with root on the workstation.

### 7. Audit the secrets — read-only, control host

The fleet-sync binding does not grant this read: run it in a break-glass session of the control host.

```bash
node bin secret status --env production
node bin secret status --env production --args audit=cluster
```

The first command prints the tooling, the Age key, the creation rules and each stored Secret. It names an old store that waits for step 9. The second prints each object that reads `underpost-config`. Both print names and counts, never a value.

### 8. Rotate the credentials — provider, control host

Make each new value at its provider: no command can do it. Then write the value.

| Credential                                                        | Write the new value with                                                                                                                                                                                                                                                          |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GITHUB_TOKEN` of the control host and of the workstation         | As root, write `GITHUB_TOKEN=<token>` in `/etc/underpost/secrets/host.env` (root, mode 600) on each host, then `node bin host load`. `host publish` never writes a key of that file to `engine-private`.                                                                          |
| Release read credential of the control host                       | As root on the control host, write one fine-grained token with Contents and Metadata read of the release repositories only to `/etc/underpost/secrets/github/release-read` (root, mode 600).                                                                                      |
| Source write credential of the workstation                        | As root on the workstation, write one fine-grained token with Contents write on the private workload and product repositories only to `/etc/underpost/secrets/github/source-write` (root, mode 600).                                                                              |
| GitHub Actions copies                                             | `node bin secret rotate --args "secret=GIT_AUTH_TOKEN,deploy-id=dd-cyberia,store=true" --dry-run`, then the same command without `--dry-run`, with the token on stdin                                                                                                             |
| MongoDB, MariaDB, MySQL, PostgreSQL and IPFS credentials          | Change the credential in its service first: no command does it. Write its seed file in `engine-private/deploy/`. Then `node bin secret setup --env production --args "names=<resource>/<id>" --force` and `node bin secret apply --env production --args "names=<resource>/<id>"` |
| Values of `conf/dd-cyberia/.env.production` and `instances/*/env` | Edit the file. Step 9 seals it.                                                                                                                                                                                                                                                   |
| Values of `deploy/scopes/*.env.production`                        | `node bin host set <KEY> <value>`, then `node bin host publish --env production --force`                                                                                                                                                                                          |
| SSH keys of the bindings                                          | See [Rotate a key](../../nexodev/how-to/manage-ssh-access.md#rotate-a-key).                                                                                                                                                                                                       |

A replaced branch tip does not remove a credential from history, clones or caches.

### 9. Seal the production environment — private Git write, workstation

Run it as root. A seal needs only `sops` and the public recipients in `engine-private/secrets/.sops.yaml`:

```bash
node bin secret setup --env production --args workload=dd-cyberia --dry-run
node bin secret setup --env production --args workload=dd-cyberia      # add --force after a rotation
node bin status engine-private                                          # review each changed path
git -C engine-private add secrets                                       # native: no CLI command stages files
node bin cmt engine-private chore secrets "Seal the production environment of dd-cyberia"
node bin push engine-private underpostnet/engine-private --branch main
```

- It seals one Secret for the engine, one for each instance and one for the data-release Jobs. It prints key names only.
- It applies the endpoint layer of `app apply` to each sealed environment: an endpoint such as `IPFS_API_URL` names its Service in the namespace where it runs. The dry run lists each endpoint it changes. Seal again when a resource moves to another namespace.
- A warning says that this host holds no Age key of a recipient. That is correct: the control host decrypts, not the workstation. The recipients must include the Age key of the control host (step 7).
- An unclassified key stops the seal. Classify it in the catalog, then run the seal again.
- Do not seal in the checkout of a fleet node: no node holds a push token, and the next fleet sync discards the files.
- The move of the old store (`--args store=legacy`) decrypts each old manifest, so it needs the Age key. A release of `dd-cyberia` does not need the move: it reads `secrets/production` only.

### 10. Bring the workstation to that commit, then enroll the identities — local commit, workstation

```bash
node bin pull engine-private underpostnet/engine-private --branch main
```

The control host now runs the new control plane, and `main` of `engine-private` holds the sealed store.

Then, as root on the workstation, enroll the approver, the release builder and the deployer in
`engine-private/deploy/conf.identity.json`. Make the approval key first (native: no CLI command makes a key). `<user>`
is your principal, which has a binding on the control host: `<account>`. Give each command `--dry-run` first:

```bash
ssh-keygen -t ed25519 -f /root/.ssh/underpost-approval -C underpost-approval
node bin auth users add user:<user> --approval-key /root/.ssh/underpost-approval.pub
node bin auth users grant user:<user> --node <CONTROL_NODE> --user <account> \
  --grant private-release-approver --scope deployIds=dd-cyberia
node bin auth users add service:release-builder --manifest-key release-builder.pub
node bin auth users grant service:fleet-sync --node <CONTROL_NODE> --user root \
  --executor-actions <the actions it has>,release-deploy --grant private-release-deployer \
  --scope deployIds=dd-cyberia --scope environments=production --scope instanceIds=mmo-server,mmo-client \
  --scope nodeIds=<CONTROL_NODE>
node bin auth users list
git -C engine-private add deploy/conf.identity.json deploy/conf.identity.json.sig   # native: no CLI command stages files
node bin cmt engine-private chore identity "Enroll the release identities"
```

- Each change is one revision that the master key signs. `users add` prints the credential id.
- `--executor-actions` replaces the list: name each action that the binding has, then `release-deploy`.
- A `user:` principal without a binding on the control host needs one first: `node bin auth users add user:<user> --node <CONTROL_NODE> --user <account> --ssh-key <login key>.pub`.
- The approver is a person and the builder is a service: the policy refuses one principal for both.
- On the workstation, link the approval key once: `node bin auth link <approval credential> --key /root/.ssh/underpost-approval`.
- Step 18 pushes this commit, and step 19 puts it on the control host.

Assign the build capability to each node that may build. No role holds it, and a workstation or hub cannot hold it:

```bash
node bin wireguard --node-config --node-name <BUILD_NODE> --node-capabilities private-release-build --dry-run
node bin wireguard --node-config --node-name <BUILD_NODE> --node-capabilities private-release-build
git -C engine-private add deploy/nodes/<BUILD_NODE>.json   # native: no CLI command stages files
node bin cmt engine-private chore nodes "Assign the release build capability"
```

A build node other than the control host also needs the `underpost-build` binding, whose key root on the control host
holds. Make the key as root on the control host, copy its `.pub` file to the workstation, then:

```bash
node bin auth users add service:release-build-agent --node <BUILD_NODE> --user underpost-build --privilege executor \
  --ssh-key underpost-build.pub --executor-actions release-build --grant private-release-build-agent \
  --scope nodeIds=<BUILD_NODE> --scope deployIds=dd-cyberia
```

After step 19, link it once as root on the control host: `node bin auth link <build-agent credential> --key
/root/.ssh/underpost-build`.

- [Identity and authorization](../../nexodev/reference/identity-and-authorization.md) explains each field.

## Part 2. Release

Run each step as root on the workstation. Steps 20 to 27 act on the control host.

### 11. Test — local (blocked)

Run on a host with enough free memory: this workstation has too little. Run one selection at a time.

```bash
node bin package dd-cyberia --install
node bin test cyberia --product-context dd-cyberia --itc
node bin test underpost --itc
node bin test ecosystem:contract --itc
```

### 12. Commit the candidate — local commit, workstation

```bash
node bin status                          # review each changed path
git add <paths>                          # native: no CLI command stages files
node bin cmt . <type> <scope> "<message>"
```

Do the same in `engine-private` and in each product checkout that has changes (`node bin cmt <checkout> …`). The engine commit stays local.

### 13. Build and lock the products — local commit, workstation

```bash
node bin/cyberia release build --node-name <WORKLOAD_NODE> --commit
node bin/cyberia release lock --commit
```

`release build` builds each product and writes the deployment checkout, with the lockfile of its deploy manifest (`conf/dd-cyberia/package-lock.json`). It commits each checkout. `release lock` pins the commit of each product in `cyberia-deployment/underpost.lock.json`. It builds no image: the control host builds every image of the release in step 24.

### 14. Publish the products — private Git write, workstation

```bash
node bin/cyberia release publish --channel private --dry-run
node bin/cyberia release publish --channel private
```

It pushes each product checkout to its `-private` repository, and the deployment last. The dry run prints each remote head and the commits it lacks. It also sets `origin` of each checkout to its private repository.

### 15. Publish the workload configuration — private Git write, workstation

```bash
node bin/build dd-cyberia --conf --dry-run
node bin/build dd-cyberia --conf --expect-head <remoteHead>
```

It writes the allowlisted runtime files of `engine-private` HEAD to the branch channel of `engine-cyberia-config-private`. A credential in the staged tree stops it. Steps 15 and 16 write with the source write credential of the workstation: one fine-grained token with Contents write on the private workload and product repositories only, in `/etc/underpost/secrets/github/source-write` (root, mode 600).

### 16. Publish the workload source — private Git write, workstation

```bash
node bin/build dd-cyberia --channel private --source-sync --no-coverage --dry-run
node bin/build dd-cyberia --channel private --source-sync --no-coverage --expect-head <remoteHead>
```

It writes the branch channel of `engine-cyberia-private`, the source of the engine image. Without `--no-coverage`, it runs the coverage suites first, which need more memory.

### 17. Publish the control plane — private Git write, workstation

```bash
node bin private-release publish-control-plane --branch <name> --dry-run
node bin private-release publish-control-plane --branch <name> --expect-head <remoteHead> \
  --source-commit <source.commit> --receipt <new file>
```

Steps 16 and 17 publish the same engine commit. Each commit carries a trailer that names it, and the plan checks that the two names agree.

### 18. Push the shared configuration — private Git write, workstation

```bash
node bin push engine-private underpostnet/engine-private --branch main
```

### 19. Sync the fleet — host and cluster, every node

```bash
node bin wireguard --sync --repo-engine underpostnet/engine-control-private --repo-engine-private underpostnet/engine-private --branch main --expect-engine-head <CONTROL_HEAD> --expect-engine-private-head <PRIVATE_HEAD> --dry-run
node bin wireguard --sync --repo-engine underpostnet/engine-control-private --repo-engine-private underpostnet/engine-private --branch main --expect-engine-head <CONTROL_HEAD> --expect-engine-private-head <PRIVATE_HEAD>
```

This is step 5 again. It puts the control host on the commits that steps 17 and 18 published: `<CONTROL_HEAD>` from step 17, `<PRIVATE_HEAD>` from step 18.

### 20. Make the restore point — backup, control host, sent by root on the workstation

```bash
node bin wireguard --nodes <CONTROL_NODE> --cmd 'db dd-cyberia --kubeadm --export'
node bin wireguard --nodes <CONTROL_NODE> --cmd 'db dd-cyberia --kubeadm --verify --restore-test'
RESTORE_POINT=$(node bin wireguard --nodes <CONTROL_NODE> --cmd 'db dd-cyberia --kubeadm --list --restore-point --field id')
```

`--verify` reads the newest backup. `<RESTORE_POINT>` is the newest available backup that passed its last verification; the variable is empty when there is none. The release group records only such a backup of `dd-cyberia`: `deployment group-restore-point` refuses another.

### 21. Plan and approve — local, control host, sent by root on the workstation

Once, as root on the control host, link the key of the release builder. The executor runs the build stage as root, so root holds the link:

```bash
node bin auth link <builder credential> --key /root/.ssh/release-builder
```

Then, as root on the workstation:

```bash
node bin wireguard --nodes <CONTROL_NODE> --cmd 'private-release builders dd-cyberia'
node bin private-release plan dd-cyberia --node <CONTROL_NODE> --branch main --build-node auto --workload-node <WORKLOAD_NODE>
node bin private-release show <RELEASE_ID> --node <CONTROL_NODE> --deploy-id dd-cyberia
node bin private-release approve <RELEASE_ID> --node <CONTROL_NODE> --deploy-id dd-cyberia
```

- Each command sends one stage to the private-release runner of the control host, as one signed request. Only root on the workstation sends it. The request names the stage, the release, `dd-cyberia`, `production` and the plan digest, and for `plan` the workload nodes. The runner builds the command itself.
- `approve` reads the exact plan from the runner and checks its release, deployment and nodes. It signs the plan here with your linked `release-approval` key and sends the signature. It prints the plan digest: `<PLAN_DIGEST>`.
- `--workload-node <nodes>` chooses the nodes that run the pods, among the workload nodes of `engine-private/deploy/conf.cluster.json`; without it, the plan takes every one. The nodes of the Release Jobs take the images too, because the release group of `dd-cyberia` runs data and content Jobs on the engine image.
- `plan` refuses a release whose production runtime cannot start, before it writes the plan: `engine-private` on the control host is not the planned commit, a consumer of the workload environment has no sealed Secret at that commit, or a database, Valkey or mailer block of the planned server configuration reads a key with no sealed value. It names each problem.
- `plan` prints `<RELEASE_ID>`. It pins the `main` head of each private repository, and each product at the commit of the deployment lock.
- `builders` lists each control and worker node: its platform, CPUs, memory and disk above their reserves (the layer cache counts as free disk), and what keeps it from building. `--build-node auto` takes the first eligible node of that list; `--build-node <node id>` takes that node only if it is eligible. The plan records the choice in `buildNode`, and the approval covers it: no later stage selects again. Read `buildNode.selected` with `show --field buildNode.selected`: `<BUILD_NODE>`.
- `--field <path>` prints one value of the plan alone on stdout, and the progress on stderr, so a shell variable takes it. It works for `plan`, `show` and `approve` with `--node`:

```bash
RELEASE_ID=$(node bin private-release plan dd-cyberia --node <CONTROL_NODE> --branch main --build-node auto --workload-node <WORKLOAD_NODE> --field releaseId)
PLAN_DIGEST=$(node bin private-release approve "$RELEASE_ID" --node <CONTROL_NODE> --deploy-id dd-cyberia --field digest)
```

- `plan` refuses a public, unknown, archived or renamed repository.
- Read the plan before you approve it: the signature is the approval.

In steps 22 to 25 and 27, `<RUNNER>` is `--node <CONTROL_NODE> --deploy-id dd-cyberia --expect-plan <PLAN_DIGEST>`. The runner refuses each stage when the plan of the release is not `<PLAN_DIGEST>`.

### 22. Acquire the sources and prepare the execution context — public read, control host

```bash
node bin private-release acquire <RELEASE_ID> <RUNNER>
node bin private-release prepare-context <RELEASE_ID> <RUNNER>
```

It fetches each source into the release, checks each commit and tree, and makes a detached checkout of each product in the release. It refuses a runner or `engine-private` that differs from the plan. If it refuses, do step 19 again and plan a new release.

`prepare-context` installs the locked packages of `dd-cyberia` in the directory of the release, for the domain validation of the deploy. No other step installs them on the control host. If it fails, it names the package and the reason, and the release stops. Correct the cause, then send the stage again ([Execution contexts](../../nexodev/reference/private-release-contract.md#execution-contexts)).

### 23. Resolve the dependencies — public read, build node

```bash
node bin private-release dependencies <RELEASE_ID> <RUNNER>
```

When `<BUILD_NODE>` is another node, the runner first sends it the signed plan and one Git pack of each acquired source. The build node checks the size and SHA-256 of each part, the signature and approver of the plan, its own node name and catalog, and each commit and tree. It never reads a private remote.

On the build node, through the egress proxy and with no credential, it checks each Dockerfile and lockfile against the profile. It pulls each base image by its fixed tag into the store of the rootless builder `underpost-builder`, and records its digest. The pull runs in the same network namespace as a connected build, because a host rule refuses all other IP traffic of the builder. It writes `dependencies.json` and `egress.jsonl` once.

### 24. Build the images — host, build node

Read the host report of the builder of the build node first:

```bash
node bin wireguard --nodes <BUILD_NODE> --cmd 'private-release builder-check'
```

It prints the account, the subordinate id ranges, the Podman store, driver and network, the version of `gitleaks`, the egress rule, the protected paths the builder reaches, the owner of each builder area, and the capacity of the node. It fails on each problem, and on a node that does not hold `private-release-build`. No CLI command provisions the rootless builder yet.

```bash
node bin private-release build <RELEASE_ID> <RUNNER>
```

- The build runs on `<BUILD_NODE>`, the node of the plan. `build` takes no node option.
- Root runs each Podman command as `underpost-builder` with rootless Podman: no rootful socket, key or kubeconfig reaches a build. A builder that fails its report builds nothing. One build runs at a time on a node.
- Each image builds from the acquired sources with `--pull=never`, the capabilities of a package installation only, `no-new-privileges`, and the memory, CPUs and timeout of the image in the plan. Before each image, the node checks its memory above its reserve and its storage above 15% of the builder filesystem, and prunes its layer cache first when the image does not fit. If the image still does not fit, it removes the archives and sources of the releases the retention does not keep ([ADR 0047](../../underpost/adr/0047-a-private-release-keeps-three-releases-and-reclaims-the-rest.md)). An image that does not fit does not start, and no limit goes up after a failure. A connected build runs in a network namespace with the loopback interface only. A forwarder in that namespace passes each connection to the egress proxy, which runs in the release process and keeps the policy and the log. A host rule drops all other traffic of the builder.
- The node prints one line per step of each image (sources and secret scan, build, checks, SBOM, done) and the output of Podman as it arrives. While a step prints nothing, the workstation prints a `[status]` line about every 10 seconds: the running time, the age of the last output and its last line. `QUIET` marks 5 minutes with no output. `transfer` and `deploy` show the same line. A connection whose node does not answer for two minutes ends.
- The build node copies each OCI archive out of the builder tree and writes `images/receipts.json` and its builder report. It removes the release image from the builder store and keeps its layers and their parents: the next build with the same platform, dependency policy, profile and Podman version uses them.
- The control host fetches each file from another build node. It checks the size and SHA-256 of each archive, reads its digest, platform and configuration from the archive, and compares the sources, trees and Dockerfile with its own checkout, and the SBOM and scan with the digest. Then it signs the manifest with the linked key of `service:release-builder`. No build node reads this key. The manifest records the actor, the executor, the approval, the builder credentials, the build node, and the resources and time of each image. The control host then removes the release from the build node.
- A failed build changes no node. Each checked image writes `images/<component>.json`: after you remove the cause, run `build` again for the same release, and it builds only the images that have no checked archive. The error names the hosts that the proxy refused; `egress.jsonl` holds each request.

### 25. Transfer the images — every node of the plan, control host

```bash
node bin private-release transfer <RELEASE_ID> <RUNNER>
```

The runner sends one `image-import` request per image and workload node, signed with the key of `service:release-importer` that root on the control host holds. The worker checks the archive size and SHA-256, imports it with no shell, checks the OCI digest of the manifest in its runtime and keeps a receipt in `/var/lib/underpost/image-imports/<RELEASE_ID>/`. The control host imports the images of its own Release Jobs with the same checks and no connection. A retry sends only what `transfers.jsonl` does not record as imported ([ADR 0035](../../underpost/adr/0035-private-release-trust-zones.md)).

### 26. Deploy — cluster, control host, sent by root on the workstation

Read the state of the target first:

```bash
node bin wireguard --nodes <CONTROL_NODE> --cmd 'run deploy-state --deploy-id dd-cyberia --env production --json'
```

| State           | Start of the deploy                                                |
| --------------- | ------------------------------------------------------------------ |
| `initialized`   | no flag: a colour serves                                           |
| `uninitialized` | `--init --replicas <n>`: no deployment exists                      |
| `inconsistent`  | `--recover --replicas <n>`: a stopped or partly removed deployment |
| `transitioning` | none: another operation runs                                       |
| `unknown`       | none: the cluster gives no answer                                  |

Then send the deploy:

```bash
node bin private-release deploy <RELEASE_ID> --node <CONTROL_NODE> --deploy-id dd-cyberia --expect-plan <PLAN_DIGEST> \
  --restore-point <RESTORE_POINT> --restore-point-verified-by <operator> [--init --replicas 1 | --recover --replicas 1]
```

- Root on the control host runs the deploy with the cluster admin credential ([ADR 0035](../../underpost/adr/0035-private-release-trust-zones.md)). It checks the signatures, the plan digest, its checkouts and each transfer. Then it runs `deploy/dd-cyberia/release-group.sh`. The script refuses another start than the state needs.
- The script plans the release group and deploys the engine, the server and the client from the transferred images. Then it promotes and verifies. It installs nothing and builds no image: `validate-domains` runs in the execution context of the release. The runtime-indexes Job cannot be undone: the group records the restore point before it. Each pod runs `underpost deployment check-pod` before it starts.
- When no colour serves, the engine rolls out before its content candidate. The candidate publishes its definitions to the Object Layer authority, which the engine serves.
- Live changes of the active content release stop the deploy. Export them first, or add `--discard-live-changes active --discard-reason "<reason>"` to stop serving them. The reason holds letters, digits, spaces and `._:/=,@+-` only.
- `--skip-content-release` deploys the runtimes only. The engine keeps the content release that serves, with its live changes: no content candidate and no promotion. The release group then has no content step. It refuses `--discard-live-changes`.
- The workstation renews the policy confirmation of the control node once, before it sends the request. The control node checks the confirmation when it accepts the request. The request then lives two hours, and nothing renews it ([ADR 0048](../../underpost/adr/0048-a-private-release-stage-runs-as-a-supervised-operation.md)).
- `--debug` prints every line of each step, here and in the log. It is the `RUN_QUIET_DEBUG=1` of the deploy scripts.
- The control host runs acquire, prepare-context, dependencies, build, transfer and deploy each as one supervised operation: a transient systemd service with its own record, journal and log. Ctrl-C or a lost connection ends only the output on the workstation. Do not send the stage again. Read it or attach again:

```bash
node bin private-release status <RELEASE_ID> --node <CONTROL_NODE> --deploy-id dd-cyberia
node bin private-release follow <RELEASE_ID> --node <CONTROL_NODE> --deploy-id dd-cyberia
```

- `status` prints the stages done, each operation and its state, each release group, and what `resume` does next. `follow` prints the log of the newest operation from its start, also after it ended, and ends with its result. `--from <byte offset>` continues a follow; `--json` prints one JSON line per chunk, with its offset.
- `resume` reads the release on the control host, follows an open operation to its end, then sends only the stages the release still needs, up to verify. It stops when the followed operation failed. It never sends a deploy. After an approval, one `resume` runs every stage from acquire to verify, and the same command continues them after a Ctrl-C:

```bash
node bin private-release resume <RELEASE_ID> --node <CONTROL_NODE> --deploy-id dd-cyberia --expect-plan <PLAN_DIGEST>
```

- `cancel --operation <operation id>` stops an open operation through its service. It is a sensitive request: the workstation renews the confirmation first.

The in-cluster deployer Job replaces this path later. Its Role comes from staging evidence only. `node bin private-release deployer-evidence` prints the audit policy of the staging cluster. After a staging deploy, a failed rollout and a recover, `node bin private-release deployer-evidence --audit <audit log> --namespace <namespace> --allow-service-accounts <list> --allow-secrets <list>` prints the permission matrix and its problems. With no problem, it also prints the Role and RoleBinding of `private-release-deployer` and of `private-release-recovery`, the admission policy of the namespace, the `kubectl auth can-i` checks and the admission probes. Each check must give its expected answer on staging.

### 27. Verify — read-only, control host

Send each command of the control host with `node bin wireguard --nodes <CONTROL_NODE> --cmd '<command without node bin>'`.

| Check                    | Command                                                                     |
| ------------------------ | --------------------------------------------------------------------------- |
| Authorization state      | `node bin auth doctor`                                                      |
| Release and evidence     | `node bin private-release show <RELEASE_ID>`                                |
| Release still deployable | `node bin private-release verify <RELEASE_ID> <RUNNER>`, on the workstation |
| State and serving colour | `node bin run deploy-state --deploy-id dd-cyberia --env production --json`  |
| Images on the nodes      | `node bin image --ls --nodes <CONTROL_NODE>,<WORKER_NODE>`                  |
| Content release          | `./deploy/dd-cyberia/content-release.sh status`                             |
| Deployment               | `node bin deployment show dd-cyberia`                                       |
| Release group            | `node bin deployment group-show dd-cyberia`                                 |
| Retention plan           | `node bin deployment prune-plan dd-cyberia`                                 |
| Release artifacts        | `node bin private-release prune dd-cyberia --dry-run`, on the control host  |
| Live pods match          | `node bin deployment verify <deployment id> --colour <colour> --dry-run`    |

### Recover — cluster

Use this table only if a step fails. Send each command of the control host with `wireguard --cmd`, as in step 27. `--cmd` splits at each space, so `<word>` is one word that names what you checked, for example `indexes-complete`.

| Situation                                            | Action                                                                                                                                                                |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A step before step 25 fails                          | No node and no cluster object changed. Plan a new release.                                                                                                            |
| Step 26 refuses the state of the target              | Nothing changed. Read `run deploy-state` and send the deploy with the start that it needs.                                                                            |
| The rollout or readiness fails while a colour serves | The script restores the previous colour and content release, and verifies the previous pods.                                                                          |
| The first deploy fails                               | No previous colour exists. The script changes no route. The descriptor and the group record why they stopped.                                                         |
| The connection drops during a stage                  | Nothing stops. Run `private-release follow` or `private-release resume`. Never send the stage again.                                                                  |
| `status` shows an operation `interrupted`            | Its process ended with no result. For a stage before step 26, run `private-release resume`. For step 26, read the group in the next rows.                             |
| The control host stops during step 26                | Run `deployment recover dd-cyberia`, with `--instance mmo-server` or `--instance mmo-client` for an instance. Then run `deployment group-recover dd-cyberia`.         |
| A deployment is `recovery-required`                  | The cluster stays as it is. Read `deployment show <deployment>` and decide. Then run `deployment record <deployment> --state failed-before-promotion --error <word>`. |
| A release group is `recovery-required`               | Check the data and the routes. Then run `deployment group-recover dd-cyberia --state failed-before-promotion --error <word>`.                                         |
| The same release must deploy again                   | Close the deployments and the group first. Then do step 26 again with the start that `run deploy-state` gives.                                                        |
| A content release must stop serving                  | `./deploy/dd-cyberia/content-release.sh rollback`                                                                                                                     |
| The fleet must run the old runner                    | The fleet sync with `--repo-engine underpostnet/engine-control-private` and the old branch (step 5)                                                                   |

Recovery returns only to the previous verified release group. Retention keeps the serving group and the two before it. In each other case, recovery records `recovery-required`. It is safe to run again.

### 28. Remove `underpost-config` — cluster (blocked)

Delete `underpost-config` only when the step 7 audit names no consumer and no retained rollback revision. If a retained revision still reads it, keep this step pending.

## Where each source comes from

| Source                                       | Role                                        | Changed by                                       |
| -------------------------------------------- | ------------------------------------------- | ------------------------------------------------ |
| `underpostnet/engine-control-private`        | Control plane: the source the fleet runs    | `private-release publish-control-plane` (17)     |
| `underpostnet/engine-private`                | Shared private configuration and SOPS store | `push --branch main` (18), the seal (9)          |
| `underpostnet/engine-cyberia-private`        | Workload source of the engine image         | `bin/build --source-sync` (16)                   |
| `underpostnet/engine-cyberia-config-private` | Workload configuration                      | `bin/build --conf` (15)                          |
| `underpostnet/cyberia-*-private`             | Product sources and the deployment lock     | `cyberia release publish --channel private` (14) |

The release reads no checkout of a fleet node, and a fleet node reaches no dependency endpoint during a release.
