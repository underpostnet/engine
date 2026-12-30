import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import {
  PLATFORM_RUNTIME_CATALOGS,
  catalogCapabilityProblems,
  catalogDeclarationProblems,
  loadDeployCatalog,
  loadProductCatalogs,
  loadProductHook,
  platformRuntimeOf,
} from '@underpostnet/runtime/catalog';

describe('the runtime of a deploy', () => {
  let root;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'underpost-catalog-'));
    fs.outputFileSync(
      path.join(root, PLATFORM_RUNTIME_CATALOGS.nodejs),
      "export default { runtime: 'nodejs', entryPoints: ['src/runtime/express/server.js'], image: { name: '<deploy-id>' } };\n",
    );
    fs.outputFileSync(
      path.join(root, PLATFORM_RUNTIME_CATALOGS['core-job']),
      "export default { runtime: 'core-job', deployList: 'private/dd.cron', entryPoints: ['job.js'], jobs: { backup: {} } };\n",
    );
    fs.outputFileSync(path.join(root, 'private/dd.cron'), 'dd-cron\n');
    fs.outputFileSync(
      path.join(root, 'src/projects/shop/catalog-shop.js'),
      "export default { schemaVersion: 1, displayName: 'Shop', runtime: 'nodejs', entryPoints: ['src/runtime/express/server.js'], image: { directory: 'src/projects/shop/image' } };\n",
    );
  });
  afterEach(() => fs.removeSync(root));

  it('is the platform runtime whose deploy list names it, else the Express runtime', async () => {
    expect(await platformRuntimeOf('dd-cron', root)).toBe('core-job');
    expect(await platformRuntimeOf('dd-other', root)).toBe('nodejs');
    fs.outputFileSync(path.join(root, 'private/dd.cron'), 'dd-a, dd-cron');
    expect(await platformRuntimeOf('dd-cron', root)).toBe('core-job');
    fs.removeSync(path.join(root, 'private/dd.cron'));
    expect(await platformRuntimeOf('dd-cron', root)).toBe('nodejs');
  });

  it('loads the catalog of that runtime, and a product catalog over the image of its platform runtime', async () => {
    const cron = await loadDeployCatalog('dd-cron', { root });
    expect(cron).toMatchObject({ runtime: 'core-job', entryPoints: ['job.js'], jobs: { backup: {} } });
    expect(cron.packageDependencies).toEqual({});
    expect(await loadDeployCatalog('dd-other', { root })).toMatchObject({
      runtime: 'nodejs',
      image: { name: '<deploy-id>' },
      jobs: {},
    });
    expect((await loadDeployCatalog('dd-shop', { root })).image).toEqual({
      name: '<deploy-id>',
      directory: 'src/projects/shop/image',
    });
  });
});

