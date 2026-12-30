// The input contract of each runner that has one. Everything is in memory: a contract reads no file and no cluster.

import { describe, expect, it } from 'vitest';
import {
  COLOURS,
  RUNNER_INPUTS,
  TEMPLATE_DEPLOY_MODES,
  deployStateInputFactory,
  givenOptions,
  instanceInputFactory,
  instancePromoteInputFactory,
  optionTypeOf,
  promoteInputFactory,
  runnerInputFactory,
  scopeOptions,
  sshDeployInputFactory,
  syncInputFactory,
  templateDeployInputFactory,
} from '../../../packages/underpost-cli/src/server/rollout/runner-input.js';
import { repeatedFlags } from '../../../packages/underpost-cli/src/cli/run.js';

const DEPLOYMENT = 'dep-20261206T000000000Z-abcdef';
const REVISION = '0123456789abcdef0123456789abcdef01234567';

/** The runners whose target is one deployment in one cluster, with the options of a valid call of each. */
const CLUSTER_RUNNERS = {
  'deploy-state': [deployStateInputFactory, { deployId: 'dd-core', env: 'development' }],
  promote: [promoteInputFactory, { deployId: 'dd-core', env: 'development', traffic: 'green' }],
  'instance-promote': [
    instancePromoteInputFactory,
    { deployId: 'dd-core', instanceId: 'api', env: 'development', traffic: 'green' },
  ],
  sync: [syncInputFactory, { deployId: 'dd-core', env: 'development' }],
  instance: [instanceInputFactory, { deployId: 'dd-core', instanceId: 'api', env: 'development' }],
};

describe('runner input: the shared rules', () => {
  const pathless = Object.keys(RUNNER_INPUTS).filter((runner) => !RUNNER_INPUTS[runner].path);
  const pathTyped = Object.keys(RUNNER_INPUTS).filter((runner) => RUNNER_INPUTS[runner].path);

  it.each(pathless)('%s refuses a positional path', (runner) => {
    expect(() => givenOptions(runner, { path: 'dd-core,production', options: {} })).toThrow(
      `${runner} takes no positional path ("dd-core,production")`,
    );
  });

  it.each(pathTyped)('%s parses the positional path to the type of its contract', (runner) => {
    const expected = RUNNER_INPUTS[runner].path === 'list' ? ['dd-core', 'production'] : 'dd-core,production';
    expect(givenOptions(runner, { path: 'dd-core,production', options: {} }).path).toEqual(expected);
  });

  it.each(Object.keys(RUNNER_INPUTS))('%s refuses an option outside its contract', (runner) => {
    expect(() => givenOptions(runner, { options: { notAnOption: 'x' } })).toThrow('--not-an-option');
  });

  it('gives no option for undefined, null and a flag that is false', () => {
    expect(
      givenOptions('promote', { options: { deployId: undefined, env: null, all: false, traffic: 'blue' } }),
    ).toEqual({ traffic: 'blue' });
  });

  it('names each flag that occurs more than once, and stops at --', () => {
    expect(repeatedFlags(['run', 'sync', '--env', 'a', '--env=b', '--kind', '--', '--kind'])).toEqual(['--env']);
  });

  it.each(Object.entries(CLUSTER_RUNNERS))('%s refuses --dev and names --env', (runner, [factory, options]) => {
    expect(() => factory({ options: { ...options, dev: true } })).toThrow('--env development, not --dev');
  });

  it.each(Object.entries(CLUSTER_RUNNERS))('%s takes one environment of the list', (runner, [factory, options]) => {
    expect(() => factory({ options: { ...options, env: 'staging' } })).toThrow(
      '--env takes production, development, test',
    );
    expect(factory({ options: { ...options, env: 'test' } }).env).toBe('test');
  });

  it.each(Object.entries(CLUSTER_RUNNERS))(
    '%s takes one deploy id, never a list or a path',
    (runner, [factory, options]) => {
      for (const deployId of ['dd-core,dd-test', '../dd-core', 'dd core', 'DD-CORE'])
        expect(() => factory({ options: { ...options, deployId } })).toThrow('--deploy-id takes one id');
    },
  );

  it.each(Object.entries(CLUSTER_RUNNERS).filter(([runner]) => runner !== 'deploy-state'))(
    '%s takes one cluster type',
    (runner, [factory, options]) => {
      expect(() => factory({ options: { ...options, kind: true, kubeadm: true } })).toThrow('--kind');
      expect(factory({ options: { ...options, k3s: true } }).scope).toEqual({ k3s: true });
    },
  );

  it.each(Object.entries(CLUSTER_RUNNERS))('%s puts the namespaces in its scope', (runner, [factory, options]) => {
    const input = factory({ options: { ...options, namespace: 'apps', namespaceWorkloads: 'apps-next' } });
    expect(input.scope).toEqual({ namespace: 'apps', namespaceWorkloads: 'apps-next' });
    expect(Object.isFrozen(input)).toBe(true);
    expect(Object.isFrozen(input.scope)).toBe(true);
  });

  it('keeps the decisions of a runner out of the options it gives the next one', () => {
    const run = { deployId: 'a,b', instanceId: 'x', dev: true, replicas: 2, nodeName: '', quicPort: 0, kubeadm: true };
    expect(
      scopeOptions('instance', { ...run, gatewayClass: 'eg', namespace: 'apps', runtimeImage: 'express' }),
    ).toEqual({
      kubeadm: true,
      gatewayClass: 'eg',
      namespace: 'apps',
    });
  });
});

