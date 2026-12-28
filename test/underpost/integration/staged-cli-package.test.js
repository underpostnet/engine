import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import childProcess from 'node:child_process';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import { stageCliPackage } from '../../../packages/underpost-cli/src/server/build/package.js';

const manifestOf = (directory) =>
  fs.readJsonSync(new URL(`../../../packages/${directory}/package.json`, import.meta.url));

describe('the staged CLI package', () => {
  let root;
  let packed;

  beforeAll(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'staged-cli-'));
    const archive = stageCliPackage(root);
    expect(nodePath.basename(archive)).toBe('underpost-cli.tgz');
    const unpacked = childProcess.spawnSync('tar', ['-xzf', archive, '-C', root]);
    expect(unpacked.status).toBe(0);
    packed = nodePath.join(root, 'package');
  }, 120000);

  afterAll(() => fs.removeSync(root));

  it('bundles the runtime workspace, which no registry holds', () => {
    const manifest = fs.readJsonSync(nodePath.join(packed, 'package.json'));
    expect(manifest.bundleDependencies).toEqual(['@underpostnet/runtime']);
    const runtime = nodePath.join(packed, 'node_modules/@underpostnet/runtime');
    expect(fs.existsSync(nodePath.join(runtime, 'src/process.js'))).toBe(true);
    expect(fs.readJsonSync(nodePath.join(runtime, 'package.json')).version).toBe(
      manifestOf('underpost-runtime').version,
    );
  });

  it('declares the dependencies of the bundled runtime itself: npm installs none of a bundled package', () => {
    const { dependencies } = fs.readJsonSync(nodePath.join(packed, 'package.json'));
    expect(dependencies).toMatchObject(manifestOf('underpost-cli').dependencies);
    expect(Object.keys(dependencies)).toEqual(
      expect.arrayContaining(Object.keys(manifestOf('underpost-runtime').dependencies)),
    );
    const bundled = fs.readJsonSync(nodePath.join(packed, 'node_modules/@underpostnet/runtime/package.json'));
    expect(bundled).not.toHaveProperty('dependencies');
  });
});
