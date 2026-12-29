/**
 * The MAAS inventory of the fleet: one MAAS machine and one reservation for each physical node of the management
 * network, matched by a verified MAC, with its system id in the node document. A MAAS machine record is inventory,
 * never a commissioning: a live node goes in as `deployed=true`, a node to commission as `commission=false`, so MAAS
 * runs no lifecycle of its own. MAAS gives these statuses only to a new record, so the record of a node that changed
 * its lifecycle is replaced. The record and the reservation of a node to commission are also replaced when its document
 * has a corrected MAC. Nothing here deletes a discovery.
 * @module packages/underpost-cli/src/server/provisioning/maas-inventory.js
 * @namespace MaasInventory
 */

import { cidrContains, managementAddressChoiceOf, reservationOf } from './management-address.js';

/** The MAAS states that hold a machine for an OS install of MAAS. */
const MAAS_INSTALL_STATES = Object.freeze(['Commissioning', 'Deploying', 'Testing', 'Releasing', 'Rescue mode']);

/**
 * The MAAS record of each mode: the option that creates it, the statuses of a record that it replaces, and how it deletes
 * that record. A new install also ends the VM host of the machine: MAAS keeps such a machine without `force`.
 */
const MACHINE_RECORDS = Object.freeze({
  onboard: { option: 'deployed=true', replaces: ['New', 'Ready'], deletion: '' },
  commission: { option: 'commission=false', replaces: ['Deployed'], deletion: ' force=true' },
});

const ARCHITECTURES = Object.freeze({ amd64: 'amd64/generic', arm64: 'arm64/generic' });

const macOf = (value) => `${value ?? ''}`.toLowerCase();

/** Splits `--onboard <node-id>=<architecture>`. */
const onboardingOf = (value) => {
  const [nodeId, architecture, ...rest] = `${value}`.split('=');
  if (!nodeId || !ARCHITECTURES[architecture] || rest.length)
    throw new Error(`[baremetal] --onboard is <node-id>=<${Object.keys(ARCHITECTURES).join('|')}>, not '${value}'`);
  return { nodeId, architecture };
};

/**
 * The node documents with the architecture and the provisioning section that put one live node in the MAAS inventory. A
 * node that has its section keeps it.
 * @param {{nodes: object[], onboarding: {nodeId: string, architecture: string}, controller: string,
 *   inService: Function}} params - `controller`: the MAAS controller; `inService`: true for a node the fleet uses.
 * @returns {object[]}
 * @memberof MaasInventory
 */
const onboardedNodesOf = ({ nodes, onboarding: { nodeId, architecture }, controller, inService }) => {
  const node = nodes.find(({ nodeName }) => nodeName === nodeId);
  const refuse = (reason) => {
    throw new Error(`[baremetal] --onboard ${nodeId}: ${reason}`);
  };
  if (!node?.role) refuse('engine-private/deploy/nodes holds no document of this node');
  if (nodeId === controller) refuse('it is the MAAS controller, which holds no machine record');
  if (node.role === 'hub') refuse('a hub is outside the management network');
  if (!inService(node)) refuse(`it is a node to commission: use baremetal ${nodeId} --maas-reconcile`);
  if (node.architecture && node.architecture !== architecture)
    refuse(`its node document says ${node.architecture}, not ${architecture}`);
  const provisioning = node.provisioning ?? { machine: { macAddresses: [] }, disk: {}, network: {} };
  return nodes.map((entry) => (entry === node ? { ...entry, architecture, provisioning } : entry));
};

/** The MAC addresses of a MAAS machine. */
const machineMacsOf = (machine) =>
  [...new Set([machine.boot_interface?.mac_address, ...(machine.interface_set ?? []).map((i) => i.mac_address)])]
    .filter(Boolean)
    .map(macOf);

/**
 * The MAAS command that makes the record of a machine which MAAS never installs.
 * @param {{name: string, macAddress: string, architecture: string, mode?: 'onboard'|'commission'}} params -
 *   `architecture`: as MAAS names it.
 * @returns {string}
 * @memberof MaasInventory
 */
const machineCreateCommandOf = ({ name, macAddress, architecture, mode = 'onboard' }) =>
  `machines create architecture=${architecture} mac_addresses=${macAddress} hostname=${name} ` +
  `power_type=manual ${MACHINE_RECORDS[mode].option}`;

