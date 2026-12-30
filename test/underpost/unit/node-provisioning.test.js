// The Node Provisioning Contract and the commissioning record: a spec derives from the documents that own each fact,
// a node it cannot install is refused, a stage completes only in order and with evidence, the storage policy of the
// workflow approves the install of the one selected disk, and the boot medium proves the install.

import { describe, expect, it } from 'vitest';
import {
  CLUSTER_TOPOLOGIES,
  provisioningSpecDigest,
  provisioningSpecOf,
  provisioningSpecProblems,
} from '../../../packages/underpost-cli/src/server/provisioning/node-provisioning-spec.js';
import {
  COMMISSIONING_STAGES,
  ENROLLMENT_STAGES,
  blockStage,
  commissioningReportOf,
  failStage,
  newCommissioningRecord,
  nextStage,
  passStage,
  recordIntact,
  recoveryStatus,
  skipStage,
  stageEvidence,
  stagesOf,
  withdrawStage,
} from '../../../packages/underpost-cli/src/server/provisioning/commissioning-record.js';
import {
  installedProblems,
  inventoryProblems,
  selectionProblems,
} from '../../../packages/underpost-cli/src/server/provisioning/commissioning-controller.js';
import {
  firstBootProblems,
  nfsStateProblems,
  runtimeProblems,
  tunnelProblems,
} from '../../../packages/underpost-cli/src/server/provisioning/commissioning-authority.js';
import {
  bootProofOf,
  commissioningPlanOf,
  commissioningPlanProblems,
} from '../../../packages/underpost-cli/src/server/provisioning/commissioning-plan.js';
import {
  STAGE2_HOOK,
  ipxeScriptOf,
  mkksisoArgv,
  staticKernelArgsOf,
} from '../../../packages/underpost-cli/src/server/provisioning/commissioning-medium.js';
import {
  joinEndpointProblems,
  joinVersionsOf,
} from '../../../packages/underpost-cli/src/server/provisioning/cluster-membership.js';
import { OPERATIONS } from '../../../packages/underpost-cli/src/server/auth/operation-registry.js';
import { decide } from '../../../packages/underpost-cli/src/server/auth/authorization.js';
import { nodeCapabilitiesOf } from '../../../packages/underpost-runtime/src/edge.js';
import { underpostASCII } from '../../../packages/underpost-runtime/src/logging.js';
import {
  assertPlanMachine,
  grantProblems,
  partyProblems,
  sourceSetOf,
} from '../../../packages/underpost-cli/src/cli/commissioning.js';
import {
  lastFleetSync,
  nextPeerAddressFactory,
  nodeIdentityFactory,
  peerConflictsFactory,
  recordFleetSync,
} from '../../../packages/underpost-cli/src/cli/wireguard.js';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';

import { EXECUTOR_ACTIONS } from '../../../packages/underpost-cli/src/server/auth/executor-actions.js';
import UnderpostKickStart, { kickstartEnvironmentProblems } from '../../../packages/underpost-cli/src/cli/kickstart.js';
import UnderpostSystemProvisionig from '../../../packages/underpost-cli/src/cli/system.js';

const { rocky } = UnderpostSystemProvisionig.API.factory;
import {
  AUTHORITY_KEY,
  COMMISSIONING_KEY,
  DEPLOYMENT,
  DISK,
  NETWORK,
  PROVISIONING,
  NFS_RELEASE,
  NFS_ROOT_IMAGE,
  NFS_ROOT_PROFILE,
  NFS_TARGET_POLICY,
  nfsRootBuildOf,
  nfsRootDocuments,
  provisioningDocuments as documents,
  policy,
} from '../support/provisioning-fixtures.js';
import {
  NFS_ROOT_PORTS,
  NODE_STATE,
  RUNTIME_IMAGE_BYTES,
  TFTP_PORTS,
  exportLineOf,
  firewallRulesOf,
  grubDispatcherOf,
  latestReleaseOf,
  machineIdOf,
  nfsRootCmdlineOf,
  nfsRootPathsOf,
  releaseIdOf,
  releaseProblems,
  rootfsManifestOf,
  rootfsManifestProblems,
  sharedExportsOf,
  stateConfigOf,
} from '../../../packages/underpost-cli/src/server/provisioning/nfs-root.js';
import { canonicalJson } from '../../../packages/underpost-cli/src/server/runtime/canonical-json.js';

const actor = { actor: 'authority' };

/** The runtime a worker node reports in its first-boot status. */
const RUNTIME = {
  architecture: 'x86_64',
  cpus: 4,
  memoryBytes: 8 * 1024 ** 3,
  swapBytes: 0,
  cgroup: 'cgroup2fs',
  rootFsType: 'xfs',
};

/** The same value with the keys of every object in reverse order. */
const reversed = (value) =>
  Array.isArray(value)
    ? value.map(reversed)
    : value && typeof value === 'object'
      ? Object.fromEntries(
          Object.entries(value)
            .reverse()
            .map(([key, item]) => [key, reversed(item)]),
        )
      : value;

