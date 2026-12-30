'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import Underpost from '../../../../packages/underpost-cli/src/index.js';
import { podSchedulingFactory } from '../../../../packages/underpost-cli/src/server/runtime/pod-scheduling.js';

const deploymentManifest = (nodeName = '') =>
  Underpost.deploy.deploymentYamlPartsFactory({
    deployId: 'dd-node-placement-test',
    env: 'production',
    suffix: 'green',
    replicas: 1,
    image: 'underpost/wp:test',
    namespace: 'default',
    cmd: ['true'],
    readinessProbe: { tcpSocket: { port: 3032 } },
    scheduling: nodeName ? podSchedulingFactory({ hostnames: [nodeName] }) : {},
  });

describe('deployment node placement', () => {
  it('renders explicit workload placement in the original pod template', () => {
    expect(deploymentManifest('hp-envy-iso-ram-rocky9')).to.match(
      /operator: In\n\s+values:\n\s+- hp-envy-iso-ram-rocky9\n/,
    );
  });

  it('leaves scheduling unconstrained when no deployment node was requested', () => {
    expect(deploymentManifest()).to.not.include('affinity:');
  });

  it('schedules live and generated custom-instance manifests as workloads, with --node-name above the scheduling', () => {
    // The generated manifests of `instance-build-manifest`, and the live rollout of `instance`.
    for (const module of ['server/rollout/instance-manifest.js', 'server/rollout/instance-rollout.js']) {
      const source = fs.readFileSync(
        new URL(`../../../../packages/underpost-cli/src/${module}`, import.meta.url),
        'utf8',
      );
      const placements =
        source.match(
          /scheduling: Underpost\.namespace\.podScheduling\(\{\s*resource: 'workloads',\s*environment: env,\s*node: options\.nodeName,?\s*(nodes: descriptor\?\.cluster\.nodes,\s*)?\}\)/g,
        ) || [];
      expect(placements, module).to.have.length(1);
    }
  });
});
