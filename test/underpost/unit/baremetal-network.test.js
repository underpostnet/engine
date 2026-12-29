// The bare-metal configuration and the MAAS management network: layered JSON configuration, the address of a node
// that MAAS reserves, the MAAS inventory of the fleet and the network normalizer. MAAS is a stub: nothing here reads
// or changes a real MAAS, host or node document.

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import {
  controllerAction,
  readDiagnostic,
  syncInventory,
} from '../../../packages/underpost-cli/src/cli/commissioning.js';
import { EXECUTOR_ACTIONS } from '../../../packages/underpost-cli/src/server/auth/executor-actions.js';
import { catalogDigest } from '../../../packages/underpost-cli/src/server/auth/operation-registry.js';
import { readSchema, schemaProblems } from '../../../packages/underpost-cli/src/server/runtime/json-schema.js';
import {
  BAREMETAL_CONF_EXAMPLE,
  SCHEMA_ROOT,
  deploymentProblems,
  deploymentWith,
  nodeProvisioningProblems,
  profileProblems,
  readDeploymentConfig,
  readWorkflowProfiles,
  resolveNodeConfig,
  trustProfileOf,
} from '../../../packages/underpost-cli/src/server/provisioning/baremetal-config.js';
import {
  addressPlanProblems,
  managementAddressChoiceOf,
  reservationOf,
  staticAddressOf,
  verifyManagementAddress,
} from '../../../packages/underpost-cli/src/server/provisioning/management-address.js';
import {
  fleetClassesOf,
  fleetInventoryOf,
  fleetResultsOf,
  inventoryPlanOf,
  macChoiceOf,
  newDiscoveriesOf,
} from '../../../packages/underpost-cli/src/server/provisioning/maas-inventory.js';
import {
  hardwareDifferences,
  hardwareReportOf,
  reportRequestOf,
} from '../../../packages/underpost-cli/src/server/provisioning/maas-hardware.js';
import {
  applicableChangesOf,
  convergedOf,
  networkPlanOf,
} from '../../../packages/underpost-cli/src/server/provisioning/network-normalizer.js';
import {
  ONBOARDING_STAGES,
  newCommissioningRecord,
  passStage,
  recordIntact,
} from '../../../packages/underpost-cli/src/server/provisioning/commissioning-record.js';
import {
  DEPLOYMENT,
  FLEET,
  NFS_ROOT_PROFILE,
  NFS_ROOT_PROVISIONING,
  NFS_TARGET_POLICY,
  PROFILES,
  PROVISIONING,
  resolvedOf,
  storagesOf,
} from '../support/provisioning-fixtures.js';
import { hardwareTextOf, machineOfReport } from '../support/maas-hardware.js';
import { shellHarness } from '../../support/shell-harness.js';
import { RUNTIME_IMAGE_BYTES } from '../../../packages/underpost-cli/src/server/provisioning/nfs-root.js';

const MAC = '00:00:5e:00:53:01';
const OTHER_MAC = '00:00:5e:00:53:02';
const { network } = DEPLOYMENT;

/** MAAS facts of the fixture subnet: MAAS 3.8, its dynamic range, no reservation and no discovery. */
const factsOf = (change = {}) => ({
  version: '3.8.1',
  subnets: [
    {
      id: 1,
      cidr: '192.0.2.0/24',
      gateway_ip: '192.0.2.1',
      dns_servers: ['192.0.2.53'],
      allow_dns: false,
      vlan: { id: 5001, vid: 0, fabric_id: 1, dhcp_on: true, primary_rack: 'rack01', external_dhcp: null },
    },
  ],
  ranges: [{ id: 3, type: 'dynamic', start_ip: '192.0.2.100', end_ip: '192.0.2.199', subnet: { id: 1 } }],
  reserved: [],
  used: [],
  free: [{ start: '192.0.2.2', end: '192.0.2.99', num_addresses: 98 }],
  discoveries: [],
  ...change,
});

describe('the JSON schema of a bare-metal document', () => {
  it('resolves a reference to another schema file and checks the subset of keywords it uses', () => {
    const node = readSchema(SCHEMA_ROOT, 'node.schema.json');
    expect(schemaProblems(node.properties.provisioning, PROVISIONING, 'p')).toEqual([]);
    const problems = schemaProblems(node.properties.provisioning, { ...PROVISIONING, extra: 1 }, 'p').join();
    expect(problems).toMatch(/p\.extra is not accepted/);
    const deployment = readSchema(SCHEMA_ROOT, 'deployment.schema.json');
    const port = { ...DEPLOYMENT, maas: { ...DEPLOYMENT.maas, bootstrapHttpServerPort: 80 } };
    expect(schemaProblems(deployment, port, 'd').join()).toMatch(/bootstrapHttpServerPort/);
    const authority = { ...DEPLOYMENT, network: { ...network, dhcpAuthority: 'router' } };
    expect(schemaProblems(deployment, authority, 'd').join()).toMatch(/dhcpAuthority/);
    const mac = { ...PROVISIONING, machine: { macAddresses: ['AA:BB'] } };
    expect(schemaProblems(node.properties.provisioning, mac, 'p').join()).toMatch(/macAddresses/);
  });
});

