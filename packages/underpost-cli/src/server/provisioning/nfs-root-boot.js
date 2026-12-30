/**
 * The boot service of a network-root node: the files its firmware, GRUB and kernel load over TFTP. It runs on the
 * persistent host of the MAAS rack controller, as root, through the typed `commission` executor action. Each release
 * has its own directory, checked against the signed manifest. The firmware belongs to the node, and each activation
 * converges it. The GRUB dispatcher names the release each node boots: its replacement is the one activation step. The
 * DHCP answer ({@link BOOT_DHCP}) names the boot loader to the UEFI. The boot service holds no root file system.
 * @module packages/underpost-cli/src/server/provisioning/nfs-root-boot.js
 * @namespace NfsRootBoot
 */

import fs from 'node:fs';
import nodePath from 'node:path';
import readline from 'node:readline';
import { exitWithParent, runCommandSync, shellArgumentFactory } from '@underpostnet/runtime/process';
import { receiveParts } from '../auth/request-body.js';
import { hostLockName, withHostLock } from '../runtime/host-lock.js';
import { shellSpawn } from '../runtime/process.js';
import { commissioningPathsOf, readCommissioningPlan } from './commissioning-plan.js';
import { fetchPinned, fileDigest } from './commissioning-medium.js';
import { writeDurableJson } from './commissioning-record.js';
import { BOOT_ADAPTERS } from './boot-adapters.js';
import { readWorkflowProfiles } from './baremetal-config.js';
import { BOOT_DHCP, convergeBootDhcp } from './boot-dhcp.js';
import {
  BOOT_ARTIFACTS,
  TFTP_FILES,
  TFTP_PORTS,
  TFTP_ROOT,
  firewallRulesOf,
  grubDispatcherOf,
  tftpNodeDirectoryOf,
} from './nfs-root.js';

/** The UEFI boot loaders MAAS serves over its TFTP service, by architecture. */
const MAAS_UEFI_LOADERS = Object.freeze({
  directory: '/var/snap/maas/common/maas/image-storage/bootloaders/uefi',
  files: Object.freeze({ arm64: ['bootaa64.efi', 'grubaa64.efi'], amd64: ['bootx64.efi', 'grubx64.efi'] }),
});

/** The releases of a node that keep their boot files: the pending one, the active one and the one before it. */
const RETAINED_RELEASES = 3;

/** The longest time the boot files of a release may take to arrive. */
const TRANSFER_DEADLINE_MS = 30 * 60 * 1000;

/** The journal programs that log a request of a node: TFTP and DHCP of MAAS, and the DHCP answer of this service. */
const REQUEST_LOGS = Object.freeze(['maas-rackd', 'dhcpd', 'dnsmasq-dhcp']);

const refusal = (message) => Object.assign(new Error(`[nfs-root-boot] ${message}`), { expected: true, code: 3 });

/**
 * The host this module works on: its commands, the workflow profiles of its package, the TFTP root, the boot loaders of
 * MAAS and the files of the DHCP answer.
 * @typedef {{run: Function, profiles: Function, tftpRoot: string, loaders: string, dhcp: {config: string, unit: string}}}
 *   BootHost
 * @memberof NfsRootBoot
 */

/** The MAAS rack controller of the snap. */
const BOOT_HOST = Object.freeze({
  run: runCommandSync,
  profiles: readWorkflowProfiles,
  tftpRoot: TFTP_ROOT,
  loaders: MAAS_UEFI_LOADERS.directory,
  dhcp: BOOT_DHCP,
});

/**
 * The SHA-256 of each boot file of a release in a directory; empty for a file that is absent.
 * @param {string} directory
 * @param {Record<string, string>} [files] - The file name of each artifact: {@link BOOT_ARTIFACTS} in the `/boot` of
 *   a release, {@link TFTP_FILES} on the boot service.
 * @returns {Record<string, string>}
 * @memberof NfsRootBoot
 */
const bootDigestsOf = (directory, files = BOOT_ARTIFACTS) =>
  Object.fromEntries(
    Object.entries(files).map(([name, file]) => {
      const path = nodePath.join(directory, file);
      return [name, fs.existsSync(path) ? fileDigest(path) : ''];
    }),
  );

