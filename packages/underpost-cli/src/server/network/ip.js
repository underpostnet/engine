/**
 * The IP addresses and the IPv4 binding of this host: public and local address, default interface, MAC
 * address, and the NetworkManager profile of the default interface. The `ip` command dispatches here.
 * @module packages/underpost-cli/src/server/network/ip.js
 * @namespace UnderpostIp
 */
import axios from 'axios';
import dns from 'node:dns';
import os from 'node:os';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { systemctlCommandFactory, systemdRunCommandFactory } from '../ops/systemd.js';
import { shellArgumentFactory, sleepSync } from '@underpostnet/runtime/process';
import { shellExec } from '../runtime/process.js';
import { pbcopy } from '../ops/clipboard.js';
import { Firewall } from './firewall.js';

const logger = loggerFactory(import.meta);

/**
 * @constant STATIC_IPV4
 * @description Bounds for a change of the default interface's IPv4 profile. The revert timer restores
 * the previous profile unless the new one is verified first. A DHCP lease can take 45 s.
 * @memberof UnderpostIp
 */
const STATIC_IPV4 = Object.freeze({
  revertSeconds: 300,
  verifyTimeoutMs: 10000,
  leaseTimeoutMs: 60000,
  unitPrefix: 'underpost-ipv4-revert',
});

/** The fields `ip route show` gives after a key word, as the columns of one route. */
const ROUTE_ROWS = `ip route show | awk '{
  dst = $1; gw = "on-link"; dev = "-"; proto = "-"; scope = "-"; metric = "-";
  for (i = 1; i <= NF; i++) {
    if ($i == "via") gw = $(i+1);
    if ($i == "dev") dev = $(i+1);
    if ($i == "proto") proto = $(i+1);
    if ($i == "scope") scope = $(i+1);
    if ($i == "metric") metric = $(i+1);
  }
  print dst, gw, dev, proto, scope, metric;
}'`;

/**
 * The NAT rules of an `nft list table ip nat` text that counted a packet, one row each.
 * @param {string} [text]
 * @returns {string[][]} `[chain, type, target, packets, bytes]`.
 * @memberof UnderpostIp
 */
const natFlowRows = (text = '') => {
  let chain = '';
  const rows = [];
  for (const line of `${text || ''}`.split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (/chain (PREROUTING|POSTROUTING)/.test(line)) chain = fields[1];
    if (!/dnat to|masquerade|snat to/.test(line) || /packets 0/.test(line)) continue;
    const after = (name, none) => (fields.includes(name) ? fields[fields.indexOf(name) + 1] : none);
    const type = line.includes('dnat') ? 'DNAT' : line.includes('masquerade') ? 'MASQUERADE' : 'SNAT';
    rows.push([chain, type, after('to', 'N/A'), after('packets', '0'), after('bytes', '0')]);
  }
  return rows;
};

/** The rows of a table as text, each column as wide as its widest value. */
const alignedRows = (rows) => {
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => `${row[column] ?? ''}`.length)));
  return rows.map((row) =>
    row
      .map((value, column) => `${value ?? ''}`.padEnd(widths[column]))
      .join('  ')
      .trimEnd(),
  );
};

/**
 * The network tables of the host: the title, the columns and the command that gives the rows. A table that needs root
 * names the reason (`privileged`), the command it reads (`source`) and the rows of that text (`rowsOf`): the read is
 * apart from its format, so a table that was not read never prints as an empty table.
 * @constant NETWORK_TABLES
 * @memberof UnderpostIp
 */
const NETWORK_TABLES = Object.freeze([
  { title: 'Interfaces and links', columns: 'INTERFACE STATE MAC FLAGS', rows: 'ip -br link show' },
  { title: 'IP addresses', columns: 'INTERFACE STATE IPV4 IPV6', rows: 'ip -br addr show' },
  { title: 'Kernel routing table', columns: 'DESTINATION GATEWAY INTERFACE PROTO SCOPE METRIC', rows: ROUTE_ROWS },
  {
    title: 'Active NAT flows',
    columns: 'CHAIN TYPE TARGET_IP_PORT PACKETS BYTES',
    source: 'nft list table ip nat',
    rowsOf: natFlowRows,
    privileged: 'reads the NAT table of the host',
  },
]);

