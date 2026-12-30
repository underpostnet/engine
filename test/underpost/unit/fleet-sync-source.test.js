'use strict';

import { expect } from 'chai';
import Underpost from '../../../packages/underpost-cli/src/index.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { hostAddressesFactory } from '../../../packages/underpost-runtime/src/edge.js';
import { lastFleetSync, recordFleetSync } from '../../../packages/underpost-cli/src/cli/wireguard.js';
import { catalogDigest } from '../../../packages/underpost-cli/src/server/auth/operation-registry.js';

const publishWorkloadConfigMock = vi.hoisted(() => vi.fn());
const branchHeadMock = vi.hoisted(() => vi.fn(() => ''));
const headRevisionMock = vi.hoisted(() => vi.fn());
vi.mock('@underpostnet/runtime/git', async (importOriginal) => {
  const original = await importOriginal();
  headRevisionMock.mockImplementation(original.headRevision);
  return { ...original, defaultBranch: () => 'main', branchHead: branchHeadMock, headRevision: headRevisionMock };
});
vi.mock('../../../packages/underpost-cli/src/server/runtime/conf.js', async (importOriginal) => ({
  ...(await importOriginal()),
  publishWorkloadConfig: publishWorkloadConfigMock,
}));

const authMocks = vi.hoisted(() => ({ nodeConnection: vi.fn(), nodeConfirmation: vi.fn(), knownHostsFiles: vi.fn() }));
vi.mock('../../../packages/underpost-cli/src/cli/auth.js', async (importOriginal) => {
  const original = await importOriginal();
  for (const [name, mock] of Object.entries(authMocks)) mock.mockImplementation(original[name]);
  return { ...original, ...authMocks };
});
const sendRequestMock = vi.hoisted(() => vi.fn());
const requestStatusMock = vi.hoisted(() => vi.fn());
vi.mock('../../../packages/underpost-cli/src/server/auth/request-client.js', async (importOriginal) => {
  const original = await importOriginal();
  sendRequestMock.mockImplementation(original.sendRequest);
  requestStatusMock.mockImplementation(original.requestStatus);
  return { ...original, sendRequest: sendRequestMock, requestStatus: requestStatusMock };
});
const sourceBundlesMock = vi.hoisted(() => vi.fn());
vi.mock('../../../packages/underpost-cli/src/server/git/source-bundle.js', async (importOriginal) => ({
  ...(await importOriginal()),
  sourceBundles: sourceBundlesMock,
}));

vi.mock('../../../packages/underpost-cli/src/server/auth/auth-store.js', async (importOriginal) => ({
  ...(await importOriginal()),
  readAuthPolicy: () => ({ state: 'verified', policy: { revision: 7 }, digest: 'd'.repeat(64), problems: [] }),
}));

describe('a fleet command cannot fall back to local execution', () => {
  it('refuses when a remote target resolved no SSH identity', async () => {
    let thrown;
    try {
      await Underpost.event.runCommand(['auth', 'status'], { requireRemote: true, host: '10.0.0.9' });
    } catch (error) {
      thrown = error;
    }
    expect(thrown, 'runCommand should have thrown').to.be.an('error');
    expect(thrown.message).to.include('refusing to run locally');
  });

  it('runs a fixed diagnostic locally for remediation, which has no such requirement', async () => {
    const result = await Underpost.event.runCommand({ diagnose: 'disk' }, { silent: true });
    expect(result.ok).to.equal(true);
    expect(`${result.output}`).to.match(/\d+% \/$/m);
  });

  it('runs a CLI request locally from where it is, when the deploy path is not on this machine', async () => {
    // A CI container checks the engine out under /__w/<repo>: a cwd it cannot enter is no failure.
    const output = await Underpost.ssh.runRequest({
      action: 'cli',
      args: { argv: ['--version'] },
      cd: '/underpost/absent-deploy-path',
      silent: true,
    });
    expect(`${output}`.trim()).to.match(/^v?\d+\.\d+\.\d+/);
  });
});