describe('the node provisioning spec', () => {
  it('derives one valid spec from the owning documents, with a digest of each source', () => {
    const spec = provisioningSpecOf(documents());
    expect(provisioningSpecProblems(spec)).toEqual([]);
    expect(spec.identity.hostname).toBe(spec.identity.nodeId);
    expect(spec.network).toEqual({
      macAddress: '00:00:5e:00:53:01',
      subnet: '192.0.2.0/24',
      address: '192.0.2.50',
      prefix: 24,
      netmask: '255.255.255.0',
      gateway: '192.0.2.1',
      dnsServers: ['192.0.2.53'],
    });
    expect(spec.controller).toEqual({ nodeId: 'node-p' });
    expect(spec.workflow).toEqual({
      id: 'rocky9-amd64-iso-ram',
      status: 'verified',
      type: 'iso-ram',
      trustProfile: 'signed-ipxe',
    });
    expect(spec.system.ntp).toEqual([]);
    expect(spec.wireguard).toMatchObject({ address: '10.0.0.9', endpoint: '198.51.100.1:51820' });
    expect(spec.cluster).toEqual({
      environment: 'production',
      topology: 'baremetal-kubeadm',
      fingerprint: '16e54db1-0000-4000-8000-000000000001',
      group: 'workers',
      kubernetesNodeName: 'node-w',
      withoutCluster: false,
      operation: 'join-worker',
      controlPlane: 'node-c',
    });
    expect(Object.keys(spec.provenance).sort()).toEqual([
      'baseline',
      'cluster',
      'deployment',
      'node',
      'policy',
      'profile',
      'sources',
      'topology',
    ]);
    expect(spec.os).toMatchObject({
      release: '9.9',
      bootIso: {
        url: 'https://dl.rockylinux.org/pub/rocky/9.9/isos/x86_64/Rocky-9.9-x86_64-boot.iso',
        sha256: '2fda244142dcf746dcbfb476acd66f3ca757081edfa560f907c125142c47617c',
      },
      gpgKey: { fingerprint: '21CB256AE16FC54C6E652949702D426D350D275D' },
    });
    expect(spec.system).toMatchObject({ timezone: 'America/Santiago', keyboard: 'es', modules: ['nodejs:24'] });
  });

  it('gives one digest for one source snapshot, whatever the key order of its documents', () => {
    const digest = provisioningSpecDigest(provisioningSpecOf(documents()));
    expect(provisioningSpecDigest(provisioningSpecOf(reversed(documents())))).toBe(digest);
    const moved = documents({ groups: { control: ['node-c', 'node-x'], workers: ['node-w'] } });
    expect(provisioningSpecDigest(provisioningSpecOf(moved))).not.toBe(digest);
    const policyChange = documents({ deployment: { ...DEPLOYMENT, system: { timezone: 'UTC', keyboard: 'us' } } });
    expect(provisioningSpecDigest(provisioningSpecOf(policyChange))).not.toBe(digest);
  });

  it('refuses a hub, an http repository, a wrong group, an unbound root and two equal MACs', () => {
    const base = documents();
    const problems = (change) => provisioningSpecProblems(provisioningSpecOf(change)).join();
    expect(problems({ ...base, node: { ...base.node, role: 'hub' } })).toMatch(/role 'hub'/);
    const resolved = structuredClone(base.resolved);
    resolved.config.os.repositories.baseos = 'http://mirror/9.9/BaseOS/x86_64/os/';
    expect(problems({ ...base, resolved })).toMatch(/HTTPS baseos/);
    expect(problems({ ...base, groups: { control: ['node-w'] } })).toMatch(/node group 'workers'/);
    expect(problems({ ...base, policy: { ...policy, principals: [] } })).toMatch(/binds no root account/);
    expect(problems({ ...base, policy: { ...policy, principals: policy.principals.slice(0, 1) } })).toMatch(
      /binds no administrator on node-w: add one with auth users add .* --privilege break-glass/,
    );
    const twice = structuredClone(base.resolved);
    twice.config.machine.macAddresses = ['00:00:5e:00:53:01', '00:00:5e:00:53:01'];
    expect(problems({ ...base, resolved: twice })).toMatch(/one MAC address twice/);
  });

  it('refuses a hostname other than the node id, and a minor release the repositories do not name', () => {
    const spec = provisioningSpecOf(documents());
    expect(provisioningSpecProblems({ ...spec, identity: { ...spec.identity, hostname: 'other' } }).join()).toMatch(
      /is not the node id/,
    );
    expect(provisioningSpecProblems({ ...spec, os: { ...spec.os, release: '9.5' } }).join()).toMatch(/os\.release/);
  });

  it('derives the membership operation and its topology from the role and the control group', () => {
    const base = documents();
    const specOf = (change) => provisioningSpecOf({ ...base, ...change });
    const control = { ...base.node, role: 'control', kubernetesNodeName: 'node-w' };
    const lone = specOf({ node: control, groups: { control: ['node-w'] } });
    expect(lone.cluster).toMatchObject({ operation: 'bootstrap-control-plane', controlPlane: '' });
    expect(provisioningSpecProblems(lone).join()).toMatch(/first control plane of a cluster is an operator step/);
    expect(specOf({ node: control, groups: { control: ['node-c', 'node-w'] } }).cluster).toMatchObject({
      operation: 'join-control-plane',
      topology: 'baremetal-kubeadm',
      controlPlane: 'node-c',
    });
    const workstation = specOf({ node: { ...base.node, role: 'workstation' }, groups: {} });
    expect(workstation.cluster).toMatchObject({ operation: 'none', topology: '', fingerprint: '' });
    expect(provisioningSpecProblems(specOf({ groups: { workers: ['node-w'] } })).join()).toMatch(
      /join-worker needs another node/,
    );
    expect(provisioningSpecProblems(specOf({ clusterFingerprint: '' })).join()).toMatch(
      /names no cluster\.fingerprint/,
    );
  });

  it('needs the reserved management address, the LAN gateway and DNS, and a peer that names that address', () => {
    const problems = (change) => provisioningSpecProblems(provisioningSpecOf(documents(change))).join();
    const none = { ...PROVISIONING, network: {} };
    expect(problems({ provisioning: none })).toMatch(
      /names no management address in 192\.0\.2\.0\/24: run --maas-reconcile/,
    );
    const outside = { ...PROVISIONING, network: { managementAddress: '198.51.100.7' } };
    expect(problems({ provisioning: outside })).toMatch(/names no management address in 192\.0\.2\.0\/24/);
    const moved = { ...PROVISIONING, network: { managementAddress: '192.0.2.51' } };
    expect(problems({ provisioning: moved })).toMatch(
      /peer names managementHost 192\.0\.2\.50, not the management address/,
    );
    const base = documents({ provisioning: moved });
    const topology = structuredClone(base.topology);
    topology['198.51.100.1'].peers[0].managementHost = '';
    expect(provisioningSpecProblems(provisioningSpecOf({ ...base, topology }))).toEqual([]);
    const spec = provisioningSpecOf(documents());
    const gateway = { ...spec.network, gateway: '192.0.2.50' };
    expect(provisioningSpecProblems({ ...spec, network: gateway }).join()).toMatch(
      /gateway 192\.0\.2\.50 is not another/,
    );
    expect(provisioningSpecProblems({ ...spec, network: { ...spec.network, dnsServers: [] } }).join()).toMatch(
      /names no IPv4 DNS server/,
    );
  });

  it('makes the same spec from a node document read through the node reader', () => {
    const base = documents();
    const node = nodeIdentityFactory({ nodeName: base.nodeId, ...base.node });
    const spec = provisioningSpecOf({ ...base, node });
    expect(spec.controller).toEqual({ nodeId: 'node-p' });
    expect(spec.network).toMatchObject({ address: '192.0.2.50', gateway: '192.0.2.1' });
    expect(provisioningSpecProblems(spec)).toEqual([]);
    expect({ ...spec, provenance: null }).toEqual({ ...provisioningSpecOf(base), provenance: null });
  });

  it('takes the controller of the deployment, and leaves out the membership only on request', () => {
    const own = documents({ deployment: { ...DEPLOYMENT, maas: { ...DEPLOYMENT.maas, controller: 'node-w' } } });
    expect(provisioningSpecProblems(provisioningSpecOf(own)).join()).toMatch(
      /maas\.controller of conf\.baremetal\.json names no MAAS provisioning controller other than the node/,
    );
    const base = documents();
    const test = provisioningSpecOf({ ...base, withoutCluster: true });
    expect(provisioningSpecProblems(test)).toEqual([]);
    expect(test.cluster).toMatchObject({ operation: 'none', topology: '', withoutCluster: true, group: 'workers' });
    const workstation = { ...base.node, role: 'workstation' };
    expect(
      provisioningSpecProblems(
        provisioningSpecOf({ ...base, node: workstation, groups: {}, withoutCluster: true }),
      ).join(),
    ).toMatch(/has no membership to leave out/);
  });

  it('takes the storage policy of the profile and the disk approval of the node document', () => {
    const spec = provisioningSpecOf(documents());
    expect(spec.hardware).toEqual({ architecture: 'amd64', macAddresses: ['00:00:5e:00:53:01'] });
    expect(spec.storage).toEqual({
      policy: 'primary-internal-v1',
      action: 'wipe-and-install',
      autoSelect: true,
      onAmbiguous: 'fail',
      device: '',
      layout: 'gpt-xfs',
    });
    const named = provisioningSpecOf(
      documents({ provisioning: { ...PROVISIONING, disk: { ...PROVISIONING.disk, byId: DISK } } }),
    );
    expect(provisioningSpecProblems(named)).toEqual([]);
    expect(named.storage.device).toBe(DISK);
    expect(() => documents({ provisioning: { ...PROVISIONING, disk: {} } })).toThrow(/wipe-and-install/);
    expect(() =>
      documents({ provisioning: { ...PROVISIONING, disk: { byId: '/dev/sda', action: 'wipe-and-install' } } }),
    ).toThrow(/disk\.byId does not match its pattern/);
  });

  it('refuses a plan of a node whose workflow profile is incomplete', () => {
    const incomplete = { ...PROVISIONING, workflowStatus: 'incomplete', disk: {} };
    const spec = provisioningSpecOf(documents({ provisioning: incomplete }));
    expect(provisioningSpecProblems(spec).join()).toMatch(
      /profile 'rocky9-amd64-iso-ram' of the node is incomplete: verify its OS, image, repositories/,
    );
    expect(Object.keys(CLUSTER_TOPOLOGIES)).toEqual(['baremetal-kubeadm', 'lxd-k3s', 'workstation-kind']);
  });
});

describe('the commissioning record', () => {
  const plan = { planId: 'cp-1', nodeId: 'node-w', digest: 'd'.repeat(64), workflowType: 'iso-ram' };
  const STAGES = COMMISSIONING_STAGES['iso-ram'];

  it('completes the stages in order, with evidence, a sequence number and an actor, and chains each entry', () => {
    let record = newCommissioningRecord(plan);
    expect(() => passStage(record, 'installed', { ok: true }, actor)).toThrow(/cannot complete before planned/);
    expect(() => passStage(record, 'planned', {}, actor)).toThrow(/no verification evidence/);
    expect(() => passStage(record, 'planned', { ok: true }, { actor: 'machine' })).toThrow(/no record actor/);
    for (const stage of STAGES) record = passStage(record, stage, { stage }, actor);
    expect(record.state).toBe('ready');
    expect(nextStage(record)).toBeNull();
    expect(record.entries.map(({ sequence }) => sequence)).toEqual(STAGES.map((_, index) => index + 1));
    expect(record.entries[1].previous).toBe(record.entries[0].digest);
    expect(recordIntact(record)).toBe(true);
    const edited = structuredClone(record);
    edited.entries[3].evidence.stage = 'forged';
    expect(recordIntact(edited)).toBe(false);
    expect(() => passStage(edited, 'ready', { again: true }, actor)).toThrow(/complete already/);
    const report = commissioningReportOf(record);
    expect(report.recordDigest).toBe(record.entries.at(-1).digest);
    expect(report.stages.every(({ result }) => result === 'passed')).toBe(true);
  });

  it('records a wait once, and completes a stage that does not apply only with a reason', () => {
    let record = passStage(newCommissioningRecord(plan), 'planned', { ok: true }, actor);
    record = blockStage(record, 'maas-discovered', 'no machine yet', actor);
    expect(record.state).toBe('blocked');
    expect(blockStage(record, 'maas-discovered', 'no machine yet', actor)).toBe(record);
    record = passStage(record, 'maas-discovered', { ok: true }, actor);
    expect(record.state).toBe('in-progress');
    expect(() => skipStage(record, 'management-address-observed', '', actor)).toThrow(/no reason/);
    record = skipStage(record, 'management-address-observed', 'fixture', actor);
    expect(nextStage(record)).toBe('underpost-installer-booted');
  });

  it('retries a failure before the install, and needs recovery after a failure in the install', () => {
    let record = passStage(newCommissioningRecord(plan), 'planned', { ok: true }, actor);
    record = failStage(record, 'maas-discovered', 'wrong MAC', actor);
    expect(record.state).toBe('failed');
    expect(recoveryStatus(record)).toMatchObject({ diskWritesBegan: false, next: 'maas-discovered' });
    for (const stage of STAGES.slice(1, 7)) record = passStage(record, stage, { ok: true }, actor);
    record = failStage(record, 'installing', 'dnf failed', actor);
    expect(record.state).toBe('recovery-required');
    expect(recoveryStatus(record)).toMatchObject({
      lastComplete: 'install-approved',
      diskWritesBegan: true,
      retrySafe: false,
      reason: 'dnf failed',
    });
    expect(() => passStage(record, 'installing', { ok: true }, actor)).toThrow(/needs recovery/);
  });

  it('reopens a stage and each later one, and gives the evidence of the last pass only', () => {
    let record = newCommissioningRecord(plan);
    for (const stage of STAGES) record = passStage(record, stage, { pass: 1 }, actor);
    record = withdrawStage(record, 'cluster-reconciled', 'the node left', actor);
    expect(record.state).toBe('in-progress');
    expect(recoveryStatus(record)).toMatchObject({ lastComplete: 'sources-synced', next: 'cluster-reconciled' });
    expect(stageEvidence(record, 'cluster-reconciled')).toBeNull();
    expect(stageEvidence(record, 'sources-synced')).toEqual({ pass: 1 });
    expect(() => withdrawStage(record, 'ready', 'again', actor)).toThrow(/ready is not complete/);
    expect(() => commissioningReportOf(record)).toThrow(/ready record/);
    for (const stage of STAGES.slice(-2)) record = passStage(record, stage, { pass: 2 }, actor);
    expect(record.state).toBe('ready');
    expect(stageEvidence(record, 'cluster-reconciled')).toEqual({ pass: 2 });
    expect(recordIntact(record)).toBe(true);
  });

  it('keeps the stages of each workflow type, with one enrollment, and an NFS root never writes a disk', () => {
    expect(Object.keys(COMMISSIONING_STAGES)).toEqual(['iso-ram', 'chroot-container']);
    for (const stages of Object.values(COMMISSIONING_STAGES)) {
      expect(stages[0]).toBe('planned');
      expect(stages.slice(-ENROLLMENT_STAGES.length)).toEqual(ENROLLMENT_STAGES);
    }
    expect(stagesOf({ workflowType: 'chroot-container' })).not.toContain('installing');
    expect(() => stagesOf({ workflowType: 'packer' })).toThrow();
    const nfsRoot = { ...plan, workflowType: 'chroot-container' };
    let record = passStage(newCommissioningRecord(nfsRoot), 'planned', { ok: true }, actor);
    expect(() => passStage(record, 'maas-discovered', { ok: true }, actor)).toThrow(/before rootfs-built/);
    expect(() => passStage(record, 'installing', { ok: true }, actor)).toThrow(/no stage of a chroot-container/);
    record = passStage(record, 'rootfs-built', { releaseId: 'rf-1' }, actor);
    record = failStage(record, 'rootfs-verified', 'the tree differs', actor);
    expect(record.state).toBe('failed');
    expect(recoveryStatus(record)).toMatchObject({ diskWritesBegan: false, next: 'rootfs-verified' });
    for (const stage of stagesOf(nfsRoot).slice(2)) record = passStage(record, stage, { stage }, actor);
    expect(commissioningReportOf(record)).toMatchObject({ workflowType: 'chroot-container', rootfs: 'rf-1' });
  });
});

