// The state of a deployment target and the operations each state takes. `deployStateFactory` and `assertDeployState`
// read nothing; `observeDeployState` reads the cluster through the shell harness.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEPLOY_STATES,
  OPERATION_STATES,
  assertDeployState,
  deployStateFactory,
  observeDeployState,
} from '../../../packages/underpost-cli/src/server/rollout/deploy-state.js';
import { DEPLOY_OPERATIONS } from '../../../packages/underpost-cli/src/server/release/deployment-target.js';
import Underpost from '../../../packages/underpost-cli/src/index.js';
import { shellHarness } from '../../support/shell-harness.js';

const TARGET = { deployId: 'dd-fixture', env: 'production', namespace: 'fixture' };
const ready = (replicas = 2) => ({ deployment: 'ready', replicas, serviceEndpoints: replicas });
const absent = { deployment: 'absent', replicas: null, serviceEndpoints: 0 };

/** One observation for each state. */
const OBSERVED = {
  uninitialized: {},
  initialized: { servingTraffic: 'blue', colours: { blue: ready() } },
  transitioning: { servingTraffic: 'blue', colours: { blue: ready() }, holders: [{ pid: 41, command: 'run sync' }] },
  inconsistent: { servingTraffic: 'blue', colours: { blue: { ...ready(), serviceEndpoints: 0 } } },
  unknown: { unreadable: 'Unable to connect to the server' },
};
const stateOf = (name, more = {}) => deployStateFactory({ ...TARGET, ...OBSERVED[name], ...more });

describe('deploy state: what an observation names', () => {
  it('names the five states, and one start state for each operation', () => {
    expect(DEPLOY_STATES).toEqual(['uninitialized', 'initialized', 'transitioning', 'inconsistent', 'unknown']);
    expect(Object.keys(OBSERVED)).toEqual(DEPLOY_STATES);
    for (const operation of Object.keys(DEPLOY_OPERATIONS)) expect(OPERATION_STATES).toHaveProperty(operation);
    expect(OPERATION_STATES.init).toBe('uninitialized');
    for (const [operation, state] of Object.entries(OPERATION_STATES))
      if (operation !== 'init') expect(state, operation).toBe('initialized');
  });

  it.each(DEPLOY_STATES)('reads %s from its observation', (name) => {
    const state = stateOf(name);
    expect(state.state).toBe(name);
    expect(state.blockers.length > 0).toBe(!['uninitialized', 'initialized'].includes(name));
    expect(Object.isFrozen(state) && Object.isFrozen(state.colours) && Object.isFrozen(state.blockers)).toBe(true);
  });

  it('gives every colour a record, absent when nothing was observed', () => {
    expect(stateOf('uninitialized')).toMatchObject({ servingTraffic: '', colours: { blue: absent, green: absent } });
    expect(stateOf('initialized').colours).toEqual({ blue: ready(), green: absent });
  });

  it('is unknown when the cluster gives no answer, whatever else was observed', () => {
    const state = stateOf('initialized', { unreadable: 'context deadline exceeded' });
    expect(state.state).toBe('unknown');
    expect(state.blockers).toEqual(['the cluster gives no answer: context deadline exceeded']);
  });

  it('is transitioning while a process holds the rollout lock, and names it', () => {
    expect(stateOf('transitioning').blockers).toEqual(['process 41 runs an operation: run sync']);
  });

  it('is transitioning while a deployment of another caller is open, never for the deployment of the caller', () => {
    const descriptor = { deploymentId: 'dep-20261206T000000000Z-abcdef', state: 'applied' };
    const open = stateOf('initialized', { descriptor });
    expect(open.state).toBe('transitioning');
    expect(open.blockers).toEqual(['deployment dep-20261206T000000000Z-abcdef is applied']);
    expect(open.descriptor).toEqual(descriptor);
    expect(stateOf('initialized', { descriptor, ownDeployment: descriptor.deploymentId }).state).toBe('initialized');
    // A promoted deployment owns its deploy id until its verification.
    expect(stateOf('initialized', { descriptor: { ...descriptor, state: 'promoted' } }).state).toBe('transitioning');
    for (const closed of ['verified', 'rolled-back', 'failed-before-promotion'])
      expect(stateOf('initialized', { descriptor: { ...descriptor, state: closed } }).state, closed).toBe(
        'initialized',
      );
  });

  it('is inconsistent while an operation record has no end', () => {
    const state = stateOf('initialized', {
      operations: [{ operationId: 'op-1', runner: 'promote', state: 'recovery-required' }],
    });
    expect(state.state).toBe('inconsistent');
    expect(state.blockers).toEqual(['operation op-1 of promote stopped as recovery-required']);
  });

  it('names the instance family of a stopped rollout that blocks the deployment', () => {
    const state = stateOf('initialized', {
      operations: [{ operationId: 'op-2', runner: 'instance', state: 'partial', deployId: 'dd-fixture-mmo-server' }],
    });
    expect(state.state).toBe('inconsistent');
    expect(state.blockers).toEqual(['operation op-2 of instance dd-fixture-mmo-server stopped as partial']);
    expect(assertDeployState(state, 'sync-and-deploy', { recover: true })).toBe(state);
    expect(() => assertDeployState(state, 'sync-and-deploy')).toThrow('Examine the target');
  });

  it('is inconsistent when a colour is deployed and none is routed', () => {
    const state = stateOf('uninitialized', { colours: { green: ready() } });
    expect(state.state).toBe('inconsistent');
    expect(state.blockers).toEqual(['green has a Deployment and no colour is routed']);
  });

  it('is inconsistent when the routed colour serves nothing', () => {
    expect(stateOf('inconsistent').blockers[0]).toContain('the routed colour blue serves nothing');
    expect(stateOf('uninitialized', { servingTraffic: 'green' }).blockers[0]).toContain('its Deployment is absent');
  });
});

