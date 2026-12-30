'use strict';

import { expect } from 'chai';
import axios from 'axios';
import dns from 'node:dns';
import os from 'node:os';
import { Ip, UnderpostIp } from '../../../../packages/underpost-cli/src/server/network/ip.js';
import { shellHarness } from '../../../support/shell-harness.js';

// The suite replaces the shell, HTTP and DNS resolver boundaries: it asserts the
// command vector and the branch that produced it, never the host's real network.
const IFACE = 'eth-fixture';
const ROUTE_ROUTE = { match: 'ip route', stdout: `${IFACE}\n` };

describe('host IP addresses', () => {
  let harness;

  afterEach(() => {
    harness?.restore();
    harness = undefined;
    vi.restoreAllMocks();
  });

  describe('host interface discovery', () => {
    it('reads the default route interface with logging suppressed', () => {
      harness = shellHarness([ROUTE_ROUTE]);
      expect(Ip.getDefaultNetworkInterface()).to.equal(IFACE);
      expect(harness.ran('grep default')).to.equal(true);
    });

    it('returns the IPv4 address bound to the default interface', () => {
      harness = shellHarness([ROUTE_ROUTE]);
      vi.spyOn(os, 'networkInterfaces').mockReturnValue({
        [IFACE]: [
          { family: 'IPv6', address: 'fe80::1', mac: 'aa:bb:cc:dd:ee:ff' },
          { family: 'IPv4', address: '10.0.0.8', mac: 'aa:bb:cc:dd:ee:ff' },
        ],
      });
      expect(Ip.getLocalIPv4Address()).to.equal('10.0.0.8');
    });

    it('returns null when the default interface is not present', () => {
      harness = shellHarness([ROUTE_ROUTE]);
      vi.spyOn(os, 'networkInterfaces').mockReturnValue({});
      expect(Ip.getLocalIPv4Address()).to.equal(null);
      expect(Ip.getMainInterfaceMac()).to.equal(null);
    });

    it('returns null when the interface carries no IPv4 address', () => {
      harness = shellHarness([ROUTE_ROUTE]);
      vi.spyOn(os, 'networkInterfaces').mockReturnValue({
        [IFACE]: [{ family: 'IPv6', address: 'fe80::1', mac: '00:11:22:33:44:55' }],
      });
      expect(Ip.getLocalIPv4Address()).to.equal(null);
    });

    it('reads the MAC off the first entry of the default interface', () => {
      harness = shellHarness([ROUTE_ROUTE]);
      vi.spyOn(os, 'networkInterfaces').mockReturnValue({
        [IFACE]: [{ family: 'IPv4', address: '10.0.0.8', mac: '00:11:22:33:44:55' }],
      });
      expect(Ip.getMainInterfaceMac()).to.equal('00:11:22:33:44:55');
    });

    it('resolves the public IP from the configured plain-IP endpoint', async () => {
      const get = vi.spyOn(axios, 'get').mockResolvedValue({ data: '203.0.113.9' });
      process.env.HTTP_PLAIN_IP_URL = 'https://ip.fixture.test';
      try {
        expect(await Ip.getPublicIp()).to.equal('203.0.113.9');
        expect(get.mock.calls[0][0]).to.equal('https://ip.fixture.test');
      } finally {
        delete process.env.HTTP_PLAIN_IP_URL;
      }
    });

    it('falls back to ipify when no endpoint is configured', async () => {
      const get = vi.spyOn(axios, 'get').mockResolvedValue({ data: '198.51.100.4' });
      expect(await Ip.getPublicIp()).to.equal('198.51.100.4');
      expect(get.mock.calls[0][0]).to.equal('https://api.ipify.org');
    });

    it('resolves null instead of throwing when the lookup fails synchronously', async () => {
      vi.spyOn(axios, 'get').mockImplementation(() => {
        throw new Error('offline');
      });
      expect(await Ip.getPublicIp()).to.equal(null);
    });

    it('resolves null when the lookup rejects', async () => {
      vi.spyOn(axios, 'get').mockRejectedValue(new Error('getaddrinfo ENOTFOUND api.ipify.org'));
      expect(await Ip.getPublicIp()).to.equal(null);
    });

    it('reports connectivity from a DNS lookup', async () => {
      const lookup = vi
        .spyOn(dns, 'lookup')
        .mockImplementation((domain, options, done) =>
          done(domain === 'resolves.fixture' ? null : new Error('ENOTFOUND')),
        );
      expect(await Ip.isInternetConnection('resolves.fixture')).to.equal(true);
      expect(await Ip.isInternetConnection('missing.fixture')).to.equal(false);
      expect(await Ip.isInternetConnection()).to.equal(false);
      expect(lookup.mock.calls.map(([domain]) => domain)).to.deep.equal([
        'resolves.fixture',
        'missing.fixture',
        'google.com',
      ]);
    });
  });

  describe('ip command', () => {
    const dispatch = (options, ips = '') => Ip.callback(ips, options);

    it('exposes the Ip API on the CLI class', () => {
      expect(UnderpostIp.API).to.equal(Ip);
    });

    it('prints the MAC of the main interface', async () => {
      harness = shellHarness([ROUTE_ROUTE]);
      vi.spyOn(os, 'networkInterfaces').mockReturnValue({
        [IFACE]: [{ family: 'IPv4', address: '10.0.0.8', mac: '00:11:22:33:44:55' }],
      });
      expect(await dispatch({ mac: true })).to.equal('00:11:22:33:44:55');
    });

    it('prints the DHCP address when asked for the local one', async () => {
      harness = shellHarness([ROUTE_ROUTE]);
      vi.spyOn(os, 'networkInterfaces').mockReturnValue({
        [IFACE]: [{ family: 'IPv4', address: '10.0.0.8', mac: '00:11:22:33:44:55' }],
      });
      expect(await dispatch({ dhcp: true })).to.equal('10.0.0.8');
    });

    it('prints the network tables, and reads the NAT table through the privilege boundary', async () => {
      harness = shellHarness([]);
      expect(await dispatch({ tables: true })).to.deep.equal({
        printed: ['Interfaces and links', 'IP addresses', 'Kernel routing table', 'Active NAT flows'],
        unread: [],
      });
      expect(harness.calls).to.have.length(4);
      for (const rows of ['ip -br link show', 'ip -br addr show', 'ip route show'])
        expect(harness.calls.some((command) => command.startsWith('(echo') && command.includes(rows))).to.equal(true);
      const nat = harness.calls.find((command) => command.includes('nft list table ip nat'));
      expect(nat.startsWith("'sudo'"), nat).to.equal(true);
      expect(nat).to.not.include('sudo nft');
    });

    it('prints the public address by default', async () => {
      vi.spyOn(axios, 'get').mockResolvedValue({ data: '203.0.113.9' });
      expect(await dispatch({})).to.equal('203.0.113.9');
    });

    it('reports an address it cannot resolve on stderr, prints nothing on stdout and sets exit code 3', async () => {
      vi.spyOn(axios, 'get').mockRejectedValue(new Error('getaddrinfo ENOTFOUND api.ipify.org'));
      const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
      const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
      const previous = process.exitCode;
      try {
        expect(await dispatch({})).to.equal(null);
        expect(process.exitCode).to.equal(3);
        expect(stdout.mock.calls).to.deep.equal([]);
        expect(stderr.mock.calls[0][0]).to.equal('[ip] the public address is unavailable');
      } finally {
        process.exitCode = previous;
      }
    });

    it('runs a firewall flag as its firewall action and prints no address', async () => {
      harness = shellHarness();
      const get = vi.spyOn(axios, 'get');
      await dispatch({ banIngressAdd: true }, '192.0.2.10');
      expect(harness.ran('input ip saddr 192.0.2.10 counter drop')).to.equal(true);
      expect(get.mock.calls.length).to.equal(0);
    });
  });
});
