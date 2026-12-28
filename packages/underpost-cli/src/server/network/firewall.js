/**
 * The nftables firewall of this host: address bans, port blocks and whole-direction blocks in the
 * `inet filter` table. Every command runs through the privilege boundary.
 * @module packages/underpost-cli/src/server/network/firewall.js
 * @namespace UnderpostFirewall
 */
import net from 'node:net';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { shellExec } from '../runtime/process.js';

const logger = loggerFactory(import.meta);

/** Why the firewall commands run as root. */
const FIREWALL_PRIVILEGE = 'changes the nftables firewall of this host';

/** Runs one nft command line as root. */
const nftExec = (command, options = {}) => shellExec(command, { ...options, privileged: FIREWALL_PRIVILEGE });

/** An error the operator causes and corrects, as the CLI reports it. */
const expectedError = (message) => Object.assign(new Error(message), { expected: true });

/**
 * The nft address family of an address: `ip` for IPv4, `ip6` for IPv6.
 * @param {string} ip - The address.
 * @returns {string}
 * @throws {Error} When it is not an IP address.
 * @memberof UnderpostFirewall
 */
const addressFamilyOf = (ip) => {
  const family = { 4: 'ip', 6: 'ip6' }[net.isIP(`${ip ?? ''}`)];
  if (!family) throw expectedError(`[firewall] not an IP address: ${ip}`);
  return family;
};

/**
 * The TCP ports of a comma-separated list.
 * @param {string} ports - Comma-separated TCP ports.
 * @returns {number[]}
 * @throws {Error} When an entry is not a TCP port, or the list is empty.
 * @memberof UnderpostFirewall
 */
const portListOf = (ports) => {
  const entries = `${ports ?? ''}`
    .split(',')
    .map((port) => port.trim())
    .filter(Boolean);
  const invalid = entries.filter((port) => !/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535);
  if (entries.length === 0 || invalid.length > 0)
    throw expectedError(`[firewall] not a TCP port list: ${ports} (comma-separated ports from 1 to 65535)`);
  return entries.map(Number);
};

/**
 * Firewall operations, as static methods.
 * @class Firewall
 * @memberof UnderpostFirewall
 */
class Firewall {
  /**
   * Setup nftables tables and chains if they don't exist.
   * @static
   * @memberof UnderpostFirewall
   */
  static setupNftables() {
    nftExec(`nft add table inet filter 2>/dev/null`, { silent: true });
    nftExec(`nft add chain inet filter input '{ type filter hook input priority 0; policy accept; }' 2>/dev/null`, {
      silent: true,
    });
    nftExec(`nft add chain inet filter output '{ type filter hook output priority 0; policy accept; }' 2>/dev/null`, {
      silent: true,
    });
    nftExec(`nft add chain inet filter forward '{ type filter hook forward priority 0; policy accept; }' 2>/dev/null`, {
      silent: true,
    });
  }

  /**
   * Bans an IP address from ingress traffic.
   * @static
   * @memberof UnderpostFirewall
   * @param {string} ip - The IP address to ban.
   */
  static banIngress(ip) {
    const family = addressFamilyOf(ip);
    Firewall.setupNftables();
    nftExec(`nft add rule inet filter input ${family} saddr ${ip} counter drop`, { silent: true });
    logger.info(`Banned ingress for IP: ${ip}`);
  }

  /**
   * Bans an IP address from egress traffic.
   * @static
   * @memberof UnderpostFirewall
   * @param {string} ip - The IP address to ban.
   */
  static banEgress(ip) {
    const family = addressFamilyOf(ip);
    Firewall.setupNftables();
    nftExec(`nft add rule inet filter output ${family} daddr ${ip} counter drop`, { silent: true });
    nftExec(`nft add rule inet filter forward ${family} daddr ${ip} counter drop`, { silent: true });
    logger.info(`Banned egress for IP: ${ip}`);
  }

  /**
   * Helper to get nftables rule handles for a specific IP and chain.
   * @static
   * @memberof UnderpostFirewall
   * @param {string} chain - The chain name (input, output, forward).
   * @param {string} ip - The IP address.
   * @param {string} type - The type (saddr or daddr).
   * @returns {string[]} Array of handles.
   */
  static getNftHandles(chain, ip, type) {
    const family = addressFamilyOf(ip);
    const output = nftExec(`nft -a list chain inet filter ${chain}`, { stdout: true, silent: true });
    // A rule line ends with its handle: `ip saddr 1.2.3.4 counter packets 0 bytes 0 drop # handle 5`.
    const rule = new RegExp(`${family} ${type} ${ip.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} .* handle (\\d+)`);
    return `${output || ''}`
      .split('\n')
      .map((line) => rule.exec(line)?.[1])
      .filter(Boolean);
  }

