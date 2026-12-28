'use strict';

/**
 * @module node-capability.test
 * @description Proves the role boundary in both directions.
 *
 * The positive cases matter, but the negative ones are the point: a hub or a worker acquiring
 * cluster administration is the failure this table exists to prevent, and no test of what a role
 * *can* do would catch it.
 *
 * Uses 'chai' for assertions.
 */

import { expect } from 'chai';
import fs from 'fs-extra';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import nodePath from 'node:path';
import {
  ASSIGNED_CAPABILITIES,
  CLUSTER_ADMIN_CAPABILITIES,
  NODE_CAPABILITIES,
  NODE_ROLES,
  assertNodeCapability,
  assertRoleCapability,
  nodeCapabilitiesOf,
  roleHasCapability,
  runsCollectorService,
} from '../../../../packages/underpost-runtime/src/edge.js';
import { engineMirrorContentsFactory } from '../../../../packages/underpost-cli/src/server/ops/cron.js';

const readSource = (relative) => fs.readFileSync(new URL(`../../../../${relative}`, import.meta.url), 'utf8');

describe('node roles', () => {
  it('are exactly the five the topology defines', () => {
    expect(NODE_ROLES).to.deep.equal(['hub', 'control', 'worker', 'hypervisor', 'workstation']);
    for (const invented of ['control-plane', 'development', 'developer', 'incubation', 'edge', 'master', 'server'])
      expect(NODE_CAPABILITIES, invented).to.not.have.property(invented);
  });

  it('is the one vocabulary the edge identity validates against', () => {
    const wireguard = readSource('packages/underpost-cli/src/cli/wireguard.js');
    expect(wireguard).to.include('NODE_ROLES.includes(');
    expect(wireguard).to.not.include('EDGE_NODE_ROLES');
  });

  it('keeps every fleet member a WireGuard endpoint', () => {
    for (const role of NODE_ROLES.filter((entry) => roleHasCapability(entry, 'fleet-member')))
      expect(roleHasCapability(role, 'wireguard-hub') || roleHasCapability(role, 'wireguard-spoke'), role).to.equal(
        true,
      );
    expect(NODE_ROLES.filter((role) => roleHasCapability(role, 'fleet-member'))).to.deep.equal([
      'hub',
      'control',
      'worker',
      'hypervisor',
    ]);
  });
});

describe('hub is the edge, not an administrator', () => {
  it('owns the edge capabilities', () => {
    for (const capability of ['wireguard-hub', 'haproxy', 'forward-proxy', 'edge-routing'])
      expect(roleHasCapability('hub', capability), capability).to.equal(true);
  });

  it('holds no cluster administration of any kind', () => {
    for (const capability of CLUSTER_ADMIN_CAPABILITIES)
      expect(roleHasCapability('hub', capability), capability).to.equal(false);
    // Not even a Kubernetes node: the hub is a VPS outside the cluster.
    expect(roleHasCapability('hub', 'kubernetes-node')).to.equal(false);
  });

  it('refuses a cluster operation explicitly rather than silently', () => {
    expect(() =>
      assertRoleCapability({ role: 'hub', capability: 'kubernetes-administration', operation: 'kubectl apply' }),
    ).to.throw("requires 'kubernetes-administration', which the 'hub' role does not hold");
  });
});

describe('control is the only administrator', () => {
  it('holds the cluster capabilities the platform gates on it', () => {
    for (const capability of [...CLUSTER_ADMIN_CAPABILITIES, 'event-service', 'wireguard-spoke'])
      expect(roleHasCapability('control', capability), capability).to.equal(true);
  });

  it('owns no edge capability', () => {
    for (const capability of ['haproxy', 'forward-proxy', 'wireguard-hub', 'edge-routing'])
      expect(roleHasCapability('control', capability), capability).to.equal(false);
  });

  it('performs a required cluster operation without refusal', () => {
    expect(() =>
      assertRoleCapability({
        role: 'control',
        capability: 'cron-publication',
        operation: 'cron --setup-start --apply',
      }),
    ).to.not.throw();
  });
});

