/**
 * The MAAS control server of a host and the Rocky Linux 9 workflows of its machines.
 * @module packages/underpost-cli/src/cli/baremetal.js
 * @namespace UnderpostBaremetal
 */

import { resourceRootFactory } from '../server/runtime/environment.js';
import {
  installHostFile,
  makeHostDirectory,
  moveHostPath,
  removeHostPath,
  shellExec,
  writeHostFile,
} from '../server/runtime/process.js';
import { runCommandSync, shellArgumentFactory } from '@underpostnet/runtime/process';
import { pbcopy } from '../server/ops/clipboard.js';
import { loggerFactory } from '@underpostnet/runtime/logging';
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
  createPlan,
  enroll,
  printControllerKey,
  resolvedNodeOf,
  status,
  unenroll,
} from './commissioning.js';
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
  nodeProvisioningProblems,
  readDeploymentConfig,
  readWorkflowProfiles,
} from '../server/provisioning/baremetal-config.js';
import { cidrContains, maasAddressFacts, verifyManagementAddress } from '../server/provisioning/management-address.js';
import {
  fleetClassesOf,
  fleetInventoryOf,
  fleetResultsOf,
  inventoryPlanOf,
  machineMacsOf,
  newDiscoveriesOf,
  onboardedNodesOf,
  onboardingOf,
} from '../server/provisioning/maas-inventory.js';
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
import { PLAN_FILES, commissioningPathsOf, commissioningRoot } from '../server/provisioning/commissioning-plan.js';
import { fetchPinned } from '../server/provisioning/commissioning-medium.js';
import { canonicalJson } from '../server/runtime/canonical-json.js';
import {
  BOOT_ARTIFACTS,
  NFS_SERVER_DROP_IN,
  STATE_CONSUMERS,
  STATE_DROP_IN,
  STATE_UNIT,
  STATE_VOLUME,
  TFTP_NODES_DIRECTORY,
  TREE_DIGEST_SCRIPT,
  eepromBootConfOf,
  exportLineOf,
  exportsFileOf,
  grubDispatcherOf,
  latestReleaseOf,
  nfsExportRoot,
  nfsFirewallRulesOf,
  nfsRootCmdlineOf,
  nfsRootPathsOf,
  nodeGrubConfigOf,
  sharedExportsOf,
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

/** The UEFI boot loaders MAAS serves over its TFTP service, by architecture. */
const MAAS_UEFI_LOADERS = Object.freeze({
  directory: '/var/snap/maas/common/maas/image-storage/bootloaders/uefi',
  files: Object.freeze({ arm64: ['bootaa64.efi', 'grubaa64.efi'], amd64: ['bootx64.efi', 'grubx64.efi'] }),
});

const logger = loggerFactory(import.meta);

/** The `privileged` reason of the MAAS CLI: the control server setup logs its profile in as root. */
const MAAS_PRIVILEGE = 'uses the MAAS CLI profile and the region controller of root';

/** The `privileged` reason of the rootful Podman storage that builds an NFS root. */
const PODMAN_PRIVILEGE = 'builds the NFS root in the rootful Podman storage';

/** The `privileged` reason of a release of an NFS root, its TFTP files and its export. */
const NFS_ROOT_PRIVILEGE = 'builds and serves the NFS root of a node';

/** The system file systems that a chroot of a release mounts, in mount order. */
const CHROOT_MOUNTS = Object.freeze([
  ['--bind', '/proc'],
  ['--bind', '/sys'],
  ['--rbind', '/dev'],
]);

/** The scripts directory of the CLI. */
const scriptsRoot = () => path.join(resourceRootFactory(), 'scripts');

/**
 * Runs a Podman command in the rootful storage of the NFS root build, so every stage sees the same containers.
 * @param {string} args - The Podman arguments.
 * @param {object} [options] - More {@link shellExec} options.
 * @returns {*} The {@link shellExec} result.
 */
const rootfulPodman = (args, options = {}) => shellExec(`podman ${args}`, { privileged: PODMAN_PRIVILEGE, ...options });

/** Runs a shell command as root for a release of an NFS root. */
const asRoot = (command, options = {}) => shellExec(command, { privileged: NFS_ROOT_PRIVILEGE, ...options });

/** The SHA-256 of each file of {@link BOOT_ARTIFACTS} in a directory, read as root: an initramfs is mode 0600. */
const bootDigestsOf = (directory, names = BOOT_ARTIFACTS) => {
  const files = Object.values(names).map((name) => path.join(directory, name));
  const output = `${asRoot(`sha256sum ${files.map(shellArgumentFactory).join(' ')}`, { stdout: true, silent: true })}`;
  const digests = Object.fromEntries(
    output
      .trim()
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .map(([digest, file]) => [file, digest]),
  );
  return Object.fromEntries(Object.keys(names).map((key, index) => [key, digests[files[index]] ?? '']));
};

/** The tree digest of {@link TREE_DIGEST_SCRIPT} of a directory, read as root. */
const treeDigestOf = (root) =>
  JSON.parse(
    `${asRoot(`python3 -I -c ${shellArgumentFactory(TREE_DIGEST_SCRIPT)} ${shellArgumentFactory(root)}`, {
      stdout: true,
      silent: true,
    })}`,
  );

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
      if (options.configShow) return Underpost.baremetal.showConfig(nodeId, options);
      if (options.maasReconcile) {
        if (!nodeId) throw new Error('[baremetal] --maas-reconcile names a node: baremetal <node-id> --maas-reconcile');
        const shown = await Underpost.baremetal.reconcileNode(nodeId, options);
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
        if (options.nfsSh || options.rockyToolsTest) return Underpost.baremetal.nfsRootMaintenance(nodeId, options);
        throw new Error(
          '[baremetal] a chroot-container node runs the commissioning lifecycle: --nfs-build builds and signs a ' +
            'release of its NFS root, then --commission publishes it and watches the boot',
        );
      }
      if (options.commissioningPlan) return createPlan(options.commissioningPlan, options);
      if (options.commissioningMedium) return buildMedium(options.commissioningMedium, options);
      if (options.enroll) return enroll(options.enroll, options);
      if (options.unenroll) return unenroll(options.unenroll);
      if (options.commissioningStatus) return status(options.commissioningStatus);
      if (options.controllerKey === true) return printControllerKey();

      // The MAAS controller and its machines live on the host LAN: only a node its document assigns runs this.
      const node = readNodeIdentity();
      if (node.role) assertNodeCapability({ node, capability: 'baremetal-provisioning', operation: 'baremetal' });

      if (options.controlServerInstall === true) {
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
      if (options.apply) throw new Error('[baremetal] --apply applies the plan of --network-normalize');
      if (options.onboard) throw new Error('[baremetal] --onboard goes with --network-normalize');
      if (options.removeMachines) {
        const systemIds = `${options.removeMachines}`.split(',');
        if (!systemIds.every((id) => /^[a-z0-9]{4,16}$/.test(id)))
          throw new Error('[baremetal] --remove-machines takes MAAS system ids, comma-separated');
        return Underpost.baremetal.removeMachines(systemIds);
      }
      throw new Error(
        '[baremetal] name a node of engine-private/deploy/nodes: baremetal <node-id> --ipxe-build-iso, --nfs-build, ' +
          '--commission or --maas-reconcile',
      );
    },

    /**
     * @method nfsRootMaintenance
     * @description The diagnosis of the newest release of the NFS root of a node: `--nfs-sh` copies
     * its chroot command to the clipboard, `--rocky-tools-test` prints what the release holds. A change to a
     * release breaks its signed tree digest: build a new release instead.
     * @param {string} nodeId
     * @param {{nfsSh?: boolean, rockyToolsTest?: boolean}} options
     * @memberof UnderpostBaremetal
     * @returns {void}
     */
    nfsRootMaintenance(nodeId, options) {
      const { architecture } = resolvedNodeOf(nodeId, options).resolved.config;
      const { releases } = nfsRootPathsOf({ exportRoot: nfsExportRoot(), nodeId });
      const releaseId = latestReleaseOf(fs.existsSync(releases) ? fs.readdirSync(releases) : []);
      if (!releaseId) throw new Error(`[baremetal] ${nodeId} has no NFS root release: build one with --nfs-build`);
      const { release } = nfsRootPathsOf({ exportRoot: nfsExportRoot(), nodeId, releaseId });
      logger.info(`[baremetal] ${nodeId}: release ${releaseId}`, { release });
      if (options.nfsSh) {
        pbcopy(`sudo chroot ${release} /bin/bash`);
        return;
      }
      const node = readNodeIdentity();
      if (node.role)
        assertNodeCapability({ node, capability: 'baremetal-provisioning', operation: 'an NFS root diagnosis' });
      Underpost.baremetal.crossArchRunner({
        root: release,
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
     * @description Builds a new release of the NFS root of a node in a staging tree, then renames it into place: the
     * image of the spec pinned by its digest, the Rocky packages from the repositories of the spec under its release
     * key, the system script, the state volume unit and the boot files. Root is locked and the release holds no SSH
     * host key: the node makes its key on its state volume. It changes no published release and formats no disk.
     * @param {{spec: object, releaseId: string, server: string}} params - `server`: the address the node loads its
     *   boot files and mounts its root from.
     * @returns {{image: {digest: string}, boot: object, tree: object, artifacts: object, machineId: string}}
     * @memberof UnderpostBaremetal
     */
    buildNfsRoot({ spec, releaseId, server }) {
      const { nodeId } = spec.identity;
      const { architecture } = spec.hardware;
      const paths = nfsRootPathsOf({ exportRoot: nfsExportRoot(), nodeId, releaseId });
      if (fs.existsSync(paths.release)) throw new Error(`[baremetal] release ${releaseId} of ${nodeId} exists`);
      const reason = NFS_ROOT_PRIVILEGE;
      makeHostDirectory(paths.releases, { reason });
      makeHostDirectory(paths.metadata, { reason });
      // The machine id of a node is made once and outlives its releases.
      const machineIdFile = path.join(paths.metadata, 'machine-id');
      if (!fs.existsSync(machineIdFile))
        writeHostFile({ target: machineIdFile, content: `${crypto.randomBytes(16).toString('hex')}\n` });
      const machineId = fs.readFileSync(machineIdFile, 'utf8').trim();
      // An interrupted build leaves its staging tree: no release is published from it.
      const staging = path.join(paths.releases, `.staging-${releaseId}`);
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
      const { label, fsType, mountPoint, minBytes, paths: statePaths } = STATE_VOLUME;
      writeHostFile({
        target: `${staging}/etc/underpost/state.json`,
        content: `${JSON.stringify({ device: spec.rootfs.stateDevice, nodeId, label, fsType, mountPoint, minBytes, paths: statePaths }, null, 2)}\n`,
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
        server,
        exportPath: paths.release,
        interfaceName: spec.rootfs.interface,
        hostname: spec.identity.hostname,
        network: spec.network,
      });
      writeHostFile({
        target: `${staging}/boot/${BOOT_ARTIFACTS.grub}`,
        content: nodeGrubConfigOf({ server, nodeId, menuentry: spec.rootfs.menuentry, cmdline }),
      });
      // The chroot resolves names with the resolver of the host; the release keeps no resolver file.
      installHostFile({ source: '/etc/resolv.conf', target: `${staging}/etc/resolv.conf` });

      for (const [kind, source] of CHROOT_MOUNTS)
        asRoot(
          `mountpoint -q ${shellArgumentFactory(`${staging}${source}`)} || mount ${kind} ${source} ${shellArgumentFactory(`${staging}${source}`)}`,
        );
      try {
        Underpost.baremetal.crossArchRunner({
          root: staging,
          architecture,
          steps: [
            `set -euo pipefail`,
            `find /etc/yum.repos.d -name '*.repo' ! -name underpost-rocky.repo -delete`,
            `dnf -y upgrade`,
            `dnf -y install --allowerasing ${rockyNfsRootPackages().join(' ')}`,
            `/usr/local/libexec/underpost/system`,
            `systemctl enable underpost-state.service`,
            `systemctl mask sshd-keygen@rsa.service sshd-keygen@ecdsa.service sshd-keygen@ed25519.service`,
            `passwd -l root`,
            `KVER=$(ls /lib/modules | sort -V | tail -n 1); [ -f "/lib/modules/$KVER/vmlinuz" ] || { echo 'the release holds no kernel' >&2; exit 1; }`,
            // GRUB boots a raw kernel image: a gzip kernel is decompressed.
            `if file -b "/lib/modules/$KVER/vmlinuz" | grep -q '^gzip'; then gunzip -c "/lib/modules/$KVER/vmlinuz" > /boot/${BOOT_ARTIFACTS.kernel}; else cp "/lib/modules/$KVER/vmlinuz" /boot/${BOOT_ARTIFACTS.kernel}; fi`,
            `dracut --force --no-hostonly --add 'nfs network base' --add-drivers 'nfs sunrpc' /boot/${BOOT_ARTIFACTS.initrd} "$KVER"`,
            `printf '%s\\n' "$KVER" > /boot/underpost-kernel-version`,
            `dnf clean all`,
            `rm -f /etc/ssh/ssh_host_*`,
          ],
        });
      } finally {
        for (const [, source] of [...CHROOT_MOUNTS].reverse())
          asRoot(
            `! mountpoint -q ${shellArgumentFactory(`${staging}${source}`)} || umount -R ${shellArgumentFactory(`${staging}${source}`)}`,
          );
      }
      removeHostPath(`${staging}/etc/resolv.conf`, { reason, within: staging });
      writeHostFile({ target: `${staging}/etc/machine-id`, content: `${machineId}\n`, mode: '0444' });

      const boot = {
        ...bootDigestsOf(`${staging}/boot`),
        kernelVersion: fs.readFileSync(`${staging}/boot/underpost-kernel-version`, 'utf8').trim(),
      };
      const tree = treeDigestOf(staging);
      moveHostPath(staging, paths.release, { reason });
      const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
      return {
        image: { digest: pinned },
        boot,
        tree,
        artifacts: Object.fromEntries(Object.entries(artifacts).map(([name, text]) => [name, sha256(text)])),
        machineId,
      };
    },

    /**
     * @method storeRootfsManifest
     * @description Places the signed manifest of a release beside it, as root.
     * @param {{nodeId: string, releaseId: string, file: string}} params - `file`: the manifest; its signature is
     *   `<file>.sig`.
     * @memberof UnderpostBaremetal
     * @returns {string} The manifest beside the release.
     */
    storeRootfsManifest({ nodeId, releaseId, file }) {
      const { manifest } = nfsRootPathsOf({ exportRoot: nfsExportRoot(), nodeId, releaseId });
      installHostFile({ source: file, target: manifest });
      installHostFile({ source: `${file}.sig`, target: `${manifest}.sig` });
      return manifest;
    },

    /**
     * @method observeNfsRoot
     * @description The tree and boot digests of the release of a manifest, read again from disk.
     * @param {object} manifest
     * @memberof UnderpostBaremetal
     * @returns {{tree: object, boot: object}}
     */
    observeNfsRoot(manifest) {
      const { release } = nfsRootPathsOf({
        exportRoot: nfsExportRoot(),
        nodeId: manifest.nodeId,
        releaseId: manifest.releaseId,
      });
      if (!fs.existsSync(release)) return { tree: null, boot: null };
      return { tree: treeDigestOf(release), boot: bootDigestsOf(`${release}/boot`) };
    },

    /**
     * @method nfsConnections
     * @description The established NFS connections from one address to this host.
     * @param {string} address
     * @memberof UnderpostBaremetal
     * @returns {string[]} The peer of each connection.
     */
    nfsConnections(address) {
      const listed = runCommandSync(
        'ss',
        ['-Htn', 'state', 'established', 'sport', '=', ':2049', 'and', 'dst', address],
        {
          silentOnError: true,
          disableLog: true,
        },
      );
      return `${listed.stdout ?? ''}`
        .split('\n')
        .map((line) => line.trim().split(/\s+/).at(-1))
        .filter(Boolean);
    },

    /**
     * @method publishNfsRoot
     * @description Serves the release of a plan to its node, as its provisioning controller: the commissioning files
     * of the plan in the release, its boot files in the TFTP directory of the node, the pinned firmware, the GRUB
     * dispatcher of the TFTP root, the export of the release to the management address of the node, the firewall
     * rules of that address and the active manifest. It waits while the node holds an NFS root, or while an export
     * gives the NFS export root to more than one address.
     * @param {{directory: string, plan: object, digest: string, manifest: object, token: string}} params -
     *   `token`: the session token of the plan.
     * @memberof UnderpostBaremetal
     * @returns {{evidence?: object, waiting?: string}}
     */
    publishNfsRoot({ directory, plan, digest, manifest, token }) {
      const { nodeId, spec } = plan;
      const { address } = plan.network;
      const exportRoot = nfsExportRoot();
      const tftpRoot = `${process.env.TFTP_ROOT ?? ''}`;
      if (!path.isAbsolute(tftpRoot)) throw new Error(`TFTP_ROOT must name an absolute directory, not '${tftpRoot}'`);
      const paths = nfsRootPathsOf({ exportRoot, nodeId, releaseId: manifest.releaseId });
      if (!fs.existsSync(paths.manifest) || fs.readFileSync(paths.manifest, 'utf8') !== canonicalJson(manifest))
        throw new Error(`[baremetal] ${paths.manifest} is not the signed manifest of the plan`);
      const reserved = verifyManagementAddress({
        maas: (command) => Underpost.baremetal.maasCliExec(command),
        nodeId,
        network: readDeploymentConfig().network,
        macAddress: spec.network.macAddress,
        address,
        firmwareBoot: true,
      });
      if (reserved.problems.length)
        throw new Error(`[baremetal] ${nodeId} gets no export of ${address}: ${reserved.problems.join('; ')}`);
      const connections = Underpost.baremetal.nfsConnections(address);
      if (connections.length)
        return { waiting: `${address} holds an NFS root now: power off ${nodeId}, then run --commission again` };
      const loaders = MAAS_UEFI_LOADERS.files[spec.hardware.architecture].filter(
        (file) => !fs.existsSync(path.join(MAAS_UEFI_LOADERS.directory, spec.hardware.architecture, file)),
      );
      if (loaders.length)
        return {
          waiting: `MAAS serves no ${loaders.join(', ')}: sync the ${spec.hardware.architecture} UEFI boot loaders in MAAS`,
        };
      const ownExports = exportsFileOf(nodeId);
      const exportFiles = [
        '/etc/exports',
        ...(fs.existsSync('/etc/exports.d')
          ? fs.readdirSync('/etc/exports.d').map((name) => `/etc/exports.d/${name}`)
          : []),
      ].filter((file) => file !== ownExports && fs.existsSync(file));
      const shared = exportFiles.flatMap((file) =>
        sharedExportsOf(fs.readFileSync(file, 'utf8'), exportRoot).map((line) => `${file}: ${line}`),
      );
      if (shared.length)
        return {
          waiting: `remove the shared exports of ${exportRoot}, then run --commission again: ${shared.join('; ')}`,
        };

      // The commissioning files of the plan: the node reads them at its first boot, then removes the token.
      const state = `${paths.release}/etc/underpost/commissioning`;
      writeHostFile({ target: `${state}/plan.json`, content: fs.readFileSync(path.join(directory, PLAN_FILES.plan)) });
      writeHostFile({ target: `${state}/plan.digest`, content: `${digest}\n` });
      writeHostFile({ target: `${state}/boot_token`, content: `${token}\n`, mode: '0600' });
      const keyLine = runCommandSync(
        'bash',
        [
          '-c',
          'source "$1" && commissioning_key_line "$2"',
          'key-line',
          path.join(scriptsRoot(), 'rocky-commission-lib.sh'),
          path.join(directory, PLAN_FILES.plan),
        ],
        { silentOnError: true, disableLog: true },
      );
      if (keyLine.code !== 0 || !`${keyLine.stdout}`.trim())
        throw new Error('[baremetal] the plan gives no commissioning key line');
      writeHostFile({
        target: `${paths.release}/root/.ssh/authorized_keys`,
        content: `${keyLine.stdout}`,
        mode: '0600',
      });

      // One TFTP service: the MAAS one. Each node boots from its own directory.
      const nodeDirectory = path.join(tftpRoot, TFTP_NODES_DIRECTORY, nodeId);
      const served = { kernel: BOOT_ARTIFACTS.kernel, initrd: BOOT_ARTIFACTS.initrd, grub: 'grub.cfg' };
      for (const name of Object.keys(served))
        installHostFile({
          source: `${paths.release}/boot/${BOOT_ARTIFACTS[name]}`,
          target: path.join(nodeDirectory, served[name]),
        });
      const copied = bootDigestsOf(nodeDirectory, served);
      const differ = Object.keys(served).filter((name) => copied[name] !== manifest.boot[name]);
      if (differ.length)
        throw new Error(`[baremetal] the TFTP copy of ${differ.join(', ')} is not the file of the manifest`);
      writeHostFile({
        target: path.join(nodeDirectory, 'macs'),
        content: `${spec.hardware.macAddresses.join('\n')}\n`,
      });
      const nodes = fs
        .readdirSync(path.join(tftpRoot, TFTP_NODES_DIRECTORY))
        .filter((name) => fs.existsSync(path.join(tftpRoot, TFTP_NODES_DIRECTORY, name, 'macs')))
        .map((name) => ({
          nodeId: name,
          macAddresses: fs
            .readFileSync(path.join(tftpRoot, TFTP_NODES_DIRECTORY, name, 'macs'), 'utf8')
            .split('\n')
            .filter(Boolean),
        }));
      writeHostFile({ target: path.join(tftpRoot, 'grub', 'grub.cfg'), content: grubDispatcherOf(nodes) });
      const { firmware, tftpPrefix } = spec.rootfs;
      if (firmware) {
        const archive = fetchPinned({
          ...firmware,
          cacheDir: path.join(commissioningRoot(), 'firmware'),
          extension: 'zip',
        });
        const target = path.join(tftpRoot, tftpPrefix);
        makeHostDirectory(target, { reason: NFS_ROOT_PRIVILEGE });
        asRoot(`unzip -q -o ${shellArgumentFactory(archive)} -d ${shellArgumentFactory(target)}`);
        fs.writeFileSync(
          path.join(
            commissioningPathsOf({ root: commissioningRoot(), nodeId, planId: plan.planId }).base,
            'eeprom-boot.conf',
          ),
          eepromBootConfOf({ server: plan.controller.address, tftpPrefix }),
        );
      }

      // The export of the release to the one management address of the node, and the ports of that address only.
      const configured = writeHostFile({ target: NFS_SERVER_DROP_IN.file, content: NFS_SERVER_DROP_IN.content });
      asRoot('systemctl enable --now rpcbind nfs-server');
      if (configured) asRoot('systemctl restart nfs-server');
      const firewall =
        runCommandSync('systemctl', ['is-active', '--quiet', 'firewalld'], { silentOnError: true }).code === 0;
      const rules = firewall ? nfsFirewallRulesOf(address) : [];
      for (const rule of rules)
        for (const scope of ['--permanent ', ''])
          asRoot(
            `firewall-cmd ${scope}--query-rich-rule=${shellArgumentFactory(rule)} || ` +
              `firewall-cmd ${scope}--add-rich-rule=${shellArgumentFactory(rule)}`,
          );
      const exportLine = exportLineOf({ path: paths.release, address });
      writeHostFile({ target: ownExports, content: exportLine });
      asRoot('exportfs -ra');
      installHostFile({ source: paths.manifest, target: paths.active });
      installHostFile({ source: `${paths.manifest}.sig`, target: `${paths.active}.sig` });
      return {
        evidence: {
          releaseId: manifest.releaseId,
          tftp: nodeDirectory,
          boot: copied,
          firmware: firmware?.sha256 ?? '',
          export: exportLine.trim(),
          firewall: firewall ? rules : 'firewalld is not active',
          plan: digest,
        },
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
     * @returns {{deployment: object, nodes: object[], entries: object[], inventory: object[], plan: object,
     *   maas: object, resultsOf: Function}} `resultsOf`: the result of every node document ({@link fleetResultsOf}).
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
      const live = new Set(nodes.filter(nodeInService).map(({ nodeName }) => nodeName));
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
      const inventory = planned(
        'onboard',
        addressed.filter(({ nodeId }) => live.has(nodeId)),
      );
      // The normalizer only reports a node in commissioning: --maas-reconcile applies its plan.
      const commissioning = planned(
        'commission',
        addressed.filter(({ nodeId }) => !live.has(nodeId)),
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
      return { deployment, nodes, entries, inventory, plan, maas, resultsOf };
    },

    /**
     * @method normalizeNetwork
     * @description `--network-normalize`: prints the plan of {@link fleetNetworkPlan}. With `apply`, on the MAAS
     * controller, it reads the state again, runs each change that no blocker stops, onboards each live node it
     * inventoried ({@link onboardNode}) and plans again to report the convergence. It changes no host, router or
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
                provisioning: before.nodes.find(({ nodeName }) => nodeName === plan.nodeId).provisioning,
              }),
            );
      const after = Underpost.baremetal.fleetNetworkPlan(options);
      const shown = report(after, { results, onboarded, converged: !failed.size && convergedOf(after.plan) });
      console.log(JSON.stringify(shown, null, 2));
      return shown;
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
     * @param {{nodeId: string, macAddress: string, systemId: string, address: string, provisioning?: object}} params
     *   - `provisioning`: the section a document without one gets.
     * @returns {object} The node identity.
     * @memberof UnderpostBaremetal
     */
    recordInventory({ nodeId, macAddress, systemId, address, provisioning }) {
      const node = readNodeConfig(nodeId);
      const section = node.provisioning ?? provisioning;
      const { machine } = section;
      const macAddresses = machine.macAddresses.length ? machine.macAddresses : [macAddress];
      if (macAddresses[0] !== macAddress)
        throw new Error(`[baremetal] ${nodeId} has the MAC ${macAddresses[0]}, not ${macAddress}`);
      return writeNodeIdentity({
        ...node,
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
     * @param {{plan: object, deployment: object, provisioning: object}} params - `plan`: an {@link inventoryPlanOf}
     *   plan; `provisioning`: the section of the node.
     * @returns {{nodeId: string, state: string, record?: string, problems?: string[]}}
     * @memberof UnderpostBaremetal
     */
    onboardNode({ plan, deployment, provisioning }) {
      const { nodeId, macAddress, address } = plan;
      const held = Underpost.baremetal.inventoryState({ macAddress, address });
      if (held.problems.length) return { nodeId, state: 'not-onboarded', problems: held.problems };
      const node = Underpost.baremetal.recordInventory({
        nodeId,
        macAddress,
        systemId: held.machine.systemId,
        address,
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
     * With `apply`, on the MAAS controller, it runs the plan and records the MAC, the system id and the address in the
     * node document.
     * @param {string} nodeId
     * @param {{apply?: boolean, provisioningMac?: string, managementIp?: string, baremetalConfig?: string}} options
     * @returns {Promise<object>} The plan, with what MAAS holds after an apply.
     * @memberof UnderpostBaremetal
     */
    async reconcileNode(nodeId, options = {}) {
      const profiles = readWorkflowProfiles();
      const deployment = readDeploymentConfig({
        ...(options.baremetalConfig ? { file: options.baremetalConfig } : {}),
        profiles,
      });
      if (options.apply) Underpost.baremetal.assertMaasController(deployment);
      const nodes = readNodeConfigs();
      const entries = fleetInventoryOf({ nodes, topology: readTopology(), deployment });
      const entry = entries.find((candidate) => candidate.nodeId === nodeId);
      if (!entry)
        throw new Error(
          nodes.some(({ nodeName }) => nodeName === nodeId)
            ? `[baremetal] ${nodeId} is no node of the management network: its node document needs a provisioning ` +
                'section (wireguard --peer-add --build-conf --provisioning-workflow)'
            : `[baremetal] engine-private/deploy/nodes holds no document of ${nodeId}: write it with wireguard ` +
                '--peer-add --build-conf --provisioning-workflow, with no --dry-run',
        );
      const fleet = entries.map(({ nodeId: id, address, macAddresses }) => ({ nodeId: id, address, macAddresses }));
      let facts = Underpost.baremetal.maasNetworkFacts(deployment.network.subnet);
      if (!facts.ready)
        throw new Error(`[baremetal] MAAS answers no API (${facts.error}): run --control-server-install`);
      let requestedMac = `${options.provisioningMac ?? ''}`.trim().toLowerCase();
      let macSource = '';
      if (!entry.macAddresses.length && !requestedMac && !entry.address) {
        logger.info(
          `[baremetal] ${nodeId} has no MAC: power it on with a network boot, so MAAS observes its MAC (Ctrl-C stops)`,
        );
        const found = await Underpost.baremetal.awaitNewDiscoveries({
          fleetMacs: fleet.flatMap((f) => f.macAddresses),
        });
        if (found.length !== 1)
          return {
            nodeId,
            problems: [
              found.length
                ? `MAAS observed ${found.length} new MACs: give --provisioning-mac with the MAC of ${nodeId}`
                : `MAAS observed no new MAC: the machine sent no traffic on ${deployment.network.subnet}`,
            ],
            discoveries: found,
          };
        requestedMac = found[0].macAddress;
        macSource = 'maas-new-discovery';
        facts = Underpost.baremetal.maasNetworkFacts(deployment.network.subnet);
      }
      const plan = inventoryPlanOf({
        entry,
        mode: nodeInService(nodes.find(({ nodeName }) => nodeName === nodeId)) ? 'onboard' : 'commission',
        facts,
        machines: facts.machines,
        deployment,
        profiles,
        fleet,
        requestedMac,
        requestedAddress: `${options.managementIp ?? ''}`.trim(),
      });
      if (macSource && plan.macSource) plan.macSource = macSource;
      if (!options.apply || plan.problems.length) return plan;
      for (const command of plan.commands) Underpost.baremetal.maasCliExec(command);
      const held = Underpost.baremetal.inventoryState({ macAddress: plan.macAddress, address: plan.address });
      if (held.problems.length) throw new Error(`[baremetal] ${held.problems.join('; ')}`);
      Underpost.baremetal.recordInventory({
        nodeId,
        macAddress: plan.macAddress,
        systemId: held.machine.systemId,
        address: plan.address,
      });
      return { ...plan, machine: held.machine, reservation: held.reservation, applied: plan.commands };
    },

    /**
     * @method showConfig
     * @description `--config-show`: the resolved configuration of a node with the source of each value and the
     * digests of its profile, deployment and node document. With no node, the problems of every node document with
     * a provisioning section.
     * @param {string} [nodeId]
     * @param {{baremetalConfig?: string}} [options]
     * @returns {object}
     * @memberof UnderpostBaremetal
     */
    showConfig(nodeId, options = {}) {
      if (nodeId) {
        const { resolved } = resolvedNodeOf(nodeId, options);
        const shown = { nodeId, ...resolved };
        console.log(JSON.stringify(shown, null, 2));
        return shown;
      }
      const profiles = readWorkflowProfiles();
      const deployment = readDeploymentConfig({
        ...(options.baremetalConfig ? { file: options.baremetalConfig } : {}),
        profiles,
      });
      const nodes = readNodeConfigs().filter(({ provisioning }) => provisioning);
      const fleet = nodes.map(({ nodeName, provisioning }) => ({ nodeId: nodeName, provisioning }));
      const shown = nodes.map(({ nodeName, provisioning }) => ({
        nodeId: nodeName,
        workflow: provisioning.workflow ?? '',
        workflowStatus: provisioning.workflowStatus ?? '',
        problems: nodeProvisioningProblems({ nodeId: nodeName, provisioning, deployment, profiles, fleet }),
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
            logger.warn(
              `[baremetal] the machine is at ${ip}, not at ${address}: it did not boot the medium of the plan`,
              {
                next: 'turn Secure Boot off in the firmware and boot the USB device; this session waits',
              },
            );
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
     * @description Executes a MAAS CLI command and returns the parsed JSON output.
     * This method abstracts the execution of MAAS CLI commands, ensuring that the output is captured and parsed correctly.
     * @param {string} cmd - The MAAS CLI command to execute (e.g., 'machines read').
     * @returns {object|null} The parsed JSON output from the MAAS CLI command, or null if there is no output.
     * @memberof UnderpostBaremetal
     */
    maasCliExec(cmd) {
      const output = shellExec(`maas ${process.env.MAAS_ADMIN_USERNAME} ${cmd}`, {
        stdout: true,
        silent: true,
        privileged: MAAS_PRIVILEGE,
      }).trim();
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
     * @description Registers the QEMU user-static handlers of binfmt_misc, so a chroot of the other architecture
     * runs its binaries.
     * @memberof UnderpostBaremetal
     * @returns {void}
     */
    mountBinfmtMisc() {
      installHostTool('nfs-root-build', { arch: Underpost.baremetal.getHostArch().alias });
      const reason = 'mounts the binfmt_misc file system of the host';
      shellExec('modprobe binfmt_misc', { privileged: reason });
      if (!fs.existsSync('/proc/sys/fs/binfmt_misc/register'))
        shellExec('mount -t binfmt_misc binfmt_misc /proc/sys/fs/binfmt_misc', { privileged: reason });
      // `-p yes` loads each interpreter at registration: the chroot needs no QEMU binary.
      rootfulPodman('run --rm --privileged docker.io/multiarch/qemu-user-static:latest --reset -p yes');
    },

    /**
     * @method crossArchRunner
     * @description Runs shell commands as root in the chroot of a release. A release of the other architecture runs
     * through the QEMU handlers of binfmt_misc, which load their interpreter at registration.
     * @param {object} params
     * @param {string} params.root - The tree of the release on the host.
     * @param {'arm64'|'amd64'} params.architecture - The architecture of the release.
     * @param {string[]} params.steps - The shell commands.
     * @memberof UnderpostBaremetal
     * @returns {void}
     */
    crossArchRunner({ root, architecture, steps }) {
      if (architecture !== Underpost.baremetal.getHostArch().alias) Underpost.baremetal.mountBinfmtMisc();
      shellExec(
        `chroot ${shellArgumentFactory(root)} /bin/bash <<'EOF'
${Underpost.baremetal.stepsRender(steps)}
EOF`,
        { privileged: 'runs provisioning steps in the chroot of the NFS root' },
      );
    },

    /**
     * @method stepsRender
     * @description Renders shell commands as one script that logs the time and the number of each step before it.
     * @param {string[]} [steps=[]]
     * @memberof UnderpostBaremetal
     * @returns {string}
     */
    stepsRender(steps = []) {
      return steps
        .map((step, i, a) => `echo "$(date) | ${i + 1}/${a.length} - ${step.split('\n')[0]}"\n${step}`)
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
