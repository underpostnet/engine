// The deploy of one approved private release starts engine CLI processes, and the control node decides each again for
// the binding of the request. The role `private-release-deployer` alone allows every command line of the release
// scripts, inside the scope of the request, and no command that makes, approves or builds a release.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import { invocationOperations } from '../../../packages/underpost-cli/src/cli/auth.js';
import { resolveInvocation } from '../../../packages/underpost-cli/src/cli/index.js';
import { decide } from '../../../packages/underpost-cli/src/server/auth/authorization.js';
import { planDeployment } from '../../../packages/underpost-cli/src/server/release/deployment-descriptor.js';
import { lifecycleRoot } from '../../../packages/underpost-cli/src/server/release/lifecycle.js';
import { planGroup } from '../../../packages/underpost-cli/src/server/release/release-group.js';

const NODE = 'control-01';
const DEPLOY_ID = 'dd-cyberia';
// The names of the records of one deploy in a command line; `records` holds the id of each.
const [ENGINE, SERVER, CLIENT, GROUP] = ['ENGINE', 'SERVER', 'CLIENT', 'GROUP'];
const RELEASE = 'rel-20261207T120000000Z-abcdef';
const target = `--deploy-id ${DEPLOY_ID} --env production`;

/** The command lines of the release scripts, as release-group.sh runs them in production. */
const COMMANDS = [
  `private-release deploy ${RELEASE} --expect-plan x --restore-point a --restore-point-verified-by b --replicas 1 --init`,
  `private-release verify ${RELEASE}`,
  `private-release show ${RELEASE} --field checkouts`,
  'host load',
  `namespace env ${target}`,
  `app load --env production --args deploy-id=${DEPLOY_ID}`,
  `run deploy-state ${target} --init`,
  `deployment group-plan ${DEPLOY_ID} --env production --release ${RELEASE} --operation op-20261207T120000000Z-abcdef --engine-first`,
  `deployment group-restore-point ${GROUP} --reference a --verified-by b`,
  `deployment group-step ${GROUP} --step engine.resolved --begin`,
  `deployment group-check ${GROUP}`,
  `deployment group-show ${GROUP} --field state`,
  `deployment group-recover ${GROUP}`,
  `deployment plan ${DEPLOY_ID} --env production --channel private --instances mmo-server,mmo-client --group ${GROUP}`,
  `deployment plan ${DEPLOY_ID} --env production --channel private --instance mmo-server --group ${GROUP}`,
  `deployment plan ${DEPLOY_ID} --env production --channel private --instance mmo-client --group ${GROUP}`,
  `deployment recover ${DEPLOY_ID} --instance mmo-server`,
  ...[ENGINE, SERVER, CLIENT].flatMap((id) => [
    `deployment record ${id} --state verified`,
    `deployment build ${id} --ssh-key-path k`,
    `deployment show ${id} --field state`,
    `deployment configure ${id}`,
    `deployment recover ${id}`,
  ]),
  `pwa bundle push --deploy-id ${DEPLOY_ID} --split 20 --release r1 --image x`,
  `pwa bundle verify --deploy-id ${DEPLOY_ID} --bundle x`,
  `pwa bundle prune --deploy-id ${DEPLOY_ID} --bundle x`,
  `source-release job runtime-indexes ${target} --scope data-release --image x --deployment ${ENGINE} -- runtime-indexes`,
  'source-release workspace r1 --record {} --store /y',
  `source-release workspace r1 --private-release ${RELEASE} --source cyberia-content`,
  `private-release host-operation ${RELEASE} --host-operation validate-domains`,
  'source-release prune r1',
  `run sync --deploy-id ${DEPLOY_ID} --deployment ${ENGINE} --replicas 1 --kubeadm --init --skip-full-build`,
  `run promote --deployment ${ENGINE} --rollback --recover --kubeadm`,
  `run instance --kubeadm --replicas 1 --deployment ${SERVER} --deploy-id ${DEPLOY_ID} --instance-id mmo-server`,
  `run instance-promote --deployment ${SERVER}`,
  `run instance --kubeadm --replicas 1 --deployment ${CLIENT} --deploy-id ${DEPLOY_ID} --instance-id mmo-client`,
  `run instance-promote --deployment ${CLIENT} --rollback --recover`,
  // The manifests `run sync` renders and applies for the colour of its deployment.
  `deploy --kubeadm --replicas 1 --versions green --build-manifest --sync --deployment ${ENGINE} ${DEPLOY_ID} production`,
  `deploy --kubeadm --replicas 1 --versions green --disable-update-proxy --deployment ${ENGINE} ${DEPLOY_ID} production`,
];

const records = {};
let stateRoot;
const previousStateHome = process.env.XDG_STATE_HOME;

