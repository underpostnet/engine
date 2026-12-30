import { expect } from 'chai';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'fs-extra';
import nodePath from 'node:path';
import os from 'node:os';
import {
  TEMPLATE_RECORD,
  installApplication,
  packApplicationTemplate,
  unpackApplicationTemplate,
} from '../../../packages/underpost-cli/src/server/release/application-template.js';
import { importMetafileFactory } from '../../../packages/underpost-cli/src/server/build/package.js';

const ROOT = fs.realpathSync(nodePath.resolve(import.meta.dirname, '../../..'));
const CLI = nodePath.join(ROOT, 'packages/underpost-cli/bin/index.js');
/** The range of each platform package in the release set of this checkout. */
const RELEASE_RANGE = `^${fs.readJsonSync(nodePath.join(ROOT, 'package.json')).version}`;
const FORBIDDEN = /(^|\/)(\.env|engine-private|\.underpost|node_modules)|^(packages|bin)\/|^src\/(projects|grpc)\//;

// The application template of this workspace: a real pack, then unpacks of it in scratch directories.
describe('application template', () => {
  let scratch;
  let first;

  beforeAll(async () => {
    scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-application-template-'));
    first = await packApplicationTemplate({ root: ROOT, out: nodePath.join(scratch, 'a'), version: '1.0.0', env: {} });
  }, 120000);
  afterAll(() => fs.removeSync(scratch));

  it('packs the same bytes from the same files, with a manifest of each file', async () => {
    const second = await packApplicationTemplate({
      root: ROOT,
      out: nodePath.join(scratch, 'b'),
      version: '1.0.0',
      env: {},
    });
    expect(fs.readFileSync(second.archive).equals(fs.readFileSync(first.archive))).to.equal(true);
    expect(first.manifest.digest).to.equal(
      `sha256:${crypto.createHash('sha256').update(fs.readFileSync(first.archive)).digest('hex')}`,
    );
    expect(first.manifest).to.include({
      version: '1.0.0',
      projectSchema: 1,
      runtime: RELEASE_RANGE,
      builder: RELEASE_RANGE,
    });
    // With no package channel the template has no lockfile: it is no release.
    expect(first.manifest.lockfile).to.equal(null);
    const paths = first.manifest.files.map(({ path }) => path);
    expect(paths).to.include.members(['package.json', 'src/runtime/express/server.js', 'underpost.config.js']);
    expect(paths.filter((path) => FORBIDDEN.test(path))).to.deep.equal([]);
  }, 120000);

  it('writes a template into an empty directory and records where the project came from', async () => {
    const destination = nodePath.join(scratch, 'app');
    const { record } = await unpackApplicationTemplate({ archive: first.archive, destination });
    expect(record).to.deep.equal({
      projectSchema: 1,
      template: { name: 'underpost-application', version: '1.0.0', digest: first.manifest.digest },
      builder: RELEASE_RANGE,
      runtime: RELEASE_RANGE,
    });
    expect(fs.readJsonSync(nodePath.join(destination, TEMPLATE_RECORD))).to.deep.equal(record);
    expect(fs.existsSync(nodePath.join(destination, 'src/runtime/express/server.js'))).to.equal(true);
    // An application depends on the runtime and builds with the Builder: it never reaches Core.
    const manifest = fs.readJsonSync(nodePath.join(destination, 'package.json'));
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'])
      expect(Object.keys(manifest[field] ?? {}), field).to.not.include('underpost');
    expect(Object.keys(manifest.devDependencies)).to.include('@underpostnet/pwa-builder');
    expect(Object.keys(manifest.dependencies)).to.not.include('@underpostnet/pwa-builder');
    const coreImports = fs
      .globSync('**/*.js', { cwd: destination })
      .filter((file) =>
        /(?:from|import\()\s*'underpost(?:\/[^']*)?'/.test(fs.readFileSync(nodePath.join(destination, file), 'utf8')),
      );
    expect(coreImports).to.deep.equal([]);
  });

  it('declares each package its default client copies into a build', async () => {
    const { default: conf } = await import('../../../underpost.config.js');
    const copied = Object.values(conf.client).flatMap(({ dists = [] }) =>
      dists.map(({ folder }) => folder.match(/node_modules\/((?:@[^/]+\/)?[^/]+)/)[1]),
    );
    await unpackApplicationTemplate({ archive: first.archive, destination: nodePath.join(scratch, 'dists') });
    const { dependencies, devDependencies } = fs.readJsonSync(nodePath.join(scratch, 'dists/package.json'));
    expect(copied).to.not.have.lengthOf(0);
    expect({ ...dependencies, ...devDependencies }).to.include.keys(copied);
  }, 60000);

  it('holds each module its runtime imports', async () => {
    const root = nodePath.join(scratch, 'closed');
    await unpackApplicationTemplate({ archive: first.archive, destination: root });
    const { inputs } = await importMetafileFactory({
      root,
      entryPoints: ['src/runtime/express/**/*.js', 'src/ws/**/*.js'],
    });
    expect(Object.keys(inputs)).to.include('src/runtime/express/server.js');
  }, 60000);

  it('refuses a directory that is not empty, and an archive that is not the pinned one', async () => {
    const used = nodePath.join(scratch, 'used');
    fs.outputFileSync(nodePath.join(used, 'keep.txt'), 'keep');
    await expect(unpackApplicationTemplate({ archive: first.archive, destination: used })).rejects.toThrow(
      /is not empty/,
    );
    expect(fs.readFileSync(nodePath.join(used, 'keep.txt'), 'utf8')).to.equal('keep');
    await expect(
      unpackApplicationTemplate({
        archive: first.archive,
        destination: nodePath.join(scratch, 'other'),
        digest: `sha256:${'0'.repeat(64)}`,
      }),
    ).rejects.toThrow(/not the pinned/);
    const loose = nodePath.join(scratch, 'loose.tar.gz');
    fs.copySync(first.archive, loose);
    await expect(
      unpackApplicationTemplate({ archive: loose, destination: nodePath.join(scratch, 'x') }),
    ).rejects.toThrow(/no pinned digest/);
  });

  it('installs nothing without a lockfile, or with one that does not match the manifest', () => {
    const app = nodePath.join(scratch, 'install');
    fs.outputJsonSync(nodePath.join(app, 'package.json'), { name: 'app', dependencies: { dotenv: '^18.0.0' } });
    expect(() => installApplication({ root: app })).to.throw(/package-lock.json does not exist/);
    fs.outputJsonSync(nodePath.join(app, 'package-lock.json'), {
      lockfileVersion: 3,
      packages: { '': { dependencies: { dotenv: '^17.0.0' } } },
    });
    expect(() => installApplication({ root: app })).to.throw(/does not match package.json/);
    expect(fs.existsSync(nodePath.join(app, 'node_modules'))).to.equal(false);
  });

  it('runs underpost install in an application with no cluster configuration', () => {
    const app = nodePath.join(scratch, 'no-cluster');
    fs.outputJsonSync(nodePath.join(app, 'package.json'), { name: 'app', dependencies: {} });
    const { stdout, stderr } = spawnSync(process.execPath, [CLI, 'install'], { cwd: app, encoding: 'utf8' });
    expect(`${stdout}${stderr}`).to.include('package-lock.json does not exist');
    expect(`${stdout}${stderr}`).to.not.include('cluster configuration');
  }, 60000);
});