describe('the evidence checks of the stages', () => {
  const spec = provisioningSpecOf(documents());
  const inventory = {
    macAddresses: ['00:00:5e:00:53:01'],
    machine: { serial: '', vendor: '', model: '' },
    interfaces: [{ name: 'enp1s0', macAddress: '00:00:5e:00:53:01', wireless: false, carrier: true }],
  };
  const selection = {
    status: 'selected',
    policy: 'primary-internal-v1',
    device: DISK,
    path: '/dev/nvme0n1',
    reason: 'the unique eligible internal disk',
    candidates: [],
  };

  it('takes the machine by a MAC address of the plan whatever its serial, and refuses a Wi-Fi management NIC', () => {
    expect(inventoryProblems(inventory, spec)).toEqual([]);
    const other = { ...inventory, machine: { serial: 'SER-2', vendor: 'Other', model: 'Other' } };
    expect(inventoryProblems(other, spec)).toEqual([]);
    expect(inventoryProblems({ ...inventory, macAddresses: ['00:00:5e:00:53:99'] }, spec).join()).toMatch(
      /no MAC address of the machine \(00:00:5e:00:53:99\)/,
    );
    const wifi = [{ ...inventory.interfaces[0], name: 'wlp2s0', wireless: true }];
    expect(inventoryProblems({ ...inventory, interfaces: wifi }, spec).join()).toMatch(/wlp2s0 .* is a wireless/);
    expect(inventoryProblems({ ...inventory, interfaces: [] }, spec).join()).toMatch(/has no interface/);
  });

  it('takes only a selected disk of the policy of the plan, and the disk the node document names', () => {
    expect(selectionProblems(selection, spec)).toEqual([]);
    expect(selectionProblems({ ...selection, status: 'ambiguous', reason: 'two' }, spec).join()).toMatch(
      /selection is ambiguous: two/,
    );
    expect(selectionProblems({ ...selection, status: 'none', device: '' }, spec).join()).toMatch(/is none/);
    expect(selectionProblems({ ...selection, policy: 'largest' }, spec).join()).toMatch(/not primary-internal-v1/);
    expect(selectionProblems({ ...selection, device: '/dev/sda' }, spec).join()).toMatch(/no \/dev\/disk\/by-id/);
    const named = { ...spec, storage: { ...spec.storage, device: '/dev/disk/by-id/ata-Other' } };
    expect(selectionProblems(selection, named).join()).toMatch(/not \/dev\/disk\/by-id\/ata-Other/);
  });

  it('takes an install of the approved disk with its layout, boot entry and proof only', () => {
    const approved = { device: DISK };
    const evidence = {
      planDigest: 'd'.repeat(64),
      proof: 'a'.repeat(64),
      disk: { device: '/dev/nvme0n1', byId: DISK },
      firmware: 'uefi',
      os: { id: 'rocky', versionId: '9.9' },
      releaseKey: spec.os.gpgKey.fingerprint,
      hostKeys: ['ssh-ed25519 AAAAhost'],
      layout: {
        partitions: [
          { name: 'EFI System', fstype: 'vfat' },
          { name: 'boot', fstype: 'xfs' },
          { name: 'root', fstype: 'xfs' },
        ],
      },
      bootloader: { entry: '0004', installed: true },
      kernelOptions: ['root=UUID=f ro'],
    };
    const check = (change) => installedProblems({ ...evidence, ...change }, { digest: 'd'.repeat(64), spec, approved });
    expect(check({})).toEqual([]);
    expect(check({ disk: { device: '/dev/sda', byId: '/dev/disk/by-id/usb-Stick' } }).join()).toMatch(
      /wrote \/dev\/disk\/by-id\/usb-Stick/,
    );
    expect(check({ proof: '' }).join()).toMatch(/no proof of the boot medium/);
    expect(check({ os: { id: 'rocky', versionId: '9.5' } }).join()).toMatch(/not rocky 9\.9/);
    expect(check({ bootloader: { entry: '' } }).join()).toMatch(/no boot entry of the install/);
    expect(check({ layout: { partitions: [] } }).join()).toMatch(/disk layout/);
    expect(check({ kernelOptions: ['root=UUID=f ro inst.ks=http://x/ks.cfg'] }).join()).toMatch(/installer arguments/);
  });

  it('takes a first boot that matches the plan, and refuses a password login or another host key', () => {
    const plan = { planId: 'cp-1', spec, network: NETWORK };
    const status = {
      planId: 'cp-1',
      planDigest: 'd'.repeat(64),
      hostname: 'node-w',
      os: { id: 'rocky', versionId: '9.9' },
      selinux: 'Enforcing',
      firewalld: 'active',
      sshd: {
        port: '22',
        permitrootlogin: 'forced-commands-only',
        passwordauthentication: 'no',
        kbdinteractiveauthentication: 'no',
        allowtcpforwarding: 'no',
      },
      addresses: ['192.0.2.50/24'],
      hostKeys: ['ssh-ed25519 AAAAhost'],
      node: 'v24.11.0',
      runtime: RUNTIME,
    };
    const expected = { plan, digest: 'd'.repeat(64), hostKeys: ['ssh-ed25519 AAAAhost'], address: '192.0.2.50' };
    expect(firstBootProblems(status, expected)).toEqual([]);
    expect(
      firstBootProblems({ ...status, sshd: { ...status.sshd, passwordauthentication: 'yes' } }, expected).join(),
    ).toMatch(/passwords/);
    expect(firstBootProblems({ ...status, hostKeys: ['ssh-ed25519 AAAAother'] }, expected).join()).toMatch(/host keys/);
    expect(firstBootProblems({ ...status, addresses: ['192.0.2.120/24'] }, expected).join()).toMatch(
      /no management address 192\.0\.2\.50\/24/,
    );
  });

  it('takes a worker runtime of the architecture of the plan, with no swap, cgroup v2 and its root', () => {
    expect(runtimeProblems(RUNTIME, spec)).toEqual([]);
    const check = (change) => runtimeProblems({ ...RUNTIME, ...change }, spec).join();
    expect(check({ architecture: 'aarch64' })).toMatch(/runs aarch64, not x86_64/);
    expect(check({ cpus: 1 })).toMatch(/fewer than 2/);
    expect(check({ memoryBytes: 1024 ** 3 })).toMatch(/bytes of memory/);
    expect(check({ swapBytes: 4096 })).toMatch(/has swap/);
    expect(check({ cgroup: 'tmpfs' })).toMatch(/not cgroup v2/);
    expect(check({ rootFsType: 'nfs' })).toMatch(/not its installed disk/);
    const pi = provisioningSpecOf(nfsRootDocuments());
    const model = (value) => runtimeProblems({ ...RUNTIME, model: value }, pi).join();
    expect(model('Raspberry Pi 4 Model B Rev 1.4')).not.toMatch(/is a Raspberry/);
    expect(model('Raspberry Pi 5 Model B')).toMatch(/is a Raspberry Pi 5 Model B, not a Raspberry Pi 4 Model B/);
    expect(model('')).toMatch(/machine of no model/);
  });

  it('takes a tunnel with the key the node made, its address, a hub peer and a fresh handshake', () => {
    const now = new Date('2026-12-17T12:00:00Z');
    const wireguard = {
      publicKey: 'node-key',
      addresses: ['10.0.0.9/24'],
      peers: [{ publicKey: spec.wireguard.hubPublicKey, allowedIps: ['10.0.0.0/24'] }],
      latestHandshake: '2026-12-17T11:59:00Z',
    };
    const check = (change, peerKey = 'node-key') =>
      tunnelProblems({ ...wireguard, ...change }, { spec, nodeKey: 'node-key', peerKey, now });
    expect(check({})).toEqual([]);
    expect(check({}, 'other').join()).toMatch(/holds another key/);
    expect(check({ addresses: ['10.0.0.8/24'] }).join()).toMatch(/no address 10\.0\.0\.9/);
    expect(check({ peers: [] }).join()).toMatch(/no hub peer/);
    expect(check({ latestHandshake: '2026-12-17T11:50:00Z' }).join()).toMatch(/no handshake/);
  });
});

