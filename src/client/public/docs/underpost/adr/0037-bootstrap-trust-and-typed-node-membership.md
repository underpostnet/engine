# ADR 0037 — Bootstrap trust, install authorization and typed node membership

## Status

Accepted for the code on 2026-12-17. No VM and no physical machine is commissioned with it yet. It replaces the boot
trust, the destructive approval, the stage names and the cluster stage of
[ADR 0036](0036-bare-metal-commissioning-and-unified-node-provisioning.md). On the same day
[ADR 0038](0038-signed-ipxe-commissioning-and-primary-disk-selection.md) replaced its decisions 1, 2 and 4.
[ADR 0040](0040-nfs-root-identity-and-enrollment.md) adds the stages of an NFS-root node; decisions 7 to 9 apply to
both workflow types.

## Context

- The kickstart, the installer library and the authority signer reached the machine together over HTTP from the
  control node. A host on the provisioning LAN could replace all three.
- The control node trusted the ephemeral host key that an HTTP notice named.
- The plan approved the destructive install before any disk was seen. The console account line reached the machine
  unsigned.
- MAAS discovery deleted a MAAS machine record on a MAC conflict, and polled with no deadline.
- A worker joined with a raw `kubeadm join` command string, and a failed join reset the node and tried again.

## Decision

1. **Commissioning medium.** The authority builds `medium.iso` from the Rocky boot ISO of the plan, pinned by SHA-256,
   with `mkksiso`. The medium holds the kickstart, the installer library, the authority signer and the signed plan
   directory. The kickstart carries the node id, the workflow id, the signer line and the volume id only. `%pre`
   verifies the plan of the medium with the signer of the medium, and checks the digest of each artifact against the
   plan. HTTP carries no executable: packages come over HTTPS with `gpgcheck`. A Rocky workflow never boots over PXE.
2. **Console host key.** The console of the machine shows the host key of the commissioning environment. The operator
   gives it to the control node with `--ephemeral-host-key`. No network notice is evidence of a key or of a stage.
3. **Plan.** The plan binds the spec, the digest of each source document (`provenance`), the controller key and
   address, the authority address, the one-time commissioning key and the digest of each artifact: `ks.cfg`, `lib.sh`,
   `system.sh`, `commission.sh` and the optional console file. It holds no secret. It is valid for 24 hours by
   default and 7 days at most. The hostname of a node is its node id (spec schema 2).
4. **Install authorization.** The plan authorizes no disk write. After the control node reads the inventory, the
   authority shows the resolved disk (device, size, serial, model) and signs an install authorization only for the
   device the operator confirms (`--confirm-disk`). It binds the plan digest, the machine, the disk and the console host
   key, for 2 hours at most. The machine checks the plan, the authorization, the machine and the disk again just before
   `wipefs`. The installer removes only the firmware boot entries of the partitions it wiped.
5. **MAAS.** MAAS is inventory, discovery and power. Underpost Anaconda is the one OS installer. The control node holds
   an exclusive lease per machine (machine, plan, owner, acquisition time, expiry). Discovery has a deadline, stops on
   SIGINT and after 5 failed reads. A MAAS record in an allocated, deploying or deployed state, or two records of one
   MAC, is a reconciliation error. Underpost deletes and changes no MAAS record.
6. **Record.** Stages: `planned`, `hardware-verified`, `ephemeral-booted`, `bootstrap-authenticated`,
   `install-approved`, `installing`, `installed`, `first-boot-verified`, `identity-enrolled`, `network-enrolled`,
   `sources-synced`, `cluster-reconciled`, `ready`. Results: `passed`, `not-applicable`, `blocked`, `failed`,
   `recovery-required`. Each entry has a sequence number, an actor, an evidence digest and the digest of the entry
   before it. A failure in `installing` or `installed` needs recovery: a new plan and a new authorization. The
   authority signs the final report of a ready record. The record is written durably on the control node and the
   authority, never in the installer `/run` only.
7. **Enrollment.** Before it uses the one-time key, the authority proves that its route to the node sends from the
   address the key accepts. The node makes its WireGuard key at enrollment; only the public key leaves it.
   `network-enrolled` needs the topology peer to hold that key, the tunnel address, a hub peer, a fresh handshake and a
   status request over the tunnel address. Enrollment installs with `npm ci`, checks each bundle commit, limits the
   bundles to 6 GiB in all, and refuses a status command that fails.
