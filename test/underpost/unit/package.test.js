import { expect } from 'chai';
import fs from 'fs-extra';
import shell from 'shelljs';
import { program } from '../../../packages/underpost-cli/src/cli/index.js';
import { STAGED_CLI_PACKAGE } from '../../../packages/underpost-runtime/src/release.js';
import {
  deployDependencySpecsFactory,
  packageRepositoryFactory,
  renamePackage,
  setPackageRepository,
  buildDeployPackageJson,
  buildProductPackageJson,
  deployPackageNameFactory,
  deployPackagePathFactory,
  lockDeployManifest,
  productDevDependenciesFactory,
  productPackageOptionsFactory,
  publishedProductPackageJson,
  stagePackageArchive,
  syncDeployPackages,
} from '../../../packages/underpost-cli/src/server/build/package.js';
import path from 'node:path';
import os from 'node:os';
import { loadDeployCatalog } from '@underpostnet/runtime/catalog';

// Through the resolver, never a static import: the base template ships no product module, and a
// checkout that carries none has to load the suite rather than fail to import it.
const cyberiaCatalog = await loadDeployCatalog('dd-cyberia');

describe('generated product package dependencies', () => {
  it('keeps the engine toolchain for checkout tests without duplicating runtime dependencies', () => {
    expect(
      productDevDependenciesFactory({
        engineDependencies: {
          'runtime-shared': '1.0.0',
          vitest: '4.1.11',
        },
        engineDevDependencies: {
          'engine-dev-only': '2.0.0',
        },
        productDependencies: {
          'runtime-shared': '3.0.0',
          nodemailer: '^10.0.0',
        },
        productDevDependencies: {
          'product-dev-only': '4.0.0',
        },
      }),
    ).to.deep.equal({
      vitest: '4.1.11',
      'engine-dev-only': '2.0.0',
      'product-dev-only': '4.0.0',
    });
  });

  it('accepts manifests without optional dependency groups', () => {
    expect(productDevDependenciesFactory()).to.deep.equal({});
  });

  it('builds a product manifest declaratively without mutating the template', () => {
    const basePackageJson = {
      name: 'pwa-microservices-template',
      description: 'Base template',
      repository: { url: 'https://github.com/underpostnet/pwa-microservices-template.git' },
      bin: { underpost: 'bin/index.js' },
      dependencies: { express: '5.2.1' },
      scripts: { test: 'node bin test' },
    };

    const result = buildProductPackageJson({
      basePackageJson,
      sourcePackageJson: {
        dependencies: { express: '5.2.1', vitest: '4.1.11' },
      },
      catalog: { description: 'Cyberia CLI', keywords: ['cyberia'] },
      confName: 'dd-cyberia',
      customDependencies: { nodemailer: '^10.0.0' },
      customScripts: { build: 'node bin client' },
      customBin: { cyberia: 'bin/index.js' },
    });

    expect(result).to.deep.include({
      name: 'cyberia',
      description: 'Cyberia CLI',
      keywords: ['cyberia'],
      bin: { cyberia: 'bin/index.js' },
      dependencies: { nodemailer: '^10.0.0' },
      devDependencies: { express: '5.2.1', vitest: '4.1.11' },
      scripts: { test: 'node bin test', build: 'node bin client' },
    });
    expect(result.repository.url).to.equal('https://github.com/underpostnet/engine-cyberia.git');
    expect(basePackageJson).to.deep.equal({
      name: 'pwa-microservices-template',
      description: 'Base template',
      repository: { url: 'https://github.com/underpostnet/pwa-microservices-template.git' },
      bin: { underpost: 'bin/index.js' },
      dependencies: { express: '5.2.1' },
      scripts: { test: 'node bin test' },
    });
  });

  it('preserves the base runtime manifest when no product overrides are declared', () => {
    const result = buildProductPackageJson({
      basePackageJson: {
        name: 'template',
        dependencies: { express: '5.2.1' },
        devDependencies: { vitest: '4.1.11' },
        scripts: { test: 'vitest' },
      },
      confName: 'dd-core',
    });

    expect(result).to.deep.include({
      name: 'core',
      dependencies: { express: '5.2.1' },
      devDependencies: { vitest: '4.1.11' },
      scripts: { test: 'vitest' },
    });
  });
});

