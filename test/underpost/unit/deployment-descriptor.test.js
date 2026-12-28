'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import Underpost from '../../../packages/underpost-cli/src/index.js';
import { invocationOperations } from '../../../packages/underpost-cli/src/cli/auth.js';
import {
  DEPLOYMENT_TRANSITIONS,
  artifactPolicyOf,
  descriptorDigest,
  deploymentDescriptors,
  imageDigestOf,
  knownGoodDescriptor,
  planDeployment,
  beginOperation,
  readDescriptor,
  recoveryOf,
  transitionDeployment,
  verifyInstancePods,
  verifyPods,
} from '../../../packages/underpost-cli/src/server/release/deployment-descriptor.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const OTHER = `sha256:${'b'.repeat(64)}`;
const INTENT = {
  deployId: 'dd-test',
  env: 'production',
  channel: 'private',
  instances: ['mmo-server'],
  namespace: 'apps',
};

describe('the deployment descriptor', () => {
  let stateRoot;
  const previous = process.env.XDG_STATE_HOME;

  beforeEach(() => {
    stateRoot = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'descriptor-'));
    process.env.XDG_STATE_HOME = stateRoot;
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
    fs.removeSync(stateRoot);
  });

  /** Walks a planned deployment through the states named, as the deploy records them. */
  const walk = (states, sections = {}) =>
    states.reduce(
      (descriptor, state) => transitionDeployment(descriptor, state, sections[state] ?? {}),
      planDeployment(INTENT),
    );

  it('writes a planned descriptor, with its intent, into the lifecycle store', () => {
    const descriptor = planDeployment(INTENT);
    expect(descriptor.deploymentId).to.match(/^dep-\d{8}T\d{9}Z-[0-9a-f]{6}$/);
    expect(descriptor).to.include({
      schema: 2,
      state: 'planned',
      deployId: 'dd-test',
      env: 'production',
      artifactPolicy: 'immutable',
      channel: 'private',
    });
    expect(descriptor.previous).to.equal(null);
    const file = nodePath.join(
      stateRoot,
      'underpost',
      'lifecycle',
      'deployments',
      'dd-test',
      'production',
      `${descriptor.deploymentId}.json`,
    );
    expect(fs.readJsonSync(file)).to.deep.equal(descriptor);
    expect(readDescriptor(descriptor.deploymentId)).to.deep.equal(descriptor);
  });

  it('moves only along the state table and keeps every transition', () => {
    const descriptor = walk([
      'resolved',
      'built',
      'distributed',
      'configured',
      'applied',
      'ready',
      'promoted',
      'verified',
    ]);
    expect(descriptor.transitions.map(({ state }) => state)).to.deep.equal([
      'planned',
      'resolved',
      'built',
      'distributed',
      'configured',
      'applied',
      'ready',
      'promoted',
      'verified',
    ]);
    expect(descriptor.completedAt).to.not.equal('');
    expect(() => transitionDeployment(descriptor, 'applied')).to.throw('cannot move from verified to applied');
    expect(() => transitionDeployment(planDeployment({ ...INTENT, deployId: 'dd-other' }), 'applied')).to.throw(
      'cannot move from planned to applied',
    );
  });

  it('rolls back only a deployment that reached the cluster', () => {
    expect(DEPLOYMENT_TRANSITIONS.configured).to.not.include('rollback-started');
    expect(DEPLOYMENT_TRANSITIONS.resolved).to.not.include('failed-before-promotion');
    expect(DEPLOYMENT_TRANSITIONS.configured).to.not.include('failed-before-kubernetes-change');
    expect(DEPLOYMENT_TRANSITIONS.distributed).to.not.include('failed-before-host-change');
    expect(walk(['resolved', 'failed-before-host-change']).state).to.equal('failed-before-host-change');
    const failed = walk(['resolved', 'built', 'distributed', 'configured', 'failed-before-promotion']);
    expect(failed.state).to.equal('failed-before-promotion');
    const rolled = walk([
      'resolved',
      'built',
      'distributed',
      'configured',
      'applied',
      'rollback-started',
      'rollback-failed',
      'rollback-started',
      'rolled-back',
    ]);
    expect(rolled.state).to.equal('rolled-back');
  });

  it('refuses a second deployment while one is open, and names the newest verified one as rollback target', () => {
    const first = walk(['resolved', 'built', 'distributed', 'configured', 'applied', 'ready', 'promoted', 'verified']);
    const open = planDeployment(INTENT);
    expect(open.previous.deploymentId).to.equal(first.deploymentId);
    expect(() => planDeployment(INTENT)).to.throw(`Deployment ${open.deploymentId} of dd-test production is planned`);
    transitionDeployment(open, 'failed-before-host-change');
    expect(knownGoodDescriptor('dd-test', 'production').deploymentId).to.equal(first.deploymentId);
    expect(knownGoodDescriptor('dd-test', 'production', first.deploymentId)).to.equal(null);
    expect(deploymentDescriptors('dd-test', 'production').map(({ state }) => state)).to.deep.equal([
      'failed-before-host-change',
      'verified',
    ]);
  });

  it('records the component it deploys and the release group it belongs to', () => {
    const component = {
      kind: 'instance',
      workload: 'dd-test',
      family: 'mmo-server',
      runtime: 'game-server',
      repository: 'owner/game-server',
      instances: ['mmo-server', 'mmo-server-two'],
    };
    const descriptor = planDeployment({ ...INTENT, deployId: 'dd-test-mmo-server', component, group: 'grp-x' });
    expect(descriptor.component).to.deep.equal(component);
    expect(descriptor.group).to.equal('grp-x');
    expect(planDeployment({ ...INTENT, deployId: 'dd-other' }).component).to.deep.equal({ kind: 'workload' });
  });

  it('gives every environment a descriptor, immutable in production and ephemeral in any other', () => {
    expect(['production', 'test', 'development'].map(artifactPolicyOf)).to.deep.equal([
      'immutable',
      'ephemeral',
      'ephemeral',
    ]);
    const ephemeral = planDeployment({ ...INTENT, env: 'development', operationId: 'op-x', replicasFrom: 'profile' });
    expect(ephemeral).to.include({ schema: 2, artifactPolicy: 'ephemeral', operationId: 'op-x' });
    expect(ephemeral.rollout).to.include({ replicasFrom: 'profile' });
  });

  it('lets only an ephemeral deployment move from resolved to configured: an immutable one builds first', () => {
    const resolved = (env) => transitionDeployment(planDeployment({ ...INTENT, env }), 'resolved');
    expect(transitionDeployment(resolved('test'), 'configured').state).to.equal('configured');
    expect(() => transitionDeployment(resolved('production'), 'configured')).to.throw(
      'is immutable: it is built and distributed before configured',
    );
  });

  it('reads a format 1 descriptor as an immutable production deployment', () => {
    const descriptor = planDeployment(INTENT);
    const file = nodePath.join(
      stateRoot,
      'underpost',
      'lifecycle',
      'deployments',
      'dd-test',
      'production',
      `${descriptor.deploymentId}.json`,
    );
    const { artifactPolicy, operationId, ...earlier } = fs.readJsonSync(file);
    const formatOne = { ...earlier, schema: 1 };
    fs.writeJsonSync(file, { ...formatOne, digest: descriptorDigest(formatOne) });
    expect(readDescriptor(descriptor.deploymentId)).to.include({ schema: 1, state: 'planned' });
    expect(() =>
      transitionDeployment(transitionDeployment(readDescriptor(descriptor.deploymentId), 'resolved'), 'configured'),
    ).to.throw('is immutable');
  });

  it('refuses a descriptor whose content no longer matches its digest', () => {
    const descriptor = planDeployment(INTENT);
    const file = nodePath.join(
      stateRoot,
      'underpost',
      'lifecycle',
      'deployments',
      'dd-test',
      'production',
      `${descriptor.deploymentId}.json`,
    );
    fs.writeJsonSync(file, { ...fs.readJsonSync(file), channel: 'public' });
    expect(() => readDescriptor(descriptor.deploymentId)).to.throw('does not match its digest');
  });

  describe('the recovery of a stopped run', () => {
    const walkAs = (deployId, states, sections = {}, intents = {}) =>
      states.reduce(
        (descriptor, state) => {
          const moved = transitionDeployment(descriptor, state, sections[state] ?? {});
          return intents[state] ? beginOperation(moved, ...intents[state]) : moved;
        },
        planDeployment({ ...INTENT, deployId }),
      );
    const SERVING = {
      distributed: { artifacts: { image: { reference: `localhost/engine@${DIGEST}` }, content: { release: 'r-new' } } },
      applied: { rollout: { colour: { candidate: 'blue', previous: 'green' }, content: { previous: 'r-old' } } },
    };
    const observed = (overrides = {}) => ({ servingColour: 'green', candidatePods: 0, objects: [], ...overrides });

    it('records the last change that did not happen, from the record alone only before any side effect', () => {
      expect(recoveryOf(walkAs('dd-recover-a', ['resolved', 'built']), null)).to.deep.equal({
        action: 'record',
        state: 'failed-before-host-change',
      });
      const distributing = walkAs('dd-recover-b', ['resolved', 'built'], {}, { built: ['distribute'] });
      expect(recoveryOf(distributing, null)).to.deep.equal({
        action: 'record',
        state: 'failed-before-kubernetes-change',
      });
      expect(transitionDeployment(distributing, 'distributed').operations.at(-1)).to.include({ kind: 'distribute' });
      expect(transitionDeployment(distributing, 'distributed').operations.at(-1).result).to.deep.equal({
        state: 'distributed',
      });
    });

    it('reads the objects an open configure intended before it calls the failure', () => {
      const configuring = walkAs(
        'dd-recover-c',
        ['resolved', 'built', 'distributed'],
        {},
        { distributed: ['configure', { objects: [['secret', 'dd-x-production-env-1']] }] },
      );
      expect(recoveryOf(configuring, null)).to.include({ state: 'recovery-required' });
      expect(recoveryOf(configuring, observed({ objects: [true] }))).to.deep.equal({
        action: 'record',
        state: 'failed-before-promotion',
      });
      expect(recoveryOf(configuring, observed({ objects: [false] }))).to.deep.equal({
        action: 'record',
        state: 'failed-before-kubernetes-change',
      });
    });

    it('restores the previous descriptor only when the observed serving colour is one it knows', () => {
      const first = walkAs('dd-recover-d', [
        'resolved',
        'built',
        'distributed',
        'configured',
        'applied',
        'ready',
        'promoted',
        'verified',
      ]);
      const serving = walkAs('dd-recover-d', ['resolved', 'built', 'distributed', 'configured', 'applied'], SERVING);
      expect(recoveryOf(serving, observed({ servingColour: 'blue' }))).to.deep.equal({
        action: 'rollback',
        state: 'rollback-started',
        rollback: {
          previousDeployment: first.deploymentId,
          previousColour: 'green',
          candidateColour: 'blue',
          servingColour: 'blue',
          releaseState: 'promoting',
          contentRelease: 'r-new',
          previousRelease: 'r-old',
          image: `localhost/engine@${DIGEST}`,
        },
      });
      expect(recoveryOf(serving, observed({ servingColour: 'red' })).state).to.equal('recovery-required');
      expect(recoveryOf(serving, observed({ servingColour: '' })).state).to.equal('recovery-required');
      expect(recoveryOf(serving, null).state).to.equal('recovery-required');
    });

    it('never rolls back a first deployment, and leaves a recovery-required one to the operator', () => {
      const first = walkAs('dd-recover-e', ['resolved', 'built', 'distributed', 'configured', 'applied'], SERVING);
      expect(recoveryOf(first, observed({ servingColour: 'blue' }))).to.include({
        state: 'recovery-required',
        reason: 'no previous verified deployment to restore',
      });
      const held = transitionDeployment(first, 'recovery-required');
      expect(recoveryOf(held, observed())).to.include({ action: 'none', state: 'recovery-required' });
      expect(DEPLOYMENT_TRANSITIONS['recovery-required']).to.include('rollback-started');
      expect(() => planDeployment({ ...INTENT, deployId: 'dd-recover-e' })).to.throw('is recovery-required');
    });

    it('closes the newest deployment of a deploy id, or of the instance family --instance names', async () => {
      const server = planDeployment({
        ...INTENT,
        deployId: 'dd-recover-g-mmo-server',
        component: { kind: 'instance', workload: 'dd-recover-g', family: 'mmo-server', instances: ['mmo-server'] },
      });
      const engine = planDeployment({ ...INTENT, deployId: 'dd-recover-g' });
      const options = { env: 'production', observe: () => null };
      expect(await Underpost.deployment.recover('dd-recover-g', { ...options, instance: 'mmo-server' })).to.deep.equal({
        action: 'record',
        state: 'failed-before-host-change',
      });
      expect(readDescriptor(server.deploymentId).state).to.equal('failed-before-host-change');
      expect(readDescriptor(engine.deploymentId).state).to.equal('planned');
      expect(Underpost.deployment.show('dd-recover-g', { instance: 'mmo-server', field: 'state' })).to.equal(
        'failed-before-host-change',
      );
      await Underpost.deployment.recover('dd-recover-g', options);
      expect(readDescriptor(engine.deploymentId).state).to.equal('failed-before-host-change');
      let refused;
      await Underpost.deployment.recover('dd-recover-g', { ...options, instance: 'mmo-client' }).catch((error) => {
        refused = error;
      });
      expect(refused?.message).to.equal('No deployment of dd-recover-g-mmo-client');
    });

    it('records the newest deployment of a deploy id, which a host without its descriptor can authorize', async () => {
      const operator = { state: 'failed-before-promotion', error: 'routes-checked' };
      const request = { path: 'deployment', options: { env: 'production' }, node: 'control' };
      const [byDeployId] = invocationOperations({ ...request, args: ['record', 'dd-recover-h'] });
      expect(byDeployId.scope).to.deep.include({ deployIds: ['dd-recover-h'], environments: ['production'] });

      const closed = walkAs('dd-recover-h', ['failed-before-host-change']);
      const newest = walkAs('dd-recover-h', ['recovery-required']);
      await Underpost.deployment.record('dd-recover-h', { ...operator, env: 'production' });
      expect(readDescriptor(newest.deploymentId).state).to.equal('failed-before-promotion');
      expect(readDescriptor(newest.deploymentId).errors.at(-1).message).to.equal('routes-checked');
      expect(readDescriptor(closed.deploymentId).state).to.equal('failed-before-host-change');
    });

    it('keeps one open operation at a time', () => {
      const open = walkAs('dd-recover-f', ['resolved', 'built'], {}, { built: ['distribute'] });
      expect(() => beginOperation(open, 'configure')).to.throw('has the distribute operation open');
      expect(() => beginOperation(open, 'deploy')).to.throw('Unknown deployment operation');
    });
  });

  it('records a failure redacted', () => {
    const token = ['ghp', '_', 'q1W2'.repeat(8)].join('');
    const descriptor = transitionDeployment(
      planDeployment(INTENT),
      'failed-before-host-change',
      {},
      { error: `push token=${token}` },
    );
    expect(descriptor.errors).to.have.length(1);
    expect(JSON.stringify(descriptor)).to.not.include(token);
  });
});

