import { spawnSync } from 'node:child_process';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schemaFile, schemaProblems } from '../../../packages/underpost-cli/src/cli/contract.js';

const CLI = nodePath.resolve(import.meta.dirname, '../../../bin/index.js');

/** The CLI in a directory with no cluster configuration: placements resolve to their defaults. */
const underpost = (cwd, args, input = '') =>
  spawnSync(process.execPath, [CLI, ...args], { cwd, input, encoding: 'utf8', timeout: 60000 });

/** The one JSON document of a stdout. */
const document = ({ stdout }) => {
  expect(stdout.trim()).to.match(/^\{.*\}$/s);
  expect(stdout.trim().split('\n')).to.have.lengthOf(1);
  return JSON.parse(stdout);
};

/** A request of the contract, as a caller writes it on stdin. */
const request = (capability, input, requestId = 'req-1') =>
  JSON.stringify({ schemaVersion: 1, requestId, capability, input });

// Each case starts the CLI, some of them several times.
describe('the machine contract of the CLI', { timeout: 60000 }, () => {
  let cwd;
  beforeAll(() => {
    cwd = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-contract-'));
  });
  afterAll(() => fs.removeSync(cwd));

  it('prints its name, its major, its capability descriptors and its commands as one document', () => {
    const result = underpost(cwd, ['contract', '--json']);
    expect(result.status).to.equal(0);
    const contract = document(result);
    expect(schemaProblems(schemaFile('contract.schema.json'), contract, 'contract')).to.deep.equal([]);
    expect(contract).to.deep.include({ schemaVersion: 1, contract: { name: 'underpost-cli', major: 1 } });
    expect(contract.cli.version).to.match(/^\d+\.\d+\.\d+/);
    expect(Object.keys(contract.capabilities)).to.deep.equal([
      'cluster.placement',
      'cluster.placements',
      'edge.state',
      'sandbox.state',
    ]);
    for (const descriptor of Object.values(contract.capabilities))
      expect(descriptor).to.include({ readOnly: true, idempotent: true });
    expect(contract.capabilities['cluster.placement'].input).to.deep.equal(schemaFile('cluster-placement.json').input);
    expect(contract.commands).to.include.members(['contract', 'deploy', 'host', 'namespace']);
  });

  it('runs a capability on its stdin request and prints one envelope that agrees with the schemas', () => {
    const result = underpost(
      cwd,
      ['contract', 'run', 'cluster.placement', '--major', '1'],
      request('cluster.placement', { resource: 'mongodb', member: 'mongodb-0', env: 'development' }),
    );
    expect(result.status).to.equal(0);
    const envelope = document(result);
    expect(schemaProblems(schemaFile('response.schema.json'), envelope, 'envelope')).to.deep.equal([]);
    expect(schemaProblems(schemaFile('cluster-placement.json').output, envelope.data, 'data')).to.deep.equal([]);
    expect(envelope).to.deep.equal({
      schemaVersion: 1,
      requestId: 'req-1',
      capability: 'cluster.placement',
      ok: true,
      data: {
        resource: 'mongodb',
        environment: 'development',
        namespace: 'default',
        serviceHost: 'mongodb-0.mongodb-service',
        clusterDomain: 'cluster.local',
        context: '',
      },
    });
  });

  it('places several resources in one process, in the order of the requests', () => {
    const result = underpost(
      cwd,
      ['contract', 'run', 'cluster.placements'],
      request('cluster.placements', {
        requests: [{ resource: 'mongodb', member: 'mongodb-0', env: 'development' }, { resource: 'workloads' }],
      }),
    );
    expect(result.status).to.equal(0);
    const { data } = document(result);
    expect(schemaProblems(schemaFile('cluster-placements.json').output, data, 'data')).to.deep.equal([]);
    expect(data.placements.map(({ resource, serviceHost }) => [resource, serviceHost])).to.deep.equal([
      ['mongodb', 'mongodb-0.mongodb-service'],
      ['workloads', ''],
    ]);
  });

  it('reads the edge and the sandbox of a host without changing them', () => {
    const edge = underpost(cwd, ['contract', 'run', 'edge.state'], request('edge.state', { health: true }));
    expect(edge.status, edge.stderr).to.equal(0);
    const { data: edgeState } = document(edge);
    expect(schemaProblems(schemaFile('edge-state.json').output, edgeState, 'data')).to.deep.equal([]);
    expect(edgeState).to.deep.include({ nodes: [], context: null, health: null });
    expect(edgeState.contextError).to.match(/^\[wireguard\] /);
    const sandbox = underpost(cwd, ['contract', 'run', 'sandbox.state'], request('sandbox.state', {}));
    expect(sandbox.status, sandbox.stderr).to.equal(0);
    const { data: sandboxState } = document(sandbox);
    expect(schemaProblems(schemaFile('sandbox-state.json').output, sandboxState, 'data')).to.deep.equal([]);
    expect(sandboxState).to.deep.include({ endpoint: null, serving: null });
  });

  it('refuses before it runs: an unknown capability, another major, an invalid request and one that is no JSON', () => {
    const refused = (args, input, code) => {
      const result = underpost(cwd, ['contract', 'run', ...args], input);
      expect(result.status, result.stderr).to.equal(2);
      const envelope = document(result);
      expect(schemaProblems(schemaFile('response.schema.json'), envelope, 'envelope')).to.deep.equal([]);
      expect(envelope).to.deep.include({ schemaVersion: 1, ok: false });
      expect(envelope.error.code).to.equal(code);
      return envelope;
    };
    refused(['cluster.status'], request('cluster.status', {}), 'ERR_UNDERPOST_UNKNOWN_CAPABILITY');
    expect(
      refused(
        ['cluster.placement', '--major', '2'],
        request('cluster.placement', { resource: 'mongodb' }),
        'ERR_UNDERPOST_CONTRACT_MAJOR',
      ).error.message,
    ).to.include('major 2 is not supported');
    const invalid = refused(
      ['cluster.placement'],
      request('cluster.placement', { member: 1, token: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789' }, 'req-2'),
      'ERR_UNDERPOST_INVALID_INPUT',
    );
    expect(invalid.requestId).to.equal('req-2');
    expect(invalid.error.message).to.equal(
      'input.resource is required; input.member is not string; input.token is not accepted',
    );
    refused(
      ['cluster.placement'],
      request('cluster.placement', { resource: 'mongodb', overrides: { env: 'production' } }),
      'ERR_UNDERPOST_INVALID_INPUT',
    );
    refused(['cluster.placement'], request('cluster.placement', { resource: 'queue' }), 'ERR_UNDERPOST_INVALID_INPUT');
    refused(
      ['cluster.placement'],
      request('cluster.placements', { resource: 'mongodb' }),
      'ERR_UNDERPOST_INVALID_INPUT',
    );
    refused(['cluster.placements'], request('cluster.placements', { requests: [] }), 'ERR_UNDERPOST_INVALID_INPUT');
    refused(['cluster.placement'], '{not json', 'ERR_UNDERPOST_INVALID_INPUT');
    refused(['cluster.placement'], '', 'ERR_UNDERPOST_INVALID_INPUT');
    refused(['cluster.placement', '--input', '[]'], '', 'ERR_UNDERPOST_INVALID_INPUT');
  });
});