describe('worker is a Kubernetes node, not a Kubernetes administrator', () => {
  it('keeps the runtime capabilities a cluster member needs', () => {
    for (const capability of ['kubernetes-node', 'wireguard-spoke', 'host-configuration'])
      expect(roleHasCapability('worker', capability), capability).to.equal(true);
  });

  it('holds no cluster administration, and no edge capability', () => {
    for (const capability of [...CLUSTER_ADMIN_CAPABILITIES, 'event-service', 'haproxy', 'forward-proxy'])
      expect(roleHasCapability('worker', capability), capability).to.equal(false);
  });

  it('refuses cron publication and HAProxy reconciliation', () => {
    for (const [capability, operation] of [
      ['cron-publication', 'cron --setup-start --apply'],
      ['cluster-secret-administration', 'secret apply'],
      ['haproxy', 'wireguard --haproxy-sync'],
    ])
      expect(() => assertRoleCapability({ role: 'worker', capability, operation }), capability).to.throw(
        'does not hold',
      );
  });
});

describe('workstation is a WireGuard peer, not a Kubernetes node', () => {
  it('holds only its own host and tunnel', () => {
    expect(NODE_CAPABILITIES.workstation).to.deep.equal(['host-configuration', 'wireguard-spoke']);
  });

  it('inherits nothing from the control node or a worker', () => {
    for (const capability of [
      ...CLUSTER_ADMIN_CAPABILITIES,
      'kubernetes-node',
      'fleet-member',
      'event-service',
      'baremetal-provisioning',
      'wireguard-hub',
      'haproxy',
      'forward-proxy',
      'edge-routing',
      'node-metrics',
    ])
      expect(roleHasCapability('workstation', capability), capability).to.equal(false);
  });

  it('refuses every operation the platform gates on another role', () => {
    for (const [capability, operation] of [
      ['haproxy', 'wireguard --haproxy-sync'],
      ['forward-proxy', 'wireguard --forward-proxy-server'],
      ['cron-publication', 'cron --apply'],
      ['event-service', 'event --service'],
      ['kubernetes-administration', 'kubectl apply'],
      ['cluster-secret-administration', 'secret apply'],
      ['baremetal-provisioning', 'baremetal'],
    ])
      expect(() => assertRoleCapability({ role: 'workstation', capability, operation }), capability).to.throw(
        "which the 'workstation' role does not hold",
      );
  });
});

describe('bare-metal provisioning is a capability a node document assigns', () => {
  it('belongs to no role: the Kubernetes control plane holds it only when its document names it', () => {
    expect(NODE_ROLES.filter((role) => roleHasCapability(role, 'baremetal-provisioning'))).to.deep.equal([]);
    expect(ASSIGNED_CAPABILITIES['baremetal-provisioning']).to.deep.equal(['control', 'worker', 'workstation']);
    expect(nodeCapabilitiesOf({ role: 'control' })).to.not.include('baremetal-provisioning');
    for (const role of ['control', 'worker', 'workstation'])
      expect(nodeCapabilitiesOf({ role, capabilities: ['baremetal-provisioning'] }), role).to.include(
        'baremetal-provisioning',
      );
    expect(nodeCapabilitiesOf({ role: 'hub', capabilities: ['baremetal-provisioning'] })).to.not.include(
      'baremetal-provisioning',
    );
    expect(() =>
      assertNodeCapability({
        node: { nodeName: 'localhost.localdomain', role: 'control' },
        capability: 'baremetal-provisioning',
        operation: 'baremetal',
      }),
    ).to.throw('its node document must name it in "capabilities"');
  });

  it('is gated where the command executes, and leaves an unenrolled machine alone', () => {
    const baremetal = readSource('packages/underpost-cli/src/cli/baremetal.js');
    expect(baremetal).to.include('const node = readNodeIdentity();');
    expect(baremetal).to.include("if (node.role) assertNodeCapability({ node, capability: 'baremetal-provisioning'");
  });
});

