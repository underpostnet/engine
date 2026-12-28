// The release group of one coordinated release: its steps follow the dependency graph of the deploy scripts, a
// promotion refuses any component that differs from the group pins, a writer that read an older group is refused, and
// recovery fails closed. The lifecycle store is a temporary state root.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import {
  RELEASE_STEPS,
  appendRestorePoint,
  attachComponent,
  beginStep,
  componentPins,
  endStep,
  groupProblems,
  groupRecoveryOf,
  groupState,
  planGroup,
  readGroup,
  recordGroupState,
  stepStatus,
} from '../../../packages/underpost-cli/src/server/release/release-group.js';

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

  it('refuses a step whose dependencies are not done, a step begun twice and a second open group', () => {
    const group = planGroup({ deployId: 'dd-test', env: 'production' });
    expect(() => beginStep(group, 'engine.built')).toThrow('waits for engine.resolved');
    const begun = beginStep(group, 'engine.resolved');
    expect(() => beginStep(begun, 'engine.resolved')).toThrow('already begun');
    expect(() => planGroup({ deployId: 'dd-test', env: 'production' })).toThrow(`${group.groupId} of dd-test`);
    expect(stepStatus(begun).open).toEqual(['engine.resolved']);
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

  it('rejects a writer that read an older revision of the group', () => {
    const group = planGroup({ deployId: 'dd-test', env: 'production' });
    beginStep(group, 'engine.resolved');
    expect(() => beginStep(group, 'server.resolved')).toThrow('changed since it was read');
    expect(readGroup(group.groupId).revision).toBe(1);
  });

  it('reaches verified when every component is verified, and then records nothing more', () => {
    let group = planGroup({ deployId: 'dd-test', env: 'production' });
    group = appendRestorePoint(group, { reference: 'b', verifiedBy: 'o', at: '' });
    const order = Object.keys(RELEASE_STEPS);
    const done = new Set();
    while (done.size < order.length) {
      const step = order.find(
        (candidate) => !done.has(candidate) && RELEASE_STEPS[candidate].after.every((d) => done.has(d)),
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
