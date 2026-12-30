'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
// Named import: js-yaml's ESM build exports no default.
import { dump, load } from 'js-yaml';
import shell from 'shelljs';
import { vi } from 'vitest';
import Underpost from '../../../../packages/underpost-cli/src/index.js';
import MongoExpress, {
  MONGO_EXPRESS_BASE_URL,
  MONGO_EXPRESS_IMAGE,
  MONGO_EXPRESS_NAME,
  MONGO_EXPRESS_NODE_PORT,
  MONGO_EXPRESS_PORT,
  MONGO_EXPRESS_SECRET_NAME,
  MONGO_EXPRESS_SERVICE_NAME,
  mongoAuthEnabledFactory,
  mongoExpressManifestPathFactory,
  mongoExpressNodePortManifestFactory,
  parseMongodArgs,
} from '../../../../packages/underpost-cli/src/server/storage/mongo-express.js';

const MONGODB_AUTH_ARGS = load(fs.readFileSync('./packages/underpost-cli/manifests/mongodb/statefulset.yaml', 'utf8'))
  .spec.template.spec.containers[0].args;
const MONGODB_4_4_ARGS = load(
  fs.readFileSync('./packages/underpost-cli/manifests/mongodb-4.4/statefulset.yaml', 'utf8'),
).spec.template.spec.containers[0].args;

const readYaml = (path) => load(fs.readFileSync(path, 'utf8'));
const manifestDir = (authEnabled) => mongoExpressManifestPathFactory({ authEnabled });
const container = (deployment) => deployment.spec.template.spec.containers[0];
const envEntry = (deployment, name) => container(deployment).env.find((entry) => entry.name === name);

describe('mongo-express auth mode selection', () => {
  it('reads authentication from the deployed statefulset, not from the invocation flags', () => {
    // The set that is running decides, whichever flag this invocation carries.
    expect(mongoAuthEnabledFactory({ args: MONGODB_AUTH_ARGS, options: { mongodb4: true } })).to.equal(true);
    expect(mongoAuthEnabledFactory({ args: MONGODB_4_4_ARGS, options: { mongodb: true } })).to.equal(false);
  });

  it('falls back to the flags only when no statefulset is deployed', () => {
    expect(mongoAuthEnabledFactory({ args: null, options: { mongodb4: true } })).to.equal(false);
    expect(mongoAuthEnabledFactory({ args: null, options: { mongodb: true } })).to.equal(true);
    expect(mongoAuthEnabledFactory({})).to.equal(true);
  });

  it('separates an undeployed statefulset from one that declares no arguments', () => {
    expect(parseMongodArgs('')).to.equal(null);
    expect(parseMongodArgs('   ')).to.equal(null);
    expect(parseMongodArgs('mongodb|--replSet|rs0|--auth|')).to.deep.equal(['--replSet', 'rs0', '--auth']);
    // An empty vector is a deployed server running on its defaults: no --auth, so no credentials,
    // and the flags of this invocation do not get to overrule it.
    expect(mongoAuthEnabledFactory({ args: parseMongodArgs('mongodb|'), options: { mongodb: true } })).to.equal(false);
    expect(mongoAuthEnabledFactory({ args: parseMongodArgs(''), options: { mongodb: true } })).to.equal(true);
  });

  it('routes each auth mode to a kustomization that exists', () => {
    for (const authEnabled of [true, false]) {
      const path = manifestDir(authEnabled);
      expect(fs.existsSync(`${path}/kustomization.yaml`), path).to.equal(true);
    }
    expect(manifestDir(true)).to.not.equal(manifestDir(false));
    expect(mongoExpressManifestPathFactory({ underpostRoot: '/npm/underpost', authEnabled: true })).to.equal(
      '/npm/underpost/manifests/deployment/mongo-express',
    );
  });
});

