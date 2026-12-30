// The deploy of an approved private release and its resume: one release, one start and at most one restore point.

import { describe, expect, it } from 'vitest';
import {
  componentsOf,
  releaseDeployArgs,
  resumeRelease,
} from '../../../packages/underpost-cli/src/cli/private-release.js';

const RELEASE = 'rel-20261210T120000000Z-a1b2c3';
const options = {
  deployId: 'dd-cyberia',
  expectPlan: 'a'.repeat(64),
  restorePoint: 'mongodb/backup-1',
  restorePointVerifiedBy: 'operator',
};

describe('the arguments of a private release deploy', () => {
  it('starts from a serving target unless one other start is named with a pod count', () => {
    expect(releaseDeployArgs(RELEASE, options)).toEqual({
      releaseId: RELEASE,
      deployId: 'dd-cyberia',
      environment: 'production',
      approvalDigest: 'a'.repeat(64),
      start: 'sync',
      replicas: '',
      restorePoint: 'mongodb/backup-1',
      restorePointVerifiedBy: 'operator',
      discardLiveChanges: '',
      discardReason: '',
      skipContentRelease: false,
      debug: false,
    });
    expect(releaseDeployArgs(RELEASE, { ...options, debug: true }).debug).toBe(true);
    expect(releaseDeployArgs(RELEASE, { ...options, skipContentRelease: true }).skipContentRelease).toBe(true);
    expect(() =>
      releaseDeployArgs(RELEASE, {
        ...options,
        skipContentRelease: true,
        discardLiveChanges: 'active',
        discardReason: 'the next release holds it',
      }),
    ).toThrow('discardLiveChanges needs the content release');
    for (const start of ['init', 'recover'])
      expect(releaseDeployArgs(RELEASE, { ...options, [start]: true, replicas: '1' })).toMatchObject({
        start,
        replicas: '1',
      });
    expect(() => releaseDeployArgs(RELEASE, { ...options, init: true })).toThrow('replicas is a count');
    expect(() => releaseDeployArgs(RELEASE, { ...options, init: true, recover: true, replicas: '1' })).toThrow(
      'one of --',
    );
  });

  it('names each missing value before anything runs', () => {
    expect(() => releaseDeployArgs(RELEASE, {})).toThrow(/deployId is no dd-<id>; approvalDigest [^;]*$/);
  });

  it('takes no restore point, or one with its verifier', () => {
    const { restorePoint, restorePointVerifiedBy, ...none } = options;
    expect(releaseDeployArgs(RELEASE, none)).toMatchObject({ restorePoint: '', restorePointVerifiedBy: '' });
    expect(() => releaseDeployArgs(RELEASE, { ...none, restorePoint })).toThrow('restorePointVerifiedBy is no');
    expect(() => releaseDeployArgs(RELEASE, { ...none, restorePointVerifiedBy })).toThrow('restorePoint is no');
  });
});

describe('the images of a private release', () => {
  it('builds the engine image alone for a deploy with no conf.instances.json', async () => {
    const components = await componentsOf('dd-fixture-no-instances', []);
    // The published configuration is an input of the build: the image holds the client.
    expect(components.map(({ component, source, with: carried }) => ({ component, source, carried }))).toEqual([
      { component: 'engine', source: 'workload', carried: ['workloadConfig'] },
    ]);
    await expect(componentsOf('dd-fixture-no-instances', ['mmo-server'])).rejects.toThrow(
      'dd-fixture-no-instances declares no instance family mmo-server',
    );
  });
});

describe('the resume of a private release from the workstation', () => {
  const PLAN = 'b'.repeat(64);
  const options = { node: 'control-1', deployId: 'dd-cyberia', nodes: 'worker-1', expectPlan: PLAN };
  const statusOf = (resume) => ({ planDigest: PLAN, resume });
  const requestsOf = (statuses, { followFails = false } = {}) => {
    const sent = [];
    return {
      sent,
      status: async () => statuses.shift(),
      follow: async (operationId) => {
        sent.push(`follow ${operationId}`);
        if (followFails) throw new Error(`build ${operationId} failed`);
      },
      stage: async (stage) => sent.push(stage),
    };
  };

  it('follows the stage that runs to its end, then sends the stages after it, up to verify', async () => {
    const requests = requestsOf([
      statusOf({ outcome: 'already-running', stages: [], operationId: 'op-1', reason: 'build op-1 is running' }),
      statusOf({ outcome: 'pending', stages: ['transfer', 'verify'], reason: 'transfer not done' }),
      statusOf({ outcome: 'ready', stages: ['verify'], reason: 'every stage before the deploy is done' }),
    ]);
    expect((await resumeRelease(RELEASE, options, requests)).outcome).toBe('ready');
    expect(requests.sent).toEqual(['follow op-1', 'transfer', 'verify']);
  });

  it('sends nothing after a followed stage that failed, and nothing for another plan', async () => {
    const failed = requestsOf(
      [statusOf({ outcome: 'already-running', stages: [], operationId: 'op-1', reason: 'build op-1 is running' })],
      { followFails: true },
    );
    await expect(resumeRelease(RELEASE, options, failed)).rejects.toThrow('build op-1 failed');
    expect(failed.sent).toEqual(['follow op-1']);
    const other = requestsOf([{ planDigest: 'c'.repeat(64), resume: { outcome: 'pending', stages: ['transfer'] } }]);
    await expect(resumeRelease(RELEASE, options, other)).rejects.toThrow('not --expect-plan');
    expect(other.sent).toEqual([]);
  });
});
