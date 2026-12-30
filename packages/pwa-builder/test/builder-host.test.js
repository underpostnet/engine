'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import nodePath from 'node:path';
import os from 'node:os';
import { vi } from 'vitest';

const freshHost = async () => {
  vi.resetModules();
  return import('@underpostnet/pwa-builder/host');
};

/** A capability with every member of its contract. */
const stubOf = (CAPABILITIES, name, members = {}) => ({
  ...Object.fromEntries(CAPABILITIES[name].members.map((member) => [member, () => undefined])),
  ...members,
});

describe('PWA Builder host capabilities', () => {
  it('runs standalone with its identity, console logs, no host lock and the project directory', async () => {
    const { hostCapability, hasCapability, STANDALONE_CAPABILITIES } = await freshHost();
    expect(Object.keys(STANDALONE_CAPABILITIES).sort()).to.deep.equal(['identity', 'locks', 'logging', 'project']);
    expect(hostCapability('identity').version).to.be.a('string');
    const lock = await hostCapability('locks').acquire({ name: 'build' });
    expect(lock.release()).to.equal(undefined);
    expect(hasCapability('archive')).to.equal(false);
    expect(() => hostCapability('archive')).to.throw(/needs the "archive" capability \(zip archives of build trees\)/);
  });

  it('names every capability an operation lacks, and the work that needs an optional one', async () => {
    const { assertOperation } = await freshHost();
    expect(() => assertOperation('build')).to.not.throw();
    expect(() => assertOperation('build', ['archive'])).to.throw(/build needs "archive" \(--build-zip/);
    expect(() => assertOperation('bundle')).to.not.throw();
    expect(() => assertOperation('bundle-push')).to.throw(
      /bundle-push needs "archive".*"publication".*"tasks".*"release".*"transport".*underpost pwa bundle push/,
    );
    expect(() => assertOperation('bundle-pull')).to.throw(/bundle-pull needs "archive".*"transport"/);
    expect(() => assertOperation('deploy')).to.throw(/unknown operation "deploy"/);
  });

  it('refuses an unknown capability and one that lacks a member of its contract', async () => {
    const { installBuilderHost } = await freshHost();
    expect(() => installBuilderHost({ git: {} })).to.throw(/unknown capability "git"/);
    expect(() => installBuilderHost({ locks: { acquire: () => null } })).to.throw(
      /the "locks" capability lacks lockName/,
    );
  });

  it('reads an installed getter at call time, and prefers an installed capability', async () => {
    const { hostCapability, installBuilderHost } = await freshHost();
    let version = 'v1';
    installBuilderHost({
      identity: {
        get version() {
          return version;
        },
      },
    });
    version = 'v2';
    expect(hostCapability('identity').version).to.equal('v2');
  });

  it('resolves the logger factory of the host at each call', async () => {
    const { builderLogger, installBuilderHost } = await freshHost();
    const logger = builderLogger(import.meta);
    const lines = [];
    installBuilderHost({ logging: { loggerFactory: () => ({ info: (...args) => lines.push(args.join(' ')) }) } });
    logger.info('built', 'a.example');
    expect(lines).to.deep.equal(['built a.example']);
  });

  it('accepts a complete capability and serves it', async () => {
    const { CAPABILITIES, hasCapability, hostCapability, installBuilderHost } = await freshHost();
    installBuilderHost({ transport: stubOf(CAPABILITIES, 'transport', { objectStore: () => 'store' }) });
    expect(hasCapability('transport')).to.equal(true);
    expect(hostCapability('transport').objectStore()).to.equal('store');
  });

  describe('standalone project', () => {
    let root;
    beforeEach(() => {
      root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-builder-project-'));
    });
    afterEach(() => fs.removeSync(root));

    it('reads the configuration of a deploy from its directory, and names a missing file', async () => {
      const { projectDirectoryFactory } = await import('../src/project.js');
      fs.outputJsonSync(nodePath.join(root, 'engine-private/conf/dd-app/conf.client.json'), { app: {} });
      const project = projectDirectoryFactory({ root });
      expect(project.readConf('dd-app', 'client')).to.deep.equal({ app: {} });
      expect(project.readInstances('dd-app')).to.deep.equal([]);
      expect(() => project.readConf('dd-app', 'ssr')).to.throw(/conf\.ssr\.json is missing: the ssr configuration/);
      expect(await project.loadHook('dd-app', 'ssrData')).to.equal(null);
    });

    it('reads an explicit configuration directory', async () => {
      const { projectDirectoryFactory } = await import('../src/project.js');
      fs.outputJsonSync(nodePath.join(root, 'conf/conf.server.json'), { 'a.example': { '/': { client: 'app' } } });
      fs.outputJsonSync(nodePath.join(root, 'conf/conf.instances.json'), [{ runtime: 'r', host: 'r.example' }]);
      const project = projectDirectoryFactory({ root, conf: 'conf' });
      expect(Object.keys(project.readConf('any', 'server'))).to.deep.equal(['a.example']);
      expect(project.readInstances('any')).to.have.length(1);
    });
  });

  describe('application contract', () => {
    let root;
    const write = (file, text) => fs.outputFileSync(nodePath.join(root, file), text);

    beforeEach(() => {
      root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-builder-contract-'));
      write(
        'src/client/components/core/BuildManifest.js',
        "export const BUILD_MANIFEST_ELEMENT_ID = 'id'; export const BUILD_MANIFEST_FILE = 'build.json';\n" +
          "export const BUILD_MANIFEST_REL = 'rel'; export const BUILD_MANIFEST_SCHEMA = 1;\n" +
          'export const assertBuildManifest = (manifest) => manifest;\n',
      );
      write(
        'src/client/components/core/CommonJs.js',
        "export const documentationHref = () => '#'; export const getCapVariableName = (id) => id.toUpperCase();\n",
      );
      write(
        'node_modules/@underpostnet/runtime/package.json',
        JSON.stringify({ name: '@underpostnet/runtime', type: 'module', exports: { './routes': './routes.js' } }),
      );
      write(
        'node_modules/@underpostnet/runtime/routes.js',
        [
          'instanceOriginsFactory',
          'publicClientIdFactory',
          'statusPageBuildSegment',
          'statusPageRoutesFactory',
          'viewShipsBundle',
        ]
          .map((name) => `export const ${name} = () => '${name}';\n`)
          .join('') + "export const API_BASE_PATH = 'api/v1'; export const apiPathOf = (path) => `${path}/api/v1`;\n",
      );
    });
    afterEach(() => fs.removeSync(root));

    it('refuses a read before the contract is loaded', async () => {
      const { appContract } = await freshHost();
      expect(() => appContract.BUILD_MANIFEST_FILE).to.throw(/application contract is not loaded/);
    });

    it('loads the contract modules of an application root', async () => {
      const { appContract, loadApplicationContract } = await freshHost();
      expect(await loadApplicationContract(root)).to.equal(nodePath.resolve(root));
      expect(appContract.BUILD_MANIFEST_FILE).to.equal('build.json');
      expect(appContract.getCapVariableName('app')).to.equal('APP');
      expect(appContract.statusPageBuildSegment()).to.equal('statusPageBuildSegment');
    });

    it('refuses an application that does not export a contract name', async () => {
      write('src/client/components/core/CommonJs.js', "export const documentationHref = () => '#';\n");
      const { loadApplicationContract } = await freshHost();
      await loadApplicationContract(root).then(
        () => expect.fail('loaded an incomplete contract'),
        (error) => expect(error.message).to.include('does not export "getCapVariableName"'),
      );
    });

    it('refuses an application that installs no route contract', async () => {
      fs.removeSync(nodePath.join(root, 'node_modules'));
      const { loadApplicationContract } = await freshHost();
      await loadApplicationContract(root).then(
        () => expect.fail('loaded an application with no route contract'),
        (error) => expect(error.message).to.include('has no @underpostnet/runtime/routes'),
      );
    });

    it('refuses an application that reads a build manifest schema this Builder does not write', async () => {
      write(
        'src/client/components/core/BuildManifest.js',
        "export const BUILD_MANIFEST_ELEMENT_ID = 'id'; export const BUILD_MANIFEST_FILE = 'build.json';\n" +
          "export const BUILD_MANIFEST_REL = 'rel'; export const BUILD_MANIFEST_SCHEMA = 9;\n" +
          'export const assertBuildManifest = (manifest) => manifest;\n',
      );
      const { loadApplicationContract } = await freshHost();
      await loadApplicationContract(root).then(
        () => expect.fail('loaded an unsupported schema'),
        (error) => expect(error.message).to.include('reads build manifest schema 9; this Builder writes 1'),
      );
    });
  });
});