describe('wireguard sync converges remote nodes only, the canary first', () => {
  const original = {
    syncTargets: Underpost.wireguard.syncTargets,
    syncNode: Underpost.wireguard.syncNode,
    deploymentSet: Underpost.wireguard.deploymentSet,
  };

  // A converged sync records its pair in the state root: each test has its own.
  let state;
  let stateHome;
  beforeEach(() => {
    stateHome = process.env.XDG_STATE_HOME;
    state = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-sync-state-'));
    process.env.XDG_STATE_HOME = state;
  });

  afterEach(() => {
    Object.assign(Underpost.wireguard, original);
    publishWorkloadConfigMock.mockReset();
    if (stateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = stateHome;
    fs.rmSync(state, { recursive: true, force: true });
  });

  const SET = {
    engine: { repository: 'fixture-org/engine', branch: 'main', commit: 'a'.repeat(40) },
    enginePrivate: { repository: 'fixture-org/engine-private', branch: 'main', commit: 'b'.repeat(40) },
    policy: { revision: 7, digest: 'd'.repeat(64) },
    catalog: 'c'.repeat(64),
    channel: '',
  };

  const stub = (targets, failing = []) => {
    const dispatched = [];
    Underpost.wireguard.syncTargets = () => targets;
    Underpost.wireguard.deploymentSet = () => SET;
    Underpost.wireguard.syncNode = async ({ target, set, argv, policy }) => {
      dispatched.push({ host: target.host, node: target.nodeName, set, argv, policy });
      return { nodeName: target.nodeName, via: target.via, ok: !failing.includes(target.nodeName) };
    };
    return dispatched;
  };

  // RFC 5737 documentation addresses: the guard skips a node registered at an address this machine holds.
  const remote = { nodeName: 'vultr', user: 'root', host: '203.0.113.10', via: 'root@203.0.113.10:22' };
  const worker = { nodeName: 'worker', user: 'root', host: '198.51.100.191', via: 'root@198.51.100.191:22' };

  it('skips a node registered at an address this machine holds', async () => {
    const [ownAddress] = [...hostAddressesFactory()];
    expect(ownAddress, 'this host must have a routable address to exercise the guard').to.be.a('string');
    const self = { nodeName: 'control', user: 'admin', host: ownAddress, via: 'ssh' };
    const dispatched = stub([self, remote]);
    await Underpost.wireguard.sync({ cmd: 'auth status' });
    expect(dispatched.map(({ host }) => host)).to.deep.equal(['203.0.113.10']);
  });

  it('skips a target that resolved to local execution', async () => {
    const dispatched = stub([{ nodeName: 'control', user: '', host: '', via: 'local' }, remote]);
    await Underpost.wireguard.sync({ cmd: 'auth status' });
    expect(dispatched.map(({ host }) => host)).to.deep.equal(['203.0.113.10']);
  });

  it('names each node in commissioning that it leaves out', async () => {
    const nodes = nodePath.join(state, 'engine-private', 'deploy', 'nodes');
    fs.mkdirSync(nodes, { recursive: true });
    for (const [name, lifecycle] of [
      ['node-new', { lifecycle: 'commissioning' }],
      ['node-old', {}],
    ])
      fs.writeFileSync(nodePath.join(nodes, `${name}.json`), JSON.stringify({ role: 'worker', ...lifecycle }));
    stub([remote]);
    const cwd = process.cwd();
    let output = '';
    const write = vi.spyOn(console._stdout, 'write').mockImplementation((chunk) => Boolean((output += `${chunk}`)));
    try {
      process.chdir(state);
      await Underpost.wireguard.sync({ cmd: 'auth status' });
      expect(output).to.match(/node-new is left out: it is in commissioning, and only --nodes node-new selects it/);
      expect(output).not.to.include('node-old is left out');
      output = '';
      await Underpost.wireguard.sync({ cmd: 'auth status', nodes: 'vultr' });
      expect(output).not.to.include('left out');
    } finally {
      process.chdir(cwd);
      write.mockRestore();
    }
  });

  it('sends --cmd as one CLI argument vector that keeps its commas, with no deployment set', async () => {
    const dispatched = stub([remote]);
    await Underpost.wireguard.sync({ cmd: 'run stop --deploy-id dd-core --env production --traffic blue,green' });
    expect(dispatched).to.have.length(1);
    expect(dispatched[0]).to.include({ set: null });
    expect(dispatched[0].argv.slice(-2)).to.deep.equal(['--traffic', 'blue,green']);
    expect(dispatched[0].argv).to.have.length(8);
    expect(lastFleetSync()).to.equal(null);
  });

  it('converges the canary first and runs no node after a failed one', async () => {
    const dispatched = stub([remote, worker], ['worker']);
    const result = await Underpost.wireguard.sync({ canary: 'worker' });
    expect(dispatched.map(({ node }) => node)).to.deep.equal(['worker']);
    expect(result.ok).to.equal(false);
    expect(result.nodes).to.deep.include({ nodeName: 'vultr', via: remote.via, ok: false, step: 'not run' });
    const report = JSON.parse(fs.readFileSync(result.report, 'utf8'));
    expect(report).to.include({ ok: false });
    expect(report.nodes.map(({ sequence, nodeName, ok, step }) => [sequence, nodeName, ok, step])).to.deep.equal([
      [1, 'worker', false, undefined],
      [2, 'vultr', false, 'not run'],
    ]);
    expect(dispatched[0].set).to.equal(SET);
    expect(dispatched[0].policy).to.deep.equal({ revision: 7, digest: 'd'.repeat(64) });
    expect(lastFleetSync()).to.equal(null);
  });

  it('refuses a canary that is not a selected node', async () => {
    stub([remote]);
    await expect(Underpost.wireguard.sync({ canary: 'worker' })).rejects.toThrow(
      /canary worker is not a selected node/,
    );
  });

  it('fails instead of reporting success when every node is this machine', async () => {
    stub([{ nodeName: 'control', user: '', host: '', via: 'local' }]);
    await expect(Underpost.wireguard.sync({ cmd: 'auth status' })).rejects.toThrow(/sync source/);
  });

  it('still syncs a remote node that merely shares this machine hostname', async () => {
    const sameName = { nodeName: 'localhost.localdomain', user: 'admin', host: '198.51.100.85', via: 'ssh' };
    const dispatched = stub([sameName]);
    await Underpost.wireguard.sync({ cmd: 'auth status' });
    expect(dispatched.map(({ host }) => host)).to.deep.equal(['198.51.100.85']);
  });

  it('pins the set before any node, and publishes no configuration', async () => {
    const dispatched = stub([remote]);
    await Underpost.wireguard.sync({});
    expect(dispatched.map(({ set }) => set)).to.deep.equal([SET]);
    expect(publishWorkloadConfigMock).not.toHaveBeenCalled();
    expect(lastFleetSync()).to.deep.include({ branch: 'main', nodes: ['vultr'] });
    expect(lastFleetSync().engine).to.deep.equal({ repository: SET.engine.repository, commit: SET.engine.commit });
  });

  it('touches no node when the source pair is refused', async () => {
    const dispatched = stub([remote]);
    Underpost.wireguard.deploymentSet = original.deploymentSet;
    await expect(Underpost.wireguard.sync({ repoEngine: 'fixture-org/engine' })).rejects.toThrow(
      /fixture-org\/engine is not the private control-plane source engine-control-private/,
    );
    expect(dispatched).to.deep.equal([]);
  });
});

describe('a fleet node runs the private control plane and engine-private only', () => {
  const owner = process.env.GITHUB_USERNAME;
  beforeEach(() => {
    process.env.GITHUB_USERNAME = 'fixture-org';
    branchHeadMock.mockReset();
  });
  afterEach(() => {
    if (owner === undefined) delete process.env.GITHUB_USERNAME;
    else process.env.GITHUB_USERNAME = owner;
  });

  it('defaults to engine-control-private and engine-private of the configured account', () => {
    expect(Underpost.wireguard.fleetSourcePair()).to.deep.equal({
      engine: 'fixture-org/engine-control-private',
      enginePrivate: 'fixture-org/engine-private',
    });
    expect(
      Underpost.wireguard.fleetSourcePair({
        repoEngine: 'https://github.com/fixture-org/engine-control-private.git',
        repoEnginePrivate: 'fixture-org/engine-private',
      }),
    ).to.deep.equal({ engine: 'fixture-org/engine-control-private', enginePrivate: 'fixture-org/engine-private' });
  });

  it('refuses the public engine, a product or workload repository and a pair of two accounts', () => {
    const refusal = (options) => {
      try {
        Underpost.wireguard.fleetSourcePair(options);
        return '';
      } catch (error) {
        return error.message;
      }
    };
    for (const repoEngine of [
      'fixture-org/engine',
      'fixture-org/engine-cyberia',
      'fixture-org/engine-cyberia-private',
      'fixture-org/cyberia-server-private',
      'fixture-org/engine-private',
    ])
      expect(refusal({ repoEngine }), repoEngine).to.include('is not the private control-plane source');
    for (const repoEnginePrivate of ['fixture-org/engine-cyberia-config-private', 'fixture-org/engine-control-private'])
      expect(refusal({ repoEnginePrivate }), repoEnginePrivate).to.include(
        'is not the private configuration engine-private',
      );
    expect(refusal({ repoEnginePrivate: 'other-org/engine-private' })).to.include('belong to two accounts');
  });

  it('stops before any node when a tip is not the commit a reviewed publication produced', () => {
    const heads = {
      'fixture-org/engine-control-private': 'a'.repeat(40),
      'fixture-org/engine-private': 'b'.repeat(40),
    };
    branchHeadMock.mockImplementation((repository) => heads[repository] ?? '');
    const pinned = { branch: 'main', expectEngineHead: 'a'.repeat(40), expectEnginePrivateHead: 'b'.repeat(40) };
    expect(() => Underpost.wireguard.deploymentSet({ ...pinned, expectEngineHead: 'c'.repeat(40) })).to.throw(
      `fixture-org/engine-control-private main is at ${'a'.repeat(40)}, not at the expected ${'c'.repeat(40)}`,
    );
    expect(() => Underpost.wireguard.deploymentSet({ ...pinned, expectEnginePrivateHead: 'c'.repeat(40) })).to.throw(
      `fixture-org/engine-private main is at ${'b'.repeat(40)}, not at the expected ${'c'.repeat(40)}`,
    );
    expect(() => Underpost.wireguard.deploymentSet({ ...pinned, expectEngineHead: 'abc123' })).to.throw(
      'pin the published commit of fixture-org/engine-control-private: --expect-engine-head <full commit>',
    );
  });

  it('infers no branch and no head: the release channel and both commits are explicit', () => {
    branchHeadMock.mockImplementation(() => 'a'.repeat(40));
    expect(() => Underpost.wireguard.deploymentSet({})).to.throw('--branch <branch>');
    expect(() => Underpost.wireguard.deploymentSet({ branch: 'main', expectEngineHead: 'a'.repeat(40) })).to.throw(
      '--expect-engine-private-head <full commit>',
    );
  });

  describe('with --config-only', () => {
    const state = process.env.XDG_STATE_HOME;
    const synced = {
      engine: { repository: 'fixture-org/engine-control-private', branch: 'release/one', commit: 'a'.repeat(40) },
      enginePrivate: { repository: 'fixture-org/engine-private', branch: 'release/one', commit: 'b'.repeat(40) },
      policy: { revision: 7, digest: 'd'.repeat(64) },
    };
    beforeEach(() => {
      process.env.XDG_STATE_HOME = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-config-only-'));
      headRevisionMock.mockReturnValue('c'.repeat(40));
    });
    afterEach(() => {
      fs.rmSync(process.env.XDG_STATE_HOME, { recursive: true, force: true });
      if (state === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = state;
    });

    it('pins the control plane of the last sync and the local engine-private, and checks each published tip', () => {
      recordFleetSync({ set: synced, nodes: [{ nodeName: 'vultr' }] });
      const heads = {
        'fixture-org/engine-control-private': 'a'.repeat(40),
        'fixture-org/engine-private': 'b'.repeat(40),
      };
      branchHeadMock.mockImplementation((repository, branch) => (branch === 'release/one' ? heads[repository] : ''));
      expect(() => Underpost.wireguard.deploymentSet({ configOnly: true })).to.throw(
        `fixture-org/engine-private release/one is at ${'b'.repeat(40)}, not at the expected ${'c'.repeat(40)}`,
      );
      heads['fixture-org/engine-control-private'] = 'e'.repeat(40);
      expect(() => Underpost.wireguard.deploymentSet({ configOnly: true })).to.throw(
        `fixture-org/engine-control-private release/one is at ${'e'.repeat(40)}, not at the expected ${'a'.repeat(40)}`,
      );
    });

    it('refuses a pin beside it, and a host that recorded no sync', () => {
      expect(() => Underpost.wireguard.deploymentSet({ configOnly: true, branch: 'main' })).to.throw(
        '--config-only takes its pins itself: leave out branch',
      );
      expect(() => Underpost.wireguard.deploymentSet({ configOnly: true })).to.throw('recorded no fleet sync');
    });
  });
});

describe('the steps of a node after its deployment set', () => {
  it('runs the role steps whose unit the node holds, as CLI requests: the deployment set records the source', () => {
    const steps = Underpost.wireguard.syncSteps({ role: 'hub', units: ['underpost-forward-proxy.service'] });
    expect(steps.map(({ args }) => args.argv)).to.deep.equal([
      ['wireguard', '--wireguard-setup'],
      ['wireguard', '--haproxy-sync'],
      ['wireguard', '--forward-proxy-server'],
    ]);
    expect(steps.every(({ action }) => action === 'cli')).to.equal(true);
  });

  it('sends no GitHub credential to any node: the pair arrives in bundles', () => {
    for (const role of ['control', 'worker', 'hub', 'workstation']) {
      const steps = Underpost.wireguard.syncSteps({ role, units: ['underpost-forward-proxy.service'], token: 'x' });
      expect(JSON.stringify(steps)).not.to.match(/GITHUB_TOKEN|GH_TOKEN|"x"/);
    }
  });

  it('sends the password file as the body of one step, and no hash in an argument', () => {
    const file = nodePath.join(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-console-')), 'logins');
    fs.writeFileSync(file, 'admin:$6$salt$hash\n');
    try {
      const [step, ...others] = Underpost.wireguard.syncSteps({ role: 'worker', consoleAccount: file });
      expect(others).to.deep.equal([]);
      expect(step).to.deep.equal({
        action: 'cli',
        args: {
          argv: ['auth', 'accounts', 'password', '--console-account', '-'],
          stdinSha256: crypto.createHash('sha256').update('admin:$6$salt$hash\n').digest('hex'),
        },
        body: [file],
        label: 'auth accounts password',
      });
    } finally {
      fs.rmSync(nodePath.dirname(file), { recursive: true });
    }
  });

  it('writes no source record to the host configuration', () => {
    const steps = Underpost.wireguard.syncSteps({ role: 'worker' });
    expect(steps.map(({ args }) => args.argv)).to.deep.equal([]);
  });
});

describe('the evidence of a node after a deployment set', () => {
  const commits = (engine, enginePrivate) => ({ engine: engine.repeat(40), enginePrivate: enginePrivate.repeat(40) });
  const set = {
    engine: { repository: 'fixture-org/engine-control-private', branch: 'main', commit: 'a'.repeat(40) },
    enginePrivate: { repository: 'fixture-org/engine-private', branch: 'main', commit: 'b'.repeat(40) },
    policy: { revision: 7, digest: 'd'.repeat(64) },
    catalog: 'c'.repeat(64),
    channel: 'main',
  };
  const before = { checkouts: commits('1', '2'), policy: { revision: 6 }, catalog: '0'.repeat(64), environment: 'old' };
  const after = { ...before, checkouts: commits('a', 'b'), catalog: set.catalog, environment: 'new', units: [] };
  const target = { nodeName: 'control', role: 'control', capabilities: ['private-release-build'], via: 'fixture' };
  const UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

  const syncWith = async (answers) => {
    authMocks.nodeConnection.mockReturnValueOnce({ node: 'control', user: 'root', host: '203.0.113.10' });
    authMocks.knownHostsFiles.mockReturnValueOnce([]);
    const bundle = { size: 1, sha256: 'e'.repeat(64), basis: null };
    const cleanup = vi.fn();
    sourceBundlesMock.mockResolvedValueOnce({
      args: { engine: { ...set.engine, bundle }, enginePrivate: { ...set.enginePrivate, bundle } },
      files: [],
      cleanup,
    });
    for (const answer of answers) sendRequestMock.mockImplementationOnce(answer);
    const node = await Underpost.wireguard.syncNode({ target, set, argv: null, policy: set.policy });
    expect(cleanup).toHaveBeenCalledOnce();
    return node;
  };
  const answer = (fields) => async () => ({ ok: true, stderr: '', requestId: 'req', status: after, ...fields });

  it('fails the node on a failed role step, runs the steps after it, and records each one in UTC', async () => {
    requestStatusMock.mockResolvedValueOnce(before);
    const node = await syncWith([
      answer(),
      answer(),
      answer({ ok: false, stderr: 'noise\ncron: no cluster\n' }),
      answer(),
    ]);
    expect(node).to.deep.include({
      nodeName: 'control',
      ok: false,
      step: 'cron --setup-start --apply',
      role: 'control',
    });
    expect(node.engine).to.deep.equal({ previous: '1'.repeat(40), target: 'a'.repeat(40) });
    expect(node.enginePrivate).to.deep.equal({ previous: '2'.repeat(40), target: 'b'.repeat(40) });
    expect(node.policy).to.deep.equal({ previous: 6, target: 7 });
    expect(node).to.include({ catalog: set.catalog, environment: 'new' }).and.not.have.property('rollback');
    expect(node.steps.map(({ sequence, step, ok }) => [sequence, step, ok])).to.deep.equal([
      [1, 'deployment-set', true],
      [2, 'confirm', true],
      [3, 'cron --setup-start --apply', false],
      [4, 'private-release builder-setup', true],
    ]);
    expect(node.steps[2].reason).to.equal('noise | cron: no cluster');
    for (const step of node.steps) {
      expect(step.startedAt).to.match(UTC);
      expect(step.endedAt).to.match(UTC);
      expect(step.requestId).to.equal('req');
    }
  });

  it('names the pair a node runs after a failed deployment set, and sends it nothing more', async () => {
    const mixed = { ...before, checkouts: commits('a', '2') };
    for (const [status, active] of [
      [async () => before, 'previous'],
      [async () => mixed, 'mixed'],
      [async () => after, 'target'],
      [async () => Promise.reject(new Error('no route')), 'unknown'],
    ]) {
      requestStatusMock.mockResolvedValueOnce(before).mockImplementationOnce(status);
      const sent = sendRequestMock.mock.calls.length;
      const node = await syncWith([answer({ ok: false, stderr: '[executor] npm ci failed' })]);
      expect(node).to.deep.include({ ok: false, step: 'deployment-set' });
      expect(node.rollback).to.deep.equal({ active, reason: '[executor] npm ci failed' });
      expect(sendRequestMock.mock.calls.length - sent).to.equal(1);
    }
  });
});

describe('a --cmd request carries the confirmation of its invocation', () => {
  const target = { nodeName: 'control', user: 'root', host: '203.0.113.10', via: 'root@203.0.113.10:22' };
  const argv = ['db', 'dd-core', '--import', '--drop'];
  const policy = { revision: 7, digest: `sha256:${'a'.repeat(64)}` };
  const syncImport = (confirmation, command = argv) => {
    authMocks.nodeConnection.mockReturnValueOnce({
      node: 'control',
      user: 'root',
      host: target.host,
      port: 22,
      keyPath: '/fixture/fleet-sync',
      principalId: 'service:fleet-sync',
      credentialId: 'fleet-sync-login',
    });
    authMocks.knownHostsFiles.mockReturnValueOnce([]);
    authMocks.nodeConfirmation.mockReturnValueOnce(confirmation);
    return Underpost.wireguard.syncNode({ target, set: null, argv: command, policy });
  };

  it('sends a read with no renewal of the policy confirmation of the node', async () => {
    const sent = sendRequestMock.mock.calls.length;
    sendRequestMock.mockResolvedValueOnce({ ok: true });
    const read = ['deployment', 'group-show', 'dd-cyberia', '--field', 'state'];
    expect(await syncImport({}, read)).to.deep.include({ ok: true });
    expect(sendRequestMock.mock.calls.slice(sent).map(([call]) => call.action)).to.deep.equal(['cli']);
  });

  it('sends no request while the authority has not confirmed a destructive invocation', async () => {
    const sent = sendRequestMock.mock.calls.length;
    const outcome = await syncImport({ reason: 'the request is /fixture/request.json: run auth confirm' });
    expect(outcome).to.deep.equal({ nodeName: 'control', via: target.via, ok: false, step: argv.join(' ') });
    expect(sendRequestMock.mock.calls.length).to.equal(sent);
    expect(authMocks.nodeConfirmation.mock.lastCall[0]).to.deep.equal({
      invocation: { path: 'db', args: ['dd-core'], options: { import: true, drop: true } },
      node: 'control',
      principalId: 'service:fleet-sync',
    });
  });

  it('renews the policy of the node off stdout, then sends the signed confirmation with the CLI request', async () => {
    const confirmation = { document: { nonce: '00000000-0000-4000-8000-000000000000' }, signature: 'fixture' };
    const sent = sendRequestMock.mock.calls.length;
    sendRequestMock.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: true });
    expect(await syncImport({ confirmation })).to.deep.equal({ nodeName: 'control', via: target.via, ok: true });
    const [renewal, request] = sendRequestMock.mock.calls.slice(sent).map(([call]) => call);
    expect(renewal).to.include({ action: 'confirm', stream: false });
    expect(renewal.args).to.deep.equal({ policy });
    expect(request).to.include({ action: 'cli', stream: true });
    expect(request.args).to.deep.equal({ argv, confirmation });
  });

  it('names an older operation catalog of the node when its CLI request fails', async () => {
    const confirmation = { document: { nonce: '00000000-0000-4000-8000-000000000002' }, signature: 'fixture' };
    let printed = '';
    const writes = [console._stdout, console._stderr].map((stream) =>
      vi.spyOn(stream, 'write').mockImplementation((chunk) => (printed += chunk) && true),
    );
    const hint = 'publish and sync the control plane, then send the request again';
    try {
      sendRequestMock
        .mockResolvedValueOnce({ ok: true })
        .mockResolvedValueOnce({ ok: false, status: { catalog: catalogDigest() } });
      expect(await syncImport({ confirmation })).to.deep.include({ ok: false });
      expect(printed).not.to.include(hint);
      sendRequestMock
        .mockResolvedValueOnce({ ok: true })
        .mockResolvedValueOnce({ ok: false, status: { catalog: 'f'.repeat(64) } });
      expect(await syncImport({ confirmation })).to.deep.include({ ok: false });
      expect(printed).to.include(
        `[sync] control runs operation catalog ${'f'.repeat(12)}, this checkout ${catalogDigest().slice(0, 12)}: ${hint}`,
      );
    } finally {
      for (const write of writes) write.mockRestore();
    }
  });

  it('sends no CLI request when the node does not renew its policy', async () => {
    const confirmation = { document: { nonce: '00000000-0000-4000-8000-000000000001' }, signature: 'fixture' };
    const sent = sendRequestMock.mock.calls.length;
    sendRequestMock.mockResolvedValueOnce({ ok: false });
    expect(await syncImport({ confirmation })).to.deep.include({ ok: false, step: 'request' });
    expect(sendRequestMock.mock.calls.slice(sent).map(([{ action }]) => action)).to.deep.equal(['confirm']);
  });
});

describe('a request of the authority runs on a fresh policy of its node', () => {
  const original = { syncTargets: Underpost.wireguard.syncTargets, syncNode: Underpost.wireguard.syncNode };
  beforeEach(() => {
    Underpost.wireguard.syncTargets = ({ nodes }) => [{ nodeName: nodes, via: 'root@203.0.113.10:22' }];
  });
  afterEach(() => {
    Object.assign(Underpost.wireguard, original);
    vi.useRealTimers();
  });

  it('renews the confirmation of the node before the request, through a confirm-only sync', async () => {
    const calls = [];
    Underpost.wireguard.syncNode = async ({ target, set, argv, policy }) => {
      calls.push(['confirm', target.nodeName, set, argv, policy.revision]);
      return { ok: true };
    };
    const done = await Underpost.wireguard.withConfirmation('control', async () => calls.push(['request']) && 'done');
    expect(done).to.equal('done');
    expect(calls).to.deep.equal([['confirm', 'control', null, null, 7], ['request']]);
  });

  it('renews it once: the node checks the request when it accepts it', async () => {
    vi.useFakeTimers();
    let confirms = 0;
    Underpost.wireguard.syncNode = async () => ({ ok: Boolean(++confirms) });
    let finish;
    const running = Underpost.wireguard.withConfirmation('control', () => new Promise((resolve) => (finish = resolve)));
    await vi.advanceTimersByTimeAsync(61 * 60 * 1000);
    finish('done');
    expect(await running).to.equal('done');
    expect(confirms).to.equal(1);
  });

  it('sends nothing when the node does not renew its confirmation', async () => {
    Underpost.wireguard.syncNode = async () => ({ ok: false });
    const request = vi.fn();
    await expect(Underpost.wireguard.withConfirmation('control', request)).rejects.toThrow(
      'control did not renew its policy confirmation: nothing was sent',
    );
    expect(request).not.toHaveBeenCalled();
  });
});
