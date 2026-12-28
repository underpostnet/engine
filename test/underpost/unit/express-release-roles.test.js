// The roles of a private release of an Express deploy with no instances: the deployer runs every command line of the
// generic release script inside a scope with no instance, and a human approver approves a plan but deploys nothing.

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
const DEPLOY_ID = 'dd-core';
// The names of the records of one deploy in a command line; `records` holds the id of each.
const [ENGINE, GROUP] = ['ENGINE', 'GROUP'];
const RELEASE = 'rel-20261222T120000000Z-abcdef';
const target = `--deploy-id ${DEPLOY_ID} --env production`;

/** The command lines of the generic release script, as it runs them in production. */
const COMMANDS = [
  `private-release deploy ${RELEASE} --expect-plan x --restore-point a --restore-point-verified-by b --replicas 1 --init`,
  `private-release verify ${RELEASE}`,
  `private-release show ${RELEASE} --field checkouts`,
  'host load',
  `namespace env ${target}`,
  `app load --env production --args deploy-id=${DEPLOY_ID}`,
  `run deploy-state ${target} --init`,
  `deployment group-plan ${DEPLOY_ID} --env production --release ${RELEASE} --operation op-20261222T120000000Z-abcdef`,
  `deployment group-restore-point ${GROUP} --reference a --verified-by b`,
  `deployment group-step ${GROUP} --step engine.resolved --begin`,
  `deployment group-check ${GROUP}`,
  `deployment group-show ${GROUP} --field state`,
  `deployment group-recover ${GROUP}`,
  `deployment plan ${DEPLOY_ID} --env production --channel private --group ${GROUP} --release ${RELEASE}`,
  `deployment record ${ENGINE} --state verified`,
  `deployment build ${ENGINE} --ssh-key-path k`,
  `deployment show ${ENGINE} --field state`,
  `deployment configure ${ENGINE}`,
  `deployment recover ${ENGINE}`,
  // An operator closes a stopped release that serves.
  `deployment show ${DEPLOY_ID} --field deploymentId`,
  `deployment record ${ENGINE} --state failed-before-promotion --error routes-checked`,
  `deployment group-recover ${DEPLOY_ID} --state failed-before-promotion --error routes-checked`,
  `run sync --deploy-id ${DEPLOY_ID} --deployment ${ENGINE} --replicas 1 --kubeadm --deploy-id-cron-jobs none ` +
    '--image-pull-policy Never --skip-full-build --init',
  `run promote --deployment ${ENGINE} --rollback --recover --kubeadm`,
  `deploy --kubeadm --replicas 1 --versions green --build-manifest --sync --deployment ${ENGINE} ${DEPLOY_ID} production`,
  `deploy --kubeadm --replicas 1 --versions green --disable-update-proxy --deployment ${ENGINE} ${DEPLOY_ID} production`,
];

const records = {};
let stateRoot;
const previousStateHome = process.env.XDG_STATE_HOME;

beforeAll(() => {
  stateRoot = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'express-release-roles-'));
  process.env.XDG_STATE_HOME = stateRoot;
  Object.assign(records, {
    [ENGINE]: planDeployment({ env: 'production', channel: 'private', deployId: DEPLOY_ID }).deploymentId,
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

/** The decisions of one command line for one principal that holds one role on dd-core in production. */
const decisions = async (
  line,
  {
    principalId = 'service:fleet-sync',
    role = 'private-release-deployer',
    scope = { deployIds: [DEPLOY_ID], environments: ['production'], nodeIds: [NODE] },
  } = {},
) => {
  const invocation = await resolveInvocation(line.split(' ').map((word) => records[word] ?? word));
  const binding = { id: 'b', status: 'active', grants: [{ role, scope }] };
  return invocationOperations({ ...invocation, node: NODE }).map(({ operation, scope: wanted, unclassified }) =>
    decide({
      operation,
      scope: wanted,
      unclassified,
      actor: {
        kind: 'account',
        principalId,
        binding,
        reasons: [],
        delegation: { requestId: 'r', scope: { deployIds: [DEPLOY_ID], environments: ['production'] } },
      },
      executor: { nodeRole: 'control' },
      freshness: { current: true, revision: 1, confirmedAt: new Date().toISOString() },
      now: new Date(),
    }),
  );
};

const denied = async (line, actor) => (await decisions(line, actor)).some(({ decision }) => decision === 'deny');

describe('the private release roles of an Express deploy with no instances', () => {
  it.each(COMMANDS)('lets the deployer run %s', async (line) => {
    const decided = await decisions(line);
    expect(decided.length).toBeGreaterThan(0);
    for (const { operation, decision, reasons } of decided)
      expect(`${decision} ${operation}: ${reasons}`).toMatch(/^allow/);
  });

  it('lets the deployer run them with the grant it shares with a deploy that has instances', async () => {
    const scope = {
      deployIds: ['dd-core', 'dd-cyberia'],
      environments: ['production'],
      instanceIds: ['mmo-client', 'mmo-server'],
      nodeIds: [NODE],
    };
    for (const line of COMMANDS)
      for (const { operation, decision, reasons } of await decisions(line, { scope }))
        expect(`${decision} ${operation}: ${reasons}`, line).toMatch(/^allow/);
  });

  it.each([
    `private-release plan ${DEPLOY_ID}`,
    `private-release approve ${RELEASE}`,
    `private-release build ${RELEASE}`,
    `private-release transfer ${RELEASE}`,
    'secret setup --env production',
    'deployment plan dd-cyberia --env production',
  ])('denies the deployer %s', async (line) => {
    expect(await denied(line)).toBe(true);
  });

  it('lets a human approver approve a plan, and deploy nothing', async () => {
    const approver = { principalId: 'user:operator', role: 'private-release-approver' };
    expect(await denied(`private-release approve ${RELEASE}`, approver)).toBe(false);
    for (const line of [COMMANDS[0], `private-release build ${RELEASE}`, `deployment configure ${ENGINE}`])
      expect(await denied(line, approver), line).toBe(true);
  });

  it('covers every engine command the generic release script runs in production', () => {
    const code = ['lib/generic/release-group.sh', 'lib/host.sh']
      .map((path) => fs.readFileSync(new URL(`../../../deploy/${path}`, import.meta.url), 'utf8'))
      .join('\n')
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');
    const commands = new Set(
      [...code.matchAll(/node bin ([a-z-]+ [a-z-]+)/g), ...code.matchAll(/\bcli ([a-z-]+ [a-z-]+)/g)]
        .map(([, words]) => words)
        .concat(
          [...code.matchAll(/\bdeployment (group-[a-z-]+|build|configure|record|recover|show|plan) /g)].map(
            ([, verb]) => `deployment ${verb}`,
          ),
        ),
    );
    // Another environment than production runs these.
    const development = ['source-release repository', 'run install'];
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