describe('the capabilities of a product catalog', () => {
  let root;
  const product = (capabilities) =>
    fs.outputFileSync(
      path.join(root, 'src/projects/shop/catalog-shop.js'),
      `export default { schemaVersion: 1, displayName: 'Shop', runtime: 'nodejs', capabilities: ${JSON.stringify(capabilities)} };\n`,
    );
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'underpost-capabilities-'));
  });
  afterEach(() => fs.removeSync(root));

  it('loads the capabilities any product declares, and none for a deploy without a catalog', async () => {
    const capabilities = {
      ipfs: { replicas: 2 },
      images: [{ instance: 'api', environment: 'development', name: 'example/shop-api-dev' }],
      release: { versionFiles: [{ file: 'src/projects/shop/readme.md', patterns: ['socket-badge'], optional: true }] },
      database: { keys: ['DB_NAME_SHOP'] },
    };
    product(capabilities);
    expect((await loadDeployCatalog('dd-shop', { root })).capabilities).toEqual(capabilities);
    expect((await loadDeployCatalog('dd-other', { root })).capabilities).toEqual({});
    expect((await loadProductCatalogs(root)).map(({ deployId }) => deployId)).toEqual(['dd-shop']);
  });

  it('names each unknown capability and each value of the wrong shape', () => {
    expect(catalogCapabilityProblems({ signer: {} })).toEqual(['unknown capability signer']);
    expect(catalogCapabilityProblems([])).toEqual(['capabilities is not an object']);
    expect(catalogCapabilityProblems({ ipfs: { replicas: 0 } })).toEqual(['ipfs.replicas is not a positive integer']);
    expect(catalogCapabilityProblems({ environment: { keys: ['SHOP_API_KEY'] } })).toEqual([]);
    expect(
      catalogCapabilityProblems({
        build: {
          strategy: 'project-hook',
          image: 'example/shop',
          dockerfile: 'src/runtime/shop/Dockerfile.staged',
          sources: ['shop-data'],
        },
      }),
    ).toEqual([]);
    expect(catalogCapabilityProblems({ build: { image: 'Shop', dockerfile: '/abs', sources: ['a/b'] } })).toEqual([
      'build.strategy is not one of framework-default, project-hook, prebuilt',
      'build.image is not an image name',
      'build.dockerfile is not a relative path',
      'build.sources is not a list of repository names',
    ]);
    const digest = `sha256:${'a'.repeat(64)}`;
    expect(catalogCapabilityProblems({ build: { strategy: 'prebuilt', image: 'example/shop', digest } })).toEqual([]);
    expect(catalogCapabilityProblems({ build: { strategy: 'prebuilt', image: 'example/shop', digest: 'v1' } })).toEqual(
      ['build.digest is not sha256:<64 hex>'],
    );
    expect(
      catalogCapabilityProblems({
        rollout: {
          baselineReplicas: 1,
          replicas: 2,
          timeoutResponse: '10000ms',
          cronJobs: 'none',
          sourceRuntimeImage: 'example/shop:v1.2.0',
        },
      }),
    ).toEqual([]);
    expect(
      catalogCapabilityProblems({
        rollout: {
          replicas: 0,
          timeoutResponse: 'slow',
          cronJobs: 'dd-cron',
          sourceRuntimeImage: 'example/shop',
          image: 'example/shop:v1',
        },
      }),
    ).toEqual([
      'rollout.image is not a key of the rollout profile',
      'rollout.baselineReplicas is not a positive integer',
      'rollout.replicas is not a positive integer',
      'rollout.timeoutResponse is not a duration such as 10000ms',
      'rollout.cronJobs is not "none"',
      'rollout.sourceRuntimeImage is not an image reference <name>:<tag>',
    ]);
    expect(
      catalogCapabilityProblems({ environment: { keys: ['SHOP_API_KEY'], instances: { 'shop-worker': ['PORT'] } } }),
    ).toEqual([]);
    expect(
      catalogCapabilityProblems({ environment: { keys: ['SHOP_API_KEY'], instances: { Worker: [], web: ['a'] } } }),
    ).toEqual([
      'environment.instances Worker is not a runtime name',
      'environment.instances.Worker is not a list',
      'environment.instances.web a is not an environment key',
    ]);
    expect(catalogCapabilityProblems({ environment: { keys: ['shop-key', 'SHOP_API_KEY', 'SHOP_API_KEY'] } })).toEqual([
      'environment.keys shop-key is not an environment key',
      'environment.keys declares SHOP_API_KEY twice',
    ]);
    expect(
      catalogCapabilityProblems({
        images: [
          { instance: 'api', environment: 'staging', name: 'Example/API' },
          { instance: 'web', environment: 'test', name: 'example/web' },
          { instance: 'web', environment: 'test', name: 'example/web-2' },
        ],
      }),
    ).toEqual([
      'images[0].environment is not one of development,test,production',
      'images[0].name is not an image name',
      'images declares web test twice',
    ]);
    expect(
      catalogCapabilityProblems({
        release: {
          versionFiles: [
            { file: '../outside.md', patterns: ['socket-badge'] },
            { file: '/etc/hosts', patterns: [] },
            { file: 'a.md', patterns: ['compose-tag'], optional: 'yes' },
            { file: 'a.md', patterns: ['compose-tag'] },
          ],
        },
      }),
    ).toEqual([
      'release.versionFiles[0].file is not a relative path',
      'release.versionFiles[1].file is not a relative path',
      'release.versionFiles[1].patterns is not a list of pattern names',
      'release.versionFiles[2].optional is not a boolean',
      'release.versionFiles declares a.md twice',
    ]);
    expect(catalogCapabilityProblems({ database: { keys: ['DB_NAME_A', 'JWT_SECRET', 'DB_NAME_A'] } })).toEqual([
      'database.keys JWT_SECRET is not a DB_NAME_ key',
      'database.keys declares DB_NAME_A twice',
    ]);
  });

  it('checks the datastores a product asks the cluster for, and the CD workflow it owns', () => {
    expect(catalogCapabilityProblems({ datastores: ['mariadb'] })).toEqual([]);
    expect(catalogCapabilityProblems({ datastores: ['mariadb', 'mariadb'] })).toEqual([
      'datastores declares mariadb twice',
    ]);
    expect(catalogCapabilityProblems({ datastores: ['postgres'] })).toEqual(['datastores is not a list of mariadb']);
    expect(catalogCapabilityProblems({ cdWorkflow: '.github/workflows/engine-shop.cd.yml' })).toEqual([]);
    for (const cdWorkflow of ['engine-shop.cd.yml', '.github/workflows/../x.cd.yml', '.github/workflows/a.ci.yml'])
      expect(catalogCapabilityProblems({ cdWorkflow }), cdWorkflow).toEqual([
        'cdWorkflow is not a path .github/workflows/<conf>.cd.yml',
      ]);
  });

  it('keeps each platform capability a product without a runtime does not replace', async () => {
    const build = { strategy: 'framework-default', image: 'example/base', dockerfile: 'Dockerfile', sources: [] };
    const rollout = { baselineReplicas: 1 };
    fs.outputFileSync(
      path.join(root, PLATFORM_RUNTIME_CATALOGS.nodejs),
      `export default { runtime: 'nodejs', capabilities: ${JSON.stringify({ build, rollout, ipfs: { replicas: 1 } })} };\n`,
    );
    fs.outputFileSync(
      path.join(root, 'src/projects/shop/catalog-shop.js'),
      "export default { schemaVersion: 1, displayName: 'Shop', capabilities: { datastores: ['mariadb'] } };\n",
    );
    expect((await loadDeployCatalog('dd-shop', { root })).capabilities).toEqual({
      build,
      rollout,
      ipfs: { replicas: 1 },
      datastores: ['mariadb'],
    });
    // A product that names its runtime takes the framework build and rollout profile, and no other platform capability.
    fs.outputFileSync(
      path.join(root, 'src/projects/store/catalog-store.js'),
      "export default { schemaVersion: 1, displayName: 'Store', runtime: 'nodejs', capabilities: { datastores: ['mariadb'] } };\n",
    );
    expect((await loadDeployCatalog('dd-store', { root })).capabilities).toEqual({
      build,
      rollout,
      datastores: ['mariadb'],
    });
    // A product build replaces the framework build; a deploy with no catalog takes the framework capabilities.
    const own = { strategy: 'project-hook', image: 'example/depot', dockerfile: 'Dockerfile.depot', sources: [] };
    fs.outputFileSync(
      path.join(root, 'src/projects/depot/catalog-depot.js'),
      `export default { schemaVersion: 1, displayName: 'Depot', runtime: 'depot', capabilities: ${JSON.stringify({ build: own })} };\n`,
    );
    expect((await loadDeployCatalog('dd-depot', { root })).capabilities).toEqual({ build: own, rollout });
    expect((await loadDeployCatalog('dd-new', { root })).capabilities).toEqual({
      build,
      rollout,
      ipfs: { replicas: 1 },
    });
  });

  it('stops the loader of a catalog with an invalid capability', async () => {
    product({ ipfs: { replicas: -1 }, shell: 'rm -rf /' });
    await expect(loadDeployCatalog('dd-shop', { root })).rejects.toMatchObject({
      code: 'ERR_UNDERPOST_CATALOG',
      message: '[catalog] dd-shop: unknown capability shell; ipfs.replicas is not a positive integer',
    });
    await expect(loadProductCatalogs(root)).rejects.toMatchObject({ code: 'ERR_UNDERPOST_CATALOG' });
  });

  it('refuses a declaration of another format version, with no display name or with a credential', async () => {
    expect(catalogDeclarationProblems({ schemaVersion: 1, displayName: 'Forum' })).toEqual([]);
    expect(catalogDeclarationProblems({ schemaVersion: 2, displayName: 'Forum' })).toEqual([
      'schemaVersion is 2, not 1',
    ]);
    expect(catalogDeclarationProblems({ displayName: ' ' })).toEqual([
      'schemaVersion is missing, not 1',
      'displayName is empty',
    ]);
    expect(
      catalogDeclarationProblems({
        schemaVersion: 1,
        displayName: 'Forum',
        packageScripts: { pull: 'git clone https://ghp_abcdefghijklmnopqrstuvwxyz0123456789@github.com/a/b' },
      }),
    ).toEqual(['a value holds a credential']);
    fs.outputFileSync(
      path.join(root, 'src/projects/forum/catalog-forum.js'),
      "export default { schemaVersion: 3, displayName: 'Forum' };\n",
    );
    product({});
    await expect(loadProductCatalogs(root)).rejects.toMatchObject({
      code: 'ERR_UNDERPOST_CATALOG',
      message: '[catalog] dd-forum: schemaVersion is 3, not 1',
    });
    expect((await loadDeployCatalog('dd-shop', { root })).displayName).toBe('Shop');
  });
});

