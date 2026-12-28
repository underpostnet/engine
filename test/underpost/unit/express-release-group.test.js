'use strict';

import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  releaseAccessProblems,
  releaseGroupOf,
  releaseNodesFactory,
  releaseScopeOf,
  runtimeDependencyProblems,
} from '../../../packages/underpost-cli/src/server/release/private-release.js';

const deployRoot = new URL('../../../deploy/', import.meta.url).pathname;
const hostLib = fs.readFileSync(path.join(deployRoot, 'lib/host.sh'), 'utf8');
const shipsStatic = fs.existsSync(new URL('../../../src/projects/static/catalog-static.js', import.meta.url));
const shipsCyberia = fs.existsSync(new URL('../../../src/projects/cyberia/catalog-cyberia.js', import.meta.url));
const GROUP = 'grp-20261222T000000000Z-abcdef';
const DEPLOYMENT = 'dep-20261222T000000000Z-abcdef';
const RELEASE = 'rel-20261222T000000000Z-abcdef';

// Each CLI call of the script lands in $CALLS; the stub answers the calls whose output the script reads. As the real
// check does, the state check refuses a target with an open deployment, the one of this run included.
const hostStub = `release_cli() {
  shift
  echo "$*" >> "$CALLS"
  case "$*" in
    "deployment group-plan"*) echo ${GROUP} ;;
    "deployment plan"*) echo ${DEPLOYMENT} ;;
    "deployment group-show"*) echo verified ;;
    *"--field artifacts.image.reference") echo localhost/dd-core@sha256:abc ;;
    *"--field state")
      if grep -q '^deployment recover' "$CALLS"; then echo failed-before-promotion; else echo "\${DEPLOYMENT_STATE:-promoted}"; fi ;;
    *"--field previous.deploymentId") [ -z "\${UNVERIFIED:-}" ] ;;
    "run sync"*)
      [ -z "\${CANCEL:-}" ] || kill -TERM $$
      [ -z "\${FAIL_SYNC:-}" ] ;;
  esac
}
prepare_release_host() { echo "prepare $2" >> "$CALLS"; }
cluster_placement() { :; }
cluster_flag() { echo --kubeadm; }
require_deploy_state() {
  echo "state $1" >> "$CALLS"
  ! grep -q '^deployment plan' "$CALLS"
}
serving_colour() { echo "\${SERVING:-}"; }
wait_for_http() { echo "probe $1" >> "$CALLS"; }
${hostLib.match(/^trap .* TERM$/m)[0]}
${hostLib.match(/^moved_traffic\(\) \{\n[\s\S]*?^\}$/m)[0]}
`;

/** Runs the generic release group script on stub libraries; returns its exit status and its CLI calls. */
const runGroup = (env = {}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'express-release-group-'));
  try {
    const engine = path.join(root, 'engine');
    fs.mkdirSync(path.join(root, 'lib/generic'), { recursive: true });
    fs.writeFileSync(path.join(root, 'lib/host.sh'), `ENGINE_ROOT=${engine}\n${hostStub}`);
    fs.writeFileSync(
      path.join(root, 'lib/github-actions-logging.sh'),
      'RUN_QUIET_NODE_TAG=[tag]\ndeploy_start() { :; }\ndeploy_step() { shift; "$@"; }\n',
    );
    fs.copyFileSync(path.join(deployRoot, 'lib/generic/release-group.sh'), path.join(root, 'lib/generic/script.sh'));
    fs.mkdirSync(path.join(engine, 'engine-private/conf/dd-core'), { recursive: true });
    fs.writeFileSync(
      path.join(engine, 'engine-private/conf/dd-core/conf.server.json'),
      JSON.stringify({
        'example.org': { '/': { redirect: 'https://www.example.org' } },
        'www.example.org': { '/': {}, '/single': { singleReplica: true, replicas: ['/r1'] } },
      }),
    );
    const calls = path.join(root, 'calls');
    fs.writeFileSync(calls, '');
    const run = spawnSync('bash', [path.join(root, 'lib/generic/script.sh')], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        CALLS: calls,
        DEPLOY_ID: 'dd-core',
        RELEASE_ID: RELEASE,
        RELEASE_OPERATION: 'op-20261222T000000000Z-abcdef',
        RESTORE_POINT: '20261222T000000Z-abcdef',
        RESTORE_POINT_VERIFIED_BY: 'operator',
        ...env,
      },
    });
    return {
      status: run.status,
      stderr: run.stderr,
      calls: fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean),
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

