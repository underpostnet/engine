'use strict';

import { expect } from 'chai';
import crypto from 'node:crypto';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import {
  CONFIGURATION_MOUNT,
  canonicalConfig,
  configMapFactory,
  configurationCommand,
  configurationVolume,
  createImmutable,
  envSecretFactory,
  instancePodIdentity,
  instanceVolume,
  podIdentity,
  podIdentityProblems,
  secretFactory,
} from '../../../packages/underpost-cli/src/server/release/workload-config.js';

const FILES = [
  { path: 'conf/dd-test/conf.server.json', content: '{"a":1}\n' },
  { path: 'conf/dd-test/package.json', content: '{"name":"dd-test"}\n' },
];
const SOURCE = { repository: 'owner/engine-test-config-private', commit: 'c'.repeat(40) };
const VERSION = {
  store: 'sops',
  consumer: 'dd-test',
  reference: 'workloads/dd-test',
  name: 'dd-test-production-env',
  revision: 'b'.repeat(40),
  recipients: { path: 'secrets/.sops.yaml', revision: 'c'.repeat(40) },
};
const VALUE = 'fixture-value-not-a-credential';
const BUNDLE = `v1-abc/client-1@sha256:${'d'.repeat(64)}`;

describe('the canonical form of a configuration', () => {
  it('names one digest for one content, whatever the order and the source', () => {
    const one = canonicalConfig(FILES);
    expect(canonicalConfig([...FILES].reverse())).to.deep.equal(one);
    expect(one.files.map(({ path }) => path)).to.deep.equal(FILES.map(({ path }) => path));
    expect(one.digest).to.match(/^[0-9a-f]{64}$/);
    const changed = canonicalConfig([{ ...FILES[0], content: '{"a":2}\n' }, FILES[1]]);
    expect(changed.digest).to.not.equal(one.digest);
    expect(() => canonicalConfig([FILES[0], FILES[0]])).to.throw('A configuration path repeats');
  });
});

describe('the immutable objects of a deployment configuration', () => {
  it('makes a ConfigMap named by its digest, immutable, with its source in annotations', () => {
    const { manifest, name, digest, items } = configMapFactory({
      deployId: 'dd-test',
      env: 'production',
      files: FILES,
      source: SOURCE,
    });
    expect(name).to.equal(`dd-test-production-conf-${digest.slice(0, 16)}`);
    expect(manifest.immutable).to.equal(true);
    expect(manifest.metadata.annotations).to.deep.equal({
      'underpost.net/config-schema': '1',
      'underpost.net/config-digest': digest,
      'underpost.net/config-source': `${SOURCE.repository}@${SOURCE.commit}`,
    });
    expect(manifest.data['conf__dd-test__conf.server.json']).to.equal('{"a":1}\n');
    expect(items.map(({ path }) => path)).to.deep.equal([...FILES.map(({ path }) => path), 'underpost/config.json']);
    // The manifest the pod checks: its SHA-256 is the digest that names the ConfigMap.
    const identity = manifest.data['underpost__config.json'];
    expect(crypto.createHash('sha256').update(identity).digest('hex')).to.equal(digest);
  });

  it('refuses a configuration a ConfigMap cannot hold', () => {
    const files = [{ path: 'conf/dd-test/conf.server.json', content: 'x'.repeat(1000 * 1000 + 1) }];
    expect(() => configMapFactory({ deployId: 'dd-test', env: 'production', files, source: SOURCE })).to.throw(
      'a ConfigMap holds 1000000',
    );
  });

  it('makes a Secret named by the opaque version, immutable, with no value outside its data', () => {
    const { manifest, name, items } = secretFactory({
      deployId: 'dd-test',
      env: 'production',
      version: VERSION,
      data: { 'conf__dd-test__.env.production': `JWT_SECRET=${VALUE}\n` },
    });
    expect(name).to.equal(`dd-test-production-env-${'b'.repeat(16)}`);
    expect(manifest.immutable).to.equal(true);
    expect(manifest.metadata.annotations).to.deep.equal({
      'underpost.net/secret-store': 'sops',
      'underpost.net/secret-reference': 'workloads/dd-test',
      'underpost.net/secret-revision': 'b'.repeat(40),
      'underpost.net/secret-recipients': 'c'.repeat(40),
    });
    expect(items).to.deep.equal([
      { key: 'conf__dd-test__.env.production', path: 'conf/dd-test/.env.production' },
      { key: 'underpost__secret.json', path: 'underpost/secret.json' },
    ]);
    const { stringData, ...envelope } = manifest;
    expect(stringData['conf__dd-test__.env.production']).to.include(VALUE);
    expect(JSON.parse(stringData['underpost__secret.json'])).to.deep.equal({
      store: 'sops',
      reference: 'workloads/dd-test',
      revision: 'b'.repeat(40),
      recipients: 'c'.repeat(40),
    });
    expect(JSON.stringify(envelope)).to.not.include(VALUE);
  });

  it('mounts both objects as one read-only projected volume', () => {
    const configuration = {
      configMap: { name: 'cm', items: [{ key: 'k1', path: 'conf/dd-test/conf.server.json' }] },
      secret: { name: 'sec', items: [{ key: 'k2', path: 'conf/dd-test/.env.production' }] },
    };
    expect(configurationVolume(configuration)).to.deep.equal({
      volume: {
        name: 'configuration',
        projected: {
          sources: [
            { configMap: configuration.configMap },
            { secret: configuration.secret },
            {
              downwardAPI: {
                items: [{ path: 'underpost/pod-annotations', fieldRef: { fieldPath: 'metadata.annotations' } }],
              },
            },
          ],
        },
      },
      mount: { name: 'configuration', mountPath: CONFIGURATION_MOUNT, readOnly: true },
    });
  });
});

