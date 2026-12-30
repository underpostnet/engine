import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const deployRoot = new URL('../../../deploy/', import.meta.url).pathname;

// A step prints the host command it would run; every other library function does nothing.
const libraryStub = `ENGINE_ROOT=/engine DEPLOY_SSH_KEY_PATH=key CYBERIA_API_ORIGIN=https://api RUN_QUIET_NODE_TAG=[tag]
deploy_step() { shift; "$@"; }
cluster_placement() { UNDERPOST_NAMESPACE_WORKLOADS=default; UNDERPOST_NAMESPACE_PLATFORM=default; }
sudo() { case "\${@: -1}" in *"deployment plan"*) echo dep-20261206T000000000Z-abcdef ;; *) printf '%s\\n' "\${@: -1}" ;; esac; }
engine_shell() { sudo -n -- /bin/bash -lc "$@"; }
command_not_found_handle() { return 0; }
`;

/** Runs a deploy script on the stub libraries, with `entry` in place of `main`, and returns its output. */
const run = (script, env, entry = 'main') => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-replicas-'));
  try {
    fs.mkdirSync(path.join(root, 'lib'));
    for (const library of ['github-actions-logging.sh', 'host.sh', 'release-sources.sh', 'content-release.sh'])
      fs.writeFileSync(path.join(root, 'lib', library), library === 'github-actions-logging.sh' ? libraryStub : '');
    fs.copyFileSync(path.join(deployRoot, 'lib/instance-release.sh'), path.join(root, 'lib/instance-release.sh'));
    const target = path.join(root, script);
    fs.mkdirSync(path.dirname(target));
    const source = fs.readFileSync(path.join(deployRoot, script), 'utf8');
    fs.writeFileSync(target, source.replace(/^main "\$@"$/m, entry));
    return spawnSync('bash', [target], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } }).stdout;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

const runnerCommand = (output, runner) => output.split('\n').find((line) => line.includes(`node bin run ${runner} `));

const DEPLOYMENT = 'dep-20261206T000000000Z-abcdef';

describe('a Cyberia deploy renders the pod count REPLICAS sets', () => {
  it.each(['cyberia-server/deploy.sh', 'cyberia-client/deploy.sh'])(
    '%s passes it to run instance; unset, the runner keeps the count of the colour that serves',
    (script) => {
      expect(runnerCommand(run(script, { REPLICAS: '3' }), 'instance')).toMatch(/ --replicas 3 /);
      const kept = runnerCommand(run(script, {}), 'instance');
      expect(kept).toMatch(/ --deploy-id dd-cyberia /);
      expect(kept).not.toMatch(/--replicas/);
    },
  );

  it('sync-deploy passes it to run sync; unset, the runner keeps the count of the colour that serves', () => {
    const script = 'dd-cyberia/sync-deploy.sh';
    const env = { DEPLOY_IMAGE: 'engine:1' };
    expect(runnerCommand(run(script, { ...env, REPLICAS: '3' }, 'stage_rollout'), 'sync')).toMatch(/ --replicas 3 /);
    const kept = runnerCommand(run(script, env, 'stage_rollout'), 'sync');
    expect(kept).toMatch(/ --deploy-id dd-cyberia /);
    expect(kept).not.toMatch(/--replicas|--versions|--image /);
  });

  it.each(['cyberia-server/deploy.sh', 'cyberia-client/deploy.sh'])(
    '%s closes a stopped rollout of the family only for a recover start',
    (script) => {
      expect(runnerCommand(run(script, { DEPLOY_START: 'recover' }), 'instance')).toMatch(/ --recover/);
      for (const env of [{}, { DEPLOY_START: 'init', REPLICAS: '1' }])
        expect(runnerCommand(run(script, env), 'instance')).not.toMatch(/--recover|--init/);
    },
  );

  it('sync-deploy routes back to the previous colour of its deployment, with no pod count', () => {
    const script = 'dd-cyberia/sync-deploy.sh';
    const revert = `DEPLOYMENT_ID=${DEPLOYMENT}\nRELEASE_STATE=switched\nPREVIOUS_COLOUR=blue\ntrap 'revert_release 1' EXIT\nfalse`;
    const command = runnerCommand(run(script, { DEPLOY_IMAGE: 'engine:1', REPLICAS: '3' }, revert), 'promote');
    expect(command).toMatch(
      new RegExp(
        ` node bin run promote --deployment ${DEPLOYMENT} --rollback --recover --kubeadm --timeout-response 10000ms$`,
      ),
    );
  });
});

