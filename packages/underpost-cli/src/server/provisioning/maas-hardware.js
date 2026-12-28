/**
 * The hardware of a live node or VM in its MAAS machine. MAAS reads the hardware of a machine that it installs and of an
 * LXD VM host only. For each other one, its hardware inventory becomes the report that MAAS takes from a deployed
 * machine, in the format of the LXD resources API. The report names the management interface only: MAAS makes a subnet of
 * each other network, also of the pod networks.
 * @module packages/underpost-cli/src/server/provisioning/maas-hardware.js
 * @namespace MaasHardware
 */

import crypto from 'node:crypto';

/** The MAAS script whose output MAAS stores as the hardware of a machine. */
const HARDWARE_SCRIPT = '50-maas-01-commissioning';

/** The LXD API extensions that MAAS requires of a report. */
const REPORT_EXTENSIONS = Object.freeze([
  'resources',
  'resources_v2',
  'api_os',
  'resources_system',
  'resources_usb_pci',
]);

/** The block devices of a machine: no loop, network or compressed-memory device. */
const PHYSICAL_DISK = /^(sd|nvme|mmcblk|vd)/;

const MIB = 1024 ** 2;

/**
 * The MAAS report of a node or a VM, from the output of its hardware inventory.
 * @param {{text: string, macAddress: string, address: string}} params - `macAddress` and `address`: the management
 *   interface.
 * @returns {object}
 * @memberof MaasHardware
 */
const hardwareReportOf = ({ text, macAddress, address }) => {
  const facts = Object.fromEntries(
    text
      .split('\n')
      .filter((line) => line.includes(' '))
      .map((line) => [line.slice(0, line.indexOf(' ')), line.slice(line.indexOf(' ') + 1).trim()]),
  );
  const [cpus, memory] = [Number(facts.cpus), Number(facts.memory)];
  if (!(cpus > 0) || !(memory > 0) || !facts.disks || !facts.links)
    throw new Error('the node gave no processor, memory, disk or network data');
  const held = (link) => (link.addr_info ?? []).find(({ local }) => local === address);
  const link = JSON.parse(facts.links).find((entry) => entry.address === macAddress && held(entry));
  if (!link) throw new Error(`the node has no interface ${macAddress} with ${address}`);
  const { ifname } = link;
  return {
    api_version: '1.0',
    api_extensions: REPORT_EXTENSIONS,
    environment: { kernel_architecture: facts.kernel, os_name: facts.os, os_version: facts.release },
    resources: {
      cpu: {
        total: cpus,
        sockets: [
          {
            name: facts.cpu || 'unknown',
            frequency_turbo: Math.floor((Number(facts['cpu-khz']) || 0) / 1000),
            cores: [{ threads: Array.from({ length: cpus }, (_, id) => ({ id, numa_node: 0 })) }],
          },
        ],
      },
      memory: { total: memory },
      network: { cards: [{ numa_node: 0, ports: [{ id: ifname, address: macAddress, link_detected: true }] }] },
      storage: {
        disks: JSON.parse(facts.disks)
          .blockdevices.filter(({ name, type, size }) => type === 'disk' && PHYSICAL_DISK.test(name) && size > 0)
          .map(({ name, size, model, serial, rota, rm, ro, tran }) => ({
            id: name,
            size,
            model: model ?? '',
            serial: serial ?? '',
            type: tran ?? '',
            // MAAS reads a value above zero as a rotating disk.
            rpm: rota ? 1 : 0,
            removable: rm,
            read_only: ro,
            numa_node: 0,
          })),
      },
      system: {
        type: 'physical',
        vendor: facts.sys_vendor,
        product: facts.product_name,
        version: facts.product_version,
        serial: facts.product_serial,
        uuid: facts.product_uuid,
      },
    },
    networks: {
      [ifname]: {
        type: 'broadcast',
        state: 'up',
        hwaddr: macAddress,
        addresses: [{ family: 'inet', address, netmask: `${held(link).prefixlen}`, scope: 'global' }],
        bond: null,
        bridge: null,
        vlan: null,
      },
    },
  };
};

/**
 * What a MAAS machine does not hold of a report: its processors, memory, OS, address or disks.
 * @param {{machine?: object, report: object}} params - `machine`: a machine of `machines read`.
 * @returns {string[]} Empty when the machine holds the report.
 * @memberof MaasHardware
 */
const hardwareDifferences = ({ machine, report: { environment, resources, networks } }) => {
  if (!machine) return ['machine'];
  const disksOf = (disks, name) => JSON.stringify(disks.map((disk) => [disk[name], disk.serial, disk.size]).sort());
  const writable = resources.storage.disks.filter(({ read_only: readOnly }) => !readOnly);
  const holds = {
    processors: machine.cpu_count === resources.cpu.total,
    memory: machine.memory === Math.floor(resources.memory.total / MIB),
    OS:
      machine.osystem === environment.os_name.toLowerCase() &&
      machine.distro_series === environment.os_version.toLowerCase(),
    address: Object.values(networks).every(({ addresses: [{ address }] }) => machine.ip_addresses?.includes(address)),
    disks: disksOf(machine.physicalblockdevice_set ?? [], 'name') === disksOf(writable, 'id'),
  };
  return Object.keys(holds).filter((name) => !holds[name]);
};

/**
 * The request that gives MAAS a report as the machine itself: the metadata API takes the OAuth token of the machine.
 * @param {{report: object, token: {consumer_key: string, token_key: string, token_secret: string}, now?: Date}} params
 * @returns {{method: string, headers: object, body: FormData}}
 * @memberof MaasHardware
 */
const reportRequestOf = ({ report, token, now = new Date() }) => {
  const body = new FormData();
  for (const [name, value] of Object.entries({ op: 'signal', status: 'WORKING', exit_status: '0' }))
    body.set(name, value);
  const content = JSON.stringify(report, null, 2);
  for (const name of [HARDWARE_SCRIPT, `${HARDWARE_SCRIPT}.out`]) body.set(name, new Blob([content]), name);
  const oauth = {
    oauth_version: '1.0',
    oauth_signature_method: 'PLAINTEXT',
    oauth_consumer_key: token.consumer_key,
    oauth_token: token.token_key,
    oauth_signature: `&${encodeURIComponent(token.token_secret)}`,
    oauth_timestamp: `${Math.floor(now.getTime() / 1000)}`,
    oauth_nonce: crypto.randomUUID(),
  };
  const values = Object.entries(oauth).map(([name, value]) => `${name}="${encodeURIComponent(value)}"`);
  return { method: 'POST', headers: { Authorization: `OAuth ${values.join(', ')}` }, body };
};

export { HARDWARE_SCRIPT, hardwareDifferences, hardwareReportOf, reportRequestOf };
