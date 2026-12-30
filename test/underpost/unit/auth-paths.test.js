// The host evidence of a process: each container marker, a container cgroup, `container=` of PID 1 and an overlay
// root count as evidence; a systemd PID 1 alone never proves a host. The files are stubs by path. The policy is the
// one of the workspace that holds the working directory.

import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';

const { WORKLOAD_TOKEN_PATH, authPaths, hostEvidence } =
  await import('../../../packages/underpost-cli/src/server/auth/auth-paths.js');

const HOST_MOUNTS = '29 1 253:0 / / rw,relatime shared:1 - xfs /dev/mapper/rl-root rw\n';
const OVERLAY_MOUNTS = '812 700 0:94 / / rw,relatime master:1 - overlay overlay rw,lowerdir=/l,upperdir=/u\n';

const stubHost = ({ files = {}, markers = [] }) => {
  vi.spyOn(fs, 'existsSync').mockImplementation((path) => markers.includes(path));
  vi.spyOn(fs, 'readFileSync').mockImplementation((path) => {
    if (Object.hasOwn(files, path)) return files[path];
    throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
  });
};

const host = {
  '/proc/1/comm': 'systemd\n',
  '/proc/self/cgroup': '0::/user.slice/user-1000.slice/session-2.scope\n',
  '/proc/self/mountinfo': HOST_MOUNTS,
};

describe('the host evidence of a process', () => {
  afterEach(() => vi.restoreAllMocks());

  it('finds no container on a host with systemd as PID 1', () => {
    stubHost({ files: host });
    expect(hostEvidence()).toEqual({ container: [], init: 'systemd', workload: { token: '', podUid: '' } });
  });

  it('finds a container that runs systemd as PID 1 by each other evidence', () => {
    for (const [stub, evidence] of [
      [{ markers: ['/run/systemd/container'] }, '/run/systemd/container'],
      [{ markers: ['/run/.containerenv'] }, '/run/.containerenv'],
      [{ files: { '/proc/self/mountinfo': OVERLAY_MOUNTS } }, '/proc/self/mountinfo'],
      [{ files: { '/proc/self/cgroup': '0::/kubepods.slice/pod-1\n' } }, '/proc/self/cgroup'],
      [{ files: { '/proc/1/environ': 'PATH=/bin\0container=podman\0' } }, '/proc/1/environ'],
    ]) {
      stubHost({ markers: stub.markers ?? [], files: { ...host, ...stub.files } });
      const { container, init } = hostEvidence();
      expect(init).toBe('systemd');
      expect(container).toEqual([evidence]);
      vi.restoreAllMocks();
    }
  });

  it('reads the workload token and pod uid of a pod, and counts the token as container evidence', () => {
    stubHost({
      markers: [WORKLOAD_TOKEN_PATH],
      files: { ...host, [WORKLOAD_TOKEN_PATH]: 'eyJ.a.b\n', '/etc/underpost/workload/uid': 'pod-uid\n' },
    });
    expect(hostEvidence()).toMatchObject({
      container: [WORKLOAD_TOKEN_PATH],
      workload: { token: 'eyJ.a.b', podUid: 'pod-uid' },
    });
  });
});

describe('the policy of a command', () => {
  afterEach(() => vi.restoreAllMocks());

  it('is the policy of the workspace that holds the working directory, also in a nested checkout', () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'auth-paths-'));
    try {
      const workspace = nodePath.join(root, 'engine');
      fs.mkdirSync(nodePath.join(workspace, 'engine-private'), { recursive: true });
      fs.mkdirSync(nodePath.join(workspace, '.underpost', 'logs'), { recursive: true });
      fs.writeFileSync(nodePath.join(workspace, 'package.json'), '{}');
      const policy = nodePath.join(workspace, 'engine-private/deploy/conf.identity.json');
      for (const cwd of [workspace, nodePath.join(workspace, '.underpost', 'logs')]) {
        vi.spyOn(process, 'cwd').mockReturnValue(cwd);
        expect(authPaths().policy, cwd).toBe(policy);
      }
      vi.spyOn(process, 'cwd').mockReturnValue(root);
      expect(authPaths().policy).toBe(nodePath.join(root, 'engine-private/deploy/conf.identity.json'));
      expect(authPaths({ engineRoot: root }).policy).toBe(
        nodePath.join(root, 'engine-private/deploy/conf.identity.json'),
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