  /**
   * Unbans an IP address from ingress traffic.
   * @static
   * @memberof UnderpostFirewall
   * @param {string} ip - The IP address to unban.
   */
  static unbanIngress(ip) {
    const handles = Firewall.getNftHandles('input', ip, 'saddr');
    for (const handle of handles) {
      nftExec(`nft delete rule inet filter input handle ${handle}`, { silent: true });
    }
    logger.info(`Unbanned ingress for IP: ${ip}`);
  }

  /**
   * Unbans an IP address from egress traffic.
   * @static
   * @memberof UnderpostFirewall
   * @param {string} ip - The IP address to unban.
   */
  static unbanEgress(ip) {
    const outputHandles = Firewall.getNftHandles('output', ip, 'daddr');
    for (const handle of outputHandles) {
      nftExec(`nft delete rule inet filter output handle ${handle}`, { silent: true });
    }
    const forwardHandles = Firewall.getNftHandles('forward', ip, 'daddr');
    for (const handle of forwardHandles) {
      nftExec(`nft delete rule inet filter forward handle ${handle}`, { silent: true });
    }
    logger.info(`Unbanned egress for IP: ${ip}`);
  }

  /**
   * Lists all banned ingress IPs.
   * @static
   * @memberof UnderpostFirewall
   */
  static listBannedIngress() {
    const output = nftExec(`nft list chain inet filter input`, { stdout: true, silent: true });
    console.log(output);
  }

  /**
   * Lists all banned egress IPs.
   * @static
   * @memberof UnderpostFirewall
   */
  static listBannedEgress() {
    console.log('--- Output Chain ---');
    console.log(nftExec(`nft list chain inet filter output`, { stdout: true, silent: true }));
    console.log('--- Forward Chain ---');
    console.log(nftExec(`nft list chain inet filter forward`, { stdout: true, silent: true }));
  }

  /**
   * Clears all banned ingress IPs.
   * @static
   * @memberof UnderpostFirewall
   */
  static clearBannedIngress() {
    nftExec(`nft flush chain inet filter input`, { silent: true });
    logger.info('Cleared all ingress bans.');
  }

  /**
   * Clears all banned egress IPs.
   * @static
   * @memberof UnderpostFirewall
   */
  static clearBannedEgress() {
    nftExec(`nft flush chain inet filter output`, { silent: true });
    nftExec(`nft flush chain inet filter forward`, { silent: true });
    logger.info('Cleared all egress bans.');
  }

  /**
   * Blocks all outbound traffic from this host, except for established/related connections.
   * This is useful for security purposes, especially in a dynamic DNS context where you want to prevent
   * any new outbound connections while still allowing existing ones (like SSH) to continue.
   * @static
   * @memberof UnderpostFirewall
   */
  static ensureFilterChains(chains = ['output', 'forward']) {
    // A stock RHEL 9 host with firewalld keeps its rules in `inet firewalld`;
    // there is no `inet filter` table, so every policy command below fails with
    // "No such file or directory". They used to fail silently, which is the
    // worst possible outcome for this subsystem: the caller logged a successful
    // block, the bandwidth guard latched, and the overage it exists to stop
    // kept accruing against a host that was never blocked.
    //
    // Creating our own base chains is additive rather than a firewalld
    // takeover — nftables evaluates every table, so a drop here still wins.
    const ran = (command) => nftExec(command, { silent: true, silentOnError: true })?.code === 0;
    const chainExists = (chain) => ran(`nft list chain inet filter ${chain}`);
    const missing = chains.filter((chain) => !chainExists(chain));
    if (missing.length === 0) return true;
    if (!ran(`nft add table inet filter`)) return false;
    for (const chain of missing) {
      const hook = chain === 'input' ? 'input' : chain;
      if (!ran(`nft add chain inet filter ${chain} '{ type filter hook ${hook} priority 0; policy accept; }'`))
        return false;
    }
    return chains.every(chainExists);
  }

