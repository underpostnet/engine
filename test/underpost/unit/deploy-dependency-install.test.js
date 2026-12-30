import { expect } from 'chai';
import fs from 'fs-extra';

// The command, not its effect: running npm here would rewrite this checkout.
const commands = [];
vi.mock('../../../packages/underpost-cli/src/server/runtime/process.js', async (importOriginal) => ({
  ...(await importOriginal()),
  shellExec: (command) => commands.push(command),
}));

const { installDeployDependencies } = await import('../../../packages/underpost-cli/src/server/build/package.js');

describe('catalog dependency install', () => {
  beforeEach(() => {
    commands.length = 0;
  });

  it('writes each pin to the manifest as the catalog declares it, then installs with the dev dependencies', async () => {
    // npm refuses an `overrides` entry that differs from the direct dependency spec.
    const catalog = { packageDependencies: { 'maxrects-packer': '^2.7.3', sharp: '^0.35.5' } };
    expect(await installDeployDependencies('dd-product', catalog)).to.deep.equal([
      'maxrects-packer@^2.7.3',
      'sharp@^0.35.5',
    ]);
    const dependencies = { ...fs.readJsonSync('./package.json').dependencies, ...catalog.packageDependencies };
    expect(commands).to.deep.equal([
      `npm pkg set --json 'dependencies=${JSON.stringify(dependencies)}'`,
      'npm install --include=dev',
    ]);
  });

  it('runs no install for a catalog without pins', async () => {
    expect(await installDeployDependencies('dd-product', { packageDependencies: {} })).to.deep.equal([]);
    expect(commands).to.be.empty;
  });
});