/**
 * The MAAS commands that give each VM of a hypervisor its `Deployed` record. MAAS commissions a VM that it does not know,
 * so the records come before MAAS reads the VMs. A VM that was made again keeps its record: a record whose MAC is gone
 * makes MAAS delete the VM of that name. A VM that MAAS commissions gets a new record: LXD refuses MAAS the deletion of
 * the VM itself.
 * @param {{vms: Array<{name: string, macAddress: string}>, machines: object[], architecture: string}} params -
 *   `machines`: `machines read`; `architecture`: the one of the hypervisor.
 * @returns {string[]}
 * @memberof MaasInventory
 */
const vmRecordCommandsOf = ({ vms, machines, architecture }) =>
  vms.flatMap(({ name, macAddress }) => {
    const holdsMac = (machine) => machineMacsOf(machine).includes(macOf(macAddress));
    const held = machines.find(holdsMac) ?? machines.find(({ hostname }) => hostname === name);
    const create = machineCreateCommandOf({ name, macAddress, architecture: ARCHITECTURES[architecture] });
    if (!held) return [create];
    if (held.pod && held.status_name !== 'Deployed') return [`machine delete ${held.system_id}`, create];
    if (holdsMac(held)) return [];
    return [`interface update ${held.system_id} ${held.boot_interface.id} mac_address=${macAddress}`];
  });

/**
 * The physical nodes of the management network: each node document with a provisioning section, except the MAAS
 * controller. A live node takes its address from its document, else from the management host of its WireGuard peer.
 * @param {{nodes: object[], topology: object, deployment: object}} params - `nodes`: {@link readNodeConfigs} output.
 * @returns {Array<{nodeId: string, role: string, address: string, addressSource: string, macAddresses: string[],
 *   maasSystemId: string, architecture: string, workflow: string, workflowStatus: string}>}
 * @memberof MaasInventory
 */
const fleetInventoryOf = ({ nodes, topology, deployment }) => {
  const peers = Object.values(topology ?? {}).flatMap((hub) => hub.peers ?? []);
  return nodes
    .filter((node) => node.provisioning && node.role !== 'hub' && node.nodeName !== deployment.maas.controller)
    .map((node) => {
      const declared = node.provisioning.network?.managementAddress ?? '';
      const host = peers.find(({ id }) => id === node.peerId)?.managementHost ?? '';
      const address = declared || (cidrContains(deployment.network.subnet, host) ? host : '');
      return {
        nodeId: node.nodeName,
        role: node.role,
        address,
        addressSource: declared ? 'node-document' : address ? 'wireguard-peer' : '',
        macAddresses: node.provisioning.machine?.macAddresses ?? [],
        maasSystemId: node.provisioning.machine?.maasSystemId ?? '',
        architecture: node.architecture ?? '',
        workflow: node.provisioning.workflow ?? '',
        workflowStatus: node.provisioning.workflowStatus ?? '',
      };
    });
};

/**
 * The MAC of a node, in order: its node document, the operator override, then the one MAC that MAAS or the neighbour
 * table of this host observed at its live address. An override that is not the MAC of the document is a problem: a
 * changed MAC takes no reservation of another one.
 * @param {{entry: object, requested?: string, discoveries: object[],
 *   neighbours?: Array<{address: string, macAddress: string}>}} params - `entry`: {@link fleetInventoryOf}.
 * @returns {{macAddress: string, source: string, problems: string[]}}
 * @memberof MaasInventory
 */