describe('the verification of the pods of a deployment', () => {
  const descriptor = {
    artifacts: {
      image: { reference: `localhost/engine@${DIGEST}`, digest: DIGEST, nodes: [{ node: 'worker-b', digest: OTHER }] },
    },
    configuration: { configMap: { name: 'cm-1' }, secret: { name: 'env-1' } },
  };
  const pod = ({
    node = 'worker-a',
    imageID = `localhost/engine@${DIGEST}`,
    configMap = 'cm-1',
    secret = 'env-1',
    volumes = [],
  } = {}) => ({
    metadata: { name: `pod-${node}`, uid: `uid-${node}` },
    spec: {
      nodeName: node,
      volumes: [
        {
          name: 'configuration',
          projected: { sources: [{ configMap: { name: configMap } }, { secret: { name: secret } }] },
        },
        {
          name: 'underpost-workload-token',
          projected: { sources: [{ serviceAccountToken: { audience: 'underpost', path: 'token' } }] },
        },
        {
          name: 'kube-api-access-x7k2p',
          projected: {
            sources: [
              { serviceAccountToken: { expirationSeconds: 3607, path: 'token' } },
              { configMap: { name: 'kube-root-ca.crt', items: [{ key: 'ca.crt', path: 'ca.crt' }] } },
              { downwardAPI: { items: [{ path: 'namespace', fieldRef: { fieldPath: 'metadata.namespace' } }] } },
            ],
          },
        },
        ...volumes,
      ],
    },
    status: { containerStatuses: [{ name: 'app', image: `localhost/engine@${DIGEST}`, imageID }] },
  });

  it('reads the digest of every image identity form', () => {
    expect(imageDigestOf(`docker.io/library/x@${DIGEST}`)).to.equal(DIGEST);
    expect(imageDigestOf(DIGEST)).to.equal(DIGEST);
    expect(imageDigestOf('localhost/engine:latest')).to.equal('');
  });

  it('passes pods that run the digest of their node and mount the configuration of the descriptor', () => {
    const result = verifyPods(descriptor, [pod(), pod({ node: 'worker-b', imageID: `localhost/engine@${OTHER}` })]);
    expect(result.problems).to.deep.equal([]);
    expect(result.ok).to.equal(true);
    expect(result.pods.map(({ name }) => name)).to.deep.equal(['pod-worker-a', 'pod-worker-b']);
  });

  it('fails a pod with another image, another configuration, or no pod at all', () => {
    const result = verifyPods(descriptor, [
      pod({ imageID: `localhost/engine@${OTHER}` }),
      pod({ node: 'worker-c', secret: 'env-0' }),
      pod({
        node: 'worker-d',
        volumes: [{ name: 'other', projected: { sources: [{ configMap: { name: 'cm-2' } }] } }],
      }),
    ]);
    expect(result.ok).to.equal(false);
    expect(result.problems).to.deep.equal([
      `pod-worker-a/app runs ${OTHER}, not ${DIGEST}`,
      'pod-worker-c mounts cm-1 and env-0',
      'pod-worker-d mounts cm-1,cm-2 and env-1',
    ]);
    expect(verifyPods(descriptor, []).problems).to.deep.equal(['no pod runs the colour']);
  });

  it('takes a pod with no configuration only from an image that serves its workload', () => {
    const bare = pod();
    bare.spec.volumes = bare.spec.volumes.filter(({ name }) => name !== 'configuration');
    expect(verifyPods(descriptor, [bare], { imageEntry: true }).problems).to.deep.equal([]);
    expect(verifyPods(descriptor, [bare]).problems).to.deep.equal(['pod-worker-a mounts no ConfigMap and no Secret']);
    expect(verifyPods(descriptor, [pod()], { imageEntry: true }).problems).to.deep.equal([
      'pod-worker-a mounts cm-1 and env-1',
    ]);
    bare.status.containerStatuses[0].imageID = `localhost/engine@${OTHER}`;
    expect(verifyPods(descriptor, [bare], { imageEntry: true }).ok).to.equal(false);
  });
});