describe('the NFS root of a node', () => {
  const spec = provisioningSpecOf(nfsRootDocuments());
  const RELEASE = NFS_RELEASE;
  const manifest = rootfsManifestOf(nfsRootBuildOf(spec));

  it('derives the spec of an NFS root: the pinned image, no local disk and SELinux disabled', () => {
    expect(provisioningSpecProblems(spec)).toEqual([]);
    expect(spec.workflow).toEqual({
      id: NFS_ROOT_PROFILE,
      status: 'verified',
      type: 'chroot-container',
      trustProfile: 'restricted-lan-ip-filtered',
    });
    expect(spec.storage).toBeNull();
    expect(spec.rootfs).toMatchObject({ image: NFS_ROOT_IMAGE, interface: 'eth0' });
    expect(JSON.stringify(spec)).not.toMatch(/stateDevice|stateDisk/);
    expect(spec.rootfs.storage).toEqual({
      kind: 'nfs',
      nodeId: 'node-n',
      address: '192.0.2.30',
      runtimeBytes: RUNTIME_IMAGE_BYTES,
      ...NFS_TARGET_POLICY,
    });
    expect(spec.boot).toMatchObject({
      adapter: 'pftf-rpi4-uefi',
      service: { nodeId: 'node-p', address: '192.0.2.10' },
    });
    // The firmware belongs to the node, not to a signed release.
    expect(spec.boot).not.toHaveProperty('firmware');
    expect(spec.hardware.model).toBe('Raspberry Pi 4 Model B');
    expect(spec.system.selinux).toBe('disabled');
    expect(spec.identity.hostname).toBe('node-w');
    expect(spec.os.architecture).toBe('aarch64');
  });

  it('refuses an image by tag, no reserved address, an unknown boot adapter and a trust of another type', () => {
    const base = nfsRootDocuments();
    const problems = (change) => {
      const resolved = structuredClone(base.resolved);
      change(resolved.config);
      return provisioningSpecProblems(provisioningSpecOf({ ...base, resolved })).join();
    };
    expect(problems((config) => (config.rootfs.image = 'quay.io/rockylinux/rockylinux:9'))).toMatch(
      /rootfs\.image .* is no image pinned by its @sha256: digest/,
    );
    expect(problems((config) => (config.network.address = ''))).toMatch(/run --maas-reconcile/);
    expect(problems((config) => (config.boot.adapter = 'rpi4mb'))).toMatch(/boot\.adapter 'rpi4mb' is not/);
    expect(problems((config) => (config.boot.service.address = ''))).toMatch(/boot service/);
    expect(problems((config) => (config.rootfs.storage.address = ''))).toMatch(/NFS target/);
    expect(problems((config) => (config.workflow.trustProfile = 'signed-ipxe'))).toMatch(
      /trust profile 'signed-ipxe' is no trust of a chroot-container workflow/,
    );
    expect(problems((config) => (config.workflow.type = 'packer'))).toMatch(/type/);
    expect(() => nfsRootDocuments({ provisioning: { ...base.node.provisioning, disk: {} } })).toThrow(
      /has no local disk, its state is on the NFS target/,
    );
  });

  it('trusts an NFS root of an isolated network more than one of the shared LAN', () => {
    const isolated = { ...DEPLOYMENT, network: { ...DEPLOYMENT.network, isolation: 'isolated' } };
    expect(provisioningSpecOf(nfsRootDocuments({ deployment: isolated })).workflow.trustProfile).toBe(
      'isolated-network',
    );
  });

  it('takes a manifest of the node, workflow, image and baseline of the spec only', () => {
    expect(rootfsManifestProblems(manifest, spec)).toEqual([]);
    const check = (change) => rootfsManifestProblems({ ...manifest, ...change }, spec).join();
    expect(check({ nodeId: 'node-x' })).toMatch(/of node node-x/);
    expect(check({ image: { ...manifest.image, digest: `sha256:${'0'.repeat(64)}` } })).toMatch(/of image/);
    expect(check({ baseline: '0'.repeat(64) })).toMatch(/another Rocky baseline/);
    const { boot, nfs } = manifest.endpoints;
    expect(check({ endpoints: { boot, nfs: { ...nfs, address: boot.address } } })).toMatch(
      /has NFS target .*, not .*192\.0\.2\.30.*: build a new release/,
    );
    expect(check({ endpoints: { nfs } })).toMatch(/has boot service null/);
    expect(check({ machineId: '8'.repeat(32) })).toMatch(/another machine id/);
    expect(check({ archive: { sha256: '', size: 0 } })).toMatch(/binds no archive/);
    expect(check({ tree: { digest: '', entries: 0 } })).toMatch(/no tree digest/);
  });

  it('takes a release whose tree and boot files are those of its manifest only', () => {
    expect(releaseProblems(manifest, { tree: manifest.tree, boot: manifest.boot })).toEqual([]);
    expect(
      releaseProblems(manifest, { tree: { ...manifest.tree, digest: '0'.repeat(64) }, boot: manifest.boot }).join(),
    ).toMatch(/build a new release/);
    expect(releaseProblems(manifest, { tree: manifest.tree, boot: { ...manifest.boot, initrd: '0' } }).join()).toMatch(
      /initrd\.img/,
    );
    expect(releaseProblems(manifest, { tree: null, boot: null }).length).toBe(4);
  });

  it('keeps each node in its own tree, with versioned releases and the newest signed one', () => {
    const paths = nfsRootPathsOf({ exportRoot: '/home/nfs-export', nodeId: 'node-w', releaseId: RELEASE });
    expect(paths).toEqual({
      base: '/home/nfs-export/nodes/node-w',
      releases: '/home/nfs-export/nodes/node-w/rootfs',
      release: `/home/nfs-export/nodes/node-w/rootfs/${RELEASE}`,
      staging: `/home/nfs-export/nodes/node-w/rootfs/.staging-${RELEASE}`,
      manifest: `/home/nfs-export/nodes/node-w/rootfs/${RELEASE}.json`,
      index: '/home/nfs-export/nodes/node-w/releases.json',
      state: '/home/nfs-export/nodes/node-w/state',
      owner: '/home/nfs-export/nodes/node-w/state.json',
    });
    expect(releaseIdOf(new Date('2026-12-18T12:00:00.123Z'), Buffer.from('abcdef', 'hex'))).toBe(RELEASE);
    const older = 'rf-20261217T120000Z-000000';
    expect(latestReleaseOf([RELEASE, `${RELEASE}.json`, older])).toBe(RELEASE);
    expect(latestReleaseOf(['.staging-rf-20261219T120000Z-111111'])).toBe('');
  });

  it('boots with its reserved address into an NFSv3 root of one release, with no debug shell and SELinux off', () => {
    const cmdline = nfsRootCmdlineOf({
      server: '192.0.2.10',
      exportPath: '/x/rootfs/rf-1',
      interfaceName: 'eth0',
      hostname: 'node-w',
      network: spec.network,
    });
    expect(cmdline).toMatch(
      /^ip=192\.0\.2\.50::192\.0\.2\.1:255\.255\.255\.0:node-w:eth0:none nameserver=192\.0\.2\.53 root=\/dev\/nfs rootfstype=nfs nfsroot=192\.0\.2\.10:\/x\/rootfs\/rf-1,tcp,nfsvers=3,/,
    );
    expect(cmdline).toMatch(/ net\.ifnames=0 biosdevname=0 /);
    expect(cmdline).toMatch(/ selinux=0$/);
    expect(cmdline).not.toMatch(/rd\.shell|enforcing=0|dhcp/);
    const dispatcher = grubDispatcherOf([
      { nodeId: 'node-w', releaseId: RELEASE, macAddresses: ['00:00:5e:00:53:01'] },
    ]);
    expect(dispatcher).toContain(
      `if [ "\${net_default_mac}" = "00:00:5e:00:53:01" ]; then configfile /underpost/node-w/${RELEASE}/grub.cfg; fi`,
    );
    expect(dispatcher.trim().split('\n').slice(-2)).toEqual([
      'configfile /grub/grub.cfg-${net_default_mac}',
      'configfile /grub/grub.cfg-default-${grub_cpu}',
    ]);
  });

  it('exports a release to one address only, and finds an export of the root to a network', () => {
    expect(exportLineOf({ path: '/x/rootfs/rf-1', address: '192.0.2.50' })).toBe(
      '/x/rootfs/rf-1 192.0.2.50(rw,sync,no_root_squash,no_subtree_check)\n',
    );
    const exports = [
      '/home/nfs-export/rpi4mbarm64-chroot-rocky9 192.168.1.0/24(rw,insecure)',
      '/home/nfs-export/nodes/node-w/rootfs/rf-1 192.0.2.50(rw)',
      '# /home/nfs-export *(rw)',
      '/srv/other 10.0.0.0/8(rw)',
    ].join('\n');
    expect(sharedExportsOf(exports, '/home/nfs-export')).toEqual([
      '/home/nfs-export/rpi4mbarm64-chroot-rocky9 192.168.1.0/24(rw,insecure)',
    ]);
    expect(
      firewallRulesOf('192.0.2.50', [...NFS_ROOT_PORTS, ...TFTP_PORTS]).every((rule) =>
        rule.includes('source address="192.0.2.50/32"'),
      ),
    ).toBe(true);
  });

  it('keeps the state of a node on the NFS target, apart from its releases and with a machine id of its node id', () => {
    const { exportRoot } = NFS_TARGET_POLICY;
    const { releases, state, owner } = nfsRootPathsOf({ exportRoot, nodeId: 'node-w' });
    expect(state).toBe(`${exportRoot}/nodes/node-w/state`);
    expect([state, owner].some((path) => path.startsWith(`${releases}/`) || path.startsWith(`${state}/`))).toBe(false);
    expect(nfsRootPathsOf({ exportRoot, nodeId: 'node-x' }).state).not.toBe(state);
    expect(stateConfigOf(spec)).toMatchObject({ nodeId: 'node-w', server: '192.0.2.30', path: state });
    expect(machineIdOf('node-w')).toMatch(/^[0-9a-f]{32}$/);
    expect(machineIdOf('node-w')).toBe(machineIdOf('node-w'));
    expect(machineIdOf('node-x')).not.toBe(machineIdOf('node-w'));
    expect(NODE_STATE.runtimePaths).toEqual(expect.arrayContaining(['var/lib/kubelet', 'var/lib/containers']));
  });

  it('takes the persistent state of the node on its NFS target, with each path and the host key on it', () => {
    const { server, path, layout } = stateConfigOf(spec);
    const status = {
      machineId: machineIdOf('node-w'),
      state: {
        source: `${server}:${path}`,
        nodeId: 'node-w',
        layout,
        mounts: Object.fromEntries([
          ...NODE_STATE.identityPaths.map((held) => [held, 'nfs']),
          ...NODE_STATE.runtimePaths.map((held) => [held, NODE_STATE.runtimeFsType]),
        ]),
        hostKeyInState: true,
      },
    };
    expect(nfsStateProblems(status, spec)).toEqual([]);
    const check = (change) => nfsStateProblems({ ...status, state: { ...status.state, ...change } }, spec).join();
    expect(nfsStateProblems({ machineId: status.machineId }, spec)).toEqual(['the node has no persistent state']);
    expect(nfsStateProblems({ ...status, machineId: '8'.repeat(32) }, spec).join()).toMatch(/machine id is 8/);
    expect(check({ nodeId: 'node-x' })).toMatch(/is of node-x/);
    expect(check({ source: '/dev/sda1' })).toMatch(/is on \/dev\/sda1, not on 192\.0\.2\.30:/);
    expect(check({ layout: 0 })).toMatch(/layout 0, not 1/);
    expect(check({ mounts: { ...status.state.mounts, 'var/lib/containers': 'nfs' } })).toMatch(
      /var\/lib\/containers is on nfs/,
    );
    expect(check({ hostKeyInState: false })).toMatch(/host key is not in the state/);
  });

  it('signs a plan of an NFS root that approves no disk write and binds the manifest of one release', () => {
    const artifacts = { rootfs: canonicalJson(manifest) };
    const planOf = (change = {}) =>
      commissioningPlanOf({
        spec,
        controller: { nodeId: 'node-p', address: '192.0.2.10' },
        network: NETWORK,
        authority: '192.0.2.20',
        commissioningKey: COMMISSIONING_KEY,
        artifacts,
        ...change,
      });
    const plan = planOf();
    expect(plan.controller).toEqual({ nodeId: 'node-p' });
    expect(plan.approval).toEqual({ destructive: false, specDigest: plan.specDigest });
    expect(plan.rootfs).toEqual({ releaseId: RELEASE });
    expect(Object.keys(plan.artifacts)).toEqual(['rootfs']);
    expect(commissioningPlanProblems(plan, { artifacts })).toEqual([]);
    const destructive = { ...plan, approval: { ...plan.approval, destructive: true } };
    expect(commissioningPlanProblems(destructive, { artifacts }).join()).toMatch(/approves a disk write/);
    const served = { ...plan, controller: { nodeId: 'node-p', address: '192.0.2.10' } };
    expect(commissioningPlanProblems(served, { artifacts }).join()).toMatch(/more than its node id/);
    const forged = { rootfs: canonicalJson({ ...manifest, nodeId: 'node-x' }) };
    expect(commissioningPlanProblems(plan, { artifacts: forged }).join()).toMatch(/rootfs/);
    const unreserved = planOf({ network: { ...NETWORK, reservation: null } });
    expect(commissioningPlanProblems(unreserved, { artifacts }).join()).toMatch(
      /holds no MAAS reservation of its management address/,
    );
    const otherMac = planOf({ network: { ...NETWORK, reservation: { ...NETWORK.reservation, macAddress: 'x' } } });
    expect(commissioningPlanProblems(otherMac, { artifacts }).join()).toMatch(/holds no MAAS reservation/);
  });
});

