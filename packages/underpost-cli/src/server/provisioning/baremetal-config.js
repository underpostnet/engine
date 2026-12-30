/**
 * The layered bare-metal configuration. Each layer owns its fields, and a higher layer overrides only the fields the
 * lower one permits:
 * 1. `baremetal/profiles/<id>.json` of the package: reusable workflow profiles (type, architecture, OS and its signed
 *    sources, boot requirements, console defaults). A profile names no machine, address, MAC or disk.
 * 2. `engine-private/deploy/conf.baremetal.json`: the deployment policy (enabled profiles, the MAAS controller, the
 *    management network, the console settings). It holds no secret and no machine identity.
 * 3. `engine-private/deploy/nodes/<node-id>.json`, section `provisioning`: the machine (MACs, MAAS system id), its
 *    selected profile and its status, the disk authorization and the MAAS-reserved management address.
 * The schemas of `baremetal/schemas/` check each layer before any host, MAAS, network or cluster change.
 * @module packages/underpost-cli/src/server/provisioning/baremetal-config.js
 * @namespace BaremetalConfig
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import nodePath from 'node:path';
import { canonicalJson } from '../runtime/canonical-json.js';
import { readSchema, schemaProblems } from '../runtime/json-schema.js';
import { addressPlanProblems, staticAddressOf } from './management-address.js';

const PACKAGE_ROOT = nodePath.resolve(import.meta.dirname, '../../..');
const BAREMETAL_ROOT = nodePath.join(PACKAGE_ROOT, 'baremetal');
const PROFILE_ROOT = nodePath.join(BAREMETAL_ROOT, 'profiles');
const SCHEMA_ROOT = nodePath.join(BAREMETAL_ROOT, 'schemas');

/** The deployment configuration, beside the other `conf.*.json` of the deployment. */
const BAREMETAL_CONF_PATH = './engine-private/deploy/conf.baremetal.json';

/** The template of a deployment configuration for a consumer of the package. */
const BAREMETAL_CONF_EXAMPLE = nodePath.join(PACKAGE_ROOT, 'underpost.baremetal.config.example.json');

/** The status of the workflow of a node: `incomplete` blocks every plan until the operator verifies the profile. */
const WORKFLOW_STATUSES = Object.freeze(['verified', 'incomplete']);

/**
 * The boot trust of a workflow type on its network. `signed-ipxe`: a boot medium that runs only images the authority
 * signed. An NFS root has no verified boot: `isolated-network` on a proven isolated segment,
 * `restricted-lan-ip-filtered` on a shared LAN, where one reserved address and a firewall rule limit the export.
 */
const trustProfileOf = (type, isolation) =>
  type === 'iso-ram' ? 'signed-ipxe' : isolation === 'isolated' ? 'isolated-network' : 'restricted-lan-ip-filtered';

const digestOf = (value) =>
  crypto
    .createHash('sha256')
    .update(canonicalJson(value ?? null))
    .digest('hex');

const schemaOf = (file) => readSchema(SCHEMA_ROOT, file);

/**
 * Why a workflow profile is not valid; empty when it is. The schema checks its fields, and its type its sections: a
 * disk install has a boot ISO and a storage policy, an NFS root has a root file system.
 * @param {object} profile
 * @param {string} [id]
 * @returns {string[]}
 * @memberof BaremetalConfig
 */
const profileProblems = (profile, id = 'profile') => {
  const problems = schemaProblems(schemaOf('workflow-profile.schema.json'), profile, id);
  if (problems.length) return problems;
  if (profile.type === 'iso-ram') {
    if (!profile.os.bootIso) problems.push(`${id}: an iso-ram profile names os.bootIso`);
    if (!profile.storage) problems.push(`${id}: an iso-ram profile names its storage policy`);
    if (profile.rootfs) problems.push(`${id}: an iso-ram profile has no rootfs`);
  } else {
    if (!profile.rootfs) problems.push(`${id}: a chroot-container profile names its rootfs`);
    if (profile.storage || profile.os.bootIso) problems.push(`${id}: a chroot-container profile installs no disk`);
  }
  return problems;
};

/**
 * The workflow profiles of the package, by id (the file name). It throws on the first profile that is not valid.
 * @param {string} [root]
 * @returns {Record<string, object>}
 * @memberof BaremetalConfig
 */