8. **Typed membership.** The spec derives `cluster.operation` from the role and the control group: `none`,
   `join-worker` or `join-control-plane`, with the topology `baremetal-kubeadm` and the cluster fingerprint of
   `conf.cluster.json` (the UID of `kube-system`). The first control plane of a cluster is an operator step, so a
   lone control node is not commissioned. The authority runs the operation as signed executor requests: `cluster-member`
   and `cluster-token` on the control-plane node, `cluster-join` on the node. Each proves the fingerprint first. A
   token lives 15 minutes, goes in the request body only, and is revoked after the join, also after a failed join.
   The record holds its id only. `cluster-token` also gives a worker its role label when it goes in service: no kubelet
   can set its own role, and the issuer already admits the node. The stage passes only when the API server reports the node `Ready` in its role with
   the pinned kubelet and cri-o. A failed join is fatal, with no implicit reset. `cluster-membership-issuer` (token
   and read, on the control-plane binding) and `cluster-membership-joiner` (join and host, on the node binding) hold
   these operations; no binding holds both.
9. **Cluster endpoint and versions.** Before it issues a token, the authority reads the `cluster-info` endpoint, the
   `kube-proxy` endpoint, the API server certificate names and the versions of the control plane. A loopback endpoint,
   a name the certificate lacks, a `kube-proxy` mismatch, or an IPv4 endpoint that is not the management address of
   the control plane blocks the stage: no node maps a name in `/etc/hosts`. The node installs exactly the API server
   version of kubelet and kubeadm and the cri-o version of the control-plane node, and the `cri-o` repository excludes
   `cri-o` from host updates.
10. **Topologies.** `baremetal-kubeadm` (physical machines), `lxd-k3s` (LXD VMs) and `workstation-kind` (the
    workstation sandbox) stay apart. The typed join takes `baremetal-kubeadm` only; the kubeadm setup refuses a K3s
    node and the K3s setup refuses a kubeadm node.
11. **Medium verification.** Before the build, the release key of the plan must sign the `CHECKSUM` beside the boot
    ISO, and the signed line must hold the digest of the plan. After the build, `xorriso` reads the volume id, the
    kickstart and plan files against the plan directory, the UEFI El Torito image, the EFI system partition and the
    UEFI boot entries; a medium that fails is deleted.
12. **Live state.** `ready` reads the tunnel and the membership before the authority signs the final report:
    [ADR 0055](0055-an-enrollment-converges-on-the-live-state.md).
13. **Legacy routes.** `--resume-join`, `--worker`, `--control` and `--resume-infra-setup` are removed. A node joins
    only through the `cluster-reconciled` stage of `--enroll`.
14. **Catalog rollout.** The operation catalog changed, so its digest changed. An executor of the old catalog refuses
    every signed request of the new one, and the new authority reads the catalog of each node from `status` before it
    signs. The rollout is: the control node first as the canary, through the existing `wireguard --sync --canary`;
    check `status.catalog` and one signed `status`-gated request; then one node at a time. Each node keeps its prior
    pair: `deployment-set` restores it on a failed check. The policy gives the new actions to a binding only after its
    node runs the new catalog.

## Consequences

- No executable reaches the installer over the network, and no single network message authorizes a disk write.
- The operator handles a USB medium, reads one host key on the console and confirms one disk per commission.
- The authority needs `mkksiso` (`lorax`) to build a medium. The control node needs MAAS discovery of the machine.
- The `network-enrolled` stage needs an operator step on the hub, as before: the hub stays an operator decision.
- A join needs a policy revision: `cluster-membership-issuer` with `cluster-token` and `cluster-member` on the binding
  of the control-plane node, `cluster-membership-joiner` with `cluster-join` on the binding of the node, and
  `baremetal-commissioner` on the binding of the control node for the controller stages.
- A cluster whose `cluster-info` endpoint is a loopback name joins no new node until the operator changes the
  control-plane endpoint.
- The commissioning code is verified by unit and integration tests and by static checks only. VM and physical
  commissioning are still open.
