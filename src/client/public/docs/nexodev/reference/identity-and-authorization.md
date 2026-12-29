# Identity and authorization

One signed policy, `engine-private/deploy/conf.identity.json`, decides who may run each operation of the CLI. It holds
one root-workstation authority and the account bindings of every other actor. The CLI decides every command before
its action runs, and the public API refuses a protected use case that no decision opened. A service key reaches only
the root-owned executor of its node, which decides each signed request again. OpenSSH and sudo enforce the bindings on
each node, and Kubernetes keeps its admin credential with root. [ADR 0034](../../underpost/adr/0034-global-cli-authorization-and-root-workstation-authority.md) records the
decision.

## The model

```text
(nodeId, unixUsername, one ssh-login key) → grants (role + scope) → operations
```

| Concept         | Question                             | Owner                                     |
| --------------- | ------------------------------------ | ----------------------------------------- |
| Actor           | Who asks?                            | the policy: the authority or a binding    |
| Credential      | How does the actor prove it?         | its `ssh-login` key: a session or request |
| Grant           | Which operations, on which targets?  | the policy and the operation catalog      |
| Node capability | Can this node run the operation?     | `deploy/nodes/<node>.json`, the node role |
| Provider        | Does the provider accept the action? | OpenSSH, sudo, Kubernetes, GitHub, MAAS   |

An operation is allowed when every condition holds: a known actor, an active binding, a current session or verified
request, a policy the authority confirmed recently enough for the freshness tier of the operation, one grant whose
role grants the operation and whose scope holds the target, and a node with the capabilities of the operation.
Missing, expired, revoked or ambiguous input denies. An execution profile (`--execution-profile LIVE_CLUSTER`) permits
side-effect classes and grants no permission.

## The root-workstation authority

Unix `root` (uid 0) on one workstation node is the only implicit administrator. It is the authority only when all
hold: uid 0, this machine is the node the policy names, the node has the `workstation` role, and the machine digest
of `/etc/machine-id` matches. Root on another node, `admin` on the workstation and a copied node name get nothing.
The authority is no role, and only it changes the policy.

```bash
node bin auth bootstrap --master-node asus-a15 --master-key /root/.ssh/underpost-authority --dry-run
node bin auth bootstrap --master-node asus-a15 --master-key /root/.ssh/underpost-authority \
  --confirm-fingerprint SHA256:...
```

`bootstrap` runs once. It writes the first policy, signs it with the master key, installs the trust anchor and the
master key link, and records the applied state. It refuses a second authority. A new host trusts the authority once,
as root, with the fingerprint read on the workstation:

```bash
node bin auth trust install --public-key underpost-authority.pub --fingerprint SHA256:...
```

An account with unrestricted sudo can become root, so it is a break-glass host administrator outside the policy: the
CLI cannot constrain it after it is root. `auth doctor` reports it. The machine digest binds the authority to one
machine; it is no hardware attestation. The master key is the proof.

## Account bindings

```json
{
  "schemaVersion": 4,
  "revision": 4,
  "authority": {
    "nodeId": "asus-a15",
    "unixUsername": "root",
    "uid": 0,
    "machine": "sha256:…",
    "credential": { "id": "master-root-1a2b3c4d", "publicKey": "ssh-ed25519 AAAA…" }
  },
  "principals": [
    {
      "id": "service:fleet-sync",
      "status": "active",
      "credentials": [
        {
          "id": "fleet-sync-login-5e6f7a8b",
          "purpose": "ssh-login",
          "publicKey": "ssh-ed25519 AAAA…",
          "status": "active"
        }
      ],
      "accounts": [
        {
          "nodeId": "localhost.localdomain",
          "unixUsername": "root",
          "credentialId": "fleet-sync-login-5e6f7a8b",
          "grants": [
            {
              "role": "fleet-sync-operator",
              "scope": { "nodeIds": ["localhost.localdomain"], "deployIds": ["dd-cron"] }
            }
          ],
          "actions": ["deployment-set", "confirm", "cli", "diagnose"],
          "privilege": "none"
        }
      ]
    }
  ]
}
```

- One Unix account on one node has one binding; the binding has exactly one active `ssh-login` key. A principal can
  have bindings on several nodes.
- Each grant is one role with its own scope. A scope names at least one of `deployIds`, `environments`, `instanceIds`
  and `nodeIds`, each with at least one value; no value is a wildcard. A dimension an operation needs and the grant lacks grants
  nothing, and the scope of one grant never extends another.