/** Reads `nmcli -t` output into the values of each field; indexed fields (`IP4.DNS[2]`) collect into one list. */
const nmcliFieldsFactory = (output = '') => {
  const fields = {};
  for (const line of `${output || ''}`.split('\n')) {
    const separator = line.indexOf(':');
    if (separator < 1) continue;
    const name = line.slice(0, separator).replace(/\[\d+\]$/, '');
    const value = line
      .slice(separator + 1)
      .replace(/\\(.)/g, '$1')
      .trim();
    fields[name] = [...(fields[name] || []), ...(value ? [value] : [])];
  }
  return fields;
};

/** Splits a NetworkManager list property (`a,b`) into its entries. */
const nmcliListFactory = (values = []) => values.flatMap((value) => value.split(/\s*,\s*/)).filter(Boolean);

/** The IPv4 state of a NetworkManager profile, each empty field with its default. */
const profileStateOf = ({ method, addresses, gateway, dns } = {}) => ({
  method: method || 'auto',
  addresses: addresses || [],
  gateway: gateway || '',
  dns: dns || [],
});

/** Why the IPv4 profile of an interface cannot change; empty when it can. */
const unmanagedReason = ({ device, connection }) =>
  device && connection ? '' : `${device || 'the default interface'} is not managed by NetworkManager`;

/**
 * The commands that bring the IPv4 profile of an interface from one state to another, with a timer that restores the
 * first one. `reapply` changes the running interface without a link drop.
 * @param {{device: string, connection: string, previous: object, target: object, changed: boolean}} change
 * @returns {object}
 * @memberof UnderpostIp
 */
const ipv4PlanOf = ({ device, connection, previous, target, changed }) => {
  const unit = `${STATIC_IPV4.unitPrefix}-${device}`;
  const scriptFactory = (state) =>
    `nmcli connection modify ${shellArgumentFactory(connection)} ipv4.method ${state.method} ` +
    `ipv4.addresses ${shellArgumentFactory(state.addresses.join(','))} ipv4.gateway ${shellArgumentFactory(state.gateway)} ` +
    `ipv4.dns ${shellArgumentFactory(state.dns.join(','))} && ` +
    `{ nmcli device reapply ${shellArgumentFactory(device)} || nmcli connection up ${shellArgumentFactory(connection)}; }`;
  return {
    supported: true,
    changed,
    device,
    connection,
    target,
    previous,
    unit,
    commands: {
      pending: systemctlCommandFactory({ action: 'is-active --quiet', name: `${unit}.timer`, sudo: false }),
      arm: systemdRunCommandFactory({
        command: `sh -c ${shellArgumentFactory(scriptFactory(previous))}`,
        unit,
        onActive: `${STATIC_IPV4.revertSeconds}s`,
      }),
      apply: `sudo sh -c ${shellArgumentFactory(scriptFactory(target))}`,
      revert: `sudo sh -c ${shellArgumentFactory(scriptFactory(previous))}`,
      disarm: systemctlCommandFactory({ action: 'stop', name: `${unit}.timer` }),
    },
  };
};

/**
 * IP address and IPv4 binding operations, as static methods.
 * @class Ip
 * @memberof UnderpostIp
 */
class Ip {
  /**
   * Retrieves the current public IP address (IPv4 or IPv6).
   * @async
   * @static
   * @memberof UnderpostIp
   * @returns {Promise<string|null>} The public IP address; null when the lookup fails.
   */
  static async getPublicIp() {
    try {
      return (await axios.get(process.env.HTTP_PLAIN_IP_URL || 'https://api.ipify.org')).data;
    } catch {
      return null;
    }
  }

  /**
   * Checks for active internet connection by performing a DNS lookup on a specified domain.
   * @static
   * @memberof UnderpostIp
   * @param {string} [domain='google.com'] The domain to check the connection against.
   * @returns {Promise<boolean>} True if connected, false otherwise.
   */
  static isInternetConnection(domain = 'google.com') {
    return new Promise((resolve) => dns.lookup(domain, {}, (err) => resolve(err ? false : true)));
  }

  /**
   * Determines the default network interface name using shell command.
   * This method is primarily intended for Linux environments.
   * @static
   * @memberof UnderpostIp
   * @returns {string} The default network interface name.
   * @memberof UnderpostIp
   */
  static getDefaultNetworkInterface() {
    return shellExec(`ip route | grep default | cut -d ' ' -f 5`, {
      stdout: true,
      silent: true,
      disableLog: true,
    }).trim();
  }

