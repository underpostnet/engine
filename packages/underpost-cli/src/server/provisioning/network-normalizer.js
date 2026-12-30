/**
 * The normalizer of the management network: it compares the facts of the MAAS controller host and of MAAS with the
 * network policy of `conf.baremetal.json` and plans the MAAS commands that converge them. It plans no host or router
 * change: the `lan-gateway` egress gives the nodes the LAN gateway, so the controller forwards and translates nothing.
 * With the DHCP authority `external`, the LAN router is the one DHCP server and MAAS keeps DHCP off. A blocker of
 * scope `all` stops every change, one of scope `dhcp` stops the DHCP change only, and one of scope `inventory` stops
 * the changes of its node only.
 * @module packages/underpost-cli/src/server/provisioning/network-normalizer.js
 * @namespace NetworkNormalizer
 */

import { cidrContains, rangeContains } from './management-address.js';

/** The gates the normalizer reports, in order. */
const NETWORK_GATES = Object.freeze({
  G1: 'MAAS readiness',
  G2: 'network inventory',
  G3: 'DHCP authority',
  G4: 'address policy',
  G5: 'machine inventory',
  G6: 'gateway and egress',
});

const subnetIdOf = (value) => Number(value && typeof value === 'object' ? value.id : value);
const sameList = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

/**
 * The rack controller of the MAAS controller node, and whether one of its interfaces links the management subnet.
 * @param {{rackControllers: object[], controllerId: string, hostAddress: string, cidr: string}} params
 * @returns {{systemId: string, hostname: string, linked: boolean}|null}
 * @memberof NetworkNormalizer
 */
const rackControllerOf = ({ rackControllers, controllerId, hostAddress, cidr }) => {
  const rack = rackControllers.find(
    (candidate) =>
      candidate.hostname === controllerId ||
      `${candidate.hostname}`.split('.')[0] === controllerId ||
      (candidate.ip_addresses ?? []).includes(hostAddress),
  );
  if (!rack) return null;
  const linked = (rack.interface_set ?? []).some((iface) =>
    (iface.links ?? []).some((link) => link.subnet?.cidr === cidr),
  );
  return { systemId: rack.system_id, hostname: rack.hostname, linked };
};

/**
 * The plan of the management network: the observed state, each gate, the blockers and the MAAS changes in order.
 * @param {{network: object, controllerId: string, host: object, maas: object, inventory?: object[]}} params -
 *   `host`: `{addresses: [{ifname, address, prefix, dynamic}], routes: [{dst, gateway, dev}], dhcpServer,
 *   ipForward, masquerade}`; `maas`: `{ready, error, version, subnets, ranges, rackControllers, reserved,
 *   discoveries}`; `inventory`: the {@link inventoryPlanOf} plans of the live fleet nodes.
 * @returns {{observed: object, gates: object[], blockers: object[], warnings: string[], changes: object[]}}
 * @memberof NetworkNormalizer
 */
