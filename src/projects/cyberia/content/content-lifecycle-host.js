/**
 * What the content lifecycle monitor knows of a workstation that only the host knows: its node identity and the
 * capabilities of its role, its WireGuard tunnel, and its live Development Sandbox sessions with a check of each
 * forward. `cyberia content lifecycle observe` prints it; the runtime reads it through that command and imports none
 * of the host modules.
 * @module src/projects/cyberia/content/content-lifecycle-host.js
 * @namespace CyberiaContentLifecycleHost
 */

import os from 'node:os';
import { NODE_CAPABILITIES, hostAddressesFactory, tunnelAddressFactory } from '@underpostnet/runtime/edge';
import { edgeState, sandboxState } from '../stack/underpost-cli.js';

/** Whether the tunnel address of this host is up; a host off the WireGuard network has none. */
const tunnelState = ({ context, contextError }) => {
  if (!context) return { up: false, message: `This host is not on the WireGuard network: ${contextError}` };
  const address = tunnelAddressFactory(context.address);
  return hostAddressesFactory().has(address)
    ? { up: true, address }
    : { up: false, message: `The tunnel address ${address} is not on this host: bring the WireGuard tunnel up` };
};

/**
 * The host facts of this workstation.
 * @param {{database?: string}} [params] - `<host>:<port>` of the development database, to find the sandbox
 *   forward that serves it.
 * @returns {Promise<{node: Object, capabilities: string[], tunnel: Object, sessions: Object[], served: ?Object}>}
 *   `served` names the session and forward that serve the database.
 * @memberof CyberiaContentLifecycleHost
 */
export async function observeHost({ database = '' } = {}) {
  const edge = edgeState();
  const { nodeName = '', role = '', peerId = '' } = edge.identity;
  const [host, port = '27017'] = database.split(':');
  const sandbox = sandboxState({ probe: true, ...(host ? { serving: { host, port } } : {}) });
  const sessions = sandbox.sessions.map(({ sandboxId, startedAt, descriptor, forwards }) => ({
    sandboxId,
    startedAt,
    descriptor,
    forwards,
  }));
  return {
    node: { hostname: os.hostname(), nodeName, role, peerId },
    capabilities: [...(NODE_CAPABILITIES[role] ?? [])],
    tunnel: tunnelState(edge),
    sessions,
    served: sandbox.serving,
  };
}