describe('the storage of NFS roots is a capability a node document assigns', () => {
  it('belongs to a worker only: a workstation, a hub and a control plane export no root file system', () => {
    const capabilities = ['nfs-root-storage'];
    expect(NODE_ROLES.filter((role) => roleHasCapability(role, 'nfs-root-storage'))).to.deep.equal([]);
    expect(nodeCapabilitiesOf({ role: 'worker', capabilities })).to.include('nfs-root-storage');
    for (const role of ['workstation', 'hub', 'control'])
      expect(nodeCapabilitiesOf({ role, capabilities }), role).to.not.include('nfs-root-storage');
  });
});

describe('private release execution is a capability of the control node', () => {
  it('belongs to the control node alone', () => {
    expect(NODE_ROLES.filter((role) => roleHasCapability(role, 'release-execution'))).to.deep.equal(['control']);
  });
});

describe('the import of a release image is a capability of each host of a Kubernetes node', () => {
  it('belongs to a hypervisor too, which is no Kubernetes node itself', () => {
    expect(NODE_ROLES.filter((role) => roleHasCapability(role, 'release-import'))).to.deep.equal([
      'control',
      'worker',
      'hypervisor',
    ]);
    expect(roleHasCapability('hypervisor', 'kubernetes-node')).to.equal(false);
  });
});

describe('the host metrics collector runs as a service where no DaemonSet reaches', () => {
  it('belongs to a hub and a hypervisor', () => {
    expect(NODE_ROLES.filter(runsCollectorService)).to.deep.equal(['hub', 'hypervisor']);
  });
});

describe('a private release build node is assigned, never inferred', () => {
  it('belongs to no role, and a node document gives it to a control or worker node only', () => {
    expect(NODE_ROLES.filter((role) => roleHasCapability(role, 'private-release-build'))).to.deep.equal([]);
    for (const role of ['control', 'worker'])
      expect(nodeCapabilitiesOf({ role, capabilities: ['private-release-build'] }), role).to.include(
        'private-release-build',
      );
    for (const role of ['workstation', 'hub'])
      expect(nodeCapabilitiesOf({ role, capabilities: ['private-release-build'] }), role).to.not.include(
        'private-release-build',
      );
  });
});

describe('capability is not inherited from the host domain', () => {
  it('gives every role host configuration and no role anything more for it', () => {
    // Being managed by `underpost host` is node-level operational configuration, and is not a
    // reason to hold cluster authority.
    for (const role of NODE_ROLES) expect(roleHasCapability(role, 'host-configuration'), role).to.equal(true);
    expect(NODE_ROLES.filter((role) => roleHasCapability(role, 'kubernetes-administration'))).to.deep.equal([
      'control',
    ]);
  });

  it('fails closed on a role the table does not define', () => {
    expect(roleHasCapability('control-plane', 'kubernetes-administration')).to.equal(false);
    expect(() => assertRoleCapability({ role: '', capability: 'kubernetes-node', operation: 'kubelet join' })).to.throw(
      'known roles are hub, control, worker, hypervisor, workstation',
    );
  });
});

