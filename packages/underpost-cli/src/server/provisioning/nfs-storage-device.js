/**
 * The storage of an NFS target: its inspection, its preparation and the check of its mount. It is a directory on the
 * primary disk of the target, or a disk of its own. It runs on the target, as root, through the typed `nfs-root`
 * executor action. {@link storagePlanOf} decides everything from one inventory, so the authority shows the same plan
 * that the target runs. Only an authorization that repeats the serial number of a disk of its own formats it, and no
 * device in use is ever formatted.
 * @module packages/underpost-cli/src/server/provisioning/nfs-storage-device.js
 * @namespace NfsStorageDevice
 */

import fs from 'node:fs';
import nodePath from 'node:path';
import { runCommandSync } from '@underpostnet/runtime/process';
import { NFS_SERVER_DROP_IN } from './nfs-root.js';

/** The file system the preparation makes. The mount gives no privilege to a file of a node. */
const NFS_FILE_SYSTEM = Object.freeze({
  type: 'xfs',
  label: 'nfs-root',
  options: 'defaults,nodev,nosuid,nofail',
});

/** The mount of a directory of the primary disk, on itself: the file system stays, and its files get no privilege. */
const NFS_DIRECTORY = Object.freeze({ type: 'none', options: 'bind,nodev,nosuid,nofail' });

/** The mount of a storage policy. */
const mountOf = ({ primaryDisk }) => (primaryDisk ? NFS_DIRECTORY : NFS_FILE_SYSTEM);

/** `lsblk` nests the partitions of a disk only when NAME is one of the columns. */
const LSBLK_COLUMNS = 'NAME,PATH,TYPE,SIZE,MODEL,SERIAL,RO,FSTYPE,LABEL,UUID,MOUNTPOINTS';

/** The disk signatures of a device that belongs to another storage layer. */
const LAYERED = Object.freeze(['LVM2_member', 'linux_raid_member', 'crypto_LUKS', 'swap', 'zfs_member']);

const refusal = (message) => Object.assign(new Error(`[nfs-root] ${message}`), { expected: true, code: 3 });

const quiet = { silentOnError: true, disableLog: true };

/**
 * The host this module works on: its commands and its system files.
 * @typedef {{run: Function, statfs: Function, realpath: Function, exports: string, exportsDirectory: string, dropIn: string,
 *   rmtab: string, fstab: string, deviceLinks: string}} NfsHost
 * @memberof NfsStorageDevice
 */

/** The files of a Rocky Linux host. */
const NFS_HOST = Object.freeze({
  run: runCommandSync,
  statfs: fs.statfsSync,
  realpath: fs.realpathSync,
  exports: '/etc/exports',
  exportsDirectory: '/etc/exports.d',
  dropIn: NFS_SERVER_DROP_IN.file,
  rmtab: '/var/lib/nfs/rmtab',
  fstab: '/etc/fstab',
  deviceLinks: '/dev/disk/by-id',
});

const readText = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');

/** The output of a command that must succeed. */
const required = (host, command, args) => {
  const { code, stdout, stderr } = host.run(command, args, quiet);
  if (code !== 0) throw refusal(`${command} ${args.join(' ')} exited ${code}: ${`${stderr}`.trim().slice(-300)}`);
  return `${stdout ?? ''}`.trim();
};

const realPath = (path, realpath = fs.realpathSync) => {
  try {
    return realpath(path);
  } catch {
    return '';
  }
};

