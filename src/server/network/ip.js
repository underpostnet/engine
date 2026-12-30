/**
 * The IP addresses and the IPv4 binding of this host: public and local address, default interface, MAC
 * address, and the NetworkManager profile of the default interface. The `ip` command dispatches here.
 * @module src/server/network/ip.js
 * @namespace UnderpostIp
 */
import axios from 'axios';
import dns from 'node:dns';
import os from 'node:os';
import { loggerFactory } from '@underpost/runtime/logging';
import { systemctlCommandFactory, systemdRunCommandFactory } from '../ops/systemd.js';
import { shellArgumentFactory, sleepSync } from '@underpost/runtime/process';
import { shellExec } from '../runtime/process.js';
import { pbcopy } from '../ops/clipboard.js';
import { Firewall } from './firewall.js';

const logger = loggerFactory(import.meta);

/**
 * @constant STATIC_IPV4
 * @description Bounds for pinning the default interface's IPv4 binding. The revert timer restores
 * the previous profile unless the new one is verified first.
 * @memberof UnderpostIp
 */
const STATIC_IPV4 = Object.freeze({ revertSeconds: 300, verifyTimeoutMs: 10000, unitPrefix: 'underpost-ipv4-revert' });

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
   * Reads the NetworkManager IPv4 state of one interface: the live binding and the profile behind it.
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
          `nmcli -t -f GENERAL.CONNECTION,IP4.ADDRESS,IP4.GATEWAY,IP4.DNS device show ${shellArgumentFactory(device)}`,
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
   * Plans the pinning of an interface's live IPv4 binding as a static NetworkManager profile.
   *
   * The revert restores the profile exactly as it was, so it covers DHCP and a previous static
   * profile alike. `reapply` changes the running interface without a link drop.
   * @static
   * @memberof UnderpostIp
   * @param {{device: string, connection: string, live: object, profile: object}} binding - From {@link Ip.readIpv4Binding}.
   * @returns {object} `{supported: false, reason}`, or the target, the previous state and the commands.
   */
  static staticIpv4PlanFactory({ device, connection, live = {}, profile = {} } = {}) {
    if (!device || !connection)
      return { supported: false, reason: `${device || 'the default interface'} is not managed by NetworkManager` };
    const target = {
      method: 'manual',
      addresses: live.addresses || [],
      gateway: live.gateway || '',
      dns: live.dns || [],
    };
    if (target.addresses.length === 0 || !target.gateway)
      return { supported: false, reason: `${device} has no IPv4 address and default gateway to pin` };
    const previous = {
      method: profile.method || 'auto',
      addresses: profile.addresses || [],
      gateway: profile.gateway || '',
      dns: profile.dns || [],
    };
    const unit = `${STATIC_IPV4.unitPrefix}-${device}`;
    const scriptFactory = (state) =>
      `nmcli connection modify ${shellArgumentFactory(connection)} ipv4.method ${state.method} ` +
      `ipv4.addresses ${shellArgumentFactory(state.addresses.join(','))} ipv4.gateway ${shellArgumentFactory(state.gateway)} ` +
      `ipv4.dns ${shellArgumentFactory(state.dns.join(','))} && ` +
      `{ nmcli device reapply ${shellArgumentFactory(device)} || nmcli connection up ${shellArgumentFactory(connection)}; }`;
    return {
      supported: true,
      changed: JSON.stringify(previous) !== JSON.stringify(target),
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
  }

  /**
   * Pins the default interface's live IPv4 binding as a static NetworkManager profile.
   *
   * A timer reverts the change unless the pinned binding is verified: the profile and the live
   * address must match the target, and name resolution must keep working when it worked before.
   * A failed verification reverts at once.
   * @static
   * @async
   * @memberof UnderpostIp
   * @param {object} [options]
   * @param {boolean} [options.dryRun=false] - Print the commands without applying them.
   * @param {number} [options.timeoutMs] - Maximum wait for the pinned binding to verify.
   * @returns {Promise<object>} The plan that was applied, or why none applies.
   * @throws {Error} When a revert is pending, or when the pinned binding failed and was reverted.
   */
  static async ensureStaticIpv4({ dryRun = false, timeoutMs = STATIC_IPV4.verifyTimeoutMs } = {}) {
    const plan = Ip.staticIpv4PlanFactory(Ip.readIpv4Binding());
    if (!plan.supported) {
      logger.warn('IPv4 binding not pinned', { reason: plan.reason });
      return plan;
    }
    const binding = {
      device: plan.device,
      connection: plan.connection,
      addresses: plan.target.addresses,
      gateway: plan.target.gateway,
      dns: plan.target.dns,
    };
    if (!plan.changed) {
      logger.info('IPv4 binding is already static', binding);
      return plan;
    }
    const reservation = `reserve ${plan.target.addresses.join(', ')} for ${Ip.getMainInterfaceMac()} on the DHCP server; a static address stops renewing its lease`;
    const { pending, arm, apply, revert, disarm } = plan.commands;
    if (dryRun) {
      for (const command of [arm, apply, disarm]) logger.info(`[dry-run] ${command}`);
      logger.warn(reservation);
      return plan;
    }
    if (shellExec(pending, { silent: true, silentOnError: true, disableLog: true }).code === 0)
      throw new Error(`[ip] a revert of ${plan.device} is pending (${plan.unit}.timer); let it run or stop it first`);

    const resolvedBefore = await Ip.isInternetConnection();
    shellExec(arm, { silent: true });
    let failure = '';
    try {
      shellExec(apply, { silent: true });
      const deadline = Date.now() + timeoutMs;
      do {
        const pinned = Ip.staticIpv4PlanFactory(Ip.readIpv4Binding(plan.device));
        failure =
          pinned.supported && !pinned.changed && JSON.stringify(pinned.target) === JSON.stringify(plan.target)
            ? ''
            : 'the interface does not hold the pinned binding';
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
      throw new Error(`[ip] ${plan.device} was reverted to its previous IPv4 profile: ${failure}`);
    }
    shellExec(disarm, { silent: true });
    logger.info('IPv4 binding pinned', binding);
    logger.warn(reservation);
    return plan;
  }

  /**
   * The `ip` command: prints the public address, or the local one with `dhcp`, or the MAC address with
   * `mac`; pins the IPv4 binding with `staticIpv4`. An address it cannot resolve prints nothing on stdout and
   * sets exit code 3. A firewall flag runs its {@link UnderpostFirewall.Firewall} action instead: nodes of every
   * CLI version run those flags on `ip`.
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
    if (options.staticIpv4) return await Ip.ensureStaticIpv4({ dryRun: options.dryRun === true });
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

export { Ip, STATIC_IPV4, UnderpostIp };
