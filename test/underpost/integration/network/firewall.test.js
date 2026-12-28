'use strict';

import { expect } from 'chai';
import { Firewall, UnderpostFirewall, portListOf } from '../../../../packages/underpost-cli/src/server/network/firewall.js';
import { shellHarness } from '../../../support/shell-harness.js';

// The suite replaces the shell boundary: it asserts the nft command vector and the branch that
// produced it, never the host's real firewall.
describe('host firewall', () => {
  let harness;

  afterEach(() => {
    harness?.restore();
    harness = undefined;
    vi.restoreAllMocks();
  });

  describe('per-IP bans', () => {
    it('creates the base table and chains before installing an ingress drop', () => {
      harness = shellHarness();
      Firewall.banIngress('192.0.2.10');
      expect(harness.ran('nft add table inet filter')).to.equal(true);
      expect(harness.ran('nft add rule inet filter input ip saddr 192.0.2.10 counter drop')).to.equal(true);
    });

    it('installs egress drops on both the output and forward chains', () => {
      harness = shellHarness();
      Firewall.banEgress('192.0.2.11');
      expect(harness.ran('output ip daddr 192.0.2.11 counter drop')).to.equal(true);
      expect(harness.ran('forward ip daddr 192.0.2.11 counter drop')).to.equal(true);
    });

    it('refuses a malformed address and installs no rule', () => {
      harness = shellHarness();
      expect(() => Firewall.banIngress('not-an-ip')).to.throw('[firewall] not an IP address: not-an-ip');
      expect(() => Firewall.banEgress('999.999.999.999')).to.throw('not an IP address');
      expect(() => Firewall.unbanIngress('192.0.2.1; reboot')).to.throw('not an IP address');
      expect(harness.ran('counter drop')).to.equal(false);
      expect(harness.ran('nft -a list chain')).to.equal(false);
    });

    it('writes an IPv6 rule in the ip6 family', () => {
      harness = shellHarness([
        { match: 'nft -a list chain inet filter input', stdout: 'ip6 saddr 2001:db8::1 counter drop # handle 7\n' },
      ]);
      Firewall.banIngress('2001:db8::1');
      expect(harness.ran('nft add rule inet filter input ip6 saddr 2001:db8::1 counter drop')).to.equal(true);
      expect(Firewall.getNftHandles('input', '2001:db8::1', 'saddr')).to.deep.equal(['7']);
    });

    it('runs every nft command through the privilege boundary', () => {
      harness = shellHarness();
      Firewall.banIngress('192.0.2.10');
      expect(harness.calls.length).to.be.greaterThan(0);
      expect(harness.calls.every((call) => call.startsWith(`'sudo' '-n' '--'`))).to.equal(true);
      harness.restore();
      harness = shellHarness([], { uid: 0 });
      Firewall.banIngress('192.0.2.10');
      expect(harness.calls).to.include('nft add rule inet filter input ip saddr 192.0.2.10 counter drop');
    });

    it('parses every handle out of an annotated chain listing', () => {
      harness = shellHarness([
        {
          match: 'nft -a list chain inet filter input',
          stdout: [
            'table inet filter {',
            '  chain input {',
            '    ip saddr 192.0.2.10 counter packets 0 bytes 0 drop # handle 5',
            '    ip saddr 192.0.2.10 counter packets 0 bytes 0 drop # handle 9',
            '    ip saddr 198.51.100.1 counter packets 0 bytes 0 drop # handle 12',
            '  }',
            '}',
          ].join('\n'),
        },
      ]);
      expect(Firewall.getNftHandles('input', '192.0.2.10', 'saddr')).to.deep.equal(['5', '9']);
    });

    it('deletes every matching ingress handle', () => {
      harness = shellHarness([
        {
          match: 'nft -a list chain inet filter input',
          stdout: 'ip saddr 192.0.2.10 counter drop # handle 5\nip saddr 192.0.2.10 counter drop # handle 6\n',
        },
      ]);
      Firewall.unbanIngress('192.0.2.10');
      expect(harness.ran('delete rule inet filter input handle 5')).to.equal(true);
      expect(harness.ran('delete rule inet filter input handle 6')).to.equal(true);
    });

    it('deletes egress handles from the output and forward chains', () => {
      harness = shellHarness([
        { match: 'nft -a list chain inet filter output', stdout: 'ip daddr 192.0.2.11 counter drop # handle 3\n' },
        { match: 'nft -a list chain inet filter forward', stdout: 'ip daddr 192.0.2.11 counter drop # handle 4\n' },
      ]);
      Firewall.unbanEgress('192.0.2.11');
      expect(harness.ran('delete rule inet filter output handle 3')).to.equal(true);
      expect(harness.ran('delete rule inet filter forward handle 4')).to.equal(true);
    });

    it('lists and flushes the ban chains', () => {
      harness = shellHarness([{ match: 'nft list chain', stdout: 'chain listing\n' }]);
      Firewall.listBannedIngress();
      Firewall.listBannedEgress();
      Firewall.clearBannedIngress();
      Firewall.clearBannedEgress();
      expect(harness.count('nft list chain')).to.equal(3);
      expect(harness.ran('flush chain inet filter input')).to.equal(true);
      expect(harness.ran('flush chain inet filter output')).to.equal(true);
      expect(harness.ran('flush chain inet filter forward')).to.equal(true);
    });
  });

  describe('filter chain provisioning', () => {
    it('creates nothing when both chains already exist', () => {
      harness = shellHarness([{ match: 'nft list chain inet filter', code: 0 }]);
      expect(Firewall.ensureFilterChains()).to.equal(true);
      expect(harness.ran('nft add chain')).to.equal(false);
    });

    it('adds the missing chains on a firewalld host and re-reads them back', () => {
      // The probe answers "missing" until the chain has been created, so the
      // final `chains.every(chainExists)` re-read is the one that reports true.
      const present = new Set();
      harness = shellHarness([
        { match: /nft list chain inet filter (\w+)/, code: 1 },
        { match: 'nft add chain inet filter', code: 0 },
      ]);
      harness.route({
        match: (command) => {
          const chain = /nft list chain inet filter (\w+)/.exec(command)?.[1];
          return chain !== undefined && present.has(chain);
        },
        code: 0,
      });
      harness.route({
        match: (command) => {
          const chain = /nft add chain inet filter (\w+)/.exec(command)?.[1];
          if (chain) present.add(chain);
          return false;
        },
      });

      expect(Firewall.ensureFilterChains(['output', 'forward'])).to.equal(true);
      expect(harness.ran('nft add table inet filter')).to.equal(true);
      expect(harness.ran('hook output priority 0')).to.equal(true);
      expect(harness.ran('hook forward priority 0')).to.equal(true);
    });

    it('reports failure when a created chain still does not read back', () => {
      harness = shellHarness([
        { match: 'nft list chain', code: 1 },
        { match: 'nft add', code: 0 },
      ]);
      expect(Firewall.ensureFilterChains(['output'])).to.equal(false);
    });

    it('reports failure when the base table cannot be created', () => {
      harness = shellHarness([
        { match: 'nft list chain', code: 1 },
        { match: 'nft add table inet filter', code: 1 },
      ]);
      expect(Firewall.ensureFilterChains()).to.equal(false);
    });

    it('reports failure when a chain cannot be created', () => {
      harness = shellHarness([
        { match: 'nft list chain', code: 1 },
        { match: 'nft add table inet filter', code: 0 },
        { match: 'nft add chain', code: 1 },
      ]);
      expect(Firewall.ensureFilterChains(['input'])).to.equal(false);
      expect(harness.ran('hook input priority 0')).to.equal(true);
    });

    it('reads the policy currently latched on a chain', () => {
      harness = shellHarness([{ match: 'nft list chain inet filter output', stdout: 'policy drop;\n' }]);
      expect(Firewall.chainPolicyIs('output', 'drop')).to.equal(true);
      expect(Firewall.chainPolicyIs('output', 'accept')).to.equal(false);
    });
  });

  describe('whole-host egress control', () => {
    it('drops both egress chains and reads the policy back', () => {
      harness = shellHarness([{ match: 'nft list chain', code: 0, stdout: 'policy drop;\n' }]);
      Firewall.blockAllEgress();
      expect(harness.ran('ct state established,related counter accept')).to.equal(true);
      expect(harness.ran(`nft chain inet filter output '{ policy drop; }'`)).to.equal(true);
      expect(harness.ran(`nft chain inet filter forward '{ policy drop; }'`)).to.equal(true);
    });

    it('refuses to report a block the host never applied', () => {
      harness = shellHarness([{ match: 'nft list chain', code: 0, stdout: 'policy accept;\n' }]);
      expect(() => Firewall.blockAllEgress()).to.throw('is not');
    });

    it('refuses to report a block when the chains could not be created', () => {
      harness = shellHarness([
        { match: 'nft list chain', code: 1 },
        { match: 'nft add table', code: 1 },
      ]);
      expect(() => Firewall.blockAllEgress()).to.throw('egress is NOT blocked');
    });

    it('restores both egress chains to accept', () => {
      harness = shellHarness([{ match: 'nft list chain', code: 0, stdout: 'policy accept;\n' }]);
      Firewall.unblockAllEgress();
      expect(harness.ran(`nft chain inet filter output '{ policy accept; }'`)).to.equal(true);
      expect(harness.ran(`nft chain inet filter forward '{ policy accept; }'`)).to.equal(true);
    });

    it('reports a host that was never blocked instead of failing on a missing table', () => {
      harness = shellHarness([
        { match: 'nft list chain', code: 1 },
        { match: 'nft add table', code: 1 },
      ]);
      expect(() => Firewall.unblockAllEgress()).not.to.throw();
      expect(harness.ran(`policy accept; }'`)).to.equal(false);
    });

    it('throws when the restore did not take', () => {
      harness = shellHarness([{ match: 'nft list chain', code: 0, stdout: 'policy drop;\n' }]);
      expect(() => Firewall.unblockAllEgress()).to.throw('egress remains blocked');
    });
  });

  describe('ingress control', () => {
    it('creates the input chain before every ingress command', () => {
      harness = shellHarness();
      Firewall.ensureIngressChain();
      expect(harness.ran('nft add table inet filter')).to.equal(true);
      expect(harness.ran('hook input priority 0')).to.equal(true);
    });

    it('drops new inbound traffic while keeping established sessions', () => {
      harness = shellHarness();
      Firewall.blockAllIngress();
      expect(harness.ran('flush chain inet filter input')).to.equal(true);
      expect(harness.ran('input ct state established,related counter accept')).to.equal(true);
      expect(harness.ran(`nft chain inet filter input '{ policy drop; }'`)).to.equal(true);
    });

    it('restores the input chain policy', () => {
      harness = shellHarness();
      Firewall.unblockAllIngress();
      expect(harness.ran(`nft chain inet filter input '{ policy accept; }'`)).to.equal(true);
      expect(harness.ran('flush chain inet filter input')).to.equal(true);
    });

    it('reads a comma separated TCP port list, and refuses any entry that is not a port', () => {
      expect(portListOf('80, 443,8080')).to.deep.equal([80, 443, 8080]);
      for (const ports of ['80,0', '65536', '80,abc', '', undefined])
        expect(() => portListOf(ports), `${ports}`).to.throw('[firewall] not a TCP port list');
    });

    it('changes no rule for an invalid port list', () => {
      harness = shellHarness();
      expect(() => Firewall.blockIngressPort('80,abc')).to.throw('not a TCP port list');
      expect(() => Firewall.unblockIngressPort('')).to.throw('not a TCP port list');
      expect(harness.calls).to.deep.equal([]);
    });

    it('inserts one drop per blocked port so the management path survives', () => {
      harness = shellHarness();
      Firewall.blockIngressPort('80,443');
      expect(harness.ran('insert rule inet filter input tcp dport 80 counter drop')).to.equal(true);
      expect(harness.ran('insert rule inet filter input tcp dport 443 counter drop')).to.equal(true);
      expect(harness.ran('policy drop')).to.equal(false);
    });

    it('withdraws the port rules by handle', () => {
      harness = shellHarness();
      Firewall.unblockIngressPort('443');
      expect(harness.ran('tcp dport 443 .*drop')).to.equal(true);
      expect(harness.ran('xargs -r -n1 nft delete rule inet filter input handle')).to.equal(true);
    });
  });

  describe('ip command firewall flags', () => {
    const dispatch = (options, ips = '192.0.2.10,192.0.2.11') =>
      Firewall.action(ips.split(',').filter(Boolean), options)?.();

    it('exposes the Firewall API on the CLI class', () => {
      expect(UnderpostFirewall.API).to.equal(Firewall);
    });

    it('sets no action without a firewall flag', () => {
      expect(Firewall.action(['192.0.2.10'], { dhcp: true })).to.equal(null);
    });

    it('refuses a ban flag without addresses, and a list with one bad address, before any change', () => {
      harness = shellHarness();
      expect(() => dispatch({ banIngressAdd: true }, '')).to.throw('[firewall] name the addresses');
      expect(() => dispatch({ banBothAdd: true }, '192.0.2.10,bad')).to.throw('not an IP address: bad');
      expect(harness.calls).to.deep.equal([]);
    });

    it('routes each per-IP ban action to its chain', async () => {
      for (const [option, expected] of [
        ['banIngressAdd', 'input ip saddr 192.0.2.10'],
        ['banEgressAdd', 'output ip daddr 192.0.2.10'],
      ]) {
        harness = shellHarness();
        await dispatch({ [option]: true });
        expect(harness.ran(expected), option).to.equal(true);
        harness.restore();
      }
      harness = undefined;
    });

    it('routes each unban action through the handle lookup', async () => {
      for (const option of ['banIngressRemove', 'banEgressRemove']) {
        harness = shellHarness();
        await dispatch({ [option]: true });
        expect(harness.ran('nft -a list chain'), option).to.equal(true);
        harness.restore();
      }
      harness = undefined;
    });

    it('bans and unbans both directions in one call', async () => {
      harness = shellHarness();
      await dispatch({ banBothAdd: true }, '192.0.2.10');
      expect(harness.ran('input ip saddr 192.0.2.10')).to.equal(true);
      expect(harness.ran('output ip daddr 192.0.2.10')).to.equal(true);
      harness.restore();

      harness = shellHarness();
      await dispatch({ banBothRemove: true }, '192.0.2.10');
      expect(harness.count('nft -a list chain')).to.equal(3);
    });

    it('routes the list and clear actions', async () => {
      harness = shellHarness([{ match: 'nft list chain', stdout: 'listing\n' }]);
      await dispatch({ banIngressList: true }, '');
      await dispatch({ banEgressList: true }, '');
      await dispatch({ banIngressClear: true }, '');
      await dispatch({ banEgressClear: true }, '');
      expect(harness.count('nft list chain')).to.equal(3);
      expect(harness.count('flush chain')).to.equal(3);
    });

    it('routes the whole-host and per-port controls', async () => {
      harness = shellHarness([{ match: 'nft list chain', code: 0, stdout: 'policy drop;\npolicy accept;\n' }]);
      await dispatch({ blockAllEgress: true }, '');
      await dispatch({ unblockAllEgress: true }, '');
      await dispatch({ blockAllIngress: true }, '');
      await dispatch({ unblockAllIngress: true }, '');
      await dispatch({ blockIngressPort: '80' }, '');
      await dispatch({ unblockIngressPort: '80' }, '');
      expect(harness.ran('tcp dport 80 counter drop')).to.equal(true);
      expect(harness.ran('xargs -r -n1 nft delete rule')).to.equal(true);
    });
  });
});