/**
 * Opens ports of this host to one source address, now and at each boot, when firewalld is active.
 * @param {{address: string, ports: string[][], run?: Function}} params
 * @returns {string[]|string} The rules, or why there are none.
 * @memberof NfsRootBoot
 */
const openFirewall = ({ address, ports, run = runCommandSync }) => {
  const quiet = { silentOnError: true, disableLog: true };
  if (run('systemctl', ['is-active', '--quiet', 'firewalld'], quiet).code !== 0) return 'firewalld is not active';
  const rules = firewallRulesOf(address, ports);
  for (const rule of rules)
    for (const scope of [['--permanent'], []]) {
      if (run('firewall-cmd', [...scope, `--query-rich-rule=${rule}`], quiet).code === 0) continue;
      const { code, stderr } = run('firewall-cmd', [...scope, `--add-rich-rule=${rule}`], quiet);
      if (code !== 0) throw refusal(`firewall-cmd ${rule} exited ${code}: ${`${stderr}`.trim().slice(-300)}`);
    }
  return rules;
};

const publicationsRoot = (root) => nodePath.join(root, 'boot-publications');

/** What the boot service publishes for a node: its MACs, its DHCP answer, its active release and the retained ones. */
const publicationOf = ({ root, nodeId }) => {
  const file = nodePath.join(publicationsRoot(root), `${nodeId}.json`);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
};

/** The interface of this host that holds an address, with the entry of the address; undefined when none holds it. */
const linkOf = (address, host) =>
  JSON.parse(`${host.run('ip', ['-j', '-4', 'addr'], { silentOnError: true, disableLog: true }).stdout || '[]'}`)
    .flatMap(({ ifname, addr_info: info = [] }) => info.map((entry) => ({ ...entry, link: ifname })))
    .find(({ local }) => local === address);

/**
 * The state of the boot service for one node: why it cannot serve the node, and what it publishes. It changes
 * nothing.
 * @param {{nodeId: string, architecture: string, address: string, root: string, self: string, host?: BootHost}} params -
 *   `address`: the TFTP server address that the node takes its files from; `root`: the commissioning root of this host.
 * @returns {{nodeId: string, problems: string[], publication: object|null}}
 * @memberof NfsRootBoot
 */
const bootServiceStatus = ({ nodeId, architecture, address, root, self, host = BOOT_HOST }) => {
  const problems = [];
  const quiet = { silentOnError: true, disableLog: true };
  const held = linkOf(address, host);
  if (!held) problems.push(`this host does not hold the TFTP server address ${address}`);
  // An EEPROM holds this address for the life of its machine.
  else if (held.dynamic)
    problems.push(
      `the TFTP server address ${address} is a DHCP lease: keep it out of the pool of the DHCP server, then pin it ` +
        'with node bin ip --static-ipv4',
    );
  if (!`${host.run('ss', ['-H', '-l', '-n', '-u', 'sport = :69'], quiet).stdout}`.trim())
    problems.push('nothing answers TFTP on UDP port 69: start the MAAS rack controller');
  if (!fs.existsSync(host.tftpRoot))
    problems.push(`no MAAS rack controller serves TFTP here: ${host.tftpRoot} is absent`);
  const absent = MAAS_UEFI_LOADERS.files[architecture].filter(
    (file) => !fs.existsSync(nodePath.join(host.loaders, architecture, file)),
  );
  if (absent.length)
    problems.push(`MAAS serves no ${absent.join(', ')}: sync the ${architecture} UEFI boot loaders in MAAS`);
  return { nodeId: self, problems, publication: publicationOf({ root, nodeId }) };
};

/** Why the boot files of a release here are not those of its manifest; empty when they are. */
const servedProblems = ({ directory, manifest }) => {
  const held = bootDigestsOf(directory, TFTP_FILES);
  return Object.keys(TFTP_FILES)
    .filter((name) => held[name] !== manifest.boot[name])
    .map((name) => `${TFTP_FILES[name]} of ${manifest.releaseId} is not the file of its manifest`);
};

/** Makes a file of the TFTP tree with one rename: the TFTP service reads the old file or the new one. */
const placeFile = ({ source, target }) => {
  fs.mkdirSync(nodePath.dirname(target), { recursive: true, mode: 0o755 });
  const staged = nodePath.join(nodePath.dirname(target), `.${nodePath.basename(target)}.tmp`);
  fs.copyFileSync(source, staged);
  fs.chmodSync(staged, 0o644);
  fs.renameSync(staged, target);
};