describe('the order of an engine deploy follows its start', () => {
  const stages = ['rollout', 'readiness', 'content_candidate', 'promotion'];
  const order = (env, served) => {
    const entry = [
      'require_deploy_state() { echo "state $*"; }',
      'engine_first() { [ "$1" != sync ]; }',
      `curl() { return ${served ? 0 : 1}; }`,
      'for stage in sources install plan build configuration runtime_indexes bundle_retention; do',
      '  eval "stage_$stage() { :; }"',
      'done',
      ...stages.map((stage) => `stage_${stage}() { echo "${stage} served=$SERVER_SERVED"; }`),
      'trap - EXIT',
      'main',
    ].join('\n');
    return run('dd-cyberia/sync-deploy.sh', { RELEASE_ID: 'rel-1', ...env }, entry)
      .split('\n')
      .filter((line) => /^state |served=/.test(line));
  };

  it('builds the content candidate before the rollout while a colour serves', () => {
    expect(order({}, true)).toEqual([
      'state --sync',
      'content_candidate served=1',
      'rollout served=1',
      'readiness served=1',
      'promotion served=1',
    ]);
  });

  it('rolls the engine out first when no colour serves, and waits for no game server', () => {
    for (const start of ['init', 'recover'])
      expect(order({ DEPLOY_START: start }, false), start).toEqual([
        `state --${start}`,
        'rollout served=0',
        'readiness served=0',
        'content_candidate served=0',
        'promotion served=0',
      ]);
    // The release group chose the order when it was planned.
    expect(order({ DEPLOY_START: 'recover', ENGINE_FIRST: '0' }, true)[1]).toBe('content_candidate served=1');
  });
});

describe('a failed first deploy', () => {
  it('restores no route: the descriptor of the engine waits for an operator', () => {
    const entry = [
      `DEPLOYMENT_ID=${DEPLOYMENT}`,
      'RELEASE_STATE=promoting',
      'CONTENT_RELEASE_ID=r1',
      'content_release_job() { echo "job $*"; }',
      'deployment() { echo "deployment $*"; }',
      "trap 'revert_release 1' EXIT",
      'false',
    ].join('\n');
    const output = run('dd-cyberia/sync-deploy.sh', { DEPLOY_START: 'init' }, entry);
    expect(output.split('\n').filter((line) => /^deployment |^job |run promote/.test(line))).toEqual([
      'deployment recover',
    ]);
  });

  it.each([
    { state: 'applied', previous: '', done: 'record --state failed-before-promotion' },
    { state: 'ready', previous: 'blue', done: 'record --state failed-before-promotion' },
    { state: 'promoted', previous: '', done: 'recover' },
    { state: 'promoted', previous: 'blue', done: 'record --state rollback-started' },
  ])('closes an instance family that is $state with previous colour "$previous"', ({ state, previous, done }) => {
    const entry = [
      `INSTANCE_DEPLOYMENT_ID=${DEPLOYMENT}`,
      'INSTANCE_ID=mmo-server',
      'INSTANCE_STAGE=promotion',
      'instance_deployment() {',
      `  case "$*" in "show --field state") echo ${state} ;;`,
      `    "show --field rollout.instances.mmo-server.previous") echo "${previous}" ;;`,
      '    *) echo "deployment $*" ;;',
      '  esac',
      '}',
      'trap finish_instance_deployment EXIT',
      'false',
    ].join('\n');
    const output = run('cyberia-server/deploy.sh', {}, entry);
    expect(output.split('\n').find((line) => line.startsWith('deployment '))).toContain(`deployment ${done}`);
  });
});