describe('the hooks of a product', () => {
  let root;
  const write = (file, body) => fs.outputFileSync(path.join(root, file), body);
  const catalog = (suffix, hooks) =>
    write(
      `src/projects/${suffix}/catalog-${suffix}.js`,
      `export default { schemaVersion: 1, displayName: '${suffix}', capabilities: ${JSON.stringify(hooks ? { hooks } : {})} };\n`,
    );
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'underpost-hooks-')));
  });
  afterEach(() => fs.removeSync(root));

  it('loads the export each hook names from the module the catalog declares, and null without one', async () => {
    catalog('shop', { composeStacks: 'stack.js', instanceEnv: 'env/instance.js' });
    write('src/projects/shop/stack.js', 'export const composeStacks = { shop: () => ({}) };\n');
    write('src/projects/shop/env/instance.js', 'export const buildInstanceEnv = ({ env }) => env;\n');
    catalog('forum');
    expect(Object.keys(await loadProductHook('dd-shop', 'composeStacks', { root }))).toEqual(['shop']);
    expect(await loadProductHook('dd-shop', 'instanceEnv', { root })).toBeTypeOf('function');
    expect(await loadProductHook('dd-shop', 'ssrData', { root })).toBe(null);
    expect(await loadProductHook('dd-forum', 'instanceEnv', { root })).toBe(null);
    expect(await loadProductHook('dd-none', 'instanceEnv', { root })).toBe(null);
    await expect(loadProductHook('dd-shop', 'deploy', { root })).rejects.toThrow('unknown product hook deploy');
  });

  it('refuses a missing module, a symbolic link, an export of the wrong type and a path out of the product', async () => {
    catalog('shop', { composeStacks: 'stack.js', instanceEnv: 'missing.js', ssrData: 'data.js' });
    write('src/projects/shop/stack.js', 'export const composeStacks = () => ({});\n');
    write('src/projects/forum/data.js', 'export const ssrData = () => ({});\n');
    fs.symlinkSync(path.join(root, 'src/projects/forum/data.js'), path.join(root, 'src/projects/shop/data.js'));
    const refusal = (hook, problem) =>
      expect(loadProductHook('dd-shop', hook, { root })).rejects.toMatchObject({
        code: 'ERR_UNDERPOST_HOOK',
        message: expect.stringContaining(problem),
      });
    await refusal('composeStacks', 'stack.js does not export composeStacks as object');
    await refusal('instanceEnv', 'missing.js is missing');
    await refusal('ssrData', 'data.js is a symbolic link');
    expect(
      catalogCapabilityProblems({ hooks: { deploy: 'a.js', ssrData: '../forum/data.js', instanceEnv: 'a.json' } }),
    ).toEqual([
      'unknown hook deploy',
      'hooks.ssrData is not a relative .js file',
      'hooks.instanceEnv is not a relative .js file',
    ]);
  });
});