describe('runner input: deploy-state', () => {
  it('needs the deployment and the environment', () => {
    expect(() => deployStateInputFactory({ options: { deployId: 'dd-core' } })).toThrow('--deploy-id <id> --env');
    expect(() => deployStateInputFactory({ options: { env: 'production' } })).toThrow('--deploy-id <id> --env');
  });

  it.each([
    [{}, 'deploy'],
    [{ sync: true }, 'sync-and-deploy'],
    [{ init: true }, 'init'],
  ])('selects the operation of %j', (flags, operation) => {
    expect(deployStateInputFactory({ options: { deployId: 'dd-core', env: 'production', ...flags } })).toMatchObject({
      deployId: 'dd-core',
      env: 'production',
      operation,
      recover: false,
      json: false,
    });
  });

  it('refuses two operations, and a recovery of a first deployment', () => {
    const target = { deployId: 'dd-core', env: 'production' };
    expect(() => deployStateInputFactory({ options: { ...target, sync: true, init: true } })).toThrow(
      '--sync and --init',
    );
    expect(() => deployStateInputFactory({ options: { ...target, init: true, recover: true } })).toThrow(
      '--recover and --init exclude each other',
    );
  });
});

describe('runner input: promote', () => {
  const direct = { deployId: 'dd-core', env: 'production', traffic: 'green' };

  it('routes one deployment to the colour the caller names', () => {
    expect(promoteInputFactory({ options: { ...direct, kubeadm: true, dryRun: true, json: true } })).toEqual({
      mode: 'one',
      deployId: 'dd-core',
      env: 'production',
      traffic: 'green',
      deployment: '',
      rollback: false,
      recover: false,
      dryRun: true,
      json: true,
      scope: { kubeadm: true },
    });
  });

  it('never selects a colour', () => {
    expect(() => promoteInputFactory({ options: { deployId: 'dd-core', env: 'production' } })).toThrow(
      'it never selects a colour',
    );
    expect(() => promoteInputFactory({ options: { ...direct, traffic: 'red' } })).toThrow(
      `--traffic takes ${COLOURS.join(' or ')}`,
    );
  });

  it('needs the environment and one target in direct mode', () => {
    expect(() => promoteInputFactory({ options: { deployId: 'dd-core', traffic: 'green' } })).toThrow('--env');
    expect(() => promoteInputFactory({ options: { env: 'production', traffic: 'green' } })).toThrow(
      '--deploy-id <id> or --all',
    );
  });

  it('takes --all in place of a deployment, and gives the literal id dd no meaning', () => {
    expect(promoteInputFactory({ options: { all: true, env: 'production', traffic: 'green' } })).toMatchObject({
      mode: 'all',
      deployId: '',
    });
    expect(() => promoteInputFactory({ options: { ...direct, all: true } })).toThrow('--all names every routed');
    expect(promoteInputFactory({ options: { ...direct, deployId: 'dd' } })).toMatchObject({
      mode: 'one',
      deployId: 'dd',
    });
    expect(() =>
      promoteInputFactory({ options: { all: true, env: 'production', traffic: 'green', recover: true } }),
    ).toThrow('a recovery restores one deployment');
  });

  it('takes the colour of a deployment descriptor, or its previous one', () => {
    expect(promoteInputFactory({ options: { deployment: DEPLOYMENT } })).toMatchObject({
      mode: 'deployment',
      deployment: DEPLOYMENT,
      rollback: false,
    });
    expect(promoteInputFactory({ options: { deployment: DEPLOYMENT, rollback: true, recover: true } })).toMatchObject({
      rollback: true,
      recover: true,
    });
    expect(() => promoteInputFactory({ options: { deployment: DEPLOYMENT, traffic: 'green' } })).toThrow(
      '--traffic and --deployment exclude each other',
    );
    expect(() => promoteInputFactory({ options: { ...direct, rollback: true } })).toThrow('it takes --deployment');
    expect(() => promoteInputFactory({ options: { deployment: 'latest' } })).toThrow(
      '--deployment takes a deployment id',
    );
  });

  it('changes no replica count', () => {
    expect(() => promoteInputFactory({ options: { ...direct, replicas: '2' } })).toThrow('it takes no --replicas');
  });
});