  /**
   * Gets the local device's IPv4 address by determining the active network interface.
   * This relies on shell execution (`ip route`) and is primarily intended for Linux environments.
   * @static
   * @memberof UnderpostIp
   * @returns {string} The local IPv4 address.
   */
  static getLocalIPv4Address() {
    // Determine the default network interface name using shell command
    const interfaceName = Ip.getDefaultNetworkInterface();

    // Find the IPv4 address associated with the determined interface
    const networkInfo = os.networkInterfaces()[interfaceName];

    if (!networkInfo) {
      logger.error(`Could not find network interface: ${interfaceName}`);
      return null;
    }

    const ipv4 = networkInfo.find((i) => i.family === 'IPv4');

    if (!ipv4) {
      logger.error(`Could not find IPv4 address for interface: ${interfaceName}`);
      return null;
    }

    return ipv4.address;
  }

  /**
   * Gets the MAC address of the main (default route) network interface.
   * @static
   * @memberof UnderpostIp
   * @returns {string|null} The MAC address, or null if not found.
   */
  static getMainInterfaceMac() {
    const interfaceName = Ip.getDefaultNetworkInterface();
    const networkInfo = os.networkInterfaces()[interfaceName];
    if (!networkInfo || networkInfo.length === 0) {
      logger.error(`Could not find network interface: ${interfaceName}`);
      return null;
    }
    return networkInfo[0].mac;
  }

  /**
   * Reads the NetworkManager IPv4 state of one interface: the live binding, if it holds a DHCP lease, and the profile
   * behind it.
   * @static
   * @memberof UnderpostIp
   * @param {string} [device] - Interface name; defaults to the default route interface.
   * @returns {{device: string, connection: string, live: object, profile: object}} Binding state.
   */
  static readIpv4Binding(device = Ip.getDefaultNetworkInterface()) {
    const read = (command) =>
      nmcliFieldsFactory(shellExec(command, { stdout: true, silent: true, silentOnError: true, disableLog: true }));
    const live = device
      ? read(
          `nmcli -t -f GENERAL.CONNECTION,IP4.ADDRESS,IP4.GATEWAY,IP4.DNS,DHCP4.OPTION device show ${shellArgumentFactory(device)}`,
        )
      : {};
    const connection = live['GENERAL.CONNECTION']?.[0] || '';
    const profile = connection
      ? read(
          `nmcli -t -f ipv4.method,ipv4.addresses,ipv4.gateway,ipv4.dns connection show ${shellArgumentFactory(connection)}`,
        )
      : {};
    return {
      device,
      connection,
      live: {
        addresses: live['IP4.ADDRESS'] || [],
        gateway: live['IP4.GATEWAY']?.[0] || '',
        dns: live['IP4.DNS'] || [],
        lease: Boolean(live['DHCP4.OPTION']?.length),
      },
      profile: {
        method: profile['ipv4.method']?.[0] || '',
        addresses: nmcliListFactory(profile['ipv4.addresses']),
        gateway: profile['ipv4.gateway']?.[0] || '',
        dns: nmcliListFactory(profile['ipv4.dns']),
      },
    };
  }

  /**
   * Plans the pinning of an interface's live IPv4 binding as a static NetworkManager profile. The revert restores the
   * profile exactly as it was, so it covers DHCP and a previous static profile alike.
   * @static
   * @memberof UnderpostIp
   * @param {{device: string, connection: string, live: object, profile: object}} binding - From {@link Ip.readIpv4Binding}.
   * @returns {object} `{supported: false, reason}`, or the target, the previous state and the commands.
   */
  static staticIpv4PlanFactory({ device, connection, live = {}, profile } = {}) {
    const reason = unmanagedReason({ device, connection });
    if (reason) return { supported: false, reason };
    const target = { ...profileStateOf(live), method: 'manual' };
    if (target.addresses.length === 0 || !target.gateway)
      return { supported: false, reason: `${device} has no IPv4 address and default gateway to pin` };
    const previous = profileStateOf(profile);
    const changed = JSON.stringify(previous) !== JSON.stringify(target);
    return ipv4PlanOf({ device, connection, previous, target, changed });
  }

  /**
   * Plans the return of an interface from a static profile to DHCP. A DHCP profile keeps its own values, and changes
   * only while the interface holds no lease.
   * @static
   * @memberof UnderpostIp
   * @param {{device: string, connection: string, live: object, profile: object}} binding - From {@link Ip.readIpv4Binding}.
   * @returns {object} As {@link Ip.staticIpv4PlanFactory}.
   */
  static dhcpIpv4PlanFactory({ device, connection, live = {}, profile } = {}) {
    const reason = unmanagedReason({ device, connection });
    if (reason) return { supported: false, reason };
    const previous = profileStateOf(profile);
    if (!['auto', 'manual'].includes(previous.method))
      return { supported: false, reason: `${connection} has the IPv4 method ${previous.method}, not a static address` };
    const target = previous.method === 'auto' ? previous : profileStateOf();
    const changed = previous.method !== 'auto' || !live.lease;
    return ipv4PlanOf({ device, connection, previous, target, changed });
  }