- `privilege` is the sudo state. A human holds `none` or `break-glass` (a password-checked unrestricted rule, outside
  the policy). A service holds `executor` on a non-root account (`<account> ALL=(root) NOPASSWD: <executor> ""`, the
  executor with no argument) and `none` on root.
- The key of a service binding is forced to the executor (`restrict,command="…"`): no shell, PTY, forwarding or other
  command. The key of a human binding logs in with a shell.
- `actions` names the executor actions a service binding may request (`--executor-actions`). A service binding names
  at least one; a human binding names none. The executor refuses any other action before it decides an operation.
- A revoked key stays revoked in every later revision; a revoked binding keeps its account so `reconcile` empties it.
- `hostAccounts` is optional: `{ "console": ["admin"], "retired": ["maas"] }` names the console accounts and the removed
  accounts of every node but the authority. Its `nodes` holds the same two lists for one node, and they win there. An
  active binding wins over both. `auth accounts add` and `auth accounts retire` change it.
- Purposes: `ssh-login` (human or service), `release-approval` (human), `release-manifest-signing` (service). The
  authority key signs the policy; no principal holds it.

```bash
node bin auth users add service:fleet-sync --node vultr --user root --ssh-key /root/.ssh/underpost-fleet-sync.pub \
  --executor-actions deployment-set,confirm,cli,diagnose --grant fleet-sync-operator --scope nodeIds=vultr
node bin auth users add service:cd-cyberia-client --node localhost.localdomain --user cd-cyberia-client \
  --privilege executor --ssh-key cd-cyberia-client.pub --executor-actions deploy-instance --grant workload-operator \
  --scope deployIds=dd-cyberia --scope environments=production --scope instanceIds=mmo-client
node bin auth users revoke service:cd-cyberia-client --node localhost.localdomain --user cd-cyberia-client \
  --grant workload-operator
node bin auth users revoke --scope deployIds=dd-old --dry-run
```

`users revoke --scope` removes only the named scope values, in one signed revision: from the grants that the principal
and the other options name, or from every grant and workload without them. Use it when a deployment is retired. A grant
that keeps no value of a dimension leaves its binding. A workload that would keep none stops the command: revoke it with
`auth workloads revoke`.

## Roles

| Role                          | Grants                                                                  |
| ----------------------------- | ----------------------------------------------------------------------- |
| `cluster-viewer`              | every read-only operational operation                                   |
| `deployment-viewer`           | `deploy --ls` of its deploy ids only: no database, secret or host read  |
| `workload-operator`           | deploy, sync, promote, stop, app configuration, deployment descriptors  |
| `infrastructure-operator`     | cluster bootstrap, datastores, namespaces, TLS, ingress, images, LXD    |
| `network-operator`            | firewall, WireGuard, HAProxy, forward proxy, Vultr egress               |
| `host-operator`               | SSH service, host configuration, permissions, fleet dispatch            |
| `secrets-operator`            | the SOPS secret lifecycle: change, load, apply and rotate apart         |
| `data-operator`               | backups, restores, collections, metadata                                |
| `cron-operator`               | cron jobs (`cron.execute.<job>`) and CronJob publication                |
| `observability-operator`      | monitoring, events, alerting, runtime state                             |
| `baremetal-commissioner`      | the MAAS controller, images, machines and commissioning                 |
| `baremetal-operator`          | the sessions, boot files and MAAS records of signed plans               |
| `nfs-root-operator`           | the disk, the NFS service, the releases and the node states of a target |
| `private-release-operator`    | plan, acquire, prepare, build, transfer and verify a private release    |
| `private-release-importer`    | import the verified images of a release on one workload node            |
| `private-release-approver`    | the approval of a release plan (human only)                             |
| `private-release-deployer`    | the deploy of one approved release on the control node                  |
| `private-release-build-agent` | the report, dependency and build steps of a release on its build node   |
| `public-release-operator`     | client bundles and assets in the object store                           |
| `fleet-sync-operator`         | the convergence of one node: deployment set, confirmation, role steps   |

`node bin auth roles show <role>` lists the operations of a role; `node bin auth operations list` prints the catalog.
`fleet-sync-operator` grants `fleet.status`, `fleet.deployment-set`, `fleet.confirm`, `cluster.access`, `cron.apply`, `event.service`,
`event.service-stop`, `wireguard.host`, `haproxy.change`, `forward-proxy.change`, `fleet.node-exporter`, `host.access.read`,
`host.diagnose`, `host.accounts.password`, `private-release.builder-setup`, `nfs-root.read` and `nfs-root.service`, and nothing else.
`private-release.builder-setup` and `nfs-root.service` run only on a node that holds the capability of a build node or of an NFS target.
`nfs-root.storage-format` erases a disk: `nfs-root-operator` holds it, and each run needs a signed confirmation.

