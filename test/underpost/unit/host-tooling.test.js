// The host tools of a cluster runtime, installed and removed through the privilege boundary, and the
// initHost orchestration over them. The shell harness answers every command, and each host file reads as
// missing, so nothing depends on the host that runs the test.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import nodePath from 'node:path';
import fs from 'fs-extra';
import Underpost from '../../../packages/underpost-cli/src/index.js';
import {
  HOST_REPOSITORIES,
  kubernetesRepositoriesOf,
  hostToolsFor,
  installHostTool,
  packagePinsOf,
  uninstallHostTool,
} from '../../../packages/underpost-cli/src/server/ops/host-tooling.js';
import { privilegedCommand, shellHarness } from '../../support/shell-harness.js';
import { rockyHostPackages } from '../../../packages/underpost-cli/src/server/provisioning/rocky-baseline.js';

const elevated = (call) => /^'?sudo'? /.test(call);
const hostPath = (path) => /^\/(etc|usr\/local\/bin|bin)\//.test(`${path}`);

let harness;
const readFileSync = fs.readFileSync;
beforeEach(() => {
  vi.stubEnv('CI', 'true');
  vi.spyOn(fs, 'readFileSync').mockImplementation((path, ...rest) => {
    if (hostPath(path)) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
    return readFileSync(path, ...rest);
  });
});
afterEach(() => {
  harness?.restore();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** A curl route that writes `content` where the download goes. */
const download = (content) => ({
  match: (command) => {
    const target = /^curl .* -o '([^']+)'/.exec(command)?.[1];
    if (target) fs.writeFileSync(target, content);
    return false;
  },
});

describe('the host tools of a cluster runtime', () => {
  it('selects the tools each runtime uses, and those of every runtime by default', () => {
    expect(hostToolsFor('k3s')).toEqual(['podman', 'helm']);
    expect(hostToolsFor('kind')).toEqual(['docker', 'podman', 'kind', 'kubernetes', 'helm']);
    expect(hostToolsFor('kubeadm')).toEqual(['docker', 'podman', 'crio', 'kubernetes', 'helm']);
    expect(hostToolsFor()).toEqual(['docker', 'podman', 'crio', 'kind', 'kubernetes', 'helm']);
  });

  it('pins one Kubernetes minor release for the Kubernetes and CRI-O repositories', () => {
    expect(HOST_REPOSITORIES.kubernetes.content).toContain('baseurl=https://pkgs.k8s.io/core:/stable:/v1.33/rpm/');
    expect(HOST_REPOSITORIES.kubernetes.content).toContain('exclude=kubelet kubeadm kubectl cri-tools kubernetes-cni');
    expect(HOST_REPOSITORIES['cri-o'].content).toContain('isv:/cri-o:/stable:/v1.33/rpm/');
    // A host update moves no cri-o: only an install that disables the exclude takes one.
    expect(HOST_REPOSITORIES['cri-o'].content).toContain('exclude=cri-o');
  });

  it('pins the exact kubelet, kubeadm, kubectl and cri-o versions of the cluster a node joins', () => {
    expect(packagePinsOf({ kubernetesVersion: '1.33.12', crioVersion: '1.33.13' })).toEqual({
      kubelet: '1.33.12',
      kubeadm: '1.33.12',
      kubectl: '1.33.12',
      'cri-o': '1.33.13',
    });
    expect(packagePinsOf({})).toEqual({});
    expect(() => packagePinsOf({ kubernetesVersion: '1.35.0', crioVersion: '1.34.2' })).toThrow(/not of one minor/);
    expect(() => packagePinsOf({ crioVersion: 'latest' })).toThrow(/no 1\.<minor>\.<patch> release/);
    harness = shellHarness();
    installHostTool('kubernetes', { arch: 'amd64', pins: packagePinsOf({ kubernetesVersion: '1.33.12' }) });
    expect(harness.calls.map(privilegedCommand)).toContain(
      "dnf -y install '--disableexcludes=kubernetes' 'kubelet-1.33.12' 'kubeadm-1.33.12' 'kubectl-1.33.12'",
    );
  });

  it('takes the repositories of the minor release of the pins', () => {
    expect(kubernetesRepositoriesOf('v1.35').kubernetes.content).toContain('/core:/stable:/v1.35/rpm/');
    expect(kubernetesRepositoriesOf('v1.35')['cri-o'].content).toContain('isv:/cri-o:/stable:/v1.35/rpm/');
    expect(() => kubernetesRepositoriesOf('1.35')).toThrow(/no Kubernetes minor release/);
    harness = shellHarness();
    installHostTool('kubernetes', { arch: 'amd64', pins: packagePinsOf({ kubernetesVersion: '1.35.9' }) });
    expect(harness.calls.map(privilegedCommand)).toContain(
      "dnf -y install '--disableexcludes=kubernetes' 'kubelet-1.35.9' 'kubeadm-1.35.9' 'kubectl-1.35.9'",
    );
  });

  it('installs repositories, packages, files and services as root, in that order', () => {
    harness = shellHarness();
    installHostTool('crio', { arch: 'amd64' });
    expect(harness.calls.every(elevated)).toBe(true);
    expect(harness.calls.map(privilegedCommand)).toEqual([
      expect.stringMatching(/^install -D -m 0644 -o root -g root '.*' '\/etc\/yum\.repos\.d\/cri-o\.repo'$/),
      expect.stringMatching(/^install -D -m 0644 -o root -g root '.*' '\/etc\/yum\.repos\.d\/kubernetes\.repo'$/),
      "dnf -y install '--disableexcludes=cri-o' '--disableexcludes=kubernetes' 'cri-o' 'cri-tools'",
      expect.stringMatching(/'\/etc\/crio\/crio\.conf\.d\/20-underpost\.conf'$/),
      expect.stringMatching(/'\/etc\/crictl\.yaml'$/),
      "systemctl enable --now 'crio'",
    ]);
  });

  it('fetches a served repository as the invoking user', () => {
    harness = shellHarness([{ match: /^curl/, stdout: '[docker-ce-stable]\n' }]);
    installHostTool('docker', { arch: 'amd64' });
    const fetch = harness.calls.find((call) => call.startsWith('curl'));
    expect(fetch).toBe("curl -fsSL 'https://download.docker.com/linux/rhel/docker-ce.repo'");
    expect(harness.calls.filter((call) => !elevated(call))).toEqual([fetch]);
  });

  it('downloads a release as the invoking user, and installs nothing that does not match its pin', () => {
    harness = shellHarness([download('not kind')]);
    expect(() => installHostTool('kind', { arch: 'amd64' })).toThrow(
      /kind-linux-amd64 has SHA-256 [0-9a-f]{64}, and the pin is c72eda46/,
    );
    expect(harness.calls.find((call) => call.startsWith('curl'))).toBeDefined();
    expect(harness.calls.some(elevated)).toBe(false);
  });

  it('keeps a release whose installed binary reports the pinned version', () => {
    harness = shellHarness([{ match: "'/usr/local/bin/helm' 'version' '--short'", stdout: 'v3.21.2+g1259634\n' }]);
    installHostTool('helm', { arch: 'arm64' });
    expect(harness.ran('curl')).toBe(false);
  });

  it('refuses a release without a pin for the architecture of the host', () => {
    harness = shellHarness();
    expect(() => installHostTool('kind', { arch: 'riscv64' })).toThrow('kind v0.29.0 has no SHA-256 pin for riscv64');
  });

  it('removes a tool as root, and skips a service the host does not have', () => {
    harness = shellHarness([{ match: 'list-unit-files', code: 1 }]);
    uninstallHostTool('crio');
    expect(harness.ran('disable --now')).toBe(false);
    expect(harness.calls.filter(elevated).map(privilegedCommand)).toEqual([
      "dnf -y remove 'cri-o' 'cri-tools'",
      "rm -rf -- '/etc/crio/crio.conf.d/20-underpost.conf'",
      "rm -rf -- '/etc/crictl.yaml'",
      "rm -rf -- '/etc/yum.repos.d/cri-o.repo'",
      "rm -rf -- '/etc/yum.repos.d/kubernetes.repo'",
    ]);
  });
});

