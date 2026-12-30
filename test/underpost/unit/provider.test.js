'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import nodePath from 'node:path';
import {
  importProvider,
  providerRange,
  requireProvider,
} from '../../../packages/underpost-cli/src/server/runtime/provider.js';

const manifest = fs.readJsonSync(nodePath.resolve(import.meta.dirname, '../../../packages/underpost-cli/package.json'));

/** The error Node gives for a package that is not installed. */
const notFound = (name, code = 'ERR_MODULE_NOT_FOUND') =>
  Object.assign(new Error(`Cannot find package '${name}' imported from /app/node_modules/underpost/src/x.js`), {
    code,
  });

const failure = async (run) => {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error('no failure');
};

describe('optional providers of Core', () => {
  it('takes each range from the optional peer dependencies of Core, and no other package', () => {
    for (const name of ['@underpostnet/pwa-builder', 'express', 'httpxy', 'marked'])
      expect(providerRange(name)).to.equal(manifest.peerDependencies[name]);
    expect(() => providerRange('fs-extra')).to.throw(/not an optional peer dependency/);
  });

  it('stops a feature without its provider with a capability error that names the feature, package, range and install', async () => {
    const error = await failure(() =>
      importProvider({
        feature: 'the development proxy',
        name: 'express',
        load: async () => Promise.reject(notFound('express')),
      }),
    );
    expect(error).to.include({ expected: true, code: 'ERR_UNDERPOST_PROVIDER' });
    expect(error.capability).to.deep.equal({
      feature: 'the development proxy',
      package: 'express',
      range: manifest.peerDependencies.express,
    });
    expect(error.message).to.equal(
      `[provider] the development proxy needs express ${manifest.peerDependencies.express}: ` +
        `npm install express@'${manifest.peerDependencies.express}'`,
    );
    const sync = await failure(() =>
      requireProvider({
        feature: 'the documentation index',
        name: 'marked',
        load: () => {
          throw Object.assign(new Error("Cannot find module 'marked'"), { code: 'MODULE_NOT_FOUND' });
        },
      }),
    );
    expect(sync.capability).to.deep.include({ package: 'marked' });
    const builder = await failure(() =>
      importProvider({
        feature: 'the client build',
        name: '@underpostnet/pwa-builder',
        load: async () => Promise.reject(notFound('@underpostnet/pwa-builder/host')),
      }),
    );
    expect(builder.code).to.equal('ERR_UNDERPOST_PROVIDER');
  });

  it('keeps any other load error as it is: a provider that fails to load is not an absent one', async () => {
    const other = notFound('left-pad');
    expect(
      await failure(() => importProvider({ feature: 'x', name: 'express', load: async () => Promise.reject(other) })),
    ).to.equal(other);
    const broken = new SyntaxError('Unexpected token');
    expect(
      await failure(() => importProvider({ feature: 'x', name: 'express', load: async () => Promise.reject(broken) })),
    ).to.equal(broken);
  });

  it('loads a provider that is installed', async () => {
    expect(typeof (await importProvider({ feature: 'the development proxy', name: 'express' })).default).to.equal(
      'function',
    );
    expect(typeof requireProvider({ feature: 'the documentation index', name: 'marked' }).marked.parseInline).to.equal(
      'function',
    );
    const host = await importProvider({
      feature: 'the client build',
      name: '@underpostnet/pwa-builder',
      load: () => import('@underpostnet/pwa-builder/host'),
    });
    expect(typeof host.installBuilderHost).to.equal('function');
  });
});