No role grants an operation that changes the trust path: a Unix account or key outside the policy (`ssh.account`,
`ssh.key`), the cluster admin credential (`cluster.credentials`), a policy change or a private publication. Only the
authority runs them. `secret.rotate` is apart from `secret.change`, so a grant can hold one without the other.

## The operation catalog

`server/auth/operation-registry.js` maps each command route, verb and option, and each executor action, to operations,
and each operation to its class, effect, provider, risk, freshness tier, scope dimensions, capabilities and roles. The
permission of an operation is its id. A target the command takes from configuration, such as the cron deployment of
`dd.cron`, resolves before the decision.

| Class                   | Decision                                                                   |
| ----------------------- | -------------------------------------------------------------------------- |
| `local-development`     | no grant: builds, scaffolding, tests, the sandbox, the application runtime |
| `provider-managed`      | recorded; Git, GitHub, Unix root or a root-owned systemd unit decides      |
| `read-only-operational` | a grant of a role that grants it, normally `cluster-viewer`                |
| `operational-protected` | a grant of a role that grants it, inside its scope                         |

A write is the operation of its target, never of its provider alone. `push` to a private repository (the control
plane, `engine-private`, a private source channel, or a name no role parses) is `repository.push-private`, which only
the authority runs. `private-release publish-control-plane` is `control-plane.publish`: only the authority runs it, a
workload never, and it is denied while no policy exists. `auth bootstrap` is the one operation before a policy: Unix
root (uid 0) on the workstation decides it.

A push to the public engine on its default branch, or on a branch the CLI cannot resolve, is
`repository.push-public-source`. It is refused to every actor, the authority too: the public source changes only
through a merged pull request.

A product CLI (`bin/cyberia`) declares the operation of each command in `capabilities.commands` of its catalog:
`{ "<words>[ --<option>[ <value>]]": "<operation id>" }`. The longest command prefix wins, then the most options. A
product operation (`product.local`, `chain.transaction`) is reached only through such a declaration.
`node bin release --deployment-inventory` resolves each `node bin/<cli>` call of a deploy script, and each shell
function that forwards its arguments to one, through these declarations: an unresolved or dynamic call is a defect.

A mixed command is decided at its leaf: `client` builds locally, `client --sync-env-port` is protected; `test` runs
locally, `test --job` is protected; `image --build` is local, `image --build --kubeadm` also loads the cluster. An
unknown route, verb or job is unclassified and denied to every actor but the authority.
`test/underpost/audit/cli-operation-coverage.test.js` fails on a command, option or verb without a classification, and
checks that each protected operation is allowed to a grant of its role in scope and denied otherwise.

## The guard and the use-case boundary

The `preAction` hook of the CLI calls `authorizeProcess` before every action. A local-development invocation reads
nothing. Otherwise it reads the verified policy, resolves the actor and decides each operation. A denial prints one
JSON record on stderr, writes the decision journal and exits 3: no subprocess, cluster request or file change of the
command happens. A nested `underpost` call is decided again.

No container is an authority, and uid 0 in a container is no actor. A process is in a container when it sees a
marker (`/.dockerenv`, `/run/.containerenv`, `/run/systemd/container`, a ServiceAccount namespace file or a workload
mount), a container cgroup, `container=` in the environment of PID 1, or an overlay root. A systemd PID 1 alone proves
no host.

A container is a workload only when it proves it with a projected ServiceAccount token
(`/var/run/secrets/underpost/token`, audience `underpost`, 600 seconds) and its pod uid
(`/etc/underpost/workload/uid`, downward API). The node verifies the token offline against a cluster the policy pins:

- the issuer: the `iss` of the token, never the JWKS URL;
- the key id, and the algorithm that the pinned key names (`RS256` or `ES256`; `none` and HMAC never);
- the signature, the audience, and the times `iat` ≤ `nbf` < `exp` with 60 seconds of clock skew;
- a lifetime of at most the `maxTokenSeconds` of the pin (600 by default, 3600 at most);
- the subject `system:serviceaccount:<namespace>:<serviceaccount>` and the pod uid claim, equal to the downward API uid.

