// The release group of one coordinated release: its steps follow the dependency graph of the deploy scripts, a
// promotion refuses any component that differs from the group pins, a writer that read an older group is refused, and
// recovery fails closed. The lifecycle store is a temporary state root.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import {
  RELEASE_STEPS,
  STEP_COMPONENTS,
  appendRestorePoint,
  attachComponent,
  beginStep,
  closeGroup,
  componentPins,
  dependenciesOf,
  endStep,
  groupProblems,
  groupRecoveryOf,
  groupState,
  planGroup,
  readGroup,
  recordGroupState,
  releaseGroups,
  scopeOf,
  stepStatus,
} from '../../../packages/underpost-cli/src/server/release/release-group.js';
import Underpost from '../../../packages/underpost-cli/src/index.js';
import { lifecycleRoot } from '../../../packages/underpost-cli/src/server/release/lifecycle.js';
import { processRecord } from '../../../packages/underpost-cli/src/server/runtime/host-lock.js';

const COMMIT = 'c'.repeat(40);
const SHARED = 'e'.repeat(40);
const IMAGE = `sha256:${'a'.repeat(64)}`;

const descriptorOf = (component, deploymentId, groupId, overrides = {}) => ({
  deploymentId,
  group: groupId,
  sources: { controlPlane: { commit: COMMIT }, shared: { commit: SHARED } },
  artifacts: { image: { digest: IMAGE }, content: component === 'engine' ? { release: 'r1' } : null },
  configuration:
    component === 'engine'
      ? { digest: 'd1', secret: { revision: 's1' }, release: { secret: { revision: 'j1' } } }
      : { secrets: { [`mmo-${component}`]: { revision: 'i1' } } },
  previous: null,
  ...overrides,
});

