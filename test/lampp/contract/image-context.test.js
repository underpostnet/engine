'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import nodePath from 'node:path';
import os from 'node:os';
import catalog from '../../../src/projects/lampp/catalog-lampp.js';
import { productDependencyPlanFactory, productImageContextFactory } from '../../../packages/underpost-cli/src/server/build/package.js';

const ROOT = fs.realpathSync(nodePath.resolve(import.meta.dirname, '../../..'));
const IMAGE = nodePath.join(ROOT, 'src/projects/lampp/image');

// The image build reads every pin from the catalog: the build context carries them, the Dockerfile names none.
describe('LAMP image build context', () => {
  let out;
  let context;

  beforeAll(async () => {
    const plan = await productDependencyPlanFactory({
      deployId: 'dd-lampp',
      catalog: { ...catalog, packageDependencies: {} },
      root: ROOT,
    });
    out = nodePath.join(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-lampp-context-')), 'context');
    context = productImageContextFactory({ plan, out, source: { commit: 'test' }, root: ROOT });
  }, 60000);
  afterAll(() => fs.removeSync(nodePath.dirname(out)));

  it('writes the catalog pins to artifacts.json, and the image directory holds no copy of them', () => {
    expect(fs.readJsonSync(nodePath.join(out, 'artifacts.json'))).to.deep.equal(catalog.artifacts);
    expect(fs.existsSync(nodePath.join(IMAGE, 'artifacts.json'))).to.equal(false);
    const recorded = fs.readJsonSync(nodePath.join(out, 'image-manifest.json')).files.map(({ path }) => path);
    expect(recorded).to.include.members(['Dockerfile', 'fetch-artifacts.py', 'artifacts.json', 'package-lock.json']);
    expect(context.files).to.equal(recorded.length);
  });

  it('downloads nothing in the Dockerfile itself: every download goes through the verifying script', () => {
    const dockerfile = fs.readFileSync(nodePath.join(IMAGE, 'Dockerfile'), 'utf8');
    expect(dockerfile).to.not.match(/\bcurl\b|\bwget\b|ADD https?:/);
    expect(dockerfile.replace(/^ARG \w+_IMAGE=.*$/gm, '')).to.not.match(/[0-9a-f]{40,}/);
    expect(dockerfile).to.include('fetch-artifacts.py /build/artifacts.json');
    for (const image of dockerfile.match(/^ARG \w+_IMAGE=.*$/gm)) expect(image).to.match(/@sha256:[0-9a-f]{64}$/);
  });

  it('installs the libraries of the runtime and patches XAMPP once, at build time', () => {
    const dockerfile = fs.readFileSync(nodePath.join(IMAGE, 'Dockerfile'), 'utf8');
    expect(dockerfile).to.match(/dnf -y install[^\n]*\blibatomic\b[^\n]*\blibxcrypt-compat\b/);
    expect(dockerfile).to.include('Lampp.patchInstalledScript()');
    expect(dockerfile).to.include('CMD ["node", "src/projects/lampp/runtime/server.js"]');
    expect(dockerfile).to.not.match(/underpost (start|install)|npm (install|i) -g/);
  });
});
