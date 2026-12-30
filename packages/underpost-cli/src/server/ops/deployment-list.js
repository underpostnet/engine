/**
 * The deployment list: each Deployment of the deploy ids `engine-private/deploy/dd.routes` declares, and whether it
 * serves. It reads the same inventory as the traffic report and probes no URL.
 * @module packages/underpost-cli/src/server/ops/deployment-list.js
 * @namespace DeploymentList
 */

import { COLOURS } from '../rollout/runner-input.js';
import {
  deploymentReadinessFactory,
  readFailuresFactory,
  readTrafficInventory,
  readyServicesFactory,
} from './traffic-report.js';

/**
 * The columns of the list.
 * @constant {Readonly<Object<string, string>>}
 * @memberof DeploymentList
 */
const DEPLOYMENT_COLUMNS = Object.freeze({
  deployId: 'DEPLOY-ID',
  kind: 'KIND',
  deployment: 'DEPLOYMENT',
  state: 'STATE',
  reason: 'REASON',
  ready: 'READY',
  image: 'IMAGE',
  hosts: 'HOSTS',
});

/** The images of the containers of a Deployment. */
const imagesOf = (item) => (item?.spec?.template?.spec?.containers ?? []).map(({ image }) => image).join(',');

/**
 * One row for each colour of a declared deployment that exists or takes the traffic, else one `absent` row. With
 * `undeclared`, also one for each Deployment of the environment that no declared deploy id owns.
 *
 * `state` is `active` when the Deployment takes the traffic and has a ready endpoint. `reason` is `serving`,
 * `not-ready` (it takes the traffic without a ready endpoint), `standby` (the other colour takes it), `unrouted` (no
 * colour takes it), `absent` (declared, and not in the cluster) or `undeclared`.
 * @param {object} params
 * @param {{rows: object[], lists: object}} params.inventory - A result of {@link TrafficReport.readTrafficInventory}.
 * @param {string} params.env
 * @param {boolean} [params.undeclared]
 * @returns {Array<{deployId: string, kind: string, deployment: string, colour: string, state: string, reason: string,
 *   ready: string, image: string, hosts: string[]}>}
 * @memberof DeploymentList
 */
const deploymentRowsFactory = ({ inventory: { rows, lists }, env, undeclared = false }) => {
  const itemOf = new Map(lists.deployments.map((item) => [item.metadata?.name, item]));
  const rowOf = (deployment, fields) => ({
    deployId: '',
    kind: '',
    deployment,
    colour: COLOURS.find((colour) => deployment.endsWith(`-${colour}`)) ?? '',
    ready: deploymentReadinessFactory(itemOf.get(deployment)).replicas,
    image: imagesOf(itemOf.get(deployment)),
    hosts: [],
    ...fields,
  });

  // One deployment serves several hosts: the inventory has one row for each.
  const declared = new Map();
  for (const { deployment, deployId, kind, host, traffic, serving } of rows) {
    const entry = declared.get(deployment) ?? { deployId, kind, hosts: [], traffic: '', serving: false };
    declared.set(deployment, {
      ...entry,
      hosts: [...new Set([...entry.hosts, host])],
      traffic: entry.traffic || traffic,
      serving: entry.serving || serving,
    });
  }
  const list = [...declared].flatMap(([base, { deployId, kind, hosts, traffic, serving }]) => {
    const colours = COLOURS.filter((colour) => colour === traffic || itemOf.has(`${base}-${colour}`));
    if (!colours.length) return [rowOf(base, { deployId, kind, hosts, state: 'inactive', reason: 'absent' })];
    return colours.map((colour) => {
      const active = colour === traffic && serving;
      const reason = active ? 'serving' : colour === traffic ? 'not-ready' : traffic ? 'standby' : 'unrouted';
      return rowOf(`${base}-${colour}`, { deployId, kind, hosts, state: active ? 'active' : 'inactive', reason });
    });
  });
  if (!undeclared) return list;

  const readyServices = readyServicesFactory(lists.endpointSlices);
  const served = new Set(
    lists.services
      .filter((service) => readyServices.has(service.metadata?.name))
      .map((service) => service.spec?.selector?.app),
  );
  const coloured = new RegExp(`^(.+-${env})-(?:${COLOURS.join('|')})$`);
  return [
    ...list,
    ...[...itemOf.keys()]
      .filter((name) => coloured.test(name) && !declared.has(name.match(coloured)[1]))
      .map((name) => rowOf(name, { state: served.has(name) ? 'active' : 'inactive', reason: 'undeclared' })),
  ];
};

