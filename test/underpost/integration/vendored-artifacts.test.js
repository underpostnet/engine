import crypto from 'node:crypto';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import { afterEach, beforeEach, describe, it } from 'vitest';
import { expect } from 'chai';
import {
  productImageContextFactory,
  vendoredArtifactsFactory,
} from '../../../packages/underpost-cli/src/server/build/package.js';

const NAME = '@fixture/a';
const TARBALL = 'vendor/fixture-a-1.0.0.tgz';
const PLAN = {
  deployId: 'dd-fixture',
  schemaVersion: 1,
  complete: true,
  runtimeDependencies: { [NAME]: '^1.0.0' },
  image: { directory: 'image', dockerfile: 'image/Dockerfile' },
  modules: [],
  runtimeFiles: [],
  clientTrees: [],
  artifacts: {},
  counts: {},
  sources: {},
};

const integrityOf = (file) => `sha512-${crypto.createHash('sha512').update(fs.readFileSync(file)).digest('base64')}`;

/** A workspace with one package and an image that vendors it; `entry` is the lockfile entry of the package. */
const workspaceFactory = (root) => {
  fs.outputJsonSync(nodePath.join(root, 'package.json'), {
    name: 'fixture',
    private: true,
    workspaces: ['packages/a'],
  });
  fs.outputJsonSync(nodePath.join(root, 'packages/a/package.json'), {
    name: NAME,
    version: '1.0.0',
    files: ['index.js'],
  });
  fs.outputFileSync(nodePath.join(root, 'packages/a/index.js'), 'export const a = 1;\n');
  fs.outputFileSync(nodePath.join(root, 'image/Dockerfile'), 'FROM scratch\n');
  const dependencies = { [NAME]: `file:${TARBALL}` };
  fs.outputJsonSync(nodePath.join(root, 'image/package.json'), { name: 'image', dependencies });
  return (entry) =>
    fs.outputJsonSync(nodePath.join(root, 'image/package-lock.json'), {
      lockfileVersion: 3,
      packages: { '': { dependencies }, ...(entry ? { [`node_modules/${NAME}`]: entry } : {}) },
    });
};

describe('vendored workspace tarballs', () => {
  let scratch;
  let root;
  let writeLock;
  let packed;
  const verify = (out) =>
    vendoredArtifactsFactory({
      plan: PLAN,
      root,
      packageJson: fs.readJsonSync(nodePath.join(root, 'package.json')),
      out: nodePath.join(scratch, out),
      lock: fs.readJsonSync(nodePath.join(root, 'image/package-lock.json')),
    });

  beforeEach(() => {
    scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-vendored-'));
    root = nodePath.join(scratch, 'workspace');
    writeLock = workspaceFactory(root);
    writeLock({ version: '1.0.0', resolved: `file:${TARBALL}`, integrity: 'sha512-pending' });
    const [first] = verify('first');
    packed = first.observed;
    writeLock({ version: '1.0.0', resolved: `file:${TARBALL}`, integrity: packed });
  });
  afterEach(() => fs.removeSync(scratch));

  it('reports a tarball whose bytes match the lockfile as current, with the same output on every run', () => {
    const [artifact] = verify('a');
    expect(artifact).to.deep.equal({
      name: NAME,
      version: '1.0.0',
      tarball: TARBALL,
      expected: packed,
      observed: integrityOf(nodePath.join(scratch, 'a', TARBALL)),
      source: { directory: 'packages/a', commit: null, dirty: null },
      status: 'current',
    });
    expect(verify('b')).to.deep.equal([artifact]);
  });

  it('reports other bytes of the same name and version as stale, and the image context refuses them', () => {
    fs.outputFileSync(nodePath.join(root, 'packages/a/index.js'), 'export const a = 2;\n');
    const [artifact] = verify('changed');
    expect(artifact).to.include({ status: 'stale', expected: packed });
    expect(artifact.observed).to.not.equal(packed);
    expect(() =>
      productImageContextFactory({ plan: PLAN, out: nodePath.join(scratch, 'context'), source: {}, root }),
    ).to.throw(`the vendored ${NAME} is stale against its lockfile: run --lock`);
  });

  it('reports another locked version as stale, no entry as missing and no sha512 integrity as unverified', () => {
    writeLock({ version: '0.9.0', resolved: `file:${TARBALL}`, integrity: packed });
    expect(verify('version')[0].status).to.equal('stale');
    writeLock(null);
    expect(verify('missing')[0]).to.include({ status: 'missing', expected: null });
    writeLock({ version: '1.0.0', resolved: `file:${TARBALL}`, integrity: 'sha1-AAAA' });
    expect(verify('sha1')[0].status).to.equal('unverified');
  });

  it('writes the image context of a current tarball', () => {
    const out = nodePath.join(scratch, 'context');
    productImageContextFactory({ plan: PLAN, out, source: {}, root });
    expect(integrityOf(nodePath.join(out, TARBALL))).to.equal(packed);
    const manifest = fs.readJsonSync(nodePath.join(out, 'image-manifest.json'));
    expect(manifest.files.map(({ path }) => path)).to.include(TARBALL);
  });
});