const readWorkflowProfiles = (root = PROFILE_ROOT) =>
  Object.fromEntries(
    fs
      .readdirSync(root)
      .filter((name) => name.endsWith('.json'))
      .sort()
      .map((name) => {
        const id = name.slice(0, -'.json'.length);
        const profile = JSON.parse(fs.readFileSync(nodePath.join(root, name), 'utf8'));
        const problems = profileProblems(profile, id);
        if (problems.length) throw new Error(`[baremetal] profile ${id} is not valid: ${problems.join('; ')}`);
        return [id, profile];
      }),
  );

/**
 * Why a deployment configuration is not valid; empty when it is: its schema, its profiles and its address plan.
 * @param {object} deployment
 * @param {Record<string, object>} profiles
 * @returns {string[]}
 * @memberof BaremetalConfig
 */
const deploymentProblems = (deployment, profiles) => {
  const problems = schemaProblems(schemaOf('deployment.schema.json'), deployment, 'conf.baremetal');
  if (problems.length) return problems;
  for (const id of deployment.profiles)
    if (!profiles[id]) problems.push(`conf.baremetal.profiles names '${id}', which is no profile of the package`);
  if (new Set(deployment.profiles).size !== deployment.profiles.length)
    problems.push('conf.baremetal.profiles names one profile twice');
  const { dhcpAuthority, dynamicRange } = deployment.network;
  if (dhcpAuthority === 'maas' && !dynamicRange)
    problems.push('conf.baremetal.network.dhcpAuthority maas needs network.dynamicRange');
  if (dhcpAuthority === 'external' && dynamicRange)
    problems.push('conf.baremetal.network.dynamicRange is not accepted: the DHCP authority is external');
  problems.push(...addressPlanProblems(deployment.network));
  return problems;
};

/**
 * The deployment configuration: `file`, else `engine-private/deploy/conf.baremetal.json`. It throws when the file is
 * missing or not valid.
 * @param {{file?: string, profiles?: Record<string, object>}} [params]
 * @returns {object}
 * @memberof BaremetalConfig
 */
const readDeploymentConfig = ({ file = BAREMETAL_CONF_PATH, profiles = readWorkflowProfiles() } = {}) => {
  if (!fs.existsSync(file))
    throw new Error(
      `[baremetal] no deployment configuration ${file}: start from ${BAREMETAL_CONF_EXAMPLE} or give --baremetal-config`,
    );
  const deployment = JSON.parse(fs.readFileSync(file, 'utf8'));
  const problems = deploymentProblems(deployment, profiles);
  if (problems.length) throw new Error(`[baremetal] ${file} is not valid: ${problems.join('; ')}`);
  return deployment;
};

/**
 * Why the provisioning section of a node document does not match `node.schema.json`; empty when it does.
 * @param {object} provisioning
 * @param {string} [path]
 * @returns {string[]}
 * @memberof BaremetalConfig
 */
const provisioningSchemaProblems = (provisioning, path = 'provisioning') =>
  schemaProblems(schemaOf('node.schema.json').properties.provisioning, provisioning, path);

/**
 * Why the provisioning section of a node document is not valid against the deployment and the fleet; empty when it
 * is. Another node with one of its MACs or its management address is a conflict.
 * @param {{nodeId: string, provisioning: object, deployment: object, profiles: Record<string, object>,
 *   fleet?: Array<{nodeId: string, provisioning?: object}>}} params - `fleet`: the other node documents.
 * @returns {string[]}
 * @memberof BaremetalConfig
 */
const nodeProvisioningProblems = ({ nodeId, provisioning, deployment, profiles, fleet = [] }) => {
  const problems = provisioningSchemaProblems(provisioning, `${nodeId}.provisioning`);
  if (problems.length) return problems;
  const { workflow, workflowStatus, machine, disk, network } = provisioning;
  if (workflow) {
    if (!deployment.profiles.includes(workflow))
      problems.push(`${nodeId} names workflow '${workflow}', which conf.baremetal does not enable`);
    if (!WORKFLOW_STATUSES.includes(workflowStatus))
      problems.push(`${nodeId} names workflow '${workflow}' with no workflowStatus ${WORKFLOW_STATUSES.join(' or ')}`);
    const type = profiles[workflow]?.type;
    if (type === 'iso-ram' && workflowStatus === 'verified' && disk.action !== 'wipe-and-install')
      problems.push(`${nodeId}: an iso-ram install needs the explicit disk.action wipe-and-install of its document`);
    if (type === 'chroot-container' && (disk.action || !disk.byId))
      problems.push(`${nodeId}: an NFS root names its state volume disk.byId and writes no install disk`);
  } else if (workflowStatus) problems.push(`${nodeId} names a workflowStatus and no workflow`);
  if (new Set(machine.macAddresses).size !== machine.macAddresses.length)
    problems.push(`${nodeId} names one MAC address twice`);
  for (const other of fleet.filter((entry) => entry.nodeId !== nodeId && entry.provisioning)) {
    for (const mac of machine.macAddresses)
      if ((other.provisioning.machine?.macAddresses ?? []).includes(mac))
        problems.push(`${mac} is a MAC of ${nodeId} and of ${other.nodeId}`);
    if (network.managementAddress && other.provisioning.network?.managementAddress === network.managementAddress)
      problems.push(`${network.managementAddress} is the management address of ${nodeId} and of ${other.nodeId}`);
    if (machine.maasSystemId && other.provisioning.machine?.maasSystemId === machine.maasSystemId)
      problems.push(`MAAS machine ${machine.maasSystemId} is ${nodeId} and ${other.nodeId}`);
  }
  return problems;
};