describe('runner input: instance-promote', () => {
  const direct = { deployId: 'dd-cyberia', instanceId: 'mmo-server', env: 'production', traffic: 'green' };

  it('routes one family, or one instance with --instance-only', () => {
    expect(instancePromoteInputFactory({ options: direct })).toMatchObject({
      mode: 'colour',
      deployId: 'dd-cyberia',
      instanceId: 'mmo-server',
      instanceOnly: false,
      traffic: 'green',
    });
    expect(instancePromoteInputFactory({ options: { ...direct, instanceOnly: true } }).instanceOnly).toBe(true);
  });

  it('needs the deployment, the instance, the environment and the colour in direct mode', () => {
    for (const missing of ['deployId', 'instanceId', 'env', 'traffic']) {
      const { [missing]: _removed, ...options } = direct;
      expect(() => instancePromoteInputFactory({ options })).toThrow();
    }
    expect(() => instancePromoteInputFactory({ options: { ...direct, instanceId: 'a,b' } })).toThrow(
      '--instance-id takes one id',
    );
  });

  it('takes the colours of a deployment descriptor, with an instance of it as a filter', () => {
    expect(instancePromoteInputFactory({ options: { deployment: DEPLOYMENT, rollback: true } })).toMatchObject({
      mode: 'deployment',
      deployId: '',
      instanceId: '',
      rollback: true,
    });
    expect(
      instancePromoteInputFactory({ options: { deployment: DEPLOYMENT, instanceId: 'mmo-server' } }).instanceId,
    ).toBe('mmo-server');
    expect(() => instancePromoteInputFactory({ options: { deployment: DEPLOYMENT, traffic: 'blue' } })).toThrow(
      '--traffic and --deployment exclude each other',
    );
    expect(() => instancePromoteInputFactory({ options: { deployment: DEPLOYMENT, instanceOnly: true } })).toThrow(
      '--instance-only takes --instance-id',
    );
  });

  it.each(['targetTrafficById', 'noBackendCheckpoint'])('takes no %s: it is state of the orchestration', (name) => {
    expect(() => instancePromoteInputFactory({ options: { ...direct, [name]: true } })).toThrow();
    expect(() => instanceInputFactory({ options: { ...direct, [name]: true } })).toThrow();
  });
});

