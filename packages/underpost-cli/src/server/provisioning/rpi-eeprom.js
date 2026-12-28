/**
 * The network boot configuration of a bootloader EEPROM. {@link EEPROM_BOARDS} is the switch between boards: each one
 * holds its limits and its boot order, and {@link buildEepromConfig} is the one text generator. The configuration is a
 * pure function of the boot section of a signed plan, so the authority proves that a bundle is the one of a plan. An
 * operator applies the bundle once, from Raspberry Pi OS Lite on a temporary SD card.
 * @module packages/underpost-cli/src/server/provisioning/rpi-eeprom.js
 * @namespace RpiEeprom
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import { isIP } from 'node:net';
import nodePath from 'node:path';
import { zipFromLocalFiles } from '@underpostnet/runtime/zip';

const SCRIPTS_ROOT = nodePath.resolve(import.meta.dirname, '../../../scripts');

/**
 * The boards with a configurable bootloader EEPROM.
 * - `prefixLimit`: the longest `TFTP_PREFIX_STR` of the bootloader.
 * - `bootOrder`: read from the right. Network, then SD card, then again: a node waits for its boot service, and an SD
 *   card starts only when the network gives no firmware.
 */
const EEPROM_BOARDS = Object.freeze({
  'rpi4-model-b': Object.freeze({
    model: 'Raspberry Pi 4 Model B',
    chip: '2711',
    prefixLimit: 32,
    bootOrder: '0xf12',
  }),
});

/** How the bootloader gets its address: from the DHCP server of the network, or from the EEPROM. */
const EEPROM_NETWORK_MODES = Object.freeze(['dhcp', 'static']);

/** The directory of a bundle and its files. */
const EEPROM_BUNDLE = 'eeprom-bootstrap';
const EEPROM_FILES = Object.freeze({
  config: 'eeprom-boot.conf',
  apply: 'apply-eeprom-config.sh',
  verify: 'verify-eeprom-config.sh',
  manifest: 'manifest.json',
  readme: 'README.md',
});

const PREFIX = /^[a-z0-9][a-z0-9./-]*\/$/;

const bundleSource = (name) => fs.readFileSync(nodePath.join(SCRIPTS_ROOT, name), 'utf8');
const isIPv4 = (value) => isIP(`${value ?? ''}`) === 4;
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

/**
 * Why a board cannot take a TFTP prefix and a network mode; empty when it can.
 * @param {{board: string, tftpPrefix: string, networkMode: string,
 *   staticNetwork: {address: string, netmask: string, gateway: string}|null}} params - `gateway`: empty when the TFTP
 *   server is in the subnet of the board.
 * @returns {string[]}
 * @memberof RpiEeprom
 */
const eepromBoardProblems = ({ board, tftpPrefix, networkMode, staticNetwork = null }) => {
  const held = EEPROM_BOARDS[board];
  if (!held) return [`'${board}' is no board with an EEPROM: ${Object.keys(EEPROM_BOARDS).join(', ')}`];
  const problems = [];
  const need = (condition, problem) => condition || problems.push(problem);
  need(PREFIX.test(`${tftpPrefix}`), `the TFTP prefix '${tftpPrefix}' is no directory that ends with /`);
  need(
    `${tftpPrefix}`.length <= held.prefixLimit,
    `the TFTP prefix '${tftpPrefix}' has ${`${tftpPrefix}`.length} characters, and the EEPROM of a ${held.model} ` +
      `takes ${held.prefixLimit}: use a shorter node id`,
  );
  need(EEPROM_NETWORK_MODES.includes(networkMode), `network mode '${networkMode}' is not dhcp or static`);
  if (networkMode === 'static')
    need(
      isIPv4(staticNetwork?.address) &&
        isIPv4(staticNetwork?.netmask) &&
        (!staticNetwork.gateway || isIPv4(staticNetwork.gateway)),
      'a static EEPROM names the address and the netmask of the board',
    );
  else need(!staticNetwork, 'a DHCP EEPROM names no static address');
  return problems;
};

/**
 * The text of the EEPROM configuration of a board. The MAC address of the board stays the one of its hardware.
 * `ENABLE_SELF_UPDATE=0`: no file of the TFTP service replaces the bootloader.
 * @param {object} params - The parameters of {@link eepromBoardProblems}, and `tftpServer`: the IPv4 address of the boot
 *   service.
 * @returns {string}
 * @memberof RpiEeprom
 */