describe('the Express baseline of a private release', () => {
  it('runs the engine steps of its group in order, takes the traffic, then checks every public route', () => {
    const { status, stderr, calls } = runGroup();
    expect(status, stderr).toBe(0);
    const at = (text) => calls.findIndex((call) => call.includes(text));
    const order = [
      `prepare ${RELEASE}`,
      'state --sync',
      `deployment group-plan dd-core --env production --release ${RELEASE} --operation op-`,
      `deployment group-restore-point ${GROUP}`,
      `deployment plan dd-core --env production --channel private --group ${GROUP} --release ${RELEASE}`,
      'engine.resolved --begin',
      `deployment build ${DEPLOYMENT}`,
      'engine.distributed --done',
      `deployment configure ${DEPLOYMENT}`,
      'engine.candidate-ready --begin',
      `run sync --deploy-id dd-core --deployment ${DEPLOYMENT} --kubeadm`,
      'engine.candidate-ready --done',
      'engine.verified --begin',
      'probe https://example.org/',
      'probe https://www.example.org/',
      `deployment record ${DEPLOYMENT} --state verified`,
      'engine.verified --done',
      `deployment group-check ${GROUP}`,
    ].map(at);
    expect(
      order.every((index) => index >= 0),
      calls.join('\n'),
    ).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // A single-replica path runs as its own deployment.
    expect(calls.join('\n')).not.toContain('/single');
    expect(calls.find((call) => call.startsWith('run sync'))).toContain('--image-pull-policy Never --skip-full-build');
    // The deployment of this run is open until its verification: the state of the target is read before it only.
    expect(calls.filter((call) => call.startsWith('state '))).toEqual(['state --sync']);
    expect(calls.join('\n')).not.toMatch(/data\.|content\.|server\.|client\./);
  });

  it('passes the start of the target to the rollout', () => {
    const { calls } = runGroup({ DEPLOY_START: 'init', REPLICAS: '2' });
    expect(calls).toContain('state --init');
    expect(calls.find((call) => call.startsWith('run sync'))).toMatch(/--replicas 2 .*--skip-full-build --init$/);
  });

  it('records a restore point only when the deploy names one', () => {
    const { status, stderr, calls } = runGroup({ RESTORE_POINT: '', RESTORE_POINT_VERIFIED_BY: '' });
    expect(status, stderr).toBe(0);
    expect(calls.join('\n')).not.toContain('group-restore-point');
    expect(calls).toContain(`deployment record ${DEPLOYMENT} --state verified`);
  });

  it('routes back to the colour that served when the rollout fails, then closes its group', () => {
    const { status, calls } = runGroup({ FAIL_SYNC: '1', SERVING: 'blue' });
    expect(status).not.toBe(0);
    const tail = calls.slice(calls.findIndex((call) => call.startsWith('run sync')) + 1);
    expect(tail).toEqual([
      `deployment group-step ${GROUP} --step engine.candidate-ready --failed --error exit 1`,
      `deployment show ${DEPLOYMENT} --field state`,
      `deployment show ${DEPLOYMENT} --field previous.deploymentId`,
      `deployment show ${DEPLOYMENT} --field state`,
      `deployment record ${DEPLOYMENT} --state rollback-started --error 'exit 1 after the traffic switch'`,
      `run promote --deployment ${DEPLOYMENT} --rollback --recover --kubeadm`,
      `deployment show ${DEPLOYMENT} --field state`,
      `deployment record ${DEPLOYMENT} --state rolled-back`,
      `deployment group-recover ${GROUP}`,
    ]);
  });

  it('leaves the colour to an operator when no verified deployment proves the one that served', () => {
    const { status, calls } = runGroup({ FAIL_SYNC: '1', SERVING: 'blue', UNVERIFIED: '1' });
    expect(status).not.toBe(0);
    expect(calls.slice(-2)).toEqual([`deployment recover ${DEPLOYMENT}`, `deployment group-recover ${GROUP}`]);
    expect(calls.join('\n')).not.toMatch(/run promote|rollback-/);
  });

  it('routes nothing back when the deployment closed before its promotion', () => {
    for (const SERVING of ['', 'blue']) {
      const { status, calls } = runGroup({ FAIL_SYNC: '1', SERVING, DEPLOYMENT_STATE: 'failed-before-promotion' });
      expect(status).not.toBe(0);
      expect(calls.slice(calls.findIndex((call) => call.startsWith('run sync')) + 1)).toEqual([
        `deployment group-step ${GROUP} --step engine.candidate-ready --failed --error exit 1`,
        `deployment show ${DEPLOYMENT} --field state`,
        `deployment group-recover ${GROUP}`,
      ]);
    }
  });

  it('records the end of a cancelled deploy, and routes nothing back before the promotion', () => {
    for (const SERVING of ['', 'blue']) {
      const { status, calls } = runGroup({ CANCEL: '1', SERVING, DEPLOYMENT_STATE: 'configured' });
      expect(status).toBe(143);
      expect(calls.slice(calls.findIndex((call) => call.startsWith('run sync')) + 1)).toEqual([
        `deployment group-step ${GROUP} --step engine.candidate-ready --failed --error exit 143`,
        `deployment show ${DEPLOYMENT} --field state`,
        `deployment recover ${DEPLOYMENT}`,
        `deployment show ${DEPLOYMENT} --field state`,
        `deployment group-recover ${GROUP}`,
      ]);
    }
  });

  it('refuses a content release flag before it changes anything', () => {
    for (const env of [{ SKIP_CONTENT_RELEASE: '1' }, { DISCARD_LIVE_CHANGES: 'active' }]) {
      const { status, stderr, calls } = runGroup(env);
      expect(status).toBe(1);
      expect(stderr).toContain('dd-core carries no content release');
      expect(calls).toEqual([]);
    }
  });
});