describe('the proof of the boot medium', () => {
  const proof = { token: 'a'.repeat(64), planDigest: 'd'.repeat(64), ephemeralHostKey: 'ssh-ed25519 AAAAeph' };

  it('binds the token, the plan, the ephemeral host key and the installed host keys in any order', () => {
    const value = bootProofOf({ ...proof, hostKeys: ['ssh-ed25519 AAAA1', 'ssh-rsa AAAA2'] });
    expect(value).toMatch(/^[0-9a-f]{64}$/);
    expect(bootProofOf({ ...proof, hostKeys: ['ssh-rsa AAAA2', 'ssh-ed25519 AAAA1'] })).toBe(value);
    for (const change of [
      { token: 'b'.repeat(64) },
      { planDigest: 'e'.repeat(64) },
      { ephemeralHostKey: 'ssh-ed25519 AAAAother' },
      { hostKeys: ['ssh-ed25519 AAAA1'] },
    ])
      expect(bootProofOf({ ...proof, hostKeys: ['ssh-ed25519 AAAA1', 'ssh-rsa AAAA2'], ...change })).not.toBe(value);
  });
});

describe('the commissioning medium and the kickstart', () => {
  it('builds mkksiso arguments for both lorax interfaces, with the medium label and the session token', () => {
    const paths = {
      kickstart: 'ks.cfg',
      add: 'underpost',
      cmdline: 'underpost.token=t',
      input: 'boot.iso',
      output: 'medium.iso',
    };
    expect(mkksisoArgv(paths)).toEqual([
      '--ks',
      'ks.cfg',
      '-a',
      'underpost',
      '-c',
      'underpost.token=t',
      '-V',
      'UNDERPOST-COMMISSIONING',
      'boot.iso',
      'medium.iso',
    ]);
    expect(mkksisoArgv({ ...paths, positional: true }).slice(-3)).toEqual(['ks.cfg', 'boot.iso', 'medium.iso']);
  });

  it('carries public values only and refuses a quote, a missing signer or a bad label', () => {
    const values = {
      nodeId: 'node-w',
      workflowId: 'wf-rocky',
      authoritySigner: `authority namespaces="underpost-commissioning" ${AUTHORITY_KEY}`,
      mediumLabel: 'UNDERPOST-COMMISSIONING',
      planBaseUrl: 'http://192.0.2.10:8888/node-w',
    };
    expect(kickstartEnvironmentProblems(values)).toEqual([]);
    expect(kickstartEnvironmentProblems({ ...values, planBaseUrl: 'https://x/node-w' }).join()).toMatch(/planBaseUrl/);
    expect(kickstartEnvironmentProblems({ ...values, nodeId: "node'w" }).join()).toMatch(/nodeId/);
    expect(kickstartEnvironmentProblems({ ...values, authoritySigner: AUTHORITY_KEY }).join()).toMatch(/signer/);
    expect(kickstartEnvironmentProblems({ ...values, mediumLabel: 'lower case' }).join()).toMatch(/volume id/);
  });

  it('installs with the reserved address on the NIC of the MAC, and keeps it static on the installed system', () => {
    const { network } = provisioningSpecOf(documents());
    expect(UnderpostKickStart.API.kickstartHeader({ network })).toContain(
      'network --bootproto=static --device=00:00:5e:00:53:01 --ip=192.0.2.50 --netmask=255.255.255.0 ' +
        '--gateway=192.0.2.1 --nameserver=192.0.2.53 --activate --onboot=yes',
    );
    const profile = rocky.network(network).join('\n');
    expect(profile).toContain('mac-address=00:00:5e:00:53:01');
    expect(profile).toContain('method=manual');
    expect(profile).toContain('address1=192.0.2.50/24,192.0.2.1');
    expect(profile).toContain('dns=192.0.2.53;');
    expect(profile).not.toContain('method=auto');
  });
});

