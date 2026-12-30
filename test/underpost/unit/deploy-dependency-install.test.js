// The command, not its effect: running npm here would rewrite this checkout.
const commands = [];
vi.mock('../../../packages/underpost-cli/src/server/runtime/process.js', async (importOriginal) => ({
  ...(await importOriginal()),
  shellExec: (command) => commands.push(command),
}));

const CATALOGS = {
  'dd-product': { packageDependencies: { pngjs: '^7.0.0', sharp: '^0.35.5' } },
  'dd-other': { packageDependencies: { sharp: '^0.35.5', passport: '^0.7.0' } },
  'dd-plain': { packageDependencies: {} },
};
vi.mock('@underpostnet/runtime/catalog', async (importOriginal) => ({
  ...(await importOriginal()),
  loadDeployCatalog: async (deployId) => CATALOGS[deployId],
}));

const { installCatalogDependencies, installDeployDependencies } =
  await import('../../../packages/underpost-cli/src/server/build/package.js');
const { default: UnderpostPackage } = await import('../../../packages/underpost-cli/src/cli/package.js');

describe('catalog dependency install', () => {
  beforeEach(() => {
    commands.length = 0;
  });

  it('installs each pin with the dev dependencies and saves none to the manifest', async () => {
    const catalog = { packageDependencies: { 'maxrects-packer': '^2.7.3', sharp: '^0.35.5' } };
    expect(await installDeployDependencies('dd-product', catalog)).to.deep.equal([
      'maxrects-packer@^2.7.3',
      'sharp@^0.35.5',
    ]);
    expect(commands).to.deep.equal(["npm install --no-save --include=dev 'maxrects-packer@^2.7.3' 'sharp@^0.35.5'"]);
  });

  it('installs the pins of several catalogs in one run, and refuses one package at two versions', () => {
    const catalogs = Object.entries(CATALOGS).map(([deployId, catalog]) => ({ ...catalog, deployId }));
    expect(installCatalogDependencies(catalogs)).to.deep.equal(['pngjs@^7.0.0', 'sharp@^0.35.5', 'passport@^0.7.0']);
    expect(commands).to.deep.equal([
      "npm install --no-save --include=dev 'pngjs@^7.0.0' 'sharp@^0.35.5' 'passport@^0.7.0'",
    ]);
    const conflict = [...catalogs, { deployId: 'dd-late', packageDependencies: { sharp: '^0.34.0' } }];
    expect(() => installCatalogDependencies(conflict)).to.throw(
      'sharp is pinned at ^0.35.5 by dd-product and at ^0.34.0 by dd-late',
    );
    expect(commands).to.have.length(1);
  });

  it('installs the pins of the named deploys, and refuses a command that names none', async () => {
    expect((await UnderpostPackage.API.callback('dd-plain,dd-other', { install: true })).installed).to.deep.equal([
      'sharp@^0.35.5',
      'passport@^0.7.0',
    ]);
    for (const none of ['', undefined, ' , '])
      await expect(UnderpostPackage.API.callback(none, { install: true })).rejects.toThrow(
        '--install needs the deploy id whose pins it installs: package <deploy-id> --install',
      );
    expect(commands).to.have.length(1);
  });

  it('runs no install for a catalog without pins', async () => {
    expect(await installDeployDependencies('dd-product', { packageDependencies: {} })).to.deep.equal([]);
    expect(commands).to.be.empty;
  });
});