describe('runner input: sync', () => {
  const development = { deployId: 'dd-core', env: 'development' };

  it('needs the deployment and the environment: it has no default target', () => {
    expect(() => syncInputFactory({ options: { env: 'development' } })).toThrow('sync takes --deploy-id <id>');
    expect(() => syncInputFactory({ options: { deployId: 'dd-core' } })).toThrow('sync takes --env <environment>');
  });

  it('runs a production deployment from its descriptor, which a sync with no --deployment makes', () => {
    expect(syncInputFactory({ options: { deployId: 'dd-core', env: 'production' } })).toMatchObject({
      mode: 'rollout',
      env: 'production',
      deployment: '',
    });
    for (const override of [{ image: 'engine:1' }, { cmd: 'npm start' }])
      expect(() => syncInputFactory({ options: { deployId: 'dd-core', env: 'production', ...override } })).toThrow(
        'a production sync runs the image and command of the deployment it makes',
      );
    expect(syncInputFactory({ options: { deployId: 'dd-core', deployment: DEPLOYMENT } })).toMatchObject({
      mode: 'rollout',
      env: '',
      deployment: DEPLOYMENT,
    });
    for (const override of [{ image: 'engine:1' }, { cmd: 'npm start' }])
      expect(() => syncInputFactory({ options: { deployId: 'dd-core', deployment: DEPLOYMENT, ...override } })).toThrow(
        'the deployment names the image and the pod command',
      );
  });

  it('keeps the rollout options in its scope, and the pod count as its own decision', () => {
    const input = syncInputFactory({
      options: {
        ...development,
        replicas: '3',
        kubeadm: true,
        image: 'engine:1',
        cmd: 'a,b',
        deployIdCronJobs: 'none',
      },
    });
    expect(input).toMatchObject({ mode: 'rollout', replicas: 3, recover: false, dryRun: false });
    expect(input.scope).toEqual({ kubeadm: true, image: 'engine:1', cmd: 'a,b', deployIdCronJobs: 'none' });
    expect(syncInputFactory({ options: development }).replicas).toBeNull();
  });

  it.each(['0', '-1', 'two', '1.5'])('refuses the pod count %j', (replicas) => {
    expect(() => syncInputFactory({ options: { ...development, replicas } })).toThrow(
      '--replicas takes a whole number',
    );
  });

  it.each([
    ['build', '--render-only'],
    ['versions', 'it takes no --versions'],
    ['traffic', 'it takes no --traffic'],
  ])('refuses --%s with a reason', (name, reason) => {
    expect(() => syncInputFactory({ options: { ...development, [name]: name === 'build' ? true : 'green' } })).toThrow(
      reason,
    );
  });

  it('renders the manifests only, with no option that changes a host or a cluster', () => {
    expect(
      syncInputFactory({ options: { ...development, renderOnly: true, replicas: '1', kind: true } }),
    ).toMatchObject({
      mode: 'render',
      replicas: 1,
    });
    for (const option of [{ timezone: 'none' }, { deployIdCronJobs: 'none' }, { recover: true }, { dryRun: true }])
      expect(() => syncInputFactory({ options: { ...development, renderOnly: true, ...option } })).toThrow(
        '--render-only changes no host and no cluster',
      );
  });
});