describe('package archive staging', () => {
  let fixturePath;

  afterEach(() => {
    vi.restoreAllMocks();
    if (fixturePath) fs.removeSync(fixturePath);
  });

  it('packs in isolation and replaces the stable build-context archive', () => {
    fixturePath = fs.mkdtempSync('/tmp/engine-package-stage-');
    const packagePath = `${fixturePath}/source package`;
    const outputPath = `${fixturePath}/build context`;
    fs.outputJsonSync(`${packagePath}/package.json`, { name: 'example-package', version: '1.2.3' });
    fs.outputFileSync(`${outputPath}/${STAGED_CLI_PACKAGE}`, 'old');

    let temporaryPath;
    const exec = vi.spyOn(shell, 'exec').mockImplementation((command) => {
      temporaryPath = command.match(/--pack-destination '([^']+)'/)?.[1];
      fs.outputFileSync(`${temporaryPath}/example-package-1.2.3.tgz`, 'new');
      return { code: 0, stdout: '', stderr: '' };
    });

    const stagedPath = stagePackageArchive({
      stagedFileName: STAGED_CLI_PACKAGE,
      outputPath,
      packagePath,
    });

    expect(stagedPath).to.equal(`${outputPath}/${STAGED_CLI_PACKAGE}`);
    expect(fs.readFileSync(stagedPath, 'utf8')).to.equal('new');
    expect(fs.existsSync(temporaryPath)).to.equal(false);
    expect(exec.mock.calls[0][0]).to.include("--ignore-scripts --pack-destination '");
    expect(exec.mock.calls[0][0]).to.include(`'${packagePath}'`);
    expect(exec.mock.calls[0][1]).to.deep.equal({ silent: true });
  });

  it('rejects staged names that can escape the output directory', () => {
    expect(() => stagePackageArchive({ stagedFileName: '../package.tgz' })).to.throw(
      'stagePackageArchive requires a file name without a directory',
    );
  });
});

