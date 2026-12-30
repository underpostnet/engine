import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import { describe, expect, it } from 'vitest';
import { clusterIpfsFactory, instanceImageFactory } from '../../../packages/underpost-cli/src/server/build/catalog.js';
import { VERSION_PATTERNS, productVersionTargets } from '../../../packages/underpost-cli/src/cli/release.js';
import {
  SCOPE_ENTITLEMENTS,
  databaseNameProblems,
  scopeCatalogKeys,
  scopeReceivesKey,
  scopeValuesFactory,
} from '../../../packages/underpost-cli/src/server/runtime/config-scope.js';

/** A product that is not Cyberia, with every capability Core reads. */
const SHOP = Object.freeze({
  deployId: 'dd-shop',
  templatePaths: ['/bin', '/src/projects/shop'],
  capabilities: {
    ipfs: { replicas: 2 },
    images: [{ instance: 'api', environment: 'development', name: 'example/shop-api-dev' }],
    release: { versionFiles: [{ file: 'bin/index.js', patterns: ['dev-image', 'compose-tag'] }] },
    database: { keys: ['DB_NAME_SHOP', 'DB_NAME_SHOP_CONTENT'] },
  },
});

const withVersionFiles = (versionFiles, catalog = SHOP) => ({
  ...catalog,
  capabilities: { ...catalog.capabilities, release: { versionFiles } },
});

