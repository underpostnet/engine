'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import nodePath from 'node:path';
import os from 'node:os';
import { vi } from 'vitest';

const freshHost = async () => {
  vi.resetModules();
  return import('@underpost/pwa-builder/host');
};

describe('PWA Builder host services', () => {
  it('runs standalone with console logs, its process version and no host lock', async () => {
    const { hostServices, STANDALONE_SERVICES } = await freshHost();
    expect(hostServices.version).to.equal(STANDALONE_SERVICES.version);
    const lock = await hostServices.acquireHostLock({ name: 'build' });
    expect(lock.release()).to.equal(undefined);
    expect(() => hostServices.loadZip()).to.throw(/"loadZip" needs a host service/);
    expect(hostServices.then).to.equal(undefined);
  });

  it('reads an installed getter at call time', async () => {
    const { hostServices, installBuilderHost } = await freshHost();
    let version = 'v1';
    installBuilderHost({
      get version() {
        return version;
      },
    });
    version = 'v2';
    expect(hostServices.version).to.equal('v2');
  });

  it('resolves the logger factory of the host at each call', async () => {
    const { builderLogger, installBuilderHost } = await freshHost();
    const logger = builderLogger(import.meta);
    const lines = [];
    installBuilderHost({ loggerFactory: () => ({ info: (...args) => lines.push(args.join(' ')) }) });
    logger.info('built', 'a.example');
    expect(lines).to.deep.equal(['built a.example']);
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
    });

    it('refuses an application that does not export a contract name', async () => {
      write('src/client/components/core/CommonJs.js', "export const documentationHref = () => '#';\n");
      const { loadApplicationContract } = await freshHost();
      await loadApplicationContract(root).then(
        () => expect.fail('loaded an incomplete contract'),
        (error) => expect(error.message).to.include('does not export "getCapVariableName"'),
      );
    });
  });
});