describe('runner input: instance', () => {
  const development = { deployId: 'dd-cyberia', instanceId: 'mmo-server', env: 'development' };

  it('needs the deployment, the instance and the environment', () => {
    expect(() => instanceInputFactory({ options: { instanceId: 'mmo-server', env: 'development' } })).toThrow(
      '--deploy-id <id> and --instance-id <id>',
    );
    expect(() => instanceInputFactory({ options: { deployId: 'dd-cyberia', env: 'development' } })).toThrow(
      '--deploy-id <id> and --instance-id <id>',
    );
    expect(() => instanceInputFactory({ options: { deployId: 'dd-cyberia', instanceId: 'mmo-server' } })).toThrow(
      'instance takes --env <environment>',
    );
  });

  it('deploys a production family from its descriptor only', () => {
    expect(() => instanceInputFactory({ options: { ...development, env: 'production', replicas: '2' } })).toThrow(
      'A production instance deploys from its deployment: pass --deployment <id> for dd-cyberia/mmo-server',
    );
    expect(
      instanceInputFactory({ options: { deployId: 'dd-cyberia', instanceId: 'mmo-server', deployment: DEPLOYMENT } }),
    ).toMatchObject({ mode: 'rollout', image: 'deployment', env: '' });
    for (const override of [{ imageName: 'x:1' }, { sourceRevision: REVISION }, { traffic: 'green' }])
      expect(() =>
        instanceInputFactory({
          options: { deployId: 'dd-cyberia', instanceId: 'mmo-server', deployment: DEPLOYMENT, ...override },
        }),
      ).toThrow('the deployment names the image and the colours');
  });

  it.each([
    [{}, 'declared'],
    [{ imageName: 'localhost/game:1' }, 'name'],
    [{ sourceRevision: REVISION, buildPath: '/src/game' }, 'revision'],
  ])('names one image source for %j', (options, image) => {
    expect(instanceInputFactory({ options: { ...development, ...options } }).image).toBe(image);
  });

  it('refuses two image sources, a branch as a revision, and a build path with no revision', () => {
    expect(() =>
      instanceInputFactory({ options: { ...development, imageName: 'x:1', sourceRevision: REVISION } }),
    ).toThrow('give one image source');
    expect(() => instanceInputFactory({ options: { ...development, sourceRevision: 'main' } })).toThrow(
      'a full commit id, never a branch',
    );
    expect(() => instanceInputFactory({ options: { ...development, buildPath: '/src/game' } })).toThrow(
      '--build-path takes --source-revision',
    );
    expect(() => instanceInputFactory({ options: { ...development, image: 'x:1' } })).toThrow(
      '--image-name, not --image',
    );
  });

  it('only prints the hosts with --expose, in every environment', () => {
    expect(
      instanceInputFactory({ options: { ...development, env: 'production', expose: true, etcHosts: true } }),
    ).toMatchObject({
      mode: 'expose',
      scope: { etcHosts: true },
    });
    expect(() => instanceInputFactory({ options: { ...development, expose: true, replicas: '1' } })).toThrow(
      '--expose deploys nothing',
    );
  });
});

describe('runner input: ssh-deploy', () => {
  it('names one deployment and one operation', () => {
    const deployment = 'dep-20261207T000000000Z-abcdef';
    expect(sshDeployInputFactory({ options: { deployId: 'dd-core', deployment } })).toEqual({
      deployId: 'dd-core',
      deployment,
      operation: 'deploy',
      dryRun: false,
    });
    expect(() => sshDeployInputFactory({ options: { deployId: 'dd-core' } })).toThrow(
      'ssh-deploy of a deploy reconciles one verified deployment: give --deployment <id>',
    );
    expect(() => sshDeployInputFactory({ options: { deployId: 'dd-core', sync: true, deployment } })).toThrow(
      '--deployment names the deployment a deploy reconciles: sync-and-deploy makes its own',
    );
    expect(sshDeployInputFactory({ options: { deployId: 'dd-core', sync: true } })).toMatchObject({
      operation: 'sync-and-deploy',
    });
  });

  it('refuses --cd: ssh-deploy dispatches the CD only', () => {
    expect(() => sshDeployInputFactory({ options: { deployId: 'dd-core', cd: true } })).toThrow('it takes no --cd');
  });
});

