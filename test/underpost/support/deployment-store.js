// The deployment use cases over the real descriptor store of the scratch state root: they reach no host, no cluster
// and no Git checkout. Each test that calls them spies on the same functions.

import { vi } from 'vitest';
import Underpost from '../../../packages/underpost-cli/src/index.js';
import {
  planDeployment,
  policyOf,
  readDescriptor,
  recoveryOf,
  transitionDeployment,
} from '../../../packages/underpost-cli/src/server/release/deployment-descriptor.js';

/** The image digest an immutable build records. */
export const DIGEST = `sha256:${'a'.repeat(64)}`;

/** Moves a descriptor to a state, with its sections. */
export const moveDeployment = (deploymentId, state, sections = {}, options = {}) =>
  transitionDeployment(readDescriptor(deploymentId), state, sections, options);

/**
 * Spies on `Underpost.deployment`: plan, record, build, configure, verify and recover write the scratch store.
 * @param {{image?: string, observed?: () => object|null}} [options] - `image`: the repository an immutable build
 *   records. `observed`: what a recovery reads from the cluster.
 */
export const deploymentStore = ({ image = 'localhost/example/workload', observed = () => null } = {}) => {
  vi.spyOn(Underpost.deployment, 'plan').mockImplementation(
    async (
      deployId,
      { env, channel = '', replicas = null, replicasFrom = '', operationId = '', instance = '', instances = '' },
    ) =>
      planDeployment({
        deployId: instance ? `${deployId}-${instance}` : deployId,
        env,
        channel,
        replicas,
        replicasFrom,
        operationId,
        ...(instance
          ? {
              component: {
                kind: 'instance',
                workload: deployId,
                family: instance,
                runtime: '',
                repository: '',
                instances: instances.split(','),
              },
            }
          : {}),
      }),
  );
  vi.spyOn(Underpost.deployment, 'record').mockImplementation(
    async (deploymentId, { state, colour, previousColour, instanceColours, error }) => {
      const { rollout } = readDescriptor(deploymentId);
      return moveDeployment(
        deploymentId,
        state,
        {
          ...(state === 'resolved'
            ? { sources: { controlPlane: { commit: 'c0ffee' }, shared: { commit: 'c0ffee', worktree: '' } } }
            : {}),
          ...(colour ? { rollout: { ...rollout, colour: { candidate: colour, previous: previousColour } } } : {}),
          ...(instanceColours ? { rollout: { ...rollout, instances: instanceColours } } : {}),
        },
        { error },
      );
    },
  );
  vi.spyOn(Underpost.deployment, 'build').mockImplementation(async (deploymentId) => {
    moveDeployment(deploymentId, 'built');
    return moveDeployment(deploymentId, 'distributed', {
      artifacts: { image: { reference: `${image}@${DIGEST}`, digest: DIGEST, nodes: [] }, bundle: null, content: null },
    });
  });
  vi.spyOn(Underpost.deployment, 'configure').mockImplementation(async (deploymentId, options = {}) => {
    const descriptor = readDescriptor(deploymentId);
    if (policyOf(descriptor) === 'immutable')
      return moveDeployment(deploymentId, 'configured', {
        configuration: { configMap: { name: 'conf', uid: 'uid-conf' }, secret: { name: 'env', uid: 'uid-env' } },
      });
    return moveDeployment(deploymentId, 'configured', {
      artifacts: {
        ...descriptor.artifacts,
        image: {
          strategy: 'runtime-image',
          source: options.imageSource ?? 'given',
          ...(options.instances ? { instances: options.instances } : { reference: options.image }),
        },
      },
      workload: { command: options.command ?? '', skipFullBuild: false, pullBundle: false },
    });
  });
  vi.spyOn(Underpost.deployment, 'verify').mockImplementation(
    async (deploymentId, { state = 'ready', dryRun = false } = {}) =>
      dryRun ? { ok: true } : moveDeployment(deploymentId, state),
  );
  vi.spyOn(Underpost.deployment, 'recover').mockImplementation(async (deploymentId) => {
    const decision = recoveryOf(readDescriptor(deploymentId), observed());
    if (decision.action !== 'none') moveDeployment(deploymentId, decision.state);
    return decision;
  });
};
