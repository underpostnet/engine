import { describe, expect, it } from 'vitest';
import {
  DEPLOYMENT_LOG_LIMITS,
  deploymentLogRequestFactory,
  deploymentRowsFactory,
} from '../../../packages/underpost-cli/src/server/ops/deployment-list.js';

const deployment = (name, ready = 1, desired = 1) => ({
  metadata: { name },
  spec: { replicas: desired, template: { spec: { containers: [{ image: `r/${name}:1` }] } } },
  status: { readyReplicas: ready },
});
const service = (name, app) => ({ metadata: { name }, spec: { selector: { app } } });
const slice = (name, ready) => ({
  metadata: { labels: { 'kubernetes.io/service-name': name } },
  endpoints: [{ conditions: { ready } }],
});
const entry = (id, traffic, serving, fields = {}) => ({
  deployId: 'dd-a',
  kind: 'pwa',
  deployment: `${id}-production`,
  host: 'a.org',
  traffic,
  serving,
  ...fields,
});

const summary = (rows) =>
  rows.map(({ deployment, state, reason, ready }) => [deployment, state, reason, ready].join(' '));

describe('deployment list', () => {
  const inventory = {
    rows: [
      entry('dd-a', 'blue', true),
      entry('dd-a', 'blue', true, { host: 'b.org' }),
      entry('dd-a-mmo', 'green', false, { kind: 'instance' }),
      entry('dd-b', '', false, { deployId: 'dd-b' }),
      entry('dd-c', '', false, { deployId: 'dd-c' }),
    ],
    lists: {
      deployments: [
        deployment('dd-a-production-blue'),
        deployment('dd-a-production-green'),
        deployment('dd-a-mmo-production-green', 0),
        deployment('dd-b-production-blue'),
        deployment('dd-old-production-blue'),
        deployment('dd-gone-production-green'),
        deployment('dd-a-development-blue'),
        deployment('grafana'),
      ],
      services: [
        service('dd-old-traffic', 'dd-old-production-blue'),
        service('dd-gone-traffic', 'dd-gone-production-green'),
      ],
      endpointSlices: [slice('dd-old-traffic', true), slice('dd-gone-traffic', false)],
    },
  };

  it('gives one row for each colour that exists or takes the traffic, with why it serves or not', () => {
    const rows = deploymentRowsFactory({ inventory, env: 'production' });
    expect(summary(rows)).toEqual([
      'dd-a-production-blue active serving 1/1',
      'dd-a-production-green inactive standby 1/1',
      'dd-a-mmo-production-green inactive not-ready 0/1',
      'dd-b-production-blue inactive unrouted 1/1',
      'dd-c-production inactive absent -',
    ]);
    expect(rows[0]).toMatchObject({
      deployId: 'dd-a',
      kind: 'pwa',
      colour: 'blue',
      image: 'r/dd-a-production-blue:1',
      hosts: ['a.org', 'b.org'],
    });
  });

  it('keeps the row of a colour that takes the traffic and does not exist', () => {
    const rows = deploymentRowsFactory({
      inventory: {
        rows: [entry('dd-a', 'blue', false)],
        lists: { deployments: [deployment('dd-a-production-green')], services: [], endpointSlices: [] },
      },
      env: 'production',
    });
    expect(summary(rows)).toEqual([
      'dd-a-production-blue inactive not-ready -',
      'dd-a-production-green inactive standby 1/1',
    ]);
  });

  it('adds the Deployments of the environment that no deploy id declares, with whether they serve', () => {
    const rows = deploymentRowsFactory({ inventory, env: 'production', undeclared: true });
    expect(summary(rows.filter(({ reason }) => reason === 'undeclared'))).toEqual([
      'dd-old-production-blue active undeclared 1/1',
      'dd-gone-production-green inactive undeclared 1/1',
    ]);
  });

  describe('the container log of one Deployment', () => {
    const rows = [
      { deployId: 'dd-a', deployment: 'dd-a-production-blue', reason: 'serving' },
      { deployId: 'dd-a', deployment: 'dd-a-mmo-production-green', reason: 'standby' },
      { deployId: 'dd-b', deployment: 'dd-b-production', reason: 'absent' },
    ];

    it('reads each container of a Deployment of the list, from its last lines', () => {
      expect(deploymentLogRequestFactory({ rows, deployment: 'dd-a-production-blue' })).toEqual({
        deployId: 'dd-a',
        args: ['logs', 'deployment/dd-a-production-blue', '--all-containers', '--prefix', '--tail=100'],
      });
      expect(
        deploymentLogRequestFactory({ rows, deployment: 'dd-a-mmo-production-green', tail: '20', follow: true }).args,
      ).toEqual([
        'logs',
        'deployment/dd-a-mmo-production-green',
        '--all-containers',
        '--prefix',
        '--tail=20',
        '--follow',
      ]);
    });

    it('refuses a Deployment outside the list, an absent one and a line count outside its bounds', () => {
      expect(() => deploymentLogRequestFactory({ rows, deployment: 'dd-other-production-blue' })).toThrow(
        'dd-other-production-blue is not a Deployment of the list: dd-a-production-blue, dd-a-mmo-production-green',
      );
      expect(() => deploymentLogRequestFactory({ rows, deployment: 'dd-b-production' })).toThrow(
        'is not a Deployment of the list',
      );
      for (const tail of ['0', '-5', '2.5', 'all', DEPLOYMENT_LOG_LIMITS.maxTail + 1])
        expect(() => deploymentLogRequestFactory({ rows, deployment: 'dd-a-production-blue', tail })).toThrow(
          '--tail takes a whole number',
        );
    });
  });
});