/** The entries of an fstab text. */
const fstabEntriesOf = (text) =>
  text
    .split('\n')
    .map((line) => line.replace(/#.*/, '').trim().split(/\s+/))
    .filter((fields) => fields.length >= 3)
    .map(([source, mountPoint, fsType, options = 'defaults']) => ({ source, mountPoint, fsType, options }));

/**
 * The disks, partitions and volumes of this host, each with its stable names, its content and its use. It changes
 * nothing.
 * @param {{host?: NfsHost}} [params]
 * @returns {{devices: object[], fstab: object[]}} `parts`: the devices on top of a device; `serial`: the one of the
 *   disk, also for its partitions and volumes.
 * @memberof NfsStorageDevice
 */
const storageInventory = ({ host = NFS_HOST } = {}) => {
  const { blockdevices } = JSON.parse(required(host, 'lsblk', ['-J', '-b', '-o', LSBLK_COLUMNS]));
  const links = {};
  for (const name of fs.existsSync(host.deviceLinks) ? fs.readdirSync(host.deviceLinks).sort() : []) {
    const link = nodePath.join(host.deviceLinks, name);
    (links[realPath(link, host.realpath)] ??= []).push(`/dev/disk/by-id/${name}`);
  }
  const flat = (device, disk = {}) => {
    const { children = [], path, type } = device;
    const mountPoints = (device.mountpoints ?? []).filter(Boolean);
    const [mountPoint] = mountPoints;
    const space = mountPoint?.startsWith('/') ? host.statfs(mountPoint) : null;
    const entry = {
      path,
      type,
      byId: links[path] ?? [],
      model: `${device.model ?? disk.model ?? ''}`.trim(),
      serial: `${device.serial ?? disk.serial ?? ''}`.trim(),
      sizeBytes: Number(device.size) || 0,
      readOnly: Boolean(device.ro),
      fsType: device.fstype ?? '',
      label: device.label ?? '',
      uuid: device.uuid ?? '',
      mountPoints,
      freeBytes: space ? space.bavail * space.bsize : null,
      parts: children.map((child) => child.path),
    };
    return [entry, ...children.flatMap((child) => flat(child, entry))];
  };
  // lsblk lists a volume one time below each of its disks.
  const devices = blockdevices
    .flatMap((device) => flat(device))
    .filter(({ type }) => !['loop', 'rom'].includes(type))
    .filter(({ path }, index, all) => all.findIndex((entry) => entry.path === path) === index);
  return { devices, fstab: fstabEntriesOf(readText(host.fstab)) };
};

/**
 * The device of the file system that holds a directory, by the longest mount point above it. A mount on the directory
 * itself does not count.
 * @param {{inventory: object, directory: string}} params - `inventory`: {@link storageInventory}.
 * @returns {object|null}
 * @memberof NfsStorageDevice
 */
const deviceBelow = ({ inventory, directory }) => {
  const [found] = inventory.devices
    .flatMap((device) => device.mountPoints.map((path) => ({ device, path })))
    .filter(({ path }) => path === '/' || directory.startsWith(`${path}/`))
    .sort((a, b) => b.path.length - a.path.length);
  return found?.device ?? null;
};

/**
 * What the preparation of a target does to the device of its policy. It changes nothing.
 * @param {{inventory: object, storage: {device: string, serial: string, mountPoint: string, exportRoot: string,
 *   primaryDisk?: boolean}, serial?: string}} params - `inventory`: {@link storageInventory}; `primaryDisk`: the
 *   storage is a directory of the disk in use; `serial`: the authorization to format, the serial number of the disk.
 * @returns {{device: object|null, blockers: string[], steps: Array<{id: string, detail: string}>,
 *   format: {needed: boolean, authorized: boolean, erases: string}}} `steps`: what is missing, in order.
 * @memberof NfsStorageDevice
 */
const storagePlanOf = ({ inventory, storage, serial = '' }) => {
  const { devices, fstab } = inventory;
  const { mountPoint, exportRoot, primaryDisk } = storage;
  const uuid = storage.device.startsWith('/dev/disk/by-uuid/') ? nodePath.basename(storage.device) : '';
  const device = devices.find((entry) => (uuid ? entry.uuid === uuid : entry.byId.includes(storage.device))) ?? null;
  const none = { needed: false, authorized: false, erases: '' };
  if (!device) return { device, blockers: [`the device ${storage.device} is absent`], steps: [], format: none };
  const blockers = [];
  const need = (condition, problem) => condition || blockers.push(problem);
  const holder = devices.find((entry) => entry !== device && entry.mountPoints.includes(mountPoint));
  const entry = fstab.find((held) => held.mountPoint === mountPoint);
  const mounted = device.mountPoints.includes(mountPoint);
  need(
    device.serial === storage.serial,
    `the serial number of ${storage.device} is ${device.serial || 'absent'}, not ${storage.serial} of the policy`,
  );
  need(!device.readOnly, `${storage.device} is read-only`);
  need(!holder, `${mountPoint} holds ${holder?.path}, not ${storage.device}`);
  if (primaryDisk) {
    const below = deviceBelow({ inventory, directory: mountPoint });
    need(below === device, `${mountPoint} is a directory of ${below?.path ?? 'no device'}, not of ${storage.device}`);
    need(!serial, `${storage.device} holds the system of the target: nothing formats it`);
  } else {
    const elsewhere = device.mountPoints.filter((path) => path !== mountPoint);
    need(!elsewhere.length, `${storage.device} is in use at ${elsewhere.join(', ')}`);
    need(
      !device.parts.length,
      `${storage.device} holds ${device.parts.join(', ')}: name one partition, or an empty disk`,
    );
    need(!LAYERED.includes(device.fsType), `${storage.device} is a ${device.fsType} device`);
  }
  const needed = !primaryDisk && device.fsType !== NFS_FILE_SYSTEM.type;
  const format = {
    needed,
    authorized: needed && Boolean(serial) && serial === device.serial,
    erases: needed && device.fsType ? `${device.fsType} ${device.label}`.trim() : '',
  };
  if (needed) {
    need(
      !uuid,
      `${storage.device} holds no ${NFS_FILE_SYSTEM.type}: name a device to format by its /dev/disk/by-id name`,
    );
    need(!serial || format.authorized, `the serial number of ${storage.device} is ${device.serial}, not ${serial}`);
  }
  const named = primaryDisk
    ? [mountPoint]
    : [storage.device, device.path, ...device.byId, `UUID=${device.uuid}`, `/dev/disk/by-uuid/${device.uuid}`];
  const { type, options } = mountOf(storage);
  need(!entry || (!needed && named.includes(entry.source)), `/etc/fstab mounts ${entry?.source} at ${mountPoint}`);
  const steps = [
    ...(needed
      ? [{ id: 'format', detail: `mkfs.${NFS_FILE_SYSTEM.type} -L ${NFS_FILE_SYSTEM.label} ${device.path}` }]
      : []),
    ...(entry ? [] : [{ id: 'fstab', detail: `${mountPoint} ${type} ${options}` }]),
    ...(mounted ? [] : [{ id: 'mount', detail: mountPoint }]),
    { id: 'directories', detail: nodePath.join(exportRoot, 'nodes') },
  ];
  return { device, blockers, steps, format };
};

/**
 * Why the storage of a target is not the persistent mount of its policy; empty when it is. A directory with no mount of
 * its own, another device, or a mount that no unit restores after a reboot is refused.
 * @param {object} storage - The storage policy: `exportRoot`, `mountPoint`, `device`, `primaryDisk`.
 * @param {NfsHost} host
 * @returns {string[]}
 * @memberof NfsStorageDevice
 */
const storageProblems = ({ exportRoot, mountPoint, device, primaryDisk }, host) => {
  const mount = host.run('findmnt', ['-n', '-o', 'SOURCE', '--mountpoint', mountPoint], quiet);
  const source = `${mount.stdout ?? ''}`.trim();
  if (mount.code !== 0 || !source)
    return [`nothing is mounted at ${mountPoint}: prepare ${device} with --storage-prepare --apply`];
  const problems = [];
  const expected = realPath(device, host.realpath);
  if (!expected) problems.push(`the device ${device} is absent`);
  else {
    // findmnt names a mounted directory as `<device>[<path in its file system>]`.
    const [, held, directory = ''] = /^([^[]*)(?:\[(.*)\])?$/.exec(source) ?? [];
    const placed = primaryDisk ? directory && mountPoint.endsWith(directory) : !directory;
    if (realPath(held, host.realpath) !== expected || !placed)
      problems.push(`${mountPoint} holds ${source}, not ${primaryDisk ? 'its directory on ' : ''}${device}`);
  }
  const unit = host.run('systemctl', ['show', '--property=FragmentPath', '--value', mountPoint], quiet);
  if (!`${unit.stdout ?? ''}`.trim())
    problems.push(`no unit mounts ${mountPoint} at boot: prepare ${device} with --storage-prepare --apply`);
  if (fs.existsSync(exportRoot)) {
    const held = `${host.run('findmnt', ['-n', '-o', 'TARGET', '--target', exportRoot], quiet).stdout ?? ''}`.trim();
    if (realPath(exportRoot) !== exportRoot || held !== mountPoint)
      problems.push(`${exportRoot} is on ${held || 'no mount'}, not on ${mountPoint}`);
  }
  return problems;
};

/**
 * Prepares the storage of a target: the file system, the mount at each boot and the directories of the nodes. A step that
 * is done is not repeated, so a second run changes nothing.
 * @param {{storage: object, serial?: string, host?: NfsHost}} params - `serial`: see {@link storagePlanOf}.
 * @returns {{device: string, serial: string, steps: string[], sizeBytes: number, freeBytes: number}} The evidence.
 * @memberof NfsStorageDevice
 */
const prepareStorage = ({ storage, serial = '', host = NFS_HOST }) => {
  const { device, blockers, steps, format } = storagePlanOf({ inventory: storageInventory({ host }), storage, serial });
  if (blockers.length) throw refusal(`the storage is not prepared: ${blockers.join('; ')}`);
  if (format.needed && !format.authorized)
    throw refusal(`${storage.device} holds ${format.erases || 'no file system'}: a format needs its serial number`);
  const { mountPoint, exportRoot, primaryDisk } = storage;
  const actions = {
    format: () => {
      required(host, 'mkfs.xfs', ['-q', '-f', '-L', NFS_FILE_SYSTEM.label, device.path]);
      required(host, 'udevadm', ['settle']);
    },
    fstab: () => {
      const source = primaryDisk
        ? mountPoint
        : `UUID=${required(host, 'blkid', ['-p', '-s', 'UUID', '-o', 'value', device.path])}`;
      const { type, options } = mountOf(storage);
      const text = readText(host.fstab);
      const staged = `${host.fstab}.underpost`;
      const line = `${source} ${mountPoint} ${type} ${options} 0 0\n`;
      fs.writeFileSync(staged, `${text}${text && !text.endsWith('\n') ? '\n' : ''}${line}`, { mode: 0o644 });
      fs.renameSync(staged, host.fstab);
      required(host, 'systemctl', ['daemon-reload']);
    },
    mount: () => {
      fs.mkdirSync(mountPoint, { recursive: true, mode: 0o755 });
      required(host, 'mount', [mountPoint]);
    },
    directories: () => fs.mkdirSync(nodePath.join(exportRoot, 'nodes'), { recursive: true, mode: 0o711 }),
  };
  for (const { id } of steps) actions[id]();
  const problems = storageProblems(storage, host);
  if (problems.length) throw refusal(problems.join('; '));
  const { bavail, bsize } = host.statfs(mountPoint);
  return {
    device: storage.device,
    serial: device.serial,
    steps: steps.map(({ id }) => id),
    sizeBytes: device.sizeBytes,
    freeBytes: bavail * bsize,
  };
};

export {
  NFS_HOST,
  deviceBelow,
  prepareStorage,
  quiet,
  readText,
  realPath,
  required,
  storageInventory,
  storagePlanOf,
  storageProblems,
};
