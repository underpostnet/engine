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