describe('mongo-express manifests', () => {
  const base = manifestDir(true);
  const deployment = readYaml(`${base}/deployment.yaml`);
  const service = readYaml(`${base}/service.yaml`);
  const kustomization = readYaml(`${base}/kustomization.yaml`);

  it('projects both credential pairs from the statefulset secret', () => {
    // The client owns no credential of its own: the same secret the StatefulSet consumes gates
    // the mongod connection and the UI session.
    for (const name of [
      'ME_CONFIG_MONGODB_ADMINUSERNAME',
      'ME_CONFIG_MONGODB_ADMINPASSWORD',
      'ME_CONFIG_BASICAUTH_USERNAME',
      'ME_CONFIG_BASICAUTH_PASSWORD',
    ]) {
      const entry = envEntry(deployment, name);
      expect(entry, name).to.be.an('object');
      expect(entry.value, name).to.equal(undefined);
      expect(entry.valueFrom.secretKeyRef.name, name).to.equal(MONGO_EXPRESS_SECRET_NAME);
      expect(entry.valueFrom.secretKeyRef.key, name).to.be.oneOf(['username', 'password']);
    }
  });

  it('targets the in-cluster statefulset identity, which is identical under kind, kubeadm and k3s', () => {
    expect(envEntry(deployment, 'ME_CONFIG_MONGODB_SERVER').value).to.equal('mongodb-0.mongodb-service');
    expect(envEntry(deployment, 'ME_CONFIG_MONGODB_PORT').value).to.equal('27017');
    expect(envEntry(deployment, 'ME_CONFIG_MONGODB_ENABLE_ADMIN').value).to.equal('true');
    // The deploy surface reports the URL operators open; the manifest decides what it is.
    expect(envEntry(deployment, 'ME_CONFIG_SITE_BASEURL').value).to.equal(MONGO_EXPRESS_BASE_URL);
  });

  it('pins the image the pull path preloads', () => {
    expect(container(deployment).image).to.equal(MONGO_EXPRESS_IMAGE);
    expect(MONGO_EXPRESS_IMAGE).to.match(/:.+$/);
  });

  it('keeps the service names and ports the deploy surface reports', () => {
    expect(deployment.metadata.name).to.equal(MONGO_EXPRESS_NAME);
    expect(service.metadata.name).to.equal(MONGO_EXPRESS_SERVICE_NAME);
    expect(service.spec.type).to.equal('ClusterIP');
    expect(service.spec.ports[0].port).to.equal(MONGO_EXPRESS_PORT);
    expect(container(deployment).ports[0].containerPort).to.equal(MONGO_EXPRESS_PORT);
  });

  it('leaves node exposure out of the kustomization', () => {
    // An admin UI reaches the node network only through `--node-port`.
    const nodePortManifest = mongoExpressNodePortManifestFactory({});
    expect(kustomization.resources).to.deep.equal(['deployment.yaml', 'service.yaml']);
    const nodePortService = readYaml(nodePortManifest);
    expect(nodePortService.spec.type).to.equal('NodePort');
    expect(nodePortService.spec.ports[0].nodePort).to.equal(MONGO_EXPRESS_NODE_PORT);
    expect(nodePortService.spec.selector).to.deep.equal(deployment.spec.selector.matchLabels);
  });

  it('drops only the credentials a no-auth mongod would reject', () => {
    const overlay = manifestDir(false);
    const overlayKustomization = readYaml(`${overlay}/kustomization.yaml`);
    expect(overlayKustomization.resources).to.deep.equal(['../mongo-express']);
    const patchPath = `${overlay}/${overlayKustomization.patches[0].path}`;
    const deleted = readYaml(patchPath)
      .spec.template.spec.containers[0].env.filter((entry) => entry.$patch === 'delete')
      .map((entry) => entry.name);
    expect(deleted).to.deep.equal([
      'ME_CONFIG_MONGODB_ADMINUSERNAME',
      'ME_CONFIG_MONGODB_ADMINPASSWORD',
      'ME_CONFIG_MONGODB_AUTH_DATABASE',
    ]);
    // The UI session stays gated: dropping the server credentials must not publish the client.
    expect(deleted).to.not.include('ME_CONFIG_BASICAUTH_USERNAME');
    expect(deleted).to.not.include('ME_CONFIG_BASICAUTH_PASSWORD');
  });
});