describe('initHost', () => {
  const routes = () => [
    { match: 'command -v', stdout: 'exists\n' },
    { match: "'/usr/local/bin/helm' 'version' '--short'", stdout: 'v3.21.2+g1259634\n' },
  ];

  it('orchestrates the tools of the runtime, each host change through the privilege boundary', () => {
    harness = shellHarness(routes());
    Underpost.cluster.initHost({ underpostRoot: '/opt/underpost', runtime: 'k3s' });
    expect(harness.calls.filter(elevated).map(privilegedCommand)).toEqual([
      `bash '/opt/underpost/scripts/rocky-setup.sh' -- ${rockyHostPackages()
        .map((name) => `'${name}'`)
        .join(' ')}`,
      "dnf -y install 'podman'",
    ]);
    expect(harness.calls.filter((call) => !elevated(call)).every((call) => /version|command -v/.test(call))).toBe(true);
  });

  it('runs the same commands as they are in a root process', () => {
    harness = shellHarness(routes(), { uid: 0 });
    Underpost.cluster.initHost({ underpostRoot: '/opt/underpost', runtime: 'k3s' });
    expect(harness.calls.some(elevated)).toBe(false);
    expect(harness.calls).toContain("dnf -y install 'podman'");
  });

  it('fails when a package install fails, and installs nothing after it', () => {
    harness = shellHarness([...routes(), { match: "install 'podman'", code: 1, stderr: 'No match for argument' }]);
    expect(() => Underpost.cluster.initHost({ underpostRoot: '/opt/underpost', runtime: 'k3s' })).toThrow(
      /shellExec failed/,
    );
    expect(harness.ran('helm')).toBe(false);
  });
});