const macChoiceOf = ({ entry, requested = '', discoveries, neighbours = [] }) => {
  const current = entry.macAddresses[0] ?? '';
  const asked = macOf(requested);
  if (asked && current && asked !== current)
    return {
      macAddress: '',
      source: '',
      problems: [`--provisioning-mac ${asked} is not ${current}, the MAC of the node document`],
    };
  if (current) return { macAddress: current, source: 'node-document', problems: [] };
  if (asked) return { macAddress: asked, source: 'operator', problems: [] };
  if (!entry.address)
    return {
      macAddress: '',
      source: '',
      problems: [`${entry.nodeId} has no MAC and no live address: run --maas-reconcile and power the machine on`],
    };
  const byMaas = discoveries.filter(({ ip }) => ip === entry.address).map((d) => macOf(d.mac_address));
  const byHost = neighbours.filter(({ address }) => address === entry.address).map((n) => macOf(n.macAddress));
  const seen = [...new Set([...byMaas, ...byHost])];
  if (seen.length === 1)
    return { macAddress: seen[0], source: byMaas.length ? 'maas-observed' : 'host-neighbour', problems: [] };
  return {
    macAddress: '',
    source: '',
    problems: [
      seen.length
        ? `MAAS and this host observed ${seen.length} MACs at ${entry.address} (${seen.join(', ')}): record the ` +
          'MAC of the node with wireguard --provisioning-mac'
        : `neither MAAS nor the neighbour table of this host holds a MAC at ${entry.address}: the node sent this ` +
          'host no traffic',
    ],
  };
};

/**
 * The discoveries a new machine can be: MACs MAAS observed after `since` that no MAAS machine, reservation or fleet
 * document holds.
 * @param {{discoveries: object[], machines: object[], reserved: object[], fleetMacs: string[], since: number}} params
 *   - `since`: epoch milliseconds.
 * @returns {Array<{macAddress: string, address: string, vendor: string, lastSeen: string}>}
 * @memberof MaasInventory
 */
const newDiscoveriesOf = ({ discoveries, machines, reserved, fleetMacs, since }) => {
  const known = new Set([
    ...machines.flatMap(machineMacsOf),
    ...(reserved ?? []).map(({ mac_address: mac }) => macOf(mac)),
    ...fleetMacs.map(macOf),
  ]);
  const found = new Map();
  for (const discovery of discoveries) {
    const macAddress = macOf(discovery.mac_address);
    if (!macAddress || known.has(macAddress) || !(Date.parse(discovery.last_seen) >= since)) continue;
    found.set(macAddress, {
      macAddress,
      address: discovery.ip ?? '',
      vendor: discovery.mac_organization ?? '',
      lastSeen: discovery.last_seen,
    });
  }
  return [...found.values()];
};

/**
 * The MAAS VM host of a hypervisor, by the address of its LXD API.
 * @param {{hosts: Array<{id: number, name: string, powerAddress: string, project: string}>, address: string}} params
 * @returns {{id: number, name: string, project: string}|null} null when MAAS manages no LXD at that address.
 * @memberof MaasInventory
 */
const vmHostOf = ({ hosts, address }) => {
  const hostOf = (value) => URL.parse(value.includes('://') ? value : `https://${value}`)?.hostname ?? '';
  const found = hosts.find(({ powerAddress }) => hostOf(`${powerAddress}`) === address);
  return found ? { id: found.id, name: found.name, project: found.project } : null;
};

/**
 * Why MAAS does not show the VMs of a hypervisor; empty when it does.
 * @param {{vmHost: {machines: Array<{name: string, status: string}>}|null, vms: string[]}} params - `vms`: the names of
 *   the live VMs.
 * @returns {string}
 * @memberof MaasInventory
 */
const vmHostProblem = ({ vmHost, vms }) => {
  const shown = (vmHost?.machines ?? []).filter(({ status }) => status === 'Deployed').map(({ name }) => name);
  const absent = vms.filter((name) => !shown.includes(name));
  return absent.length
    ? `MAAS does not show ${absent.join(', ')} as Deployed: --topology-reconcile --apply registers the VMs`
    : '';
};

/** Whether an image of MAAS gives it an architecture. A boot loader of the architecture gives none. */
const imageGives = ({ name, architecture, subarches }, wanted) => {
  const [arch, subarch] = `${architecture}`.split('/');
  return (
    `${name}`.startsWith('ubuntu/') &&
    [subarch, ...`${subarches ?? ''}`.split(',')].some((value) => `${arch}/${value.trim()}` === wanted)
  );
};

/**
 * Whether MAAS holds an architecture, from its images that give it. MAAS refuses a machine of an architecture for which
 * it holds no complete image, also a machine that it never installs.
 * @param {object[]} images - `boot-resource read` of each image of {@link imageGives}.
 * @returns {{held: boolean, progress: number}} `progress`: the percentage of the import that is the nearest to its end.
 * @memberof MaasInventory
 */
