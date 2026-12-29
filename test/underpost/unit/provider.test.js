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

describe('optional providers of Core', () => {
  it('takes each range from the optional peer dependencies of Core, and no other package', () => {
    for (const name of Object.keys(manifest.peerDependencies))
      expect(providerRange(name)).to.equal(manifest.peerDependencies[name]);
    expect(() => providerRange('fs-extra')).to.throw(/not an optional peer dependency of underpost/);
  });

  it('loads a provider that is installed', async () => {
    const express = await importProvider({
      feature: 'the development proxy',
      name: 'express',
      load: () => import('express'),
    });
    expect(typeof express.default).to.equal('function');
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