/**
 * Converges the firmware of a node on the pin of its workflow profile in the package of this host: it replaces only the
 * files that differ, and never takes the pin of a release. Null for a boot adapter with no firmware.
 */
const convergeFirmware = ({ workflowId, directory, root, host }) => {
  const boot = host.profiles()[workflowId]?.boot;
  if (!boot) throw refusal(`the package of this host has no network-root profile ${workflowId}: update it`);
  if (!BOOT_ADAPTERS[boot.adapter].firmware) return null;
  const { url, sha256 } = boot.firmware;
  const cacheDir = nodePath.join(root, 'firmware');
  const archive = fetchPinned({ url, sha256, cacheDir, extension: 'zip', run: host.run });
  const scratch = fs.mkdtempSync(nodePath.join(cacheDir, '.extract-'));
  try {
    const quiet = { silentOnError: true, disableLog: true };
    const { code, stderr } = host.run('unzip', ['-q', archive, ...boot.files, '-d', scratch], quiet);
    const absent = boot.files.filter((file) => !fs.existsSync(nodePath.join(scratch, file)));
    if (code !== 0 || absent.length)
      throw refusal(`the firmware ${url} gives no ${absent.join(', ') || 'files'}: ${`${stderr}`.trim().slice(-200)}`);
    const pinned = (file) => ({ source: nodePath.join(scratch, file), target: nodePath.join(directory, file) });
    const changed = boot.files.filter((file) => {
      const { source, target } = pinned(file);
      return !fs.existsSync(target) || fileDigest(target) !== fileDigest(source);
    });
    for (const file of changed) placeFile(pinned(file));
    return { url, sha256, changed };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
};

/** The DHCP answer that a node needs: none when MAAS is the DHCP server, which names the boot loader itself. */
const dhcpAnswerOf = ({ hardware, network, boot }) =>
  boot.networkMode === 'static'
    ? {
        macAddress: network.macAddress,
        address: network.address,
        loader: MAAS_UEFI_LOADERS.files[hardware.architecture][0],
      }
    : null;

/**
 * Makes a release the one its node boots: its publication first, then the DHCP answer and the GRUB dispatcher of all
 * nodes.
 */
const publishActive = ({ nodeId, spec, releaseId, planId, root, host }) => {
  const { macAddresses } = spec.hardware;
  const server = spec.boot.service.address;
  const last = publicationOf({ root, nodeId });
  const releases = [
    { releaseId, planId },
    ...(last?.releases ?? []).filter((release) => release.releaseId !== releaseId),
  ].slice(0, RETAINED_RELEASES);
  const publication = { macAddresses, dhcp: dhcpAnswerOf(spec), active: releaseId, releases };
  writeDurableJson(nodePath.join(publicationsRoot(root), `${nodeId}.json`), publication);
  const nodes = fs
    .readdirSync(publicationsRoot(root))
    .filter((name) => name.endsWith('.json'))
    .map((name) => name.slice(0, -'.json'.length))
    .map((id) => ({ nodeId: id, ...publicationOf({ root, nodeId: id }) }));
  const answers = nodes.filter(({ dhcp }) => dhcp).map(({ nodeId: id, dhcp }) => ({ nodeId: id, ...dhcp }));
  if (answers.length) openFirewall({ address: BOOT_DHCP.source, ports: BOOT_DHCP.ports, run: host.run });
  const dhcp = convergeBootDhcp({ link: linkOf(server, host)?.link, server, nodes: answers, host });
  const dispatcher = nodePath.join(host.tftpRoot, 'grub', 'grub.cfg');
  const staged = nodePath.join(publicationsRoot(root), '.dispatcher');
  const entries = nodes.map(({ active, ...node }) => ({ ...node, releaseId: active }));
  fs.writeFileSync(staged, grubDispatcherOf(entries), { mode: 0o644 });
  placeFile({ source: staged, target: dispatcher });
  fs.rmSync(staged, { force: true });
  return { publication, dhcp };
};

/**
 * Makes a release that this host serves the one its node boots: the firmware and the TFTP access of the node, then
 * {@link publishActive} of one node at a time, because the dispatcher and the DHCP answer hold every published node.
 */
const activate = async ({ plan, releaseId, directory, root, host }) => {
  const { nodeId, planId, spec } = plan;
  const firmware = convergeFirmware({ workflowId: spec.workflow.id, directory, root, host });
  const firewall = openFirewall({ address: spec.network.address, ports: TFTP_PORTS, run: host.run });
  const active = await withHostLock(
    { name: hostLockName('tftp-dispatcher', host.tftpRoot), label: 'the GRUB dispatcher' },
    () => publishActive({ nodeId, spec, releaseId, planId, root, host }),
  );
  return { firmware, firewall, ...active };
};

/** The manifest of a signed plan and the TFTP directories of its release, on the boot service it names. */
const releaseOf = ({ plan, artifacts, self, host }) => {
  const { boot } = plan.spec;
  if (boot.service.nodeId !== self)
    throw refusal(`the plan names the boot service ${boot.service.nodeId}, not ${self}`);
  const manifest = JSON.parse(artifacts.rootfs);
  const directory = nodePath.join(host.tftpRoot, tftpNodeDirectoryOf(plan.nodeId));
  return { manifest, boot, directory, served: nodePath.join(directory, manifest.releaseId) };
};

/**
 * Publishes the boot files of the release of a plan from the request body: the kernel, the initramfs and the GRUB
 * configuration, each checked against the signed manifest, then {@link activate}. The dispatcher change comes last, so a
 * stopped publication leaves the active release of the node.
 * @param {{plan: object, artifacts: object, body: AsyncIterable<Buffer>, root: string, self: string, host?: BootHost,
 *   deadlineMs?: number}} params
 * @returns {Promise<object>} The evidence.
 * @memberof NfsRootBoot
 */
const publishBoot = async ({
  plan,
  artifacts,
  body,
  root,
  self,
  host = BOOT_HOST,
  deadlineMs = TRANSFER_DEADLINE_MS,
}) => {
  const { nodeId, spec } = plan;
  const { manifest, boot, directory, served } = releaseOf({ plan, artifacts, self, host });
  const { releaseId } = manifest;
  const { problems } = bootServiceStatus({
    nodeId,
    architecture: spec.hardware.architecture,
    address: boot.service.address,
    root,
    self,
    host,
  });
  if (problems.length) throw refusal(`${self} is not ready to boot ${nodeId}: ${problems.join('; ')}`);
  const staging = nodePath.join(directory, `.staging-${releaseId}`);
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true, mode: 0o755 });
  try {
    await receiveParts({
      body,
      parts: Object.entries(TFTP_FILES).map(([name, file]) => ({
        file: nodePath.join(staging, file),
        size: manifest.boot.sizes[name],
        sha256: manifest.boot[name],
        label: `${file} of ${releaseId}`,
      })),
      deadlineMs,
    });
    for (const file of Object.values(TFTP_FILES)) fs.chmodSync(nodePath.join(staging, file), 0o644);
    if (!fs.existsSync(served)) fs.renameSync(staging, served);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  const differ = servedProblems({ directory: served, manifest });
  if (differ.length) throw refusal(differ.join('; '));
  const { firmware, firewall, publication, dhcp } = await activate({ plan, releaseId, directory, root, host });
  const kept = new Set(publication.releases.map((release) => release.releaseId));
  for (const name of fs.readdirSync(directory))
    if (/^(\.staging-)?rf-/.test(name) && !kept.has(name))
      fs.rmSync(nodePath.join(directory, name), { recursive: true, force: true });
  return {
    service: self,
    server: boot.service.address,
    releaseId,
    tftp: served,
    boot: bootDigestsOf(served, TFTP_FILES),
    firmware,
    firewall,
    dhcp,
    macAddresses: publication.macAddresses,
  };
};

