// Unit: the plan and the preparation of the storage of an NFS target, against a host in memory.

import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  deviceBelow,
  prepareStorage,
  storageInventory,
  storagePlanOf,
  storageProblems,
} from '../../../packages/underpost-cli/src/server/provisioning/nfs-storage-device.js';

const DEVICE = '/dev/disk/by-id/ata-Fixture_0001';
const SERIAL = 'FIXTURE0001';
const UUID = '0f0f0f0f-0000-4000-8000-000000000001';

let scratch;
let disk;
let calls;

beforeEach(() => {
  scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-storage-'));
  fs.mkdirSync(nodePath.join(scratch, 'by-id'));
  for (const name of ['ata-Fixture_0001', 'wwn-0x1']) fs.symlinkSync('/dev/sdb', nodePath.join(scratch, 'by-id', name));
  fs.writeFileSync(nodePath.join(scratch, 'fstab'), '# system\nUUID=root / xfs defaults 0 0');
  disk = {
    path: '/dev/sdb',
    type: 'disk',
    size: 10 ** 12,
    model: 'Fixture',
    serial: SERIAL,
    ro: false,
    mountpoints: [null],
  };
  calls = [];
});

afterEach(() => fs.rmSync(scratch, { recursive: true, force: true }));

const storageOf = (change = {}) => ({
  device: DEVICE,
  serial: SERIAL,
  primaryDisk: false,
  mountPoint: nodePath.join(scratch, 'srv'),
  exportRoot: nodePath.join(scratch, 'srv/exports'),
  minFreeBytes: 1024,
  ...change,
});

/** The JSON of `lsblk`: it nests the devices only with the NAME column. */
const lsblkOf = (devices, args) => {
  const flat = (device) => [{ ...device, children: undefined }, ...(device.children ?? []).flatMap(flat)];
  const nested = args.at(-1).split(',').includes('NAME');
  return JSON.stringify({ blockdevices: nested ? devices : devices.flatMap(flat) });
};

/** A host whose disk changes with the commands of the preparation. */
const hostOf = (change = {}) => {
  const root = {
    path: '/dev/sda',
    type: 'disk',
    size: 5e11,
    serial: 'SYSTEM',
    fstype: 'xfs',
    uuid: 'root',
    mountpoints: ['/'],
  };
  const answers = {
    lsblk: (args) => lsblkOf([root, disk], args),
    'mkfs.xfs': () => {
      Object.assign(disk, { fstype: 'xfs', label: 'nfs-root', uuid: UUID });
      return '';
    },
    blkid: () => disk.uuid,
    mount: ([target]) => {
      disk.mountpoints = [target];
      return '';
    },
    findmnt: (args) => (args.includes('--target') ? disk.mountpoints[0] : disk.path),
    systemctl: ([verb]) => (verb === 'show' ? '/run/systemd/generator/srv.mount' : ''),
  };
  return {
    run: (command, args) => {
      calls.push([command, ...args].join(' '));
      return { code: 0, stdout: answers[command]?.(args) ?? '', stderr: '' };
    },
    statfs: () => ({ bavail: 10 ** 9, bsize: 4096 }),
    realpath: (path) => (path.includes('Fixture_0001') || path.includes('wwn') ? '/dev/sdb' : path),
    fstab: nodePath.join(scratch, 'fstab'),
    deviceLinks: nodePath.join(scratch, 'by-id'),
    ...change,
  };
};

const planOf = (change = {}, serial = '') =>
  storagePlanOf({ inventory: storageInventory({ host: hostOf() }), storage: storageOf(change), serial });