describe('the release group', () => {
  let stateRoot;
  const previous = process.env.XDG_STATE_HOME;

  beforeEach(() => {
    stateRoot = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'release-group-'));
    process.env.XDG_STATE_HOME = stateRoot;
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
    fs.removeSync(stateRoot);
  });

  const run = (group, step, done = {}) => endStep(beginStep(group, step), step, done);

  it('derives the order of its steps from the deploy scripts, and every dependency is a known step', () => {
    for (const [step, { after }] of Object.entries(RELEASE_STEPS))
      for (const dependency of after) expect(RELEASE_STEPS, `${step} after ${dependency}`).toHaveProperty(dependency);
    expect(RELEASE_STEPS['server.candidate-ready'].after).toContain('engine.verified');
    expect(RELEASE_STEPS['content.candidate'].after).toEqual(['data.runtime-indexes']);
    expect(RELEASE_STEPS['data.runtime-indexes'].irreversible).toBe(true);
    expect(RELEASE_STEPS['client.candidate-ready'].after).toEqual(['client.configured']);
  });

  it('plans no group while a host of the deploy cannot get its certificate', async () => {
    vi.spyOn(Underpost.namespace, 'of').mockReturnValue('underpost-workloads');
    const addresses = vi
      .spyOn(Underpost.tls, 'assertAddresses')
      .mockRejectedValueOnce(new Error('new.test resolves to no address'))
      .mockResolvedValue(undefined);
    try {
      await expect(Underpost.deployment.groupPlan('dd-test')).rejects.toThrow('new.test resolves to no address');
      expect(releaseGroups('dd-test', 'production')).toEqual([]);
      const group = await Underpost.deployment.groupPlan('dd-test');
      expect(releaseGroups('dd-test', 'production').map(({ groupId }) => groupId)).toEqual([group.groupId]);
      expect(addresses).toHaveBeenCalledWith({
        deployId: 'dd-test',
        environment: 'production',
        namespace: 'underpost-workloads',
      });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('refuses a step whose dependencies are not done, a step begun twice and a second open group', () => {
    const group = planGroup({ deployId: 'dd-test', env: 'production' });
    expect(() => beginStep(group, 'engine.built')).toThrow('waits for engine.resolved');
    const begun = beginStep(group, 'engine.resolved');
    expect(() => beginStep(begun, 'engine.resolved')).toThrow('already begun');
    expect(() => planGroup({ deployId: 'dd-test', env: 'production' })).toThrow(`${group.groupId} of dd-test`);
    expect(stepStatus(begun).open).toEqual(['engine.resolved']);
  });

  it('rolls the engine out before its content candidate in an engine-first group only', () => {
    const normal = planGroup({ deployId: 'dd-test', env: 'production' });
    const first = planGroup({ deployId: 'dd-first', env: 'production', engineFirst: true });
    expect(dependenciesOf(normal, 'engine.candidate-ready')).toEqual(['content.candidate']);
    expect(dependenciesOf(normal, 'content.candidate')).toEqual(['data.runtime-indexes']);
    expect(dependenciesOf(first, 'engine.candidate-ready')).toEqual(['data.runtime-indexes']);
    expect(dependenciesOf(first, 'content.candidate')).toEqual(['engine.candidate-ready']);
    expect(dependenciesOf(first, 'content.promoted')).toEqual(['content.candidate']);
    expect(dependenciesOf(first, 'server.candidate-ready')).toEqual(RELEASE_STEPS['server.candidate-ready'].after);
    expect(() => beginStep(first, 'content.candidate')).toThrow('waits for engine.candidate-ready');
  });

  it('keeps the content release that serves in a skipContentRelease group: no content step, and it still verifies', () => {
    let group = planGroup({ deployId: 'dd-keep', env: 'production', skipContentRelease: true, engineFirst: true });
    expect(group.skipContentRelease).toBe(true);
    expect(dependenciesOf(group, 'engine.candidate-ready')).toEqual(['data.runtime-indexes']);
    expect(dependenciesOf(group, 'engine.verified')).toEqual(['engine.candidate-ready']);
    for (const component of ['engine', 'server', 'client'])
      for (const phase of ['resolved', 'built', 'distributed', 'configured'])
        group = run(group, `${component}.${phase}`);
    group = appendRestorePoint(group, { reference: 'mongodb/backup-1', verifiedBy: 'operator', at: '' });
    group = run(group, 'data.runtime-indexes', { result: { status: 'succeeded' } });
    expect(groupState(group)).toBe('data-release-complete');
    for (const step of ['content.candidate', 'content.promoted'])
      expect(() => beginStep(group, step)).toThrow(`carries engine, data, server, client: it has no step ${step}`);
    for (const step of ['engine.candidate-ready', 'engine.verified']) group = run(group, step);
    for (const component of ['server', 'client'])
      for (const phase of ['candidate-ready', 'promoted', 'verified']) group = run(group, `${component}.${phase}`);
    expect(groupState(group)).toBe('verified');
    expect(stepStatus(group).done.has('content.promoted')).toBe(false);
  });

  it('runs the engine steps alone in a group that carries only the engine, and it verifies', () => {
    let group = planGroup({ deployId: 'dd-core', env: 'production', scope: ['engine'] });
    expect(group.scope).toEqual(['engine']);
    expect(dependenciesOf(group, 'engine.candidate-ready')).toEqual(['engine.configured']);
    expect(dependenciesOf(group, 'engine.verified')).toEqual(['engine.candidate-ready']);
    for (const step of ['data.runtime-indexes', 'content.candidate', 'server.resolved'])
      expect(() => beginStep(group, step)).toThrow(`carries engine: it has no step ${step}`);
    expect(() => attachComponent(group, { component: 'server', deploymentId: 'dep-x' })).toThrow('not server');
    for (const phase of ['resolved', 'built', 'distributed', 'configured', 'candidate-ready'])
      group = run(group, `engine.${phase}`);
    expect(groupState(group)).toBe('candidate-ready');
    group = run(group, 'engine.verified');
    expect(groupState(group)).toBe('verified');
    expect(groupProblems(group, {})).toEqual([]);
  });

  it('reads a group recorded without a scope as one that carries every component but a skipped content', () => {
    const group = planGroup({ deployId: 'dd-old', env: 'production', skipContentRelease: true });
    const { scope, ...recorded } = group;
    expect(scope).toEqual(['engine', 'data', 'server', 'client']);
    expect(scopeOf(recorded)).toEqual(scope);
    expect(scopeOf({ ...recorded, skipContentRelease: false })).toEqual(STEP_COMPONENTS);
  });

  it('refuses a scope with an unknown component or without the engine', () => {
    expect(() => planGroup({ deployId: 'dd-x', env: 'production', scope: ['engine', 'cache'] })).toThrow(
      'No release step belongs to cache',
    );
    expect(() => planGroup({ deployId: 'dd-x', env: 'production', scope: ['client'] })).toThrow('carries the engine');
  });

  it('refuses an irreversible step without a verified restore point', () => {
    let group = planGroup({ deployId: 'dd-test', env: 'production' });
    for (const step of ['engine.resolved', 'engine.built', 'engine.distributed', 'engine.configured'])
      group = run(group, step);
    expect(() => beginStep(group, 'data.runtime-indexes')).toThrow('record the verified restore point');
    expect(() => appendRestorePoint(group, { reference: "x' ; rm", verifiedBy: 'op', at: '' })).toThrow(
      'is not a restore point name',
    );
    group = appendRestorePoint(group, { reference: 'mongodb/backup-1', verifiedBy: 'operator', at: '' });
    expect(beginStep(group, 'data.runtime-indexes').events.at(-1)).toMatchObject({ type: 'begin' });
  });

  it('pins the identities of its components and refuses one that differs', () => {
    let group = planGroup({ deployId: 'dd-test', env: 'production' });
    group = attachComponent(group, { component: 'engine', deploymentId: 'dep-engine' });
    expect(() => attachComponent(group, { component: 'engine', deploymentId: 'dep-other' })).toThrow('already holds');
    const engine = descriptorOf('engine', 'dep-engine', group.groupId);
    group = run(group, 'engine.resolved', { pins: componentPins('engine', engine) });
    expect(group.pins).toMatchObject({ 'controlPlane.commit': COMMIT, 'shared.commit': SHARED, 'engine.image': IMAGE });
    group = attachComponent(group, { component: 'server', deploymentId: 'dep-server' });
    const server = descriptorOf('server', 'dep-server', group.groupId, {
      sources: { controlPlane: { commit: 'f'.repeat(40) }, shared: { commit: SHARED } },
    });
    expect(groupProblems(group, { engine, server })).toEqual([
      `server controlPlane.commit is ${'f'.repeat(40)}, not ${COMMIT}`,
    ]);
    expect(() => run(group, 'server.resolved', { pins: componentPins('server', server) })).toThrow(
      `pins controlPlane.commit to ${COMMIT}`,
    );
    expect(groupProblems(group, { engine: { ...engine, group: 'grp-other' } })).toContain(
      'dep-engine belongs to grp-other',
    );
  });

  it('refuses a promotion while a check finds a difference, and a data step that ran on another image', () => {
    let group = planGroup({ deployId: 'dd-test', env: 'production' });
    group = attachComponent(group, { component: 'engine', deploymentId: 'dep-engine' });
    const engine = descriptorOf('engine', 'dep-engine', group.groupId);
    for (const step of ['engine.resolved', 'engine.built', 'engine.distributed', 'engine.configured'])
      group = run(group, step, { pins: componentPins('engine', engine) });
    group = appendRestorePoint(group, { reference: 'mongodb/backup-1', verifiedBy: 'operator', at: '' });
    group = run(group, 'data.runtime-indexes', {
      result: { status: 'succeeded', image: `sha256:${'9'.repeat(64)}`, secretRevision: 'j1' },
    });
    group = run(group, 'content.candidate', { result: { status: 'succeeded', image: IMAGE, secretRevision: 'j1' } });
    const problems = groupProblems(group, { engine });
    expect(problems).toEqual([`data.runtime-indexes ran sha256:${'9'.repeat(64)}, not ${IMAGE}`]);
    expect(() => beginStep(group, 'engine.candidate-ready', { problems })).toThrow('refuses engine.candidate-ready');
    expect(groupState(group)).toBe('planned');
  });

  it('refuses a component descriptor of another private release than the group deploys', () => {
    const release = { releaseId: 'rel-20261207T120000000Z-abcdef', digest: 'f'.repeat(64) };
    let group = planGroup({ deployId: 'dd-test', env: 'production', release });
    expect(readGroup(group.groupId).release).toEqual(release);
    group = attachComponent(group, { component: 'engine', deploymentId: 'dep-engine' });
    const same = descriptorOf('engine', 'dep-engine', group.groupId, { release });
    expect(groupProblems(group, { engine: same })).toEqual([]);
    const other = descriptorOf('engine', 'dep-engine', group.groupId, {
      release: { ...release, digest: '0'.repeat(64) },
    });
    expect(groupProblems(group, { engine: other })).toEqual([
      `dep-engine deploys ${release.releaseId}, not ${release.releaseId}`,
    ]);
    expect(groupProblems(group, { engine: descriptorOf('engine', 'dep-engine', group.groupId) })).toEqual([
      `dep-engine deploys no release, not ${release.releaseId}`,
    ]);
  });

  it('rejects a writer that read an older revision of the group', () => {
    const group = planGroup({ deployId: 'dd-test', env: 'production' });
    beginStep(group, 'engine.resolved');
    expect(() => beginStep(group, 'server.resolved')).toThrow('changed since it was read');
    expect(readGroup(group.groupId).revision).toBe(1);
  });

  it.each([false, true])('reaches verified when every component is verified, engine first: %s', (engineFirst) => {
    let group = planGroup({ deployId: 'dd-test', env: 'production', engineFirst });
    group = appendRestorePoint(group, { reference: 'b', verifiedBy: 'o', at: '' });
    const order = Object.keys(RELEASE_STEPS);
    const done = new Set();
    while (done.size < order.length) {
      const step = order.find(
        (candidate) => !done.has(candidate) && dependenciesOf(group, candidate).every((d) => done.has(d)),
      );
      group = run(group, step, { result: { status: 'succeeded' } });
      done.add(step);
    }
    expect(groupState(group)).toBe('verified');
    expect(() => attachComponent(group, { component: 'engine', deploymentId: 'dep-late' })).toThrow('records no step');
  });

  describe('recovery', () => {
    const descriptors = { engine: { previous: { deploymentId: 'dep-before' }, state: 'rollback-started' } };

    it('records the failure of a group that changed no host, and refuses to guess on an open step', () => {
      let group = run(planGroup({ deployId: 'dd-test', env: 'production' }), 'engine.resolved');
      expect(groupRecoveryOf(group, {})).toEqual({ action: 'record', state: 'failed-before-host-change' });
      group = beginStep(group, 'engine.built');
      expect(groupRecoveryOf(group, {})).toMatchObject({ state: 'recovery-required' });
      group = endStep(group, 'engine.built', { failed: true, error: 'exit 1' });
      expect(groupRecoveryOf(group, {})).toEqual({ action: 'record', state: 'failed-before-kubernetes-change' });
      group = recordGroupState(group, 'failed-before-kubernetes-change');
      expect(groupRecoveryOf(group, {})).toEqual({ action: 'none', state: 'failed-before-kubernetes-change' });
    });

    it('needs no rollback target when the deployment closed before its promotion', () => {
      let group = planGroup({ deployId: 'dd-test', env: 'production', scope: ['engine'] });
      for (const step of ['engine.resolved', 'engine.built', 'engine.distributed', 'engine.configured'])
        group = run(group, step);
      const begun = beginStep(group, 'engine.candidate-ready');
      const stopped = endStep(begun, 'engine.candidate-ready', { failed: true, error: 'exit 1' });
      const closed = { action: 'record', state: 'failed-before-promotion' };
      expect(groupRecoveryOf(stopped, { engine: { state: 'failed-before-promotion' } })).toEqual(closed);
      const previous = { deploymentId: 'dep-before' };
      expect(groupRecoveryOf(stopped, { engine: { state: 'failed-before-promotion', previous } })).toEqual(closed);
      // A killed run records no result of its step: the closed deployment is the proof.
      expect(groupRecoveryOf(begun, { engine: { state: 'failed-before-promotion' } })).toEqual(closed);
      expect(groupRecoveryOf(begun, { engine: { state: 'configured' } })).toMatchObject({
        state: 'recovery-required',
        reason: 'the step engine.candidate-ready began and recorded no result',
      });
      expect(groupRecoveryOf(stopped, { engine: { state: 'recovery-required' } })).toMatchObject({
        state: 'recovery-required',
        reason: 'engine has no previous verified deployment',
      });
    });

    it('closes by hand only a stopped group, in a final state, with what the operator checked', () => {
      const open = run(planGroup({ deployId: 'dd-test', env: 'production' }), 'engine.resolved');
      expect(() => closeGroup(open, 'failed-before-promotion', { error: 'x' })).toThrow('only a stopped group closes');
      const stopped = recordGroupState(open, 'recovery-required', { error: 'data' });
      expect(() => planGroup({ deployId: 'dd-test', env: 'production' })).toThrow(stopped.groupId);
      expect(() => closeGroup(stopped, 'rollback-started', { error: 'x' })).toThrow('closes as');
      expect(() => closeGroup(stopped, 'failed-before-promotion')).toThrow('--error');
      const closed = closeGroup(stopped, 'failed-before-promotion', { error: 'the indexes are complete' });
      expect(groupState(closed)).toBe('failed-before-promotion');
      expect(() => closeGroup(closed, 'failed-before-promotion', { error: 'x' })).toThrow(
        'only a stopped group closes',
      );
      expect(planGroup({ deployId: 'dd-test', env: 'production' }).groupId).not.toBe(closed.groupId);
    });

    it('closes the newest group of a deploy id, so a workstation that holds no group can name it', async () => {
      const close = { state: 'failed-before-promotion', error: 'checked' };
      await expect(Underpost.deployment.groupRecover('dd-test', close)).rejects.toThrow('No release group of dd-test');
      const stopped = recordGroupState(planGroup({ deployId: 'dd-test', env: 'production' }), 'recovery-required', {
        error: 'data',
      });
      await Underpost.deployment.groupRecover('dd-test', close);
      expect(groupState(readGroup(stopped.groupId))).toBe('failed-before-promotion');
      const next = planGroup({ deployId: 'dd-test', env: 'production' });
      recordGroupState(next, 'recovery-required', { error: 'data' });
      await Underpost.deployment.groupRecover(next.groupId, close);
      expect(groupState(readGroup(next.groupId))).toBe('failed-before-promotion');
    });

    it('leaves the group of a deploy that still runs to that deploy, and closes it once its process ended', async () => {
      const releaseId = 'rel-20261222T010000000Z-abcdef';
      const operationId = 'op-20261222T010000000Z-abcdef';
      const record = nodePath.join(
        lifecycleRoot(),
        'releases/dd-test/production',
        releaseId,
        'operations',
        operationId,
        'record.json',
      );
      fs.outputJsonSync(record, {
        operationId,
        releaseId,
        stage: 'deploy',
        state: 'running',
        process: processRecord(),
        lastEventSequence: 2,
      });
      const stopped = recordGroupState(
        planGroup({ deployId: 'dd-test', env: 'production', release: { releaseId, digest: 'd', operationId } }),
        'recovery-required',
        { error: 'data' },
      );
      const close = { state: 'failed-before-promotion', error: 'checked' };
      await expect(Underpost.deployment.groupRecover(stopped.groupId, close)).rejects.toThrow(
        `already-running: operation ${operationId} (deploy)`,
      );
      expect(groupState(readGroup(stopped.groupId))).toBe('recovery-required');
      // The script of that deploy closes its own group.
      process.env.RELEASE_OPERATION = operationId;
      try {
        await Underpost.deployment.groupRecover(stopped.groupId, close);
      } finally {
        delete process.env.RELEASE_OPERATION;
      }
      expect(groupState(readGroup(stopped.groupId))).toBe('failed-before-promotion');
    });

    it('stops at recovery-required once the irreversible step ran, and rolls back only promoted components that can', () => {
      let group = planGroup({ deployId: 'dd-test', env: 'production' });
      for (const step of ['engine.resolved', 'engine.built', 'engine.distributed', 'engine.configured'])
        group = run(group, step);
      group = appendRestorePoint(group, { reference: 'b', verifiedBy: 'o', at: '' });
      const withData = run(group, 'data.runtime-indexes', { result: { status: 'succeeded' } });
      expect(groupRecoveryOf(withData, descriptors)).toMatchObject({
        state: 'recovery-required',
        reason: 'data.runtime-indexes cannot be undone: check the data first',
      });
      recordGroupState(withData, 'failed-before-promotion');
      group = run(planGroup({ deployId: 'dd-test', env: 'production' }), 'client.resolved');
      for (const step of ['client.built', 'client.distributed', 'client.configured', 'client.candidate-ready'])
        group = run(group, step);
      const promoted = run(group, 'client.promoted');
      expect(groupRecoveryOf(promoted, {})).toMatchObject({
        state: 'recovery-required',
        reason: 'client has no previous verified deployment',
      });
      expect(
        groupRecoveryOf(promoted, { client: { previous: { deploymentId: 'dep-before' }, state: 'promoted' } }),
      ).toEqual({ action: 'record', state: 'rollback-started', rollback: ['client'] });
      expect(groupRecoveryOf(promoted, { client: { state: 'rolled-back' } })).toEqual({
        action: 'record',
        state: 'rolled-back',
      });
    });
  });
});