describe('the envFrom Secret of an instance or a Release Job', () => {
  const version = {
    ...VERSION,
    consumer: 'mmo-server',
    reference: 'workloads/dd-test-mmo-server',
    name: 'dd-test-mmo-server-production-env',
  };

  it('merges its files in path order, one key per variable, immutable, with no value outside its data', () => {
    const { manifest, name, keys } = envSecretFactory({
      owner: 'dd-test-mmo-server',
      env: 'production',
      version,
      data: {
        'conf__dd-test__.env.production.oci': `DB_HOST=oci-host\n`,
        'conf__dd-test__.env.production': `DB_HOST=host\nDB_PASSWORD=${VALUE}\n`,
      },
    });
    expect(name).to.equal(`dd-test-mmo-server-production-env-${'b'.repeat(16)}`);
    expect(keys).to.deep.equal(['DB_HOST', 'DB_PASSWORD']);
    expect(manifest.immutable).to.equal(true);
    expect(manifest.metadata.labels['underpost.net/deploy-id']).to.equal('dd-test-mmo-server');
    const { stringData, ...envelope } = manifest;
    expect(stringData).to.deep.equal({ DB_HOST: 'oci-host', DB_PASSWORD: VALUE });
    expect(JSON.stringify(envelope)).to.not.include(VALUE);
  });

  it('refuses a version with no variable', () => {
    expect(() => envSecretFactory({ owner: 'x', env: 'production', version, data: { a: '\n' } })).to.throw(
      'carries no variable',
    );
  });
});

describe('the pod command of a deployment configuration', () => {
  const items = [
    { path: 'conf/dd-test/conf.server.json' },
    { path: 'replica/dd-test-r2/conf.client.json' },
    { path: 'underpost/config.json' },
  ];

  it('copies the mounted configuration into engine-private and starts the image engine with no pull', () => {
    expect(configurationCommand({ deployId: 'dd-test', env: 'production', items, bundle: BUNDLE })).to.deep.equal([
      `underpost deployment check-pod ${CONFIGURATION_MOUNT}`,
      'rm -rf /home/dd/engine/engine-private',
      'mkdir -p /home/dd/engine/engine-private',
      `cp -rL ${CONFIGURATION_MOUNT}/conf ${CONFIGURATION_MOUNT}/replica /home/dd/engine/engine-private/`,
      'cd /home/dd/engine',
      `underpost start dd-test production --build --run --skip-pull-repo-base --skip-pull-private-repo --bundle ${BUNDLE}`,
    ]);
  });

  it('only runs the client an image holds: no install, no build, no bundle', () => {
    const command = configurationCommand({ deployId: 'dd-test', env: 'production', items, client: 'image' });
    expect(command.at(-1)).to.equal('underpost start dd-test production --run');
    expect(command[0]).to.equal(`underpost deployment check-pod ${CONFIGURATION_MOUNT}`);
  });

  it('clones nothing and refuses a bundle reference that is not one', () => {
    const command = configurationCommand({ deployId: 'dd-test', env: 'production', items }).join('\n');
    expect(command).to.not.match(/clone|git |GITHUB/);
    expect(() =>
      configurationCommand({ deployId: 'dd-test', env: 'production', items, bundle: 'x; rm -rf /' }),
    ).to.throw('Invalid client bundle');
  });
});