The workload is `workload:<cluster>/<namespace>/<serviceaccount>`, and the policy registers it with its operations and
scope. It runs only those operations, each marked `workload` in the catalog (`cron.execute.dns`, `cron.execute.backup`,
`cron.execute.vultr`, `db.read`, `db.change`, `app.change`), inside that scope. A label, an annotation or an environment
variable names no workload. A container with no valid token, or a token of an unregistered or revoked workload, is
unknown: every protected operation is denied to it.

```bash
node bin auth clusters pin <cluster> --issuer https://kubernetes.default.svc.cluster.local --jwks <file of the cluster JWKS>
node bin auth workloads add <cluster>/<namespace>/<serviceaccount> --operations cron.execute.backup \
  --scope deployIds=dd-core
node bin auth workloads add <cluster>/<namespace>/dd-cyberia-release --operations db.read,db.change,app.change \
  --scope deployIds=dd-cyberia --scope environments=production
node bin auth workloads revoke <cluster>/<namespace>/<serviceaccount> --reason '<why>'
```

`clusters pin` takes the JWKS that `kubectl get --raw /openid/v1/jwks` prints with the root kubeconfig of the control
node. It refuses a key with a private field, a key with no `alg`, and a kid whose key changed. It records the SHA-256 of
the keys, the capture time and the maximum age in the policy (`--max-pin-days`, 30 by default, 90 at most). A pin older
than its maximum age verifies no token: pin the cluster again.

A key rotation is two pins. First the cluster lists the new key next to the old one, and a pin takes both. When the
JWKS no longer lists the old key, the next pin keeps it until `notAfter`: the time when the last token that it signed
expires. A later pin drops it.

The verification is offline, so revocation has a window. A node does not learn at once that a pod or a ServiceAccount
was deleted: the token of that pod verifies until it expires, at most `maxTokenSeconds`. `workloads revoke` stops a
workload on each node when that node applies the new policy revision. A use case that needs immediate revocation needs
a TokenReview by a separate verifier identity; no node holds a Kubernetes API credential for it.

Each workload pod, a CronJob or a Release Job, has its own ServiceAccount, with no automounted API token. It mounts the
projected token, its pod uid and four trust files, read-only, from `/opt/underpost-workload-trust`: the trust anchor,
the applied policy state, the policy and its signature. One step copies the four files, so a pod never reads a policy
older than its applied state. `cron --setup-start --apply` and each Release Job run do that step. When a file is
missing, the pod denies each protected operation and the denial names the file.

An allowed decision enters a context for the process. The public API (`Underpost`, the one export of the package)
refuses each protected use case (`PROTECTED_USE_CASES` of `server/auth/use-case-guard.js`) until a context exists. A
program that imports the API decides first:

```js
Underpost.auth.authorizeProcess({ path: 'cron', args: [deployList, job], options });
await Underpost.cron.callback(deployList, job, options);
```

Use cases that one use case calls share its context. Only the authorization service creates a context.

## Destructive confirmation

An operation the catalog marks `confirmation` (`cluster.reset`, `cluster.datastore-reset`, `run.cluster`,
`namespace.migrate`, `lxd.destroy`, `deploy.remove`, `db.import`, `db.collection.change`, `wireguard.destroy`,
`event.e2e-test`, `baremetal.controller-destroy`, `baremetal.machine-remove`, `deployment.prune`) runs only with a
confirmation the authority signed. This holds for every actor, the authority too. No flag confirms it.

1. The guard denies the invocation and writes a request: the principal, the node, the command path, arguments and
   options with their digest, the operations with their scope, and the policy and catalog digests.
2. Copy the request to the workstation. As root there, the authority reads it and signs it with the master key:
   `node bin auth confirm <request> [--ttl 10m]`. Copy `<request>.confirmation` back to the node. The confirmation
   lives at most 30 minutes.
3. The command runs again as root, or through the executor of its node, with
   `UNDERPOST_CONFIRMATION=<request>.confirmation`. The guard checks the signature against the trust anchor, the
   principal, the node, the command line, the scope, the policy, the catalog and the expiry. Then it records the nonce
   in the root-only request journal: the confirmation runs once.

A `cli` request to the executor carries the signed document as `args.confirmation`. The executor checks it before it
decides, and the CLI process it starts checks the command line and uses the confirmation. A new policy revision makes
each earlier confirmation stale.

`wireguard --sync --cmd` sends a destructive invocation the same way, as the fleet-sync binding of root on the node.
The first run sends nothing: it writes the request on the workstation and names it. Run `auth confirm <request>`, then
run the same command again with `UNDERPOST_CONFIRMATION=<request>.confirmation`.

