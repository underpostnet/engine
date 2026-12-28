'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import { loadAll } from 'js-yaml';
import { INTERNAL_PORT_NAME } from '@underpostnet/runtime/status';
import Underpost from '../../../packages/underpost-cli/src/index.js';
import {
  planDeployment,
  transitionDeployment,
  verifyPods,
} from '../../../packages/underpost-cli/src/server/release/deployment-descriptor.js';

const IMAGE = `localhost/engine-cyberia@sha256:${'a'.repeat(64)}`;
const BUNDLE = `v1-abc/client-1@sha256:${'d'.repeat(64)}`;
const CONFIGURATION = {
  configMap: {
    name: 'dd-node-template-test-production-conf-0123',
    uid: 'uid-cm',
    items: [{ key: 'k1', path: 'conf/dd-node-template-test/conf.server.json' }],
  },
  secret: {
    name: 'dd-node-template-test-production-env-4567',
    uid: 'uid-env',
    items: [{ key: 'k2', path: 'conf/dd-node-template-test/.env.production' }],
    revision: 'b'.repeat(40),
    recipients: { path: 'secrets/.sops.yaml', revision: 'c'.repeat(40) },
  },
  digest: 'digest-1',
  bundle: BUNDLE,
};

const manifest = (options = {}) =>
  Underpost.deploy.deploymentYamlPartsFactory({
    deployId: 'dd-node-template-test',
    env: 'production',
    suffix: 'green',
    replicas: 1,
    image: IMAGE,
    namespace: 'apps',
    readinessProbe: { tcpSocket: { port: 3032 } },
    internalStatusPort: 3031,
    ...options,
  });

describe('the internal port of a workload', () => {
  const documents = (options) => loadAll(manifest(options).replace('{{ports}}', '    - name: a\n      port: 3032\n'));

  it('has a name in the pod, which Prometheus discovers, and no Service publishes it', () => {
    const [deployment, service] = documents({ containerPort: 3032 });
    expect(deployment.spec.template.spec.containers[0].ports).to.deep.equal([
      { containerPort: 3032 },
      { name: INTERNAL_PORT_NAME, containerPort: 3031 },
    ]);
    expect(service.spec.ports.map(({ port }) => port)).to.deep.equal([3032]);
  });

  it('is absent from a workload with no internal endpoint', () => {
    const [deployment] = documents({ internalStatusPort: undefined });
    expect(deployment.spec.template.spec.containers[0]).to.not.have.property('ports');
  });
});

describe('a workload manifest with a descriptor configuration', () => {
  it('mounts the ConfigMap and the Secret read-only, injects no other Secret, and states NODE_ENV', () => {
    const yaml = manifest({ configuration: CONFIGURATION });
    expect(yaml).to.not.include('envFrom');
    expect(yaml).to.not.include('underpost-config');
    expect(yaml).to.match(/- name: NODE_ENV\n\s+value: "production"/);
    expect(yaml).to.match(/- name: UNDERPOST_INTERNAL_PORT\n\s+value: "3031"/);
    expect(yaml).to.match(/mountPath: \/home\/dd\/configuration\n\s+readOnly: true/);
    const projected = JSON.parse(/projected: (\{.*\})/.exec(yaml)[1]);
    expect(projected.sources).to.deep.equal([
      { configMap: { name: CONFIGURATION.configMap.name, items: CONFIGURATION.configMap.items } },
      { secret: { name: CONFIGURATION.secret.name, items: CONFIGURATION.secret.items } },
      {
        downwardAPI: {
          items: [{ path: 'underpost/pod-annotations', fieldRef: { fieldPath: 'metadata.annotations' } }],
        },
      },
    ]);
  });

  it('annotates the pod with the identities its startup check compares, and checks before it starts', () => {
    const yaml = manifest({
      configuration: { ...CONFIGURATION, identity: { 'underpost.net/deployment-id': 'dep-1' } },
    });
    expect(yaml).to.match(
      / {4}metadata:\n {6}labels:\n[\s\S]* {6}annotations:\n {8}underpost\.net\/deployment-id: "dep-1"\n {4}spec:/,
    );
    expect(yaml.indexOf('underpost deployment check-pod /home/dd/configuration')).to.be.lessThan(
      yaml.indexOf('underpost start'),
    );
  });

  it('runs the command the descriptor implies: no clone, no pull, the pinned bundle', () => {
    const yaml = manifest({ configuration: CONFIGURATION });
    expect(yaml).to.include('cp -rL /home/dd/configuration/conf /home/dd/engine/engine-private/');
    expect(yaml).to.include(`--skip-pull-repo-base --skip-pull-private-repo --bundle ${BUNDLE}`);
    expect(yaml).to.not.match(/underpost clone|git clone/);
  });

  it('starts the entry of an image that serves the workload: no command, no configuration, its identity kept', () => {
    const identity = { 'underpost.net/deployment-id': 'dep-1' };
    for (const configuration of [{ ...CONFIGURATION, identity }, undefined]) {
      const yaml = manifest({ configuration, imageEntry: true });
      const [{ spec }] = loadAll(yaml.replace('{{ports}}', ''));
      const [container] = spec.template.spec.containers;
      expect(container).to.not.have.any.keys('command', 'args', 'envFrom', 'volumeMounts');
      expect(container.env).to.deep.include({ name: 'UNDERPOST_INTERNAL_PORT', value: '3031' });
      expect(container.readinessProbe).to.deep.equal({ tcpSocket: { port: 3032 } });
      expect(spec.template.spec.volumes ?? []).to.deep.equal([]);
      expect(spec.template.metadata.annotations ?? {}).to.deep.equal(configuration ? identity : {});
    }
  });

  it('makes pods that the pod check of the rollout takes, for both kinds of workload', () => {
    const digest = `sha256:${'a'.repeat(64)}`;
    const descriptor = { artifacts: { image: { digest, nodes: [] } }, configuration: CONFIGURATION };
    for (const imageEntry of [true, false]) {
      const [{ spec }] = loadAll(manifest({ configuration: CONFIGURATION, imageEntry }).replace('{{ports}}', ''));
      const pod = {
        metadata: { name: 'pod-a' },
        spec: spec.template.spec,
        status: { containerStatuses: [{ name: 'app', image: IMAGE, imageID: IMAGE }] },
      };
      expect(verifyPods(descriptor, [pod], { imageEntry }).problems).to.deep.equal([]);
    }
  });

  it('keeps the projections for a manifest without a descriptor', () => {
    const yaml = manifest({ cmd: ['true'], env: 'development' });
    expect(yaml).to.include('name: underpost-config');
    expect(yaml).to.not.include('projected:');
  });
});