describe('the creation of an immutable object', () => {
  const manifest = {
    kind: 'ConfigMap',
    metadata: { name: 'dd-test-production-conf-0123', annotations: { 'underpost.net/config-digest': 'digest-1' } },
  };
  const runner = (answers) => {
    const calls = [];
    const run = (args, input) => {
      calls.push({ args, input });
      return answers[args[0]];
    };
    return { run, calls };
  };

  it('creates it from stdin, prints names only, and reads back its identity', () => {
    const { run, calls } = runner({
      create: { code: 0, stdout: 'configmap/dd-test-production-conf-0123', stderr: '' },
      get: { code: 0, stdout: 'uid-1|true|digest-1', stderr: '' },
    });
    expect(
      createImmutable({ manifest, namespace: 'apps', annotation: 'underpost.net/config-digest', run }),
    ).to.deep.equal({
      name: 'dd-test-production-conf-0123',
      kind: 'configmap',
      created: true,
      uid: 'uid-1',
    });
    expect(calls[0].args).to.deep.equal(['create', '-f', '-', '-n', 'apps', '-o', 'name']);
    expect(JSON.parse(calls[0].input)).to.deep.equal(manifest);
  });

  it('accepts the object of that name when it carries the same content annotation', () => {
    const { run } = runner({
      create: { code: 1, stdout: '', stderr: 'Error from server (AlreadyExists): configmaps exists' },
      get: { code: 0, stdout: 'uid-1|true|digest-1', stderr: '' },
    });
    expect(
      createImmutable({ manifest, namespace: 'apps', annotation: 'underpost.net/config-digest', run }).created,
    ).to.equal(false);
  });

  it('refuses an object of that name that is mutable or holds other content', () => {
    for (const stdout of ['uid-1||digest-1', 'uid-1|true|digest-2']) {
      const { run } = runner({
        create: { code: 1, stdout: '', stderr: 'AlreadyExists' },
        get: { code: 0, stdout, stderr: '' },
      });
      expect(() =>
        createImmutable({ manifest, namespace: 'apps', annotation: 'underpost.net/config-digest', run }),
      ).to.throw('is not the immutable object of underpost.net/config-digest=digest-1');
    }
  });

  it('reports a failed creation redacted', () => {
    const token = ['ghp', '_', 'z9Y8'.repeat(8)].join('');
    const { run } = runner({ create: { code: 1, stdout: '', stderr: `Unauthorized token=${token}` } });
    let error;
    try {
      createImmutable({ manifest, namespace: 'apps', annotation: 'underpost.net/config-digest', run });
    } catch (caught) {
      error = caught;
    }
    expect(error.message).to.include('Could not create configmap/dd-test-production-conf-0123 in apps');
    expect(error.message).to.not.include(token);
  });
});