```bash
node bin wireguard --sync --nodes localhost.localdomain --cmd 'db dd-core --import --drop'
node bin auth confirm <request> --ttl 10m
UNDERPOST_CONFIRMATION=<request>.confirmation node bin wireguard --sync --nodes localhost.localdomain \
  --cmd 'db dd-core --import --drop'
```

## Freshness

The authority confirms the policy of a node when it applies it there, and when a fleet-sync request carries the
digest the node applied (`fleet.confirm`). An account acts only while the confirmation is fresh enough for the tier of
the operation:

| Tier        | Operations                                                         | Longest age |
| ----------- | ------------------------------------------------------------------ | ----------- |
| `read`      | read-only operations                                               | 7 days      |
| `write`     | other protected operations                                         | 24 hours    |
| `sensitive` | credential, destructive, identity and authority operations         | 1 hour      |
| `none`      | local, provider-managed and the fleet renewal (`fleet.*`) requests | —           |

`node bin wireguard --sync --confirm` renews every node without a deployment; schedule it as root on the workstation at
the cadence the work needs. Each `wireguard --cmd` request, `private-release` stage and `private-release deploy` renews
the confirmation of its node first, and every 30 minutes while it runs. A node that the authority cannot reach keeps a revoked grant until the tier expires. The
times are UTC; a request issued more than two minutes ahead of the clock of the node is refused.

## Sessions

```bash
node bin auth login [profile] --key ~/.ssh/underpost-login   # once per session; the key signs it
node bin auth whoami                                         # principal, node, account, key, grants, revision
node bin auth profiles | use <profile> | logout [profile]
```

A session lasts 8 hours (1 hour for a service) and belongs to one account: its files are owner-only. The login key
signs it, and it names its id, the protocol, the principal, the node, the uid, the key, the policy revision and digest
and the digest of the operation catalog. A new policy revision, another catalog, a revoked key or a changed binding
ends it; a release that changes neither keeps it. A service principal whose key file is linked on its host
(`auth link`) logs in by itself.

## The executor

`/usr/local/libexec/underpost/exec` is the forced command of every service key and the one sudo rule of a service
account. `auth reconcile` installs it on a node that has a service binding, only when the Node binary of root and the
engine checkout belong to root with no write access for another user. It reads one request on stdin:

| Action            | Operation                              | Runs                                                                                                                                                                      |
| ----------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`          | `fleet.status`                         | answers the node, the caller, its binding, policy and catalog                                                                                                             |
| `deployment-set`  | `fleet.deployment-set`                 | the pinned pair from the Git bundles of the request, install, reconcile                                                                                                   |
| `confirm`         | `fleet.confirm`                        | renews the confirmation of the applied policy                                                                                                                             |
| `cli`             | the operations of argv                 | `node bin <argv>`, an argument vector. A secret is the body of the request, which the command reads on stdin                                                              |
| `diagnose`        | `host.diagnose`, `host.access.read`    | one fixed diagnostic: `cpu`, `memory`, `disk`, `network`, `hardware`, or `access` (`host.access.read`): the keys, sudo rules, accounts and GitHub credentials of the node |
| `egress`          | `network.firewall`                     | `node bin ip --block-all-egress` or `--unblock-all-egress`: `state` is `blocked` or `open`                                                                                |
| `probe`           | `event.read`                           | one Blackbox probe read through the API server                                                                                                                            |
| `deploy-target`   | `run.deploy` / `run.sync`              | `deploy/target.sh <deploy-id> <deploy\|init\|sync-deploy>`                                                                                                                |
| `deploy-instance` | `run.instance`, `run.instance-promote` | the deploy script of one instance family, one release                                                                                                                     |
| `private-release` | `private-release.<stage>`              | one stage of one private release: `node bin private-release <stage>`                                                                                                      |
| `commission`      | `baremetal.session`                    | one stage of a signed plan on its MAAS controller or its boot service                                                                                                     |
| `nfs-root`        | `nfs-root.<operation>`                 | one stage on an NFS target: its disk, its service, or a release and the state of one node                                                                                 |
| `release-deploy`  | `private-release.deploy`               | the release group of one approved private release: `node bin private-release deploy`                                                                                      |

Every action but `status` needs a request assertion that the login key of the caller's binding signs
(`server/auth/request-assertion.js`). It names the protocol, a request id, the principal, the node, the account and
uid, the key, the policy digest and catalog digest the node holds, the action, its operations with their scope and the
digest of the arguments. It lives five minutes and runs once: the executor records each request id. The executor
decides each operation for the binding, journals it, and runs the action with fixed programs and argument vectors; no
shell reads the request. The caller is the account sudo names (`SUDO_UID`), else root through the forced command.

The CLI processes of a request act as its binding, inside the scope of the request, through a root-only delegation
(`/run/underpost/auth/delegations/<request>.json`) that ends with the request. A root process that holds no delegation
is no actor: root of a fleet node is the fleet-sync binding, which has no session.

`deploy-instance` takes `deployId`, `instanceId`, `environment` and `releaseId`; its scope names the instance
(`instanceIds`), so a grant of one instance never deploys a sibling.

`private-release` takes a fixed stage (`plan`, `show`, `approve`, `acquire`, `prepare-context`, `dependencies`,
`build`, `transfer`, `verify`), the release id, the deploy id, the environment `production`, the nodes of the release, the approved plan
digest and the digest of these arguments. The workstation takes the nodes from the production placement: the workload
nodes, and the nodes of the Release Jobs when the release group runs any. `plan` adds the branch and `approve` the
armored signature of the plan. The executor builds the command line from these validated values only. `deploy` is no
runner stage, and the catalog refuses `private-release.recover` to every actor, the authority too.

`release-deploy` runs the deploy of one approved release as root of the control node
([ADR 0035](../../underpost/adr/0035-private-release-trust-zones.md)). Only the authority sends it, with the fleet-sync
key: `node bin private-release deploy <release> --node <control node>`. It takes the release id, the deploy id, the
environment `production`, the approved plan digest, the start (`sync`, `init` or `recover`), the replica count, the
restore point and its verifier or neither, and the live changes that stop serving. The root binding of the control node needs this
action and the role `private-release-deployer` with its deploy id, environment, instances and node. A deploy with no
instances, such as `dd-core`, takes no `instanceIds` scope: no command of its release reads one.

`transfer` sends one `image-import` request per image and workload node, with the archive after the request line. The
request names the release, the deploy id, the approved plan digest, the component, the reference, the OCI digest, the
archive SHA-256 and size (at most 8 GiB), and the platform. The worker executor:

- writes at most that size to a new file in `/var/lib/underpost/image-imports/<release>/` (root, mode 0700, no
  symlink);
- checks the size and the SHA-256, then imports the archive with `ctr`, `k3s ctr` or `podman load`, with no shell;
- checks that `crictl inspecti` reports the OCI digest, removes the archive and keeps a read-only receipt;
- answers `unchanged` for an imported image and refuses another image under the same release id and component.

The `underpost-import` binding of each workload node grants `private-release-importer` for that deploy id and node.
Root on the control node holds its key: the transfer stage sends the request, and the deploy sends it again to read the
receipt of each node.

When the plan builds on another node, the `dependencies` and `build` stages send `release-build` requests to it. The
request names one stage and the release, the deploy id and the approved plan digest; it holds no command, shell word
or path:

- `report`: the builder report and the capacity of the node, for `plan` and `builders`;
- `handoff`: the signed plan and one Git pack per acquired source after the request line, each with its size and
  SHA-256; the node checks the signature, the approver, the digest, its own node name and catalog, and each tree;
- `dependencies` and `build`: the step on this node; the build signs nothing;
- `fetch`: one file the build wrote (`dependencies.json`, `egress.jsonl`, `images/receipts.json`,
  `images/builder-report.json` or `images/<component>.oci.tar`);
- `clean`: the removal of the release from the build node after the manifest is signed.

The node must hold `private-release-build`, which its node document assigns to a control or worker node only. The
`underpost-build` binding of the build node grants `private-release-build-agent` for that node and deploy id. Root on
the control node holds its key. The manifest-signing key never leaves the control node. The control node imports its own image with the same checks and no connection. Each stage after `approve` runs with `--expect-plan <digest>`, which refuses a plan that is not the approved one.

`node packages/underpost-cli/bin/request.js` asks for the plan of one private release, with `ssh` and `ssh-keygen` only,
so a CI runner sends it from a sparse checkout: `--host --port --user --key --known-hosts --deploy-id --branch`. It
prints the result, the request id and the release id, and no word of the host.

## Fleet reconcile

`node bin wireguard --sync`, run by the authority on the workstation, converges the fleet one node at a time, the
`--canary` first, and stops at the first node that fails. Its pair is the private control plane
(`<owner>/engine-control-private`, `--repo-engine`) and `<owner>/engine-private` (`--repo-engine-private`); it refuses
the public engine, another repository and two owners. It pins one deployment set: one branch of both repositories
(`--branch`), the commit of each (`--expect-engine-head`, `--expect-engine-private-head`, full commits), the policy of
the workstation and its operation catalog. It infers no branch and no head: each one is required, and a tip that is not
the expected commit is refused. `--config-only` replaces the three pins when only `engine-private` changed: the branch
and the control-plane commit of the last fleet sync of this host, and the commit of the local `engine-private`. Each
published tip must still be that commit. The `engine-private` checkout of the workstation must be that commit with no change,
on the branch that tracks `origin/<branch>` of `<owner>/engine-private`. Each node receives signed requests through
its executor, as the fleet-sync binding of root:

1. `deployment-set`: fetch both checkouts and check both commits, stage the pair with the packages of the Core CLI,
   check with the new code that the pair holds the expected catalog and policy, activate it, else keep the prior pair;
   then `auth reconcile`.
2. `confirm`: the node applied the policy of the workstation.
3. `cli`: the source records of the host configuration, then the steps of the node role.

`--confirm` sends only the confirmation. `--cmd` sends only its CLI invocations (`--cmd 'auth whoami'`), which each
node decides for the fleet-sync binding. A binding never gets an operation that only Unix root runs, such as
`auth reconcile`, also with `--dry-run`: the sync runs it, and `node bin cluster lifecycle status` reads its result.

`node bin auth reconcile` runs as root on one host. It applies the verified policy: the applied state, the trust
anchor (a staged successor joins it, a retired key leaves it), the executor, then each binding of the node: its Unix
account, its managed `authorized_keys` block and its sudoers file `/etc/sudoers.d/90-underpost-<account>`. It makes a
missing account of an active binding with no password, and deletes none. A key or sudo rule the policy
does not know is reported, never removed: the node is then not converged. A node whose root is a service binding is
converged only when `PermitRootLogin` is `forced-commands-only`.

## Service principals

Each automation that runs a protected operation has its own principal, Unix account and key:

| Principal                        | Account and node                             | Key lives                           | Sends                            |
| -------------------------------- | -------------------------------------------- | ----------------------------------- | -------------------------------- |
| `service:fleet-sync`             | root of each fleet node                      | `/root/.ssh` of the workstation     | the fleet sync, `release-deploy` |
| `service:cd-<repository>`        | `cd-<repository>` on the control node        | the `SSH_PRIV_KEY` secret of the CD | `private-release`, stage `plan`  |
| `service:event-dispatcher`       | `underpost-event` on each node it repairs    | the home of `underpost-event`       | `cli`, `diagnose`, `probe`       |
| `service:backup`                 | `underpost-backup` on the control node       | the Secret of the backup CronJob    | `cli` (`db … --export`)          |
| `service:egress-guard`           | `underpost-egress` on the hub                | the Secret of the vultr CronJob     | `egress` only                    |
| `service:private-release-runner` | `private-release-runner` on the control node | `/root/.ssh` of the workstation     | `private-release`                |

Only the control node holds a GitHub credential: the release read credential in
`/etc/underpost/secrets/github/release-read` (root, mode 600), a fine-grained token that reads the private
repositories of the release and no other, and its node-local secrets in `/etc/underpost/secrets/host.env` (root, mode
600). `host read` merges that file over the shared sources of `engine-private`, and `host publish` never writes its
keys back. The fleet sync sends no token: each node receives its pair as Git bundles.

The root workstation keeps one more GitHub credential, the source write credential in
`/etc/underpost/secrets/github/source-write` (root, mode 600). It is a fine-grained token with Contents write on the
private workload and product repositories only. `bin/build --conf`, `bin/build --source-sync` and
`cyberia release publish --channel private` use it, and no other command reads it. The control plane and `engine-private` keep the token of the workstation host secrets.

The event dispatcher runs as `underpost-event`, never root; its token reaches it in a root-only `EnvironmentFile`. A
CronJob that sends requests mounts only the Secret of its own job (`underpost-cron-<job>-ssh-key`), sourced from the
host configuration of root (`UNDERPOST_CRON_<JOB>_SSH_KEY`), and mounts no ServiceAccount token. A CD workflow sends
one `private-release` request for the stage `plan` with `bin/request.js`; its job token only reads its repository. A
plan changes nothing: `approve` needs a `user:` principal, and each later stage needs the approved digest. Each
GitHub repository has its own CD principal. `node bin release --deployment-inventory` derives each one from
`dd.routes` and the deploy configuration: its repository, workflow, executor action, node, operations and least grants.
It exits with an error when a route, an instance or a host-secret workflow has no complete entry, or when a CD job
runs without one repository guard (`if: github.repository == '<owner>/<repository>'`).

The private-release runner holds `private-release-operator` only. The policy refuses a principal that holds a
`release-manifest-signing` credential and that grant. The runner holds no policy, master, approval or manifest key of
its own; the key that reaches it stays
with root on the workstation. `node bin private-release <stage> … --node <control node>` sends one stage there. Only
the authority sends it (`private-release.dispatch`). `approve --node` reads the plan from the runner, signs it on the
workstation with the linked `release-approval` key of a `user:` principal, and sends the signature.

## Host keys

Each node document pins the SSH host keys of its machine (`sshHostKeys`). `node bin wireguard --node-config` on the
machine records them. Every connection checks the host key strictly, against these pins and the `~/.ssh/known_hosts`
of the account, which holds a host verified out of band. An unknown or changed host key fails the connection; a fleet
node with no pin is refused.

## Files

| File                                            | Owner          | Content                                              |
| ----------------------------------------------- | -------------- | ---------------------------------------------------- |
| `engine-private/deploy/conf.identity.json`      | the repository | the policy and its signature (`.sig`)                |
| `engine-private/deploy/nodes/<node>.json`       | the repository | the node role, peer and pinned SSH host keys         |
| `/etc/underpost/auth/trust_anchor`              | root           | the authority keys this host trusts                  |
| `/etc/underpost/auth/master.json`               | root           | the path of the master key (workstation only)        |
| `/var/lib/underpost/auth/applied.json`          | root           | the applied revision, its confirmation, revoked keys |
| `/opt/underpost-workload-trust/`                | root           | the trust files the workload pods mount              |
| `/var/lib/underpost/auth/requests/`             | root           | the ids of the requests of the last minutes          |
| `/run/underpost/auth/delegations/`              | root           | the delegation of each running request               |
| `/usr/local/libexec/underpost/exec`             | root           | the executor                                         |
| `~/.config/underpost/auth/profiles/`            | the account    | the signed sessions                                  |
| `~/.config/underpost/auth/credentials.json`     | the account    | the links of local keys: paths and fingerprints      |
| `~/.local/state/underpost/auth/decisions.jsonl` | the account    | the decision journal; a copy goes to syslog          |

User files belong to the effective account: under `sudo` they are root's. System files are written atomically under a
lock, and `<file>.prev` keeps the prior one. The release `allowed_signers` is generated from the verified policy when a
release signature is checked.

## Providers

- **OpenSSH and sudo.** `auth reconcile` writes the bindings of its node. See
  [Manage SSH access](../how-to/manage-ssh-access.md).
- **Kubernetes.** Only root holds the cluster credential: `cluster --chown` gives `admin.conf` to root and nothing to a
  routine account. A workload uses its own ServiceAccount and proves it with a projected token.
- **GitHub and MAAS** keep their own authorization; the catalog records their operations.

## Master key rotation

```bash
node bin auth authority stage --successor-key /root/.ssh/underpost-authority-2 --confirm-fingerprint SHA256:...
node bin wireguard --sync --branch <branch> --expect-engine-head <commit> --expect-engine-private-head <commit>
node bin auth authority commit --successor-key /root/.ssh/underpost-authority-2
node bin wireguard --sync --branch <branch> --expect-engine-head <commit> --expect-engine-private-head <commit>
```

The first sync makes every node trust both keys; the second removes the old key from every trust anchor. Commit and
push `engine-private` before each sync, and name the new `engine-private` commit. The successor proves it can sign before it is staged. The committed
revision is signed by the successor, and the retired key never signs a valid policy again. A lost master key needs an
offline ceremony: a new `bootstrap` on a clean trust anchor, never a fallback to root on another node.

## Set up a fleet

1. As root on the workstation: `auth bootstrap`, then `auth users add` for `service:fleet-sync` with a binding of root
   on each fleet node (`--grant fleet-sync-operator`), and `auth link` of its key.
2. On each node: `wireguard --node-config` (pins its host key) and, as root, `auth trust install`; give the engine
   checkout to root; add the fleet key to root with `restrict,command="/usr/local/libexec/underpost/exec"`; run the
   first `auth reconcile`; set `PermitRootLogin forced-commands-only`.
3. Publish the control plane from one reviewed engine commit (`node bin private-release publish-control-plane
--branch <branch>`), commit and push `engine-private`, then `node bin wireguard --sync --branch <branch> --expect-engine-head <commit>
--expect-engine-private-head <commit>` as root on the workstation.
4. `auth users add` for each service principal and each person, then sync again.
