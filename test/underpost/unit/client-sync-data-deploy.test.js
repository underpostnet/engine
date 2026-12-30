import { expect } from 'chai';
import { vi } from 'vitest';
import { authorizeTestProcess } from '../support/authorized-process.js';

authorizeTestProcess();

vi.mock('../../../packages/underpost-cli/src/server/runtime/conf.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getDataDeploy: vi.fn(async () => [{ deployId: 'dd-shop' }]),
}));

// The command wiring only: the authorization of the route has its own tests.
vi.mock('../../../packages/underpost-cli/src/cli/auth.js', async (importOriginal) => ({
  ...(await importOriginal()),
  authorizeProcess: vi.fn(() => ({ decisions: [], actor: null })),
}));

const { program } = await import('../../../packages/underpost-cli/src/cli/index.js');
const { default: Underpost } = await import('../../../packages/underpost-cli/src/index.js');
const { getDataDeploy } = await import('../../../packages/underpost-cli/src/server/runtime/conf.js');

describe('client sync-data-deploy', () => {
  afterEach(() => vi.clearAllMocks());

  it('rebuilds the single replicas and syncs the ports in one call', async () => {
    expect(await Underpost.client.syncDataDeploy()).to.deep.equal([{ deployId: 'dd-shop' }]);
    expect(getDataDeploy).toHaveBeenCalledTimes(1);
    expect(getDataDeploy).toHaveBeenCalledWith({ buildSingleReplica: true });
  });

  it('is a subcommand of client and leaves the client build arguments unchanged', async () => {
    const client = program.commands.find((command) => command.name() === 'client');
    expect(client.registeredArguments.map((argument) => argument.name())).to.deep.equal([
      'deploy-id',
      'sub-conf',
      'host',
      'path',
    ]);
    expect(client.options.map((option) => option.long)).to.include('--sync-env-port');
    const sync = vi.spyOn(Underpost.client, 'syncDataDeploy').mockResolvedValue([]);
    await program.parseAsync(['client', 'sync-data-deploy'], { from: 'user' });
    expect(sync).toHaveBeenCalledTimes(1);
    sync.mockRestore();
  });
});