describe('the check a production pod runs before it starts', () => {
  let root;
  let mount;
  let engine;
  const write = (path, content) => fs.outputFileSync(path, content);
  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'pod-check-'));
    mount = nodePath.join(root, 'configuration');
    engine = nodePath.join(root, 'engine');
    const configMap = configMapFactory({ deployId: 'dd-test', env: 'production', files: FILES, source: SOURCE });
    const secret = secretFactory({
      deployId: 'dd-test',
      env: 'production',
      version: VERSION,
      data: { 'conf__dd-test__.env.production': `JWT_SECRET=${VALUE}\n` },
    });
    for (const { key, path } of configMap.items) write(nodePath.join(mount, path), configMap.manifest.data[key]);
    for (const { key, path } of secret.items) write(nodePath.join(mount, path), secret.manifest.stringData[key]);
    const identity = podIdentity({
      deploymentId: 'dep-1',
      configuration: {
        digest: configMap.digest,
        secret: { name: secret.name, revision: VERSION.revision, recipients: VERSION.recipients },
      },
      sources: { workload: { commit: 'e'.repeat(40) } },
    });
    write(
      nodePath.join(mount, 'underpost/pod-annotations'),
      Object.entries(identity)
        .map(([key, value]) => `${key}="${value}"`)
        .join('\n'),
    );
    write(nodePath.join(engine, '.underpost-image.json'), JSON.stringify({ commit: 'e'.repeat(40) }));
  });
  afterEach(() => fs.removeSync(root));
  const check = (env = {}) => podIdentityProblems({ mount, root: engine, home: root, env });

  it('passes a pod that mounts and runs exactly what its deployment names', () => {
    expect(check()).to.deep.equal([]);
  });

  it('names each mismatch: configuration, Secret, image, host-only key and credential, never a value', () => {
    write(nodePath.join(mount, 'conf/dd-test/conf.server.json'), '{"a":2}\n');
    write(nodePath.join(mount, 'underpost/secret.json'), JSON.stringify({ revision: 'other', recipients: 'c' }));
    write(nodePath.join(mount, 'conf/dd-test/.env.production'), `GITHUB_TOKEN=${VALUE}\n`);
    write(nodePath.join(engine, '.underpost-image.json'), JSON.stringify({ commit: 'f'.repeat(40) }));
    fs.mkdirpSync(nodePath.join(engine, '.git'));
    const problems = check({ GITHUB_TOKEN: VALUE });
    expect(problems).to.deep.equal(
      [
        'conf/dd-test/conf.server.json differs from the configuration digest',
        'the mounted Secret is not the version of the deployment',
        'conf/.env.production holds the host-only key GITHUB_TOKEN',
        'the image is not built from the workload commit of the deployment',
        'GITHUB_TOKEN is set',
        `${engine}/.git exists`,
      ].map((problem) => problem.replace('conf/.env.production', 'conf/dd-test/.env.production')),
    );
    expect(JSON.stringify(problems)).to.not.include(VALUE);
  });

  it('refuses a pod whose annotations name no deployment', () => {
    fs.removeSync(nodePath.join(mount, 'underpost/pod-annotations'));
    expect(check()).to.deep.equal(['the pod annotations name no deployment']);
  });
});

describe('the check an instance pod runs before its process', () => {
  let root;
  let mount;
  const descriptor = {
    deploymentId: 'dep-2',
    configuration: {
      secrets: {
        'mmo-server': {
          name: 'dd-test-mmo-server-production-env-1',
          revision: 'b'.repeat(40),
          recipients: { revision: 'c'.repeat(40) },
          keys: ['APP_ENV', 'INSTANCE_CODE'],
        },
      },
    },
    sources: { product: { revision: 'f'.repeat(40) } },
  };
  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'instance-check-'));
    mount = nodePath.join(root, 'configuration');
    fs.outputFileSync(
      nodePath.join(mount, 'underpost/pod-annotations'),
      Object.entries(instancePodIdentity(descriptor, 'mmo-server'))
        .map(([key, value]) => `${key}="${value}"`)
        .join('\n'),
    );
  });
  afterEach(() => fs.removeSync(root));
  const check = (env) => podIdentityProblems({ mount, root: nodePath.join(root, 'engine'), home: root, env });

  it('names the Secret version, its keys and the product commit; mounts only the annotations', () => {
    expect(instancePodIdentity(descriptor, 'mmo-server')).to.deep.equal({
      'underpost.net/deployment-id': 'dep-2',
      'underpost.net/component': 'instance',
      'underpost.net/secret-name': 'dd-test-mmo-server-production-env-1',
      'underpost.net/secret-revision': 'b'.repeat(40),
      'underpost.net/secret-recipients': 'c'.repeat(40),
      'underpost.net/secret-keys': 'APP_ENV,INSTANCE_CODE',
      'underpost.net/source-commit': 'f'.repeat(40),
    });
    expect(instanceVolume().volume.projected.sources).to.deep.equal([
      {
        downwardAPI: {
          items: [{ path: 'underpost/pod-annotations', fieldRef: { fieldPath: 'metadata.annotations' } }],
        },
      },
    ]);
  });

  it('passes a pod with every key of its Secret, and names a missing key, a host-only key and a credential', () => {
    expect(check({ APP_ENV: 'production', INSTANCE_CODE: 'x', HOSTNAME: 'pod' })).to.deep.equal([]);
    fs.outputFileSync(nodePath.join(root, '.git-credentials'), 'x');
    expect(check({ APP_ENV: 'production', MAAS_API_KEY: 'x', GITHUB_TOKEN: 'x' })).to.deep.equal([
      'INSTANCE_CODE is not set: the Secret is not mounted',
      'the host-only key MAAS_API_KEY is set',
      'the host-only key GITHUB_TOKEN is set',
      'GITHUB_TOKEN is set',
      `${root}/.git-credentials exists`,
    ]);
  });
});
