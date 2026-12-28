// The network tables of `underpost ip --tables`: the rows of the NAT table, and a table that was not read.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Ip, NETWORK_TABLES, natFlowRows } from '../../../packages/underpost-cli/src/server/network/ip.js';
import { shellHarness } from '../../support/shell-harness.js';

const NAT = `table ip nat {
	chain PREROUTING {
		type nat hook prerouting priority dstnat; policy accept;
		tcp dport 443 counter packets 12 bytes 720 dnat to 10.0.0.2:443
		udp dport 51820 counter packets 0 bytes 0 dnat to 10.0.0.3:51820
	}
	chain POSTROUTING {
		type nat hook postrouting priority srcnat; policy accept;
		oifname "eno1" counter packets 7 bytes 420 masquerade
		ip saddr 10.8.0.0/24 counter packets 3 bytes 180 snat to 192.168.1.2
	}
}`;

describe('the rows of the NAT table', () => {
  it('gives one row for each rule that counted a packet, with its chain, type and target', () => {
    expect(natFlowRows(NAT)).toEqual([
      ['PREROUTING', 'DNAT', '10.0.0.2:443', '12', '720'],
      ['POSTROUTING', 'MASQUERADE', 'N/A', '7', '420'],
      ['POSTROUTING', 'SNAT', '192.168.1.2', '3', '180'],
    ]);
  });

  it('gives no row for a table with no rule, or for no text', () => {
    expect(natFlowRows('table ip nat {\n}')).toEqual([]);
    expect(natFlowRows()).toEqual([]);
    expect(natFlowRows(null)).toEqual([]);
  });
});

describe('ip --tables', () => {
  const NAT_TABLE = NETWORK_TABLES.find(({ source }) => source);
  let harness;
  const exitCode = process.exitCode;

  afterEach(() => {
    harness.restore();
    vi.restoreAllMocks();
    process.exitCode = exitCode;
  });

  it('reads each table once and changes nothing: the NAT table is the one read as root', () => {
    harness = shellHarness([{ match: NAT_TABLE.source, stdout: NAT }]);
    const printed = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(Ip.tables()).toEqual({ printed: NETWORK_TABLES.map(({ title }) => title), unread: [] });
    expect(harness.calls).toHaveLength(NETWORK_TABLES.length);
    expect(harness.calls.filter((call) => call.includes('sudo'))).toHaveLength(1);
    expect(harness.calls.filter((call) => /\b(add|delete|flush|replace|insert)\b/.test(call))).toEqual([]);
    const [table] = printed.mock.calls.at(-1);
    expect(table.split('\n')[0].split(/\s+/)).toEqual(NAT_TABLE.columns.split(' '));
    expect(table.split('\n')).toHaveLength(4);
    expect(process.exitCode).toBe(exitCode);
  });

  it('names a table it cannot read and sets exit code 3: it prints no empty table in its place', () => {
    harness = shellHarness([{ match: NAT_TABLE.source, code: 1, stderr: 'sudo: a password is required\nmore' }]);
    const printed = vi.spyOn(console, 'log').mockImplementation(() => {});
    const result = Ip.tables();
    expect(result.unread).toEqual([NAT_TABLE.title]);
    expect(result.printed).not.toContain(NAT_TABLE.title);
    expect(printed.mock.calls.flat().join('\n')).not.toContain(NAT_TABLE.columns.split(' ')[0]);
    expect(process.exitCode).toBe(3);
  });
});