const buildEepromConfig = (params) => {
  const problems = eepromBoardProblems(params);
  if (!isIPv4(params.tftpServer)) problems.push(`the TFTP server '${params.tftpServer}' is no IPv4 address`);
  if (problems.length) throw new Error(`[eeprom] ${problems.join('; ')}`);
  const { board, tftpServer, tftpPrefix, networkMode, staticNetwork } = params;
  const network =
    networkMode === 'static'
      ? [
          `CLIENT_IP=${staticNetwork.address}`,
          `SUBNET=${staticNetwork.netmask}`,
          ...(staticNetwork.gateway ? [`GATEWAY=${staticNetwork.gateway}`] : []),
        ]
      : ['DHCP_TIMEOUT=45000', 'DHCP_REQ_TIMEOUT=4000'];
  return [
    '[all]',
    'BOOT_UART=0',
    'WAKE_ON_GPIO=1',
    'POWER_OFF_ON_HALT=0',
    'ENABLE_SELF_UPDATE=0',
    'NET_INSTALL_ENABLED=0',
    `BOOT_ORDER=${EEPROM_BOARDS[board].bootOrder}`,
    ...network,
    'TFTP_FILE_TIMEOUT=30000',
    `TFTP_IP=${tftpServer}`,
    'TFTP_PREFIX=1',
    `TFTP_PREFIX_STR=${tftpPrefix}`,
    '',
  ].join('\n');
};

/** The guide of a bundle, for the operator at the Pi: a template with the values of its manifest. */
const readmeOf = ({ nodeId, hardware, network, tftp, config }) => {
  const values = {
    nodeId,
    model: hardware.model,
    tftpAddress: tftp.address,
    tftpNode: tftp.nodeId,
    tftpPrefix: tftp.prefix,
    address: network.mode === 'static' ? `static, ${network.address}` : 'from DHCP',
    configSha256: config.sha256,
  };
  return bundleSource('rpi-eeprom-readme.md').replace(/\{\{(\w+)\}\}/g, (_, name) => values[name]);
};

/**
 * The files of the bundle of one node.
 * @param {{nodeId: string, adapter: string, board: string, model: string, service: {nodeId: string, address: string},
 *   tftpPrefix: string, networkMode: string, staticNetwork: object|null, plan?: {planId: string, digest: string}|null}}
 *   params - `plan`: the signed plan the values come from.
 * @returns {{manifest: object, files: Record<string, string>}}
 * @memberof RpiEeprom
 */
const eepromBundleOf = ({
  nodeId,
  adapter,
  board,
  model,
  service,
  tftpPrefix,
  networkMode,
  staticNetwork,
  plan = null,
}) => {
  const text = buildEepromConfig({ board, tftpServer: service.address, tftpPrefix, networkMode, staticNetwork });
  const manifest = {
    kind: 'underpost-eeprom-bootstrap',
    schemaVersion: 1,
    nodeId,
    adapter,
    hardware: { board, model, chip: EEPROM_BOARDS[board].chip },
    network: { mode: networkMode, ...(staticNetwork ?? {}) },
    tftp: { nodeId: service.nodeId, address: service.address, prefix: tftpPrefix },
    config: { file: EEPROM_FILES.config, sha256: sha256(text) },
    plan,
  };
  return {
    manifest,
    files: {
      [EEPROM_FILES.config]: text,
      [EEPROM_FILES.apply]: bundleSource('rpi-eeprom-apply.sh'),
      [EEPROM_FILES.verify]: bundleSource('rpi-eeprom-verify.sh'),
      [EEPROM_FILES.manifest]: `${JSON.stringify(manifest, null, 2)}\n`,
      [EEPROM_FILES.readme]: readmeOf(manifest),
    },
  };
};

/**
 * Writes a bundle to `<directory>/<node-id>/eeprom-bootstrap`, and beside it `<node-id>-eeprom-bootstrap.zip`, which
 * holds that directory with all its files.
 * @param {{directory: string, bundle: {manifest: object, files: Record<string, string>}}} params
 * @returns {Promise<{directory: string, archive: string, changed: boolean}>} `changed`: no bundle with the same EEPROM
 *   configuration was there.
 * @memberof RpiEeprom
 */
const writeEepromBundle = async ({ directory, bundle }) => {
  const { nodeId } = bundle.manifest;
  const root = nodePath.join(nodePath.resolve(directory), nodeId);
  const target = nodePath.join(root, EEPROM_BUNDLE);
  const archive = nodePath.join(root, `${nodeId}-${EEPROM_BUNDLE}.zip`);
  const held = nodePath.join(target, EEPROM_FILES.config);
  const changed = !fs.existsSync(held) || sha256(fs.readFileSync(held)) !== bundle.manifest.config.sha256;
  fs.mkdirSync(target, { recursive: true });
  for (const [name, text] of Object.entries(bundle.files))
    fs.writeFileSync(nodePath.join(target, name), text, { mode: name.endsWith('.sh') ? 0o755 : 0o644 });
  const entries = Object.keys(bundle.files).map((name) => ({
    localPath: nodePath.join(target, name),
    entryName: `${EEPROM_BUNDLE}/${name}`,
  }));
  fs.writeFileSync(archive, await zipFromLocalFiles(entries));
  return { directory: target, archive, changed };
};

export {
  EEPROM_BOARDS,
  EEPROM_BUNDLE,
  EEPROM_FILES,
  EEPROM_NETWORK_MODES,
  buildEepromConfig,
  eepromBoardProblems,
  eepromBundleOf,
  writeEepromBundle,
};
