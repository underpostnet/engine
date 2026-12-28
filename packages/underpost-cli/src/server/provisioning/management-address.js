/**
 * The management address of a bare-metal node: one MAAS reservation (MAAS 3.6 or later) binds one verified MAC to
 * one address of the reservation pool of the management network, outside its dynamic range. MAAS is the one IPAM
 * source: Underpost takes the first address of the pool that MAAS shows free and no fleet document holds, and never
 * changes a valid reservation. The reservation of a node to commission follows the MAC of its document. The node
 * configures the address statically, so its operation does not depend on the DHCP of the controller. The checks read MAAS
 * through `maas`, a function of one MAAS CLI command that answers JSON.
 * @module packages/underpost-cli/src/server/provisioning/management-address.js
 * @namespace ManagementAddress
 */

/** The first MAAS release with IP/MAC reservations. */
const RESERVATION_VERSION = Object.freeze([3, 6]);

const IPV4 = /^((25[0-5]|2[0-4][0-9]|1?[0-9]{1,2})\.){3}(25[0-5]|2[0-4][0-9]|1?[0-9]{1,2})$/;

const numberOf = (address) => address.split('.').reduce((sum, octet) => sum * 256 + Number(octet), 0);
const addressOf = (number) => [24, 16, 8, 0].map((shift) => Math.floor(number / 2 ** shift) % 256).join('.');