describe('the host configuration of a cluster node', () => {
  /** Runs the configuration on a host that joined a cluster, or not. */
  const configure = (joined) => {
    const existsSync = fs.existsSync;
    fs.readFileSync.mockImplementation((path, ...rest) => (hostPath(path) ? '' : readFileSync(path, ...rest)));
    vi.spyOn(fs, 'existsSync').mockImplementation((path) =>
      path === '/etc/kubernetes/kubelet.conf' ? joined : existsSync(path),
    );
    harness = shellHarness();
    Underpost.cluster.config();
  };

  it('opens the cluster ports of a kubeadm node: a worker takes the same rules as the control plane', () => {
    configure(false);
    expect(harness.count('scripts/nat-iptables.sh')).toBe(1);
    expect(harness.ran(/restorecon -RF .*\/var\/lib\/kubelet/)).toBe(true);
    const join = readFileSync('packages/underpost-cli/scripts/kubeadm-node-setup.sh', 'utf8');
    expect(join).toMatch(/\[ "\$ROLE" = "control" \]; then[\s\S]*else[\s\S]*node bin cluster --dev --config\nfi\n/);
    const rules = readFileSync('packages/underpost-cli/scripts/nat-iptables.sh', 'utf8');
    for (const port of ['10250/tcp', '4789/udp', '179/tcp']) expect(rules).toContain(`--add-port=${port}`);
  });

  it('runs again on a node that joined, and leaves the labels of its running pods', () => {
    configure(true);
    expect(harness.count('scripts/nat-iptables.sh')).toBe(1);
    expect(harness.ran('/var/lib/kubelet')).toBe(false);
    expect(harness.ran(/kubeadm reset|iptables -F|systemctl (restart|stop) '?(crio|kubelet)/)).toBe(false);
  });

  it.each([true, false])('keeps the swap off at boot on a host with an fstab, and needs none: %s', (present) => {
    const existsSync = fs.existsSync;
    vi.spyOn(fs, 'existsSync').mockImplementation((path) => (path === '/etc/fstab' ? present : existsSync(path)));
    fs.readFileSync.mockImplementation((path, ...rest) => {
      if (path === '/etc/fstab' && present) return 'UUID=1 / xfs defaults 0 0\nUUID=2 none swap defaults 0 0\n';
      if (hostPath(path)) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
      return readFileSync(path, ...rest);
    });
    harness = shellHarness();
    Underpost.cluster.config();
    expect(harness.ran('swapoff -a')).toBe(true);
    expect(harness.ran("'/etc/fstab'")).toBe(present);
    expect(harness.count('scripts/nat-iptables.sh')).toBe(1);
  });
});

describe('the host scripts on an NFS root', () => {
  let scratch;
  beforeEach(() => (scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-host-scripts-'))));
  afterEach(() => fs.removeSync(scratch));

  /** Runs a host script with stand-ins for the commands that read or change the host. */
  const run = (script, { stubs, args = [], env = {} }) => {
    for (const [name, body] of Object.entries(stubs))
      fs.writeFileSync(nodePath.join(scratch, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    const file = nodePath.resolve('packages/underpost-cli/scripts', script);
    // The script sets the PATH itself: a start file of bash can put the commands of the host first.
    return spawnSync('bash', ['-c', 'PATH="$0:$PATH"; . "$@"', scratch, file, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    });
  };

  it.each([
    ['on', true],
    ['off', false],
  ])('sets the network keys of a kernel with IPv6 %s', (mode, ipv6) => {
    const written = nodePath.join(scratch, 'written');
    const result = run('nat-iptables.sh', {
      stubs: {
        sudo: 'exec "$@"',
        tee: `cat > ${written}`,
        sysctl: ipv6 ? 'exit 0' : 'case "$*" in *ipv6*) exit 1 ;; esac',
        systemctl: '',
        modprobe: '',
        'firewall-cmd': '',
      },
    });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(fs.readFileSync(written, 'utf8').trim().split('\n')).toEqual([
      'net.ipv4.ip_forward = 1',
      'net.bridge.bridge-nf-call-iptables = 1',
      'net.bridge.bridge-nf-call-ip6tables = 1',
      ...(ipv6 ? ['net.ipv6.conf.all.forwarding = 1'] : []),
      'net.netfilter.nf_conntrack_max = 131072',
    ]);
  });

  it.each([
    ['nfs', '[main]\ntsflags=nodocs\n', '[main]\ntsflags=nodocs,nocaps\n'],
    ['nfs', '[main]\nbest=True\n', '[main]\nbest=True\ntsflags=nocaps\n'],
    ['xfs', '[main]\ntsflags=nodocs\n', '[main]\ntsflags=nodocs\n'],
  ])('installs packages without their file capabilities on a root of type nfs only: %s', (type, before, after) => {
    const config = nodePath.join(scratch, 'dnf.conf');
    fs.writeFileSync(config, before);
    const setup = () =>
      run('rocky-setup.sh', {
        stubs: { stat: `echo ${type}`, dnf: '' },
        args: ['--', 'git'],
        env: { DNF_CONFIG: config },
      });
    for (const result of [setup(), setup()]) expect(result.status).toBe(0);
    expect(fs.readFileSync(config, 'utf8')).toBe(after);
  });
});
