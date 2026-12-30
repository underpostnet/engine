// Unit: the power state of the physical nodes for MAAS: the answer of its script, its service and the MAAS parameters.

import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MAAS_POWER,
  convergePowerService,
  powerCommandOf,
  powerParametersOf,
  powerScriptOf,
} from '../../../packages/underpost-cli/src/server/provisioning/maas-power.js';

const SERVER = '192.0.2.10';
const NODES = [
  { nodeId: 'node-w', address: '192.0.2.50' },
  { nodeId: 'node-x.lan', address: '192.0.2.51' },
];

describe('the power state of the physical nodes in MAAS', () => {
  let root;
  let host;

  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-power-'));
    // Only node-w replies to the echo.
    fs.writeFileSync(nodePath.join(root, 'ping'), '#!/bin/bash\n[ "${@: -1}" = 192.0.2.50 ]\n', { mode: 0o755 });
    const file = (name) => nodePath.join(root, name);
    host = {
      power: { socket: file('power.socket'), service: file('power@.service'), script: file('sbin/power') },
      commands: [],
      fails: false,
      run: (command, args) => {
        host.commands.push([command, ...args].join(' '));
        return host.fails ? { code: 1, stderr: 'the address is in use' } : { code: 0, stderr: '' };
      },
    };
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const ask = (line, remote = SERVER) => {
    // systemd runs the script as a file: `bash -c` with a socket as input also reads the startup file of the account.
    const script = nodePath.join(root, 'answer');
    fs.writeFileSync(script, powerScriptOf({ server: SERVER, nodes: NODES }), { mode: 0o755 });
    const { stdout } = spawnSync(script, [], {
      input: `${line} HTTP/1.1\r\nHost: ${SERVER}\r\nSystem_Id: abc123\r\n\r\n`,
      // The path of a test directory can hold a colon, which splits PATH.
      cwd: root,
      env: { PATH: '.:/usr/bin:/bin', REMOTE_ADDR: remote },
      encoding: 'utf8',
    });
    const [head, body] = stdout.split('\r\n\r\n');
    expect(head).toContain(`Content-Length: ${body.length}`);
    return { code: Number(head.split(' ')[1]), body: JSON.parse(body) };
  };

  it('answers running for a node that replies, and unknown for one that does not', () => {
    expect(ask('GET /node-w')).toEqual({ code: 200, body: { status: 'running' } });
    expect(ask('GET /node-x.lan')).toEqual({ code: 200, body: { status: 'unknown' } });
  });

  it('refuses a start or a stop, an unknown node and another host', () => {
    expect(ask('POST /node-w').code).toBe(501);
    expect(ask('GET /node-y').code).toBe(400);
    expect(ask('GET /node-w', '192.0.2.99').code).toBe(403);
    expect(() => powerScriptOf({ server: SERVER, nodes: [{ nodeId: 'a) b', address: '192.0.2.50' }] })).toThrow(
      'is no node name with an IPv4 address',
    );
  });

  it('restarts the socket for a change only, and removes it with its last node', () => {
    const converge = (nodes) => convergePowerService({ server: SERVER, nodes, host });
    const { name, port } = MAAS_POWER;
    expect(converge(NODES)).toEqual({ service: name, nodes: ['node-w', 'node-x.lan'], changed: true });
    expect(host.commands.splice(0)).toEqual([
      'systemctl daemon-reload',
      `systemctl enable ${name}`,
      `systemctl restart ${name}`,
    ]);
    expect(fs.statSync(host.power.script).mode & 0o777).toBe(0o755);
    expect(fs.readFileSync(host.power.socket, 'utf8')).toContain(`ListenStream=${SERVER}:${port}\nAccept=yes`);
    expect(converge(NODES).changed).toBe(false);
    expect(host.commands.splice(0)).toEqual([`systemctl enable ${name}`, `systemctl start ${name}`]);
    expect(converge([])).toBeNull();
    expect(Object.values(host.power).filter((file) => fs.existsSync(file))).toEqual([]);
    host.fails = true;
    expect(() => converge(NODES)).toThrow('the address is in use');
  });

  it('gives MAAS the address of its host, and no command for parameters that it holds', () => {
    const parameters = powerParametersOf({ nodeId: 'node-w', server: SERVER });
    const url = `http://${SERVER}:${MAAS_POWER.port}/node-w`;
    const command = powerCommandOf({ systemId: 'abc123', parameters, held: {} });
    expect(command).toMatch(/^machine update abc123 power_type=webhook /);
    expect(command).toContain(`power_parameters_power_query_uri=${url} `);
    expect(powerCommandOf({ systemId: 'abc123', parameters, held: { ...parameters, power_user: '' } })).toBe('');
    // The MAAS driver reads an answer with these two expressions.
    expect('{"status":"running"}').toMatch(new RegExp(parameters.power_on_regex));
    expect('{"status":"unknown"}').not.toMatch(
      new RegExp(`${parameters.power_on_regex}|${parameters.power_off_regex}`),
    );
  });
});