  /**
   * Pins the default interface's live IPv4 binding as a static NetworkManager profile ({@link Ip.changeIpv4Profile}).
   * @static
   * @async
   * @memberof UnderpostIp
   * @param {object} [options]
   * @param {boolean} [options.dryRun=false] - Print the commands without applying them.
   * @param {number} [options.timeoutMs] - Maximum wait for the pinned binding to verify.
   * @returns {Promise<object>} The plan that was applied, or why none applies.
   */
  static async ensureStaticIpv4({ dryRun = false, timeoutMs = STATIC_IPV4.verifyTimeoutMs } = {}) {
    const plan = Ip.staticIpv4PlanFactory(Ip.readIpv4Binding());
    return Ip.changeIpv4Profile({
      plan,
      dryRun,
      timeoutMs,
      state: 'static',
      holds: (binding) => {
        const pinned = Ip.staticIpv4PlanFactory(binding);
        return pinned.supported && !pinned.changed && JSON.stringify(pinned.target) === JSON.stringify(plan.target);
      },
      unverified: 'the interface does not hold the pinned binding',
      noticeOf: () =>
        `reserve ${plan.target.addresses.join(', ')} for ${Ip.getMainInterfaceMac()} on the DHCP server; a static ` +
        'address stops renewing its lease',
    });
  }

  /**
   * Returns the default interface from a static profile to DHCP: the undo of {@link Ip.ensureStaticIpv4}. The change
   * holds only when the DHCP server gives a lease ({@link Ip.changeIpv4Profile}).
   * @static
   * @async
   * @memberof UnderpostIp
   * @param {object} [options]
   * @param {boolean} [options.dryRun=false] - Print the commands without applying them.
   * @param {number} [options.timeoutMs] - Maximum wait for the lease.
   * @returns {Promise<object>} The plan that was applied, or why none applies.
   */
  static async removeStaticIpv4({ dryRun = false, timeoutMs = STATIC_IPV4.leaseTimeoutMs } = {}) {
    const binding = Ip.readIpv4Binding();
    return Ip.changeIpv4Profile({
      plan: Ip.dhcpIpv4PlanFactory(binding),
      dryRun,
      timeoutMs,
      state: 'DHCP',
      holds: (current) => {
        const plan = Ip.dhcpIpv4PlanFactory(current);
        return plan.supported && !plan.changed && current.live.addresses.length > 0;
      },
      unverified: 'the DHCP server gave no lease',
      noticeOf: () =>
        `the DHCP server can replace ${binding.live.addresses.join(', ')}: a control plane and the TFTP server of an ` +
        'NFS root need an address that stays',
    });
  }

  /**
   * Applies a plan of the IPv4 profile of an interface. A second run changes nothing.
   *
   * A timer reverts the change unless the new binding is verified: `holds` accepts it, and name resolution keeps
   * working when it worked before. A failed verification reverts at once.
   * @static
   * @async
   * @memberof UnderpostIp
   * @param {{plan: object, dryRun: boolean, timeoutMs: number, state: string, holds: (binding: object) => boolean,
   *   unverified: string, noticeOf: () => string}} change - `state`: the name of the new state; `unverified`: the
   *   failure when `holds` refuses the binding; `noticeOf`: what the operator must know about the new state.
   * @returns {Promise<object>} The plan.
   * @throws {Error} When a revert is pending, or when the new binding failed and was reverted.
   */
  static async changeIpv4Profile({ plan, dryRun, timeoutMs, state, holds, unverified, noticeOf }) {
    if (!plan.supported) {
      logger.warn(`IPv4 binding not changed to ${state}`, { reason: plan.reason });
      return plan;
    }
    const { device, connection, target } = plan;
    const { pending, arm, apply, revert, disarm } = plan.commands;
    if (!dryRun && shellExec(pending, { silent: true, silentOnError: true, disableLog: true }).code === 0)
      throw new Error(`[ip] a revert of ${device} is pending (${plan.unit}.timer); let it run or stop it first`);
    if (!plan.changed) {
      logger.info(`IPv4 binding is already ${state}`, { device, connection, ...target });
      return plan;
    }
    const notice = noticeOf();
    if (dryRun) {
      for (const command of [arm, apply, disarm]) logger.info(`[dry-run] ${command}`);
      logger.warn(notice);
      return plan;
    }

    const resolvedBefore = await Ip.isInternetConnection();
    shellExec(arm, { silent: true });
    let failure = '';
    let current;
    try {
      shellExec(apply, { silent: true });
      const deadline = Date.now() + timeoutMs;
      do {
        current = Ip.readIpv4Binding(device);
        failure = holds(current) ? '' : unverified;
        if (!failure && resolvedBefore && !(await Ip.isInternetConnection()))
          failure = 'name resolution stopped working';
        if (failure && Date.now() < deadline) sleepSync(1000);
      } while (failure && Date.now() < deadline);
    } catch (error) {
      failure = `${error.message}`;
    }
    if (failure) {
      shellExec(revert, { silent: true, silentOnError: true });
      shellExec(disarm, { silent: true, silentOnError: true });
      throw new Error(`[ip] ${device} was reverted to its previous IPv4 profile: ${failure}`);
    }
    shellExec(disarm, { silent: true });
    logger.info(`IPv4 binding is now ${state}`, { device, connection, ...current.live });
    logger.warn(notice);
    return plan;
  }