describe('the product capabilities Core reads', () => {
  it('installs the IPFS node with the most replicas a deploy of the list declares, and none without one', () => {
    expect(clusterIpfsFactory([])).toBe(null);
    expect(clusterIpfsFactory([{ capabilities: {} }])).toBe(null);
    expect(clusterIpfsFactory([{ capabilities: {} }, SHOP, { capabilities: { ipfs: { replicas: 1 } } }])).toEqual({
      replicas: 2,
    });
  });

  it('starts the image a product declares for one instance in one environment, and the default otherwise', () => {
    const target = { environment: 'development', instanceId: 'api', version: 'v5.0.0' };
    expect(instanceImageFactory(SHOP, target)).toBe('example/shop-api-dev:v5.0.0');
    expect(instanceImageFactory(SHOP, { ...target, environment: 'production' })).toBe(undefined);
    expect(instanceImageFactory(SHOP, { ...target, instanceId: 'web' })).toBe(undefined);
    expect(instanceImageFactory({ capabilities: {} }, target)).toBe(undefined);
  });

  it('bumps the version files a product declares with the patterns of the platform', () => {
    expect(productVersionTargets([SHOP])).toEqual([
      {
        file: 'bin/index.js',
        patterns: [...VERSION_PATTERNS['dev-image'], ...VERSION_PATTERNS['compose-tag']],
        optional: false,
      },
    ]);
    expect(
      productVersionTargets([withVersionFiles([{ file: 'bin/none.js', patterns: ['compose-tag'], optional: true }])]),
    ).to.have.lengthOf(1);
  });

  it('refuses a version file outside its product, of two products, missing, or with an unknown pattern', () => {
    expect(() => productVersionTargets([withVersionFiles([{ file: 'README.md', patterns: ['compose-tag'] }])])).toThrow(
      '[release] dd-shop version file README.md: outside the paths of its product',
    );
    expect(() =>
      productVersionTargets([
        withVersionFiles([{ file: 'src/projects/shopping/readme.md', patterns: ['compose-tag'] }]),
      ]),
    ).toThrow('outside the paths of its product');
    expect(() => productVersionTargets([SHOP, { ...SHOP, deployId: 'dd-outlet' }])).toThrow(
      '[release] dd-outlet version file bin/index.js: declared twice',
    );
    expect(() =>
      productVersionTargets([withVersionFiles([{ file: 'bin/none.js', patterns: ['compose-tag'] }])]),
    ).toThrow('bin/none.js: does not exist');
    expect(() =>
      productVersionTargets([withVersionFiles([{ file: 'bin/index.js', patterns: ['any-version'] }])]),
    ).toThrow('unknown version pattern any-version');
    const privateConf = 'engine-private/conf/dd-shop/docker-compose.yml';
    expect(
      productVersionTargets([withVersionFiles([{ file: privateConf, patterns: ['compose-tag'], optional: true }])]),
    ).to.have.lengthOf(1);
  });

  it('projects the database names a product declares into its data release, and into no other scope', () => {
    const keys = scopeCatalogKeys('data-release', SHOP.capabilities);
    expect(keys).toEqual(['DB_NAME_SHOP', 'DB_NAME_SHOP_CONTENT']);
    expect(scopeCatalogKeys('cron', SHOP.capabilities)).toEqual([]);
    expect(scopeCatalogKeys('data-release', {})).toEqual([]);
    expect(SCOPE_ENTITLEMENTS['data-release'].filter((key) => key.startsWith('DB_NAME_'))).toEqual([]);
    expect(scopeReceivesKey('DB_NAME_SHOP', 'data-release')).toBe(false);
    expect(scopeReceivesKey('DB_NAME_SHOP', 'data-release', keys)).toBe(true);
    expect(scopeReceivesKey('DB_NAME_OTHER', 'data-release', keys)).toBe(false);
    expect(
      scopeValuesFactory({ DB_NAME_SHOP: 'shop', DB_NAME_OTHER: 'other', DB_HOST: 'h' }, 'data-release', keys),
    ).toEqual({ DB_NAME_SHOP: 'shop', DB_HOST: 'h' });
  });

  it('refuses a database name MongoDB refuses, an empty one, and two keys that name one database', () => {
    const keys = ['DB_NAME_SHOP', 'DB_NAME_SHOP_CONTENT'];
    expect(databaseNameProblems({ DB_NAME_SHOP: 'shop', DB_NAME_SHOP_CONTENT: 'shop-content' }, keys)).toEqual([]);
    expect(databaseNameProblems({ DB_NAME_SHOP: 'shop', DB_NAME_SHOP_CONTENT: 'shop' }, keys)).toEqual([
      'DB_NAME_SHOP_CONTENT and DB_NAME_SHOP name one database',
    ]);
    expect(databaseNameProblems({ DB_NAME_SHOP: 'shop.v1', DB_NAME_SHOP_CONTENT: 'x'.repeat(64) }, keys)).toEqual([
      'DB_NAME_SHOP is not a MongoDB database name',
      'DB_NAME_SHOP_CONTENT is not a MongoDB database name',
    ]);
    expect(databaseNameProblems({}, ['DB_NAME_SHOP'])).toEqual(['DB_NAME_SHOP names no database']);
  });

  it('refuses a version file that leaves its product by its name or through a symbolic link, for any product', () => {
    const root = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'version-files-')));
    const outside = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'version-outside-')));
    try {
      fs.outputFileSync(nodePath.join(root, 'src/projects/forum/readme.md'), 'v1.0.0');
      fs.outputFileSync(nodePath.join(outside, 'secret.md'), 'v1.0.0');
      fs.symlinkSync(outside, nodePath.join(root, 'src/projects/forum/linked'));
      fs.symlinkSync(nodePath.join(outside, 'secret.md'), nodePath.join(root, 'src/projects/forum/link.md'));
      const forum = (file, optional = false) => ({
        deployId: 'dd-forum',
        templatePaths: ['/src/projects/forum'],
        capabilities: { release: { versionFiles: [{ file, patterns: ['socket-badge'], optional }] } },
      });
      const targets = (file, optional) => () => productVersionTargets([forum(file, optional)], { root });
      expect(targets('src/projects/forum/readme.md')()).to.have.lengthOf(1);
      expect(targets('src/projects/forum/absent.md', true)()).to.have.lengthOf(1);
      expect(targets('src/projects/forum/../../../etc/hosts')).toThrow(/is not a relative path/);
      expect(targets('/etc/hosts')).toThrow(/is not a relative path/);
      expect(targets('src/projects/forum/link.md')).toThrow(/is a symbolic link/);
      expect(targets('src/projects/forum/linked/secret.md')).toThrow(/resolves outside the paths of its product/);
      expect(targets('src/projects/forum/linked/new.md', true)).toThrow(/resolves outside the paths of its product/);
      expect(() =>
        productVersionTargets([SHOP, forum('src/projects/forum/readme.md')], { root: process.cwd() }),
      ).toThrow(/dd-forum version file src\/projects\/forum\/readme.md: does not exist/);
    } finally {
      fs.removeSync(root);
      fs.removeSync(outside);
    }
  });
});
