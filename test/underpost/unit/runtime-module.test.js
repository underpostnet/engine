'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import { loadRuntimeModule, resolveRuntimeModule, runtimeRegistryFactory } from '@underpostnet/runtime/launcher';

// A fixture package root: the platform runtime, and two products with their catalogs. A module loads once per path,
// so each changed catalog gets a new root.
describe('runtime module loader', () => {
  let root;
  const roots = [];
  const write = (path, content) => fs.outputFileSync(nodePath.join(root, path), content);
  const runtime = (path, body = 'export default { createApp: () => ({ disabled: false }) };\n') => write(path, body);
  const fixture = ({ blog = { blogd: 'runtime/blogd.js' } } = {}) => {
    root = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-runtime-')));
    roots.push(root);
    runtime('src/runtime/express/express.js');
    for (const [id, runtimes] of [
      ['shop', { shopd: 'runtime/shopd.js' }],
      ['blog', blog],
    ])
      write(`src/projects/${id}/catalog-${id}.js`, `export default ${JSON.stringify({ schemaVersion: 1, displayName: id, runtimes })};\n`);
    runtime('src/projects/shop/runtime/shopd.js');
    runtime('src/projects/blog/runtime/blogd.js');
  };

  beforeEach(() => fixture());

  afterEach(() => {
    for (const path of roots.splice(0)) fs.removeSync(path);
  });

  it('maps the platform runtime and each runtime a catalog declares to its owner and module', async () => {
    const registry = await runtimeRegistryFactory(root);
    expect(
      Object.fromEntries(
        [...registry].map(([id, { owner, module }]) => [id, `${owner} ${nodePath.relative(root, module)}`]),
      ),
    ).to.deep.equal({
      express: 'platform src/runtime/express/express.js',
      blogd: 'dd-blog src/projects/blog/runtime/blogd.js',
      shopd: 'dd-shop src/projects/shop/runtime/shopd.js',
    });
  });

  it('loads a runtime of the deploy itself, of a replica of it, and of the platform', async () => {
    expect(await resolveRuntimeModule('shopd', { deployId: 'dd-shop', root })).to.deep.include({
      owner: 'dd-shop',
      path: 'src/projects/shop/runtime/shopd.js',
    });
    expect((await resolveRuntimeModule('shopd', { deployId: 'dd-shop-blue', root })).owner).to.equal('dd-shop');
    const loaded = await loadRuntimeModule('express', { deployId: 'dd-shop', root });
    expect(loaded.createApp()).to.deep.equal({ disabled: false });
  });


  it('refuses another product runtime, an unknown or invalid id, and a duplicate id', async () => {
    await expect(resolveRuntimeModule('blogd', { deployId: 'dd-shop', root })).rejects.toThrow(
      'runtime blogd belongs to dd-blog, not to dd-shop',
    );
    await expect(resolveRuntimeModule('mail', { root })).rejects.toThrow('no product catalog declares runtime mail');
    await expect(resolveRuntimeModule('../shop', { root })).rejects.toThrow('invalid runtime id "../shop"');
    fixture({ blog: { shopd: 'runtime/blogd.js' } });
    await expect(runtimeRegistryFactory(root)).rejects.toThrow('dd-shop and dd-blog both declare runtime shopd');
  });

  it('keeps a module inside its product directory: no traversal, no symbolic link out', async () => {
    fixture({ blog: { blogd: '../shop/runtime/shopd.js' } });
    await expect(resolveRuntimeModule('blogd', { deployId: 'dd-blog', root })).rejects.toThrow(
      /blogd: .*shop\/runtime\/shopd\.js leaves .*projects\/blog/,
    );
    fixture({ blog: { blogd: 'runtime/link.js' } });
    fs.symlinkSync(
      nodePath.join(root, 'src/projects/shop/runtime/shopd.js'),
      nodePath.join(root, 'src/projects/blog/runtime/link.js'),
    );
    await expect(resolveRuntimeModule('blogd', { deployId: 'dd-blog', root })).rejects.toThrow(/leaves/);
  });

  it('checks the runtime contract: createApp, and a service with start', async () => {
    runtime('src/projects/shop/runtime/shopd.js', 'export default { start() {} };\n');
    await expect(loadRuntimeModule('shopd', { deployId: 'dd-shop', root })).rejects.toThrow('has no createApp');
    runtime('src/projects/blog/runtime/blogd.js', 'export default { createApp() {}, service: {} };\n');
    await expect(loadRuntimeModule('blogd', { deployId: 'dd-blog', root })).rejects.toThrow('its service has no start');
    fs.removeSync(nodePath.join(root, 'src/projects/blog/runtime/blogd.js'));
    await expect(loadRuntimeModule('blogd', { deployId: 'dd-blog', root })).rejects.toThrow(/blogd\.js does not exist/);
  });
});