describe('generated deploy package manifests', () => {
  const enginePackageJson = {
    name: 'underpost-engine',
    type: 'module',
    version: '3.3.0',
    description: 'engine',
    keywords: ['engine'],
    bin: { underpost: 'bin/index.js' },
    scripts: { start: 'node src/server', fix: 'npm audit fix --force', test: 'node bin test' },
    dependencies: { express: '5.2.1' },
    overrides: { ws: '^8.20.2' },
  };

  it('gives a deploy without a catalog the engine manifest under its own identity', () => {
    // The default is the whole point: a new deploy id declares nothing and still gets a
    // manifest the checkout can install and the CLI can run from.
    const manifest = buildDeployPackageJson({ deployId: 'dd-new', enginePackageJson });

    expect(manifest.name).to.equal('new');
    expect(manifest.scripts.start).to.equal('node --max-old-space-size=8192 src/runtime/express/server.js dd-new');
    expect(manifest.scripts.fix).to.equal('npm audit fix --force');
    expect(manifest.dependencies).to.deep.equal({ express: '5.2.1' });
    expect(manifest.overrides).to.deep.equal({ ws: '^8.20.2' });
    // The engine's command stays linkable: this manifest is installed over the checkout.
    expect(manifest.bin).to.deep.equal({ underpost: 'bin/index.js' });
  });

  it('adds exactly what the catalog declares, and nothing else', () => {
    const manifest = buildDeployPackageJson({
      deployId: 'dd-cyberia',
      enginePackageJson,
      catalog: {
        packageName: 'cyberia',
        description: 'Cyberia CLI',
        keywords: ['cyberia'],
        packageBin: { cyberia: 'bin/index.js' },
        packageDependencies: { ethers: '~6.16.0' },
        packageScripts: { 'docker:up': 'node bin docker-compose --up' },
      },
    });

    expect(manifest.name).to.equal('cyberia');
    expect(manifest.description).to.equal('Cyberia CLI');
    expect(manifest.keywords).to.deep.equal(['cyberia']);
    expect(manifest.dependencies).to.deep.equal({ express: '5.2.1', ethers: '~6.16.0' });
    expect(manifest.scripts['docker:up']).to.equal('node bin docker-compose --up');
    expect(manifest.bin).to.deep.equal({ underpost: 'bin/index.js' });
  });

  it.skipIf(!Object.keys(cyberiaCatalog.packageBin).length)(
    'publishes the product identity only when asked for it',
    () => {
      expect(
        buildDeployPackageJson({
          deployId: 'dd-cyberia',
          enginePackageJson,
          catalog: cyberiaCatalog,
          productIdentity: true,
        }).bin,
      ).to.deep.equal({ cyberia: 'bin/index.js' });
    },
  );

  it('builds the catalog-exact manifest of a product runtime: its own dependencies and entry point', () => {
    const manifest = buildDeployPackageJson({
      deployId: 'dd-shop',
      enginePackageJson,
      catalog: { runtime: 'shop', entryPoints: ['src/projects/shop/runtime/server.js'] },
      dependencies: { winston: '^3.19.0' },
    });
    expect(manifest.dependencies).to.deep.equal({ winston: '^3.19.0' });
    expect(manifest.scripts.start).to.equal('node src/projects/shop/runtime/server.js');
    // Without the exact dependencies the generator keeps the engine start.
    expect(
      buildDeployPackageJson({ deployId: 'dd-shop', enginePackageJson, catalog: { runtime: 'shop' } }).scripts.start,
    ).to.equal('node --max-old-space-size=8192 src/runtime/express/server.js dd-shop');
  });

  it('keeps a start script the deploy already declared', () => {
    // dd-cron starts a cron applier, not the engine server; regenerating must not overwrite it.
    const manifest = buildDeployPackageJson({
      deployId: 'dd-cron',
      enginePackageJson,
      currentPackageJson: { scripts: { start: 'kubectl apply -f ./manifests/cronjobs' } },
    });
    expect(manifest.scripts.start).to.equal('kubectl apply -f ./manifests/cronjobs');
  });

  it('refuses to guess what it was not given', () => {
    expect(() => buildDeployPackageJson({ enginePackageJson })).to.throw('deployId');
    expect(() => buildDeployPackageJson({ deployId: 'dd-new' })).to.throw('enginePackageJson');
  });

  it('names each deploy manifest one way, wherever it is generated', () => {
    expect(deployPackageNameFactory('dd-core')).to.equal('core');
    expect(deployPackageNameFactory('dd-cyberia', { packageName: 'cyberia' })).to.equal('cyberia');
    expect(deployPackagePathFactory('dd-core')).to.equal('./engine-private/conf/dd-core/package.json');
  });

  it('writes one manifest per deploy id in the configuration tree', async () => {
    const confRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'underpost-conf-'));
    try {
      fs.outputJsonSync(`${confRoot}/dd-one/package.json`, { name: 'engine', scripts: { start: 'custom' } });
      fs.outputJsonSync(`${confRoot}/dd-two/conf.server.json`, {});

      const synced = await syncDeployPackages({ confRoot, enginePackageJson });

      // Only deploy ids that carry a manifest: a conf directory without one is not a package.
      expect(synced.map(({ deployId }) => deployId)).to.deep.equal(['dd-one']);
      const written = fs.readJsonSync(`${confRoot}/dd-one/package.json`);
      expect(written.name).to.equal('one');
      expect(written.scripts.start).to.equal('custom');
      expect(written.dependencies).to.deep.equal({ express: '5.2.1' });
    } finally {
      fs.removeSync(confRoot);
    }
  });
});

describe('product manifest overrides read the catalog', () => {
  it('carries the engine runtime dependencies alongside the catalog pins', () => {
    // Regression: the product depended on the published `underpost` package instead, which
    // installed a second engine whose nested `nodemailer` `src/` could not resolve, while the
    // hoistable copy survived only as a dev entry a production install omits.
    const options = productPackageOptionsFactory({
      catalog: {
        packageDependencies: { ethers: '~6.16.0' },
        packageBin: { cyberia: 'bin/index.js' },
        packageScripts: { 'docker:up': 'node bin docker-compose --up' },
      },
      engineDependencies: { express: '^5.2.1', nodemailer: '^10.0.0' },
    });

    expect(options).to.deep.equal({
      customDependencies: { express: '^5.2.1', nodemailer: '^10.0.0', ethers: '~6.16.0' },
      customScripts: { 'docker:up': 'node bin docker-compose --up' },
      customBin: { cyberia: 'bin/index.js' },
    });
    expect(options.customDependencies).to.not.have.property('underpost');
  });

  it('lets a catalog pin override the engine version of the same dependency', () => {
    expect(
      productPackageOptionsFactory({
        catalog: { packageDependencies: { sharp: '^0.35.3' } },
        engineDependencies: { sharp: '^0.34.0' },
      }).customDependencies,
    ).to.deep.equal({ sharp: '^0.35.3' });
  });

  it('leaves the base template manifest alone for a catalog that declares no package', () => {
    expect(productPackageOptionsFactory({ catalog: {}, engineDependencies: { express: '^5.2.1' } })).to.deep.equal({});
  });
});

