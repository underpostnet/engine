import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const SOURCE = readFileSync(new URL('../../../deploy/dd-cyberia/sync-deploy.sh', import.meta.url), 'utf8');
const stage = (name) => SOURCE.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, 'm'))[0];

describe('engine rollout startup', () => {
  it.each([
    { bundleMode: 0, replicas: '' },
    { bundleMode: 1, replicas: '3' },
  ])(
    'syncs its deployment, which gives the pod its command, with bundle mode $bundleMode',
    ({ bundleMode, replicas }) => {
      const rendered = spawnSync(
        'bash',
        [
          '-c',
          `set -eu
      DEPLOY_ID=dd-cyberia BUNDLE_MODE=${bundleMode} DEPLOYMENT_ID=dep-1 CANDIDATE_COLOUR=green PREVIOUS_COLOUR=blue
      ENGINE_ROOT=/engine ROUTING_FLAGS="--kubeadm" REPLICAS=${replicas} DEPLOY_SSH_KEY_PATH=key IMAGE_PULL_POLICY=Always
      group_step() { printf 'group:%s\n' "$*"; }
      deployment() { printf 'deployment:%s\n' "$*"; }
      deploy_step() { shift; "$@"; }
      sudo() { printf 'sync:%s\n' "\${@: -1}" | tr -s ' \n' ' '; printf '\n'; }
      ${stage('stage_rollout')}
      stage_rollout`,
        ],
        { encoding: 'utf8' },
      );
      expect(rendered.status, rendered.stderr).toBe(0);
      const [group, record, sync, verify] = rendered.stdout.trim().split('\n');
      expect(group).toBe('group:engine.candidate-ready begin');
      expect(record).toBe('deployment:record --state applied --colour green --previous-colour blue');
      expect(verify).toBe('deployment:verify --colour green');
      expect(sync.trim()).toBe(
        'sync:cd /engine && node bin run sync --deploy-id dd-cyberia --deployment dep-1 ' +
          `${replicas ? `--replicas ${replicas} ` : ''}--kubeadm --deploy-id-cron-jobs none --ssh-key-path key ` +
          `--image-pull-policy Always${bundleMode ? ' --skip-full-build' : ''}`,
      );
      // The deployment gives the image and the pod command: the script gives none.
      expect(sync).not.toMatch(/--cmd|--image |--env /);
    },
  );

  it.each([
    { env: 'production', bundleMode: 0, status: 1 },
    { env: 'production', bundleMode: 1, status: 0 },
    { env: 'development', bundleMode: 0, status: 0 },
  ])('a $env deploy with bundle mode $bundleMode exits $status', ({ env, bundleMode, status }) => {
    const checked = spawnSync(
      'bash',
      ['-c', `DEPLOY_ENV=${env} BUNDLE_MODE=${bundleMode}; ${stage('require_bundle_mode')}; require_bundle_mode`],
      { encoding: 'utf8' },
    );
    expect(checked.status).toBe(status);
    if (status) expect(checked.stderr).toMatch(/a production pod never builds the client/);
  });
});
