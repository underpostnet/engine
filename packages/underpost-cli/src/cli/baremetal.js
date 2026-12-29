/**
 * The MAAS control server of a host and the Rocky Linux 9 workflows of its machines.
 * @module packages/underpost-cli/src/cli/baremetal.js
 * @namespace UnderpostBaremetal
 */

import { resourceRootFactory } from '../server/runtime/environment.js';
import {
  installHostFile,
  makeHostDirectory,
  removeHostPath,
  shellExec,
  writeHostFile,
} from '../server/runtime/process.js';
import { runCommandSync, shellArgumentFactory } from '@underpostnet/runtime/process';
import { pbcopy } from '../server/ops/clipboard.js';
import { loggerFactory, redactSensitiveText } from '@underpostnet/runtime/logging';
import { installHostTool } from '../server/ops/host-tooling.js';
import fs from 'fs-extra';
import path from 'path';
import os from 'node:os';
import crypto from 'node:crypto';
import { isIP } from 'node:net';
import Underpost from '../index.js';
import { MaasDatabaseProvider } from './maas-database.js';
import { assertNodeCapability } from '@underpostnet/runtime/edge';
import { setTimeout as delay } from 'node:timers/promises';
import {
  buildBoot,
  buildMedium,
  buildRootfs,
  commission,
  controllerNodeOf,
  createPlan,
  eepromConfig,
  enroll,
  planDirectoryOf,
  printControllerKey,
  provisioningFleetOf,
  readDiagnostic,
  resolvedNodeOf,
  rollbackRootfs,
  stageRequest,
  status,
  unenroll,
} from './commissioning.js';
import { architectureOf } from './namespace.js';
import { giveClusterAccess, planTopology, readMachineHardware, reconcileTopology, showTopology } from './hypervisor.js';
import { configure, reconcileInfrastructure, resolvedPlanOf, targetStorage } from './provisioning.js';
import {
  nodeInService,
  readNodeConfig,
  readNodeConfigs,
  readNodeIdentity,
  readTopology,
  writeNodeIdentity,
} from './wireguard.js';
import { rockyNfsRootPackages } from '../server/provisioning/rocky-baseline.js';
import {
  BAREMETAL_CONF_PATH,
  deploymentProblems,
  deploymentWith,
  nodeProvisioningProblems,
  readDeploymentConfig,
  readWorkflowProfiles,
  withFleetDeclaration,
  writeDeploymentConfig,
} from '../server/provisioning/baremetal-config.js';
import { BOOT_ADAPTERS } from '../server/provisioning/boot-adapters.js';
import { cidrContains, maasAddressFacts } from '../server/provisioning/management-address.js';
import {
  fleetClassesOf,
  fleetInventoryOf,
  fleetResultsOf,
  imageGives,
  imagePlanOf,
  imageStateOf,
  inventoryPlanOf,
  machineMacsOf,
  newDiscoveriesOf,
  onboardedNodesOf,
  onboardingOf,
  vmHostOf,
  vmRecordCommandsOf,
} from '../server/provisioning/maas-inventory.js';
import { hardwareDifferences, hardwareReportOf, reportRequestOf } from '../server/provisioning/maas-hardware.js';
import {
  MAAS_POWER,
  convergePowerService,
  powerCommandOf,
  powerParametersOf,
} from '../server/provisioning/maas-power.js';
import {
  applicableChangesOf,
  convergedOf,
  networkPlanOf,
  rackControllerOf,
} from '../server/provisioning/network-normalizer.js';
import {
  newCommissioningRecord,
  passStage,
  readCommissioningRecord,
  writeCommissioningRecord,
} from '../server/provisioning/commissioning-record.js';
import { commissioningRoot } from '../server/provisioning/commissioning-plan.js';
import { VM_PROJECT } from '../server/hypervisor/hypervisor-profile.js';
import { readTopologyConf } from '../server/hypervisor/topology.js';
import { canonicalJson } from '../server/runtime/canonical-json.js';
import { withHostLock } from '../server/runtime/host-lock.js';
import { fileDigest } from '../server/provisioning/commissioning-medium.js';
import { bootDigestsOf } from '../server/provisioning/nfs-root-boot.js';
import { setupNfsServer } from '../server/provisioning/nfs-root-storage.js';
import {
  BOOT_ARTIFACTS,
  NFS_KERNEL_MODULES,
  STATE_CONSUMERS,
  STATE_DROP_IN,
  STATE_UNIT,
  TREE_DIGEST_SCRIPT,
  initramfsChecksOf,
  latestReleaseOf,
  machineIdOf,
  nfsRootCmdlineOf,
  nfsRootPathsOf,
  nodeGrubConfigOf,
  rootfsBuildPathsOf,
  stateConfigOf,
} from '../server/provisioning/nfs-root.js';

/** The MAAS states in which MAAS owns the OS of a machine: Underpost installs no such machine. */
const MAAS_OWNED_STATES = Object.freeze([
  'Commissioning',
  'Testing',
  'Allocated',
  'Deploying',
  'Deployed',
  'Releasing',
  'Disk erasing',
  'Entering rescue mode',
  'Rescue mode',
  'Exiting rescue mode',
]);

/** The consecutive failed MAAS reads a discovery takes before it stops. */
const MAAS_READ_ATTEMPTS = 5;

/** The metadata API of the MAAS region controller on this host: a machine gives its hardware there. */
const MAAS_METADATA_URL = 'http://localhost:5240/MAAS/metadata/2012-03-01/';

const logger = loggerFactory(import.meta);

/** The `privileged` reason of the MAAS CLI: the control server setup logs its profile in as root. */
const MAAS_PRIVILEGE = 'uses the MAAS CLI profile and the region controller of root';

/** The `privileged` reason of the rootful Podman storage that builds an NFS root. */
const PODMAN_PRIVILEGE = 'builds the NFS root in the rootful Podman storage';

/** The `privileged` reason of a release build of an NFS root. */
const NFS_ROOT_PRIVILEGE = 'builds the NFS root of a node';

/** The binfmt_misc handler that runs the binaries of an architecture. */
const QEMU_HANDLERS = Object.freeze({ amd64: 'qemu-x86_64', arm64: 'qemu-aarch64' });

/** The system file systems of this host that a chroot of a release mounts, in mount order. */
const CHROOT_MOUNTS = Object.freeze([
  ['--bind', '/proc'],
  ['--bind', '/sys'],
  ['--rbind', '/dev'],
]);

/** The directory of a release build that holds its console logins until the chroot sets them; no archive holds it. */
const LOGINS_DIRECTORY = '/run/underpost-logins';

/** The scripts directory of the CLI. */
const scriptsRoot = () => path.join(resourceRootFactory(), 'scripts');

/**
 * Runs a Podman command in the rootful storage of the NFS root build, so every stage sees the same containers.
 * @param {string} args - The Podman arguments.
 * @param {object} [options] - More {@link shellExec} options.
 * @returns {*} The {@link shellExec} result.
 */
const rootfulPodman = (args, options = {}) => shellExec(`podman ${args}`, { privileged: PODMAN_PRIVILEGE, ...options });

/** Runs a shell command as root for a release build of an NFS root. */
const asRoot = (command, options = {}) => shellExec(command, { privileged: NFS_ROOT_PRIVILEGE, ...options });

/** The tree digest of {@link TREE_DIGEST_SCRIPT} of a directory, read as root. */
const treeDigestOf = (root) =>
  JSON.parse(
    `${asRoot(`python3 -I -c ${shellArgumentFactory(TREE_DIGEST_SCRIPT)} ${shellArgumentFactory(root)}`, {
      stdout: true,
      silent: true,
    })}`,
  );

/** Removes the release builds of a node. A mount in a build stops it: the removal would delete files of this host. */
const removeBuilds = (base) => {
  if (!fs.existsSync(base)) return;
  const held = `${shellExec('findmnt -rn -o TARGET', { stdout: true, silent: true })}`
    .split('\n')
    .filter((target) => target.startsWith(`${base}/`));
  if (held.length) throw new Error(`[baremetal] a release build holds ${held.join(', ')}: unmount it first`);
  removeHostPath(base, { reason: NFS_ROOT_PRIVILEGE, within: path.dirname(base) });
};

/**
 * @class UnderpostBaremetal
 * @description The MAAS control server of a host and the two Rocky Linux 9 workflows: an install to disk and an NFS
 * root booted over TFTP, both through the commissioning lifecycle.
 */
