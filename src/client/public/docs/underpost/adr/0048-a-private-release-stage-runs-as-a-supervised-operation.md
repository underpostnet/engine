# ADR 0048 — A private release stage runs as a supervised operation

## Status

Accepted for the code on 2026-12-21. It amends the request lifetime of
[ADR 0035](0035-private-release-trust-zones.md) and the deploy of
[ADR 0046](0046-a-private-release-builds-on-a-selected-build-node.md).

## Context

- The deploy of `rel-20261221T212156225Z-57bae1` reached `verified` after the operator pressed Ctrl-C on the
  workstation. It continued only because the node wrote its output to a file. No record said that it ran, and the only
  way to read it again was `tail` on the control host.
- The deploy ran as a child of the SSH session of its request. The executor removed the request delegation when that
  child ended. Nothing recorded a heartbeat, a stage or a result, and nothing read a stopped process as stopped.
- The workstation renewed the policy confirmation of the node every 30 minutes while a request ran. After Ctrl-C, no
  process renewed it, and a step that needed the sensitive tier could fail in the middle of a deploy.
- Every `wireguard --cmd` request sent a confirmation first, also a read.
- The release group of a deploy named no process. After an interruption, no command could tell whether a deploy still
  ran.
- Pods of a private release read their environment from sealed files. Those files named the IPFS Service by its short
  name, which resolves only in the namespace of IPFS. No content file of a release reached IPFS, and the release
  passed, because no check read a Cluster pin.

## Decision

1. **A supervised operation.** Acquire, dependencies, build, transfer and deploy each run on the control host as one
   operation: a transient systemd service `underpost-release-<operation id>.service`, never a child of an SSH session.
   Each operation has a record, an append-only journal and a log under
   `<release directory>/operations/<operation id>/`. The record holds the operation id, release, deploy id, plan
   digest, stage, attempt, control and build node, release group, state, times, event sequence, exit code, result
   digest and error.
2. **States.** `queued`, `running`, `succeeded`, `failed`, `cancelled` and `interrupted`. `queued` and `running` are
   open. The state of a release group stays separate from the state of an operation.
3. **Reconciliation when a record is read.** A reader derives `interrupted` for an open operation whose process does
   not run: the process id, its start time and the boot id identify it, so a restart of the host reads as
   `interrupted`. A read writes nothing. The next command that changes the release writes the derived state and
   removes the delegation of the operation. No boot service is necessary: an interrupted operation changes nothing
   until a command reads it.
4. **One operation at a time.** A release accepts one open operation. A second request fails with `already-running`
   and the id of the open operation. Verify is not an operation: the deploy runs it inside its own operation.
5. **The workstation is a client.** Ctrl-C or a lost connection ends only the output on the workstation, and prints the
   `status` and `follow` commands, and `resume` for a stage before the deploy. The client never cancels an operation.
   A chain of stages in a shell stops at the Ctrl-C: `resume` continues it.
6. **Read and attach.** `private-release status` prints the stages done, each operation, each release group and the
   next step of `resume`. `private-release follow` prints the log of an operation from a byte offset, also after it
   ended, and ends with its result. `--json` prints each chunk with its offset. Both are reads: they change no state
   and renew no confirmation.
7. **Resume reconciles.** `private-release resume --expect-plan` reads the release on the control host, then:
   - follows an open operation to its end, and stops if it failed;
   - then sends only the stages the release still needs, up to verify;
   - reports `verified` when the group of the last deploy is verified;
   - stops with `recovery-required` when that group is open.
     It never sends a deploy and never chooses `--sync`, `--recover` or `--init`.
8. **Cancel.** `private-release cancel --operation <id>` stops an open operation through `systemctl stop`. It is a
   separate, sensitive operation of the `private-release-deployer` role.
9. **A group names its operation.** `deployment group-plan --release` needs `--operation`. The deploy passes its
   operation id to `release-group.sh`, and the group records it. `status` finds the group of each deploy by that id.
   `deployment group-recover` refuses the group of a deploy operation that still runs: only the script of that
   deploy closes it.
10. **One lifetime contract.** The executor checks the policy confirmation when it accepts a request. A delegated
    request is then checked at the time of its delegation (`issuedAt`), and the delegation lifetime of two hours bounds
    the rest. The service of an operation has the same end (`RuntimeMaxSec`). The workstation renews the confirmation
    once, before a request that writes; a read sends none.
11. **The sealed environment carries the endpoint layer.** `secret setup` applies the endpoint layer of `app apply` to
    each sealed environment directory: each endpoint names its Service in the namespace where it runs. A new address
    gives a new sealed revision, so the plan locks the environment that the pods read.
12. **A content release proves its IPFS pins.** For a product that declares `capabilities.ipfs`, the `ipfs` check of
    a release reads the Cluster status of each render CID it serves. It waits a bounded time for pins in progress. A
    Cluster that does not answer, or a CID below its replication factor, fails the release with one summary, before
    any live change. `IPFS_MFS_ENABLED` controls only the MFS listing.
13. **A health gate per instance.** mmo-client, as mmo-server, waits for its public route after its promotion. A
    failed route blocks `verified`.
14. **Distinct builder names.** `service:release-builder` signs the manifests with `/root/.ssh/release-builder` on the
    control host. The rootless account `underpost-builder` runs Podman and holds no key.

## Alternatives considered

- **Keep the output file.** Rejected: a file does not tell whether its process still runs, and no command reads it.
- **A boot reconciliation service.** Rejected for now: the derived state is correct without it, and a stopped operation
  changes nothing until a command reads it. It is a small step if an operation ever holds a lock that outlives a boot.
- **Renew the confirmation from the node.** Rejected: the node would need the authority key, which only the
  workstation holds.
- **Require the IPFS pin in each import.** Rejected: local development and the integration tests run without IPFS.
  The release is the one gate that changes what players read.

## Consequences

- An operation ends with its delegation, two hours after its request at most.
- The fleet-sync and runner bindings of a control host need the `release-operation` executor action, a signed policy
  revision.
- A sealed environment changes when the namespace of a resource changes: seal it again and plan a new release.
- A product that declares IPFS cannot release while its Cluster does not answer.

## Production evidence

The deploy of 2026-12-21 that this ADR follows:

- Release `rel-20261221T212156225Z-57bae1`, group `grp-20261221T215745236Z-1ff5ac`, `verified` at 19:21:15 local time.
- Engine blue `sha256:2f5dfcfd…849c` active, green `sha256:afa2a86b…360c` standby.
- mmo-server `cyberia-server@sha256:b460668c…6497`, mmo-client `cyberia-client@sha256:0954a888…c857`.
- `server.cyberiaonline.com/api/v1/health/ready` answered `ready`. Restore point `20261221T215454Z-0bc062`.
- Build times: engine 17 minutes, server 4, client 3. No content file reached IPFS.

## Verification

- `test/underpost/unit/release-operation.test.js`: the start, the refusal of a second operation, the reconciliation of
  an earlier boot and of an ended process, cancel, an operation that continues while its follower goes away, a follow
  from an offset, the progress of a release and each outcome of resume.
- `test/underpost/unit/auth-policy.test.js`: a delegated request is checked at its delegation time, and ends with it.
- `test/underpost/unit/fleet-sync-source.test.js`: a read `--cmd` sends no confirmation; a write sends one.
- `test/underpost/integration/security/workload-configuration.test.js`: the sealed endpoint layer.
- `test/cyberia/unit/content-release.test.js`: the `ipfs` check.
- Not verified on a node: a systemd service of an operation, a host restart during an operation, and `cancel`.
