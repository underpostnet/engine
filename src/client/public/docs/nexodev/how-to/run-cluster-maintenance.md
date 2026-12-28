# Run cluster maintenance

This guide takes a kubeadm cluster with one control plane through its maintenance: the API endpoint, the host access,
Rocky Linux, Calico and Kubernetes, the hostname of the control plane, and the MAAS inventory. Each change of the cluster
is one signed plan.
[Cluster lifecycle](../reference/cluster-lifecycle.md#cluster-lifecycle) is the reference.

## Rules

- **Run each command as root on the workstation** that holds the authority, unless a step names another machine.
- **Read each plan before you apply it.** `plan` prints each step, interruption and warning, and changes no node.
- **Apply one stage, verify it, then plan the next one.** A plan expires after 24 hours.
- **Expect downtime.** The cluster has one control plane: its reboot, upgrade and rename stop the Kubernetes API.
- **Keep a second way in.** Have the console of a node at hand before a reboot or a rename.

**Stop and do not continue** when a plan prints `blocked`, when `apply` prints `failed` or `recovery-required`, or when
`Verification` is not `passed`. Go to [Recover a stage](#recover-a-stage).

## Prepare

1. Commit and push `engine-private`, then bring the fleet to one source pair, the canary first:

   ```bash
   node bin wireguard --sync --canary <worker> --branch <branch> \
     --expect-engine-head <commit> --expect-engine-private-head <commit>
   ```

   An older node does not know the lifecycle action and refuses each request with `runs catalog … upgrade it first`.

2. Give the root binding of each cluster node the lifecycle action and its role, in signed revisions. Check each one with
   `--dry-run` first:

   ```bash
   node bin auth users show service:fleet-sync
   node bin auth users grant service:fleet-sync --node <node> --user root \
     --executor-actions <actions the binding has now>,cluster-lifecycle \
     --grant cluster-lifecycle-operator --scope nodeIds=<node> --dry-run
   ```

   Then [send the configuration](#send-a-configuration-change).

3. Read the state. Expect each node in the table, and no `blocked` line:

   ```bash
   node bin cluster lifecycle status
   ```

## Send a configuration change

Do this each time a step changes `engine-private`. It commits, publishes and syncs the configuration, and keeps the
control plane that the fleet runs:

```bash
git -C engine-private add -A
node bin cmt engine-private chore deploy "update the cluster configuration"
node bin push engine-private
node bin wireguard --sync --config-only --canary <worker>
```

Expect `ok` for each node. A plan that you signed before the sync is stale: plan again.

## Normalize the endpoint

```bash
node bin cluster lifecycle plan --normalize-endpoint
node bin cluster lifecycle apply <plan-id>
node bin cluster lifecycle report <plan-id>
```

Expect `<management address>:6443` as the endpoint, each step `completed` and `Verification  passed`. A second plan
prints that nothing changes.

## Converge the host access

1. Read the `Host access` part of `node bin cluster lifecycle status`. It names each account, key and sudoers rule that
   differs from the policy.
2. Bind a person who has no account on a node: [Manage SSH access](manage-ssh-access.md). The sync runs `auth reconcile`.
3. Open a session and check sudo, with your own account:

   ```bash
   node bin ssh <node>
   sudo -v
   ```

Keep the old access until the new session works. `auth reconcile` reports an unknown account or key and never removes it.

## Upgrade Rocky Linux with no reboot

```bash
node bin cluster lifecycle plan --upgrade-baseline live
node bin cluster lifecycle apply <plan-id>
node bin cluster lifecycle report <plan-id>
```

Expect no drain and no reboot step in the plan. The plan names the packages and the security advisories that wait for the
reboot. The report shows `rebootRequired` and `restartPending` for each node.

## Upgrade Rocky Linux with a reboot

Do this in a maintenance window, with the console of each node at hand.

```bash
node bin cluster lifecycle plan --upgrade-baseline reboot
node bin cluster lifecycle apply <plan-id>
```

Expect drain, packages, reboot and uncordon for each worker, then a backup and the same steps for the control plane. The
API does not answer while the control plane restarts, and `apply` waits for it.

A pod with `emptyDir` data stops a plan that drains its node. Read the volumes that the refusal names. Save the data that
you need, then accept the loss in the plan of a reboot, a Kubernetes upgrade or a rename:

```bash
node bin cluster lifecycle plan --upgrade-baseline reboot --delete-emptydir-data
```

Expect one `interruption` line for each pod whose `emptyDir` data a drain deletes.

`PodDisruptionBudget … allows no eviction` also stops the plan: a drain keeps each budget. Give that workload one more
ready replica, or a budget that lets one pod go. For `kube-system/metrics-server`, install it again. It then has one
replica and no budget:

```bash
node bin wireguard --cmd 'monitor --all production --metrics-server' --nodes <control-node>
```

The fleet-sync binding of the control plane needs the role `observability-operator` for this command. Add it one time,
then [send the configuration](#send-a-configuration-change):

```bash
node bin auth users grant service:fleet-sync --node <control-node> --user root \
  --grant observability-operator --scope nodeIds=<control-node>
```

## Upgrade Calico and Kubernetes

```bash
node bin cluster lifecycle plan --upgrade-calico latest --upgrade-kubernetes latest
node bin cluster lifecycle apply <plan-id>
```

Expect the Calico stage first, then one Kubernetes hop for each minor release. Each Calico release is tested with a range
of Kubernetes releases, so the newest Kubernetes can need more than one plan. Run the two commands again until the plan
prints that the cluster needs no change.

The API server restarts two times in each hop: for `kubeadm upgrade apply`, and for the new kubelet of the control plane.
The `node` step of the control plane shows `no change runs` while it waits for a steady API server. The `health` step at the
end of a hop waits up to 10 minutes for the nodes, CoreDNS and each Calico component.

When each step is `completed` and `Verification` names a problem, run `resume <plan-id>` again before any sync: it runs
only the verification. Plan again only after it prints `passed`.

Read the warnings before you apply:

- `no newer Calico` and `no newer target` name what limits the release. A later plan can pass that limit.
- `no recorded compatibility` names a webhook or a CSI driver. Check that it supports the target.
- `the Calico pool … contains …` names a pool that overlaps the network of the nodes. Calico does not support that. Keep
  the console of that node at hand.

A drain of this plan also needs `--delete-emptydir-data` when a pod keeps `emptyDir` data.

## Rename the control plane

Do this after the endpoint stage and before the inventory: MAAS takes no hostname with a dot. Until `finish`, do not run
`baremetal --network-normalize`: two documents name one machine.

1. Prepare the configuration. `prepare` gives the new name the account bindings of the old one and a node document in
   commissioning. It changes no node. Read the dry run first:

   ```bash
   node bin cluster lifecycle prepare --rename-node <old-name>=<new-name> --dry-run
   node bin cluster lifecycle prepare --rename-node <old-name>=<new-name>
   ```

   Then [send the configuration](#send-a-configuration-change).

2. Make the plan. Read each `volume` line: its path and its claim must be the ones that you expect.

   ```bash
   node bin cluster lifecycle plan --rename-node <old-name>=<new-name>
   node bin cluster lifecycle apply <plan-id>
   node bin cluster lifecycle report <plan-id>
   ```

   Do not start `apply` near the time of a CronJob of the old node. A Job that starts before its CronJob is patched
   waits for the old name, and `concurrencyPolicy: Forbid` then stops each later run.

   Expect `rename-health` as the last completed step. The new node is Ready and the old node object is gone.

3. Finish the configuration. `finish` takes a complete plan only. It puts the new name in each node group of
   `conf.cluster.json`, takes the new document in service, deletes the old one and revokes its bindings:

   ```bash
   node bin cluster lifecycle finish <plan-id> --dry-run
   node bin cluster lifecycle finish <plan-id>
   ```

   Then [send the configuration](#send-a-configuration-change).

## Reconcile the inventory

On the MAAS controller. Each `--apply` writes to node documents: [send the configuration](#send-a-configuration-change)
after it.

```bash
node bin baremetal --network-normalize
node bin baremetal --network-normalize --onboard <node>=amd64           # a live node that is not inventoried
node bin baremetal --network-normalize --onboard <node>=amd64 --apply
node bin baremetal <node-in-commissioning> --maas-reconcile
```

Expect one result for each node document in `nodes`, and `"converged": true` after `--apply`.
[Manage bare-metal hosts](manage-baremetal-hosts.md#management-network-and-maas-inventory) explains each class and result.
A node with `blocked` needs the input that its `reason` names. Compare each `macAddress` of the plan with the machine, and
never type a MAC address that you did not read there. A renamed node that MAAS holds already gets a `rename` of its
machine, not a new machine.

## Confirm the result

```bash
node bin cluster lifecycle status
node bin cluster lifecycle plan --normalize-endpoint --upgrade-baseline reboot --upgrade-calico latest \
  --upgrade-kubernetes latest
node bin baremetal --network-normalize
```

A converged cluster gives an empty plan. Each node document has the result `converged` or `excluded`, or a reason.

## Follow a run

`apply` prints one line for each step every 15 seconds: the time of the step, whether its change runs, the age of the last
output and the last line of the native log. To read more of the log, use a second terminal of the workstation:

```bash
node bin cluster lifecycle status <plan-id>            # the steps, and the last 20 log lines of the current step
node bin cluster lifecycle status <plan-id> --follow   # the same, and each new log line until the run ends
```

Read the line in this order:

| Line                               | Meaning                                                                                     |
| ---------------------------------- | ------------------------------------------------------------------------------------------- |
| the log line changes               | The step makes progress                                                                     |
| `change runs`, `last output` grows | The command works without output, for example on the initramfs of a new kernel              |
| `QUIET`                            | No output for 5 minutes. Look at the node before you stop anything                          |
| `no change runs`                   | The command ended. The step verifies its result                                             |
| `<node> restarts`                  | The node reboots. `no answer yet` is normal while it boots. The step waits up to 15 minutes |
| `the node gives no progress`       | Only the progress read failed. The change on the node continues                             |

Do not stop a package step. The command runs on the node, so it continues when the connection to the workstation is lost.

Ctrl+C stops only the command of the workstation. The node finishes the change of the step. Run `resume <plan-id>` to
continue: the plan does not repeat a completed step or a reboot.

## Recover a stage

A step that stops after a drain leaves its node cordoned, and its workloads stay down when no other node accepts them.
First decide which one you want:

```bash
node bin cluster lifecycle abort <plan-id>      # return the drained node to service now, and end the plan
node bin cluster lifecycle resume <plan-id>     # continue the plan once the cause is fixed
```

`abort` runs only the signed uncordon step of each drained node. It keeps the installed packages, and a new kernel starts
at the next reboot. It refuses while a change still runs on the node. Make a new plan to continue the maintenance.

To continue the plan, fix the cause first. `resume` reads the state of the node again, keeps the first backup of each step and runs no completed
step twice:

```bash
node bin cluster lifecycle report <plan-id>
node bin cluster lifecycle resume <plan-id>
```

Make a new plan, not a resume, when `apply` says `plan again`, or when you changed the cluster, the policy or the
configuration by hand. The backups are on the node of the step, as root, in
`~/.local/state/underpost/cluster-lifecycle/<plan-id>/backups/`.

| Step                    | `resume` after `failed`                      | Manual recovery                                                                                                                                    |
| ----------------------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Endpoint ConfigMap      | Safe                                         | `kubectl replace -f <step>.json` after you remove `resourceVersion` and `uid`                                                                      |
| Endpoint kubelet        | Safe                                         | Copy `<step>.conf` to `/etc/kubernetes/kubelet.conf`, then `systemctl restart kubelet`                                                             |
| Package download        | Safe                                         | None: no package is installed                                                                                                                      |
| Packages                | Safe: it installs the packages that are left | `recovery-required`: the node did not begin this step. Read `dnf history`, run `abort`, then make a new plan                                       |
| Reboot                  | Safe: it waits for the new boot id           | Use the console. Select the previous kernel in the boot menu. Then run `abort` and make a new plan                                                 |
| Drain                   | Safe: it drains again                        | Move or stop the pod that stays, or run `abort` to end the maintenance. Plan again for a workload the plan does not name                           |
| Calico upgrade          | Safe: it applies the pinned manifests again  | Read `kubectl get tigerastatus`. Fix the component that it names, then resume. Do not go back to the older release                                 |
| Typha hold or release   | Safe                                         | Resume. Typha must not stay on hold after the upgrade                                                                                              |
| Control-plane upgrade   | Safe: `kubeadm upgrade apply` runs again     | Keep the new version when the API answers. Restore `etcd.db` and `control-plane.tgz` only when it does not                                         |
| Node upgrade            | Safe                                         | `systemctl status crio kubelet`. For `the API server is not ready`, read `crictl ps -a`. Then resume                                               |
| Workload reference      | Safe                                         | `kubectl replace -f <step>.json` after you remove `resourceVersion` and `uid`                                                                      |
| Volume                  | Safe, also when the volume object is absent  | Create the volume again from `<step>.json` with the new node name, the same path and the same claim `uid`. Never delete the claim or the directory |
| Hostname                | Safe                                         | `hostnamectl set-hostname <old-name>`                                                                                                              |
| Kubelet identity        | Safe                                         | Stop the kubelet, extract `rename-kubelet.tgz` at `/`, set the old hostname, start the kubelet                                                     |
| Calico address release  | Safe                                         | Read the log of `calico-node` on the new node. The address of the host must be on one node object only                                             |
| Removal of the old node | Safe: it waits for each workload and claim   | Make the workload that the message names ready, then resume                                                                                        |

An etcd restore returns the whole cluster to the time of the backup. Do it only when the API does not start, with the
kubeadm procedure for one etcd member, and make a new plan after it.

After a recovery, run `node bin cluster lifecycle status` and check that each node is Ready and each claim is Bound.