const networkPlanOf = ({ network, controllerId, host, maas, inventory = [] }) => {
  const blockers = [];
  const warnings = [];
  const changes = [];
  const block = (gate, scope, problem) => blockers.push({ gate, scope, problem });
  const observed = {
    host: {
      addresses: host.addresses.filter(({ address }) => cidrContains(network.subnet, address)),
      defaultRoutes: host.routes.filter(({ dst }) => dst === 'default'),
      dhcpServer: host.dhcpServer || '',
      ipForward: host.ipForward,
      masquerade: host.masquerade,
    },
    maas: { ready: maas.ready, version: maas.version ?? '' },
  };
  if (!maas.ready) {
    block(
      'G1',
      'all',
      `MAAS answers no API through its admin profile (${maas.error || 'no answer'}): run ` +
        'node bin baremetal --control-server-install, which runs maas init and makes the admin profile',
    );
    return { observed, gates: gatesOf(blockers), blockers, warnings, changes };
  }
  const [hostAddress, ...extra] = observed.host.addresses;
  if (!hostAddress) block('G2', 'all', `this host has no IPv4 address in ${network.subnet}`);
  if (extra.length) block('G2', 'all', `this host has ${extra.length + 1} IPv4 addresses in ${network.subnet}`);
  const subnets = maas.subnets.filter(({ cidr }) => cidr === network.subnet);
  if (subnets.length !== 1) block('G2', 'all', `MAAS manages ${subnets.length} subnets ${network.subnet}, not one`);
  const subnet = subnets[0];
  const vlan = subnet?.vlan ?? {};
  const maasDhcp = network.dhcpAuthority === 'maas';
  const rack = hostAddress
    ? rackControllerOf({
        rackControllers: maas.rackControllers,
        controllerId,
        hostAddress: hostAddress.address,
        cidr: network.subnet,
      })
    : null;
  const unlinked = !rack
    ? `MAAS has no rack controller ${controllerId}`
    : !rack.linked
      ? `rack controller ${rack.hostname} has no interface on ${network.subnet}`
      : '';
  if (unlinked && maasDhcp) block('G2', 'dhcp', `${unlinked}: it cannot serve DHCP`);
  else if (unlinked) warnings.push(`${unlinked}: MAAS observes no new MAC on the subnet`);
  observed.maas.subnet = subnet
    ? {
        id: subnet.id,
        cidr: subnet.cidr,
        gateway: subnet.gateway_ip ?? '',
        dnsServers: subnet.dns_servers ?? [],
        allowDns: subnet.allow_dns,
        vlan: {
          fabricId: vlan.fabric_id,
          vid: vlan.vid,
          dhcpOn: vlan.dhcp_on === true,
          primaryRack: vlan.primary_rack,
          externalDhcp: vlan.external_dhcp ?? '',
        },
      }
    : null;
  observed.maas.rackController = rack;
  if (vlan.external_dhcp && maasDhcp)
    block(
      'G3',
      'dhcp',
      `MAAS observed another DHCP server (${vlan.external_dhcp}) on VLAN ${vlan.vid}: MAAS DHCP stays off while ` +
        'it answers. Flow A needs no DHCP; the firmware boot of Flow B needs a broadcast domain where MAAS is the ' +
        'only DHCP server. dhcpAuthority external describes a LAN whose router is its DHCP server. The normalizer ' +
        'changes no router',
    );
  if (!maasDhcp && host.dhcpServer && !vlan.external_dhcp)
    warnings.push(
      `MAAS shows no DHCP on VLAN ${vlan.vid}: it has not detected ${host.dhcpServer}, the DHCP server that leases ` +
        'this host its address. That server stays the DHCP authority, and MAAS DHCP stays off',
    );
  if (host.dhcpServer && maasDhcp)
    block(
      'G3',
      'dhcp',
      `the DHCP server ${host.dhcpServer} leases this host its address: MAAS DHCP stays off while another DHCP ` +
        'server answers on the LAN',
    );
  if (hostAddress?.dynamic && maasDhcp)
    block(
      'G3',
      'dhcp',
      `this host holds ${hostAddress.address} from DHCP: the MAAS controller needs a static address before it serves ` +
        'DHCP (node bin ip --static-ipv4)',
    );
  if (!subnet) return { observed, gates: gatesOf(blockers), blockers, warnings, changes };
  const ranges = maas.ranges.filter((range) => subnetIdOf(range.subnet) === Number(subnet.id));
  const dynamic = ranges.filter(({ type }) => type === 'dynamic');
  observed.maas.ranges = ranges.map(({ id, type, start_ip: start, end_ip: end }) => ({ id, type, start, end }));
  const wanted = network.dynamicRange;
  const overlaps = ({ start_ip: start, end_ip: end }, range) =>
    rangeContains(range, start) || rangeContains(range, end) || rangeContains({ start, end }, range.start);
  if (!maasDhcp) {
    for (const range of dynamic.filter((candidate) => overlaps(candidate, network.reservations)))
      block(
        'G4',
        'all',
        `MAAS has the dynamic range ${range.start_ip}-${range.end_ip} in the reservation pool: the DHCP authority is ` +
          'external, so remove that range in MAAS',
      );
  } else if (dynamic.length > 1) block('G4', 'all', `${network.subnet} has ${dynamic.length} dynamic ranges, not one`);
  else if (!dynamic.length)
    changes.push({
      gate: 'G4',
      scope: 'network',
      change: `create the dynamic range ${wanted.start}-${wanted.end}`,
      command: `ipranges create type=dynamic start_ip=${wanted.start} end_ip=${wanted.end} subnet=${subnet.id} comment=underpost`,
    });
  else if (dynamic[0].start_ip !== wanted.start || dynamic[0].end_ip !== wanted.end)
    changes.push({
      gate: 'G4',
      scope: 'network',
      change: `move the dynamic range ${dynamic[0].start_ip}-${dynamic[0].end_ip} to ${wanted.start}-${wanted.end}`,
      command: `iprange update ${dynamic[0].id} start_ip=${wanted.start} end_ip=${wanted.end}`,
    });
  for (const range of ranges.filter(({ type }) => type === 'reserved'))
    if ((wanted && overlaps(range, wanted)) || overlaps(range, network.reservations))
      block('G4', 'all', `the reserved range ${range.start_ip}-${range.end_ip} overlaps the address plan`);
  for (const { ip, mac_address: mac } of maas.reserved ?? [])
    if (wanted && rangeContains(wanted, ip))
      block('G4', 'all', `MAAS reserves ${ip} for ${mac} inside the dynamic range`);
  for (const plan of inventory)
    if (wanted && plan.address && rangeContains(wanted, plan.address))
      block('G4', 'all', `${plan.address} of ${plan.nodeId} is inside the dynamic range ${wanted.start}-${wanted.end}`);
  if (!maasDhcp)
    for (const { nodeId, address } of inventory)
      if (address && !rangeContains(network.reservations, address))
        warnings.push(
          `${nodeId} keeps its live address ${address}, outside the reservation pool: exclude ${address} from the ` +
            'DHCP pool of the router',
        );
  const fleetMacs = new Set(inventory.map(({ macAddress }) => macAddress).filter(Boolean));
  for (const { ip, mac_address: mac } of maas.discoveries ?? [])
    if (rangeContains(network.reservations, ip) && !fleetMacs.has(`${mac}`.toLowerCase()))
      warnings.push(
        `${mac} uses ${ip} of the reservation pool and is no fleet node: keep the pool out of other DHCP pools`,
      );
  if ((subnet.gateway_ip ?? '') !== network.gateway)
    changes.push({
      gate: 'G4',
      scope: 'network',
      change: `set the gateway of ${subnet.cidr} to ${network.gateway}`,
      command: `subnet update ${subnet.id} gateway_ip=${network.gateway}`,
    });
  if (!sameList(subnet.dns_servers ?? [], network.dnsServers) || subnet.allow_dns !== false)
    changes.push({
      gate: 'G4',
      scope: 'network',
      change: `give the nodes the DNS servers ${network.dnsServers.join(', ')}, not the MAAS controller`,
      command: `subnet update ${subnet.id} dns_servers=${network.dnsServers.join(',')} allow_dns=false`,
    });
  for (const plan of inventory) {
    for (const problem of plan.problems) block('G5', `inventory:${plan.nodeId}`, problem);
    for (const command of plan.commands)
      changes.push({ gate: 'G5', scope: `inventory:${plan.nodeId}`, change: `${plan.nodeId}: ${command}`, command });
  }
  const egress = observed.host.defaultRoutes.filter(
    ({ gateway, dev }) => gateway === network.gateway && (!hostAddress || dev === hostAddress.ifname),
  );
  // A controller on an isolated segment keeps its default route on the LAN: it cannot prove the gateway of the segment.
  if (!egress.length && network.isolation === 'isolated')
    warnings.push(
      `${network.gateway} is no default gateway of this host: check that it routes ${network.subnet} to the NFS ` +
        'target, the cluster and the hub',
    );
  else if (!egress.length)
    block(
      'G6',
      'all',
      `${network.gateway} is no default gateway of this host on ${hostAddress?.ifname ?? 'its management interface'}: ` +
        'the nodes would get a gateway that gives no egress',
    );
  if (!maasDhcp && vlan.dhcp_on === true)
    changes.push({
      gate: 'G3',
      scope: 'dhcp',
      change: `turn off MAAS DHCP on VLAN ${vlan.vid}: the DHCP authority of ${network.subnet} is external`,
      command: `vlan update ${vlan.fabric_id} ${vlan.vid} dhcp_on=false`,
    });
  if (maasDhcp && (vlan.dhcp_on !== true || (rack && vlan.primary_rack !== rack.systemId)))
    changes.push({
      gate: 'G3',
      scope: 'dhcp',
      change: `turn on MAAS DHCP on VLAN ${vlan.vid} with primary rack ${rack?.systemId ?? '?'}`,
      command: rack ? `vlan update ${vlan.fabric_id} ${vlan.vid} dhcp_on=true primary_rack=${rack.systemId}` : '',
    });
  return { observed, gates: gatesOf(blockers), blockers, warnings, changes };
};

/**
 * Whether a plan is converged: no blocker stands and no change remains.
 * @param {{blockers: object[], changes: object[]}} plan
 * @returns {boolean}
 * @memberof NetworkNormalizer
 */
const convergedOf = ({ blockers, changes }) => !blockers.length && !changes.length;

/** The result of each gate: open unless a blocker names it. */
const gatesOf = (blockers) =>
  Object.entries(NETWORK_GATES).map(([gate, name]) => ({
    gate,
    name,
    ok: !blockers.some((blocker) => blocker.gate === gate),
  }));

/**
 * The changes of a plan that may run now: none when a blocker of scope `all` stands, else each change whose scope
 * no blocker stops.
 * @param {{blockers: object[], changes: object[]}} plan
 * @returns {object[]}
 * @memberof NetworkNormalizer
 */
const applicableChangesOf = ({ blockers, changes }) => {
  if (blockers.some(({ scope }) => scope === 'all')) return [];
  const stopped = new Set(blockers.map(({ scope }) => scope));
  return changes.filter(({ scope, command }) => command && !stopped.has(scope));
};

export { NETWORK_GATES, applicableChangesOf, convergedOf, networkPlanOf, rackControllerOf };