  /**
   * Prints each of the {@link NETWORK_TABLES} of this host. It changes nothing. A table it cannot read gets a warning
   * and sets exit code 3: the report is partial.
   * @static
   * @memberof UnderpostIp
   * @returns {{printed: string[], unread: string[]}} The titles of the tables printed, and of those not read.
   */
  static tables() {
    const unread = [];
    for (const { title, columns, rows, source, rowsOf, privileged } of NETWORK_TABLES) {
      logger.info(title);
      if (!source) {
        shellExec(`(echo "${columns}"; ${rows}) | column -t`);
        continue;
      }
      const read = shellExec(source, { privileged, silent: true, silentOnError: true });
      if (read.code !== 0) {
        const cause = `${read.stderr || ''}`.trim().split('\n')[0] || `exit ${read.code}`;
        logger.warn(`${title}: not read (${cause}). The table is not empty: this ${privileged} and needs root.`);
        unread.push(title);
        continue;
      }
      console.log(alignedRows([columns.split(' '), ...rowsOf(read.stdout)]).join('\n'));
    }
    if (unread.length) process.exitCode = 3;
    return { printed: NETWORK_TABLES.map(({ title }) => title).filter((title) => !unread.includes(title)), unread };
  }

  /**
   * The `ip` command: prints the public address, or the local one with `dhcp`, or the MAC address with
   * `mac`, or the network tables with `tables`; pins the IPv4 binding with `staticIpv4`, and returns it to DHCP with
   * `removeStaticIpv4`. An address it cannot resolve prints nothing on stdout and sets exit code 3. A firewall flag runs its
   * {@link UnderpostFirewall.Firewall} action instead: nodes of every CLI version run those flags on `ip`.
   * @static
   * @memberof UnderpostIp
   * @param {string} [ips=''] - Comma-separated addresses of a firewall flag.
   * @param {object} [options] - The `ip` command options.
   * @returns {Promise<*>} The address printed, or the result of the action.
   */
  static async callback(ips = '', options = {}) {
    const firewallAction = Firewall.action(
      `${ips || ''}`
        .split(',')
        .map((ip) => ip.trim())
        .filter(Boolean),
      options,
    );
    if (firewallAction) return firewallAction();
    if (options.staticIpv4 && options.removeStaticIpv4)
      throw new Error('[ip] give --static-ipv4 or --remove-static-ipv4, not both');
    if (options.staticIpv4) return await Ip.ensureStaticIpv4({ dryRun: options.dryRun === true });
    if (options.removeStaticIpv4) return await Ip.removeStaticIpv4({ dryRun: options.dryRun === true });
    if (options.tables) return Ip.tables();
    if (options.mac) {
      const mac = Ip.getMainInterfaceMac();
      console.log(mac);
      return mac;
    }
    const ip = options.dhcp ? Ip.getLocalIPv4Address() : await Ip.getPublicIp();
    if (!ip) {
      console.error(`[ip] the ${options.dhcp ? 'local IPv4' : 'public'} address is unavailable`);
      process.exitCode = 3;
      return null;
    }
    if (options.copy) return pbcopy(ip);
    console.log(ip);
    return ip;
  }
}

/**
 * The IP domain, as `Underpost.ip`.
 * @class UnderpostIp
 * @memberof UnderpostIp
 */
class UnderpostIp {
  static API = Ip;
}

export default UnderpostIp;

export { Ip, NETWORK_TABLES, STATIC_IPV4, UnderpostIp, natFlowRows };