/** The network, broadcast and prefix of an IPv4 CIDR, or null. */
const cidrOf = (cidr) => {
  const [base, bits] = `${cidr}`.split('/');
  const prefix = Number(bits);
  if (!IPV4.test(`${base}`) || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
  const size = 2 ** (32 - prefix);
  const network = Math.floor(numberOf(base) / size) * size;
  return { prefix, network, broadcast: network + size - 1, aligned: network === numberOf(base) };
};

/** Whether an IPv4 address is in an IPv4 CIDR. */
const cidrContains = (cidr, address) => {
  const block = cidrOf(cidr);
  if (!block || !IPV4.test(`${address}`)) return false;
  return numberOf(address) >= block.network && numberOf(address) <= block.broadcast;
};

/** Whether two IPv4 CIDRs share an address. */
const cidrsOverlap = (a, b) => {
  const [first, second] = [cidrOf(a), cidrOf(b)];
  return Boolean(first && second && first.network <= second.broadcast && second.network <= first.broadcast);
};

/** The address of a host number in an IPv4 CIDR. */
const hostAddressOf = (cidr, host) => addressOf(cidrOf(cidr).network + host);

/** The dotted netmask of a prefix length. */
const netmaskOf = (prefix) => addressOf(prefix === 0 ? 0 : (2 ** 32 - 2 ** (32 - prefix)) >>> 0);

/** Whether an address is in an inclusive `{start, end}` range. */
const rangeContains = ({ start, end }, address) =>
  IPV4.test(`${start}`) &&
  IPV4.test(`${end}`) &&
  IPV4.test(`${address}`) &&
  numberOf(start) <= numberOf(address) &&
  numberOf(address) <= numberOf(end);

const rangesOverlap = (a, b) => numberOf(a.start) <= numberOf(b.end) && numberOf(b.start) <= numberOf(a.end);

const atLeast = (version, [major, minor]) => {
  const [have = 0, next = 0] = `${version}`.split('.').map(Number);
  return have > major || (have === major && next >= minor);
};

const subnetIdOf = (value) => Number(value && typeof value === 'object' ? value.id : value);
const macOf = (value) => `${value ?? ''}`.toLowerCase();

/**
 * Why the management network of a deployment is no valid address plan; empty when it is: the gateway, the DNS
 * servers and each range are in the subnet, the ranges are disjoint and hold neither the gateway, the network nor
 * the broadcast address.
 * @param {{subnet: string, gateway: string, dnsServers: string[], reservations: object, dynamicRange?: object}} network
 * @returns {string[]}
 * @memberof ManagementAddress
 */
const addressPlanProblems = ({ subnet, gateway, reservations, dynamicRange }) => {
  const block = cidrOf(subnet);
  if (!block?.aligned) return [`network.subnet ${subnet} is no IPv4 network address with its prefix`];
  const problems = [];
  if (!cidrContains(subnet, gateway)) problems.push(`network.gateway ${gateway} is not in ${subnet}`);
  for (const [name, range] of Object.entries({ reservations, ...(dynamicRange ? { dynamicRange } : {}) })) {
    if (!(cidrContains(subnet, range.start) && cidrContains(subnet, range.end)))
      problems.push(`network.${name} ${range.start}-${range.end} is not in ${subnet}`);
    else if (numberOf(range.start) > numberOf(range.end))
      problems.push(`network.${name} starts after it ends: ${range.start}-${range.end}`);
    else if (numberOf(range.start) === block.network || numberOf(range.end) === block.broadcast)
      problems.push(`network.${name} holds the network or the broadcast address of ${subnet}`);
    if (rangeContains(range, gateway)) problems.push(`network.${name} holds the gateway ${gateway}`);
  }
  if (!problems.length && dynamicRange && rangesOverlap(reservations, dynamicRange))
    problems.push(
      'network.reservations overlaps network.dynamicRange: MAAS reserves no address inside a dynamic range',
    );
  return problems;
};

/**
 * The static IPv4 configuration of a node from its reserved address and the management network.
 * @param {{address: string, network: {subnet: string, gateway: string, dnsServers: string[]}}} params
 * @returns {{address: string, prefix: number, netmask: string, gateway: string, dnsServers: string[]}}
 * @memberof ManagementAddress
 */
const staticAddressOf = ({ address, network }) => {
  const prefix = cidrOf(network.subnet)?.prefix ?? 0;
  return {
    address,
    prefix,
    netmask: netmaskOf(prefix),
    gateway: network.gateway,
    dnsServers: [...network.dnsServers],
  };
};

/**
 * Reads the MAAS facts of the management subnet through the MAAS CLI: the version, the subnet with its VLAN, its IP
 * ranges, the reservations, the IP addresses MAAS holds, the free ranges and the discoveries.
 * @param {{maas: (command: string) => any, cidr: string}} params
 * @returns {object}
 * @memberof ManagementAddress
 */
const maasAddressFacts = ({ maas, cidr }) => {
  const subnets = (maas('subnets read') ?? []).filter((subnet) => subnet.cidr === cidr);
  let reserved = null;
  try {
    reserved = maas('reserved-ips read') ?? [];
  } catch {
    reserved = null;
  }
  const [subnet] = subnets;
  const id = Number(subnet?.id);
  return {
    version: maas('version read')?.version ?? '',
    subnets,
    ranges:
      subnets.length === 1 ? (maas('ipranges read') ?? []).filter((range) => subnetIdOf(range.subnet) === id) : [],
    reserved,
    used: subnets.length === 1 ? (maas(`subnet ip-addresses ${id} with_username=false`) ?? []) : [],
    free: subnets.length === 1 ? (maas(`subnet unreserved-ip-ranges ${id}`) ?? []) : [],
    discoveries: maas('discoveries read') ?? [],
  };
};

/**
 * Whether MAAS shows an address as held by the machine of a MAC: by the MAAS machine of the node, or by a discovery
 * of the MAC at the address.
 */
const heldBy = ({ entry, macAddress, systemId, discoveries }) =>
  (systemId && entry.node_summary?.system_id === systemId) ||
  discoveries.some(({ ip, mac_address: mac }) => ip === entry.ip && macOf(mac) === macAddress);

/**
 * Why an address cannot be the management address of a node, and its reservation: the one that exists, or the one to
 * make. It refuses a second subnet of the CIDR, a MAAS without reservations, an address outside the pool or inside
 * a dynamic range, an address another MAC or another fleet node holds, an address where MAAS observed another machine,
 * and a second reservation of the MAC. The pool is for new addresses: a live node keeps the address it has on the
 * subnet. A reservation that this CLI made for a node to commission, with a MAC it no longer has, is superseded.
 * @param {{facts: object, network: object, nodeId: string, macAddress: string, address: string, systemId?: string,
 *   fleet?: Array<{nodeId: string, address: string, macAddresses?: string[]}>, live?: boolean}} params - `network`:
 *   the management network of the deployment; `fleet`: the management addresses and MACs of the other fleet nodes;
 *   `live`: the node is in service at the address.
 * @returns {{problems: string[], subnet: object|null, reservation: object|null, reserve: object|null,
 *   superseded: {id: number}|null}}
 * @memberof ManagementAddress
 */
const reservationOf = ({ facts, network, nodeId, macAddress, address, systemId = '', fleet = [], live = false }) => {
  const problems = [];
  const none = (list) => ({ problems: list, subnet: null, reservation: null, reserve: null, superseded: null });
  if (facts.subnets.length !== 1)
    return none([`MAAS manages ${facts.subnets.length} subnets ${network.subnet}, not one`]);
  if (facts.reserved === null || !atLeast(facts.version, RESERVATION_VERSION))
    return none([`MAAS ${facts.version || '(unknown)'} has no IP/MAC reservation: it needs MAAS 3.6 or later`]);
  const [subnet] = facts.subnets;
  if (live && !cidrContains(subnet.cidr, address)) problems.push(`${address} is not on ${subnet.cidr}`);
  if (!live && !rangeContains(network.reservations, address))
    problems.push(
      `${address} is not in the reservation pool ${network.reservations.start}-${network.reservations.end}`,
    );
  for (const range of facts.ranges.filter(({ type }) => type === 'dynamic'))
    if (rangeContains({ start: range.start_ip, end: range.end_ip }, address))
      problems.push(`${address} is inside the dynamic range ${range.start_ip}-${range.end_ip} of MAAS`);
  if (address === subnet.gateway_ip) problems.push(`${address} is the gateway of ${subnet.cidr}`);
  for (const other of fleet.filter((entry) => entry.nodeId !== nodeId)) {
    if (other.address === address) problems.push(`${address} is the management address of ${other.nodeId}`);
    if ((other.macAddresses ?? []).includes(macAddress)) problems.push(`${macAddress} is a MAC of ${other.nodeId}`);
  }
  const owners = facts.reserved.filter(({ ip }) => ip === address);
  const same = owners.find(({ mac_address: mac }) => macOf(mac) === macAddress) ?? null;
  const comment = `underpost:${nodeId}`;
  const superseded = (!live && owners.find((owner) => owner !== same && owner.comment === comment)) || null;
  for (const owner of owners)
    if (owner !== same && owner !== superseded) problems.push(`MAAS reserves ${address} for ${owner.mac_address}`);
  for (const mine of facts.reserved.filter(({ ip, mac_address: mac }) => macOf(mac) === macAddress && ip !== address))
    problems.push(`MAAS reserves ${mine.ip} for ${macAddress}: one MAC has one management address`);
  if (!live)
    for (const { mac_address: mac, last_seen: seen } of facts.discoveries.filter(({ ip }) => ip === address))
      if (macOf(mac) !== macAddress)
        problems.push(
          `MAAS observed ${mac} at ${address}${seen ? ` (${seen})` : ''}: another machine takes the address. Keep the ` +
            'reservation pool out of each other DHCP server, then delete that discovery in MAAS',
        );
  const held = facts.used.filter((entry) => entry.ip === address);
  if (!same)
    for (const entry of held)
      if (!heldBy({ entry, macAddress, systemId, discoveries: facts.discoveries }))
        problems.push(
          `MAAS holds ${address} (${entry.alloc_type_name || 'in use'}` +
            `${entry.node_summary?.hostname ? ` by ${entry.node_summary.hostname}` : ''})`,
        );
  return {
    problems,
    subnet: { id: subnet.id, cidr: subnet.cidr },
    reservation: same ? { id: same.id, ip: same.ip, macAddress } : null,
    reserve: problems.length || same ? null : { ip: address, macAddress, subnet: subnet.id, comment },
    superseded: superseded && { id: superseded.id },
  };
};

/**
 * The management address a node takes, in order: its node document, the operator override, the reservation MAAS
 * holds for its MAC, the address MAAS observed for its MAC in the pool, then the first address of the pool that MAAS
 * shows free and no fleet node holds. A conflict between the first two is a problem.
 * @param {{facts: object, network: object, current?: string, requested?: string, macAddress: string,
 *   fleet?: Array<{address: string}>}} params
 * @returns {{address: string, source: string, problems: string[]}}
 * @memberof ManagementAddress
 */
const managementAddressChoiceOf = ({ facts, network, current = '', requested = '', macAddress, fleet = [] }) => {
  if (requested && current && requested !== current)
    return {
      address: '',
      source: '',
      problems: [`--management-ip ${requested} is not ${current}, the address of the node document`],
    };
  if (current) return { address: current, source: 'node-document', problems: [] };
  if (requested) return { address: requested, source: 'operator', problems: [] };
  const inPool = (address) => rangeContains(network.reservations, address);
  const reserved = (facts.reserved ?? []).find(({ mac_address: mac, ip }) => macOf(mac) === macAddress && inPool(ip));
  if (reserved) return { address: reserved.ip, source: 'maas-reservation', problems: [] };
  const observed = facts.discoveries.find(({ mac_address: mac, ip }) => macOf(mac) === macAddress && inPool(ip));
  if (observed) return { address: observed.ip, source: 'maas-observed', problems: [] };
  const taken = new Set([
    ...fleet.map(({ address }) => address),
    ...(facts.reserved ?? []).map(({ ip }) => ip),
    ...facts.discoveries.map(({ ip }) => ip),
  ]);
  for (const range of facts.free) {
    const from = Math.max(numberOf(range.start), numberOf(network.reservations.start));
    const to = Math.min(numberOf(range.end), numberOf(network.reservations.end));
    for (let number = from; number <= to; number += 1)
      if (!taken.has(addressOf(number))) return { address: addressOf(number), source: 'maas-free', problems: [] };
  }
  return {
    address: '',
    source: '',
    problems: [
      `MAAS shows no free address in the reservation pool ${network.reservations.start}-${network.reservations.end}`,
    ],
  };
};

/**
 * Why the firmware of a network-root node cannot get its address in a boot mode; empty when it can. In `dhcp` MAAS is the
 * one DHCP server. In `static` the EEPROM holds the address, so no MAAS DHCP may give it too.
 * @param {{networkMode: 'dhcp'|'static', network: {subnet: string, dhcpAuthority: string}}} params
 * @returns {string[]}
 * @memberof ManagementAddress
 */
const bootNetworkProblems = ({ networkMode, network }) => {
  const { subnet, dhcpAuthority } = network;
  const wanted = networkMode === 'static' ? 'external' : 'maas';
  return dhcpAuthority === wanted
    ? []
    : [
        `the boot network mode ${networkMode} needs dhcpAuthority ${wanted}, and the DHCP authority of ${subnet} is ` +
          dhcpAuthority,
      ];
};

/**
 * Why the VLAN of the management subnet cannot answer the network boot of a firmware: MAAS DHCP is off, has no
 * primary rack controller, or another DHCP server answers on the VLAN.
 * @param {object} subnet - A MAAS subnet with its `vlan`.
 * @returns {string[]}
 * @memberof ManagementAddress
 */
const bootDhcpProblems = (subnet) => {
  const vlan = subnet?.vlan ?? {};
  const problems = [];
  if (vlan.dhcp_on !== true) problems.push(`MAAS DHCP is off on VLAN ${vlan.vid ?? '?'} of ${subnet?.cidr}`);
  if (!vlan.primary_rack) problems.push(`VLAN ${vlan.vid ?? '?'} has no primary rack controller`);
  if (vlan.external_dhcp)
    problems.push(`another DHCP server (${vlan.external_dhcp}) answers on VLAN ${vlan.vid}: MAAS must be the only one`);
  return problems;
};

/**
 * Checks that MAAS holds the reservation of the management address of a plan, and reads its evidence. It makes no
 * reservation: `--maas-reconcile` does. The boot firmware of an NFS root also needs the DHCP authority of its mode.
 * @param {{maas: Function, nodeId: string, network: object, macAddress: string, address: string,
 *   networkMode?: string}} params - `network`: the management network of the deployment; `networkMode`: how the boot
 *   firmware of an NFS root gets its address, and empty for an install.
 * @returns {{problems: string[], network: object|null}}
 * @memberof ManagementAddress
 */
const verifyManagementAddress = ({ maas, nodeId, network, macAddress, address, networkMode = '' }) => {
  const facts = maasAddressFacts({ maas, cidr: network.subnet });
  const checked = reservationOf({ facts, network, nodeId, macAddress, address });
  const problems = [...checked.problems];
  if (!problems.length && !checked.reservation)
    problems.push(`MAAS holds no reservation of ${address} for ${macAddress}: run --maas-reconcile first`);
  if (networkMode) problems.push(...bootNetworkProblems({ networkMode, network }));
  if (networkMode === 'dhcp' && facts.subnets.length === 1) problems.push(...bootDhcpProblems(facts.subnets[0]));
  if (problems.length) return { problems, network: null };
  const vlan = facts.subnets[0].vlan ?? {};
  return {
    problems: [],
    network: {
      address,
      macAddress,
      subnet: checked.subnet,
      vlan: { id: vlan.id ?? null, vid: vlan.vid ?? null, primaryRack: vlan.primary_rack ?? '' },
      reservation: checked.reservation,
      maasVersion: `${facts.version}`,
    },
  };
};

export {
  RESERVATION_VERSION,
  addressPlanProblems,
  bootDhcpProblems,
  bootNetworkProblems,
  cidrContains,
  cidrOf,
  cidrsOverlap,
  hostAddressOf,
  maasAddressFacts,
  managementAddressChoiceOf,
  netmaskOf,
  rangeContains,
  reservationOf,
  staticAddressOf,
  verifyManagementAddress,
};