const imageStateOf = (images) => {
  const sets = images.flatMap(({ sets: versions }) => Object.values(versions ?? {}));
  return {
    held: sets.some(({ complete }) => complete === true),
    progress: Math.floor(Math.max(0, ...sets.map(({ progress }) => Number(progress) || 0))),
  };
};

/**
 * The MAAS commands that import the image of an architecture. MAAS permits one selection for each release, so the
 * architecture goes into a selection that exists. An import that runs with the right selection is not started again.
 * @param {{architecture: string, sources: Array<{id: number, selections: object[]}>, importing: boolean}} params
 * @returns {{problems: string[], commands: string[]}}
 * @memberof MaasInventory
 */
const imagePlanOf = ({ architecture, sources, importing }) => {
  const [arch] = architecture.split('/');
  const selections = sources.flatMap(({ id: source, selections: held }) =>
    held.filter(({ os }) => os === 'ubuntu').map((selection) => ({ ...selection, source })),
  );
  if (!selections.length)
    return { problems: [`MAAS selects no Ubuntu image, so it can hold no ${architecture} machine`], commands: [] };
  if (selections.some(({ arches }) => arches.includes(arch) || arches.includes('*')))
    return { problems: [], commands: importing ? [] : ['boot-resources import'] };
  const [{ source, id, arches }] = selections;
  const values = [...arches, arch].map((value) => `arches=${value}`).join(' ');
  return {
    problems: [],
    commands: [`boot-source-selection update ${source} ${id} ${values}`, 'boot-resources import'],
  };
};

/**
 * The inventory plan of one node: its MAC, its MAAS machine and its reservation, each `unchanged` or with the one
 * MAAS command that makes it, and the node document fields it ends with. Any problem leaves no command.
 * @param {{entry: object, mode: 'onboard'|'commission', facts: object, machines: object[], deployment: object,
 *   profiles: Record<string, object>, fleet: object[], requestedMac?: string, requestedAddress?: string,
 *   neighbours?: object[]}} params - `onboard`: a live node; `commission`: a node to commission. `facts`:
 *   {@link maasAddressFacts}; `neighbours`: the neighbour table of this host.
 * @returns {object}
 * @memberof MaasInventory
 */