describe('the verification of the pods of an ephemeral deployment', () => {
  const descriptor = {
    artifactPolicy: 'ephemeral',
    artifacts: { image: { strategy: 'runtime-image', reference: 'underpost/underpost-engine:v4.5.0' } },
  };
  const pod = (image = 'underpost/underpost-engine:v4.5.0') => ({
    metadata: { name: 'pod-a', uid: 'uid-a' },
    spec: { nodeName: 'worker-a', containers: [{ name: 'app', image }] },
    status: { containerStatuses: [{ name: 'app', image, imageID: `docker.io/underpost/underpost-engine@${DIGEST}` }] },
  });

  it('passes pods that run the image of the record, and records the digest each one resolved', () => {
    const result = verifyPods(descriptor, [pod()]);
    expect(result.ok).to.equal(true);
    expect(result.pods[0].containers[0].digest).to.equal(DIGEST);
  });

  it('fails a pod that runs another image, and no pod at all', () => {
    expect(verifyPods(descriptor, [pod('underpost/underpost-engine:latest')]).problems).to.deep.equal([
      'pod-a runs underpost/underpost-engine:latest, not underpost/underpost-engine:v4.5.0',
    ]);
    expect(verifyPods(descriptor, []).problems).to.deep.equal(['no pod runs the colour']);
  });

  it('checks the image of each instance of an ephemeral instance family', () => {
    const family = { artifactPolicy: 'ephemeral', artifacts: { image: { instances: { game: 'example/game:v1' } } } };
    expect(verifyInstancePods(family, 'game', [pod('example/game:v1')]).ok).to.equal(true);
    expect(verifyInstancePods(family, 'game', [pod()]).problems).to.deep.equal([
      'pod-a runs underpost/underpost-engine:v4.5.0, not example/game:v1',
    ]);
  });
});