describe('the storage of an NFS target', () => {
  it('lists each device with its stable names, serial number, content and use, and changes nothing', () => {
    const { devices, fstab } = storageInventory({ host: hostOf() });
    expect(devices.map(({ path }) => path)).toEqual(['/dev/sda', '/dev/sdb']);
    expect(devices[1]).toMatchObject({
      byId: [DEVICE, '/dev/disk/by-id/wwn-0x1'],
      serial: SERIAL,
      model: 'Fixture',
      fsType: '',
      mountPoints: [],
      freeBytes: null,
    });
    expect(fstab).toEqual([{ source: 'UUID=root', mountPoint: '/', fsType: 'xfs', options: 'defaults' }]);
    expect(calls.every((call) => call.startsWith('lsblk'))).toBe(true);
  });

  it('plans a format for an empty disk, and only its own serial number authorizes it', () => {
    const plan = planOf();
    expect(plan.blockers).toEqual([]);
    expect(plan.steps.map(({ id }) => id)).toEqual(['format', 'fstab', 'mount', 'directories']);
    expect(plan.format).toEqual({ needed: true, authorized: false, erases: '' });
    expect(planOf({}, SERIAL).format.authorized).toBe(true);
    expect(planOf({}, 'OTHER').blockers.join()).toMatch(/serial number of .* is FIXTURE0001, not OTHER/);
    expect(planOf({ serial: 'OTHER' }, 'OTHER').blockers.join()).toMatch(/is FIXTURE0001, not OTHER of the policy/);
    disk.fstype = 'ext4';
    disk.label = 'photos';
    expect(planOf().format.erases).toBe('ext4 photos');
  });

  it.each([
    ['in use', () => (disk.mountpoints = ['/data']), /is in use at \/data/],
    [
      'with partitions',
      () => (disk.children = [{ path: '/dev/sdb1', type: 'part', mountpoints: [] }]),
      /holds \/dev\/sdb1/,
    ],
    ['of LVM', () => (disk.fstype = 'LVM2_member'), /is a LVM2_member device/],
    [
      'with no serial number',
      () => (disk.serial = null),
      /serial number of .* is absent, not FIXTURE0001 of the policy/,
    ],
    ['that is read-only', () => (disk.ro = true), /is read-only/],
  ])('refuses a disk %s, also with its serial number', (_, change, blocker) => {
    change();
    expect(planOf({}, SERIAL).blockers.join()).toMatch(blocker);
    expect(() => prepareStorage({ storage: storageOf(), serial: SERIAL, host: hostOf() })).toThrow(blocker);
    expect(calls.some((call) => call.startsWith('mkfs'))).toBe(false);
  });

  it('refuses an absent disk, and the disk of the system', () => {
    expect(planOf({ device: '/dev/disk/by-id/none' }).blockers).toEqual(['the device /dev/disk/by-id/none is absent']);
    expect(planOf({ device: '/dev/disk/by-uuid/root' }).blockers.join()).toMatch(/is in use at \//);
  });

  it('never formats with no authorization, then prepares the disk, and a second run changes nothing', () => {
    const storage = storageOf();
    const host = hostOf();
    expect(() => prepareStorage({ storage, host })).toThrow(/a format needs its serial number/);
    expect(calls.some((call) => call.startsWith('mkfs'))).toBe(false);
    expect(prepareStorage({ storage, serial: SERIAL, host })).toMatchObject({
      serial: SERIAL,
      steps: ['format', 'fstab', 'mount', 'directories'],
    });
    const fstab = fs.readFileSync(host.fstab, 'utf8');
    expect(fstab.split('\n')).toEqual([
      '# system',
      'UUID=root / xfs defaults 0 0',
      `UUID=${UUID} ${storage.mountPoint} xfs defaults,nodev,nosuid,nofail 0 0`,
      '',
    ]);
    expect(fs.statSync(nodePath.join(storage.exportRoot, 'nodes')).isDirectory()).toBe(true);
    expect(storageProblems(storage, host)).toEqual([]);
    calls = [];
    expect(prepareStorage({ storage, serial: SERIAL, host }).steps).toEqual(['directories']);
    expect(calls.some((call) => /^(mkfs|mount )/.test(call))).toBe(false);
    expect(fs.readFileSync(host.fstab, 'utf8')).toBe(fstab);
  });

  describe('on the primary disk', () => {
    const ROOT_NAME = '/dev/disk/by-id/dm-name-rl-root';
    let mounted;

    /** A Rocky minimal install: the root file system is a volume of the one disk. */
    const primaryHost = () => {
      const volume = () => ({
        path: '/dev/dm-0',
        type: 'lvm',
        size: 1e11,
        fstype: 'xfs',
        uuid: 'root',
        mountpoints: ['/', ...mounted],
      });
      const system = () => ({
        path: '/dev/sda',
        type: 'disk',
        size: 5e11,
        serial: 'SYSTEM',
        mountpoints: [null],
        children: [
          { path: '/dev/sda1', type: 'part', size: 1e9, fstype: 'xfs', mountpoints: ['/boot'] },
          {
            path: '/dev/sda2',
            type: 'part',
            size: 4e11,
            fstype: 'LVM2_member',
            mountpoints: [null],
            children: [volume()],
          },
        ],
      });
      const base = hostOf({
        realpath: (path) => (path.endsWith('rl-root') ? '/dev/dm-0' : path),
      });
      const answers = {
        lsblk: (args) => lsblkOf([system()], args),
        mount: ([target]) => {
          mounted = [target];
          return '';
        },
        findmnt: (args) =>
          args.includes('--target') ? (mounted[0] ?? '/') : mounted[0] ? `/dev/mapper/rl-root[${mounted[0]}]` : '',
        systemctl: () => '/run/systemd/generator/srv.mount',
      };
      return {
        ...base,
        run: (command, args) => {
          calls.push([command, ...args].join(' '));
          return { code: 0, stdout: answers[command]?.(args) ?? '', stderr: '' };
        },
      };
    };
    const primaryOf = (change = {}) => storageOf({ device: ROOT_NAME, serial: 'SYSTEM', primaryDisk: true, ...change });

    beforeEach(() => {
      mounted = [];
      fs.symlinkSync('/dev/dm-0', nodePath.join(scratch, 'by-id', 'dm-name-rl-root'));
    });

    it('finds the volume below the directory, with the serial number of its disk', () => {
      const inventory = storageInventory({ host: primaryHost() });
      expect(deviceBelow({ inventory, directory: '/srv/nfs-root' })).toMatchObject({
        path: '/dev/dm-0',
        byId: [ROOT_NAME],
        serial: 'SYSTEM',
      });
      expect(deviceBelow({ inventory, directory: '/boot/nfs-root' }).path).toBe('/dev/sda1');
      expect(deviceBelow({ inventory, directory: '/bootstrap' }).path).toBe('/dev/dm-0');
    });

    it('mounts the directory on itself, formats nothing, and a second run changes nothing', () => {
      const storage = primaryOf();
      const host = primaryHost();
      expect(storageProblems(storage, host).join()).toMatch(/nothing is mounted at/);
      expect(prepareStorage({ storage, host })).toMatchObject({
        device: ROOT_NAME,
        serial: 'SYSTEM',
        steps: ['fstab', 'mount', 'directories'],
      });
      const { mountPoint } = storage;
      const fstab = fs.readFileSync(host.fstab, 'utf8');
      expect(fstab.trim().split('\n').at(-1)).toBe(`${mountPoint} ${mountPoint} none bind,nodev,nosuid,nofail 0 0`);
      expect(fs.statSync(mountPoint).mode & 0o777).toBe(0o755);
      expect(fs.statSync(nodePath.join(storage.exportRoot, 'nodes')).mode & 0o777).toBe(0o711);
      expect(storageProblems(storage, host)).toEqual([]);
      expect(prepareStorage({ storage, host }).steps).toEqual(['directories']);
      expect(calls.some((call) => /^(mkfs|blkid)/.test(call))).toBe(false);
      expect(fs.readFileSync(host.fstab, 'utf8')).toBe(fstab);
    });

    it('refuses a format, another disk below the directory, and the policy of a disk of its own', () => {
      const host = primaryHost();
      const plan = (change, serial = '') =>
        storagePlanOf({ inventory: storageInventory({ host }), storage: primaryOf(change), serial }).blockers.join();
      expect(plan({}, 'SYSTEM')).toMatch(/holds the system of the target: nothing formats it/);
      expect(plan({ serial: 'OTHER' })).toMatch(/is SYSTEM, not OTHER of the policy/);
      expect(plan({ mountPoint: '/boot/nfs-root' })).toMatch(/is a directory of \/dev\/sda1, not of/);
      expect(plan({ primaryDisk: false })).toMatch(/is in use at \//);
      const { mountPoint } = primaryOf();
      mounted = [mountPoint];
      expect(storageProblems(primaryOf({ primaryDisk: false }), host).join()).toMatch(/holds .*\[.*\], not/);
    });
  });

  it('refuses a mount point that /etc/fstab gives to another device', () => {
    const storage = storageOf();
    const host = hostOf();
    fs.appendFileSync(host.fstab, `\nUUID=other ${storage.mountPoint} xfs defaults 0 0\n`);
    expect(() => prepareStorage({ storage, serial: SERIAL, host })).toThrow(/fstab mounts UUID=other/);
  });
});
