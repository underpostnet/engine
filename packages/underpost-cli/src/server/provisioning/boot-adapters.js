/**
 * The boot adapters of a network-root node. A workflow profile names its adapter in `boot.adapter`, and nothing else
 * selects one. An adapter owns what is special to a platform: its firmware, its EEPROM and the network drivers of its
 * boot path. The NFS root engine is the same for each adapter: GRUB, the kernel and the initramfs come over TFTP from
 * the boot service, and the root file system from the NFS target.
 * @module packages/underpost-cli/src/server/provisioning/boot-adapters.js
 * @namespace BootAdapters
 */

import { EEPROM_NETWORK_MODES, eepromBoardProblems } from './rpi-eeprom.js';

/**
 * Each boot adapter.
 * - `architectures`: the architectures it boots.
 * - `firmware`: the boot service keeps the files of the firmware that the profile pins in the TFTP directory of the node.
 * - `eepromBoard`: the board of `rpi-eeprom.js` that the operator prepares once; empty for a platform with none.
 * - `kernelModules`: the drivers the initramfs must hold to reach the network on this platform.
 */
const BOOT_ADAPTERS = Object.freeze({
  'pftf-rpi4-uefi': Object.freeze({
    architectures: Object.freeze(['arm64']),
    firmware: true,
    eepromBoard: 'rpi4-model-b',
    kernelModules: Object.freeze(['genet', 'mdio-bcm-unimac', 'broadcom']),
  }),
  'uefi-pxe': Object.freeze({
    architectures: Object.freeze(['amd64', 'arm64']),
    firmware: false,
    eepromBoard: '',
    kernelModules: Object.freeze([]),
  }),
});

/**
 * Why a boot section names no adapter that boots an architecture; empty when it does.
 * @param {{adapter: string}} boot - The boot section of a profile, of a resolved configuration or of a spec.
 * @param {string} architecture
 * @returns {string[]}
 * @memberof BootAdapters
 */
const bootAdapterProblems = (boot, architecture) => {
  const adapter = BOOT_ADAPTERS[boot?.adapter];
  if (!adapter) return [`boot.adapter '${boot?.adapter ?? ''}' is not ${Object.keys(BOOT_ADAPTERS).join(' or ')}`];
  return adapter.architectures.includes(architecture)
    ? []
    : [`the boot adapter ${boot.adapter} boots ${adapter.architectures.join(', ')}, not ${architecture}`];
};

/**
 * Why the boot section of a profile does not fit its adapter; empty when it does.
 * @param {{adapter: string, hardware?: string[], firmware?: object, files?: string[]}} boot
 * @param {string} architecture
 * @returns {string[]}
 * @memberof BootAdapters
 */
const bootProfileProblems = (boot, architecture) => {
  const problems = bootAdapterProblems(boot, architecture);
  const adapter = BOOT_ADAPTERS[boot?.adapter];
  if (!adapter) return problems;
  if (adapter.firmware && !(boot.firmware && boot.files?.length && boot.hardware?.length))
    problems.push(`the boot adapter ${boot.adapter} needs its hardware, its pinned firmware and the files of it`);
  if (!adapter.firmware && (boot.firmware || boot.files))
    problems.push(`the boot adapter ${boot.adapter} publishes no firmware`);
  return problems;
};

/**
 * Why a machine cannot boot with the resolved boot section of its node; empty when it can.
 * @param {{boot: object, model?: string}} params - `boot`: the boot section of a resolved configuration or of a spec.
 * @returns {string[]}
 * @memberof BootAdapters
 */
const bootMachineProblems = ({ boot, model = '' }) => {
  const { adapter: id, hardware = [], networkMode, staticNetwork, tftpPrefix } = boot;
  const { eepromBoard } = BOOT_ADAPTERS[id];
  const problems = [];
  if (hardware.length && !hardware.includes(model))
    problems.push(`the boot adapter ${id} boots ${hardware.join(', ')}, and the machine model is '${model}'`);
  if (eepromBoard)
    problems.push(...eepromBoardProblems({ board: eepromBoard, tftpPrefix, networkMode, staticNetwork }));
  else if (networkMode !== EEPROM_NETWORK_MODES[0])
    problems.push(`the boot adapter ${id} has no EEPROM: its firmware takes its address from DHCP`);
  return problems;
};

export { BOOT_ADAPTERS, bootAdapterProblems, bootMachineProblems, bootProfileProblems };
