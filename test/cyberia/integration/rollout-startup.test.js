import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const SOURCE = readFileSync(new URL('../../../deploy/dd-cyberia/sync-deploy.sh', import.meta.url), 'utf8');
const stage = (name) => SOURCE.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, 'm'))[0];

describe('engine rollout startup', () => {
  it.each([
    { env: 'development', start: 'sync', bundleMode: 0, replicas: '', flags: '' },
    { env: 'development', start: 'sync', bundleMode: 1, replicas: '3', flags: ' --skip-full-build' },
    { env: 'production', start: 'sync', bundleMode: 0, replicas: '', flags: ' --skip-full-build' },
    { env: 'production', start: 'init', bundleMode: 0, replicas: '1', flags: ' --init --skip-full-build' },
    { env: 'production', start: 'recover', bundleMode: 0, replicas: '1', flags: ' --recover --skip-full-build' },
  ])(
    'syncs its $env deployment from a $start target with bundle mode $bundleMode, and the rollout records its states',
    ({ env, start, bundleMode, replicas, flags }) => {
      const rendered = spawnSync(
        'bash',
        [
          '-c',
          `set -eu
      DEPLOY_ID=dd-cyberia DEPLOY_ENV=${env} BUNDLE_MODE=${bundleMode} DEPLOYMENT_ID=dep-1 DEPLOY_START=${start}
      ENGINE_ROOT=/engine ROUTING_FLAGS="--kubeadm" REPLICAS=${replicas} DEPLOY_SSH_KEY_PATH=key IMAGE_PULL_POLICY=Always
      group_step() { printf 'group:%s\n' "$*"; }
      deployment() { printf 'deployment:%s\n' "$*"; }
      deploy_step() { shift; "$@"; }
      sudo() { printf 'sync:%s\n' "\${@: -1}" | tr -s ' \n' ' '; printf '\n'; }
      engine_shell() { sudo -n -- /bin/bash -lc "$@"; }
      ${stage('stage_rollout')}
      stage_rollout`,
        ],
        { encoding: 'utf8' },
      );
      expect(rendered.status, rendered.stderr).toBe(0);
      const [group, sync, ...rest] = rendered.stdout.trim().split('\n');
      expect(group).toBe('group:engine.candidate-ready begin');
      expect(rest).toEqual([]);
      expect(sync.trim()).toBe(
        'sync:cd /engine && node bin run sync --deploy-id dd-cyberia --deployment dep-1 ' +
          `${replicas ? `--replicas ${replicas} ` : ''}--kubeadm --deploy-id-cron-jobs none --ssh-key-path key ` +
          `--image-pull-policy Always${flags}`,
      );
      // The deployment gives the image and the pod command: the script gives none.
      expect(sync).not.toMatch(/--cmd|--image |--env /);
    },
  );

  it.each([
    { env: 'production', bundleMode: 0, status: 0 },
    { env: 'production', bundleMode: 1, status: 1 },
    { env: 'development', bundleMode: 0, status: 0 },
    { env: 'development', bundleMode: 1, status: 0 },
  ])('a $env deploy with bundle mode $bundleMode exits $status', ({ env, bundleMode, status }) => {
    const checked = spawnSync(
      'bash',
      ['-c', `DEPLOY_ENV=${env} BUNDLE_MODE=${bundleMode}; ${stage('require_bundle_mode')}; require_bundle_mode`],
      { encoding: 'utf8' },
    );
    expect(checked.status).toBe(status);
    if (status) expect(checked.stderr).toMatch(/the production image holds the client it built/);
  });
});