describe('an instance manifest with a descriptor environment', () => {
  it('reads only its immutable Secret through envFrom, annotates the pod and checks it before its process', () => {
    const yaml = manifest({
      deployId: 'dd-node-template-test-game',
      cmd: ['exec /home/dd/engine/game/server'],
      environment: {
        secret: 'dd-node-template-test-game-production-env-89ab',
        identity: { 'underpost.net/deployment-id': 'dep-2', 'underpost.net/component': 'instance' },
      },
    });
    expect(yaml).to.not.include('underpost-config');
    expect(yaml.match(/secretRef:\n\s+name: (\S+)/g)).to.deep.equal([
      'secretRef:\n                name: dd-node-template-test-game-production-env-89ab',
    ]);
    expect(yaml).to.not.include('optional: true');
    expect(yaml).to.match(
      / {6}annotations:\n {8}underpost\.net\/deployment-id: "dep-2"\n {8}underpost\.net\/component: "instance"/,
    );
    expect(yaml).to.match(/mountPath: \/home\/dd\/configuration\n\s+readOnly: true/);
    expect(JSON.parse(/projected: (\{.*\})/.exec(yaml)[1]).sources).to.deep.equal([
      {
        downwardAPI: {
          items: [{ path: 'underpost/pod-annotations', fieldRef: { fieldPath: 'metadata.annotations' } }],
        },
      },
    ]);
    expect(yaml).to.match(
      /underpost deployment check-pod \/home\/dd\/configuration &&\n\s+exec \/home\/dd\/engine\/game\/server/,
    );
  });
});

describe('the inputs of a workload manifest', () => {
  let stateRoot;
  const previous = process.env.XDG_STATE_HOME;
  beforeEach(() => {
    stateRoot = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'template-'));
    process.env.XDG_STATE_HOME = stateRoot;
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
    fs.removeSync(stateRoot);
  });

  const configured = ({ deployId = 'dd-node-template-test', configuration = CONFIGURATION } = {}) =>
    ['resolved', 'built', 'distributed', 'configured'].reduce(
      (descriptor, state) =>
        transitionDeployment(
          descriptor,
          state,
          state === 'distributed'
            ? {
                artifacts: {
                  ...descriptor.artifacts,
                  image: { reference: IMAGE, digest: IMAGE.split('@')[1], nodes: [] },
                },
              }
            : state === 'configured'
              ? { configuration }
              : {},
        ),
      planDeployment({ deployId, env: 'production', channel: 'private', nodes: ['worker-1'] }),
    );

  it('refuses a production workload without a deployment descriptor', () => {
    expect(() => Underpost.deploy.deploymentInputs('dd-node-template-test', 'production', { image: IMAGE })).to.throw(
      'A production workload reads immutable configuration',
    );
    expect(Underpost.deploy.deploymentInputs('dd-node-template-test', 'development', { image: 'x' })).to.deep.equal({
      image: 'x',
    });
  });

  it('takes the image digest, the nodes and the configuration from the descriptor', () => {
    const { deploymentId } = configured();
    const inputs = Underpost.deploy.deploymentInputs('dd-node-template-test', 'production', {
      deployment: deploymentId,
    });
    expect(inputs.image).to.equal(IMAGE);
    expect(inputs.nodes).to.deep.equal(['worker-1']);
    expect(inputs.configuration).to.deep.include(CONFIGURATION);
    expect(inputs.configuration.identity).to.deep.equal({
      'underpost.net/deployment-id': deploymentId,
      'underpost.net/config-digest': 'digest-1',
      'underpost.net/secret-name': CONFIGURATION.secret.name,
      'underpost.net/secret-revision': 'b'.repeat(40),
      'underpost.net/secret-recipients': 'c'.repeat(40),
      'underpost.net/workload-commit': '',
    });
  });

  it('refuses another deploy id, another image, a pod command, or a configuration never materialized', () => {
    const { deploymentId } = configured();
    const inputs = (deployId, options) => () =>
      Underpost.deploy.deploymentInputs(deployId, 'production', { deployment: deploymentId, ...options });
    expect(inputs('dd-other')).to.throw('not dd-other production');
    expect(inputs('dd-node-template-test', { image: 'underpost/engine:latest' })).to.throw(
      'is not the image of deployment',
    );
    expect(inputs('dd-node-template-test', { cmd: 'true' })).to.throw('--cmd and --deployment exclude each other');
    const dry = configured({
      deployId: 'dd-node-template-dry',
      configuration: { ...CONFIGURATION, configMap: { ...CONFIGURATION.configMap, uid: '' } },
    });
    expect(() =>
      Underpost.deploy.deploymentInputs('dd-node-template-dry', 'production', { deployment: dry.deploymentId }),
    ).to.throw('has no materialized configuration');
  });
});