describe('the layered bare-metal configuration', () => {
  it('loads the generic profiles of the package by file name, each valid for its type', () => {
    const profiles = readWorkflowProfiles();
    expect(Object.keys(profiles).sort()).toEqual([
      'rocky9-amd64-chroot-nfs-uefi-pxe',
      'rocky9-amd64-iso-ram',
      NFS_ROOT_PROFILE,
      'rocky9-arm64-iso-ram',
    ]);
    for (const [id, profile] of Object.entries(profiles)) expect(profileProblems(profile), id).toEqual([]);
    const amd64 = PROFILES['rocky9-amd64-iso-ram'];
    expect(profileProblems(amd64)).toEqual([]);
    const { storage, ...noStorage } = amd64;
    expect(profileProblems(noStorage).join()).toMatch(/names its storage policy/);
    expect(profileProblems({ ...amd64, unknown: true }).join()).toMatch(/unknown is not accepted/);
    expect(profileProblems({ ...PROFILES[NFS_ROOT_PROFILE], storage }).join()).toMatch(/installs no disk/);
  });

  it('validates the example deployment of the package without engine-private, and names it when none exists', () => {
    expect(readDeploymentConfig({ file: BAREMETAL_CONF_EXAMPLE }).network.subnet).toBe('192.0.2.0/24');
    expect(() => readDeploymentConfig({ file: '/nonexistent/conf.baremetal.json' })).toThrow(
      /start from .*underpost\.baremetal\.config\.example\.json/,
    );
  });

  it('refuses an unknown profile, an overlapping address plan and a gateway inside a pool', () => {
    expect(deploymentProblems(DEPLOYMENT, PROFILES)).toEqual([]);
    expect(deploymentProblems({ ...DEPLOYMENT, profiles: ['rocky8'] }, PROFILES).join()).toMatch(/no profile/);
    const overlap = { ...network, dynamicRange: { start: '192.0.2.90', end: '192.0.2.199' } };
    expect(deploymentProblems({ ...DEPLOYMENT, network: overlap }, PROFILES).join()).toMatch(
      /MAAS reserves no address inside a dynamic range/,
    );
    expect(addressPlanProblems({ ...network, gateway: '192.0.2.60' }).join()).toMatch(/holds the gateway/);
    expect(addressPlanProblems({ ...network, subnet: '192.0.2.7/24' }).join()).toMatch(/no IPv4 network address/);
  });

  it('takes a dynamic range only from the DHCP authority maas', () => {
    const { dynamicRange, ...rest } = network;
    const external = { ...rest, dhcpAuthority: 'external', reservations: { start: '192.0.2.50', end: '192.0.2.254' } };
    expect(deploymentProblems({ ...DEPLOYMENT, network: external }, PROFILES)).toEqual([]);
    expect(deploymentProblems({ ...DEPLOYMENT, network: { ...external, dynamicRange } }, PROFILES)).toContain(
      'conf.baremetal.network.dynamicRange is not accepted: the DHCP authority is external',
    );
    expect(deploymentProblems({ ...DEPLOYMENT, network: rest }, PROFILES)).toEqual([
      'conf.baremetal.network.dhcpAuthority maas needs network.dynamicRange',
    ]);
  });

  it('resolves many nodes from one profile, each with its own node digest and the values of the deployment', () => {
    const first = resolveNodeConfig({
      nodeId: 'a',
      provisioning: PROVISIONING,
      deployment: DEPLOYMENT,
      profiles: PROFILES,
    });
    const other = {
      ...PROVISIONING,
      machine: { macAddresses: [OTHER_MAC] },
      network: { managementAddress: '192.0.2.51' },
    };
    const second = resolveNodeConfig({ nodeId: 'b', provisioning: other, deployment: DEPLOYMENT, profiles: PROFILES });
    expect(first.profileId).toBe(second.profileId);
    expect(first.digests.profile).toBe(second.digests.profile);
    expect(first.digests.node).not.toBe(second.digests.node);
    expect(first.config.system).toEqual({ timezone: 'America/Santiago', keyboard: 'es' });
    expect(first.sources['system.timezone']).toBe('deployment');
    const bare = { ...DEPLOYMENT, system: undefined };
    const fallback = resolveNodeConfig({
      nodeId: 'a',
      provisioning: PROVISIONING,
      deployment: bare,
      profiles: PROFILES,
    });
    expect(fallback.config.system).toEqual({ timezone: 'UTC', keyboard: 'us' });
    expect(fallback.sources['system.timezone']).toBe('profile');
    expect(first.config.controller).toEqual({ nodeId: 'node-p', bootstrapHttpServerPort: 8888 });
  });

  it('refuses a disabled profile, a missing status, an install with no approval and a fleet conflict', () => {
    const problems = (provisioning, fleet = []) =>
      nodeProvisioningProblems({ nodeId: 'a', provisioning, deployment: DEPLOYMENT, profiles: PROFILES, fleet }).join();
    expect(problems(PROVISIONING)).toBe('');
    const onArm = { nodeId: 'a', architecture: 'arm64', provisioning: PROVISIONING };
    expect(nodeProvisioningProblems({ ...onArm, deployment: DEPLOYMENT, profiles: PROFILES })).toEqual([
      "a is arm64, its workflow 'rocky9-amd64-iso-ram' is amd64",
    ]);
    const disabled = { ...DEPLOYMENT, profiles: [NFS_ROOT_PROFILE] };
    expect(
      nodeProvisioningProblems({
        nodeId: 'a',
        provisioning: PROVISIONING,
        deployment: disabled,
        profiles: PROFILES,
      }).join(),
    ).toMatch(/which conf\.baremetal does not enable/);
    const { workflowStatus, ...noStatus } = PROVISIONING;
    expect(workflowStatus).toBe('verified');
    expect(problems(noStatus)).toMatch(/no workflowStatus/);
    expect(problems({ ...PROVISIONING, disk: {} })).toMatch(/explicit disk\.action wipe-and-install/);
    expect(problems({ ...PROVISIONING, workflowStatus: 'incomplete', disk: {} })).toBe('');
    const fleet = [
      { nodeId: 'b', provisioning: { ...PROVISIONING, machine: { macAddresses: [MAC], maasSystemId: 'abcd12' } } },
    ];
    const mine = { ...PROVISIONING, machine: { macAddresses: [MAC], maasSystemId: 'abcd12' } };
    const found = problems(mine, fleet);
    expect(found).toMatch(/00:00:5e:00:53:01 is a MAC of a and of b/);
    expect(found).toMatch(/192\.0\.2\.50 is the management address of a and of b/);
    expect(found).toMatch(/MAAS machine abcd12 is a and b/);
    const { workflow, ...noWorkflow } = noStatus;
    expect(workflow).toBe('rocky9-amd64-iso-ram');
    expect(() =>
      resolveNodeConfig({ nodeId: 'a', provisioning: noWorkflow, deployment: DEPLOYMENT, profiles: PROFILES }),
    ).toThrow(/names no provisioning\.workflow profile/);
  });

  it('keeps the hardware boot adapter out of the generic profiles, and pins the firmware of the RPi4 one', () => {
    const generic = PROFILES['rocky9-arm64-iso-ram'];
    expect(generic).toMatchObject({ type: 'iso-ram', architecture: 'arm64' });
    expect(generic).not.toHaveProperty('boot');
    expect(generic).not.toHaveProperty('rootfs');
    expect(JSON.stringify(generic)).not.toMatch(/x86_64|pftf|RPi/i);
    const { boot, rootfs } = PROFILES[NFS_ROOT_PROFILE];
    expect(boot.adapter).toBe('pftf-rpi4-uefi');
    const pin = (firmware) => profileProblems({ ...PROFILES[NFS_ROOT_PROFILE], boot: { ...boot, firmware } }).join();
    expect(pin(boot.firmware)).toBe('');
    expect(pin({ ...boot.firmware, sha256: '' })).toMatch(/firmware\.sha256/);
    expect(pin({ ...boot.firmware, url: 'http://example.org/f.zip' })).toMatch(/firmware\.url/);
    expect(profileProblems({ ...generic, boot }).join()).toMatch(/no boot adapter/);
    expect(profileProblems({ ...PROFILES[NFS_ROOT_PROFILE], boot: undefined }).join()).toMatch(/boot is not object/);
    expect(profileProblems({ ...PROFILES[NFS_ROOT_PROFILE], rootfs: { ...rootfs, server: 'x' } }).join()).toMatch(
      /server is not accepted/,
    );
  });

  it('changes a field of the policy by its path, and leaves the value it got', () => {
    const { deployment, changes } = deploymentWith(DEPLOYMENT, {
      'maas/controller': 'node-c',
      'maas/bootstrapHttpServerPort': '9000',
      'network/dnsServers': '["192.0.2.1"]',
      'nfsTargets/node-x.lan': '{"/srv/nfs-root":{"exportRoot":"/srv/nfs-root/exports"}}',
      'network/dynamicRange': '',
      'network/gateway': DEPLOYMENT.network.gateway,
    });
    expect(deployment.maas).toMatchObject({ controller: 'node-c', bootstrapHttpServerPort: 9000 });
    expect(deployment.network.dnsServers).toEqual(['192.0.2.1']);
    expect(deployment.network).not.toHaveProperty('dynamicRange');
    expect(deployment.nfsTargets['node-x.lan']).toEqual({ '/srv/nfs-root': { exportRoot: '/srv/nfs-root/exports' } });
    expect(DEPLOYMENT.network).toHaveProperty('dynamicRange');
    expect(changes.map(({ path }) => path)).not.toContain('network/gateway');
    expect(changes).toContainEqual({ path: 'maas/controller', before: DEPLOYMENT.maas.controller, after: 'node-c' });
    expect(changes).toContainEqual({
      path: 'network/dynamicRange',
      before: DEPLOYMENT.network.dynamicRange,
      after: null,
    });
    for (const path of ['', 'maas//controller', '__proto__/x', 'maas/'])
      expect(() => deploymentWith(DEPLOYMENT, { [path]: 'x' }), path).toThrow(/is no path of a field/);
    expect(() => deploymentWith(DEPLOYMENT, { 'maas/controller/id': 'x' })).toThrow(/holds no fields/);
  });

  it('writes the policy only with --apply, and never one that is not valid', async () => {
    const { default: Underpost } = await import('../../../packages/underpost-cli/src/index.js');
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-policy-'));
    const file = nodePath.join(root, 'conf.baremetal.json');
    const before = `${JSON.stringify(DEPLOYMENT, null, 2)}\n`;
    fs.writeFileSync(file, before);
    const log = console.log;
    console.log = () => {};
    const set = async (configSet, apply) =>
      Underpost.baremetal.setDeploymentConfig({ configSet, apply, baremetalConfig: file });
    try {
      expect(await set({ 'maas/controller': 'node-c' })).toMatchObject({
        written: false,
        changes: [{ after: 'node-c' }],
      });
      await expect(set({ 'maas/controler': 'node-c' }, true)).rejects.toThrow(/would not be valid: .*controler/);
      await expect(set({ 'network/dynamicRange': '' }, true)).rejects.toThrow(/needs network.dynamicRange/);
      for (const limit of ['fast', '0'])
        await expect(set({ 'network/downloadLimitMbit': limit }, true)).rejects.toThrow(/downloadLimitMbit/);
      expect(await set({ 'network/downloadLimitMbit': '30' })).toMatchObject({ changes: [{ after: 30 }] });
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
      expect(await set({ 'maas/controller': 'node-c' }, true)).toMatchObject({ written: true });
      expect(readDeploymentConfig({ file, profiles: PROFILES }).maas.controller).toBe('node-c');
      expect(await set({ 'maas/controller': 'node-c' }, true)).toMatchObject({ written: false, changes: [] });
      expect(fs.readdirSync(root)).toEqual(['conf.baremetal.json']);
    } finally {
      console.log = log;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('resolves the boot service and the NFS target of an NFS root as two endpoints, each with its source', () => {
    const { config, sources } = resolvedOf({ provisioning: NFS_ROOT_PROVISIONING });
    expect(config.controller.nodeId).toBe('node-p');
    expect(config.boot.service).toEqual({ nodeId: 'node-p', address: '192.0.2.10' });
    expect(config.rootfs.storage).toEqual({
      kind: 'nfs',
      nodeId: 'node-n',
      address: '192.0.2.30',
      runtimeBytes: RUNTIME_IMAGE_BYTES,
      ...NFS_TARGET_POLICY,
    });
    expect(sources).toMatchObject({
      'rootfs.storage.nodeId': 'node',
      'rootfs.storage.address': 'topology',
      'rootfs.storage.mountPoint': 'node',
      'rootfs.storage.exportRoot': 'deployment',
      'rootfs.storage.runtimeBytes': 'default',
      'boot.service.nodeId': 'deployment',
      'boot.service.address': 'topology',
      'boot.networkMode': 'default',
    });
  });

  it('takes the TFTP address of the policy before the address of its host, and warns about a workstation', () => {
    const maas = { ...DEPLOYMENT.maas, tftpAddress: '192.0.2.77' };
    const fleet = [{ ...FLEET[0], role: 'workstation', managementHost: '' }, FLEET[1]];
    const { config, sources, warnings } = resolvedOf({
      provisioning: NFS_ROOT_PROVISIONING,
      deployment: { ...DEPLOYMENT, maas },
      fleet,
    });
    expect(config.boot.service).toEqual({ nodeId: 'node-p', address: '192.0.2.77' });
    expect(config.boot.tftpPrefix).toBe('underpost/node-w/');
    expect(config.boot.staticNetwork).toBeNull();
    expect(sources['boot.service.address']).toBe('deployment');
    expect(warnings).toEqual([expect.stringMatching(/TFTP server is the workstation node-p .* only while it is on/)]);
    expect(() => resolvedOf({ provisioning: NFS_ROOT_PROVISIONING, fleet })).toThrow(
      /give conf\.baremetal\.maas\.tftpAddress/,
    );
  });

  it('gives a static boot network the address of the node, and a gateway only for a TFTP server on another subnet', () => {
    const { dynamicRange, ...network } = DEPLOYMENT.network;
    const deployment = { ...DEPLOYMENT, network: { ...network, dhcpAuthority: 'external' } };
    const provisioning = { ...NFS_ROOT_PROVISIONING, boot: { networkMode: 'static' } };
    const { config, warnings } = resolvedOf({ provisioning, deployment });
    expect(config.boot.staticNetwork).toEqual({ address: '192.0.2.50', netmask: '255.255.255.0', gateway: '' });
    expect(warnings.join()).toMatch(/DHCP server of 192\.0\.2\.0\/24 is external/);
    const away = { ...deployment, maas: { ...DEPLOYMENT.maas, tftpAddress: '198.51.100.7' } };
    expect(resolvedOf({ provisioning, deployment: away }).config.boot.staticNetwork.gateway).toBe('192.0.2.1');
    expect(() => resolvedOf({ provisioning })).toThrow(/static needs dhcpAuthority external/);
    expect(() => resolvedOf({ provisioning: NFS_ROOT_PROVISIONING, deployment })).toThrow(
      /dhcp needs dhcpAuthority maas/,
    );
  });

  it('runs an AMD64 machine on the same NFS root engine, with no firmware, no EEPROM and no board model', () => {
    const provisioning = {
      ...NFS_ROOT_PROVISIONING,
      workflow: 'rocky9-amd64-chroot-nfs-uefi-pxe',
      machine: { macAddresses: [MAC] },
    };
    const deployment = { ...DEPLOYMENT, profiles: [provisioning.workflow] };
    const { config } = resolvedOf({ provisioning, deployment });
    expect(config).toMatchObject({ architecture: 'amd64', boot: { adapter: 'uefi-pxe', networkMode: 'dhcp' } });
    expect(config.rootfs.storage).toEqual(resolvedOf({ provisioning: NFS_ROOT_PROVISIONING }).config.rootfs.storage);
  });

  it.each([
    ['no target', { provisioning: { rootfs: undefined } }, /names its node in provisioning\.rootfs\.storage/],
    ['a target the policy does not permit', { deployment: { nfsTargets: {} } }, /permits no NFS root on 'node-n'/],
    [
      'a storage the target does not have',
      { provisioning: { rootfs: { storage: { kind: 'nfs', targetNode: 'node-n', mountPoint: '/srv/other' } } } },
      /permits no NFS root on 'node-n' at \/srv\/other/,
    ],
    [
      'no storage of its target',
      { provisioning: { rootfs: { storage: { kind: 'nfs', targetNode: 'node-n' } } } },
      /names its storage in .*mountPoint: declare it with --configure/,
    ],
    ['a target out of the fleet', { fleet: [FLEET[0]] }, /'node-n' is no node of the fleet/],
    ['a target in commissioning', { target: { lifecycle: 'commissioning' } }, /is in commissioning, not in service/],
    ['a control-plane target', { target: { role: 'control' } }, /node-n .*worker/],
    ['a target with no capability', { target: { capabilities: [] } }, /holds no nfs-root-storage capability/],
    ['a target with no address', { target: { managementHost: '' } }, /names no IPv4 managementHost/],
    [
      'no boot service',
      { deployment: { maas: { controller: 'node-p', bootstrapHttpServerPort: 8888 } } },
      /bootService/,
    ],
    ['a local disk', { provisioning: { disk: { byId: '/dev/disk/by-id/usb-fixture' } } }, /has no local disk/],
    ['a boot service with no MAAS', { service: { capabilities: [] } }, /holds no baremetal-provisioning capability/],
    ['another model', { provisioning: { machine: { macAddresses: [MAC], model: 'Raspberry Pi 5' } } }, /Pi 5/],
    ['a node id over the EEPROM prefix', { nodeId: 'a-node-name-of-more-than-20' }, /takes 32: use a shorter node id/],
  ])('refuses an NFS root with %s before a plan', (_, change, refusal) => {
    const { nodeId = 'node-w', provisioning, deployment, fleet, target, service } = change;
    const nodes = fleet ?? [
      { ...FLEET[0], ...service },
      { ...FLEET[1], ...target },
    ];
    expect(() =>
      resolvedOf({
        nodeId,
        provisioning: JSON.parse(JSON.stringify({ ...NFS_ROOT_PROVISIONING, ...provisioning })),
        deployment: { ...DEPLOYMENT, ...deployment },
        fleet: nodes,
      }),
    ).toThrow(refusal);
  });

  const OTHER_STORAGE = {
    ...NFS_TARGET_POLICY,
    device: '/dev/disk/by-id/ata-Other',
    serial: 'S2',
    mountPoint: '/srv/nfs-root-2',
    exportRoot: '/srv/nfs-root-2/exports',
  };

  it('binds each node to its own storage of one target', () => {
    const deployment = { ...DEPLOYMENT, nfsTargets: { 'node-n': storagesOf(NFS_TARGET_POLICY, OTHER_STORAGE) } };
    expect(deploymentProblems(deployment, PROFILES)).toEqual([]);
    for (const storage of [NFS_TARGET_POLICY, OTHER_STORAGE]) {
      const { mountPoint } = storage;
      const provisioning = {
        ...NFS_ROOT_PROVISIONING,
        rootfs: { storage: { kind: 'nfs', targetNode: 'node-n', mountPoint } },
      };
      expect(resolvedOf({ provisioning, deployment }).config.rootfs.storage).toMatchObject(storage);
    }
  });

  it.each([
    ['an export root out of its mount', { exportRoot: '/home/exports' }, /is not on its mount/],
    ['one device at two mounts', { device: NFS_TARGET_POLICY.device }, /name one device/],
    [
      'a mount below another one',
      { mountPoint: '/srv/nfs-root/disk', exportRoot: '/srv/nfs-root/disk/exports' },
      /is below the mount \/srv\/nfs-root/,
    ],
  ])('refuses %s of one target', (_, change, refusal) => {
    const nfsTargets = { 'node-n': storagesOf(NFS_TARGET_POLICY, { ...OTHER_STORAGE, ...change }) };
    expect(deploymentProblems({ ...DEPLOYMENT, nfsTargets }, PROFILES).join()).toMatch(refusal);
  });

  it('gives the trust profile of the type and the isolation of the network', () => {
    expect(trustProfileOf('iso-ram', 'shared-lan')).toBe('signed-ipxe');
    expect(trustProfileOf('chroot-container', 'shared-lan')).toBe('restricted-lan-ip-filtered');
    expect(trustProfileOf('chroot-container', 'isolated')).toBe('isolated-network');
  });
});

describe('the management address of a node', () => {
  it('keeps the address of the node document, then the operator, the reservation, the observation, then MAAS', () => {
    const pick = (args) => managementAddressChoiceOf({ facts: factsOf(), network, macAddress: MAC, ...args });
    expect(pick({ current: '192.0.2.91' })).toEqual({ address: '192.0.2.91', source: 'node-document', problems: [] });
    expect(pick({ requested: '192.0.2.60' })).toMatchObject({ address: '192.0.2.60', source: 'operator' });
    expect(pick({ current: '192.0.2.91', requested: '192.0.2.60' }).problems.join()).toMatch(
      /--management-ip 192\.0\.2\.60 is not 192\.0\.2\.91/,
    );
    const reserved = factsOf({ reserved: [{ id: 7, ip: '192.0.2.70', mac_address: MAC }] });
    expect(managementAddressChoiceOf({ facts: reserved, network, macAddress: MAC })).toMatchObject({
      address: '192.0.2.70',
      source: 'maas-reservation',
    });
    const observed = factsOf({ discoveries: [{ ip: '192.0.2.72', mac_address: MAC }] });
    expect(managementAddressChoiceOf({ facts: observed, network, macAddress: MAC })).toMatchObject({
      address: '192.0.2.72',
      source: 'maas-observed',
    });
    expect(pick({})).toMatchObject({ address: '192.0.2.50', source: 'maas-free' });
  });

  it('refuses an address where MAAS observed another machine, also with its own reservation', () => {
    const facts = factsOf({
      reserved: [{ id: 7, ip: '192.0.2.70', mac_address: MAC }],
      discoveries: [{ ip: '192.0.2.70', mac_address: OTHER_MAC, last_seen: '2026-12-25' }],
    });
    const node = { facts, network, nodeId: 'node-w', macAddress: MAC, address: '192.0.2.70' };
    expect(reservationOf(node).problems.join()).toMatch(
      /observed \S+ at 192\.0\.2\.70 \(2026-12-25\): another machine/,
    );
    expect(reservationOf({ ...node, live: true }).problems).toEqual([]);
  });

  it('takes the next free address of the pool when the first one belongs to another node', () => {
    const taken = factsOf({ discoveries: [{ ip: '192.0.2.51', mac_address: OTHER_MAC }] });
    const fleet = [{ nodeId: 'hp', address: '192.0.2.50' }];
    expect(managementAddressChoiceOf({ facts: taken, network, macAddress: MAC, fleet })).toMatchObject({
      address: '192.0.2.52',
      source: 'maas-free',
    });
    const full = factsOf({ free: [{ start: '192.0.2.2', end: '192.0.2.49' }] });
    expect(managementAddressChoiceOf({ facts: full, network, macAddress: MAC }).problems.join()).toMatch(
      /no free address in the reservation pool/,
    );
  });

  it('reserves a free address of the pool, and keeps the reservation of the same MAC', () => {
    const fresh = reservationOf({
      facts: factsOf(),
      network,
      nodeId: 'node-w',
      macAddress: MAC,
      address: '192.0.2.50',
    });
    expect(fresh).toMatchObject({
      problems: [],
      reservation: null,
      reserve: { ip: '192.0.2.50', macAddress: MAC, subnet: 1, comment: 'underpost:node-w' },
    });
    const held = reservationOf({
      facts: factsOf({ reserved: [{ id: 7, ip: '192.0.2.50', mac_address: MAC }] }),
      network,
      nodeId: 'node-w',
      macAddress: MAC,
      address: '192.0.2.50',
    });
    expect(held).toMatchObject({ problems: [], reserve: null, reservation: { id: 7, ip: '192.0.2.50' } });
  });

  it('refuses an address in the dynamic range, outside the pool, held or reserved by another MAC, and an old MAAS', () => {
    const problems = (address, change = {}, extra = {}) =>
      reservationOf({
        facts: factsOf(change),
        network,
        nodeId: 'node-w',
        macAddress: MAC,
        address,
        ...extra,
      }).problems.join();
    expect(problems('192.0.2.150')).toMatch(/is not in the reservation pool/);
    expect(problems('192.0.2.150')).toMatch(/inside the dynamic range 192\.0\.2\.100-192\.0\.2\.199 of MAAS/);
    expect(problems('192.0.2.50', { reserved: [{ id: 8, ip: '192.0.2.50', mac_address: OTHER_MAC }] })).toMatch(
      /MAAS reserves 192\.0\.2\.50 for 00:00:5e:00:53:02/,
    );
    expect(problems('192.0.2.50', { reserved: [{ id: 9, ip: '192.0.2.60', mac_address: MAC }] })).toMatch(
      /one MAC has one management address/,
    );
    expect(
      problems('192.0.2.50', {
        used: [{ ip: '192.0.2.50', alloc_type_name: 'Sticky', node_summary: { hostname: 'tv' } }],
      }),
    ).toMatch(/MAAS holds 192\.0\.2\.50 \(Sticky by tv\)/);
    const observed = {
      used: [{ ip: '192.0.2.50', alloc_type_name: 'Discovered' }],
      discoveries: [{ ip: '192.0.2.50', mac_address: MAC }],
    };
    expect(problems('192.0.2.50', observed)).toBe('');
    expect(problems('192.0.2.50', {}, { fleet: [{ nodeId: 'hp', address: '192.0.2.50' }] })).toMatch(
      /is the management address of hp/,
    );
    expect(problems('192.0.2.50', { version: '3.5.4' })).toMatch(/needs MAAS 3\.6 or later/);
    expect(problems('192.0.2.50', { reserved: null })).toMatch(/has no IP\/MAC reservation/);
    expect(problems('192.0.2.50', { subnets: [] })).toMatch(/manages 0 subnets/);
  });

  it('verifies a reservation before a plan and makes none; a firmware boot also needs the DHCP of MAAS', () => {
    const maasOf = (facts) => (command) =>
      ({
        'subnets read': facts.subnets,
        'reserved-ips read': facts.reserved,
        'version read': { version: facts.version },
        'ipranges read': facts.ranges,
        'subnet ip-addresses 1 with_username=false': facts.used,
        'subnet unreserved-ip-ranges 1': facts.free,
        'discoveries read': facts.discoveries,
      })[command];
    const args = { nodeId: 'node-w', network, macAddress: MAC, address: '192.0.2.50' };
    expect(verifyManagementAddress({ maas: maasOf(factsOf()), ...args }).problems.join()).toMatch(
      /run --maas-reconcile first/,
    );
    const reserved = factsOf({ reserved: [{ id: 7, ip: '192.0.2.50', mac_address: MAC }] });
    expect(verifyManagementAddress({ maas: maasOf(reserved), ...args })).toMatchObject({
      problems: [],
      network: { address: '192.0.2.50', subnet: { id: 1 }, reservation: { id: 7 }, maasVersion: '3.8.1' },
    });
    const off = structuredClone(reserved);
    off.subnets[0].vlan.dhcp_on = false;
    expect(verifyManagementAddress({ maas: maasOf(off), ...args }).problems).toEqual([]);
    expect(verifyManagementAddress({ maas: maasOf(off), ...args, networkMode: 'dhcp' }).problems.join()).toMatch(
      /MAAS DHCP is off/,
    );
    const external = { ...args, network: { ...network, dhcpAuthority: 'external' } };
    expect(verifyManagementAddress({ maas: maasOf(off), ...external }).problems).toEqual([]);
    expect(verifyManagementAddress({ maas: maasOf(reserved), ...external, networkMode: 'dhcp' }).problems).toEqual([
      'the boot network mode dhcp needs dhcpAuthority maas, and the DHCP authority of 192.0.2.0/24 is external',
    ]);
    expect(verifyManagementAddress({ maas: maasOf(off), ...external, networkMode: 'static' }).problems).toEqual([]);
  });

  it('gives the static configuration of the address from the management network', () => {
    expect(staticAddressOf({ address: '192.0.2.50', network })).toEqual({
      address: '192.0.2.50',
      prefix: 24,
      netmask: '255.255.255.0',
      gateway: '192.0.2.1',
      dnsServers: ['192.0.2.53'],
    });
  });
});

describe('the MAAS inventory of the fleet', () => {
  const nodes = [
    {
      nodeName: 'node-p',
      role: 'workstation',
      peerId: 'peer-p',
      provisioning: { machine: { macAddresses: [] }, disk: {}, network: {} },
    },
    {
      nodeName: 'hp',
      role: 'worker',
      peerId: 'peer-hp',
      provisioning: {
        workflow: 'rocky9-amd64-iso-ram',
        workflowStatus: 'incomplete',
        machine: { macAddresses: [] },
        disk: {},
        network: {},
      },
    },
    { nodeName: 'new', role: 'worker', peerId: 'peer-new', provisioning: PROVISIONING },
    { nodeName: 'cp', role: 'control', peerId: 'peer-cp' },
    { nodeName: 'hub', role: 'hub' },
  ];
  const topology = {
    '198.51.100.1': {
      peers: [
        { id: 'peer-hp', managementHost: '192.0.2.91' },
        { id: 'peer-cp', managementHost: '192.0.2.85' },
      ],
    },
  };
  const entries = fleetInventoryOf({ nodes, topology, deployment: DEPLOYMENT });
  const hp = entries.find(({ nodeId }) => nodeId === 'hp');
  const fleet = entries.map(({ nodeId, address, macAddresses }) => ({ nodeId, address, macAddresses }));
  const onboard = (facts, machines = [], change = {}) =>
    inventoryPlanOf({
      entry: hp,
      mode: 'onboard',
      facts,
      machines,
      deployment: DEPLOYMENT,
      profiles: PROFILES,
      fleet,
      ...change,
    });
  const seen = factsOf({
    discoveries: [{ ip: '192.0.2.91', mac_address: 'A0:00:5E:00:53:91' }],
    used: [{ ip: '192.0.2.91', alloc_type_name: 'Discovered' }],
  });

  it('takes the physical nodes with a provisioning section, and the live address of their peer', () => {
    expect(entries.map(({ nodeId }) => nodeId)).toEqual(['hp', 'new']);
    expect(hp).toMatchObject({ address: '192.0.2.91', addressSource: 'wireguard-peer', workflowStatus: 'incomplete' });
    expect(entries[1]).toMatchObject({ address: '192.0.2.50', addressSource: 'node-document', macAddresses: [MAC] });
  });

  it('onboards a live node as a deployed machine with the reservation of its live address, never a commissioning', () => {
    const plan = onboard(seen);
    expect(plan).toMatchObject({
      problems: [],
      macAddress: 'a0:00:5e:00:53:91',
      macSource: 'maas-observed',
      address: '192.0.2.91',
      addressSource: 'wireguard-peer',
      machine: { action: 'create' },
      reservation: { action: 'create' },
    });
    expect(plan.commands).toEqual([
      'machines create architecture=amd64/generic mac_addresses=a0:00:5e:00:53:91 hostname=hp power_type=manual deployed=true',
      'reserved-ips create ip=192.0.2.91 mac_address=a0:00:5e:00:53:91 subnet=1 comment=underpost:hp',
    ]);
    expect(plan.commands.join()).not.toMatch(/commission|delete|release|deploy |power_on/);
  });

  it('plans nothing for a node MAAS already holds, and stops at a conflicting machine', () => {
    const machine = {
      system_id: 'hpx7k2',
      hostname: 'hp',
      status_name: 'Deployed',
      boot_interface: { mac_address: 'a0:00:5e:00:53:91' },
    };
    const held = { ...seen, reserved: [{ id: 31, ip: '192.0.2.91', mac_address: 'a0:00:5e:00:53:91' }] };
    expect(onboard(held, [machine])).toMatchObject({
      problems: [],
      commands: [],
      machine: { action: 'unchanged', systemId: 'hpx7k2' },
    });
    expect(onboard(seen, [{ ...machine, hostname: 'other' }]).problems.join()).toMatch(/is 'other', not hp/);
    expect(onboard(seen, [machine, { ...machine, system_id: 'dup001' }]).problems.join()).toMatch(
      /2 MAAS machines hold/,
    );
    expect(onboard(seen, [{ ...machine, boot_interface: { mac_address: OTHER_MAC } }]).problems.join()).toMatch(
      /MAAS machine 'hp' \(hpx7k2\) has no MAC/,
    );
    const commission = inventoryPlanOf({
      entry: entries[1],
      mode: 'commission',
      facts: factsOf(),
      machines: [
        { system_id: 'new001', hostname: 'new', status_name: 'Commissioning', boot_interface: { mac_address: MAC } },
      ],
      deployment: DEPLOYMENT,
      profiles: PROFILES,
      fleet,
    });
    expect(commission.problems.join()).toMatch(/MAAS holds machine new001 for its own lifecycle/);
  });

  it('replaces a record with the status of another lifecycle, and keeps the reservation', () => {
    const HP_MAC = 'a0:00:5e:00:53:91';
    const facts = { ...seen, reserved: [{ id: 31, ip: '192.0.2.91', mac_address: HP_MAC }] };
    const planOf = (mode, status, { maasSystemId = 'old001', machines = [] } = {}) =>
      inventoryPlanOf({
        entry: { ...hp, address: '192.0.2.91', addressSource: 'node-document', macAddresses: [HP_MAC], maasSystemId },
        mode,
        facts,
        machines: [
          { system_id: 'old001', hostname: 'hp', status_name: status, boot_interface: { mac_address: HP_MAC } },
          ...machines,
        ],
        deployment: DEPLOYMENT,
        profiles: PROFILES,
        fleet,
      });
    const created = (option, deletion = '') => [
      `machine delete old001${deletion}`,
      `machines create architecture=amd64/generic mac_addresses=${HP_MAC} hostname=hp power_type=manual ${option}`,
    ];
    for (const status of ['New', 'Ready'])
      expect(planOf('onboard', status)).toMatchObject({
        problems: [],
        machine: { action: 'replace', status },
        reservation: { action: 'unchanged' },
        commands: created('deployed=true'),
      });
    expect(planOf('commission', 'Deployed').commands).toEqual(created('commission=false', ' force=true'));
    expect(planOf('commission', 'New').commands).toEqual([]);
    expect(planOf('onboard', 'Deployed').commands).toEqual([]);
    for (const status of ['Testing', 'Broken'])
      expect(planOf('onboard', status)).toMatchObject({ commands: [], problems: [expect.stringContaining(status)] });

    // A run that stopped after the replacement left the old system id in the node document.
    expect(planOf('onboard', 'Deployed', { maasSystemId: 'gone01' })).toMatchObject({ problems: [], commands: [] });
    const other = { system_id: 'oth001', hostname: 'other', boot_interface: { mac_address: OTHER_MAC } };
    expect(planOf('onboard', 'New', { maasSystemId: 'oth001', machines: [other] })).toMatchObject({
      commands: [],
      problems: [expect.stringMatching(/names MAAS machine oth001, which has no MAC/)],
    });
  });

  it('gives the record and the reservation of a node to commission the corrected MAC of its document', () => {
    const [, node] = entries;
    const record = {
      system_id: 'new001',
      hostname: 'new',
      status_name: 'New',
      boot_interface: { mac_address: OTHER_MAC },
    };
    const reserved = { id: 5, ip: '192.0.2.50', mac_address: OTHER_MAC, comment: 'underpost:new' };
    const planOf = ({ mode = 'commission', maasSystemId = 'new001', machines = [record], held = [reserved] } = {}) =>
      inventoryPlanOf({
        entry: { ...node, maasSystemId },
        mode,
        facts: factsOf({ reserved: held }),
        machines,
        deployment: DEPLOYMENT,
        profiles: PROFILES,
        fleet,
      });
    const create = `machines create architecture=amd64/generic mac_addresses=${MAC} hostname=new power_type=manual commission=false`;
    const reserve = `reserved-ips create ip=192.0.2.50 mac_address=${MAC} subnet=1 comment=underpost:new`;
    expect(planOf()).toMatchObject({
      problems: [],
      machine: { action: 'replace', systemId: 'new001' },
      reservation: { action: 'replace' },
      commands: ['machine delete new001 force=true', create, 'reserved-ip delete 5', reserve],
    });

    // Each step of a stopped run continues.
    expect(planOf({ machines: [] }).commands).toEqual([create, 'reserved-ip delete 5', reserve]);
    const corrected = { ...record, system_id: 'new002', boot_interface: { mac_address: MAC } };
    expect(planOf({ machines: [corrected] }).commands).toEqual(['reserved-ip delete 5', reserve]);
    expect(planOf({ machines: [corrected], held: [] }).commands).toEqual([reserve]);
    const done = { machines: [corrected], held: [{ ...reserved, id: 6, mac_address: MAC }] };
    expect(planOf(done)).toMatchObject({ problems: [], commands: [] });

    // A record or a reservation that is not of this node stays, and so does each one of a live node.
    for (const [change, problem] of [
      [{ maasSystemId: '' }, /'new' \(new001\) has no MAC/],
      [{ machines: [{ ...record, status_name: 'Deploying' }] }, /'new' \(new001\) has no MAC/],
      [{ held: [{ ...reserved, comment: '' }] }, new RegExp(`MAAS reserves 192\\.0\\.2\\.50 for ${OTHER_MAC}`)],
      [{ mode: 'onboard' }, new RegExp(`MAAS reserves 192\\.0\\.2\\.50 for ${OTHER_MAC}`)],
    ]) {
      const plan = planOf(change);
      expect(plan.problems.join()).toMatch(problem);
      expect(plan.commands).toEqual([]);
    }
  });

  it('takes the MAC of the document, refuses a changed MAC, and asks for one when MAAS saw several', () => {
    expect(macChoiceOf({ entry: entries[1], requested: OTHER_MAC, discoveries: [] }).problems.join()).toMatch(
      /is not 00:00:5e:00:53:01, the MAC of the node document/,
    );
    const two = [
      { ip: '192.0.2.91', mac_address: MAC },
      { ip: '192.0.2.91', mac_address: OTHER_MAC },
    ];
    expect(macChoiceOf({ entry: hp, discoveries: two }).problems.join()).toMatch(/observed 2 MACs at 192\.0\.2\.91/);
    expect(macChoiceOf({ entry: hp, discoveries: [] }).problems.join()).toMatch(/holds a MAC at 192\.0\.2\.91/);
    expect(macChoiceOf({ entry: { ...hp, address: '' }, discoveries: [] }).problems.join()).toMatch(
      /run --maas-reconcile/,
    );
  });

  it('takes the MAC the neighbour table of this host holds at the live address when MAAS observed none', () => {
    const neighbour = { address: '192.0.2.91', macAddress: MAC.toUpperCase() };
    expect(macChoiceOf({ entry: hp, discoveries: [], neighbours: [neighbour] })).toEqual({
      macAddress: MAC,
      source: 'host-neighbour',
      problems: [],
    });
    const seen = [{ ip: '192.0.2.91', mac_address: MAC }];
    expect(macChoiceOf({ entry: hp, discoveries: seen, neighbours: [neighbour] }).source).toBe('maas-observed');
    const other = { address: '192.0.2.91', macAddress: OTHER_MAC };
    expect(macChoiceOf({ entry: hp, discoveries: seen, neighbours: [other] }).problems.join()).toMatch(
      /MAAS and this host observed 2 MACs at 192\.0\.2\.91/,
    );
    const elsewhere = { address: '192.0.2.92', macAddress: OTHER_MAC };
    expect(macChoiceOf({ entry: hp, discoveries: [], neighbours: [elsewhere] }).problems.join()).toMatch(
      /neither MAAS nor the neighbour table of this host holds a MAC at 192\.0\.2\.91/,
    );
  });

  it('commissions a new node as commission=false on the first free address of the pool', () => {
    const entry = { ...entries[1], address: '', addressSource: '', macAddresses: [] };
    const plan = inventoryPlanOf({
      entry,
      mode: 'commission',
      facts: factsOf(),
      machines: [],
      deployment: DEPLOYMENT,
      profiles: PROFILES,
      fleet,
      requestedMac: MAC,
    });
    expect(plan).toMatchObject({
      problems: [],
      address: '192.0.2.50',
      addressSource: 'maas-free',
      macSource: 'operator',
    });
    expect(plan.commands[0]).toMatch(/hostname=new power_type=manual commission=false$/);
  });

  it('takes the architecture of the document for a node without a workflow, and renames a machine it proves', () => {
    const cp = {
      nodeId: 'cp',
      role: 'control',
      address: '192.0.2.85',
      addressSource: 'wireguard-peer',
      macAddresses: [OTHER_MAC],
      maasSystemId: '',
      architecture: 'amd64',
      workflow: '',
      workflowStatus: '',
    };
    const plan = (entry, machines = []) =>
      inventoryPlanOf({
        entry,
        mode: 'onboard',
        facts: factsOf({
          discoveries: [{ ip: '192.0.2.85', mac_address: OTHER_MAC }],
          used: [{ ip: '192.0.2.85', alloc_type_name: 'Discovered' }],
        }),
        machines,
        deployment: DEPLOYMENT,
        profiles: PROFILES,
        fleet,
      });
    expect(plan(cp).commands[0]).toBe(
      `machines create architecture=amd64/generic mac_addresses=${OTHER_MAC} hostname=cp power_type=manual deployed=true`,
    );
    expect(plan({ ...cp, nodeId: 'cp.localdomain' })).toMatchObject({ commands: [] });
    expect(plan({ ...cp, nodeId: 'cp.localdomain' }).problems.join()).toMatch(/no MAAS hostname: .* Rename the node/);
    expect(plan({ ...cp, architecture: '' }).problems).toEqual([
      'cp names no architecture: its node document or its workflow profile gives it',
    ]);
    expect(plan({ ...hp, architecture: 'arm64', macAddresses: [MAC] }).problems[0]).toMatch(
      /hp is arm64, its workflow profile rocky9-amd64-iso-ram is amd64/,
    );
    const held = {
      system_id: 'cp0001',
      hostname: 'localhost',
      status_name: 'Deployed',
      boot_interface: { mac_address: OTHER_MAC },
    };
    const renamed = plan({ ...cp, maasSystemId: 'cp0001' }, [held]);
    expect(renamed.machine).toMatchObject({ action: 'rename', systemId: 'cp0001', hostname: 'localhost' });
    expect(renamed.commands[0]).toBe('machine update cp0001 hostname=cp');
    expect(plan(cp, [held]).problems.join()).toMatch(/MAAS machine cp0001 .* is 'localhost', not cp/);
  });

  it('keeps the live address of a node in service outside the pool, with its observed MAC', () => {
    const cp = {
      nodeId: 'cp',
      role: 'control',
      address: '192.0.2.20',
      addressSource: 'node-document',
      macAddresses: [],
      maasSystemId: '',
      architecture: 'amd64',
      workflow: '',
      workflowStatus: '',
    };
    const plan = (mode, change = {}) =>
      inventoryPlanOf({
        entry: { ...cp, ...change },
        mode,
        facts: factsOf(),
        machines: [],
        deployment: DEPLOYMENT,
        profiles: PROFILES,
        fleet,
        neighbours: [{ address: change.address ?? cp.address, macAddress: OTHER_MAC }],
      });
    const live = plan('onboard');
    expect(live).toMatchObject({ problems: [], address: '192.0.2.20', macAddress: OTHER_MAC });
    expect(live.commands[1]).toBe(
      `reserved-ips create ip=192.0.2.20 mac_address=${OTHER_MAC} subnet=1 comment=underpost:cp`,
    );
    expect(plan('commission').problems.join()).toMatch(/192\.0\.2\.20 is not in the reservation pool/);
    expect(plan('onboard', { address: '192.0.2.150' }).problems.join()).toMatch(/inside the dynamic range/);
    expect(plan('onboard', { address: '203.0.113.9' }).problems.join()).toMatch(/is not on 192\.0\.2\.0\/24/);
  });

  it('classifies every node document by its MAAS record, and names what makes it', () => {
    const classes = fleetClassesOf({
      nodes: [...nodes, { nodeName: 'far', role: 'worker', peerId: 'peer-far' }],
      topology: {
        ...topology,
        '198.51.100.1': {
          peers: [...topology['198.51.100.1'].peers, { id: 'peer-far', managementHost: '203.0.113.9' }],
        },
      },
      deployment: DEPLOYMENT,
      inService: (node) => node.nodeName !== 'new',
    });
    expect(classes.map(({ nodeId, class: kind }) => `${nodeId} ${kind}`)).toEqual([
      'node-p rack-controller',
      'hp deployed',
      'new commissioning',
      'cp not-inventoried',
      'hub external',
      'far external',
    ]);
    expect(classes.find(({ nodeId }) => nodeId === 'cp').reason).toMatch(/--onboard cp=<amd64\|arm64> --apply/);
    expect(classes.find(({ nodeId }) => nodeId === 'new').reason).toMatch(/baremetal new --maas-reconcile/);

    const planned = (nodeId, commands, problems = []) => ({
      nodeId,
      problems,
      commands,
      address: '192.0.2.50',
      macAddress: MAC,
      machine: { action: commands.length ? 'create' : 'unchanged', systemId: '' },
      reservation: { action: commands.length ? 'create' : 'unchanged' },
    });
    const maas = { ready: true, machines: [] };
    const rack = { systemId: 'rack01', linked: true };
    const resultsOf = (change = {}) =>
      fleetResultsOf({ classes, plans: [planned('hp', []), planned('new', ['x'])], maas, rack, ...change }).map(
        ({ nodeId, result }) => `${nodeId} ${result}`,
      );
    expect(resultsOf()).toEqual([
      'node-p converged',
      'hp converged',
      'new pending',
      'cp blocked',
      'hub excluded',
      'far excluded',
    ]);
    const applied = [{ scope: 'inventory:hp', result: 'applied' }];
    expect(resultsOf({ applied })).toContain('hp reconciled');
    expect(resultsOf({ applied: [{ scope: 'inventory:hp', result: 'failed' }] })).toContain('hp failed');
    expect(resultsOf({ plans: [planned('new', [], ['another node holds the address'])] })).toContain('new blocked');
    expect(resultsOf({ maas: { ready: false, error: 'refused' } })).toContain('hp not-reachable');
    const copy = { ready: true, machines: [{ hostname: 'node-p', system_id: 'dup001' }] };
    expect(resultsOf({ maas: copy })).toContain('node-p blocked');
    expect(resultsOf({ rack: null })).toContain('node-p blocked');
    const [, , shown] = fleetResultsOf({ classes, plans: [planned('new', ['x']), planned('hp', [])], maas, rack });
    expect(shown).toMatchObject({ maasRecord: 'machine, commission=false', reservationAction: 'create' });
  });

  it('finds the new MACs MAAS observed since a time, and none it already knows', () => {
    const since = Date.parse('2026-12-18T10:00:00Z');
    const discoveries = [
      { mac_address: MAC, ip: '192.0.2.120', last_seen: '2026-12-18T10:05:00Z', mac_organization: 'Fixture' },
      { mac_address: OTHER_MAC, ip: '192.0.2.121', last_seen: '2026-12-18T09:00:00Z' },
      { mac_address: 'a0:00:5e:00:53:91', ip: '192.0.2.91', last_seen: '2026-12-18T10:06:00Z' },
    ];
    expect(
      newDiscoveriesOf({ discoveries, machines: [], reserved: [], fleetMacs: ['a0:00:5e:00:53:91'], since }),
    ).toEqual([{ macAddress: MAC, address: '192.0.2.120', vendor: 'Fixture', lastSeen: '2026-12-18T10:05:00Z' }]);
  });
});

describe('the hardware of a live node in MAAS', () => {
  const card = { macAddress: MAC, address: '192.0.2.91' };
  const report = hardwareReportOf({ text: hardwareTextOf(card), ...card });

  it('reports the processor, the memory, the physical disks and the management interface only', () => {
    expect(report.resources.cpu).toMatchObject({ total: 4, sockets: [{ frequency_turbo: 3100 }] });
    expect(report.resources.cpu.sockets[0].cores[0].threads.map(({ id }) => id)).toEqual([0, 1, 2, 3]);
    expect(report.resources.memory.total).toBe(8 * 1024 ** 3);
    expect(report.resources.storage.disks).toMatchObject([{ id: 'sda', serial: 'S1', rpm: 1 }]);
    expect(Object.keys(report.networks)).toEqual(['eno1']);
    expect(report.networks.eno1.addresses).toEqual([
      { family: 'inet', address: '192.0.2.91', netmask: '24', scope: 'global' },
    ]);
  });

  it('refuses the data of another machine and an answer with no hardware', () => {
    const other = { ...card, macAddress: OTHER_MAC };
    expect(() => hardwareReportOf({ text: hardwareTextOf(card), ...other })).toThrow(/has no interface/);
    expect(() => hardwareReportOf({ text: 'os Rocky Linux\n', ...card })).toThrow(/gave no processor/);
  });

  it('names each difference between MAAS and the node', () => {
    const machine = machineOfReport(report);
    expect(hardwareDifferences({ machine, report })).toEqual([]);
    expect(hardwareDifferences({ report })).toEqual(['machine']);
    for (const [name, change] of Object.entries({
      processors: { cpu_count: 0 },
      memory: { memory: 4096 },
      OS: { distro_series: '9.8' },
      address: { ip_addresses: [] },
      disks: { physicalblockdevice_set: [] },
    }))
      expect(hardwareDifferences({ machine: { ...machine, ...change }, report })).toEqual([name]);
  });

  it('reads nodes at the same time, each with its own host keys, and refuses another node at the address', async () => {
    const connect = ({ nodeId, scratch }) => {
      const knownHosts = nodePath.join(scratch, 'known_hosts');
      fs.writeFileSync(knownHosts, nodeId);
      return { knownHosts };
    };
    const send = async ({ connection, action, args, expect: check }) => {
      expect(EXECUTOR_ACTIONS[action].args(args)).toEqual([]);
      await new Promise((resolve) => setImmediate(resolve));
      const held = fs.readFileSync(connection.knownHosts, 'utf8');
      check({ nodeId: held === 'node-x' ? 'node-y' : held, catalog: catalogDigest() });
      return { ok: true, stdout: held, stderr: '' };
    };
    const readOf = (nodeId) => readDiagnostic({ nodeId, name: 'hardware', connect, send });
    expect(await Promise.all(['node-a', 'node-b'].map(readOf))).toEqual(['node-a', 'node-b']);
    await expect(readOf('node-x')).rejects.toThrow(/the address of node-x is node node-y/);
  });

  it('signs the report as the machine, with the secret encoded', () => {
    const token = { consumer_key: 'ckey', token_key: 'tkey', token_secret: 's+/t' };
    const { headers, body } = reportRequestOf({ report, token });
    expect(headers.Authorization).toContain('oauth_signature="%26s%252B%252Ft"');
    expect([...body.keys()]).toEqual([
      'op',
      'status',
      'exit_status',
      '50-maas-01-commissioning',
      '50-maas-01-commissioning.out',
    ]);
  });
});

describe('the normalizer of the management network', () => {
  const host = {
    addresses: [{ ifname: 'eno1', address: '192.0.2.10', prefix: 24, dynamic: false }],
    routes: [{ dst: 'default', gateway: '192.0.2.1', dev: 'eno1' }],
    dhcpServer: '',
    ipForward: false,
    masquerade: false,
  };
  const rack = {
    system_id: 'rack01',
    hostname: 'node-p',
    ip_addresses: ['192.0.2.10'],
    interface_set: [{ links: [{ subnet: { cidr: '192.0.2.0/24' } }] }],
  };
  const maasOf = (change = {}) => ({ ready: true, rackControllers: [rack], ...factsOf(), ...change });
  const plan = (change = {}) => networkPlanOf({ network, controllerId: 'node-p', host, maas: maasOf(), ...change });

  it('plans no change for a normalized network, so a second apply changes nothing', () => {
    const normalized = plan();
    expect(normalized.blockers).toEqual([]);
    expect(normalized.changes).toEqual([]);
    expect(normalized.gates.every(({ ok }) => ok)).toBe(true);
  });

  it('is converged only with no blocker and no change', () => {
    expect(convergedOf(plan())).toBe(true);
    const blocked = { blockers: [{ gate: 'G3', scope: 'dhcp', problem: 'p' }], changes: [] };
    expect(convergedOf(blocked)).toBe(false);
    expect(convergedOf({ blockers: [], changes: [{ scope: 'network', command: 'c' }] })).toBe(false);
  });

  it('stops every change while MAAS answers no API', () => {
    const down = plan({ maas: { ready: false, error: 'no profile admin' } });
    expect(down.blockers).toEqual([
      { gate: 'G1', scope: 'all', problem: expect.stringMatching(/--control-server-install/) },
    ]);
    expect(applicableChangesOf(down)).toEqual([]);
  });

  it('keeps MAAS DHCP off while another DHCP server answers, and still applies the address policy', () => {
    const subnet = {
      ...factsOf().subnets[0],
      gateway_ip: null,
      vlan: { ...factsOf().subnets[0].vlan, dhcp_on: false, external_dhcp: '192.0.2.1' },
    };
    const shared = plan({
      host: { ...host, dhcpServer: '192.0.2.1', addresses: [{ ...host.addresses[0], dynamic: true }] },
      maas: maasOf({ subnets: [subnet], ranges: [] }),
    });
    expect(shared.blockers.map(({ gate, scope }) => `${gate}:${scope}`)).toEqual(['G3:dhcp', 'G3:dhcp', 'G3:dhcp']);
    expect(shared.blockers.map(({ problem }) => problem).join()).not.toMatch(/stop|disable/);
    expect(applicableChangesOf(shared).map(({ command }) => command)).toEqual([
      'ipranges create type=dynamic start_ip=192.0.2.100 end_ip=192.0.2.199 subnet=1 comment=underpost',
      'subnet update 1 gateway_ip=192.0.2.1',
    ]);
    expect(shared.changes.at(-1)).toMatchObject({
      scope: 'dhcp',
      command: 'vlan update 1 0 dhcp_on=true primary_rack=rack01',
    });
  });

  it('keeps DHCP off when the rack controller has no interface on the subnet', () => {
    const unlinked = plan({ maas: maasOf({ rackControllers: [{ ...rack, interface_set: [] }] }) });
    expect(unlinked.blockers).toEqual([
      { gate: 'G2', scope: 'dhcp', problem: expect.stringMatching(/no interface on 192\.0\.2\.0\/24/) },
    ]);
  });

  it('moves a dynamic range, and stops at two dynamic ranges or a fleet address inside the range', () => {
    const moved = plan({ maas: maasOf({ ranges: [{ ...factsOf().ranges[0], start_ip: '192.0.2.150' }] }) });
    expect(applicableChangesOf(moved).map(({ command }) => command)).toEqual([
      'iprange update 3 start_ip=192.0.2.100 end_ip=192.0.2.199',
    ]);
    const two = plan({ maas: maasOf({ ranges: [...factsOf().ranges, { ...factsOf().ranges[0], id: 4 }] }) });
    expect(two.blockers[0]).toMatchObject({ gate: 'G4', scope: 'all' });
    const inside = plan({ inventory: [{ nodeId: 'tv', address: '192.0.2.150', problems: [], commands: [] }] });
    expect(inside.blockers[0].problem).toMatch(/192\.0\.2\.150 of tv is inside the dynamic range/);
    expect(applicableChangesOf(inside)).toEqual([]);
  });

  it('gives the nodes the DNS servers of the policy, and stops when the gateway gives this host no egress', () => {
    const dns = plan({ maas: maasOf({ subnets: [{ ...factsOf().subnets[0], allow_dns: true }] }) });
    expect(dns.changes.map(({ command }) => command)).toEqual([
      'subnet update 1 dns_servers=192.0.2.53 allow_dns=false',
    ]);
    const lost = plan({ host: { ...host, routes: [{ dst: 'default', gateway: '192.0.2.10', dev: 'eno1' }] } });
    expect(lost.blockers).toEqual([{ gate: 'G6', scope: 'all', problem: expect.stringMatching(/no default gateway/) }]);
  });

  it('lets a controller on an isolated segment keep its default route on the LAN, with a warning', () => {
    const lan = [{ dst: 'default', gateway: '198.51.100.1', dev: 'eno2' }];
    const isolated = plan({ network: { ...network, isolation: 'isolated' }, host: { ...host, routes: lan } });
    expect(isolated.blockers).toEqual([]);
    expect(isolated.warnings.join()).toMatch(/192\.0\.2\.1 is no default gateway of this host: check that it routes/);
    const shared = plan({ network: { ...network, isolation: 'shared-lan' }, host: { ...host, routes: lan } });
    expect(shared.blockers.map(({ gate }) => gate)).toEqual(['G6']);
  });

  describe('with the DHCP authority external', () => {
    const { dynamicRange, ...rest } = network;
    const external = { ...rest, dhcpAuthority: 'external', reservations: { start: '192.0.2.50', end: '192.0.2.254' } };
    const routerSubnet = {
      ...factsOf().subnets[0],
      vlan: { ...factsOf().subnets[0].vlan, dhcp_on: false, primary_rack: null, external_dhcp: '192.0.2.1' },
    };
    const routerHost = { ...host, dhcpServer: '192.0.2.1', addresses: [{ ...host.addresses[0], dynamic: true }] };
    const lan = (change = {}) =>
      plan({ network: external, host: routerHost, maas: maasOf({ subnets: [routerSubnet], ranges: [] }), ...change });

    it('takes the router DHCP as the authority: no blocker, no range and no DHCP change', () => {
      const normalized = lan();
      expect(normalized.blockers).toEqual([]);
      expect(normalized.changes).toEqual([]);
      const undetected = lan({
        maas: maasOf({
          subnets: [{ ...routerSubnet, vlan: { ...routerSubnet.vlan, external_dhcp: null } }],
          ranges: [],
        }),
      });
      expect(undetected.blockers).toEqual([]);
      expect(undetected.warnings.join()).toMatch(/MAAS shows no DHCP on VLAN 0: it has not detected 192\.0\.2\.1/);
      const inventory = [{ nodeId: 'tv', address: '192.0.2.200', macAddress: MAC, problems: [], commands: ['c'] }];
      expect(applicableChangesOf(lan({ inventory })).map(({ command }) => command)).toEqual(['c']);
    });

    it('warns that the router can lease the live address of a node outside the pool', () => {
      const entry = (address) => ({ nodeId: 'cp', address, macAddress: MAC, problems: [], commands: [] });
      const warned = (address) => lan({ inventory: [entry(address)] }).warnings.join();
      expect(warned('192.0.2.20')).toMatch(/cp keeps its live address 192\.0\.2\.20, outside the reservation pool/);
      expect(warned('192.0.2.50')).not.toMatch(/outside the reservation pool/);
    });

    it('turns MAAS DHCP off, and stops at a MAAS dynamic range inside the reservation pool', () => {
      const on = lan({
        maas: maasOf({ subnets: [{ ...routerSubnet, vlan: { ...routerSubnet.vlan, dhcp_on: true } }], ranges: [] }),
      });
      expect(applicableChangesOf(on).map(({ command }) => command)).toEqual(['vlan update 1 0 dhcp_on=false']);
      const ranged = lan({ maas: maasOf({ subnets: [routerSubnet] }) });
      expect(ranged.blockers).toEqual([
        { gate: 'G4', scope: 'all', problem: expect.stringMatching(/dynamic range 192\.0\.2\.100-192\.0\.2\.199/) },
      ]);
      expect(applicableChangesOf(ranged)).toEqual([]);
    });

    it('warns, and does not block, when the rack controller has no interface on the subnet', () => {
      const unlinked = lan({
        maas: maasOf({ subnets: [routerSubnet], ranges: [], rackControllers: [{ ...rack, interface_set: [] }] }),
      });
      expect(unlinked.blockers).toEqual([]);
      expect(unlinked.warnings.join()).toMatch(/MAAS observes no new MAC on the subnet/);
    });
  });

  it('stops only the changes of a node whose inventory has a problem', () => {
    const inventory = [
      { nodeId: 'a', address: '192.0.2.50', problems: ['MAAS observed no MAC at 192.0.2.50'], commands: [] },
      { nodeId: 'b', address: '192.0.2.51', macAddress: MAC, problems: [], commands: ['machines create hostname=b'] },
    ];
    const mixed = plan({ inventory });
    expect(mixed.blockers).toEqual([
      { gate: 'G5', scope: 'inventory:a', problem: 'MAAS observed no MAC at 192.0.2.50' },
    ]);
    expect(applicableChangesOf(mixed).map(({ command }) => command)).toEqual(['machines create hostname=b']);
  });
});

describe('the onboarding record of a live node', () => {
  it('records the inventory, the reservation and the onboarding in order, as the controller, in one chain', () => {
    let record = newCommissioningRecord({
      planId: 'onboard-1',
      nodeId: 'hp',
      digest: 'd'.repeat(64),
      workflowType: 'onboarding',
    });
    const now = new Date('2026-12-18T12:00:00Z');
    for (const stage of ONBOARDING_STAGES) record = passStage(record, stage, { stage }, { actor: 'controller', now });
    expect(ONBOARDING_STAGES).toEqual(['maas-inventoried', 'management-address-reserved', 'onboarded']);
    expect(record.state).toBe('onboarded');
    expect(recordIntact(record)).toBe(true);
    const fresh = newCommissioningRecord({
      planId: 'onboard-2',
      nodeId: 'hp',
      digest: 'd'.repeat(64),
      workflowType: 'onboarding',
    });
    expect(() => passStage(fresh, 'onboarded', { x: 1 }, { actor: 'controller', now })).toThrow();
  });
});

describe('the network normalization of a fleet', () => {
  it('onboards a live node once, records it in its node document, and converges; a node in commissioning stays out', async () => {
    const { default: Underpost } = await import('../../../packages/underpost-cli/src/index.js');
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-normalize-'));
    const previous = { cwd: process.cwd(), state: process.env.XDG_STATE_HOME };
    const deploy = nodePath.join(root, 'engine-private/deploy');
    fs.mkdirSync(nodePath.join(deploy, 'nodes'), { recursive: true });
    const { dynamicRange, ...lan } = DEPLOYMENT.network;
    const external = { ...lan, dhcpAuthority: 'external', reservations: { start: '192.0.2.50', end: '192.0.2.254' } };
    fs.writeFileSync(
      nodePath.join(deploy, 'conf.baremetal.json'),
      JSON.stringify({ ...DEPLOYMENT, network: external }),
    );
    fs.writeFileSync(
      nodePath.join(deploy, 'conf.wireguard.json'),
      JSON.stringify({
        '198.51.100.1': {
          publicKey: 'hub-key',
          listenPort: 51820,
          peers: [
            { id: 'peer-hp', address: '10.0.0.3', managementHost: '192.0.2.91', publicKey: 'hp-key' },
            { id: 'peer-cp', address: '10.0.0.4', managementHost: '192.0.2.85', publicKey: 'cp-key' },
          ],
        },
      }),
    );
    fs.writeFileSync(
      nodePath.join(deploy, 'nodes/hp.json'),
      JSON.stringify({
        role: 'worker',
        hubHost: '198.51.100.1',
        peerId: 'peer-hp',
        kubernetesNodeName: 'hp',
        provisioning: {
          workflow: 'rocky9-amd64-iso-ram',
          workflowStatus: 'incomplete',
          machine: { macAddresses: [] },
          disk: {},
          network: {},
        },
      }),
    );
    const commissioning = JSON.stringify({
      role: 'worker',
      lifecycle: 'commissioning',
      hubHost: '198.51.100.1',
      peerId: 'peer-new',
      kubernetesNodeName: 'new',
      provisioning: {
        workflow: 'rocky9-amd64-iso-ram',
        workflowStatus: 'verified',
        machine: { macAddresses: ['a0:00:5e:00:53:92'] },
        disk: { action: 'wipe-and-install' },
        network: { managementAddress: '192.0.2.92' },
      },
    });
    fs.writeFileSync(nodePath.join(deploy, 'nodes/new.json'), commissioning);
    const subnet = {
      ...factsOf().subnets[0],
      gateway_ip: null,
      vlan: { ...factsOf().subnets[0].vlan, dhcp_on: false, external_dhcp: '192.0.2.1' },
    };
    const state = { ranges: [], reserved: [], machines: [], ran: [], deleted: 0, power: {}, powerRan: [] };
    const values = (command) =>
      Object.fromEntries(
        command
          .split(' ')
          .filter((t) => t.includes('='))
          .map((t) => t.split('=')),
      );
    const answers = {
      'version read': () => ({ version: '3.8.1' }),
      'subnets read': () => [subnet],
      'ipranges read': () => state.ranges,
      'reserved-ips read': () => state.reserved,
      'subnet ip-addresses 1 with_username=false': () => [],
      'subnet unreserved-ip-ranges 1': () => factsOf().free,
      'discoveries read': () => [],
      'rack-controllers read': () => [
        {
          system_id: 'rack01',
          hostname: 'node-p',
          ip_addresses: ['192.0.2.10'],
          interface_set: [{ links: [{ subnet: { cidr: '192.0.2.0/24' } }] }],
        },
      ],
      'machines read': () => state.machines,
      'boot-resources read': () => [{ id: 7, name: 'ubuntu/noble', architecture: 'amd64/generic' }],
      'boot-resource read 7': () => ({ sets: { 20261201: { complete: true } } }),
    };
    const maasCliExec = (command) => {
      if (answers[command]) return answers[command]();
      const v = values(command);
      const [, verb, systemId] = command.split(' ');
      if (verb === 'power-parameters') return state.power[systemId] ?? {};
      if (verb === 'query-power-state') return { state: systemId.startsWith('cp') ? 'unknown' : 'on' };
      if (v.power_type === 'webhook') {
        state.powerRan.push(command);
        state.machines.find(({ system_id: id }) => id === systemId).power_type = v.power_type;
        state.power[systemId] = Object.fromEntries(
          Object.entries(v).map(([name, value]) => [name.replace('power_parameters_', ''), value]),
        );
        return null;
      }
      state.ran.push(command);
      if (command.startsWith('ipranges create'))
        return state.ranges.push({ id: 3, type: 'dynamic', start_ip: v.start_ip, end_ip: v.end_ip, subnet: { id: 1 } });
      if (command.startsWith('subnet update'))
        return Object.assign(subnet, v.gateway_ip ? { gateway_ip: v.gateway_ip } : {});
      if (command.startsWith('machine delete')) {
        state.deleted += 1;
        state.machines = state.machines.filter(({ system_id: id }) => id !== command.split(' ')[2]);
        return null;
      }
      if (command.startsWith('machines create'))
        return state.machines.push({
          system_id: `${v.hostname}x7k${2 + state.deleted}`,
          hostname: v.hostname,
          status_name: v.deployed === 'true' ? 'Deployed' : 'New',
          boot_interface: { mac_address: v.mac_addresses },
          power_type: v.power_type,
        });
      if (command.startsWith('reserved-ips create'))
        return state.reserved.push({ id: 31, ip: v.ip, mac_address: v.mac_address });
      throw new Error(`unexpected MAAS command ${command}`);
    };
    const saved = { ...Underpost.baremetal };
    const reports = [];
    const powerServed = [];
    Object.assign(Underpost.baremetal, {
      maasCliExec,
      assertMaasController: () => {},
      servePowerState: (params) => powerServed.push(params),
      readHardware: async (nodeId) => {
        if (nodeId === 'cp') throw new Error('No route to host');
        return hardwareTextOf({ macAddress: 'a0:00:5e:00:53:91', address: '192.0.2.91' });
      },
      sendMachineReport: async ({ systemId, report }) => {
        const first = !reports.includes(systemId);
        reports.push(systemId);
        const machine = state.machines.find(({ system_id: id }) => id === systemId);
        // MAAS drops the address of the first report of a machine.
        Object.assign(machine, machineOfReport(report), first ? { ip_addresses: [] } : {});
      },
      hostNetworkFacts: () => ({
        addresses: [{ ifname: 'eno1', address: '192.0.2.10', prefix: 24, dynamic: true }],
        routes: [{ dst: 'default', gateway: '192.0.2.1', dev: 'eno1' }],
        neighbours: [
          { address: '192.0.2.91', dev: 'eno1', macAddress: 'a0:00:5e:00:53:91', state: 'STALE' },
          { address: '192.0.2.85', dev: 'eno1', macAddress: 'a0:00:5e:00:53:85', state: 'STALE' },
        ],
        dhcpServer: '192.0.2.1',
        ipForward: false,
        masquerade: false,
      }),
    });
    const log = console.log;
    console.log = () => {};
    try {
      process.chdir(root);
      process.env.XDG_STATE_HOME = nodePath.join(root, 'state');
      const plan = await Underpost.baremetal.normalizeNetwork({});
      expect(state.ran).toEqual([]);
      expect(plan).toMatchObject({ blockers: [], converged: false });
      expect(plan.applicable).toHaveLength(3);
      const first = await Underpost.baremetal.normalizeNetwork({ apply: true });
      expect(state.ran).toEqual([
        'subnet update 1 gateway_ip=192.0.2.1',
        'machines create architecture=amd64/generic mac_addresses=a0:00:5e:00:53:91 hostname=hp power_type=manual deployed=true',
        'reserved-ips create ip=192.0.2.91 mac_address=a0:00:5e:00:53:91 subnet=1 comment=underpost:hp',
      ]);
      expect(first).toMatchObject({ blockers: [], converged: true, onboarded: [{ nodeId: 'hp', state: 'onboarded' }] });
      expect(fs.readFileSync(nodePath.join(deploy, 'nodes/new.json'), 'utf8')).toBe(commissioning);
      const node = JSON.parse(fs.readFileSync(nodePath.join(deploy, 'nodes/hp.json'), 'utf8'));
      expect(node.provisioning).toEqual({
        workflow: 'rocky9-amd64-iso-ram',
        workflowStatus: 'incomplete',
        machine: { macAddresses: ['a0:00:5e:00:53:91'], maasSystemId: 'hpx7k2' },
        disk: {},
        network: { managementAddress: '192.0.2.91' },
      });
      const record = JSON.parse(fs.readFileSync(first.onboarded[0].record, 'utf8'));
      expect(record.entries.map(({ stage }) => stage)).toEqual(ONBOARDING_STAGES);
      expect(record.entries[0].evidence).toMatchObject({
        systemId: 'hpx7k2',
        action: 'created',
        macSource: 'host-neighbour',
        commissioned: false,
      });
      const second = await Underpost.baremetal.normalizeNetwork({ apply: true });
      expect(state.ran).toHaveLength(3);
      expect(second).toMatchObject({ results: [], converged: true, onboarded: [{ unchanged: true }] });
      expect([first.hardware, second.hardware]).toEqual([
        [{ nodeId: 'hp', state: 'recorded' }],
        [{ nodeId: 'hp', state: 'unchanged' }],
      ]);
      expect(reports).toEqual(['hpx7k2', 'hpx7k2']);
      // MAAS reads the power state from this host; a second run changes no machine.
      expect([first.power, second.power]).toEqual([
        [{ nodeId: 'hp', state: 'on', changed: true }],
        [{ nodeId: 'hp', state: 'on', changed: false }],
      ]);
      expect(state.powerRan).toHaveLength(1);
      expect(powerServed.at(-1)).toMatchObject({
        server: '192.0.2.10',
        nodes: [{ nodeId: 'hp', address: '192.0.2.91' }],
      });
      expect(second.warnings.join()).not.toMatch(/power state/);

      // A live node without a provisioning section goes in with --onboard.
      const bare = { role: 'control', hubHost: '198.51.100.1', peerId: 'peer-cp', kubernetesNodeName: 'cp' };
      const file = nodePath.join(deploy, 'nodes/cp.json');
      fs.writeFileSync(file, JSON.stringify(bare));
      const onboard = 'cp=amd64';
      const refused = (value) => Underpost.baremetal.normalizeNetwork({ onboard: value });
      await expect(refused('cp')).rejects.toThrow(/--onboard is <node-id>=<amd64\|arm64>/);
      await expect(refused('none=amd64')).rejects.toThrow(/holds no document of this node/);
      await expect(refused('new=amd64')).rejects.toThrow(/use baremetal new --maas-reconcile/);
      const shown = await Underpost.baremetal.normalizeNetwork({ onboard });
      expect(shown.nodes.find(({ nodeId }) => nodeId === 'cp')).toMatchObject({ class: 'deployed', result: 'pending' });
      expect(state.ran).toHaveLength(3);
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(bare);
      const third = await Underpost.baremetal.normalizeNetwork({ onboard, apply: true });
      expect(state.ran.slice(3)).toEqual([
        'machines create architecture=amd64/generic mac_addresses=a0:00:5e:00:53:85 hostname=cp power_type=manual deployed=true',
        'reserved-ips create ip=192.0.2.85 mac_address=a0:00:5e:00:53:85 subnet=1 comment=underpost:cp',
      ]);
      expect(third).toMatchObject({ blockers: [], converged: true });
      // A node that does not answer stops no other node, and the report names it.
      expect(third.hardware).toEqual([
        { nodeId: 'cp', state: 'failed', problem: 'No route to host' },
        { nodeId: 'hp', state: 'unchanged' },
      ]);
      expect(third.warnings.join()).toMatch(/MAAS has no hardware data of cp/);
      expect(third.power).toEqual([
        { nodeId: 'cp', state: 'unknown', changed: true, problem: 'cp does not reply to this host' },
        { nodeId: 'hp', state: 'on', changed: false },
      ]);
      const { architecture, provisioning } = JSON.parse(fs.readFileSync(file, 'utf8'));
      expect(architecture).toBe('amd64');
      expect(provisioning).toEqual({
        machine: { macAddresses: ['a0:00:5e:00:53:85'], maasSystemId: 'cpx7k2' },
        disk: {},
        network: { managementAddress: '192.0.2.85' },
      });

      // One node follows the lifecycle of its document: out of service, then in service again.
      const { controller } = DEPLOYMENT.maas;
      for (const name of [controller, 'node-a'])
        fs.writeFileSync(
          nodePath.join(deploy, `nodes/${name}.json`),
          JSON.stringify({ role: 'workstation', hubHost: '198.51.100.1', peerId: `peer-${name}` }),
        );
      const hostname = vi.spyOn(os, 'hostname').mockReturnValue(controller);
      const hpFile = nodePath.join(deploy, 'nodes/hp.json');
      const document = () => JSON.parse(fs.readFileSync(hpFile, 'utf8'));
      const inMaas = () => state.machines.find(({ hostname }) => hostname === 'hp');
      for (const [lifecycle, status, systemId] of [
        ['commissioning', 'New', 'hpx7k3'],
        ['', 'Deployed', 'hpx7k4'],
      ]) {
        const { lifecycle: _, ...rest } = document();
        fs.writeFileSync(hpFile, JSON.stringify(lifecycle ? { ...rest, lifecycle } : rest));
        await syncInventory('hp');
        expect(inMaas()).toMatchObject({ status_name: status, system_id: systemId });
        expect(document()).toMatchObject({ provisioning: { machine: { maasSystemId: systemId } } });
        expect(document().lifecycle ?? '').toBe(lifecycle);
        const ran = state.ran.length;
        await syncInventory('hp');
        expect(state.ran).toHaveLength(ran);
      }
      expect(state.reserved).toHaveLength(2);

      // From another host the same plan runs on the controller through a typed request, and this host records it.
      const requests = [];
      const remote = Underpost.baremetal.remoteInventory;
      Underpost.baremetal.remoteInventory = async ({ controller, options: _, ...request }) => {
        requests.push({ controller, ...request });
        const stage = request.apply ? 'inventory-apply' : 'inventory-status';
        const args = { stage, nodeId: request.nodeId, planId: '', machine: request.machine };
        expect(EXECUTOR_ACTIONS.commission.args(args)).toEqual([]);
        return JSON.parse(JSON.stringify(await controllerAction({ args })));
      };
      hostname.mockReturnValue('node-a');
      fs.writeFileSync(hpFile, JSON.stringify({ ...document(), lifecycle: 'commissioning' }));
      const shownMachine = inMaas().system_id;
      expect(await Underpost.baremetal.reconcileNode('hp', {})).toMatchObject({ machine: { action: 'replace' } });
      expect(document().provisioning.machine.maasSystemId).toBe(shownMachine);
      await syncInventory('hp');
      expect(inMaas()).toMatchObject({ status_name: 'New' });
      expect(document().provisioning.machine.maasSystemId).toBe(inMaas().system_id);
      expect(requests.map(({ controller, apply }) => [controller, apply])).toEqual([
        [controller, false],
        [controller, true],
      ]);
      Underpost.baremetal.remoteInventory = remote;
      await expect(
        Underpost.baremetal.reconcileNode('hp', { baremetalConfig: `${deploy}/conf.baremetal.json` }),
      ).rejects.toThrow(/is a file of this host, and node-p reads its own policy/);
      hostname.mockReturnValue(controller);

      // MAAS is inventory: a refused change stops no enrollment.
      const { lifecycle: _, ...served } = document();
      fs.writeFileSync(hpFile, JSON.stringify(served));
      await syncInventory('hp');
      inMaas().status_name = 'Broken';
      await expect(syncInventory('hp')).resolves.toBeUndefined();
      expect(inMaas().system_id).toBe('hpx7k6');
    } finally {
      console.log = log;
      process.chdir(previous.cwd);
      if (previous.state === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = previous.state;
      Object.assign(Underpost.baremetal, saved);
      vi.restoreAllMocks();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('MAAS holds an image of the architecture before it takes a machine', () => {
  const ARM = 'arm64/generic';
  const amdOnly = { id: 1, os: 'ubuntu', release: 'noble', arches: ['amd64'] };
  let Underpost;
  let saved;
  beforeAll(async () => {
    ({ default: Underpost } = await import('../../../packages/underpost-cli/src/index.js'));
    saved = { ...Underpost.baremetal };
  });
  afterEach(() => Object.assign(Underpost.baremetal, saved));

  /** A MAAS with an AMD64 image and an ARM64 boot loader. `steps`: the progress of the ARM64 image, one for each read. */
  const maasOf = ({ selections = [amdOnly], importing = false, steps = [] } = {}) => {
    const ran = [];
    const left = [...steps];
    const answers = {
      'boot-resources read': () => [
        { id: 1, name: 'ubuntu/noble', architecture: 'amd64/ga-24.04', subarches: 'generic,ga-24.04' },
        { id: 2, name: 'grub-efi-signed/uefi', architecture: ARM },
        ...(left.length && left[0] !== null
          ? [{ id: 3, name: 'ubuntu/noble', architecture: 'arm64/ga-24.04', subarches: 'generic,ga-24.04' }]
          : (left.shift(), [])),
      ],
      'boot-resource read 3': () => {
        const progress = left.length > 1 ? left.shift() : left[0];
        return { sets: { 20261201: progress === 100 ? { complete: true } : { complete: false, progress } } };
      },
      'boot-sources read': () => [{ id: 4 }],
      'boot-source-selections read 4': () => selections,
      'boot-resources is-importing': () => `${importing}`,
    };
    Underpost.baremetal.maasCliExec = (command) => (answers[command] ? answers[command]() : void ran.push(command));
    return ran;
  };
  const converge = (options) => Underpost.baremetal.convergeImages({ architecture: ARM, intervalMs: 0, ...options });
  const IMPORT = ['boot-source-selection update 4 1 arches=amd64 arches=arm64', 'boot-resources import'];

  it('adds the architecture to the selection that exists, imports it and waits for the complete image', async () => {
    let ran = maasOf();
    expect(await converge({ apply: false })).toEqual({ problems: [], commands: IMPORT });
    expect(ran).toEqual([]);
    ran = maasOf({ steps: [null, null, 0, 42.7, 100] });
    expect((await converge({ apply: true })).commands).toEqual(IMPORT);
    expect(ran).toEqual(IMPORT);
  });

  it('changes nothing when MAAS holds the image, and does not start a running import again', async () => {
    const selections = [{ ...amdOnly, arches: ['amd64', 'arm64'] }];
    let ran = maasOf({ steps: [100] });
    expect(await converge({ apply: true })).toEqual({ problems: [], commands: [] });
    expect(ran).toEqual([]);
    ran = maasOf({ selections, importing: true, steps: [10, 60, 100] });
    expect((await converge({ apply: true })).commands).toEqual([]);
    expect(ran).toEqual([]);
    maasOf({ selections });
    expect((await converge({ apply: false })).commands).toEqual(['boot-resources import']);
  });

  it('stops a wait that is too long, and names a MAAS that selects no Ubuntu image', async () => {
    maasOf({ steps: [5] });
    await expect(converge({ apply: true, timeoutMs: 0 })).rejects.toThrow(/is at 5 % .* run the same command again/);
    const ran = maasOf({ selections: [] });
    expect((await converge({ apply: true })).problems.join()).toMatch(/selects no Ubuntu image/);
    expect(ran).toEqual([]);
  });

  it('shows the answer of MAAS when MAAS refuses a command', () => {
    const answer = `{"architecture": ["'arm64/generic' is not a valid architecture."]}`;
    const harness = shellHarness([{ match: 'machines create', code: 2, stdout: answer }]);
    try {
      expect(() => Underpost.baremetal.maasCliExec('machines create architecture=arm64/generic')).toThrow(
        /exit=2.*MAAS answered .*'arm64\/generic' is not a valid architecture/,
      );
    } finally {
      harness.restore();
    }
  });
});