describe('deploy state: the operations a state takes', () => {
  const takes = (state, operation, options) => {
    try {
      assertDeployState(stateOf(state), operation, options);
      return true;
    } catch (error) {
      if (!error.expected) throw error;
      return false;
    }
  };

  it.each(Object.keys(OPERATION_STATES))('%s starts from its own state only', (operation) => {
    for (const state of DEPLOY_STATES)
      expect(takes(state, operation), state).toBe(state === OPERATION_STATES[operation]);
  });

  it.each(Object.keys(OPERATION_STATES).filter((operation) => operation !== 'init'))(
    '%s with a recovery also starts from inconsistent, and from nothing else new',
    (operation) => {
      for (const state of DEPLOY_STATES)
        expect(takes(state, operation, { recover: true }), state).toBe(['initialized', 'inconsistent'].includes(state));
    },
  );

  it('returns the state it accepts', () => {
    const state = stateOf('initialized');
    expect(assertDeployState(state, 'deploy')).toBe(state);
  });

  it('names what to do for each refusal', () => {
    const refusalOf = (state, operation, options) => {
      try {
        assertDeployState(stateOf(state), operation, options);
      } catch (error) {
        return error.message;
      }
    };
    expect(refusalOf('uninitialized', 'deploy')).toBe(
      'dd-fixture production routes no deployment: deploy starts no first deployment. Make sure that this is the ' +
        'first deployment, then use init.',
    );
    expect(refusalOf('initialized', 'init')).toContain(
      'dd-fixture production routes blue: init starts a first deployment only and resets nothing',
    );
    expect(refusalOf('transitioning', 'promote')).toContain('is in an operation: process 41 runs an operation');
    expect(refusalOf('unknown', 'sync-and-deploy')).toContain('The state of dd-fixture production is unknown');
    expect(refusalOf('inconsistent', 'deploy')).toContain('run the operation that restores it with --recover');
    expect(refusalOf('uninitialized', 'init', { recover: true })).toBe(
      'init recovers nothing: it starts a first deployment only',
    );
    expect(refusalOf('initialized', 'reset')).toContain('Unknown operation "reset"');
  });
});

describe('deploy state: the read of a target', () => {
  let harness;
  // The routing provider comes from the private cluster configuration: the unit reads no file.
  beforeEach(() => vi.spyOn(Underpost.ingress, 'provider').mockReturnValue('gateway-api'));
  afterEach(() => {
    harness.restore();
    vi.restoreAllMocks();
  });
  const observe = () =>
    observeDeployState({ deployId: 'dd-fixture', env: 'development', options: { namespace: 'fixture' } });

  it('is unknown, with no other read, when the cluster does not answer', () => {
    harness = shellHarness([
      { match: 'kubectl get namespace fixture', code: 1, stderr: 'Unable to connect to the server: timeout\nmore' },
    ]);
    const traffic = vi.spyOn(Underpost.deploy, 'getCurrentTraffic');
    expect(observe()).toMatchObject({
      state: 'unknown',
      namespace: 'fixture',
      blockers: ['the cluster gives no answer: Unable to connect to the server: timeout'],
    });
    expect(harness.calls).toEqual(['kubectl get namespace fixture -o name']);
    expect(traffic).not.toHaveBeenCalled();
  });

  it('reads an absent namespace as an answer: the target has no deployment', () => {
    harness = shellHarness([
      { match: 'kubectl get namespace fixture', code: 1, stderr: 'Error from server (NotFound): namespaces "fixture"' },
    ]);
    vi.spyOn(Underpost.deploy, 'getCurrentTraffic').mockReturnValue(null);
    vi.spyOn(Underpost.deploy, 'deploymentReplicas').mockReturnValue(null);
    vi.spyOn(Underpost.deploy, 'serviceReadyEndpoints').mockReturnValue(0);
    expect(observe()).toMatchObject({ state: 'uninitialized', servingTraffic: '', blockers: [] });
  });

  it('reads the routed colour, the Deployment and the ready endpoints of each colour', () => {
    harness = shellHarness();
    vi.spyOn(Underpost.deploy, 'getCurrentTraffic').mockReturnValue('green');
    vi.spyOn(Underpost.deploy, 'deploymentReplicas').mockImplementation(({ deployment }) =>
      deployment.endsWith('-green') ? 3 : null,
    );
    vi.spyOn(Underpost.deploy, 'deploymentRollout').mockReturnValue('ready');
    vi.spyOn(Underpost.deploy, 'serviceReadyEndpoints').mockImplementation(({ service }) =>
      service.includes('green') ? 3 : 0,
    );
    expect(observe()).toMatchObject({
      state: 'initialized',
      servingTraffic: 'green',
      colours: { blue: absent, green: { deployment: 'ready', replicas: 3, serviceEndpoints: 3 } },
    });
    expect(Underpost.deploy.deploymentReplicas).toHaveBeenCalledWith({
      deployment: 'dd-fixture-development-green',
      namespace: 'fixture',
    });
  });
});