describe('the manifest a product publishes to npm', () => {
  it('trades the engine runtime set for the published CLI and the catalog pins', () => {
    const published = publishedProductPackageJson({
      packageJson: {
        name: 'cyberia',
        version: '3.3.73',
        dependencies: { express: '^5.2.1', nodemailer: '^10.0.0', sharp: '^0.35.3' },
        devDependencies: { vitest: '5.0.0' },
      },
      catalog: { packageDependencies: { sharp: '^0.35.3', ethers: '~6.16.0' } },
    });

    expect(published.dependencies).to.deep.equal({ underpost: '^3.3.73', sharp: '^0.35.3', ethers: '~6.16.0' });
    expect(published.devDependencies).to.deep.equal({
      express: '^5.2.1',
      nodemailer: '^10.0.0',
      vitest: '5.0.0',
    });
    expect(published.name).to.equal('cyberia');
  });

  it('pins the engine CLI at the version it is given, tag stripped', () => {
    expect(
      publishedProductPackageJson({ packageJson: { version: '3.3.73' }, underpostVersion: 'v4.0.0' }).dependencies,
    ).to.deep.equal({ underpost: '^4.0.0' });
  });

  it('lets a GitHub Packages publish pin the engine under its scoped package name', () => {
    expect(
      publishedProductPackageJson({
        packageJson: { version: '3.3.73' },
        underpostPackageName: '@underpost/underpost',
      }).dependencies,
    ).to.deep.equal({ '@underpost/underpost': '^3.3.73' });
  });

  it('refuses a manifest it cannot pin the engine CLI from', () => {
    expect(() => publishedProductPackageJson()).to.throw('packageJson');
    expect(() => publishedProductPackageJson({ packageJson: { name: 'cyberia' } })).to.throw('version');
  });

  it('leaves the repository manifest as the checkout installs from', () => {
    const packageJson = { version: '1.0.0', dependencies: { express: '^5.2.1' } };
    publishedProductPackageJson({ packageJson });

    expect(packageJson).to.deep.equal({ version: '1.0.0', dependencies: { express: '^5.2.1' } });
  });
});

describe('the package command is the one entry point to these manifests', () => {
  const packageCommand = () => program.commands.find((command) => command.name() === 'package');

  it('acts on a deploy id, not on a product it names', () => {
    // Regression: the same two operations lived as `deploy cyberia` and `deploy
    // update-dependencies`, one of them naming a single product in a build script.
    const command = packageCommand();
    expect(command, 'underpost package').to.exist;
    expect(command.options.map(({ long }) => long)).to.have.members([
      '--sync',
      '--install',
      '--rename',
      '--set-repo',
      '--dry-run',
      '--dependency-inventory',
      '--plan',
      '--lock',
      '--image-context',
      '--boundary',
      '--edges',
      '--export',
      '--out',
      '--lock-package',
      '--application-template',
      '--template-version',
      '--stage-cli',
      '--write-manifest',
      '--lockfile',
      '--runtime-map',
      '--switch-plan',
      '--json',
    ]);
    expect(command.registeredArguments.map((argument) => argument.name())).to.deep.equal(['deploy-id']);
  });

  it('locks a deploy manifest against the workspace packages and the lockfile of the checkout', () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'underpost-lock-deploy-'));
    try {
      const root = path.join(scratch, 'engine');
      fs.outputJsonSync(path.join(root, 'package-lock.json'), { lockfileVersion: 3, packages: { '': {} } });
      fs.outputJsonSync(path.join(root, 'packages/runtime/package.json'), { name: '@x/runtime', version: '1.0.0' });
      const manifestPath = path.join(scratch, 'deployment/conf/dd-x/package.json');
      fs.outputJsonSync(manifestPath, { name: 'x', workspaces: ['packages/runtime'] });
      const seen = [];
      const run = (command, args, { cwd }) => {
        seen.push([command, args, cwd]);
        expect(fs.readJsonSync(path.join(cwd, 'package.json')).name).to.equal('x');
        expect(fs.readJsonSync(path.join(cwd, 'packages/runtime/package.json')).name).to.equal('@x/runtime');
        const seeded = fs.readJsonSync(path.join(cwd, 'package-lock.json'));
        fs.outputJsonSync(path.join(cwd, 'package-lock.json'), { ...seeded, name: 'x' });
      };
      const { lockfile, sha256 } = lockDeployManifest({ manifestPath, root, run });
      expect(lockfile).to.equal(path.join(path.dirname(manifestPath), 'package-lock.json'));
      expect(fs.readJsonSync(lockfile)).to.deep.equal({ lockfileVersion: 3, packages: { '': {} }, name: 'x' });
      expect(sha256).to.match(/^[0-9a-f]{64}$/);
      expect(seen).to.have.lengthOf(1);
      expect(seen[0][1]).to.include.members(['--package-lock-only', '--ignore-scripts']);
      expect(fs.existsSync(seen[0][2])).to.equal(false);
      fs.outputJsonSync(manifestPath, { name: 'x', workspaces: ['packages/absent'] });
      expect(() => lockDeployManifest({ manifestPath, root, run })).to.throw(/packages\/absent has no package.json/);
    } finally {
      fs.removeSync(scratch);
    }
  });

  it('pins its installs from the catalog it generates manifests from', () => {
    expect(
      deployDependencySpecsFactory({ packageDependencies: { ethers: '~6.16.0', sharp: '^0.35.3' } }),
    ).to.deep.equal(['ethers@~6.16.0', 'sharp@^0.35.3']);
    expect(deployDependencySpecsFactory()).to.deep.equal([]);
  });

  it('regenerates only the deploy ids it was given', async () => {
    const confRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'underpost-conf-'));
    try {
      for (const deployId of ['dd-one', 'dd-two'])
        fs.outputJsonSync(`${confRoot}/${deployId}/package.json`, { name: 'engine' });

      const synced = await syncDeployPackages({
        deployIds: ['dd-two'],
        confRoot,
        enginePackageJson: { name: 'underpost-engine', dependencies: {}, scripts: {} },
      });

      expect(synced.map(({ deployId }) => deployId)).to.deep.equal(['dd-two']);
      expect(fs.readJsonSync(`${confRoot}/dd-one/package.json`).name).to.equal('engine');
      expect(fs.readJsonSync(`${confRoot}/dd-two/package.json`).name).to.equal('two');
    } finally {
      fs.removeSync(confRoot);
    }
  });
});