beforeAll(() => {
  stateRoot = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'release-deployer-'));
  process.env.XDG_STATE_HOME = stateRoot;
  const plan = (params) => planDeployment({ env: 'production', channel: 'private', ...params }).deploymentId;
  const instance = (family) =>
    plan({
      deployId: `${DEPLOY_ID}-${family}`,
      component: { kind: 'instance', workload: DEPLOY_ID, family, instances: [family] },
    });
  Object.assign(records, {
    [ENGINE]: plan({ deployId: DEPLOY_ID }),
    [SERVER]: instance('mmo-server'),
    [CLIENT]: instance('mmo-client'),
    [GROUP]: planGroup({ deployId: DEPLOY_ID, env: 'production' }).groupId,
  });
  fs.outputJsonSync(nodePath.join(lifecycleRoot(), 'releases', DEPLOY_ID, 'production', RELEASE, 'plan.json'), {
    deployId: DEPLOY_ID,
  });
});

afterAll(() => {
  if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = previousStateHome;
  fs.removeSync(stateRoot);
});

/** The decisions of one command line under a request; `requested` narrows the scope of the request. */
const decisions = async (line, requested = {}) => {
  const invocation = await resolveInvocation(line.split(' ').map((word) => records[word] ?? word));
  const scope = {
    deployIds: [DEPLOY_ID],
    environments: ['production'],
    instanceIds: ['mmo-server', 'mmo-client'],
    nodeIds: [NODE],
  };
  const binding = { id: 'b', status: 'active', grants: [{ role: 'private-release-deployer', scope }] };
  return invocationOperations({ ...invocation, node: NODE }).map(({ operation, scope: wanted, unclassified }) =>
    decide({
      operation,
      scope: wanted,
      unclassified,
      actor: {
        kind: 'account',
        principalId: 'service:fleet-sync',
        binding,
        reasons: [],
        delegation: { requestId: 'r', scope: { deployIds: [DEPLOY_ID], environments: ['production'], ...requested } },
      },
      executor: { nodeRole: 'control' },
      freshness: { current: true, revision: 1, confirmedAt: new Date().toISOString() },
      now: new Date(),
    }),
  );
};

describe('the role private-release-deployer', () => {
  it.each(COMMANDS)('allows %s', async (line) => {
    const decided = await decisions(line);
    expect(decided.length).toBeGreaterThan(0);
    for (const { operation, decision, reasons } of decided)
      expect(`${decision} ${operation}: ${reasons}`).toMatch(/^allow/);
  });

  it.each([
    `private-release plan ${DEPLOY_ID} --workload-node w`,
    `private-release build ${RELEASE}`,
    `private-release transfer ${RELEASE}`,
    `deployment prune-apply ${DEPLOY_ID} --env production`,
    'secret setup --env production',
    'deployment plan dd-core --env production',
  ])('denies %s', async (line) => {
    expect((await decisions(line)).some(({ decision }) => decision === 'deny')).toBe(true);
  });

  it('keeps a request of one instance family off the deployment of another', async () => {
    const requested = { instanceIds: ['mmo-server'] };
    const decided = async (line) => (await decisions(line, requested)).map(({ decision }) => decision);
    for (const command of ['deployment record', 'deployment configure', 'run instance-promote --deployment']) {
      expect(await decided(`${command} ${SERVER}`), command).toEqual(['allow']);
      expect(await decided(`${command} ${CLIENT}`), command).toEqual(['deny']);
    }
  });

  it('covers every engine command the release scripts run in production', () => {
    const scripts = [
      'dd-cyberia/release-group.sh',
      'dd-cyberia/sync-deploy.sh',
      'lib/host.sh',
      'lib/content-release.sh',
      'lib/instance-release.sh',
    ].map((path) => fs.readFileSync(new URL(`../../../deploy/${path}`, import.meta.url), 'utf8'));
    const code = scripts
      .join('\n')
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');
    const commands = new Set(
      [...code.matchAll(/node bin ((?:pwa bundle|[a-z-]+) [a-z-]+)/g)]
        .map(([, words]) => words)
        .concat(
          [
            ...code.matchAll(
              /(?:\bgroup|\binstance_deployment|\bdeployment) (group-[a-z-]+|build|configure|record|recover|show|verify|plan) /g,
            ),
          ].map(([, verb]) => `deployment ${verb}`),
        ),
    );
    // Another environment than production runs these.
    const development = ['app apply', 'source-release repository', 'run pull', 'run install'];
    const covered = COMMANDS.map((line) => line.split(' '));
    expect(
      [...commands].filter(
        (words) =>
          !development.includes(words) &&
          !covered.some((line) => line.slice(0, words.split(' ').length).join(' ') === words),
      ),
    ).toEqual([]);
  });
});
