import { expect } from 'chai';
import { shellHarness } from '../../support/shell-harness.js';

// The command, not its effect: a real run would delete the replica volumes on this host.
const commands = [];
const respond = (command) => {
  if (command.startsWith('kind get nodes')) return 'kind-control-plane\nkind-worker';
  if (command.includes('docker inspect')) return 'yes';
  if (command.includes('get storageclass')) return 'kubernetes.io/no-provisioner';
  const claim = command.match(/get pvc mongodb-storage-mongodb-(\d+)/);
  if (claim) return `mongodb-pv-${claim[1]}`;
  const volume = command.match(/get pv mongodb-pv-(\d+)/);
  if (volume) return `/data/mongodb/v${volume[1]}`;
  return '';
};
vi.mock('../../../packages/underpost-cli/src/server/runtime/process.js', async (importOriginal) => ({
  ...(await importOriginal()),
  makeHostDirectory: (target) => commands.push(`makeHostDirectory ${target}`),
  removeHostPath: (target) => commands.push(`removeHostPath ${target}`),
  shellExec: (command, options = {}) => {
    commands.push(command);
    const stdout = respond(command);
    return options.stdout ? stdout : { code: 0, stdout, stderr: '' };
  },
}));

const { MongoBootstrap } = await import('../../../packages/underpost-cli/src/server/storage/mongo-bootstrap.js');
const { default: Underpost } = await import('../../../packages/underpost-cli/src/index.js');

const WIPE = /delete pvc|delete pv |removeHostPath \/data\/mongodb|-mindepth 1 -delete/;

const restore = (options) =>
  MongoBootstrap.initReplicaSet({
    namespace: 'default',
    clusterType: 'kind',
    underpostRoot: './packages/underpost-cli',
    ...options,
  });

describe('MongoDB replica restore', () => {
  let harness;
  beforeEach(() => {
    commands.length = 0;
    // The modules this mock does not reach run through the shell harness: no command meets a real cluster.
    harness = shellHarness([
      {
        match: /kubectl get pv 'mongodb-pv-\d'/,
        get stdout() {
          const ordinal = /mongodb-pv-(\d)/.exec(harness.calls.at(-1))[1];
          return `default/mongodb-storage-mongodb-${ordinal}/uid-${ordinal}`;
        },
      },
    ]);
    vi.spyOn(Underpost.kubectl, 'waitForPodsReady').mockResolvedValue([]);
    vi.spyOn(Underpost.secret, 'provide').mockReturnValue({ source: 'sops', namespace: 'default', secrets: [] });
    vi.spyOn(Underpost.secret, 'liveData').mockReturnValue({ data: { username: 'root', password: 'pw' } });
  });

  afterEach(() => {
    harness.restore();
    vi.restoreAllMocks();
  });

  it('keeps claims, volumes and member data on a Kind restore', async () => {
    await restore({ reset: false });
    // A module reaches the mocked process boundary or the shell harness by its import order: both are the commands.
    const all = [...commands, ...harness.calls];
    expect(commands.filter((command) => WIPE.test(command))).to.deep.equal([]);
    expect(all).to.include("kubectl kustomize './packages/underpost-cli/manifests/mongodb'");
    expect(all.some((call) => call.startsWith("kubectl apply -n 'default' -f - <<'EOF'"))).to.equal(true);
    // The volume guard reads each replica volume, finds its own claim, and changes nothing.
    expect(all.filter((call) => call.startsWith("kubectl get pv 'mongodb-pv-"))).to.have.length(3);
    expect(all.some((call) => call.includes(' patch pv '))).to.equal(false);
    expect(commands.some((command) => command.includes('mongosh'))).to.equal(true);
  });

  it('wipes them only on an explicit reset', async () => {
    await restore({ reset: true });
    expect(commands).to.include('kubectl delete pvc mongodb-storage-mongodb-0 -n default --ignore-not-found');
    expect(commands).to.include.members(['makeHostDirectory /data/mongodb', 'removeHostPath /data/mongodb/v0']);
  });

  it('touches no volume and no image of this host for a cluster of VMs', async () => {
    const applied = vi.spyOn(Underpost.kubectl, 'applyScheduled');
    await restore({ provisioned: true, clusterType: 'k3s', replicaCount: 1 });
    const all = [...commands, ...harness.calls];
    expect(
      all.filter((call) => /HostDirectory|HostPath|kubectl (get|apply|delete) pv\b.*mongodb-pv-\d'/.test(call)),
    ).to.deep.equal([]);
    expect(applied.mock.calls[0][0].storageClass).to.equal('local-path');
    // The VM downloads the image inside this wait.
    expect(Underpost.kubectl.waitForPodsReady.mock.calls[0][0].readyTimeoutSeconds).to.equal(900);
    for (const refused of [{ reset: true }, { pullImage: true }])
      await expect(restore({ provisioned: true, clusterType: 'k3s', ...refused })).rejects.toThrow(
        'this host is no node of it',
      );
  });
});