describe('provisioning does not administer the cluster from a joining node', () => {
  // Regression: both node-setup scripts ran `secret --from-cron-env` before the role branch — a
  // removed flag, so it aborted bring-up under `set -e`, and a cluster Secret write attempted from
  // a worker. Secret administration belongs to the control node's reconciliation.
  it('leaves cluster Secret administration out of node bring-up', () => {
    for (const script of [
      'packages/underpost-cli/scripts/kubeadm-node-setup.sh',
      'packages/underpost-cli/scripts/k3s-node-setup.sh',
    ]) {
      const source = readSource(script);
      expect(source, script).to.not.include('--from-cron-env');
      expect(source, script).to.not.match(/^\s*node bin secret\b/m);
    }
  });

  it('initializes the control plane only under the control role', () => {
    const source = readSource('packages/underpost-cli/scripts/kubeadm-node-setup.sh');
    expect(source).to.match(/if \[ "\$ROLE" = "control" \];[\s\S]*?cluster --dev --kubeadm/);
    // A join reads a typed join file on a prepared host: it ends before the preparation, and never initializes.
    expect(source).to.match(
      /^if \[ "\$ROLE" = "worker" \] \|\| \[ "\$ROLE" = "control-plane-join" \]; then\n[^#]*?cluster_join\n[^#]*?exit 0\nfi/m,
    );
    expect(source.indexOf('exit 0\nfi')).to.be.below(source.indexOf('core-install.sh'));
    expect(source).to.not.include('/etc/kubernetes/admin.conf');
  });

  it('joins from a root-only join file, with no raw command, no printed token and no implicit reset', () => {
    const source = readSource('packages/underpost-cli/scripts/kubeadm-node-setup.sh');
    expect(source).to.include('kubeadm join --config');
    expect(source).to.include('"0 600"');
    for (const removed of ['--join-command', '--print-join-command', 'kubeadm reset', '|| log "WARNING'])
      expect(source, removed).to.not.include(removed);
    // The endpoint is checked, never hidden: no join writes /etc/hosts.
    expect(source).to.not.match(/tee -a \/etc\/hosts|sed -i[^\n]*\/etc\/hosts/);
    expect(source).to.include('resolves to a loopback address');
    expect(source).to.include('--kubernetes-version=$KUBERNETES_VERSION');
  });

  it('keeps the kubeadm and K3s memberships apart on one node', () => {
    expect(readSource('packages/underpost-cli/scripts/kubeadm-node-setup.sh')).to.include(
      'this node is a K3s node: a kubeadm membership refuses it',
    );
    expect(readSource('packages/underpost-cli/scripts/k3s-node-setup.sh')).to.include(
      'this node is a kubeadm cluster member: a K3s membership refuses it',
    );
  });

  it('ships no kubeconfig to the workload mirror', () => {
    const rules = engineMirrorContentsFactory().join(' ');
    for (const credential of ['admin.conf', 'kubeconfig', '.kube'])
      expect(rules, credential).to.not.include(credential);
  });
});

// Regression, found on the real hub: `cron --setup-start --git --apply` was not denied there. It
// ran, staged plaintext credentials under /dev/shm, and failed only because `kubectl` happened to
// be absent — defence by accident, not an authorization boundary.
describe('cron publication is gated where it executes', () => {
  const cronSource = readSource('packages/underpost-cli/src/server/ops/cron.js');

  it('gates the apply path, not manifest generation', () => {
    expect(cronSource).to.include("capability: 'cron-publication'");
    // The guard sits inside the apply branch: generating manifests stays offline and ungated.
    const applyIndex = cronSource.indexOf('if (options.apply) {');
    const guardIndex = cronSource.indexOf("capability: 'cron-publication'");
    expect(applyIndex).to.be.greaterThan(-1);
    expect(guardIndex).to.be.greaterThan(applyIndex);
  });

  it('leaves a machine with no node role alone, so CI keeps working', () => {
    expect(cronSource).to.include('const role = Underpost.wireguard.localRole();');
    expect(cronSource).to.include('if (role) assertRoleCapability(');
  });

  it('refuses publication from every role but control', () => {
    for (const role of ['hub', 'worker', 'workstation'])
      expect(
        () => assertRoleCapability({ role, capability: 'cron-publication', operation: 'cron --apply' }),
        role,
      ).to.throw('does not hold');
    expect(() =>
      assertRoleCapability({ role: 'control', capability: 'cron-publication', operation: 'cron --apply' }),
    ).to.not.throw();
  });
});

describe('the join of a worker', () => {
  let scratch;
  beforeEach(() => (scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-join-'))));
  afterEach(() => fs.rmSync(scratch, { recursive: true, force: true }));

  const ENDPOINT = 'control.fixture.test:6443';
  const JOIN = {
    ENDPOINT,
    TOKEN: 'abcdef.0123456789abcdef',
    CA_HASH: `sha256:${'a'.repeat(64)}`,
    NODE_NAME: 'rpi',
    TAINT: 'underpost.net/commissioning:NoSchedule',
  };

  /** Runs `cluster_join` of the script on a scratch host: kubeadm keeps its configuration, openssl gives `subject`. */
  const join = ({ values = JOIN, subject = '' } = {}) => {
    const functions = readSource('packages/underpost-cli/scripts/kubeadm-node-setup.sh')
      .match(/^(join_value|resume_membership|cluster_join)\(\) \{\n[\s\S]*?^\}/gm)
      .join('\n')
      .replace(/(?<=[\s"])\/(etc\/kubernetes|run|var\/lib\/kubelet)\//g, `${scratch}/$1/`);
    for (const directory of ['etc/kubernetes', 'run/underpost', 'var/lib/kubelet/pki'])
      fs.mkdirSync(nodePath.join(scratch, directory), { recursive: true });
    const file = nodePath.join(scratch, 'join');
    fs.writeFileSync(
      file,
      `${Object.entries(values)
        .map((entry) => entry.join('='))
        .join('\n')}\n`,
    );
    const stubs = `
      set -euo pipefail
      JOIN_FILE=${file} ROLE=worker CRI_SOCKET=unix:///var/run/crio/crio.sock
      log() { echo "$*"; }
      sudo() { "$@"; }
      join_file_problems() { :; }
      endpoint_problems() { :; }
      systemctl() { echo "systemctl $*"; }
      openssl() { echo "subject=O = system:nodes, CN = ${subject}"; }
      kubeadm() {
        if [ "$1" = config ]; then echo 'apiVersion: kubeadm.k8s.io/v1beta4'; else cp "$3" ${scratch}/config; fi
      }`;
    const { status, stdout, stderr } = spawnSync('bash', ['--norc', '-c', `${stubs}\n${functions}\ncluster_join`], {
      encoding: 'utf8',
    });
    const config = nodePath.join(scratch, 'config');
    return { status, stdout, stderr, config: fs.existsSync(config) ? fs.readFileSync(config, 'utf8') : '' };
  };

  it('registers the node closed for workloads', () => {
    const { status, config } = join();
    expect(status).to.equal(0);
    expect(config).to.include(
      '  criSocket: "unix:///var/run/crio/crio.sock"\n  taints:\n' +
        '    - key: "underpost.net/commissioning"\n      effect: "NoSchedule"\n',
    );
    const { TAINT, ...open } = JOIN;
    expect(join({ values: open }).status).to.not.equal(0);
  });

  it('keeps the membership a new NFS root finds in its persistent state, and refuses the state of another join', () => {
    join();
    fs.rmSync(nodePath.join(scratch, 'config'));
    const kubelet = nodePath.join(scratch, 'etc/kubernetes/kubelet.conf');
    const held = (server) => fs.writeFileSync(kubelet, `clusters:\n- cluster:\n    server: https://${server}\n`);
    held(ENDPOINT);
    const subject = 'system:node:rpi';
    // An installed disk has no NFS state: its kubelet state is always of an earlier join.
    expect(join({ subject })).to.include({ status: 1, config: '' });
    fs.writeFileSync(nodePath.join(scratch, 'run/underpost/state.json'), '{}');
    const resumed = join({ subject });
    expect(resumed).to.include({ status: 0, config: '' });
    expect(resumed.stdout).to.include('systemctl enable --now kubelet');
    for (const refused of [{ subject: 'system:node:other' }, { subject: 'system:node:rpi2' }])
      expect(join(refused).stderr).to.include('holds the state of an earlier join');
    held('other.fixture.test:6443');
    expect(join({ subject }).status).to.equal(1);
  });
});