describe('mongo-express cluster wiring', () => {
  const clusterSource = fs.readFileSync('./packages/underpost-cli/src/cli/cluster.js', 'utf8');

  it('registers the flag on the cluster command', () => {
    expect(fs.readFileSync('./packages/underpost-cli/src/cli/index.js', 'utf8')).to.include("'--mongo-express'");
  });

  it('deploys the client after the statefulset branches', () => {
    expect(clusterSource).to.include('if (options.mongoExpress)');
    expect(clusterSource.indexOf('options.mongoExpress')).to.be.greaterThan(clusterSource.indexOf('options.mongodb4'));
  });

  it('keeps one deploy path: the cluster command', () => {
    const sources = fs
      .readdirSync('./packages/underpost-cli/src', { recursive: true })
      .filter((file) => `${file}`.endsWith('.js'))
      .map((file) => [file, fs.readFileSync(`./packages/underpost-cli/src/${file}`, 'utf8')]);
    const callers = sources.filter(([, source]) => source.includes('MongoExpress.deploy(')).map(([file]) => file);
    expect(callers).to.deep.equal(['cli/cluster.js']);
    for (const [file, source] of sources)
      expect(source, file).to.not.include('manifests/deployment/mongo-express/deployment.yaml');
  });
});

describe('mongo-express rollout', () => {
  let commands;

  const cluster = ({ args = '', ready = true } = {}) => {
    commands = [];
    vi.spyOn(shell, 'exec').mockImplementation((command) => {
      commands.push(command);
      const stdout = command.startsWith('kubectl get statefulset')
        ? args
        : command.startsWith('kubectl kustomize')
          ? dump({ kind: 'Deployment', metadata: { name: MONGO_EXPRESS_NAME }, spec: { template: { spec: {} } } })
          : '';
      return { code: 0, stdout, stderr: '' };
    });
    const provide = vi.spyOn(Underpost.secret, 'provide').mockReturnValue({});
    const pull = vi.spyOn(Underpost.cluster, 'pullImage').mockReturnValue(undefined);
    vi.spyOn(Underpost.test, 'statusMonitor').mockResolvedValue(ready);
    return { provide, pull };
  };
  /** The pod spec of the scheduled apply. */
  const applied = () =>
    JSON.parse(/<<'EOF'\n([\s\S]*)\nEOF/.exec(commands.find((command) => command.startsWith('kubectl apply -n ')))[1])
      .items[0].spec.template.spec;
  const nodePort = mongoExpressNodePortManifestFactory();

  afterEach(() => vi.restoreAllMocks());

  it('provides the MongoDB Secrets, the auth kustomization of the deployed mongod and the exposure asked for', async () => {
    const { provide, pull } = cluster({ args: 'mongodb|--auth|--bind_ip_all|' });
    const options = { pullImage: true, nodePort: true, nodeName: 'n1' };
    const ready = await MongoExpress.deploy({ namespace: 'ns', options });
    expect(ready).to.equal(true);
    expect(provide).toHaveBeenCalledWith({ resource: 'mongodb', namespace: 'ns', options });
    expect(pull).toHaveBeenCalledWith(MONGO_EXPRESS_IMAGE, expect.objectContaining({ pullImage: true }));
    expect(commands).to.include(`kubectl kustomize '${mongoExpressManifestPathFactory({ authEnabled: true })}'`);
    expect(applied().affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution).to.deep.equal({
      nodeSelectorTerms: [{ matchExpressions: [{ key: 'kubernetes.io/hostname', operator: 'In', values: ['n1'] }] }],
    });
    expect(commands).to.include(`kubectl apply -f ${nodePort} -n ns`);
  });

  it('follows the flags when no mongod is deployed', async () => {
    cluster({ args: '' });
    expect(await MongoExpress.deploy({ options: { mongodb4: true } })).to.equal(true);
    expect(commands).to.include(`kubectl kustomize '${mongoExpressManifestPathFactory({ authEnabled: false })}'`);
    expect(commands.some((command) => command.includes(nodePort))).to.equal(false);
  });

  it('reports a deployment that never ran and skips the exposure', async () => {
    cluster({ args: 'mongodb|', ready: false });
    expect(await MongoExpress.deploy({ options: { nodePort: true } })).to.equal(false);
    expect(commands.some((command) => command.includes(nodePort))).to.equal(false);
  });
});