class UnderpostBaremetal {
  static API = {
    /**
     * @method callback
     * @description The entry point of `underpost baremetal`. A node of a Rocky workflow profile runs the signed
     * commissioning lifecycle: an `iso-ram` profile builds a signed iPXE boot medium, a `chroot-container` profile
     * builds and signs a release of the NFS root of the node. `--maas-reconcile` puts a node in the MAAS inventory
     * with its reserved management address, and `--network-normalize` converges the management network and the live
     * fleet. The operations of the MAAS control server need no node. The options are those of `underpost baremetal`.
     * @param {string} [nodeId] - A node document of `engine-private/deploy/nodes`.
     * @param {object} [options]
     * @memberof UnderpostBaremetal
     * @returns {Promise<void>}
     */
    async callback(nodeId, options = {}) {
      const declare = (work) => (options.apply === true ? withFleetDeclaration(work) : work());
      if (options.configSet) return declare(() => Underpost.baremetal.setDeploymentConfig(options));
      if (options.configure) return configure(nodeId, options);
      if (options.infraReconcile) return reconcileInfrastructure(nodeId, options);
      if (options.storageInspect || options.storagePrepare || options.storageFormat)
        return targetStorage(nodeId, options);
      if (options.enroll) {
        const result = await enroll(planDirectoryOf(nodeId, options.enroll), options);
        // The VMs of a hypervisor are the rest of its enrollment.
        return result.waiting || readNodeConfig(result.record.nodeId).role !== 'hypervisor'
          ? result
          : reconcileTopology(result.record.nodeId, { ...options, apply: true });
      }
      if (options.topologyShow || options.topologyPlan || options.topologyReconcile || options.clusterAccess) {
        if (!nodeId) throw new Error('[baremetal] a topology command names a hypervisor: baremetal <node-id>');
        if (options.clusterAccess) return giveClusterAccess(nodeId, options.clusterAccess);
        if (options.topologyShow) return showTopology(nodeId);
        return options.topologyPlan ? planTopology(nodeId, options) : reconcileTopology(nodeId, options);
      }
      if (options.unenroll) return unenroll(planDirectoryOf(nodeId, options.unenroll));
      if (options.commissioningStatus) return status(planDirectoryOf(nodeId, options.commissioningStatus));
      if (options.configShow) return Underpost.baremetal.showConfig(nodeId, options);
      if (options.maasReconcile) {
        if (!nodeId) throw new Error('[baremetal] --maas-reconcile names a node: baremetal <node-id> --maas-reconcile');
        const shown = await declare(() => Underpost.baremetal.reconcileNode(nodeId, options));
        console.log(JSON.stringify(shown, null, 2));
        return shown;
      }
      // A node runs from the workstation of the operator: it signs the plan, starts the session on the provisioning
      // controller of the plan, and enrolls the node.
      const type = nodeId ? resolvedNodeOf(nodeId, options).resolved.config.workflow.type : '';
      if (type === 'iso-ram') {
        if (options.ipxeBuildIso) return buildBoot(nodeId, options);
        if (options.commission) return commission(nodeId, options);
        throw new Error(
          '[baremetal] an iso-ram node runs the commissioning lifecycle: --ipxe-build-iso builds its signed boot ' +
            'medium, then --commission starts its session on the provisioning controller of the plan',
        );
      }
      if (type === 'chroot-container') {
        if (options.ipxeBuildIso)
          throw new Error(`[baremetal] ${nodeId} boots its NFS root over TFTP: it has no iPXE ISO`);
        if (options.nfsBuild) return buildRootfs(nodeId, options);
        if (options.commission) return commission(nodeId, options);
        if (options.nfsRollback) return rollbackRootfs(nodeId, options);
        if (options.eepromConfig) return eepromConfig(nodeId, options);
        if (options.nfsSh || options.rockyToolsTest) return Underpost.baremetal.nfsRootMaintenance(nodeId, options);
        throw new Error(
          '[baremetal] a chroot-container node runs the commissioning lifecycle: --nfs-build builds and signs a ' +
            'release of its NFS root, then --commission sends it to its NFS target and boot service and watches the boot',
        );
      }
      if (options.commissioningPlan) return createPlan(options.commissioningPlan, options);
      if (options.commissioningMedium) return buildMedium(options.commissioningMedium, options);
      if (options.controllerKey === true) return printControllerKey();
      if (options.nfsTargetSetup === true) return Underpost.baremetal.setupNfsTarget();

      // The MAAS controller and its machines live on the host LAN: only a node its document assigns runs this.
      const node = readNodeIdentity();
      if (node.role) assertNodeCapability({ node, capability: 'baremetal-provisioning', operation: 'baremetal' });

      if (options.controlServerInstall === true) {
        installHostTool('snapd');
        shellExec(`bash ${shellArgumentFactory(path.join(scriptsRoot(), 'maas-setup.sh'))}`, {
          privileged: 'installs and initializes the MAAS region and rack controller',
        });
        return;
      }

      if (options.controlServerUninstall === true) {
        const snap = (args) => shellExec(`snap ${args}`, { privileged: 'removes the MAAS snap and its system data' });
        snap('stop maas.pebble');
        snap('stop maas');
        snap('remove maas --purge');
        for (const target of ['/var/snap/maas', '/etc/maas', '/var/lib/maas', '/var/log/maas'])
          removeHostPath(target, { reason: 'removes the MAAS system data' });
        // The snap data of the user that runs this command.
        fs.rmSync(path.join(os.homedir(), 'snap', 'maas'), { recursive: true, force: true });
        return;
      }

      if (options.controlServerRestart === true) {
        shellExec('snap restart maas', { privileged: 'restarts the MAAS snap' });
        return;
      }

      if (options.controlServerStop === true) {
        shellExec('snap stop maas', { privileged: 'stops the MAAS snap' });
        return;
      }

      const maasDatabaseOperation = [
        'controlServerDbInstall',
        'controlServerDbStatus',
        'controlServerDbTables',
        'controlServerDbDrop',
        'controlServerDbUninstall',
      ].find((operation) => options[operation]);
      if (maasDatabaseOperation) return Underpost.baremetal.maasDatabase(maasDatabaseOperation, options);

      if (options.logs) {
        const logs = {
          dhcp: () => shellExec(`journalctl -f -t dhcpd -u snap.maas.pebble.service`),
          'dhcp-lease': () => {
            for (const file of ['dhcpd.leases', 'dhcpd.pid'])
              process.stdout.write(fs.readFileSync(`/var/snap/maas/common/maas/dhcp/${file}`, 'utf8'));
          },
          'dhcp-lan': () =>
            shellExec(`tcpdump -l -n -i any -s0 -vv 'udp and (port 67 or 68)'`, {
              privileged: 'captures the DHCP traffic of the host',
            }),
        };
        if (!logs[options.logs])
          throw new Error(`[baremetal] --logs takes ${Object.keys(logs).join(', ')}, not '${options.logs}'`);
        logs[options.logs]();
        return;
      }

      if (options.ls === true) {
        const resources = Underpost.baremetal.maasCliExec('boot-resources read') ?? [];
        console.table(resources.map(({ id, name, architecture }) => ({ id, name, architecture })));
        const machines = Underpost.baremetal.maasCliExec('machines read') ?? [];
        console.table(
          machines.map(({ system_id, hostname, status_name, boot_interface }) => ({
            system_id,
            mac_address: boot_interface?.mac_address,
            hostname,
            status_name,
          })),
        );
        return;
      }

      if (options.networkNormalize) return Underpost.baremetal.normalizeNetwork(options);
      if (options.apply)
        throw new Error(
          '[baremetal] --apply goes with --configure, --topology-reconcile, --infra-reconcile, --storage-prepare, ' +
            '--maas-reconcile, --network-normalize or --config-set',
        );
      if (options.onboard) throw new Error('[baremetal] --onboard goes with --network-normalize');
      if (options.removeMachines) {
        const systemIds = `${options.removeMachines}`.split(',');
        if (!systemIds.every((id) => /^[a-z0-9]{4,16}$/.test(id)))
          throw new Error('[baremetal] --remove-machines takes MAAS system ids, comma-separated');
        return Underpost.baremetal.removeMachines(systemIds);
      }
      throw new Error(
        '[baremetal] name a node of engine-private/deploy/nodes: baremetal <node-id> --ipxe-build-iso, --nfs-build, ' +
          '--commission, --configure, --infra-reconcile or --maas-reconcile',
      );
    },

    /**
     * @method setupNfsTarget
     * @description Installs the host-level NFS service of an NFS target: the packages, the NFSv3 configuration and
     * the units. It exports nothing. Only a node with the `nfs-root-storage` capability runs it.
     * @memberof UnderpostBaremetal
     * @returns {{changed: boolean}}
     */
    setupNfsTarget() {
      assertNodeCapability({
        node: readNodeIdentity(),
        capability: 'nfs-root-storage',
        operation: 'the setup of an NFS target',
      });
      installHostTool('nfs-server', { arch: Underpost.baremetal.getHostArch().alias });
      const result = setupNfsServer();
      logger.info('[baremetal] the NFS service of this target runs at boot', result);
      return result;
    },

    /**
     * @method nfsRootMaintenance
     * @description The diagnosis of the newest release build of a node on this authority: `--nfs-sh` copies its
     * chroot command to the clipboard, `--rocky-tools-test` prints what the release holds. The NFS target holds the
     * verified copy: a change here changes no release.
     * @param {string} nodeId
     * @param {{nfsSh?: boolean, rockyToolsTest?: boolean}} options
     * @memberof UnderpostBaremetal
     * @returns {Promise<void>}
     */
    async nfsRootMaintenance(nodeId, options) {
      const { architecture } = resolvedNodeOf(nodeId, options).resolved.config;
      const root = commissioningRoot();
      const { base } = rootfsBuildPathsOf({ root, nodeId });
      const releaseId = latestReleaseOf(fs.existsSync(base) ? fs.readdirSync(base) : []);
      if (!releaseId) throw new Error(`[baremetal] ${nodeId} has no NFS root release here: build one with --nfs-build`);
      const { tree } = rootfsBuildPathsOf({ root, nodeId, releaseId });
      logger.info(`[baremetal] ${nodeId}: release ${releaseId}`, { tree });
      if (options.nfsSh) {
        pbcopy(`sudo chroot ${tree} /bin/bash`);
        return;
      }
      await Underpost.baremetal.crossArchRunner({
        root: tree,
        architecture,
        steps: [
          `node --version`,
          `npm --version`,
          `cat /etc/hostname /etc/machine-id /boot/underpost-kernel-version`,
          `readlink /etc/localtime`,
          `cat /etc/vconsole.conf /etc/locale.conf`,
          `passwd -S root`,
          `systemctl is-enabled underpost-state.service`,
          `ls -la /boot /etc/ssh`,
        ],
      });
    },

    /**
     * @method buildNfsRoot
     * @description Builds a new release of the NFS root of a node on the authority, in a build tree that no host
     * exports: the image of the spec pinned by its digest, the Rocky packages from the repositories of the spec under
     * its release key, the system script, the state unit and the boot files. The login prompt of the first terminal is
     * on. Root is locked and the release holds no SSH host key: the node keeps its key in its persistent state. It
     * writes the transfer archive and a copy of the boot files, and replaces the last build of the node.
     * @param {{spec: object, releaseId: string, logins?: Array<{user: string, hash: string}>}} params - `logins`: the
     *   console logins, with SHA-512 crypt hashes. No log holds one.
     * @returns {Promise<{image: {digest: string}, boot: object, tree: object, archive: object, artifacts: object,
     *   machineId: string}>}
     * @memberof UnderpostBaremetal
     */
    async buildNfsRoot({ spec, releaseId, logins = [] }) {
      const { nodeId } = spec.identity;
      const { architecture } = spec.hardware;
      const { storage } = spec.rootfs;
      const paths = rootfsBuildPathsOf({ root: commissioningRoot(), nodeId, releaseId });
      const { release } = nfsRootPathsOf({ exportRoot: storage.exportRoot, nodeId, releaseId });
      const reason = NFS_ROOT_PRIVILEGE;
      const machineId = machineIdOf(nodeId);
      const modules = [...NFS_KERNEL_MODULES, ...BOOT_ADAPTERS[spec.boot.adapter].kernelModules];
      removeBuilds(paths.base);
      fs.mkdirSync(paths.boot, { recursive: true, mode: 0o700 });
      const staging = paths.tree;
      makeHostDirectory(staging, { reason });

      const image = shellArgumentFactory(spec.rootfs.image);
      const [reference, pinned] = spec.rootfs.image.split('@');
      rootfulPodman(`pull --arch=${architecture} ${image}`);
      const [pulled] = JSON.parse(rootfulPodman(`image inspect ${image}`, { stdout: true, silent: true }));
      const repository = reference.replace(/:[^/:]+$/, '');
      if (pulled?.Architecture !== architecture || !(pulled.RepoDigests ?? []).includes(`${repository}@${pinned}`))
        throw new Error(`[baremetal] the pulled image is not the ${architecture} image ${repository}@${pinned}`);
      const container = `underpost-rootfs-${releaseId}`;
      rootfulPodman(`create --arch=${architecture} --name ${container} ${image}`);
      try {
        shellExec(
          `set -o pipefail; podman export ${container} | tar -x --numeric-owner -C ${shellArgumentFactory(staging)}`,
          { privileged: PODMAN_PRIVILEGE },
        );
      } finally {
        rootfulPodman(`rm --ignore ${container}`);
      }

      // The image of the spec holds the release key of its Rocky version: dnf checks each package with it.
      const key = `/etc/pki/rpm-gpg/RPM-GPG-KEY-Rocky-${spec.os.version}`;
      const fingerprint = runCommandSync(
        'bash',
        [
          '-c',
          'source "$1" && gpg_fingerprint "$2"',
          'gpg-fingerprint',
          path.join(scriptsRoot(), 'rocky-commission-lib.sh'),
          `${staging}${key}`,
        ],
        { silentOnError: true, disableLog: true },
      );
      if (`${fingerprint.stdout}`.trim() !== spec.os.gpgKey.fingerprint)
        throw new Error(`[baremetal] ${key} of the image is not the release key ${spec.os.gpgKey.fingerprint}`);
      const repositories = Object.entries(spec.os.repositories).flatMap(([id, url]) => [
        `[${id}]`,
        `name=Rocky Linux ${spec.os.release} ${id}`,
        `baseurl=${url}`,
        'gpgcheck=1',
        `gpgkey=file://${key}`,
        '',
      ]);
      writeHostFile({ target: `${staging}/etc/yum.repos.d/underpost-rocky.repo`, content: repositories.join('\n') });

      const libexec = `${staging}/usr/local/libexec/underpost`;
      const artifacts = {
        system: Underpost.system.factory.rocky.provisionScript({
          hostname: spec.identity.hostname,
          system: spec.system,
          network: spec.network,
          ssh: spec.ssh,
          auth: spec.auth,
          nfsRoot: true,
        }),
        state: fs.readFileSync(path.join(scriptsRoot(), 'node-state.sh'), 'utf8'),
        commission: fs.readFileSync(path.join(scriptsRoot(), 'node-commission.sh'), 'utf8'),
      };
      writeHostFile({ target: `${libexec}/system`, content: artifacts.system, mode: '0700' });
      writeHostFile({ target: `${libexec}/state`, content: artifacts.state, mode: '0755' });
      writeHostFile({ target: `${libexec}/commission`, content: artifacts.commission, mode: '0755' });
      writeHostFile({
        target: `${staging}/etc/underpost/state.json`,
        content: `${JSON.stringify(stateConfigOf(spec), null, 2)}\n`,
      });
      writeHostFile({ target: `${staging}/etc/systemd/system/underpost-state.service`, content: STATE_UNIT });
      for (const unit of STATE_CONSUMERS)
        writeHostFile({
          target: `${staging}/etc/systemd/system/${unit}.d/10-underpost-state.conf`,
          content: STATE_DROP_IN,
        });
      writeHostFile({
        target: `${staging}/etc/ssh/sshd_config.d/05-underpost-host-key.conf`,
        content: 'HostKey /etc/ssh/ssh_host_ed25519_key\n',
      });
      const cmdline = nfsRootCmdlineOf({
        server: storage.address,
        exportPath: release,
        interfaceName: spec.rootfs.interface,
        hostname: spec.identity.hostname,
        network: spec.network,
      });
      writeHostFile({
        target: `${staging}/boot/${BOOT_ARTIFACTS.grub}`,
        content: nodeGrubConfigOf({
          server: spec.boot.service.address,
          nodeId,
          releaseId,
          menuentry: spec.rootfs.menuentry,
          cmdline,
        }),
      });
      writeHostFile({
        target: `${staging}${LOGINS_DIRECTORY}/library`,
        content: fs.readFileSync(path.join(scriptsRoot(), 'rocky-commission-lib.sh')),
        mode: '0600',
      });
      writeHostFile({
        target: `${staging}${LOGINS_DIRECTORY}/logins`,
        content: logins.map(({ user, hash }) => `${user}:${hash}\n`).join(''),
        mode: '0600',
      });
      // The chroot resolves names with the resolver of the host; the release keeps no resolver file.
      installHostFile({ source: '/etc/resolv.conf', target: `${staging}/etc/resolv.conf` });

      await Underpost.baremetal.crossArchRunner({
        root: staging,
        architecture,
        steps: [
          `set -euo pipefail`,
          `find /etc/yum.repos.d -name '*.repo' ! -name underpost-rocky.repo -delete`,
          `dnf -y upgrade`,
          `dnf -y install --allowerasing ${rockyNfsRootPackages().join(' ')}`,
          `/usr/local/libexec/underpost/system`,
          `bash -c 'source "$1/library" && set_logins / < "$1/logins"' set-logins ${LOGINS_DIRECTORY}`,
          `rm -rf ${LOGINS_DIRECTORY}`,
          `systemctl enable underpost-state.service getty@tty1.service`,
          `systemctl mask sshd-keygen@rsa.service sshd-keygen@ecdsa.service sshd-keygen@ed25519.service`,
          `passwd -l root`,
          `KVER=$(ls /lib/modules | sort -V | tail -n 1); [ -f "/lib/modules/$KVER/vmlinuz" ] || { echo 'the release holds no kernel' >&2; exit 1; }`,
          // GRUB boots a raw kernel image: a gzip kernel is decompressed.
          `if file -b "/lib/modules/$KVER/vmlinuz" | grep -q '^gzip'; then gunzip -c "/lib/modules/$KVER/vmlinuz" > /boot/${BOOT_ARTIFACTS.kernel}; else cp "/lib/modules/$KVER/vmlinuz" /boot/${BOOT_ARTIFACTS.kernel}; fi`,
          `dracut --force --no-hostonly --add 'nfs network base' --add-drivers '${modules.join(' ')}' /boot/${BOOT_ARTIFACTS.initrd} "$KVER"`,
          ...initramfsChecksOf(modules),
          `printf '%s\\n' "$KVER" > /boot/underpost-kernel-version`,
          `dnf clean all`,
          `rm -f /etc/ssh/ssh_host_*`,
          // An archive holds no socket.
          `find / -xdev -type s -delete`,
        ],
      });
      removeHostPath(`${staging}/etc/resolv.conf`, { reason, within: staging });
      writeHostFile({ target: `${staging}/etc/machine-id`, content: `${machineId}\n`, mode: '0444' });

      const tree = treeDigestOf(staging);
      const owner = `${process.getuid()}:${process.getgid()}`;
      asRoot(
        `tar -c -z --numeric-owner --sort=name -f ${shellArgumentFactory(paths.archive)} -C ${shellArgumentFactory(staging)} .`,
      );
      for (const file of Object.values(BOOT_ARTIFACTS))
        asRoot(`cp ${shellArgumentFactory(`${staging}/boot/${file}`)} ${shellArgumentFactory(paths.boot)}`);
      asRoot(`chown -R ${owner} ${shellArgumentFactory(paths.archive)} ${shellArgumentFactory(paths.boot)}`);
      const sizeOf = (file) => fs.statSync(file).size;
      const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
      return {
        image: { digest: pinned },
        boot: {
          ...bootDigestsOf(paths.boot),
          sizes: Object.fromEntries(
            Object.entries(BOOT_ARTIFACTS).map(([name, file]) => [name, sizeOf(path.join(paths.boot, file))]),
          ),
          kernelVersion: fs.readFileSync(`${staging}/boot/underpost-kernel-version`, 'utf8').trim(),
        },
        tree,
        archive: { sha256: fileDigest(paths.archive), size: sizeOf(paths.archive) },
        artifacts: Object.fromEntries(Object.entries(artifacts).map(([name, text]) => [name, sha256(text)])),
        machineId,
      };
    },

    /**
     * @method maasDatabase
     * @description Runs one operation on the PostgreSQL database of the MAAS control server, on this host.
     * @param {string} operation - The control server database option that selected it.
     * @param {object} options - Baremetal options.
     * @returns {object} The result of the operation.
     * @memberof UnderpostBaremetal
     */
    maasDatabase(operation, options = {}) {
      const provider = new MaasDatabaseProvider({ dryRun: options.dryRun === true });
      const credentials = MaasDatabaseProvider.credentials();
      const result = {
        controlServerDbInstall: () => ({
          changes: [...provider.install(), ...provider.configure(credentials)],
        }),
        controlServerDbStatus: () => {
          const status = provider.status(credentials);
          return { status, databases: status.active ? provider.databases() : [] };
        },
        controlServerDbTables: () => ({
          tables: provider.tables(
            typeof options.controlServerDbTables === 'string' ? options.controlServerDbTables : credentials.name,
          ),
        }),
        controlServerDbDrop: () => ({ changes: provider.drop(credentials, options.controlServerDbDrop) }),
        controlServerDbUninstall: () => ({
          changes: provider.uninstall(credentials, { purgeData: options.controlServerDbPurgeData === true }),
        }),
      }[operation]();
      for (const [key, value] of Object.entries(result)) {
        if (Array.isArray(value) && typeof value[0] === 'object') console.table(value);
        else logger.info(`MAAS database ${key}`, value);
      }
      return result;
    },

    /**
     * @method clearDiscoveries
     * @description Removes the MAAS discoveries of the MAC addresses of one machine, so the next discovery is of its
     * current boot. Every other discovery and record stays.
     * @param {{macAddresses: string[]}} params
     * @returns {Array<{mac: string, ip: string}>} The removed discoveries.
     * @memberof UnderpostBaremetal
     */
    clearDiscoveries({ macAddresses }) {
      const removed = (Underpost.baremetal.maasCliExec('discoveries read') || [])
        .filter(({ mac_address, ip }) => macAddresses.includes(`${mac_address}`.toLowerCase()) && isIP(`${ip}`) === 4)
        .map(({ mac_address, ip }) => ({ mac: `${mac_address}`.toLowerCase(), ip }));
      for (const { mac, ip } of removed) {
        logger.info('[baremetal] removing a stale MAAS discovery of the machine of the plan', { mac, ip });
        Underpost.baremetal.maasCliExec(`discoveries clear-by-mac-and-ip mac=${mac} ip=${ip}`);
      }
      return removed;
    },

    /**
     * @method hostNetworkFacts
     * @description The network facts of this host that the normalizer compares with the policy: its IPv4 addresses,
     * its routes, its neighbours in the management subnet, the DHCP server that leases an address of that subnet, the
     * IPv4 forwarding and the firewalld masquerade. It reads only.
     * @param {string} subnet - The management subnet.
     * @returns {{addresses: object[], routes: object[], neighbours: object[], dhcpServer: string, ipForward: boolean,
     *   masquerade: boolean}}
     * @memberof UnderpostBaremetal
     */
    hostNetworkFacts(subnet) {
      const read = (command, args) => runCommandSync(command, args, { silentOnError: true, disableLog: true });
      const json = (args) => {
        const { code, stdout } = read('ip', ['-j', '-4', ...args]);
        try {
          return code === 0 ? JSON.parse(stdout || '[]') : [];
        } catch {
          return [];
        }
      };
      const addresses = json(['addr', 'show']).flatMap(({ ifname, addr_info: info = [] }) =>
        info
          .filter(({ family }) => family === 'inet')
          .map(({ local, prefixlen, dynamic }) => ({
            ifname,
            address: local,
            prefix: prefixlen,
            dynamic: dynamic === true,
          })),
      );
      const routes = json(['route', 'show']).map(({ dst, gateway = '', dev }) => ({ dst, gateway, dev }));
      const neighbours = json(['neigh', 'show'])
        .filter(
          ({ dst, lladdr, state = [] }) =>
            lladdr && cidrContains(subnet, dst) && !state.some((name) => ['FAILED', 'INCOMPLETE'].includes(name)),
        )
        .map(({ dst, dev, lladdr, state = [] }) => ({
          address: dst,
          dev,
          macAddress: `${lladdr}`.toLowerCase(),
          state: state.join(','),
        }));
      const leased = addresses.filter(({ address, dynamic }) => dynamic && cidrContains(subnet, address));
      const dhcpServer =
        leased
          .map(
            ({ ifname }) =>
              `${read('nmcli', ['-g', 'DHCP4.OPTION', 'device', 'show', ifname]).stdout ?? ''}`.match(
                /dhcp_server_identifier = ([0-9.]+)/,
              )?.[1] ?? '',
          )
          .find(Boolean) ?? '';
      const ipForward = `${fs.readFileSync('/proc/sys/net/ipv4/ip_forward', 'utf8')}`.trim() === '1';
      const masquerade = read('firewall-cmd', ['--query-masquerade']).code === 0;
      return { addresses, routes, neighbours, dhcpServer, ipForward, masquerade };
    },

    /**
     * @method maasNetworkFacts
     * @description The MAAS facts of the management subnet ({@link maasAddressFacts}) with the rack controllers and
     * the machines. A MAAS that answers no API gives `ready: false` and its error. It reads only.
     * @param {string} subnet
     * @returns {object}
     * @memberof UnderpostBaremetal
     */
    maasNetworkFacts(subnet) {
      const maas = (command) => Underpost.baremetal.maasCliExec(command);
      try {
        return {
          ...maasAddressFacts({ maas, cidr: subnet }),
          rackControllers: maas('rack-controllers read') ?? [],
          machines: maas('machines read') ?? [],
          ready: true,
          error: '',
        };
      } catch (error) {
        return {
          ready: false,
          error: `${error.message}`.split('\n')[0],
          version: '',
          subnets: [],
          ranges: [],
          reserved: null,
          used: [],
          free: [],
          discoveries: [],
          rackControllers: [],
          machines: [],
        };
      }
    },

    /**
     * @method fleetNetworkPlan
     * @description The plan of the management network and of the MAAS inventory of the live fleet: every node
     * document with a provisioning section and a live address (its own, or the management host of its WireGuard
     * peer) goes in as a deployed machine with its reservation. `onboard` adds one live node that has no such
     * section ({@link onboardedNodesOf}). It reads only.
     * @param {{baremetalConfig?: string, onboard?: string}} [options]
     * @returns {{deployment: object, nodes: object[], live: object[], inventory: object[], plan: object,
     *   maas: object, resultsOf: Function}} `live`: the entries of the nodes in service; `resultsOf`: the result of every
     *   node document ({@link fleetResultsOf}).
     * @memberof UnderpostBaremetal
     */
    fleetNetworkPlan(options = {}) {
      const profiles = readWorkflowProfiles();
      const deployment = readDeploymentConfig({
        ...(options.baremetalConfig ? { file: options.baremetalConfig } : {}),
        profiles,
      });
      const { subnet } = deployment.network;
      const documents = readNodeConfigs();
      const nodes = options.onboard
        ? onboardedNodesOf({
            nodes: documents,
            onboarding: onboardingOf(options.onboard),
            controller: deployment.maas.controller,
            inService: nodeInService,
          })
        : documents;
      const topology = readTopology();
      const host = Underpost.baremetal.hostNetworkFacts(subnet);
      const maas = Underpost.baremetal.maasNetworkFacts(subnet);
      const entries = fleetInventoryOf({ nodes, topology, deployment });
      const fleet = entries.map(({ nodeId, address, macAddresses }) => ({ nodeId, address, macAddresses }));
      // A node in commissioning goes into MAAS with --maas-reconcile, never as a live node.
      const inService = new Set(nodes.filter(nodeInService).map(({ nodeName }) => nodeName));
      const planned = (mode, selected) =>
        maas.ready
          ? selected.map((entry) =>
              inventoryPlanOf({
                entry,
                mode,
                facts: maas,
                machines: maas.machines,
                deployment,
                profiles,
                fleet,
                neighbours: host.neighbours ?? [],
              }),
            )
          : [];
      const addressed = entries.filter(({ address }) => address);
      const live = addressed.filter(({ nodeId }) => inService.has(nodeId));
      const inventory = planned('onboard', live);
      // The normalizer only reports a node in commissioning: --maas-reconcile applies its plan.
      const commissioning = planned(
        'commission',
        addressed.filter(({ nodeId }) => !inService.has(nodeId)),
      );
      const plan = networkPlanOf({
        network: deployment.network,
        controllerId: deployment.maas.controller,
        host,
        maas,
        inventory,
      });
      for (const { nodeId } of entries.filter(({ address }) => !address))
        plan.warnings.push(`${nodeId} has no live management address: run baremetal ${nodeId} --maas-reconcile`);
      for (const { nodeId, machine } of inventory) {
        const held = maas.machines.find(({ system_id: id }) => id === machine?.systemId);
        if (held && !held.cpu_count)
          plan.warnings.push(`MAAS has no hardware data of ${nodeId}: --network-normalize --apply reads the node`);
        if (held && held.power_type !== 'webhook')
          plan.warnings.push(`MAAS cannot read the power state of ${nodeId}: --network-normalize --apply lets it`);
      }
      const managed = new Set([...entries.map(({ nodeId }) => nodeId), deployment.maas.controller]);
      const peerNodes = new Map(nodes.map((node) => [node.peerId, node.nodeName]));
      for (const peer of Object.values(topology).flatMap((hub) => hub.peers ?? []))
        if (cidrContains(subnet, peer.managementHost) && !managed.has(peerNodes.get(peer.id)))
          plan.warnings.push(
            `peer ${peer.id} (${peer.managementHost}) is on the management network and in no MAAS inventory: ` +
              'its node document has no provisioning section',
          );
      const classes = fleetClassesOf({ nodes, topology, deployment, inService: nodeInService });
      const rack = rackControllerOf({
        rackControllers: maas.rackControllers,
        controllerId: deployment.maas.controller,
        hostAddress: (host.addresses ?? []).find(({ address }) => cidrContains(subnet, address))?.address ?? '',
        cidr: subnet,
      });
      const resultsOf = (applied = []) =>
        fleetResultsOf({ classes, plans: [...inventory, ...commissioning], maas, rack, applied });
      return { deployment, nodes, live, inventory, plan, maas, resultsOf };
    },

    /**
     * @method normalizeNetwork
     * @description `--network-normalize`: prints the plan of {@link fleetNetworkPlan}. With `apply`, on the MAAS
     * controller, it reads the state again, runs each change that no blocker stops, onboards each live node it
     * inventoried ({@link onboardNode}), gives MAAS the power state ({@link convergePower}) and the hardware
     * ({@link convergeHardware}) of these nodes and plans again to report the convergence. It changes no node, router or
     * firewall.
     * @param {{apply?: boolean, baremetalConfig?: string, onboard?: string}} options
     * @returns {Promise<object>}
     * @memberof UnderpostBaremetal
     */
    async normalizeNetwork(options = {}) {
      const before = Underpost.baremetal.fleetNetworkPlan(options);
      const report = (planned, extra = {}) => ({
        ...planned.plan,
        nodes: planned.resultsOf(extra.results),
        inventory: planned.inventory.map(({ commands, ...plan }) => plan),
        applicable: applicableChangesOf(planned.plan),
        ...extra,
      });
      if (!options.apply) {
        const shown = report(before, { converged: convergedOf(before.plan) });
        console.log(JSON.stringify(shown, null, 2));
        return shown;
      }
      Underpost.baremetal.assertMaasController(before.deployment);
      const results = [];
      for (const change of applicableChangesOf(before.plan)) {
        try {
          Underpost.baremetal.maasCliExec(change.command);
          results.push({ ...change, result: 'applied' });
        } catch (error) {
          results.push({ ...change, result: 'failed', error: `${error.message}`.split('\n')[0] });
          break;
        }
      }
      const failed = new Set(results.filter(({ result }) => result === 'failed').map(({ scope }) => scope));
      const stopped = new Set(before.plan.blockers.map(({ scope }) => scope));
      const onboarded = [];
      if (!failed.size && !stopped.has('all'))
        for (const plan of before.inventory.filter(({ problems }) => !problems.length))
          if (!stopped.has(`inventory:${plan.nodeId}`))
            onboarded.push(
              Underpost.baremetal.onboardNode({
                plan,
                deployment: before.deployment,
                node: before.nodes.find(({ nodeName }) => nodeName === plan.nodeId),
              }),
            );
      const nodeIds = onboarded.filter(({ state }) => state === 'onboarded').map(({ nodeId }) => nodeId);
      const power = Underpost.baremetal.convergePower({
        nodeIds,
        live: before.live,
        server: before.plan.observed.host.addresses[0]?.address,
      });
      const hardware = await Underpost.baremetal.convergeHardware({ nodeIds, machines: before.maas.machines });
      const after = Underpost.baremetal.fleetNetworkPlan(options);
      const converged = !failed.size && convergedOf(after.plan);
      const shown = report(after, { results, onboarded, power, hardware, converged });
      console.log(JSON.stringify(shown, null, 2));
      return shown;
    },

    /**
     * @method convergePower
     * @description On the MAAS controller: lets MAAS read the power state of physical nodes from the power service of this
     * host, then reads it through MAAS. MAAS reads the power of a VM from its VM host. A node with a problem is one result.
     * @param {{nodeIds: string[], live: Array<{nodeId: string, address: string}>, server: string}} params - `nodeIds`: the
     *   onboarded nodes; `live`: all nodes in service, which the service answers for; `server`: the management address of
     *   this host.
     * @returns {Array<{nodeId: string, state: string, changed?: boolean, problem?: string}>} `state`: the one MAAS shows, or
     *   `failed`.
     * @memberof UnderpostBaremetal
     */
    convergePower({ nodeIds, live, server }) {
      if (live.length && !nodeIds.length) return [];
      const maas = (command) => Underpost.baremetal.maasCliExec(command);
      const failed = (nodeId, error) => ({ nodeId, state: 'failed', problem: `${error.message}`.split('\n')[0] });
      try {
        Underpost.baremetal.servePowerState({ server, nodes: live });
      } catch (error) {
        return nodeIds.map((nodeId) => failed(nodeId, error));
      }
      return nodeIds.map((nodeId) => {
        try {
          const systemId = readNodeConfig(nodeId).provisioning.machine.maasSystemId;
          const command = powerCommandOf({
            systemId,
            parameters: powerParametersOf({ nodeId, server }),
            held: maas(`machine power-parameters ${systemId}`),
          });
          if (command) maas(command);
          const { state } = maas(`machine query-power-state ${systemId}`);
          const problem = state === 'on' ? {} : { problem: `${nodeId} does not reply to this host` };
          return { nodeId, state, changed: command !== '', ...problem };
        } catch (error) {
          return failed(nodeId, error);
        }
      });
    },

    /**
     * @method servePowerState
     * @description Converges the power service of this host ({@link convergePowerService}).
     * @param {{server: string, nodes: Array<{nodeId: string, address: string}>}} params
     * @returns {object|null}
     * @memberof UnderpostBaremetal
     */
    servePowerState({ server, nodes }) {
      return convergePowerService({ server, nodes, host: { run: runCommandSync, power: MAAS_POWER } });
    },

    /**
     * @method convergeHardware
     * @description On the MAAS controller: reads the hardware of live nodes and of the VMs of live hypervisors, all at the
     * same time, and gives MAAS each one that it does not hold. MAAS reads a hypervisor itself, through its VM host. MAAS
     * is an inventory: a machine that does not answer is one result, and the next run reads it again.
     * @param {{nodeIds: string[], machines: object[]}} params - `nodeIds`: the onboarded nodes; `machines`: the MAAS
     *   machines before the run.
     * @returns {Promise<Array<{nodeId: string, state: 'unchanged'|'recorded'|'failed', problem?: string}>>}
     * @memberof UnderpostBaremetal
     */
    async convergeHardware({ nodeIds, machines }) {
      const nodes = nodeIds
        .map((nodeId) => readNodeConfig(nodeId))
        .filter(({ role }) => role !== 'hypervisor')
        .map(({ nodeName: nodeId, provisioning }) => ({
          nodeId,
          address: provisioning.network.managementAddress,
          macAddress: provisioning.machine.macAddresses[0],
          systemId: provisioning.machine.maasSystemId,
          read: () => Underpost.baremetal.readHardware(nodeId),
        }));
      const vms = Object.entries(readTopologyConf().machines)
        .filter(([, { hypervisor }]) => nodeIds.includes(hypervisor))
        .map(([vm, { hypervisor, address }]) => {
          const record = machines.find(({ hostname, pod }) => hostname === vm && pod);
          return {
            nodeId: vm,
            address,
            macAddress: record?.boot_interface.mac_address,
            systemId: record?.system_id,
            read: async () => {
              if (record) return readMachineHardware({ nodeId: hypervisor, vm });
              throw new Error(`MAAS does not show this VM: run baremetal ${hypervisor} --topology-reconcile --apply`);
            },
          };
        });
      const results = await Promise.all(
        [...nodes, ...vms].map(async ({ nodeId, address, macAddress, systemId, read }) => {
          try {
            const report = hardwareReportOf({ text: await read(), macAddress, address });
            return { nodeId, state: 'unchanged', systemId, report };
          } catch (error) {
            return { nodeId, state: 'failed', problem: `${error.message}`.split('\n')[0] };
          }
        }),
      );
      let held = machines;
      const missing = ({ systemId, report }) =>
        report ? hardwareDifferences({ machine: held.find(({ system_id: id }) => id === systemId), report }) : [];
      // The first report of a machine sets its VLAN, and MAAS then drops the address: the second one keeps it.
      for (let round = 0; round < 2; round++) {
        const open = results.filter((result) => missing(result).length);
        if (!open.length) break;
        for (const result of open)
          try {
            await Underpost.baremetal.sendMachineReport(result);
            result.state = 'recorded';
          } catch (error) {
            Object.assign(result, { state: 'failed', problem: error.message, report: null });
          }
        held = Underpost.baremetal.maasCliExec('machines read') ?? [];
      }
      for (const result of results) {
        const names = missing(result);
        if (names.length)
          Object.assign(result, { state: 'failed', problem: `MAAS does not show the reported ${names.join(', ')}` });
      }
      return results.map(({ nodeId, state, problem }) => ({ nodeId, state, ...(problem ? { problem } : {}) }));
    },

    /**
     * @method readHardware
     * @description The hardware of a node, as its `hardware` diagnostic prints it. It changes nothing on the node.
     * @param {string} nodeId
     * @returns {Promise<string>}
     * @memberof UnderpostBaremetal
     */
    readHardware(nodeId) {
      return readDiagnostic({ nodeId, name: 'hardware' });
    },

    /**
     * @method sendMachineReport
     * @description On the MAAS controller: gives MAAS the hardware report of a deployed machine, with the token of that
     * machine. The token stays in this process.
     * @param {{systemId: string, report: object}} params
     * @returns {Promise<void>}
     * @memberof UnderpostBaremetal
     */
    async sendMachineReport({ systemId, report }) {
      const token = Underpost.baremetal.maasCliExec(`machine get-token ${systemId}`);
      if (!token) throw new Error(`MAAS has no token of the machine ${systemId}`);
      const response = await fetch(MAAS_METADATA_URL, {
        ...reportRequestOf({ report, token }),
        signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok)
        throw new Error(`MAAS refused the report: ${response.status} ${(await response.text()).slice(0, 200)}`);
    },

    /**
     * @method assertMaasController
     * @description Refuses a MAAS change on any host but the MAAS controller of the deployment, which holds the
     * baremetal-provisioning capability.
     * @param {object} deployment
     * @memberof UnderpostBaremetal
     * @returns {void}
     */
    assertMaasController(deployment) {
      const self = readNodeIdentity();
      assertNodeCapability({ node: self, capability: 'baremetal-provisioning', operation: 'a MAAS inventory change' });
      if (self.nodeName !== deployment.maas.controller)
        throw new Error(
          `[baremetal] ${self.nodeName || 'this host'} is not ${deployment.maas.controller}, the MAAS controller of ` +
            'conf.baremetal.json: run the change there',
        );
    },

    /**
     * @method inventoryState
     * @description What MAAS holds now for the MAC of an inventory plan: its machine and its reservation.
     * @param {{macAddress: string, address: string}} params
     * @returns {{machine: object|null, reservation: object|null, problems: string[]}}
     * @memberof UnderpostBaremetal
     */
    inventoryState({ macAddress, address }) {
      const machines = (Underpost.baremetal.maasCliExec('machines read') ?? []).filter((machine) =>
        machineMacsOf(machine).includes(macAddress),
      );
      const reservations = (Underpost.baremetal.maasCliExec('reserved-ips read') ?? []).filter(
        ({ mac_address: mac }) => `${mac}`.toLowerCase() === macAddress,
      );
      const problems = [];
      if (machines.length !== 1) problems.push(`MAAS has ${machines.length} machines with ${macAddress}, not one`);
      if (reservations.length !== 1 || reservations[0].ip !== address)
        problems.push(`MAAS holds no one reservation of ${address} for ${macAddress}`);
      if (problems.length) return { machine: null, reservation: null, problems };
      const [machine] = machines;
      const [reservation] = reservations;
      return {
        machine: { systemId: machine.system_id, hostname: machine.hostname, status: machine.status_name },
        reservation: { id: reservation.id, ip: reservation.ip, comment: reservation.comment ?? '' },
        problems,
      };
    },

    /**
     * @method recordInventory
     * @description Records what MAAS holds for a node in its node document: its MAC, its MAAS system id and its
     * management address. Every other field of the document stays.
     * @param {{nodeId: string, macAddress: string, systemId: string, address: string, architecture?: string,
     *   provisioning?: object}} params - `architecture`, `provisioning`: what a document without them gets.
     * @returns {object} The node identity.
     * @memberof UnderpostBaremetal
     */
    recordInventory({ nodeId, macAddress, systemId, address, architecture, provisioning }) {
      const node = readNodeConfig(nodeId);
      const section = node.provisioning ?? provisioning;
      const { machine } = section;
      const macAddresses = machine.macAddresses.length ? machine.macAddresses : [macAddress];
      if (macAddresses[0] !== macAddress)
        throw new Error(`[baremetal] ${nodeId} has the MAC ${macAddresses[0]}, not ${macAddress}`);
      return writeNodeIdentity({
        ...node,
        architecture: node.architecture || architecture,
        provisioning: {
          ...section,
          machine: { ...machine, macAddresses, maasSystemId: systemId },
          network: { ...section.network, managementAddress: address },
        },
      });
    },

    /**
     * @method onboardNode
     * @description Onboards one live node after its inventory changes: it reads its MAAS machine and reservation
     * back, records them in its node document and appends an onboarding record, the audit of the onboarding. It
     * deletes, drains, reboots and boots nothing. A node onboarded with the same evidence gets no new record.
     * @param {{plan: object, deployment: object, node: {architecture: string, provisioning: object}}} params - `plan`:
     *   an {@link inventoryPlanOf} plan; `node`: the {@link onboardedNodesOf} entry of the node.
     * @returns {{nodeId: string, state: string, record?: string, problems?: string[]}}
     * @memberof UnderpostBaremetal
     */
    onboardNode({ plan, deployment, node: { architecture, provisioning } }) {
      const { nodeId, macAddress, address } = plan;
      const held = Underpost.baremetal.inventoryState({ macAddress, address });
      if (held.problems.length) return { nodeId, state: 'not-onboarded', problems: held.problems };
      const node = Underpost.baremetal.recordInventory({
        nodeId,
        macAddress,
        systemId: held.machine.systemId,
        address,
        architecture,
        provisioning,
      });
      const subject = {
        nodeId,
        macAddress,
        systemId: held.machine.systemId,
        address,
        reservationId: held.reservation.id,
        subnet: deployment.network.subnet,
      };
      const digest = crypto.createHash('sha256').update(canonicalJson(subject)).digest('hex');
      const directory = path.join(commissioningRoot(), nodeId, 'onboarding');
      const newest = (fs.existsSync(directory) ? fs.readdirSync(directory) : [])
        .filter((name) => name.endsWith('.json'))
        .sort()
        .at(-1);
      if (newest) {
        const raw = fs.readJsonSync(path.join(directory, newest));
        const record = readCommissioningRecord(path.join(directory, newest), {
          planId: raw.planId,
          nodeId,
          digest: raw.planDigest,
          workflowType: 'onboarding',
        });
        if (record.planDigest === digest && record.state === 'onboarded')
          return { nodeId, state: 'onboarded', record: path.join(directory, newest), unchanged: true };
      }
      const now = new Date();
      const planId = `onboard-${now.toISOString().replace(/[-:.]/g, '')}`;
      let record = newCommissioningRecord({ planId, nodeId, digest, workflowType: 'onboarding' });
      const pass = (stage, evidence) => (record = passStage(record, stage, evidence, { actor: 'controller', now }));
      pass('maas-inventoried', {
        ...held.machine,
        macAddress,
        macSource: plan.macSource,
        action: { create: 'created', replace: 'replaced' }[plan.machine.action] ?? 'unchanged',
        commissioned: false,
      });
      pass('management-address-reserved', {
        ...held.reservation,
        macAddress,
        addressSource: plan.addressSource,
        action: plan.reservation.action === 'create' ? 'created' : 'unchanged',
      });
      pass('onboarded', {
        workflow: node.provisioning.workflow ?? '',
        workflowStatus: node.provisioning.workflowStatus ?? '',
        nodeDigest: crypto.createHash('sha256').update(canonicalJson(node.provisioning)).digest('hex'),
      });
      const file = path.join(directory, `${planId}.json`);
      writeCommissioningRecord(file, record);
      logger.info(`[baremetal] ${nodeId} is onboarded: MAAS ${held.machine.systemId}, ${address}`, { record: file });
      return { nodeId, state: record.state, record: file };
    },

    /**
     * @method awaitNewDiscoveries
     * @description Waits for MAAS to observe a MAC that no machine, reservation or fleet document holds, from now on,
     * until the deadline or SIGINT.
     * @param {{fleetMacs: string[], timeoutMs?: number, intervalMs?: number}} params
     * @returns {Promise<object[]>} The {@link newDiscoveriesOf} output.
     * @memberof UnderpostBaremetal
     */
    async awaitNewDiscoveries({ fleetMacs, timeoutMs = 30 * 60 * 1000, intervalMs = 5000 }) {
      const since = Date.now();
      const abort = new AbortController();
      const cancel = () => abort.abort();
      process.once('SIGINT', cancel);
      try {
        while (Date.now() < since + timeoutMs) {
          const read = (command) => Underpost.baremetal.maasCliExec(command) ?? [];
          const found = newDiscoveriesOf({
            discoveries: read('discoveries read'),
            machines: read('machines read'),
            reserved: read('reserved-ips read'),
            fleetMacs,
            since,
          });
          if (found.length) return found;
          await delay(intervalMs, undefined, { signal: abort.signal }).catch(() => {});
          if (abort.signal.aborted) throw new Error('[baremetal] the discovery was cancelled');
        }
        return [];
      } finally {
        process.removeListener('SIGINT', cancel);
      }
    },

    /**
     * @method reconcileNode
     * @description `<node> --maas-reconcile`: plans the MAAS inventory of one node from the lifecycle of its document:
     * its machine, `deployed=true` in service or `commission=false` in commissioning, and the reservation of its
     * management address. The MAC comes from the node document, `--provisioning-mac`, or the one new MAC MAAS observes
     * while the operator powers the machine on; the address from the node document, `--management-ip`, or MAAS (D-26).
     * The MAAS controller plans it: this host, or another node through a typed request. With `apply`, the controller
     * runs the plan, and this host records the MAC, the system id and the address in the node document.
     * @param {string} nodeId
     * @param {{apply?: boolean, provisioningMac?: string, managementIp?: string, baremetalConfig?: string}} options
     * @returns {Promise<object>} The plan, with what MAAS holds after an apply.
     * @memberof UnderpostBaremetal
     */
    async reconcileNode(nodeId, options = {}) {
      const deployment = readDeploymentConfig(options.baremetalConfig ? { file: options.baremetalConfig } : {});
      const nodes = readNodeConfigs();
      const entry = fleetInventoryOf({ nodes, topology: readTopology(), deployment }).find(
        (candidate) => candidate.nodeId === nodeId,
      );
      if (!entry)
        throw new Error(
          nodes.some(({ nodeName }) => nodeName === nodeId)
            ? `[baremetal] ${nodeId} is no node of the management network: its node document needs a provisioning ` +
                'section (wireguard --peer-add --build-conf --provisioning-workflow)'
            : `[baremetal] engine-private/deploy/nodes holds no document of ${nodeId}: write it with wireguard ` +
                '--peer-add --build-conf --provisioning-workflow, with no --dry-run',
        );
      const { macAddresses, maasSystemId, architecture, workflow, address, addressSource } = entry;
      const machine = {
        inService: nodeInService(nodes.find(({ nodeName }) => nodeName === nodeId)),
        macAddresses,
        maasSystemId,
        architecture,
        workflow,
        address,
        addressSource,
        requestedMac: `${options.provisioningMac ?? ''}`.trim().toLowerCase(),
        requestedAddress: `${options.managementIp ?? ''}`.trim(),
      };
      if (!macAddresses.length && !machine.requestedMac && !address)
        logger.info(
          `[baremetal] ${nodeId} has no MAC: power it on with a network boot, so MAAS observes its MAC (Ctrl-C stops)`,
        );
      const apply = options.apply === true;
      const held = await Underpost.baremetal.machineInventory({ nodeId, machine, apply, deployment, options });
      if (apply && !held.problems.length) {
        const node = Underpost.baremetal.recordInventory({
          nodeId,
          macAddress: held.macAddress,
          systemId: held.machine.systemId,
          address: held.address,
        });
        const peer = readTopology()[node.hubHost]?.peers.find(({ id }) => id === node.peerId);
        if (!machine.inService && peer && peer.managementHost !== held.address)
          Underpost.wireguard.peerAdd({
            peerAdd: peer.id,
            hubHost: node.hubHost,
            buildConf: true,
            publicKey: peer.publicKey,
            managementHost: held.address,
          });
      }
      return held;
    },

    /**
     * @method machineInventory
     * @description The inventory of a node on the MAAS controller of the deployment: this host, or another node.
     * @param {{nodeId: string, machine: object, apply?: boolean, deployment: object,
     *   options?: {baremetalConfig?: string}}} params
     * @returns {Promise<object>} The {@link UnderpostBaremetal.convergeInventory} output.
     * @memberof UnderpostBaremetal
     */
    async machineInventory({ nodeId, machine, apply = false, deployment, options = {} }) {
      const { controller } = deployment.maas;
      return readNodeIdentity().nodeName === controller
        ? Underpost.baremetal.convergeInventory({ nodeId, machine, apply, deployment })
        : Underpost.baremetal.remoteInventory({ nodeId, machine, apply, controller, options });
    },

    /**
     * @method remoteInventory
     * @description The inventory of a node on a MAAS controller that is another node: a typed request of the authority.
     * The controller plans it with the deployment policy of its own checkout.
     * @param {{nodeId: string, machine: object, apply: boolean, controller: string,
     *   options: {baremetalConfig?: string}}} params
     * @returns {Promise<object>} The {@link UnderpostBaremetal.convergeInventory} output.
     * @memberof UnderpostBaremetal
     */
    async remoteInventory({ nodeId, machine, apply, controller, options }) {
      if (options.baremetalConfig)
        throw new Error(
          `[baremetal] --baremetal-config is a file of this host, and ${controller} reads its own policy: sync it`,
        );
      const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'underpost-inventory-'));
      try {
        return await stageRequest({
          node: controllerNodeOf(controller, { source: 'maas.controller' }),
          stage: apply ? 'inventory-apply' : 'inventory-status',
          nodeId,
          machine,
          scratch,
        });
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    },

    /**
     * @method vmHostState
     * @description On the MAAS controller: the MAAS VM host of the LXD daemon at an address, with the VMs that MAAS shows.
     * With `refresh`, MAAS reads the host first.
     * @param {{address: string, refresh?: boolean}} params
     * @returns {{vmHost: {id: number, name: string, project: string,
     *   machines: Array<{name: string, status: string}>}|null}}
     * @memberof UnderpostBaremetal
     */
    vmHostState({ address, refresh = false }) {
      const maas = (command) => Underpost.baremetal.maasCliExec(command);
      const hosts = (maas('vm-hosts read') ?? [])
        .filter(({ type }) => type === 'lxd')
        .map(({ id, name }) => {
          // The answer also holds the client key of MAAS: only these two values leave it.
          const { power_address: powerAddress = '', project = '' } = maas(`vm-host parameters ${id}`);
          return { id, name, powerAddress, project };
        });
      const vmHost = vmHostOf({ hosts, address });
      if (!vmHost) return { vmHost };
      if (refresh) maas(`vm-host refresh ${vmHost.id}`);
      const machines = (maas('machines read') ?? [])
        .filter(({ pod }) => pod?.id === vmHost.id)
        .map(({ hostname: name, status_name: status }) => ({ name, status }));
      return { vmHost: { ...vmHost, machines } };
    },

    /**
     * @method registerVmHost
     * @description On the MAAS controller: records the VMs of a hypervisor ({@link vmRecordCommandsOf}), then makes the
     * MAAS VM host of its LXD daemon, or corrects the LXD project that MAAS shows. MAAS makes the key of this VM host and
     * keeps it: only the certificate leaves.
     * @param {{name: string, address: string, subnet: string, vms: Array<{name: string, macAddress: string}>}} params -
     *   `name`: the node id of the hypervisor; `subnet`: the management subnet; `vms`: the live VMs.
     * @returns {{vmHost: object, certificate: string, controller: string}} `vmHost`: see {@link vmHostState};
     *   `certificate`: empty for a VM host with no certificate of its own; `controller`: the address of this host in the
     *   management subnet, from which MAAS reads the VM host.
     * @memberof UnderpostBaremetal
     */
    registerVmHost({ name, address, subnet, vms }) {
      const maas = (command) => Underpost.baremetal.maasCliExec(command);
      const read = () => Underpost.baremetal.vmHostState({ address }).vmHost;
      const own = Underpost.baremetal
        .hostNetworkFacts(subnet)
        .addresses.find((held) => cidrContains(subnet, held.address));
      if (!own) throw new Error(`[baremetal] this host has no address in ${subnet}: MAAS cannot read ${name}`);
      const machines = maas('machines read') ?? [];
      for (const command of vmRecordCommandsOf({ vms, machines, architecture: architectureOf(name) })) maas(command);
      const held = read();
      // MAAS keeps the VM host also when LXD does not know its certificate yet.
      if (!held) maas(`vm-hosts create type=lxd name=${name} power_address=${address} project=${VM_PROJECT}`);
      else if (held.project !== VM_PROJECT) maas(`vm-host update ${held.id} project=${VM_PROJECT}`);
      const vmHost = read();
      if (!vmHost) throw new Error(`[baremetal] MAAS did not keep the VM host ${name} at ${address}`);
      return {
        vmHost,
        certificate: maas(`vm-host parameters ${vmHost.id}`).certificate ?? '',
        controller: own.address,
      };
    },

    /**
     * @method convergeImages
     * @description On the MAAS controller: plans the image that gives MAAS an architecture ({@link imagePlanOf}). With
     * `apply` it imports the image and waits until it is complete. MAAS continues an import when this wait stops.
     * @param {{architecture: string, apply: boolean, timeoutMs?: number, intervalMs?: number}} params -
     *   `architecture`: as MAAS names it, for example `arm64/generic`.
     * @returns {Promise<{problems: string[], commands: string[]}>} No command when MAAS holds the architecture.
     * @memberof UnderpostBaremetal
     */
    async convergeImages({ architecture, apply, timeoutMs = 60 * 60 * 1000, intervalMs = 30 * 1000 }) {
      const read = (command) => Underpost.baremetal.maasCliExec(command) ?? [];
      const state = () =>
        imageStateOf(
          read('boot-resources read')
            .filter((image) => imageGives(image, architecture))
            .map(({ id }) => read(`boot-resource read ${id}`)),
        );
      let current = state();
      if (current.held) return { problems: [], commands: [] };
      const plan = imagePlanOf({
        architecture,
        sources: read('boot-sources read').map(({ id }) => ({
          id,
          selections: read(`boot-source-selections read ${id}`),
        })),
        importing: /^true$/i.test(Underpost.baremetal.maasCliExec('boot-resources is-importing', { text: true })),
      });
      if (!apply || plan.problems.length) return plan;
      for (const command of plan.commands) Underpost.baremetal.maasCliExec(command, { text: true });
      const deadline = Date.now() + timeoutMs;
      while (!(current = state()).held) {
        if (Date.now() >= deadline)
          throw new Error(
            `[baremetal] the ${architecture} image of MAAS is at ${current.progress} % after ` +
              `${Math.round(timeoutMs / 60000)} minutes: MAAS continues the import, run the same command again`,
          );
        logger.info(`[baremetal] MAAS imports its ${architecture} image: ${current.progress} %`);
        await delay(intervalMs);
      }
      return plan;
    },

    /**
     * @method convergeInventory
     * @description On the MAAS controller: plans the machine and the reservation of one node ({@link inventoryPlanOf})
     * against the other nodes of its checkout, and the image that a new machine needs
     * ({@link UnderpostBaremetal.convergeImages}). With `apply` it runs the plan and reads the result back. It writes
     * no node document.
     * @param {{nodeId: string, machine: object, apply: boolean, deployment?: object}} params - `machine`: the entry of
     *   the node with `inService`, `requestedMac` and `requestedAddress`.
     * @returns {Promise<object>} The plan, with what MAAS holds after an apply.
     * @memberof UnderpostBaremetal
     */
    async convergeInventory({ nodeId, machine, apply, deployment = readDeploymentConfig() }) {
      Underpost.baremetal.assertMaasController(deployment);
      const { inService, requestedMac, requestedAddress, ...entry } = machine;
      const fleet = fleetInventoryOf({ nodes: readNodeConfigs(), topology: readTopology(), deployment }).map(
        ({ nodeId: id, address, macAddresses }) => ({ nodeId: id, address, macAddresses }),
      );
      const { subnet } = deployment.network;
      let facts = Underpost.baremetal.maasNetworkFacts(subnet);
      if (!facts.ready)
        throw new Error(`[baremetal] MAAS answers no API (${facts.error}): run --control-server-install`);
      let observedMac = '';
      if (!entry.macAddresses.length && !requestedMac && !entry.address) {
        const found = await Underpost.baremetal.awaitNewDiscoveries({
          fleetMacs: fleet.flatMap(({ macAddresses }) => macAddresses),
        });
        if (found.length !== 1)
          return {
            nodeId,
            problems: [
              found.length
                ? `MAAS observed ${found.length} new MACs: give --provisioning-mac with the MAC of ${nodeId}`
                : `MAAS observed no new MAC: the machine sent no traffic on ${subnet}`,
            ],
            discoveries: found,
          };
        observedMac = found[0].macAddress;
        facts = Underpost.baremetal.maasNetworkFacts(subnet);
      }
      const plan = inventoryPlanOf({
        entry: { ...entry, nodeId },
        mode: inService ? 'onboard' : 'commission',
        facts,
        machines: facts.machines,
        deployment,
        profiles: readWorkflowProfiles(),
        fleet,
        requestedMac: observedMac || requestedMac,
        requestedAddress,
      });
      if (observedMac && plan.macSource) plan.macSource = 'maas-new-discovery';
      if (plan.problems.length) return plan;
      const { architecture, action } = plan.machine;
      const images = ['create', 'replace'].includes(action)
        ? await Underpost.baremetal.convergeImages({ architecture, apply })
        : { problems: [], commands: [] };
      if (images.problems.length) return { ...plan, problems: images.problems, commands: [] };
      const commands = [...images.commands, ...plan.commands];
      if (!apply) return { ...plan, commands };
      for (const command of plan.commands) Underpost.baremetal.maasCliExec(command);
      const held = Underpost.baremetal.inventoryState({ macAddress: plan.macAddress, address: plan.address });
      if (held.problems.length) throw new Error(`[baremetal] ${held.problems.join('; ')}`);
      return { ...plan, machine: held.machine, reservation: held.reservation, applied: commands };
    },

    /**
     * @method setDeploymentConfig
     * @description `--config-set`: new values of the deployment policy, by the path of their field. It refuses a result
     * that is not valid. With `apply` it writes the file; else it prints the changes only.
     * @param {{configSet: Record<string, string>, apply?: boolean, baremetalConfig?: string}} options
     * @returns {{file: string, changes: object[], written: boolean}}
     * @memberof UnderpostBaremetal
     */
    setDeploymentConfig(options) {
      const file = options.baremetalConfig || BAREMETAL_CONF_PATH;
      const { deployment, changes } = deploymentWith(fs.readJsonSync(file), options.configSet);
      const problems = deploymentProblems(deployment, readWorkflowProfiles());
      if (problems.length) throw new Error(`[baremetal] ${file} would not be valid: ${problems.join('; ')}`);
      const written = options.apply === true && changes.length > 0;
      if (written) writeDeploymentConfig(deployment, file);
      const shown = { file, changes, written };
      console.log(JSON.stringify(shown, null, 2));
      return shown;
    },

    /**
     * @method showConfig
     * @description `--config-show`: the resolved plan of a node ({@link resolvedPlanOf}) with the source of each value
     * and the digests of its profile, deployment and node document. With no node, the problems of every node document with
     * a provisioning section.
     * @param {string} [nodeId]
     * @param {{baremetalConfig?: string}} [options]
     * @returns {object}
     * @memberof UnderpostBaremetal
     */
    showConfig(nodeId, options = {}) {
      if (nodeId) {
        const shown = resolvedPlanOf(nodeId, options);
        console.log(JSON.stringify(shown, null, 2));
        return shown;
      }
      const profiles = readWorkflowProfiles();
      const deployment = readDeploymentConfig({
        ...(options.baremetalConfig ? { file: options.baremetalConfig } : {}),
        profiles,
      });
      const nodes = readNodeConfigs().filter(({ provisioning }) => provisioning);
      const fleet = provisioningFleetOf();
      const shown = nodes.map(({ nodeName, architecture, provisioning }) => ({
        nodeId: nodeName,
        architecture,
        workflow: provisioning.workflow ?? '',
        workflowStatus: provisioning.workflowStatus ?? '',
        problems: nodeProvisioningProblems({
          nodeId: nodeName,
          architecture,
          provisioning,
          deployment,
          profiles,
          fleet,
        }),
      }));
      console.table(shown.map(({ problems, ...row }) => ({ ...row, problems: problems.join('; ') || 'none' })));
      return shown;
    },

    /**
     * @method discoverMachine
     * @description The MAAS discovery of the machine of a plan at its management address: MAAS is inventory and
     * discovery only. The boot of the plan takes this address, so another one is of another system on the machine: it
     * is reported once, and the wait goes on. It polls until the deadline or SIGINT, stops after repeated failed
     * reads, and refuses a machine MAAS holds for an OS install or a MAC that names more than one MAAS record. It
     * deletes and changes no MAAS record.
     * @param {{macAddresses: string[], address: string, timeoutMs?: number, intervalMs?: number}} params
     * @returns {Promise<{macAddress: string, address: string, source: string, maas: object|null}>}
     * @memberof UnderpostBaremetal
     */
    async discoverMachine({ macAddresses, address, timeoutMs = 30 * 60 * 1000, intervalMs = 5000 }) {
      const abort = new AbortController();
      const cancel = () => abort.abort();
      process.once('SIGINT', cancel);
      const deadline = Date.now() + timeoutMs;
      const others = new Set();
      let failures = 0;
      try {
        while (Date.now() < deadline) {
          let discoveries = [];
          try {
            discoveries = Underpost.baremetal.maasCliExec('discoveries read') || [];
            failures = 0;
          } catch (error) {
            failures += 1;
            if (failures >= MAAS_READ_ATTEMPTS)
              throw new Error(`[baremetal] MAAS discovery failed ${failures} times: ${error.message}`);
          }
          const observed = discoveries.filter(
            ({ mac_address, ip }) => isIP(`${ip}`) === 4 && macAddresses.includes(`${mac_address ?? ''}`.toLowerCase()),
          );
          for (const { ip } of observed.filter(({ ip }) => ip !== address && !others.has(ip))) {
            others.add(ip);
            logger.warn(`[baremetal] the machine is at ${ip}, not at ${address}: it did not boot the plan`, {
              next:
                'an install boots its USB device with Secure Boot off; an NFS root boots with MAAS as the only DHCP ' +
                'server; this session waits',
            });
          }
          const found = observed.find(({ ip }) => ip === address);
          if (found) {
            const machines = Underpost.baremetal.maasCliExec(`machines read mac_address=${found.mac_address}`) || [];
            const owned = machines.find(({ status_name }) => MAAS_OWNED_STATES.includes(status_name));
            if (owned)
              throw new Error(
                `[baremetal] MAAS holds machine ${owned.system_id} (${owned.status_name}) with MAC ${found.mac_address}: ` +
                  'release it in MAAS first; Underpost installs only a machine MAAS does not deploy',
              );
            if (machines.length > 1)
              throw new Error(
                `[baremetal] MAAS has ${machines.length} machines with MAC ${found.mac_address}: reconcile them in MAAS`,
              );
            const [record] = machines;
            return {
              macAddress: `${found.mac_address}`.toLowerCase(),
              address: found.ip,
              source: 'maas-discovery',
              maas: record ? { systemId: record.system_id, status: record.status_name } : null,
            };
          }
          await delay(intervalMs, undefined, { signal: abort.signal }).catch(() => {});
          if (abort.signal.aborted) throw new Error('[baremetal] the discovery was cancelled');
        }
        throw new Error(
          `[baremetal] MAAS did not observe the machine at ${address} in ${Math.round(timeoutMs / 60000)} minutes` +
            (others.size ? `; it observed it at ${[...others].join(', ')}` : ''),
        );
      } finally {
        process.removeListener('SIGINT', cancel);
      }
    },

    /**
     * @method maasCliExec
     * @description Runs a MAAS CLI command and returns its parsed JSON output. An error names the answer of MAAS.
     * @param {string} cmd - The MAAS CLI command to execute (e.g., 'machines read').
     * @param {{text?: boolean}} [options] - `text`: returns the output as it is, for a command that answers no JSON.
     * @returns {object|string|null} The output, or null when a command that answers JSON has none.
     * @memberof UnderpostBaremetal
     */
    maasCliExec(cmd, { text = false } = {}) {
      let output;
      try {
        output = shellExec(`maas ${process.env.MAAS_ADMIN_USERNAME} ${cmd}`, {
          stdout: true,
          silent: true,
          privileged: MAAS_PRIVILEGE,
        }).trim();
      } catch (error) {
        const answer = redactSensitiveText(`${error.stdout ?? ''}`.replace(/\s+/g, ' ').trim().slice(0, 500));
        if (answer) error.message += `: MAAS answered ${answer}`;
        throw error;
      }
      if (text) return output;
      try {
        return output ? JSON.parse(output) : null;
      } catch (error) {
        console.log('output', output);
        logger.error(error);
        throw error;
      }
    },

    /**
     * @method removeMachines
     * @description Deletes MAAS machines.
     * @param {Array<string|{system_id: string}>} machines - System ids, or MAAS machine records.
     * @memberof UnderpostBaremetal
     * @returns {void}
     */
    removeMachines(machines) {
      for (const machine of machines) {
        const systemId = typeof machine === 'string' ? machine : machine.system_id;
        logger.info(`Removing machine: ${systemId}`);
        Underpost.baremetal.maasCliExec(`machine delete ${systemId}`);
      }
    },

    /**
     * @method mountBinfmtMisc
     * @description Registers the QEMU user-static handlers of binfmt_misc one time, so a chroot of the other
     * architecture runs its binaries. A registration resets every handler of the host, so none runs beside a build that
     * uses them.
     * @param {'arm64'|'amd64'} architecture - The architecture of the chroot.
     * @param {string} [root] - The mount of binfmt_misc.
     * @memberof UnderpostBaremetal
     * @returns {Promise<void>}
     */
    async mountBinfmtMisc(architecture, root = '/proc/sys/fs/binfmt_misc') {
      installHostTool('nfs-root-build', { arch: Underpost.baremetal.getHostArch().alias });
      const handler = path.join(root, QEMU_HANDLERS[architecture]);
      // The flag F: the kernel holds the interpreter, so the chroot needs no QEMU binary.
      const registered = () =>
        fs.existsSync(handler) && /^enabled$[^]*^flags: \S*F/m.test(fs.readFileSync(handler, 'utf8'));
      if (registered()) return;
      await withHostLock({ name: 'qemu-handlers', label: 'the QEMU handlers of this host' }, () => {
        if (registered()) return;
        const reason = 'mounts the binfmt_misc file system of the host';
        shellExec('modprobe binfmt_misc', { privileged: reason });
        if (!fs.existsSync(path.join(root, 'register')))
          shellExec(`mount -t binfmt_misc binfmt_misc ${root}`, { privileged: reason });
        rootfulPodman('run --rm --privileged docker.io/multiarch/qemu-user-static:latest --reset -p yes');
      });
    },

    /**
     * @method crossArchRunner
     * @description Runs shell commands as root in the chroot of a release. Its system file systems are mounted in a
     * mount namespace of its own: this host never holds them, and they end with the commands. A release of the other
     * architecture runs through the QEMU handlers of binfmt_misc, which load their interpreter at registration.
     * @param {object} params
     * @param {string} params.root - The tree of the release on the host.
     * @param {'arm64'|'amd64'} params.architecture - The architecture of the release.
     * @param {string[]} params.steps - The shell commands.
     * @memberof UnderpostBaremetal
     * @returns {Promise<void>}
     */
    async crossArchRunner({ root, architecture, steps }) {
      if (architecture !== Underpost.baremetal.getHostArch().alias)
        await Underpost.baremetal.mountBinfmtMisc(architecture);
      const mounts = CHROOT_MOUNTS.map(
        ([kind, source]) => `mount ${kind} ${source} ${shellArgumentFactory(`${root}${source}`)}`,
      );
      shellExec(
        `unshare --mount --propagation private /bin/bash <<'NAMESPACE'
set -e
${mounts.join('\n')}
exec chroot ${shellArgumentFactory(root)} /bin/bash <<'EOF'
${Underpost.baremetal.stepsRender(steps)}
EOF
NAMESPACE`,
        { privileged: 'runs provisioning steps in the chroot of the NFS root' },
      );
    },

    /**
     * @method stepsRender
     * @description Renders shell commands as one script that logs the time, the number and the text of each step
     * before it. The log expands nothing of the step.
     * @param {string[]} [steps=[]]
     * @memberof UnderpostBaremetal
     * @returns {string}
     */
    stepsRender(steps = []) {
      return steps
        .map((step, i, a) => {
          const [line] = step.split('\n');
          return `echo "$(date) | ${i + 1}/${a.length} -" ${shellArgumentFactory(line)}\n${step}`;
        })
        .join('\n');
    },

    /**
     * @method getHostArch
     * @description Determines the architecture of the host machine.
     * This is crucial for cross-compilation and selecting the correct QEMU binaries.
     * @memberof UnderpostBaremetal
     * @returns {{alias: 'amd64'|'arm64', name: 'x86_64'|'aarch64'}} The host architecture.
     * @throws {Error} If the host architecture is unsupported.
     */
    getHostArch() {
      const machine = os.machine();
      if (machine === 'x86_64') return { alias: 'amd64', name: 'x86_64' };
      if (machine === 'aarch64') return { alias: 'arm64', name: 'aarch64' };
      throw new Error(`Unsupported host architecture: ${machine}`);
    },
  };
}

export default UnderpostBaremetal;
