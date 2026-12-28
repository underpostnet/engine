/**
 * The host profile `lxd-vms-k3s`: the one definition of what a hypervisor, its K3s cluster and its VMs get when their
 * declaration does not say it. `--configure` writes the values to the node document and to `conf.hypervisor.json`. These
 * documents then own them: a change here changes no declared host.
 * @module packages/underpost-cli/src/server/hypervisor/hypervisor-profile.js
 * @namespace HypervisorProfile
 */

/** The profile of a physical host whose LXD VMs are the nodes of a K3s cluster. */
const HYPERVISOR_PROFILE = 'lxd-vms-k3s';

/** The cluster topology of the VMs of a hypervisor. */
const LXD_K3S_TOPOLOGY = 'lxd-k3s';

/** The K3s release of Underpost: the Kubernetes minor of the fleet. An enrollment never takes another one. */
const K3S_VERSION = 'v1.37.4+k3s1';

/** The LXD project of the VMs of a topology, servers and agents, on each hypervisor. MAAS shows these VMs. */
const VM_PROJECT = 'underpost-k3s';

/** The port of the LXD API of a hypervisor. */
const LXD_API_PORT = 8443;

/**
 * @constant HYPERVISOR_DEFAULTS
 * @description
 * - `node`: the role and the capabilities of the host in its node document.
 * - `clusterId`, `cluster`: the cluster of a declaration that names none, and the values of a new cluster. A plan pins
 *   the digest that the image alias has when the authority signs it.
 * - `roles`: the VMs of a new hypervisor, for a cluster with no server and for a cluster to join.
 * - `machines`: the name of the first VM of each role, the next ones take a number, and its resources.
 * - `network`: the range that gives each hypervisor one /24, the first host number of a VM in it, the resolvers of a
 *   VM, whose bridge serves no DNS, the port of the K3s API, and the most internet download traffic of the host with
 *   its VMs in Mbit/s, when `network/downloadLimitMbit` of `conf.baremetal.json` gives no value.
 * - `reserve`: what a hypervisor keeps for itself.
 * - `linkMbit`: the slowest network link of a hypervisor. A slower one is a bad cable, port or USB connection.
 * @memberof HypervisorProfile
 */
const HYPERVISOR_DEFAULTS = Object.freeze({
  node: Object.freeze({ role: 'hypervisor', capabilities: Object.freeze(['lxd-vm-host']) }),
  clusterId: 'production-lxd-k3s',
  cluster: Object.freeze({
    type: LXD_K3S_TOPOLOGY,
    k3sVersion: K3S_VERSION,
    image: 'rockylinux/9',
    podCidr: '10.42.0.0/16',
    serviceCidr: '10.43.0.0/16',
    flannelBackend: 'vxlan',
  }),
  roles: Object.freeze({ bootstrap: Object.freeze(['server']), join: Object.freeze(['agent']) }),
  machines: Object.freeze({
    server: Object.freeze({ name: 'k3s-control', cpus: 2, memoryMiB: 3072, diskGiB: 30 }),
    agent: Object.freeze({ name: 'k3s-worker', cpus: 2, memoryMiB: 3072, diskGiB: 50 }),
  }),
  network: Object.freeze({
    supernet: '10.251.0.0/16',
    firstHost: 10,
    dns: Object.freeze(['1.1.1.1', '8.8.8.8']),
    apiPort: 6443,
    downloadLimitMbit: 20,
  }),
  reserve: Object.freeze({ memoryMiB: 2048, diskGiB: 20 }),
  linkMbit: 100,
});

export { HYPERVISOR_DEFAULTS, HYPERVISOR_PROFILE, K3S_VERSION, LXD_API_PORT, LXD_K3S_TOPOLOGY, VM_PROJECT };