describe('the accounts and the banner of an installed node', () => {
  it('makes each bound account but root and a revoked one, with the sudoers file of the reconcile and no password', () => {
    const { auth } = provisioningSpecOf(documents());
    expect(auth.bindings.map(({ unixUsername }) => unixUsername)).toEqual(['root', 'underpost-operator']);
    const script = rocky.accounts(auth.bindings).join('\n');
    expect(script).toMatch(/useradd --create-home --shell \/bin\/bash '?underpost-operator/);
    expect(script).toContain('underpost-operator ALL=(ALL) ALL');
    expect(script).toContain('/etc/sudoers.d/90-underpost-underpost-operator');
    expect(script).not.toMatch(/left|passwd|usermod/);
    const service = { principalId: 'service:cd', unixUsername: 'underpost-cd', privilege: 'executor' };
    expect(rocky.accounts([service])[0]).toMatch(/useradd --create-home --system --shell \/bin\/sh '?underpost-cd/);
  });

  it('shows the banner before every other line of the kickstart', () => {
    const { network } = provisioningSpecOf(documents());
    const kickstart = UnderpostKickStart.API.kickstartFactory({
      network,
      nodeId: 'node-w',
      workflowId: 'wf-rocky',
      authoritySigner: `authority namespaces="underpost-commissioning" ${AUTHORITY_KEY}`,
      mediumLabel: 'UNDERPOST-COMMISSIONING',
      planBaseUrl: 'http://192.0.2.10:8888/node-w',
    });
    expect(kickstart).toContain(underpostASCII().trim());
    const main = kickstart.slice(kickstart.indexOf('\nUNDERPOST_LIB\n'));
    expect(main.indexOf('\nshow_banner\n')).toBeGreaterThan(0);
    expect(main.indexOf('\nshow_banner\n')).toBeLessThan(main.indexOf('\nprogress '));
  });
});

describe('the iPXE boot script', () => {
  const { network } = provisioningSpecOf(documents());
  const script = ipxeScriptOf({
    base: 'http://192.0.2.10:8888/node-w/cp-1',
    nodeId: 'node-w',
    planId: 'cp-1',
    token: 't'.repeat(64),
    stage2Sha256: 's'.repeat(64),
    network,
  });
  const lines = script.split('\n');

  it('opens the NIC of the MAC of the plan with its reserved address, and takes no DHCP', () => {
    expect(lines).toContain('iseq ${net0/mac} 00:00:5e:00:53:01 && set nic net0 ||');
    expect(lines).toContain('iseq ${net7/mac} 00:00:5e:00:53:01 && set nic net7 ||');
    expect(lines).toContain('set ${nic}/ip 192.0.2.50');
    expect(lines).toContain('set ${nic}/netmask 255.255.255.0');
    expect(lines).toContain('set ${nic}/gateway 192.0.2.1');
    expect(lines.indexOf('ifopen ${nic} || goto retry')).toBeGreaterThan(lines.indexOf('set ${nic}/gateway 192.0.2.1'));
    expect(script).not.toMatch(/^dhcp/m);
    expect(staticKernelArgsOf({ hostname: 'node-w', network })).toEqual([
      'ifname=bootnet:00:00:5e:00:53:01',
      'ip=192.0.2.50::192.0.2.1:255.255.255.0:node-w:bootnet:none',
      'nameserver=192.0.2.53',
    ]);
  });

  it('shows the MAC of each NIC of a machine without the MAC of the plan, before it stops', () => {
    const [start, end] = [lines.indexOf(':nonic'), lines.indexOf(':refused')];
    const shown = lines.slice(start, end);
    expect(lines.indexOf('iseq ${nic} none && goto nonic ||')).toBeLessThan(lines.indexOf('ifclose'));
    expect(shown[1]).toBe('echo underpost: this machine has no NIC 00:00:5e:00:53:01, the MAC of the plan. It has:');
    for (const nic of ['net0', 'net7'])
      expect(shown).toContain(`isset \${${nic}/mac} && echo underpost: ${nic} \${${nic}/mac} on \${${nic}/bustype} ||`);
    expect(shown).toContain('isset ${net0/mac} || echo underpost: no NIC that iPXE can use');
    expect(shown.slice(-2)).toEqual(['sleep 60', 'exit 1']);
  });

  it('is of the MAC of its plan only: a corrected node document needs a new plan', () => {
    const plan = (workflowType) => ({
      planId: 'cp-1',
      nodeId: 'node-w',
      workflowType,
      spec: { hardware: { macAddresses: ['00:00:5e:00:53:01'] } },
    });
    const node = (mac) => ({ provisioning: { machine: { macAddresses: [mac] } } });
    expect(() => assertPlanMachine(plan('iso-ram'), node('00:00:5e:00:53:01'))).not.toThrow();
    expect(() => assertPlanMachine(plan('iso-ram'), node('00:00:5e:00:53:02'))).toThrow(
      /cp-1 is for the MAC 00:00:5e:00:53:01, .* has 00:00:5e:00:53:02: make a new plan with --ipxe-build-iso/,
    );
    expect(() => assertPlanMachine(plan('chroot-container'), {})).toThrow(/has none: make a new plan with --nfs-build/);
  });

  it('trusts no image before it verifies its signature, and boots no image it did not verify', () => {
    const trust = lines.indexOf('imgtrust --permanent');
    expect(trust).toBeGreaterThan(lines.indexOf('ifopen ${nic} || goto retry'));
    const fetched = lines.filter((line) => /^(kernel|initrd) /.test(line));
    expect(fetched.map((line) => /--name (\S+)/.exec(line)[1])).toEqual(['vmlinuz', 'initrd', 'ks', 'stage2']);
    for (const line of fetched) {
      const name = /--name (\S+)/.exec(line)[1];
      expect(lines.indexOf(line)).toBeGreaterThan(trust);
      expect(lines[lines.indexOf(line) + 1]).toMatch(new RegExp(`^imgverify ${name} \\S+\\.sig \\|\\| goto refused$`));
    }
    expect(lines.indexOf('boot || goto refused')).toBeGreaterThan(
      lines.lastIndexOf(lines.find((l) => l.startsWith('imgverify stage2'))),
    );
    expect(script).not.toMatch(/^(chain|imgexec) /m);
  });

  it('carries the session in the kernel arguments of the medium only, and the check of the installer image', () => {
    const kernel = lines.find((line) => line.startsWith('kernel '));
    expect(kernel).toContain(`underpost.token=${'t'.repeat(64)}`);
    expect(kernel).toContain(`underpost.stage2=${'s'.repeat(64)}`);
    expect(kernel).toContain('inst.ks=file:/ks.cfg');
    expect(kernel).toContain('inst.stage2=http://192.0.2.10:8888/node-w/cp-1/stage2');
    expect(kernel).toContain('ip=192.0.2.50::192.0.2.1:255.255.255.0:node-w:bootnet:none');
    expect(kernel).not.toContain('ip=dhcp');
    expect(lines.filter((line) => line.includes('t'.repeat(64)))).toEqual([kernel]);
    expect(lines.find((line) => line.startsWith('initrd --name stage2'))).toContain(`${STAGE2_HOOK} mode=0755`);
  });
});

describe('the commission action of the executor', () => {
  const contract = EXECUTOR_ACTIONS.commission;
  const receive = { stage: 'receive', nodeId: 'node-w', planId: 'cp-20261217T120000000Z-abcdef' };
  const network = {
    stage: 'network',
    nodeId: 'node-w',
    planId: '',
    macAddresses: ['00:00:5e:00:53:01'],
    address: '192.0.2.50',
    networkMode: '',
  };

  const requests = {
    stage: 'boot-requests',
    nodeId: 'node-w',
    planId: '',
    macAddresses: network.macAddresses,
    address: network.address,
  };

  it('takes the controller key, the network of a target, a plan, a start and a record, each as its operation', () => {
    for (const args of [
      receive,
      { ...receive, stage: 'start' },
      { ...receive, stage: 'record' },
      network,
      { ...network, networkMode: 'dhcp' },
      { stage: 'boot-status', nodeId: 'node-w', planId: '', architecture: 'arm64', address: '192.0.2.10' },
      requests,
      { stage: 'controller-key', nodeId: '', planId: '' },
    ])
      expect(contract.args(args)).toEqual([]);
    const operation = (args) => contract.operations(args, { nodeId: 'node-p' })[0];
    expect(operation(receive)).toEqual({ operation: 'baremetal.session', scope: { nodeIds: ['node-p'] } });
    expect(operation({ ...receive, stage: 'start' }).operation).toBe('baremetal.session');
    expect(operation(network).operation).toBe('baremetal.read');
    expect(operation(requests).operation).toBe('baremetal.read');
    expect(operation({ ...receive, stage: 'record' }).operation).toBe('baremetal.read');
    expect(operation({ stage: 'controller-key', nodeId: '', planId: '' }).operation).toBe('baremetal.read');
  });

  it('refuses another stage, a plan path, a network field outside the network stage and a bad address', () => {
    expect(contract.args({ ...receive, stage: 'install' }).join()).toMatch(/stage is not/);
    expect(contract.args({ ...receive, planId: '../plan' }).join()).toMatch(/planId is no plan id/);
    expect(contract.args({ stage: 'controller-key', nodeId: 'node-w', planId: '' }).join()).toMatch(/no node/);
    expect(contract.args({ ...receive, address: '' }).join()).toMatch(
      /address belongs to the network, vm-host-status, vm-host-register, vm-host-refresh, boot-status, boot-requests stage only/,
    );
    expect(contract.args({ ...network, planId: receive.planId }).join()).toMatch(/names no plan/);
    expect(contract.args({ ...network, address: '192.0.2' }).join()).toMatch(/address is no IPv4 address/);
    expect(contract.args({ ...network, address: '' }).join()).toMatch(/address is no IPv4 address/);
    expect(contract.args({ ...network, networkMode: 'bootp' }).join()).toMatch(
      /networkMode is not dhcp, static or empty/,
    );
    expect(contract.args({ ...network, macAddresses: [] }).join()).toMatch(/1 to 8 MAC addresses/);
    expect(contract.args({ ...receive, device: '/dev/sda' }).join()).toMatch(/unknown fields/);
  });
});

describe('the parties of a commissioning', () => {
  const binding = (nodeId, role, actions) => ({
    nodeId,
    unixUsername: 'root',
    privilege: 'none',
    credentialId: 'fleet',
    actions,
    grants: [{ role, scope: { nodeIds: [nodeId] } }],
  });
  const policyOf = (accounts) => ({
    revision: 9,
    authority: { credential: { publicKey: AUTHORITY_KEY } },
    principals: [{ id: 'service:fleet-sync', status: 'active', accounts, credentials: [] }],
  });
  const provisioner = { nodeName: 'node-p', role: 'workstation', capabilities: ['baremetal-provisioning'] };
  const controlPlane = { nodeName: 'node-c', role: 'control', capabilities: nodeCapabilitiesOf({ role: 'control' }) };
  const worker = { nodeName: 'node-w', role: 'worker', capabilities: nodeCapabilitiesOf({ role: 'worker' }) };
  const decision = (operation, actor, node) =>
    decide({
      operation,
      scope: { nodeIds: [node.nodeName] },
      actor,
      executor: { nodeRole: node.role, capabilities: node.capabilities },
      freshness: { current: true, revision: 9, confirmedAt: new Date().toISOString() },
    }).decision;
  const account = (nodeId, role) => ({
    kind: 'account',
    principalId: 'service:fleet-sync',
    binding: binding(nodeId, role, []),
    reasons: [],
  });

  it('assigns baremetal-provisioning by node document only, never by the control-plane role', () => {
    expect(nodeCapabilitiesOf({ role: 'control' })).not.toContain('baremetal-provisioning');
    expect(nodeCapabilitiesOf({ role: 'control', capabilities: ['baremetal-provisioning'] })).toContain(
      'baremetal-provisioning',
    );
    expect(nodeCapabilitiesOf({ role: 'workstation', capabilities: ['baremetal-provisioning'] })).toContain(
      'baremetal-provisioning',
    );
    expect(nodeCapabilitiesOf({ role: 'hub', capabilities: ['baremetal-provisioning'] })).not.toContain(
      'baremetal-provisioning',
    );
    expect(nodeCapabilitiesOf({ role: 'worker', capabilities: ['kubernetes-administration'] })).not.toContain(
      'kubernetes-administration',
    );
  });

  it('lets the authority and an operator grant run a session on a provisioning controller only', () => {
    expect(
      decision('baremetal.session', { kind: 'authority', principalId: 'authority', reasons: [] }, provisioner),
    ).toBe('allow');
    expect(decision('baremetal.session', account('node-p', 'baremetal-operator'), provisioner)).toBe('allow');
    expect(decision('baremetal.session', account('node-c', 'baremetal-operator'), controlPlane)).toBe('deny');
    expect(decision('baremetal.session', account('node-p', 'baremetal-commissioner'), provisioner)).toBe('deny');
    expect(decision('baremetal.session', account('node-w', 'cluster-membership-joiner'), worker)).toBe('deny');
  });

  it('keeps the token with the issuer: neither a joiner nor a provisioning operator issues one', () => {
    expect(decision('cluster.membership-token', account('node-c', 'cluster-membership-issuer'), controlPlane)).toBe(
      'allow',
    );
    expect(decision('cluster.membership-token', account('node-w', 'cluster-membership-joiner'), worker)).toBe('deny');
    expect(decision('cluster.membership-token', account('node-p', 'baremetal-operator'), provisioner)).toBe('deny');
    expect(decision('cluster.membership-join', account('node-c', 'cluster-membership-issuer'), controlPlane)).toBe(
      'deny',
    );
  });

  it('finds the missing grant or action of a party before a plan is signed', () => {
    const policy = policyOf([binding('node-p', 'baremetal-operator', ['commission'])]);
    expect(grantProblems({ policy, node: provisioner, action: 'commission', operation: 'baremetal.session' })).toEqual(
      [],
    );
    const noAction = policyOf([binding('node-p', 'baremetal-operator', ['cli'])]);
    expect(
      grantProblems({
        policy: noAction,
        node: provisioner,
        action: 'commission',
        operation: 'baremetal.session',
      }).join(),
    ).toMatch(/holds no executor action commission/);
    const onControl = policyOf([binding('node-c', 'baremetal-operator', ['commission'])]);
    expect(
      grantProblems({
        policy: onControl,
        node: controlPlane,
        action: 'commission',
        operation: 'baremetal.session',
      }).join(),
    ).toMatch(/lacks baremetal-provisioning/);
    expect(
      grantProblems({ policy: policyOf([]), node: provisioner, action: 'commission', operation: 'baremetal.session' }),
    ).toEqual(['the policy binds no root account on node-p']);
  });

  it('needs the event dispatcher on a node that joins, and the node in a grant of the control node', () => {
    const account = (nodeId, nodeIds) => ({
      ...binding(nodeId, 'observability-operator', ['cli']),
      unixUsername: 'underpost-event',
      grants: [{ role: 'observability-operator', scope: { nodeIds } }],
    });
    const joins = [
      binding('node-c', 'cluster-membership-issuer', ['cluster-token', 'cluster-member']),
      binding('node-w', 'cluster-membership-joiner', ['cluster-join']),
    ];
    const problemsOf = (operation, accounts) => {
      const policy = policyOf(joins);
      policy.principals.push({ id: 'service:event-dispatcher', status: 'active', accounts, credentials: [] });
      const spec = {
        identity: { nodeId: 'node-w' },
        controller: { nodeId: 'node-p' },
        cluster: { operation, controlPlane: 'node-c' },
      };
      const nodes = () => [provisioner, controlPlane, worker];
      return partyProblems({ policy, spec, nodes, here: (nodeId) => nodeId === 'node-p' });
    };
    const control = account('node-c', ['node-c']);
    expect(problemsOf('join-worker', [control])).toEqual([
      expect.stringMatching(/^service:event-dispatcher has no account on node-w/),
      expect.stringMatching(/^no grant of service:event-dispatcher on the control node names node-w/),
    ]);
    const revoked = { ...account('node-w', ['node-w']), status: 'revoked' };
    expect(problemsOf('join-worker', [account('node-c', ['node-c', 'node-w']), revoked])).toHaveLength(1);
    expect(problemsOf('join-worker', [account('node-c', ['node-c', 'node-w']), account('node-w', ['node-w'])])).toEqual(
      [],
    );
    expect(problemsOf('none', [control])).toEqual([]);
  });

  it('checks each party of a plan: the local or remote controller, the issuer and the joiner', () => {
    const target = { nodeName: 'node-n', role: 'worker', capabilities: ['nfs-root-storage'], host: '192.0.2.30' };
    const server = {
      nodeName: 'node-b',
      role: 'control',
      capabilities: ['baremetal-provisioning'],
      host: '192.0.2.40',
    };
    const nodes = () =>
      [provisioner, controlPlane, worker, target, server].map((node) => ({ host: '192.0.2.9', ...node }));
    const parties = ({ accounts = [], operation = 'none', local = false, ...hosts } = {}) =>
      partyProblems({
        policy: policyOf(accounts),
        spec: {
          identity: { nodeId: 'node-w' },
          controller: { nodeId: 'node-p' },
          cluster: { operation, controlPlane: 'node-c' },
          ...hosts,
        },
        nodes,
        here: (nodeId) => local && nodeId === 'node-p',
      }).join('; ');
    // The authority runs the session of a controller on its own host: no binding and no executor action.
    expect(parties({ local: true })).toBe('');
    const nfsRoot = (service) => ({
      boot: { service: { nodeId: service } },
      rootfs: { storage: { nodeId: 'node-n' } },
    });
    const publisher = binding('node-n', 'nfs-root-operator', ['nfs-root']);
    expect(parties({ local: true, accounts: [publisher], ...nfsRoot('node-p') })).toBe('');
    expect(parties({ local: true, ...nfsRoot('node-p') })).toBe('the policy binds no root account on node-n');
    expect(parties({ local: true, accounts: [publisher], ...nfsRoot('node-b') })).toBe(
      'the policy binds no root account on node-b',
    );
    expect(parties()).toBe('the policy binds no root account on node-p');
    expect(parties({ accounts: [binding('node-p', 'baremetal-operator', ['commission'])] })).toBe('');
    const issuer = binding('node-c', 'cluster-membership-issuer', ['cluster-token', 'cluster-member']);
    const joiner = binding('node-w', 'cluster-membership-joiner', ['cluster-join']);
    expect(parties({ local: true, operation: 'join-worker', accounts: [issuer, joiner] })).toBe('');
    expect(parties({ local: true, operation: 'join-worker', accounts: [issuer] })).toBe(
      'the policy binds no root account on node-w',
    );
    expect(
      parties({
        local: true,
        operation: 'join-worker',
        accounts: [issuer, binding('node-w', 'cluster-membership-joiner', [])],
      }),
    ).toMatch(/the root binding of node-w holds no executor action cluster-join/);
    expect(parties({ local: true, operation: 'join-worker', accounts: [joiner] })).toMatch(
      /the policy binds no root account on node-c/,
    );
  });
});

describe('the typed cluster actions of the executor', () => {
  const fingerprint = '16e54db1-0000-4000-8000-000000000001';
  const join = {
    operation: 'join-worker',
    topology: 'baremetal-kubeadm',
    nodeName: 'node-w',
    endpoint: '192.168.1.85:6443',
    caHash: `sha256:${'c'.repeat(64)}`,
    tokenId: 'abcdef',
    advertiseAddress: '',
    secretSha256: 'e'.repeat(64),
    kubernetesVersion: '1.33.12',
    crioVersion: '1.33.12',
  };

  it('takes a worker join by token id, secret digest, cluster endpoint and package pins only', () => {
    const contract = EXECUTOR_ACTIONS['cluster-join'];
    expect(contract.args(join)).toEqual([]);
    expect(contract.operations(join, { nodeId: 'node-w' }).map(({ operation }) => operation)).toEqual([
      'cluster.membership-join',
      'cluster.host',
    ]);
    expect(contract.args({ ...join, operation: 'bootstrap-control-plane' }).join()).toMatch(/operation is not/);
    expect(contract.args({ ...join, topology: 'lxd-k3s' }).join()).toMatch(/topology is not baremetal-kubeadm/);
    expect(contract.args({ ...join, kubernetesVersion: '' }).join()).toMatch(/kubernetesVersion is invalid/);
    expect(contract.args({ ...join, endpointHost: 'localhost.localdomain' }).join()).toMatch(/unknown fields/);
  });

  it('takes the preparation of a member with the package pins and no token, under the operations of a join', () => {
    const contract = EXECUTOR_ACTIONS['cluster-join'];
    const { topology, nodeName, kubernetesVersion, crioVersion } = join;
    const prepare = { operation: 'prepare-member', topology, nodeName, kubernetesVersion, crioVersion };
    expect(contract.args(prepare)).toEqual([]);
    expect(contract.operations(prepare, { nodeId: 'node-w' })).toEqual(contract.operations(join, { nodeId: 'node-w' }));
    expect(contract.args({ ...prepare, crioVersion: 'latest' }).join()).toMatch(/crioVersion is invalid/);
    expect(contract.args({ ...prepare, tokenId: 'abcdef' }).join()).toMatch(/unknown fields: tokenId/);
  });

  it('takes the leave of a worker with its node only, under the operations of a join', () => {
    const contract = EXECUTOR_ACTIONS['cluster-join'];
    const leave = { operation: 'leave-worker', topology: 'baremetal-kubeadm', nodeName: 'node-w' };
    expect(contract.args(leave)).toEqual([]);
    expect(contract.operations(leave, { nodeId: 'node-w' })).toEqual(contract.operations(join, { nodeId: 'node-w' }));
    expect(contract.args({ ...leave, tokenId: 'abcdef' }).join()).toMatch(/unknown fields: tokenId/);
    expect(contract.args({ ...leave, nodeName: 'NODE W' }).join()).toMatch(/nodeName/);
  });

  it('refuses a token in the arguments, a command string and a control-plane join with no address', () => {
    const contract = EXECUTOR_ACTIONS['cluster-join'];
    expect(contract.args({ ...join, token: 'abcdef.0123456789abcdef' }).join()).toMatch(/unknown fields: token/);
    expect(contract.args({ ...join, endpoint: 'kubeadm join 10.0.0.2:6443' }).join()).toMatch(/endpoint is invalid/);
    expect(contract.args({ ...join, operation: 'join-control-plane' }).join()).toMatch(/advertiseAddress/);
    expect(contract.args({ ...join, operation: 'reset' }).join()).toMatch(/operation is not/);
    const token = EXECUTOR_ACTIONS['cluster-token'];
    const issue = {
      stage: 'issue',
      nodeName: 'node-w',
      clusterFingerprint: fingerprint,
      controlPlane: false,
      tokenId: '',
    };
    expect(token.args(issue)).toEqual([]);
    expect(token.args({ ...issue, stage: 'revoke' }).join()).toMatch(/tokenId/);
    expect(token.args({ ...issue, stage: 'role' })).toEqual([]);
    expect(token.args({ ...issue, stage: 'role', controlPlane: true }).join()).toMatch(/for a worker only/);
    expect(token.args({ ...issue, stage: 'role', tokenId: 'abcdef' }).join()).toMatch(/tokenId/);
    expect(token.args({ ...issue, stage: 'remove' })).toEqual([]);
    expect(token.args({ ...issue, stage: 'remove', controlPlane: true }).join()).toMatch(/for a worker only/);
    expect(token.args({ ...issue, stage: 'label' }).join()).toMatch(/stage is not/);
    expect(token.args({ ...issue, clusterFingerprint: 'k3s' }).join()).toMatch(/clusterFingerprint/);
    expect(EXECUTOR_ACTIONS['cluster-member'].args({ nodeName: 'node-w', clusterFingerprint: fingerprint })).toEqual(
      [],
    );
  });

  it('gives the token to the issuer role and the join to the joiner role only', () => {
    expect(OPERATIONS['cluster.membership-token'].roles).toEqual([
      'infrastructure-operator',
      'cluster-membership-issuer',
    ]);
    expect(OPERATIONS['cluster.membership-join'].roles).toEqual([
      'infrastructure-operator',
      'cluster-membership-joiner',
    ]);
    expect(OPERATIONS['cluster.membership-read'].roles).not.toContain('cluster-membership-joiner');
    expect(OPERATIONS['cluster.membership-token'].roles).not.toContain('fleet-sync-operator');
  });
});

describe('the join checks of the authority', () => {
  const facts = {
    endpoint: '192.168.1.85:6443',
    kubeProxyEndpoint: '192.168.1.85:6443',
    certificateNames: ['kubernetes', 'localhost.localdomain', '10.96.0.1', '192.168.1.85'],
    versions: { apiServer: 'v1.33.12', clusterConfiguration: 'v1.33.12', packages: { 'cri-o': '1.33.12' } },
  };
  const management = { managementHost: '192.168.1.85' };

  it('takes the cluster-info endpoint at the management address that the certificate names', () => {
    expect(joinEndpointProblems(facts, management)).toEqual([]);
    expect(joinVersionsOf(facts)).toEqual({ kubernetesVersion: '1.33.12', crioVersion: '1.33.12', problems: [] });
  });

  it('refuses a loopback endpoint, a name the certificate lacks, a kube-proxy mismatch and another address', () => {
    const loopback = {
      ...facts,
      endpoint: 'localhost.localdomain:6443',
      kubeProxyEndpoint: 'localhost.localdomain:6443',
    };
    expect(joinEndpointProblems(loopback, management).join()).toMatch(/loopback name/);
    expect(joinEndpointProblems({ ...facts, certificateNames: ['kubernetes'] }, management).join()).toMatch(
      /certificate holds no name 192\.168\.1\.85/,
    );
    expect(
      joinEndpointProblems({ ...facts, kubeProxyEndpoint: 'localhost.localdomain:6443' }, management).join(),
    ).toMatch(/kube-proxy reaches/);
    expect(joinEndpointProblems(facts, { managementHost: '192.168.1.86' }).join()).toMatch(
      /not the management address/,
    );
    expect(joinEndpointProblems({ ...facts, endpoint: '' }, management).join()).toMatch(/cluster-info/);
  });

  it('refuses a cri-o of another minor release and an API server with no version', () => {
    const other = { versions: { apiServer: 'v1.33.12', packages: { 'cri-o': '1.32.4' } } };
    expect(joinVersionsOf(other).problems.join()).toMatch(/not of the minor release/);
    expect(joinVersionsOf({ versions: { packages: { 'cri-o': '1.33.12' } } }).problems.join()).toMatch(/no version/);
  });
});

describe('the WireGuard peer of a new node', () => {
  const hub = {
    address: '10.0.0.1/24',
    peers: [
      { id: 'homelab-a', address: '10.0.0.2', publicKey: 'K2' },
      { id: 'hp-envy', address: '10.0.0.3', publicKey: 'K3' },
      { id: 'asus-a15', address: '10.0.0.4', publicKey: 'K4' },
    ],
  };

  it('takes the lowest free tunnel address, and refuses a key, an address or an allowed IP of another peer', () => {
    expect(nextPeerAddressFactory(hub)).toBe('10.0.0.5');
    expect(peerConflictsFactory({ id: 'samsung', address: '10.0.0.5' }, hub.peers)).toEqual([]);
    expect(peerConflictsFactory({ id: 'samsung', address: '10.0.0.5', publicKey: 'K3' }, hub.peers)).toEqual([
      'peer hp-envy holds this public key',
    ]);
    expect(peerConflictsFactory({ id: 'samsung', address: '10.0.0.3' }, hub.peers).join()).toMatch(
      /peer hp-envy holds address 10\.0\.0\.3.*allowed IP 10\.0\.0\.3\/32 is of hp-envy/,
    );
    expect(peerConflictsFactory({ id: 'hp-envy', address: '10.0.0.3', publicKey: 'K3' }, hub.peers)).toEqual([]);
  });
});

describe('the source pair of a commissioning', () => {
  const set = {
    engine: { repository: 'owner/engine-control-private', branch: 'release', commit: 'a'.repeat(40) },
    enginePrivate: { repository: 'owner/engine-private', branch: 'release', commit: 'b'.repeat(40) },
    policy: { revision: 9, digest: 'c'.repeat(64) },
  };
  const synced = {
    branch: 'release',
    engine: { repository: set.engine.repository, commit: set.engine.commit },
    enginePrivate: { repository: set.enginePrivate.repository, commit: set.enginePrivate.commit },
    syncedAt: '2026-12-17T20:00:00.000Z',
  };
  const resolve = (options, last = () => synced) => {
    const calls = [];
    sourceSetOf(options, { deploymentSet: (given) => calls.push(given) && set, last });
    return calls[0];
  };

  it('records the pair of a converged sync only in the state root of this host, for root only', () => {
    const state = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-state-'));
    const before = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = state;
    try {
      expect(lastFleetSync()).toBe(null);
      recordFleetSync({ set, nodes: [{ nodeName: 'node-c' }, { nodeName: 'node-p' }], now: new Date(synced.syncedAt) });
      expect(lastFleetSync()).toEqual({ ...synced, policy: set.policy, nodes: ['node-c', 'node-p'] });
      const file = nodePath.join(state, 'underpost', 'fleet', 'last-sync.json');
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    } finally {
      if (before === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = before;
      fs.rmSync(state, { recursive: true, force: true });
    }
  });

  it('takes the channel and the pair of the last fleet sync when the operator pins none', () => {
    expect(resolve({ authorityAddress: '192.0.2.20' })).toEqual({
      authorityAddress: '192.0.2.20',
      branch: 'release',
      repoEngine: set.engine.repository,
      repoEnginePrivate: set.enginePrivate.repository,
      expectEngineHead: set.engine.commit,
      expectEnginePrivateHead: set.enginePrivate.commit,
    });
    const pinned = { branch: 'release', expectEngineHead: 'e'.repeat(40), expectEnginePrivateHead: 'f'.repeat(40) };
    expect(resolve(pinned)).toEqual(pinned);
  });

  it('refuses with no recorded sync, and with a channel the last sync did not send', () => {
    expect(() => resolve({}, () => null)).toThrow(/recorded no fleet sync: run node bin wireguard --sync first/);
    expect(() => resolve({ branch: 'canary' })).toThrow(/last fleet sync sent release, not canary/);
  });
});