describe('the access of a release to its target', () => {
  const account = (nodeId, unixUsername, role, scope, fields = {}) => ({
    nodeId,
    unixUsername,
    grants: [{ role, scope }],
    ...fields,
  });
  const importer = (nodeId, deployIds, fields) =>
    account(nodeId, 'underpost-import', 'private-release-importer', { deployIds, nodeIds: [nodeId] }, fields);
  const FLEET = [
    { nodeName: 'control', role: 'control' },
    { nodeName: 'worker-a', role: 'worker' },
    { nodeName: 'worker-b', role: 'worker' },
    { nodeName: 'hv-0', role: 'hypervisor' },
    { nodeName: 'desk', role: 'workstation' },
  ];
  const problems = (deployId, importers, nodes = ['worker-a', 'worker-b', 'control']) =>
    releaseAccessProblems({
      deployId,
      nodes,
      controlNode: 'control',
      fleet: FLEET,
      policy: {
        principals: [
          {
            id: 'service:fleet-sync',
            accounts: [
              account('control', 'root', 'private-release-deployer', {
                deployIds: ['dd-shop'],
                environments: ['production'],
              }),
            ],
          },
          { id: 'service:release-importer', accounts: importers },
        ],
      },
    });

  it('needs the importer of every node of the placement but the control node, which imports its own images', () => {
    expect(problems('dd-shop', [importer('worker-a', ['dd-shop']), importer('worker-b', ['dd-shop'])])).toEqual([]);
    expect(problems('dd-shop', [importer('worker-a', ['dd-shop']), importer('worker-b', ['dd-other'])])).toEqual([
      'underpost-import@worker-b: deployIds dd-shop is outside the private-release-importer grant',
    ]);
  });

  it('takes a hypervisor, which imports for its VMs, and names a node that can import no image', () => {
    expect(problems('dd-shop', [importer('hv-0', ['dd-shop'])], ['hv-0'])).toEqual([]);
    expect(problems('dd-shop', [importer('desk', ['dd-shop'])], ['desk'])).toEqual([
      'underpost-import@desk: node role workstation lacks release-import',
    ]);
  });

  it('names a node with no active binding, and a deploy that the control node cannot deploy', () => {
    expect(problems('dd-shop', [importer('worker-a', ['dd-shop'], { status: 'revoked' })], ['worker-a'])).toEqual([
      'underpost-import@worker-a: no active binding in the policy',
    ]);
    expect(problems('dd-new', [importer('worker-a', ['dd-new'])], ['worker-a'])).toEqual([
      'root@control: deployIds dd-new is outside the private-release-deployer grant',
    ]);
  });
});