  /**
   * Whether a chain currently carries the given policy.
   * @static
   * @param {string} chain - Chain name in `inet filter`.
   * @param {string} policy - `accept` or `drop`.
   * @returns {boolean} True when the chain reports that policy.
   * @memberof UnderpostFirewall
   */
  static chainPolicyIs(chain, policy) {
    const listing = nftExec(`nft list chain inet filter ${chain}`, {
      silent: true,
      stdout: true,
      silentOnError: true,
    });
    return `${listing || ''}`.includes(`policy ${policy}`);
  }

  static blockAllEgress() {
    if (!Firewall.ensureFilterChains(['output', 'forward']))
      throw new Error('[firewall] could not create the inet filter chains; egress is NOT blocked');

    // Clear any existing egress rules.
    nftExec(`nft flush chain inet filter output`, { silent: true });
    nftExec(`nft flush chain inet filter forward`, { silent: true });

    // Allow return traffic for established/related connections.
    //    This keeps existing inbound connections such as SSH alive.
    nftExec(`nft add rule inet filter output ct state established,related counter accept`, { silent: true });

    // Block all new outbound connections from this host and forwarded traffic.
    nftExec(`nft chain inet filter output '{ policy drop; }'`, { silent: true });
    nftExec(`nft chain inet filter forward '{ policy drop; }'`, { silent: true });

    // Read the policy back. The caller latches on this command's exit code, so
    // reporting a block that did not land is what lets an overage run unbounded.
    for (const chain of ['output', 'forward'])
      if (!Firewall.chainPolicyIs(chain, 'drop'))
        throw new Error(`[firewall] inet filter ${chain} is not 'policy drop'; egress is NOT blocked`);

    logger.info('All outbound traffic blocked.');
  }

  /**
   * Unblocks all outbound traffic from this host and forwarded interfaces.
   * Restores default output and forward chain policies to ACCEPT and clears egress rules.
   * @static
   * @memberof UnderpostFirewall
   */
  static unblockAllEgress() {
    // Nothing to restore when the chains were never created — that host was
    // never blocked, and saying so beats failing on a missing table.
    if (!Firewall.ensureFilterChains(['output', 'forward'])) {
      logger.info('No inet filter chains on this host; egress was never blocked.');
      return;
    }

    // Restore default chain policies to accept all traffic.
    nftExec(`nft chain inet filter output '{ policy accept; }'`, { silent: true });
    nftExec(`nft chain inet filter forward '{ policy accept; }'`, { silent: true });

    // Clear any existing egress blocking rules.
    nftExec(`nft flush chain inet filter output`, { silent: true });
    nftExec(`nft flush chain inet filter forward`, { silent: true });

    for (const chain of ['output', 'forward'])
      if (!Firewall.chainPolicyIs(chain, 'accept'))
        throw new Error(`[firewall] inet filter ${chain} is still not 'policy accept'; egress remains blocked`);

    logger.info('All outbound traffic unblocked and restored to default ACCEPT policy.');
  }

  /**
   * Ensures the chain every ingress rule is installed into exists.
   *
   * `inet filter` can be present with no `input` chain — a firewalld host keeps
   * its rules in `inet firewalld` and never creates one — and every ingress
   * command below then fails on a table that looks like it is there. Creating it
   * with an accept policy and no rules changes nothing by itself.
   * @static
   * @memberof UnderpostFirewall
   */
  static ensureIngressChain() {
    nftExec(`nft add table inet filter`, { silent: true });
    nftExec(`nft add chain inet filter input '{ type filter hook input priority 0; policy accept; }'`, {
      silent: true,
    });
  }

  /**
   * Blocks all new inbound traffic to this host, except for established/related connections.
   * This prevents any new incoming connections while keeping existing sessions (like SSH) alive.
   * @static
   * @memberof UnderpostFirewall
   */
  static blockAllIngress() {
    Firewall.ensureIngressChain();
    // Clear any existing ingress rules.
    nftExec(`nft flush chain inet filter input`, { silent: true });

    // Allow return traffic for established/related connections.
    // This keeps active inbound/outbound sessions alive.
    nftExec(`nft add rule inet filter input ct state established,related counter accept`, { silent: true });

    // Block all new inbound connections to this host.
    nftExec(`nft chain inet filter input '{ policy drop; }'`, { silent: true });

    logger.info('All new inbound traffic blocked.');
  }