describe('runner input: template-deploy', () => {
  it('publishes by default, with a CD of one deployment only with --cd', () => {
    expect(templateDeployInputFactory({ options: {} }).mode).toBe('publish');
    expect(templateDeployInputFactory({ options: { cd: true, deployId: 'dd-core', sync: true } })).toMatchObject({
      mode: 'publish',
      operation: 'sync-and-deploy',
    });
    expect(() => templateDeployInputFactory({ options: { cd: true } })).toThrow('--cd takes --deploy-id <id>');
    // A CD after a publication releases the source: a deploy of a verified deployment publishes nothing.
    expect(() => templateDeployInputFactory({ options: { cd: true, deployId: 'dd-core' } })).toThrow(
      'give --sync or --init. A deploy of a verified deployment publishes nothing',
    );
  });

  it('names the environment of a stored plan with --env', () => {
    expect(TEMPLATE_DEPLOY_MODES.plan.options).toContain('env');
    expect(
      templateDeployInputFactory({ options: { plan: true, channel: 'private', env: 'validation', allConfigs: true } }),
    ).toMatchObject({ mode: 'plan' });
    expect(() => templateDeployInputFactory({ options: { plan: true, environment: 'validation' } })).toThrow(
      '--environment',
    );
  });

  it('takes one lifecycle mode', () => {
    expect(() => templateDeployInputFactory({ options: { plan: true, execute: true } })).toThrow(
      'give one lifecycle mode',
    );
  });
});

describe('runner input: one entry point', () => {
  it('gives the input of the contract factory of a runner that has one', () => {
    const params = { options: { deployId: 'dd-core', env: 'production', replicas: '2' } };
    expect(runnerInputFactory('sync', params)).toEqual(syncInputFactory(params));
    const deploy = { options: { deployment: 'dep-20261207T000000000Z-abcdef', restart: true, timeoutResponse: '5s' } };
    expect(runnerInputFactory('deploy', deploy)).toEqual({
      deployment: 'dep-20261207T000000000Z-abcdef',
      deployId: '',
      env: '',
      restart: true,
      dryRun: false,
      json: false,
      scope: { timeoutResponse: '5s' },
    });
    const state = { options: { deployId: 'dd-core', env: 'production', sync: true } };
    expect(runnerInputFactory('deploy-state', state)).toEqual(deployStateInputFactory(state));
  });

  it('reads the traffic of the environments it names, and refuses a call that names none', () => {
    expect(runnerInputFactory('get-traffic', { options: { env: 'development,production' } })).toEqual({
      env: ['development', 'production'],
    });
    for (const params of [{ options: {} }, { path: 'app.example.com', options: {} }])
      expect(() => runnerInputFactory('get-traffic', params)).toThrow(
        `get-traffic: ${RUNNER_INPUTS['get-traffic'].usage}`,
      );
  });

  it('gives the options of the caller for every other runner, each parsed to its type', () => {
    expect(
      runnerInputFactory('instance-build-manifest', {
        options: { deployId: 'dd-core', instanceId: 'api', env: 'production' },
      }),
    ).not.toHaveProperty('replicas');
  });

  it('refuses a runner with no contract, and a call without the options the contract needs', () => {
    expect(() => runnerInputFactory('service', {})).toThrow('Runner not found: service');
    for (const [runner, { requires, usage }] of Object.entries(RUNNER_INPUTS)) {
      if (!requires) continue;
      expect(() => runnerInputFactory(runner, { options: {} }), runner).toThrow(`${runner}: ${usage}`);
      for (const name of requires) expect(optionTypeOf(runner, name), `${runner} ${name}`).not.toBe('');
    }
  });

  it('types an option of the contract and a namespace option, and no other', () => {
    expect(optionTypeOf('sync', 'replicas')).toBe('count');
    expect(optionTypeOf('sync', 'versions')).toBe('');
    expect(optionTypeOf('ssh-deploy', 'namespace')).toBe('');
    expect(optionTypeOf('sync', 'namespace')).toBe('string');
  });
});