describe('the release group of a deploy', () => {
  it('carries the engine alone for a deploy with no product catalog', async () => {
    const core = await releaseGroupOf('dd-core');
    expect(core.components).toEqual([]);
    expect(releaseScopeOf(['engine'], core)).toEqual(['engine']);
  });

  it.skipIf(!shipsCyberia)('carries the data and content steps for Cyberia', async () => {
    const cyberia = await releaseGroupOf('dd-cyberia');
    expect(releaseScopeOf(['engine', 'server', 'client'], cyberia)).toEqual([
      'engine',
      'server',
      'client',
      'data',
      'content',
    ]);
  });

  it('reaches the workload nodes, and the Release Job nodes only for a group that runs a Release Job', () => {
    const placement = { workloads: ['worker-a', 'worker-b'], releases: ['control-a'] };
    const core = { components: [] };
    const cyberia = { components: ['data', 'content'] };
    const of = (deployId, group, workloadNodes = placement.workloads, releases = placement.releases) =>
      releaseNodesFactory({ deployId, group, workloadNodes, jobNodesOf: () => releases });
    expect(of('dd-core', core)).toEqual({ workloadNodes: ['worker-a', 'worker-b'], nodes: ['worker-a', 'worker-b'] });
    // The release Jobs run on another node, which takes the images and no pod of the workload.
    expect(of('dd-cyberia', cyberia, ['worker-b'])).toEqual({
      workloadNodes: ['worker-b'],
      nodes: ['worker-b', 'control-a'],
    });
    expect(of('dd-core', core, ['worker-b'])).toEqual({ workloadNodes: ['worker-b'], nodes: ['worker-b'] });
    expect(() => of('dd-cyberia', cyberia, ['worker-b'], [])).toThrow('names no node of its Release Jobs');
  });

  it('names each runtime dependency block, and each field or sealed key it lacks', () => {
    const server = {
      'www.app.test': {
        '/': {
          db: { provider: 'mongoose', host: 'env:DB_HOST', name: 'app', password: 'env:DB_PASSWORD' },
          valkey: { host: 'env:VALKEY_HOST:valkey-service', port: 'env:VALKEY_PORT:int:6379' },
          mailer: { sender: { email: 'env:MAIL_FROM' }, transport: { host: 'smtp.app.test', port: 587 } },
        },
      },
      'app.test': { '/': { redirect: 'https://www.app.test' } },
      'api.app.test': { '/': { valkey: { host: '' } } },
    };
    expect(runtimeDependencyProblems({ server, keys: ['DB_HOST', 'DB_PASSWORD', 'MAIL_FROM'] })).toEqual({
      problems: ['api.app.test/ valkey names no host, port'],
      dependencies: ['www.app.test/ db', 'www.app.test/ valkey', 'www.app.test/ mailer', 'api.app.test/ valkey'],
    });
    expect(runtimeDependencyProblems({ server, keys: ['DB_HOST'] }).problems).toEqual([
      'www.app.test/ db reads DB_PASSWORD: the sealed environment has no value',
      'www.app.test/ mailer reads MAIL_FROM: the sealed environment has no value',
      'api.app.test/ valkey names no host, port',
    ]);
  });

  it.skipIf(!shipsStatic)('releases the static workload as its image only', async () => {
    expect(releaseScopeOf(['engine'], await releaseGroupOf('dd-static'))).toEqual(['engine']);
  });

  it('refuses a deploy whose catalog declares no release group', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-group-'));
    try {
      fs.mkdirSync(path.join(root, 'src/projects/ledger'), { recursive: true });
      fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}\n');
      fs.writeFileSync(
        path.join(root, 'src/projects/ledger/catalog-ledger.js'),
        "export default { schemaVersion: 1, displayName: 'Ledger' };\n",
      );
      await expect(releaseGroupOf('dd-ledger', { root })).rejects.toThrow('declares no release group');
    } finally {
      fs.rmSync(root, { recursive: true });
    }
  });

  it('refuses a release group that names an unknown step component', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-group-'));
    try {
      fs.mkdirSync(path.join(root, 'src/projects/ledger'), { recursive: true });
      fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}\n');
      fs.writeFileSync(
        path.join(root, 'src/projects/ledger/catalog-ledger.js'),
        'export default { schemaVersion: 1, displayName: "Ledger", ' +
          "capabilities: { releaseGroup: { components: ['data', 'ledger'] } } };\n",
      );
      await expect(releaseGroupOf('dd-ledger', { root })).rejects.toThrow('names no step component ledger');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