/**
 * Makes a retained release the one its node boots, after a check of its signed plan and its files. A second run changes
 * nothing.
 * @param {{nodeId: string, releaseId: string, root: string, authorityKey: string, self: string, host?: BootHost}}
 *   params
 * @returns {Promise<object>} The evidence.
 * @memberof NfsRootBoot
 */
const activateBoot = async ({ nodeId, releaseId, root, authorityKey, self, host = BOOT_HOST }) => {
  const retained = publicationOf({ root, nodeId })?.releases.find((release) => release.releaseId === releaseId);
  if (!retained) throw refusal(`${self} holds no boot files of ${releaseId} for ${nodeId}`);
  const { plan, artifacts } = readCommissioningPlan({
    directory: commissioningPathsOf({ root, nodeId, planId: retained.planId }).plan,
    authorityKey,
    now: new Date(0),
    run: host.run,
  });
  const { manifest, directory, served } = releaseOf({ plan, artifacts, self, host });
  const problems = servedProblems({ directory: served, manifest });
  if (manifest.releaseId !== releaseId) problems.push(`the plan ${retained.planId} is of ${manifest.releaseId}`);
  if (problems.length) throw refusal(problems.join('; '));
  const { firmware, publication, dhcp } = await activate({ plan, releaseId, directory, root, host });
  return { service: self, ...publication, firmware, dhcp };
};

