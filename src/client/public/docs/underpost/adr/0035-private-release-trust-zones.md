# ADR 0035 — Private release trust zones

## Status

Accepted for the code on 2026-12-10. Amended on 2026-12-19: root of the control node deploys one approved release
(decisions 4 to 6 and 8) until the deployer Job exists. No live deploy has passed: production stays NO-GO. It amends
decision 11 of [ADR 0034](0034-global-cli-authorization-and-root-workstation-authority.md).
[ADR 0046](0046-a-private-release-builds-on-a-selected-build-node.md) amends decision 1 on 2026-12-21: the runner
sends the dependency and build steps to the build node of the plan, which is a trust zone of its own.
[ADR 0051](0051-a-release-plan-owns-the-host-dependencies-of-its-product.md) adds the stage `prepare-context` to
decisions 1 and 6 on 2026-12-22.

## Context

- The executor ran every stage of `service:private-release-runner` as root. The deploy stage ran `release-group.sh`
  with `sudo -n bash -lc`, the request data inside the script text, and the cluster admin credential.
- The transfer stage ran root shell commands over SSH on each worker to import an image archive.
- The cutover granted the runner both `private-release-operator` and `private-release-approver`: one principal could
  approve the plan it then ran.

## Decision

1. **Runner stages.** The runner runs `plan`, `show`, `approve`, `acquire`, `prepare-context`, `dependencies`, `build`,
   `transfer` and `verify`. The executor refuses each other stage. A stage request carries the stage, the release, the deploy id, the nodes and
   the approved plan digest; no environment and no argument vector. When the plan builds on another node, the
   `dependencies` and `build` stages send typed `release-build` requests to that node, and the build node signs nothing.
2. **Separation of duties.** The runner holds `private-release-operator` only. The approver is a `user:` principal
   with a `release-approval` key. The policy refuses a principal that holds a `release-manifest-signing` credential
   and a `private-release-operator` grant: one principal does one of them.
3. **Host commands.** A release script calls the engine CLI through `release_cli`: as root, with an argument vector.
   It refuses a caller that is not root. No release script holds `sudo`, `bash -lc` or `as_root`.
4. **Kubernetes changes.** Root of the control node deploys one approved release. Root on the workstation sends one
   `release-deploy` request, signed with the key of `service:fleet-sync`. The request names the release, the deploy id,
   the environment, the approved plan digest, the start, the replica count, the restore point and its verifier, and
   the live changes that stop serving. It holds no argument vector. The root binding of the control node needs the
   executor action `release-deploy` and the role `private-release-deployer` for that deploy id, environment, instances
   and node. The node checks the signatures, the plan digest and its checkouts. Then it runs `release-group.sh` with
   the cluster admin credential. The runner never holds this action, this role or that credential.
   One in-cluster deployer Job replaces this path later: ServiceAccount `private-release-deployer` and a namespaced
   Role of the objects that `release-group.sh` changes. The Role comes from the code and is checked against the audit
   log of a staging cluster.
5. **Image transfer.** The `transfer` stage of the runner sends one `image-import` request per image and workload
   node, signed with the key of `service:release-importer`. Root on the control node holds that key. The request
   names the release, the deploy id, the approved plan digest, the component, the reference and OCI digest, the
   archive SHA-256 and size, and the platform. The archive follows the request line. The worker executor writes at
   most that size to a root-owned directory, checks the size and the SHA-256, imports the archive with no shell, and
   checks that its runtime reports the OCI digest. It keeps one immutable receipt per release and component, and it
   refuses another image under the same release id. The binding of `underpost-import` grants
   `private-release-importer` (`private-release.import`) for that deploy id and that node only. The plan names each
   node that runs a pod or a Release Job. The control node imports its own image through the same checks. The deploy
   reads the receipt of each node again before it records the image as distributed.
6. **Default deny.** The catalog refuses `private-release.recover` to every actor, the authority too: a stopped release
   closes with `deployment group-recover` and `deployment recover` on the control node. `private-release-operator`
   grants plan, acquire, prepare-context, dependencies, build, transfer and verify, and none of the host deploy operations
   (`run.deploy`, `deployment.configure`, `.recover`, `.prune`). `private-release-deployer` grants the deploy and each
   operation of its script. It grants no plan, approval, build, transfer, prune or secret change.
7. **Release Jobs.** A Release Job runs one product command that the catalog of its deployment names, as an argument
   vector. It runs as the ServiceAccount `<deploy-id>-release`: a registered workload with `db.read`, `db.change` and
   `app.change` for its deployment, and no Kubernetes API token.
8. **Start of the target.** The request names the state it expects: `sync` a colour that serves, `init` a target with
   no deployment, `recover` a stopped or inconsistent one. The script refuses another state before it writes the release
   group. When no colour serves, the engine rolls out before its content candidate: the candidate publishes its
   definitions to the Object Layer authority, which the engine serves.

## Consequences

- The deploy holds the cluster admin credential. The signed request, the approved plan digest and the delegation limit
  it: one release, one deploy id and two hours.
- Each signed request of the authority that writes renews the policy confirmation of the node once, first. The node
  checks the confirmation when it accepts the request, and the two-hour delegation bounds the rest
  ([ADR 0048](0048-a-private-release-stage-runs-as-a-supervised-operation.md)). No operator confirms the node by hand.
  A node that does not renew it receives no request.
- The approval and the runtime checks come in this order: `approve` signs the plan digest, each later stage refuses
  another digest with `--expect-plan`, `verify` checks the signatures, the control host and each transfer receipt, and
  the deploy reads the receipt of each node again and waits for the readiness of each component.
- A lost connection stops nothing: the node keeps the deploy and its log in `lifecycle/logs` of its state root.
- A first deploy has no previous colour. When it fails after the promotion, its descriptor and its release group wait
  for an operator.
- Step 26 of [the release how-to](../../cyberia/how-to/release-to-production-from-the-private-channel.md) sends the
  deploy.
- Static tests refuse `sudo`, `bash -lc` and `as_root` in `release-group.sh` and in `prepare_release_host`.
- The other host scripts of `deploy/lib` still use `as_root /bin/bash -lc`; they are outside the release path.
