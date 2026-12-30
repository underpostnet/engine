/**
 * The DHCP answer of the boot service. The UEFI of a node with a static EEPROM asks DHCP for an address and a boot file
 * at each start, and the DHCP server of the LAN gives no boot file. This service answers the declared MAC addresses only:
 * every other machine gets its lease from the DHCP server of the LAN. It is the dnsmasq of the host, under systemd.
 * @module packages/underpost-cli/src/server/provisioning/boot-dhcp.js
 * @namespace BootDhcp
 */

import { systemdUnitFactory } from '../ops/systemd.js';
import { convergeHostService, removeHostService } from './host-service.js';

/** The unit, its files on the host, and the port that a machine with no address asks. */
const BOOT_DHCP = Object.freeze({
  name: 'underpost-boot-dhcp.service',
  unit: '/etc/systemd/system/underpost-boot-dhcp.service',
  config: '/etc/underpost/boot-dhcp.conf',
  pid: '/run/dnsmasq-underpost.pid',
  source: '0.0.0.0',
  ports: Object.freeze([['67', 'udp']]),
});

const refusal = (message) => Object.assign(new Error(`[boot-dhcp] ${message}`), { expected: true, code: 3 });

/**
 * The dnsmasq configuration: one address and one boot file for each node, and no answer to another machine.
 * @param {{link: string, server: string, nodes: Array<{nodeId: string, macAddress: string, address: string,
 *   loader: string}>}} params - `link`: the interface that holds `server`, the TFTP server address.
 * @returns {string}
 * @memberof BootDhcp
 */
const bootDhcpConfigOf = ({ link, server, nodes }) =>
  [
    '# Written by Underpost: only the declared network-root nodes get an answer.',
    'port=0',
    `interface=${link}`,
    'bind-interfaces',
    'leasefile-ro',
    `pid-file=${BOOT_DHCP.pid}`,
    'log-dhcp',
    // shim and GRUB read the boot file from the header of the answer.
    'dhcp-no-override',
    'dhcp-ignore=tag:!known',
    `dhcp-range=${server},static`,
    'dhcp-option=option:router',
    ...[...nodes]
      .sort((a, b) => a.nodeId.localeCompare(b.nodeId))
      .flatMap(({ nodeId, macAddress, address, loader }) => [
        `dhcp-host=${macAddress},set:${nodeId},${address}`,
        `dhcp-boot=tag:${nodeId},${loader},,${server}`,
      ]),
    '',
  ].join('\n');

const bootDhcpUnitOf = (config) =>
  systemdUnitFactory({
    sections: {
      Unit: {
        Description: 'Underpost DHCP answer of the network-root nodes',
        Wants: 'network-online.target',
        After: 'network-online.target',
      },
      // dnsmasq forks after it binds the port, so a start that cannot answer fails.
      Service: {
        Type: 'forking',
        PIDFile: BOOT_DHCP.pid,
        ExecStart: `/usr/sbin/dnsmasq --conf-file=${config}`,
        Restart: 'on-failure',
        RestartSec: 5,
      },
      Install: { WantedBy: 'multi-user.target' },
    },
  });

/**
 * Brings the DHCP answer of this host to the published nodes: it runs with their configuration, and it goes when no
 * node needs it. An unchanged configuration restarts nothing.
 * @param {{link: string, server: string, nodes: object[], host: {run: Function, dhcp: {config: string, unit: string}}}}
 *   params - Those of {@link bootDhcpConfigOf}; `host.dhcp`: the files of the service.
 * @returns {{service: string, nodes: string[], changed: boolean}|null} Null when no node needs it.
 * @memberof BootDhcp
 */
const convergeBootDhcp = ({ link, server, nodes, host }) => {
  const { name } = BOOT_DHCP;
  const { config, unit } = host.dhcp;
  const { run } = host;
  if (!nodes.length) {
    removeHostService({ name, unit, files: [unit, config], run, refusal });
    return null;
  }
  if (!link) throw refusal(`no interface of this host holds the TFTP server address ${server}`);
  if (run('dnsmasq', ['--version'], { silentOnError: true, disableLog: true }).code !== 0)
    throw refusal('this host has no dnsmasq, which answers the UEFI of a node: run dnf -y install dnsmasq');
  const files = {
    [config]: { text: bootDhcpConfigOf({ link, server, nodes }) },
    [unit]: { text: bootDhcpUnitOf(config) },
  };
  const changed = convergeHostService({ name, files, run, refusal });
  return { service: name, nodes: nodes.map(({ nodeId }) => nodeId).sort(), changed };
};

export { BOOT_DHCP, bootDhcpConfigOf, bootDhcpUnitOf, convergeBootDhcp };
