import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import {
  BUILD_RESOURCES,
  PLATFORM_RUNTIMES,
  buildResourcesOf,
  catalogCapabilityProblems,
  catalogDeclarationProblems,
  commandLineOperation,
  commandOperation,
  loadDeployCatalog,
  loadProductCatalogs,
  loadProductHook,
  platformRuntimeOf,
} from '@underpostnet/runtime/catalog';

describe('the resources of an image build', () => {
  it('takes what the catalog declares over the defaults, in bytes and milliseconds', () => {
    const GiB = 1024 ** 3;
    expect(buildResourcesOf()).toEqual({ memoryBytes: 4 * GiB, cpus: 2, diskBytes: 10 * GiB, timeoutMs: 90 * 60000 });
    expect(buildResourcesOf({ memory: '5g', disk: '512m', cpus: 1 })).toEqual({
      memoryBytes: 5 * GiB,
      cpus: 1,
      diskBytes: 512 * 1024 ** 2,
      timeoutMs: BUILD_RESOURCES.timeoutMinutes * 60000,
    });
  });
});

describe('the runtime of a deploy', () => {
  let root;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'underpost-catalog-'));
    fs.outputFileSync(
      path.join(root, PLATFORM_RUNTIMES.express.catalog),
      "export default { runtime: 'express', entryPoints: ['src/runtime/express/server.js'], image: { name: '<deploy-id>' }, artifacts: { files: { node: { version: '24' } } } };\n",
    );
    fs.outputFileSync(
      path.join(root, PLATFORM_RUNTIMES['core-job'].catalog),
      "export default { runtime: 'core-job', deployList: 'private/dd.cron', entryPoints: ['job.js'], jobs: { backup: {} } };\n",
    );
    fs.outputFileSync(path.join(root, 'private/dd.cron'), 'dd-cron\n');
    fs.outputFileSync(
      path.join(root, 'src/projects/shop/catalog-shop.js'),
      "export default { schemaVersion: 1, displayName: 'Shop', runtime: 'express', entryPoints: ['src/runtime/express/server.js'], image: { directory: 'src/projects/shop/image' } };\n",
    );
  });
  afterEach(() => fs.removeSync(root));

  it('is the platform runtime whose deploy list names it, else the Express runtime', async () => {
    expect(await platformRuntimeOf('dd-cron', root)).toBe('core-job');
    expect(await platformRuntimeOf('dd-other', root)).toBe('express');
    fs.outputFileSync(path.join(root, 'private/dd.cron'), 'dd-a, dd-cron');
    expect(await platformRuntimeOf('dd-cron', root)).toBe('core-job');
    fs.removeSync(path.join(root, 'private/dd.cron'));
    expect(await platformRuntimeOf('dd-cron', root)).toBe('express');
  });

  it('loads the catalog of that runtime, and a product catalog over the image of its platform runtime', async () => {
    const cron = await loadDeployCatalog('dd-cron', { root });
    expect(cron).toMatchObject({ runtime: 'core-job', entryPoints: ['job.js'], jobs: { backup: {} } });
    expect(cron.packageDependencies).toEqual({});
    expect(await loadDeployCatalog('dd-other', { root })).toMatchObject({
      runtime: 'express',
      image: { name: '<deploy-id>' },
      jobs: {},
    });
    expect((await loadDeployCatalog('dd-shop', { root })).image).toEqual({
      name: '<deploy-id>',
      directory: 'src/projects/shop/image',
    });
  });

  it('gives a product each pinned download of its platform runtime that the product does not pin itself', async () => {
    expect((await loadDeployCatalog('dd-shop', { root })).artifacts).toEqual({ files: { node: { version: '24' } } });
    fs.outputFileSync(
      path.join(root, 'src/projects/store/catalog-store.js'),
      "export default { schemaVersion: 1, displayName: 'Store', runtime: 'express', artifacts: { files: { node: { version: '22' }, extra: { version: '1' } }, plugins: [] } };\n",
    );
    expect((await loadDeployCatalog('dd-store', { root })).artifacts).toEqual({
      plugins: [],
      files: { node: { version: '22' }, extra: { version: '1' } },
    });
  });
});