const inventoryPlanOf = ({
  entry,
  mode,
  facts,
  machines,
  deployment,
  profiles,
  fleet,
  requestedMac = '',
  requestedAddress = '',
  neighbours = [],
}) => {
  const problems = [];
  const mac = macChoiceOf({ entry, requested: requestedMac, discoveries: facts.discoveries, neighbours });
  problems.push(...mac.problems);
  const profiled = profiles[entry.workflow]?.architecture ?? '';
  if (profiled && entry.architecture && profiled !== entry.architecture)
    problems.push(`${entry.nodeId} is ${entry.architecture}, its workflow profile ${entry.workflow} is ${profiled}`);
  const architecture = ARCHITECTURES[profiled || entry.architecture];
  if (!architecture)
    problems.push(`${entry.nodeId} names no architecture: its node document or its workflow profile gives it`);
  if (entry.nodeId.includes('.'))
    problems.push(
      `${entry.nodeId} is no MAAS hostname: MAAS reads the part after a dot as a domain. Rename the node first`,
    );
  if (problems.length) return { nodeId: entry.nodeId, mode, problems, commands: [] };
  const { macAddress } = mac;
  const matches = machines.filter((machine) => machineMacsOf(machine).includes(macAddress));
  const named = machines.filter((machine) => machine.hostname === entry.nodeId);
  const machine = { action: 'unchanged', systemId: '', status: '', architecture };
  if (matches.length > 1) problems.push(`${matches.length} MAAS machines hold ${macAddress}`);
  else if (matches.length === 1) {
    const [found] = matches;
    Object.assign(machine, { systemId: found.system_id, status: found.status_name });
    if (found.hostname !== entry.nodeId && found.system_id !== entry.maasSystemId)
      problems.push(`MAAS machine ${found.system_id} with ${macAddress} is '${found.hostname}', not ${entry.nodeId}`);
    else if (MACHINE_RECORDS[mode].replaces.includes(found.status_name)) machine.action = 'replace';
    else if (mode === 'onboard' ? found.status_name !== 'Deployed' : MAAS_INSTALL_STATES.includes(found.status_name))
      problems.push(`MAAS holds machine ${found.system_id} for its own lifecycle (${found.status_name})`);
    else if (found.hostname !== entry.nodeId) Object.assign(machine, { action: 'rename', hostname: found.hostname });
  } else if (
    mode === 'commission' &&
    named.length === 1 &&
    named[0].system_id === entry.maasSystemId &&
    !MAAS_INSTALL_STATES.includes(named[0].status_name)
  )
    Object.assign(machine, { action: 'replace', systemId: named[0].system_id, status: named[0].status_name });
  else if (named.length)
    problems.push(`MAAS machine '${entry.nodeId}' (${named[0].system_id}) has no MAC ${macAddress}`);
  else machine.action = 'create';
  // A document can name a replaced record: only a record that MAAS still holds is a conflict.
  if (machine.systemId !== entry.maasSystemId && machines.some(({ system_id: id }) => id === entry.maasSystemId))
    problems.push(`the node document names MAAS machine ${entry.maasSystemId}, which has no MAC ${macAddress}`);
  const others = fleet.filter((other) => other.nodeId !== entry.nodeId);
  const address = managementAddressChoiceOf({
    facts,
    network: deployment.network,
    current: mode === 'onboard' ? entry.address : entry.addressSource === 'node-document' ? entry.address : '',
    requested: requestedAddress,
    macAddress,
    fleet: others,
  });
  problems.push(...address.problems);
  const reservation = address.address
    ? reservationOf({
        facts,
        network: deployment.network,
        nodeId: entry.nodeId,
        macAddress,
        address: address.address,
        systemId: machine.systemId,
        fleet: others,
        live: mode === 'onboard',
      })
    : { problems: [], reservation: null, reserve: null, superseded: null };
  problems.push(...reservation.problems);
  if (problems.length) return { nodeId: entry.nodeId, mode, problems, commands: [] };
  const commands = [];
  if (machine.action === 'rename') commands.push(`machine update ${machine.systemId} hostname=${entry.nodeId}`);
  if (machine.action === 'replace')
    commands.push(`machine delete ${machine.systemId}${MACHINE_RECORDS[mode].deletion}`);
  if (['create', 'replace'].includes(machine.action))
    commands.push(machineCreateCommandOf({ name: entry.nodeId, macAddress, architecture, mode }));
  if (reservation.superseded) commands.push(`reserved-ip delete ${reservation.superseded.id}`);
  if (reservation.reserve) {
    const { ip, subnet, comment } = reservation.reserve;
    commands.push(`reserved-ips create ip=${ip} mac_address=${macAddress} subnet=${Number(subnet)} comment=${comment}`);
  }
  return {
    nodeId: entry.nodeId,
    mode,
    problems: [],
    macAddress,
    macSource: mac.source,
    address: address.address,
    addressSource: address.source === 'node-document' ? entry.addressSource : address.source,
    machine,
    reservation: reservation.reservation
      ? { action: 'unchanged', ...reservation.reservation }
      : { action: reservation.superseded ? 'replace' : 'create' },
    commands,
  };
};

/**
 * The MAAS class of each node document: the rack controller, a deployed node, a node to commission, a node on the
 * management network that is not inventoried yet, or an external node that MAAS never holds. Each class names what
 * makes its MAAS record, so no node is a silent gap.
 * @param {{nodes: object[], topology: object, deployment: object, inService: Function}} params - `inService`: true
 *   for a node the fleet uses.
 * @returns {Array<{nodeId: string, role: string, class: string, address: string, lifecycle: string,
 *   maasSystemId: string, reason: string}>}
 * @memberof MaasInventory
 */