  /**
   * Blocks new inbound traffic to specific TCP ports, leaving every other port
   * reachable.
   *
   * Unlike {@link UnderpostFirewall.blockAllIngress}, the management path survives:
   * blocking the public edge ports takes published services down while the host
   * can still be reached to put them back. That is the only form of induced
   * ingress outage a remote operator can recover from.
   * @static
   * @param {string} ports - Comma-separated TCP ports.
   * @memberof UnderpostFirewall
   */
  static blockIngressPort(ports) {
    const list = portListOf(ports);
    Firewall.ensureIngressChain();
    for (const port of list)
      nftExec(`nft insert rule inet filter input tcp dport ${port} counter drop`, { silent: true });
    logger.info('Inbound traffic blocked on ports', { ports: list });
  }

  /**
   * Withdraws the port rules {@link UnderpostFirewall.blockIngressPort} installed.
   * @static
   * @param {string} ports - Comma-separated TCP ports.
   * @memberof UnderpostFirewall
   */
  static unblockIngressPort(ports) {
    const list = portListOf(ports);
    Firewall.ensureIngressChain();
    for (const port of list)
      nftExec(
        `nft -a list chain inet filter input | awk '/tcp dport ${port} .*drop/ {print $NF}' | ` +
          'xargs -r -n1 nft delete rule inet filter input handle',
        { silent: true },
      );
    logger.info('Inbound traffic unblocked on ports', { ports: list });
  }

  /**
   * Unblocks all inbound traffic to this host.
   * Restores default input chain policy to ACCEPT and clears ingress rules.
   * @static
   * @memberof UnderpostFirewall
   */
  static unblockAllIngress() {
    Firewall.ensureIngressChain();
    // Restore default chain policy to accept all incoming traffic.
    nftExec(`nft chain inet filter input '{ policy accept; }'`, { silent: true });

    // Clear any existing ingress blocking rules.
    nftExec(`nft flush chain inet filter input`, { silent: true });

    logger.info('All inbound traffic unblocked and restored to default ACCEPT policy.');
  }

  /**
   * The firewall action of the `ip` command flags, or null when no firewall flag is set. Nodes of every
   * CLI version run these flags on `ip`, so the flags stay where they are.
   * @static
   * @memberof UnderpostFirewall
   * @param {string[]} ipList - Addresses of a ban flag.
   * @param {object} options - The `ip` command options.
   * @returns {Function|null} The action to run.
   */
  static action(ipList, options = {}) {
    const each =
      (...bans) =>
      () => {
        if (ipList.length === 0) throw expectedError('[firewall] name the addresses: underpost ip <ip,ip> <flag>');
        for (const ip of ipList) addressFamilyOf(ip);
        for (const ip of ipList) for (const ban of bans) ban(ip);
      };
    const actions = {
      banIngressAdd: each(Firewall.banIngress),
      banIngressRemove: each(Firewall.unbanIngress),
      banIngressList: () => Firewall.listBannedIngress(),
      banIngressClear: () => Firewall.clearBannedIngress(),
      banEgressAdd: each(Firewall.banEgress),
      banEgressRemove: each(Firewall.unbanEgress),
      banEgressList: () => Firewall.listBannedEgress(),
      banEgressClear: () => Firewall.clearBannedEgress(),
      banBothAdd: each(Firewall.banIngress, Firewall.banEgress),
      banBothRemove: each(Firewall.unbanIngress, Firewall.unbanEgress),
      blockAllEgress: () => Firewall.blockAllEgress(),
      unblockAllEgress: () => Firewall.unblockAllEgress(),
      blockIngressPort: () => Firewall.blockIngressPort(options.blockIngressPort),
      unblockIngressPort: () => Firewall.unblockIngressPort(options.unblockIngressPort),
      blockAllIngress: () => Firewall.blockAllIngress(),
      unblockAllIngress: () => Firewall.unblockAllIngress(),
    };
    const flag = Object.keys(actions).find((name) => options[name]);
    return flag ? actions[flag] : null;
  }
}

/**
 * The firewall domain, as `Underpost.firewall`.
 * @class UnderpostFirewall
 * @memberof UnderpostFirewall
 */
class UnderpostFirewall {
  static API = Firewall;
}

export default UnderpostFirewall;

export { Firewall, UnderpostFirewall, addressFamilyOf, portListOf };
