/**
 * The power state of the physical nodes in MAAS. No node has a power controller, and MAAS shows `unknown` for the power
 * type `manual`. Each live node has the power type `webhook` instead: MAAS asks a service of its own host, which answers
 * `running` when the node replies to an ICMP echo. The service reads only: it refuses to start or stop a node.
 * @module packages/underpost-cli/src/server/provisioning/maas-power.js
 * @namespace MaasPower
 */

import { isIP } from 'node:net';
import { systemdUnitFactory } from '../ops/systemd.js';
import { convergeHostService, removeHostService } from './host-service.js';

/** The socket that systemd listens on, the service of one request, its script and the port. */
const MAAS_POWER = Object.freeze({
  name: 'underpost-maas-power.socket',
  socket: '/etc/systemd/system/underpost-maas-power.socket',
  service: '/etc/systemd/system/underpost-maas-power@.service',
  // SELinux gives this directory a label that systemd executes.
  script: '/usr/local/sbin/underpost-maas-power',
  port: 9119,
});

const refusal = (message) => Object.assign(new Error(`[maas-power] ${message}`), { expected: true, code: 3 });

/**
 * The script that answers one HTTP request on its standard input. A node with no reply is `unknown`: a cable fault and a
 * node that is off look the same.
 * @param {{server: string, nodes: Array<{nodeId: string, address: string}>}} params - `server`: the address of this host.
 * @returns {string}
 * @memberof MaasPower
 */
const powerScriptOf = ({ server, nodes }) => {
  for (const { nodeId, address } of nodes)
    if (!/^[a-z0-9][a-z0-9.-]*$/i.test(nodeId) || isIP(`${address}`) !== 4)
      throw refusal(`'${nodeId}' at '${address}' is no node name with an IPv4 address`);
  return [
    '#!/bin/bash',
    '# Written by Underpost: gives MAAS the power state of the physical nodes.',
    'answer() {',
    "  printf 'HTTP/1.1 %s\\r\\nContent-Type: application/json\\r\\nContent-Length: %s\\r\\nConnection: close\\r\\n\\r\\n%s' \\",
    '    "$1" "${#2}" "$2"',
    '  exit 0',
    '}',
    "IFS=' ' read -r -t 5 method path _ || exit 0",
    'while IFS= read -r -t 5 line && [ -n "${line%$\'\\r\'}" ]; do :; done',
    `[ "$REMOTE_ADDR" = '${server}' ] || answer '403 Forbidden' '{"error":"only MAAS of this host reads the state"}'`,
    `[ "$method" = GET ] || answer '501 Not Implemented' '{"error":"a person starts and stops this node"}'`,
    'case "$path" in',
    ...[...nodes]
      .sort((a, b) => a.nodeId.localeCompare(b.nodeId))
      .map(({ nodeId, address }) => `  /${nodeId}) address=${address} ;;`),
    // MAAS reads the body of a 404 as a state.
    `  *) answer '400 Bad Request' '{"error":"no live node has this name"}' ;;`,
    'esac',
    'state=unknown',
    'ping -n -q -c 3 -i 0.3 -W 1 "$address" >/dev/null 2>&1 && state=running',
    `answer '200 OK' "{\\"status\\":\\"$state\\"}"`,
    '',
  ].join('\n');
};

const powerSocketOf = (server) =>
  systemdUnitFactory({
    sections: {
      Unit: { Description: 'Underpost power state of the physical nodes for MAAS' },
      // FreeBind lets the socket listen before the network has its address.
      Socket: { ListenStream: `${server}:${MAAS_POWER.port}`, Accept: 'yes', FreeBind: 'yes' },
      Install: { WantedBy: 'sockets.target' },
    },
  });

const powerServiceOf = (script) =>
  systemdUnitFactory({
    sections: {
      Unit: { Description: 'Underpost power state of one physical node for MAAS' },
      Service: {
        ExecStart: script,
        StandardInput: 'socket',
        StandardOutput: 'socket',
        StandardError: 'journal',
        DynamicUser: 'yes',
        RuntimeMaxSec: 15,
      },
    },
  });

/**
 * Brings the power service of this host to the live nodes. It goes when no node needs it.
 * @param {{server: string, nodes: Array<{nodeId: string, address: string}>, host: {run: Function, power: {socket: string,
 *   service: string, script: string}}}} params - `host.power`: the files of the service.
 * @returns {{service: string, nodes: string[], changed: boolean}|null} Null when no node needs it.
 * @memberof MaasPower
 */
const convergePowerService = ({ server, nodes, host: { run, power } }) => {
  const { name } = MAAS_POWER;
  const { socket, service, script } = power;
  if (!nodes.length) {
    removeHostService({ name, unit: socket, files: [socket, service, script], run, refusal });
    return null;
  }
  const files = {
    [script]: { text: powerScriptOf({ server, nodes }), mode: 0o755 },
    [service]: { text: powerServiceOf(script) },
    [socket]: { text: powerSocketOf(server) },
  };
  const changed = convergeHostService({ name, files, run, refusal });
  return { service: name, nodes: nodes.map(({ nodeId }) => nodeId).sort(), changed };
};

/**
 * The MAAS power parameters of a node. The URL has the address of the MAAS host: a rack controller asks only for the
 * power controllers that are on one of its subnets.
 * @param {{nodeId: string, server: string}} params
 * @returns {Record<string, string>}
 * @memberof MaasPower
 */
const powerParametersOf = ({ nodeId, server }) => {
  const url = `http://${server}:${MAAS_POWER.port}/${nodeId}`;
  return {
    power_on_uri: url,
    power_off_uri: url,
    power_query_uri: url,
    power_on_regex: 'running',
    power_off_regex: 'stopped',
    power_verify_ssl: 'n',
  };
};

/**
 * The MAAS command that gives a machine its power parameters.
 * @param {{systemId: string, parameters: Record<string, string>, held: object|null}} params - `held`:
 *   `machine power-parameters` of the machine.
 * @returns {string} Empty when the machine holds them.
 * @memberof MaasPower
 */
const powerCommandOf = ({ systemId, parameters, held }) => {
  const entries = Object.entries(parameters);
  if (entries.every(([name, value]) => held?.[name] === value)) return '';
  const values = entries.map(([name, value]) => `power_parameters_${name}=${value}`);
  return `machine update ${systemId} power_type=webhook ${values.join(' ')}`;
};

export { MAAS_POWER, convergePowerService, powerCommandOf, powerParametersOf, powerScriptOf };