/** The text of a request in a journal message: MAAS logs JSON, and dnsmasq puts a transaction number first. */
const requestTextOf = (message) => {
  try {
    return JSON.parse(message).message;
  } catch {
    return message.replace(/^[0-9]+ /, '');
  }
};

/**
 * Writes each new TFTP and DHCP request of a node as one line, until `signal`. A request that MAAS logs again shows
 * once. With no `signal`, as in a request of another host, the follow ends with its connection.
 * @param {{address: string, macAddresses: string[], write: (name: string, text: string) => void,
 *   signal?: AbortSignal}} params - `address`: the management address of the node.
 * @returns {Promise<object>} An empty answer.
 * @memberof NfsRootBoot
 */
const followBootRequests = async ({ address, macAddresses, write, signal }) => {
  if (!signal) exitWithParent();
  const requests = [`requested by ${address.replaceAll('.', '\\.')}\\b`, ...macAddresses];
  const journal = [
    ...['journalctl', '--follow', '--lines=0', '--output=cat'],
    ...REQUEST_LOGS.map((name) => `--identifier=${name}`),
    `--grep=${requests.join('|')}`,
  ];
  const { stdout, exited } = shellSpawn(`exec ${journal.map(shellArgumentFactory).join(' ')}`, {
    disableLog: true,
    signal,
  });
  let last = '';
  for await (const message of readline.createInterface({ input: stdout })) {
    const request = requestTextOf(message);
    if (request !== last) write('stdout', `[boot] ${request}\n`);
    last = request;
  }
  await exited.catch(({ stderr, message }) => {
    throw refusal(`journalctl failed: ${`${stderr || message}`.trim().slice(-300)}`);
  });
  return {};
};

/**
 * One boot stage of the `commission` executor action on the boot service. Only `boot-publish` names a plan: the
 * activation reads the signed plan that brought the release here.
 * @param {{args: object, body?: AsyncIterable<Buffer>, root: string, authorityKey: string, self: string,
 *   write?: Function, signal?: AbortSignal, host?: BootHost}} params - `root`: the commissioning root of this host;
 *   `self`: its node id; `write` and `signal`: those of {@link followBootRequests}.
 * @returns {Promise<object>} The answer.
 * @memberof NfsRootBoot
 */
const bootSession = async ({ args, body = [], root, authorityKey, self, write, signal, host = BOOT_HOST }) => {
  const { stage, nodeId, planId, architecture, address, macAddresses, releaseId } = args;
  if (stage === 'boot-status') return bootServiceStatus({ nodeId, architecture, address, root, self, host });
  if (stage === 'boot-activate') return activateBoot({ nodeId, releaseId, root, authorityKey, self, host });
  if (stage === 'boot-requests') return followBootRequests({ address, macAddresses, write, signal });
  const { plan, artifacts } = readCommissioningPlan({
    directory: commissioningPathsOf({ root, nodeId, planId }).plan,
    authorityKey,
    run: host.run,
  });
  return publishBoot({ plan, artifacts, body, root, self, host });
};

export {
  BOOT_HOST,
  MAAS_UEFI_LOADERS,
  activateBoot,
  bootDigestsOf,
  bootServiceStatus,
  bootSession,
  followBootRequests,
  openFirewall,
  publishBoot,
};