describe('package identity is written in one place', () => {
  const checkout = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'underpost-package-identity-'));
    fs.outputJsonSync(path.join(root, 'package.json'), { name: 'engine', version: '1.0.0' });
    return root;
  };

  it('renames the manifest and the lockfile together', () => {
    // npm refuses an install where the two disagree, so they are one operation.
    const root = checkout();
    try {
      fs.outputJsonSync(path.join(root, 'package-lock.json'), {
        name: 'engine',
        packages: { '': { name: 'engine', version: '1.0.0' } },
      });

      const { files } = renamePackage({
        name: '@underpostnet/underpost',
        packagePath: path.join(root, 'package.json'),
        lockPath: path.join(root, 'package-lock.json'),
      });

      expect(files).to.have.lengthOf(2);
      expect(fs.readJsonSync(path.join(root, 'package.json')).name).to.equal('@underpostnet/underpost');
      const lock = fs.readJsonSync(path.join(root, 'package-lock.json'));
      expect(lock.name).to.equal('@underpostnet/underpost');
      expect(lock.packages[''].name).to.equal('@underpostnet/underpost');
    } finally {
      fs.removeSync(root);
    }
  });

  it('renames a checkout that has no lockfile', () => {
    const root = checkout();
    try {
      const { files } = renamePackage({
        name: 'cyberia',
        packagePath: path.join(root, 'package.json'),
        lockPath: path.join(root, 'package-lock.json'),
      });
      expect(files).to.deep.equal([path.join(root, 'package.json')]);
      expect(fs.readJsonSync(path.join(root, 'package.json')).name).to.equal('cyberia');
    } finally {
      fs.removeSync(root);
    }
  });

  it('points a package at a repository, in the one form npm publishes', () => {
    const root = checkout();
    try {
      expect(packageRepositoryFactory('underpostnet/engine')).to.deep.equal({
        type: 'git',
        url: 'git+https://github.com/underpostnet/engine.git',
      });
      setPackageRepository({ slug: 'underpostnet/engine-ghpkg', packagePath: path.join(root, 'package.json') });
      expect(fs.readJsonSync(path.join(root, 'package.json')).repository.url).to.equal(
        'git+https://github.com/underpostnet/engine-ghpkg.git',
      );
    } finally {
      fs.removeSync(root);
    }
  });

  it('refuses to write an identity it was not given', () => {
    expect(() => renamePackage({})).to.throw('name');
    expect(() => setPackageRepository({})).to.throw('slug');
  });
});