/**
 * The effective bare-metal configuration of one node, with the layer each value comes from, and the digests of the
 * three layers that a signed plan binds. It throws when a layer is not valid.
 * @param {{nodeId: string, provisioning: object, deployment: object, profiles: Record<string, object>,
 *   fleet?: object[]}} params
 * @returns {{profileId: string, config: object, sources: Record<string, string>, digests: object}}
 * @memberof BaremetalConfig
 */
const resolveNodeConfig = ({ nodeId, provisioning, deployment, profiles, fleet = [] }) => {
  const problems = nodeProvisioningProblems({ nodeId, provisioning, deployment, profiles, fleet });
  if (!problems.length && !provisioning.workflow) problems.push(`${nodeId} names no provisioning.workflow profile`);
  if (problems.length) throw new Error(`[baremetal] ${problems.join('; ')}`);
  const profileId = provisioning.workflow;
  const profile = profiles[profileId];
  const { machine, disk, network: nodeNetwork } = provisioning;
  const pick = (name) => (deployment.system?.[name] ? 'deployment' : 'profile');
  const address = nodeNetwork.managementAddress ?? '';
  const config = {
    workflow: {
      id: profileId,
      status: provisioning.workflowStatus,
      type: profile.type,
      trustProfile: trustProfileOf(profile.type, deployment.network.isolation),
    },
    architecture: profile.architecture,
    os: profile.os,
    storage:
      profile.type === 'iso-ram'
        ? {
            policy: profile.storage.selectionPolicy,
            action: disk.action ?? '',
            autoSelect: true,
            onAmbiguous: profile.storage.onAmbiguous,
            device: disk.byId ?? '',
            layout: 'gpt-xfs',
          }
        : null,
    rootfs:
      profile.type === 'chroot-container'
        ? { ...profile.rootfs, firmware: profile.rootfs.firmware ?? null, stateDevice: disk.byId }
        : null,
    system: {
      timezone: deployment.system?.timezone ?? profile.system.timezone,
      keyboard: deployment.system?.keyboard ?? profile.system.keyboard,
    },
    controller: {
      nodeId: deployment.maas.controller,
      bootstrapHttpServerPort: deployment.maas.bootstrapHttpServerPort,
    },
    machine: { macAddresses: [...machine.macAddresses], maasSystemId: machine.maasSystemId ?? '' },
    network: {
      macAddress: machine.macAddresses[0] ?? '',
      subnet: deployment.network.subnet,
      ...staticAddressOf({ address, network: deployment.network }),
    },
  };
  return {
    profileId,
    config,
    sources: {
      workflow: 'node',
      'workflow.status': 'node',
      'workflow.type': 'profile',
      'workflow.trustProfile': 'profile+deployment',
      architecture: 'profile',
      os: 'profile',
      storage: profile.type === 'iso-ram' ? 'profile+node' : 'none',
      rootfs: profile.type === 'chroot-container' ? 'profile+node' : 'none',
      'system.timezone': pick('timezone'),
      'system.keyboard': pick('keyboard'),
      controller: 'deployment',
      machine: 'node',
      'network.address': 'node',
      'network.subnet': 'deployment',
      'network.gateway': 'deployment',
      'network.dnsServers': 'deployment',
    },
    digests: { profile: digestOf(profile), deployment: digestOf(deployment), node: digestOf(provisioning) },
  };
};

export {
  BAREMETAL_CONF_EXAMPLE,
  BAREMETAL_CONF_PATH,
  PROFILE_ROOT,
  SCHEMA_ROOT,
  WORKFLOW_STATUSES,
  deploymentProblems,
  nodeProvisioningProblems,
  profileProblems,
  provisioningSchemaProblems,
  readDeploymentConfig,
  readWorkflowProfiles,
  resolveNodeConfig,
  trustProfileOf,
};
