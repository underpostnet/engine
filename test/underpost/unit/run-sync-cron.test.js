// `run sync` pre-pulls the deploy image on the workload nodes and applies the CronJobs of the cron deployment
// before it deploys, and forwards `--cmd-cron-jobs` to that `cron` command as `--cmd`, shell-quoted. The shell
// harness stops the run at the cron step: no real command runs, and every file lives in a scratch checkout.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import Underpost from '../../../packages/underpost-cli/src/index.js';
import UnderpostRun from '../../../packages/underpost-cli/src/cli/run.js';
import { shellHarness } from '../../support/shell-harness.js';
import { deploymentStore } from '../support/deployment-store.js';
import { authorizeTestProcess } from '../support/authorized-process.js';

authorizeTestProcess();

const DEPLOY_ID = 'dd-fixture-sync';

let cwd;
let scratch;
let harness;

beforeEach(() => {
  cwd = process.cwd();
  scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-run-sync-'));
  process.chdir(scratch);
  // Each test has its own operation records.
  vi.stubEnv('XDG_STATE_HOME', nodePath.join(scratch, 'state'));
  fs.outputJsonSync(`./engine-private/conf/${DEPLOY_ID}/conf.server.json`, {});
  harness = shellHarness([{ match: /^node bin cron /, throws: 'stopped after the cron step' }]);
  // The target serves blue with two ready pods.
  vi.spyOn(Underpost.ingress, 'provider').mockReturnValue('contour');
  vi.spyOn(Underpost.deploy, 'getCurrentTraffic').mockReturnValue('blue');
  vi.spyOn(Underpost.deploy, 'deploymentReplicas').mockImplementation(({ deployment }) =>
    deployment.endsWith('-blue') ? 2 : null,
  );
  vi.spyOn(Underpost.deploy, 'deploymentRollout').mockReturnValue('ready');
  vi.spyOn(Underpost.deploy, 'serviceReadyEndpoints').mockImplementation(({ service }) =>
    service.includes('blue') ? 2 : 0,
  );
  // A stopped rollout closes the deployment it made from what the cluster shows: no candidate pod runs.
  deploymentStore({ observed: () => ({ servingColour: 'blue', candidatePods: 0, objects: [] }) });
});

afterEach(() => {
  harness.restore();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.chdir(cwd);
  fs.removeSync(scratch);
});

const sync = (options) =>
  UnderpostRun.RUNNERS.sync('', {
    deployId: DEPLOY_ID,
    env: 'test',
    namespace: 'fixture',
    deployIdCronJobs: 'dd-cron',
    timezone: 'none',
    kubeadm: true,
    ...options,
  });

describe('run sync', () => {
  it('forwards --cmd-cron-jobs to the cron command as --cmd, quoted as one argument', async () => {
    await expect(sync({ cmdCronJobs: "cd /home/dd/engine && echo 'ready'" })).rejects.toThrow(
      /^stopped after the cron step \(operation op-\S+: partial\)$/,
    );
    // The stopped operation leaves the target inconsistent: the next sync starts only as a recovery.
    await expect(sync({})).rejects.toThrow(
      /^dd-fixture-sync test is inconsistent: operation op-\S+ of sync stopped as partial/,
    );
    await expect(sync({ recover: true })).rejects.toThrow('stopped after the cron step');
    expect(harness.calls.filter((call) => call.startsWith('node bin cron'))).toEqual([
      "node bin cron dd-cron --kubeadm --setup-start --apply --cmd 'cd /home/dd/engine && echo '\\''ready'\\'''",
      'node bin cron dd-cron --kubeadm --setup-start --apply',
    ]);
  });

  it('pre-pulls the deploy image on the workload nodes, through the deploy key', async () => {
    vi.spyOn(Underpost.deploy, 'resolveDeployNodes').mockReturnValue(['worker']);
    const pull = vi.spyOn(Underpost.image, 'pullDockerHubImage').mockReturnValue(undefined);
    await expect(sync({ image: 'underpost/engine-cyberia:v4.0.0', sshKeyPath: '/deploy/key' })).rejects.toThrow(
      'stopped after the cron step',
    );
    expect(pull.mock.calls[0][0]).toMatchObject({
      dockerhubImage: 'underpost/engine-cyberia:v4.0.0',
      nodes: ['worker'],
      kind: false,
      k3s: false,
      sshKeyPath: '/deploy/key',
    });
  });

  it('sends no --cmd without --cmd-cron-jobs', async () => {
    await expect(sync({})).rejects.toThrow('stopped after the cron step');
    expect(harness.calls.filter((call) => call.startsWith('node bin cron'))).toEqual([
      'node bin cron dd-cron --kubeadm --setup-start --apply',
    ]);
  });
});