describe('the verification of the pods of an instance deployment', () => {
  const descriptor = {
    artifacts: { image: { digest: DIGEST, nodes: [] } },
    configuration: { secrets: { 'mmo-server': { name: 'dd-test-mmo-server-production-env-1' } } },
  };
  const pod = ({
    envFrom = [{ secretRef: { name: 'dd-test-mmo-server-production-env-1' } }],
    imageID,
    volumes = [],
  } = {}) => ({
    metadata: { name: 'pod-a', uid: 'uid-a' },
    spec: { nodeName: 'worker-a', containers: [{ name: 'app', envFrom }], volumes },
    status: { containerStatuses: [{ name: 'app', imageID: imageID ?? `localhost/game@${DIGEST}` }] },
  });

  it('passes a pod that runs the digest and reads only the immutable Secret of its instance', () => {
    const result = verifyInstancePods(descriptor, 'mmo-server', [
      pod({ volumes: [{ name: 'configuration', projected: { sources: [{ downwardAPI: { items: [] } }] } }] }),
    ]);
    expect(result.problems).to.deep.equal([]);
    expect(result.pods[0]).to.include({ name: 'pod-a', node: 'worker-a' });
  });

  it('fails a pod that reads underpost-config, a mutable Secret or another image', () => {
    const result = verifyInstancePods(descriptor, 'mmo-server', [
      pod({
        envFrom: [
          { secretRef: { name: 'underpost-config' } },
          { secretRef: { name: 'dd-test-mmo-server-production-env' } },
        ],
        imageID: `localhost/game@${OTHER}`,
      }),
    ]);
    expect(result.problems).to.deep.equal([
      `pod-a/app runs ${OTHER}, not ${DIGEST}`,
      'pod-a reads underpost-config, dd-test-mmo-server-production-env',
    ]);
    expect(verifyInstancePods(descriptor, 'mmo-client', []).problems).to.deep.equal([
      'the descriptor names no Secret of mmo-client',
      'no pod runs mmo-client',
    ]);
  });
});