describe('the capabilities of a product catalog', () => {
  let root;
  const product = (capabilities) =>
    fs.outputFileSync(
      path.join(root, 'src/projects/shop/catalog-shop.js'),
      `export default { schemaVersion: 1, displayName: 'Shop', runtime: 'express', capabilities: ${JSON.stringify(capabilities)} };\n`,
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

  it('takes a release group with a list of component names, and names each wrong one', () => {
    expect(catalogCapabilityProblems({ releaseGroup: { components: [] } })).toEqual([]);
    expect(catalogCapabilityProblems({ releaseGroup: { components: ['data', 'content'] } })).toEqual([]);
    expect(catalogCapabilityProblems({ releaseGroup: {} })).toEqual([
      'releaseGroup.components is not a list of component names',
    ]);
    expect(catalogCapabilityProblems({ releaseGroup: { components: ['Data'] } })).toEqual([
      'releaseGroup.components is not a list of component names',
    ]);
    expect(catalogCapabilityProblems({ releaseGroup: { components: ['data', 'data'] } })).toEqual([
      'releaseGroup.components declares data twice',
    ]);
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
    const staged = { strategy: 'project-hook', image: 'example/shop', dockerfile: 'Dockerfile', sources: [] };
    expect(
      catalogCapabilityProblems({
        build: { ...staged, endpoints: [{ host: 'registry.npmjs.org', category: 'npm-registry' }] },
      }),
    ).toEqual([]);
    for (const endpoints of [
      [{ host: 'registry.npmjs.org', category: 'git' }],
      [{ host: 'localhost', category: 'npm-registry' }],
      'x',
    ])
      expect(catalogCapabilityProblems({ build: { ...staged, endpoints } })).toEqual([
        'build.endpoints is not a list of { host, category } with a category of oci-registry, npm-registry, go-proxy, go-checksum, rpm-repository, tool-archive',
      ]);
    expect(catalogCapabilityProblems({ build: { ...staged, client: 'image' } })).toEqual([]);
    expect(catalogCapabilityProblems({ build: { ...staged, client: 'bundle' } })).toEqual([
      'build.client is not "image"',
    ]);
    expect(
      catalogCapabilityProblems({ build: { ...staged, resources: { engine: { memory: '5g', cpus: 1.5 } } } }),
    ).toEqual([]);
    expect(
      catalogCapabilityProblems({
        build: {
          ...staged,
          resources: { Engine: {}, server: { memory: '5G', disk: 10, cpus: 0, timeoutMinutes: 1.5, swap: '1g' } },
        },
      }),
    ).toEqual([
      'build.resources.Engine is not a component name',
      'build.resources.server.swap is not one of memory, cpus, disk, timeoutMinutes',
      'build.resources.server.memory is not a size such as 512m or 5g',
      'build.resources.server.disk is not a size such as 512m or 5g',
      'build.resources.server.cpus is not a positive number',
      'build.resources.server.timeoutMinutes is not a positive integer',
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
        },
      }),
    ).toEqual([]);
    expect(
      catalogCapabilityProblems({
        rollout: {
          replicas: 0,
          timeoutResponse: 'slow',
          cronJobs: 'dd-cron',
          image: 'example/shop:v1',
        },
      }),
    ).toEqual([
      'rollout.image is not a key of the rollout profile',
      'rollout.baselineReplicas is not a positive integer',
      'rollout.replicas is not a positive integer',
      'rollout.timeoutResponse is not a duration such as 10000ms',
      'rollout.cronJobs is not "none"',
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

  it('checks that each product command names one operation id', () => {
    expect(
      catalogCapabilityProblems({ commands: { 'a b': 'db.read', 'a b --apply': 'db.change', 'run x:y': 'p.q' } }),
    ).toEqual([]);
    expect(catalogCapabilityProblems({ commands: [] })).toEqual(['commands is not an object']);
    expect(
      catalogCapabilityProblems({ commands: { 'A b': 'db.read', 'a --b c d': 'db.read', 'a b': 'read' } }),
    ).toEqual([
      'commands "A b" is not a command',
      'commands "a --b c d" is not a command',
      'commands "a b" names no operation id',
    ]);
  });

  it('keeps each platform capability a product without a runtime does not replace', async () => {
    const build = { strategy: 'framework-default', image: 'example/base', dockerfile: 'Dockerfile', sources: [] };
    const rollout = { baselineReplicas: 1 };
    fs.outputFileSync(
      path.join(root, PLATFORM_RUNTIMES.express.catalog),
      `export default { runtime: 'express', capabilities: ${JSON.stringify({ build, rollout, ipfs: { replicas: 1 } })} };\n`,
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
      "export default { schemaVersion: 1, displayName: 'Store', runtime: 'express', capabilities: { datastores: ['mariadb'] } };\n",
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

describe('the operation of a product command', () => {
  const commands = {
    'content release build': 'db.change',
    'content release status': 'db.read',
    'release publish --dry-run': 'repository.fetch',
    'release publish --channel private': 'repository.push-private',
    'release publish --channel public': 'repository.push-public-source',
    'saga sync': 'db.read',
    'saga sync --apply': 'db.change',
  };

  it('takes the declaration whose words begin the command, arguments aside', () => {
    expect(commandOperation(commands, ['content', 'release', 'build', 'v1'])).toBe('db.change');
    expect(commandOperation(commands, ['content', 'release', 'status'])).toBe('db.read');
    expect(commandOperation(commands, ['content', 'release'])).toBe('');
    expect(commandOperation(commands, ['content', 'baseline', 'capture'])).toBe('');
  });

  it('takes the declaration of the options the command holds, an option value only when it matches', () => {
    expect(commandOperation(commands, ['saga', 'sync'])).toBe('db.read');
    expect(commandOperation(commands, ['saga', 'sync'], { apply: true })).toBe('db.change');
    expect(commandOperation(commands, ['saga', 'sync'], { apply: false })).toBe('db.read');
    expect(commandOperation(commands, ['release', 'publish'], { channel: 'private' })).toBe('repository.push-private');
    expect(commandOperation(commands, ['release', 'publish'], { channel: 'public' })).toBe(
      'repository.push-public-source',
    );
    expect(commandOperation(commands, ['release', 'publish'], { channel: 'other' })).toBe('');
    expect(commandOperation(commands, ['release', 'publish'], { channel: 'private', dryRun: true })).toBe(
      'repository.fetch',
    );
  });

  it('reads a command line: the words before the first option, then its options with their values', () => {
    expect(commandLineOperation(commands, ['saga', 'sync', 'x1', '--apply'])).toEqual({
      command: ['saga', 'sync'],
      operation: 'db.change',
    });
    expect(commandLineOperation(commands, ['release', 'publish', '--channel=public'])).toEqual({
      command: ['release', 'publish'],
      operation: 'repository.push-public-source',
    });
    expect(commandLineOperation(commands, ['release', 'publish', '--channel', 'other'])).toEqual({
      command: ['release', 'publish'],
      operation: '',
    });
    // An option before a command word ends the command: the line names no declaration.
    expect(commandLineOperation(commands, ['content', '--dev', 'release', 'build'])).toEqual({
      command: [],
      operation: '',
    });
  });
});