const fleetClassesOf = ({ nodes, topology, deployment, inService }) => {
  const peers = Object.values(topology ?? {}).flatMap((hub) => hub.peers ?? []);
  const { subnet } = deployment.network;
  return nodes.map((node) => {
    const host =
      node.role === 'hub' ? node.hubHost : (peers.find(({ id }) => id === node.peerId)?.managementHost ?? '');
    const address = node.provisioning?.network?.managementAddress || host || '';
    const entry = {
      nodeId: node.nodeName,
      role: node.role,
      address,
      lifecycle: inService(node) ? 'in-service' : 'commissioning',
      maasSystemId: node.provisioning?.machine?.maasSystemId ?? '',
    };
    if (node.nodeName === deployment.maas.controller)
      return { ...entry, class: 'rack-controller', reason: 'the MAAS region and rack controller: no machine record' };
    if (node.role === 'hub' || !cidrContains(subnet, address))
      return {
        ...entry,
        class: 'external',
        reason: `outside ${subnet}: MAAS holds no machine, no reservation and no commissioning for it`,
      };
    if (!node.provisioning)
      return {
        ...entry,
        class: 'not-inventoried',
        reason:
          `no provisioning section: baremetal --network-normalize --onboard ${node.nodeName}=<amd64|arm64> --apply ` +
          'writes it and imports the node with deployed=true',
      };
    return inService(node)
      ? {
          ...entry,
          class: 'deployed',
          reason: 'a live node: baremetal --network-normalize --apply imports it with deployed=true',
        }
      : {
          ...entry,
          class: 'commissioning',
          reason: `a node to commission: baremetal ${node.nodeName} --maas-reconcile records it with commission=false`,
        };
  });
};

/** What MAAS holds for a node of each class. */
const MAAS_RECORDS = Object.freeze({
  'rack-controller': 'rack controller',
  deployed: 'machine, deployed=true',
  commissioning: 'machine, commission=false',
  'not-inventoried': 'none',
  external: 'none',
});

/**
 * The inventory result of each node of {@link fleetClassesOf}: `converged`, `pending` with the changes its command
 * makes, `reconciled` after an apply, `excluded`, `blocked`, `failed` or `not-reachable`. Each node has one result.
 * @param {{classes: object[], plans: object[], maas: object, rack: object|null, applied?: object[]}} params -
 *   `plans`: the {@link inventoryPlanOf} plans by node; `maas`: the MAAS facts; `rack`: the rack controller of the
 *   MAAS controller; `applied`: the change results of an apply.
 * @returns {object[]}
 * @memberof MaasInventory
 */
const fleetResultsOf = ({ classes, plans, maas, rack, applied = [] }) =>
  classes.map((entry) => {
    const shown = { ...entry, maasRecord: MAAS_RECORDS[entry.class] };
    if (entry.class === 'external') return { ...shown, result: 'excluded' };
    if (entry.class === 'not-inventoried') return { ...shown, result: 'blocked' };
    if (!maas.ready) return { ...shown, result: 'not-reachable', reason: `MAAS answers no API: ${maas.error}` };
    if (entry.class === 'rack-controller') {
      const copy = maas.machines.find(({ hostname }) => hostname === entry.nodeId);
      if (copy)
        return { ...shown, result: 'blocked', reason: `machine ${copy.system_id} repeats the controller in MAAS` };
      return rack?.linked
        ? { ...shown, maasSystemId: rack.systemId, result: 'converged' }
        : { ...shown, result: 'blocked', reason: 'MAAS has no rack controller of this host on the subnet' };
    }
    const plan = plans.find(({ nodeId }) => nodeId === entry.nodeId);
    if (!plan) return { ...shown, result: 'blocked', reason: 'the node has no management address to inventory' };
    if (plan.problems.length) return { ...shown, result: 'blocked', reason: plan.problems.join('; ') };
    const results = applied.filter(({ scope }) => scope === `inventory:${entry.nodeId}`);
    const planned = {
      ...shown,
      address: plan.address,
      macAddress: plan.macAddress,
      maasSystemId: plan.machine.systemId || entry.maasSystemId,
      machineAction: plan.machine.action,
      reservationAction: plan.reservation.action,
    };
    if (results.some(({ result }) => result === 'failed')) return { ...planned, result: 'failed' };
    if (plan.commands.length) return { ...planned, result: 'pending' };
    return { ...planned, result: results.length ? 'reconciled' : 'converged' };
  });

export {
  MAAS_INSTALL_STATES,
  fleetClassesOf,
  fleetInventoryOf,
  fleetResultsOf,
  imageGives,
  imagePlanOf,
  imageStateOf,
  inventoryPlanOf,
  machineMacsOf,
  macChoiceOf,
  newDiscoveriesOf,
  onboardedNodesOf,
  onboardingOf,
  vmHostOf,
  vmHostProblem,
  vmRecordCommandsOf,
};
