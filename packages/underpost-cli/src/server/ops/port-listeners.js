/**
 * The processes that listen on the TCP ports of this host.
 * @module packages/underpost-cli/src/server/ops/port-listeners.js
 * @namespace PortListeners
 */

import { shellExec } from '../runtime/process.js';

/**
 * Parses port ranges: `4001` is one port, `4001+2` is 4001 to 4003.
 * @param {string|number|Array<string|number>} ports - Comma-separated ranges, or a list of them.
 * @returns {number[]}
 * @memberof PortListeners
 */
const portRangesFactory = (ports) =>
  (Array.isArray(ports) ? ports : `${ports}`.split(','))
    .map((range) => `${range}`.trim())
    .filter(Boolean)
    .flatMap((range) => {
      const [first, offset = '0'] = range.split('+');
      const port = Number(first);
      const count = Number(offset);
      if (!Number.isInteger(port) || port < 1 || port > 65535 || !Number.isInteger(count) || count < 0)
        throw Object.assign(new Error(`Not a port range: ${range}`), { expected: true });
      return Array.from({ length: count + 1 }, (_, index) => port + index);
    });

/**
 * Kills each process that listens on one of the ports. A port with no listener is no error.
 * @param {string|number|Array<string|number>} ports - See {@link portRangesFactory}.
 * @returns {number[]} The ports.
 * @memberof PortListeners
 */
const stopPortListeners = (ports) => {
  const list = portRangesFactory(ports);
  for (const port of list)
    shellExec(`PIDS=$(lsof -t -i:${port}); [ -n "$PIDS" ] && kill -9 $PIDS || true`, {
      silentOnError: true,
      privileged: `stops the processes that listen on port ${port}`,
    });
  return list;
};

export { portRangesFactory, stopPortListeners };
