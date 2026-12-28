/**
 * Port forwards from the host to the Services or Pods of a namespace, and the development path proxy in front of them.
 * @module packages/underpost-cli/src/server/ops/port-forward.js
 * @namespace PortForward
 */

import fs from 'fs-extra';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { shellExec } from '../runtime/process.js';
import {
  exposePartialMatchesFactory,
  exposePortListFactory,
  exposePortPlanFactory,
  exposeTcpPortsFactory,
} from '../runtime/conf.js';
import Underpost from '../../index.js';

const logger = loggerFactory(import.meta);

/** The TCP ports a matched resource declares; a Pod with no Service ports gives its container ports. */
const declaredPortsFactory = (kindType, namespace) => (resource) => {
  const declared = exposeTcpPortsFactory(resource);
  if (kindType !== 'pod' || declared.length > 0) return declared;
  const pod = JSON.parse(
    shellExec(`kubectl get pod ${resource.NAME} -n ${namespace} -o json`, { stdout: true, silent: true }),
  );
  return (pod.spec?.containers || [])
    .flatMap((container) => container.ports || [])
    .map(({ containerPort }) => parseInt(containerPort))
    .filter((port) => Number.isInteger(port) && port > 0);
};

/**
 * Forwards host ports to the Services that match the fragments, else to the Pods that match. The order of the
 * fragments sets the order of the resources; the port lists pair with that order.
 * @param {object} params
 * @param {string[]} params.fragments - Literal fragments of Service or Pod names.
 * @param {string} params.namespace - The namespace of the resources.
 * @param {string} [params.containerPorts] - Comma-separated destination ports.
 * @param {string} [params.hostPorts] - Comma-separated host ports.
 * @returns {Array<{kindType: string, name: string, localPort: number, remotePort: number}>} The forward plan.
 * @memberof PortForward
 */
const forwardPorts = ({ fragments, namespace, containerPorts = '', hostPorts = '' }) => {
  if (!/^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/.test(namespace))
    throw new Error(`Invalid Kubernetes namespace: ${namespace}`);
  let kindType = 'svc';
  let resources = exposePartialMatchesFactory(Underpost.kubectl.get('', kindType, namespace), fragments);
  if (resources.length === 0) {
    kindType = 'pod';
    resources = exposePartialMatchesFactory(Underpost.kubectl.get('', 'pods', namespace), fragments);
  }
  if (resources.length === 0)
    throw new Error(`No Service or Pod partially matching '${fragments.join(',')}' in namespace '${namespace}'`);
  const plan = exposePortPlanFactory({
    resources,
    kindType,
    containerPorts: exposePortListFactory(containerPorts, '--expose-container-ports'),
    hostPorts: exposePortListFactory(hostPorts, '--expose-host-ports'),
    portsOf: declaredPortsFactory(kindType, namespace),
  });
  logger.info('Kubernetes port-forward plan', { namespace, matches: fragments, plan });
  for (const { kindType: kind, name, localPort, remotePort } of plan)
    shellExec(`kubectl port-forward -n ${namespace} ${kind}/${name} ${localPort}:${remotePort}`, {
      async: true,
      ...(Number(localPort) < 1024 ? { privileged: `binds the host port ${localPort}` } : {}),
    });
  return plan;
};

/**
 * Starts the development path proxy of a deployment in front of a forward plan. The deployment `PORT` is the base
 * port; with none, the first forwarded port less one.
 * @param {object} params
 * @param {string} params.deployId
 * @param {string} params.env
 * @param {Array<{localPort: number}>} params.plan - The forward plan.
 * @param {boolean} [params.tls]
 * @memberof PortForward
 */
const startPathProxy = ({ deployId, env, plan, tls = false }) => {
  const envFile = `./engine-private/conf/${deployId}/.env.${env}`;
  const declared = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8').match(/^PORT=(\d+)/m) : null;
  const basePort = declared ? parseInt(declared[1]) : plan[0].localPort - 1;
  shellExec(
    `NODE_ENV=${env} PORT=${basePort} DEV_PROXY_PORT_OFFSET=0 node src/proxy proxy ${deployId} ${env}${tls ? ' tls' : ''}`,
    { async: true },
  );
};

export { forwardPorts, startPathProxy };