/**
 * Reads the deployment list of one environment ({@link deploymentRowsFactory}).
 * @param {object} params - The parameters of {@link TrafficReport.readTrafficInventory}, with `env` for `envs`.
 * @param {string} params.env
 * @param {boolean} [params.undeclared]
 * @returns {Promise<object[]>}
 * @throws {Error} When a cluster read failed: a list with unknown states is no list.
 * @memberof DeploymentList
 */
const listDeployments = async ({ env, undeclared = false, ...params }) => {
  const inventory = await readTrafficInventory({ ...params, envs: [env], probe: false });
  const failures = readFailuresFactory(inventory.reads);
  if (failures.length)
    throw Object.assign(new Error(`The cluster gives no complete answer: ${failures.join('; ')}`), { expected: true });
  return deploymentRowsFactory({ inventory, env, undeclared });
};

/**
 * The bounds of a container log read: the default and largest line count, and the longest follow.
 * @constant {Readonly<{tail: number, maxTail: number, followMs: number}>}
 * @memberof DeploymentList
 */
const DEPLOYMENT_LOG_LIMITS = Object.freeze({ tail: 100, maxTail: 10000, followMs: 15 * 60 * 1000 });

/**
 * The kubectl arguments that read the containers of one Deployment of the list. It reads nothing.
 * @param {object} params
 * @param {object[]} params.rows - The rows of {@link deploymentRowsFactory}.
 * @param {string} params.deployment - A DEPLOYMENT of the rows.
 * @param {string|number} [params.tail] - The last lines of each container; {@link DEPLOYMENT_LOG_LIMITS} otherwise.
 * @param {boolean} [params.follow] - Also print the new lines, for {@link DEPLOYMENT_LOG_LIMITS} at most.
 * @returns {{deployId: string, args: string[]}} The deploy id of the row, and the arguments without the namespace.
 * @throws {Error} When the rows hold no such Deployment, it is absent, or the line count is not in its bounds.
 * @memberof DeploymentList
 */
const deploymentLogRequestFactory = ({ rows, deployment, tail = DEPLOYMENT_LOG_LIMITS.tail, follow = false }) => {
  const refuse = (message) => Object.assign(new Error(message), { expected: true });
  const row = rows.find((candidate) => candidate.deployment === deployment);
  if (!row || row.reason === 'absent') {
    const names = rows.filter(({ reason }) => reason !== 'absent').map((candidate) => candidate.deployment);
    throw refuse(`${deployment} is not a Deployment of the list: ${names.join(', ') || 'it has none'}`);
  }
  const lines = Number(tail);
  if (!Number.isInteger(lines) || lines < 1 || lines > DEPLOYMENT_LOG_LIMITS.maxTail)
    throw refuse(`--tail takes a whole number from 1 to ${DEPLOYMENT_LOG_LIMITS.maxTail}, not ${tail}`);
  return {
    deployId: row.deployId,
    args: [
      'logs',
      `deployment/${deployment}`,
      '--all-containers',
      '--prefix',
      `--tail=${lines}`,
      ...(follow ? ['--follow'] : []),
    ],
  };
};

export {
  DEPLOYMENT_COLUMNS,
  DEPLOYMENT_LOG_LIMITS,
  deploymentLogRequestFactory,
  deploymentRowsFactory,
  listDeployments,
};
