/**
 * The shell commands that provision a Rocky Linux node: its baseline, time, keyboard, network, SSH and firewall.
 * Each command works in a chroot and on a running host.
 * @module packages/underpost-cli/src/cli/system.js
 * @namespace UnderpostSystemProvisionig
 */

import { selinuxEnforcingCommandsFactory, shellArgumentFactory } from '../server/security/selinux.js';
import { NODEJS_STREAM, rockyPackages } from '../server/provisioning/rocky-baseline.js';
import {
  ROOT_LOGIN_DROP_IN,
  ROOT_LOGIN_POLICY,
  accountCommandOf,
  sudoRuleOf,
  sudoersPath,
} from '../server/auth/ssh-access.js';

/** The public NTP servers after the preferred servers of a node. */
const NTP_POOL = Object.freeze(['0.pool.ntp.org', '1.pool.ntp.org', '2.pool.ntp.org', '3.pool.ntp.org']);

const IANA_TIMEZONE = /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+){0,2}$/;
const KEYBOARD_LAYOUT = /^[a-z]{2,8}(-[a-z0-9]{1,16})?$/;

/** A host name or an IPv4 address, as one configuration word. */
const hostOf = (value) => {
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/.test(`${value}`)) throw new TypeError(`Invalid host '${value}'`);
  return `${value}`;
};

/**
 * The SSH baseline of every node: key-only logins, no forwarding. It sets no `PermitRootLogin`.
 * @param {{port?: number}} [params]
 * @returns {string[]} The lines of the drop-in.
 */
/** The sshd drop-in of the SSH baseline: it sorts before the drop-ins of the distribution, so its values win. */
const SSHD_BASELINE_DROP_IN = '/etc/ssh/sshd_config.d/10-underpost-baseline.conf';

const sshdBaselineFactory = ({ port = 22 } = {}) => {
  const sshPort = Number(port);
  if (!Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) throw new TypeError(`Invalid SSH port '${port}'`);
  return [
    `Port ${sshPort}`,
    'PubkeyAuthentication yes',
    'PasswordAuthentication no',
    'KbdInteractiveAuthentication no',
    'PermitEmptyPasswords no',
    'X11Forwarding no',
    'AllowAgentForwarding no',
    'AllowTcpForwarding no',
    'PermitTunnel no',
  ];
};

/**
 * @class UnderpostSystemProvisionig
 * @description The system provider of Underpost: the provisioning commands of a Rocky Linux node.
 * @memberof UnderpostSystemProvisionig
 */
class UnderpostSystemProvisionig {
  static API = {
    /**
     * @property {object} factory
     * @description The provisioning commands of each distribution: Rocky Linux only.
     * @memberof UnderpostSystemProvisionig
     */
    factory: {
      /**
       * @property {object} rocky
       * @description Provisioning steps for Rocky Linux-based systems.
       * @memberof UnderpostSystemProvisionig
       */
      rocky: {
        /**
         * @method timezone
         * @description The timezone and the chrony configuration. Each command works in a chroot and on a running
         * host.
         * @param {object} params
         * @param {string} params.timezone - IANA timezone, e.g. 'America/Santiago'.
         * @param {string} [params.chronyConfPath='/etc/chrony.conf']
         * @param {string[]} [params.ntpServers=[]] - Preferred servers before the public pool.
         * @memberof UnderpostSystemProvisionig
         * @returns {string[]}
         */
        timezone: ({ timezone, chronyConfPath = '/etc/chrony.conf', ntpServers = [] }) => {
          if (!IANA_TIMEZONE.test(`${timezone}`)) throw new TypeError(`Invalid timezone '${timezone}'`);
          const lines = [
            '# Written by the Underpost system provider.',
            ...ntpServers.map((server) => `server ${hostOf(server)} iburst prefer`),
            ...NTP_POOL.map((server) => `server ${server} iburst`),
            'driftfile /var/lib/chrony/drift',
            'makestep 1.0 3',
            'rtcsync',
            'logdir /var/log/chrony',
          ];
          return [
            `ln -sf ${shellArgumentFactory(`/usr/share/zoneinfo/${timezone}`)} /etc/localtime`,
            `printf '%s\\n' ${shellArgumentFactory(timezone)} > /etc/timezone`,
            `printf '%s\\n' ${lines.map(shellArgumentFactory).join(' ')} > ${shellArgumentFactory(chronyConfPath)}`,
            `systemctl enable chronyd`,
            `if [ "$UNDERPOST_LIVE" = 1 ]; then timedatectl set-timezone ${shellArgumentFactory(timezone)} && systemctl restart chronyd; fi`,
          ];
        },
        /**
         * @method keyboard
         * @description The console and X11 keyboard layout and the system locale. Each command works in a chroot
         * and on a running host.
         * @param {string} [keyCode='us'] - The keyboard layout code (e.g. 'us', 'es').
         * @memberof UnderpostSystemProvisionig
         * @returns {string[]}
         */
        keyboard: (keyCode = 'us') => {
          if (!KEYBOARD_LAYOUT.test(`${keyCode}`)) throw new TypeError(`Invalid keyboard layout '${keyCode}'`);
          const x11 = [
            'Section "InputClass"',
            '    Identifier "system-keyboard"',
            '    MatchIsKeyboard "on"',
            `    Option "XkbLayout" "${keyCode}"`,
            'EndSection',
          ];
          return [
            `printf '%s\\n' 'KEYMAP=${keyCode}' 'FONT=latarcyrheb-sun16' > /etc/vconsole.conf`,
            `printf '%s\\n' 'LANG=en_US.UTF-8' > /etc/locale.conf`,
            `mkdir -p /etc/X11/xorg.conf.d`,
            `printf '%s\\n' ${x11.map(shellArgumentFactory).join(' ')} > /etc/X11/xorg.conf.d/00-keyboard.conf`,
            `if [ "$UNDERPOST_LIVE" = 1 ]; then localectl set-keymap ${keyCode} && localectl set-x11-keymap ${keyCode}; fi`,
          ];
        },
        /**
         * @method nodejs
         * @description The Node.js stream of the CLI from the Rocky AppStream module, which the Rocky release key
         * signs, then a check of its major version.
         * @memberof UnderpostSystemProvisionig
         * @returns {string[]}
         */
        nodejs: () => [
          `rpm -q nodejs >/dev/null 2>&1 || { dnf -y module reset nodejs && dnf -y module enable nodejs:${NODEJS_STREAM} && dnf -y install nodejs npm; }`,
          `node --version | grep -q '^v${NODEJS_STREAM}\\.' || { echo "node is not v${NODEJS_STREAM}" >&2; exit 1; }`,
        ],
        /**
         * @method network
         * @description The NetworkManager profile of the management interface, bound to its MAC address, with the
         * MAAS-reserved address, the LAN gateway and the DNS servers of the management network as static values: the
         * node needs no DHCP of the provisioning controller to keep its address.
         * @param {{macAddress: string, address: string, prefix: number, gateway: string, dnsServers: string[]}} network
         * @memberof UnderpostSystemProvisionig
         * @returns {string[]}
         */
        network: ({ macAddress, address, prefix, gateway, dnsServers }) => {
          const profile = [
            '[connection]',
            'id=underpost',
            'type=ethernet',
            'autoconnect=true',
            'autoconnect-priority=999',
            '[ethernet]',
            `mac-address=${macAddress}`,
            '[ipv4]',
            'method=manual',
            `address1=${address}/${prefix},${gateway}`,
            `dns=${dnsServers.join(';')};`,
            '[ipv6]',
            'method=ignore',
          ];
          const file = '/etc/NetworkManager/system-connections/underpost.nmconnection';
          return [
            `install -d -m 0755 /etc/NetworkManager/system-connections`,
            `printf '%s\\n' ${profile.map(shellArgumentFactory).join(' ')} > ${file}`,
            `chmod 0600 ${file}`,
          ];
        },
        /**
         * @method sshd
         * @description The SSH baseline of every node, as one drop-in that the `Include` of `sshd_config` reads. It
         * sets no `PermitRootLogin`: `rootPolicy` writes the root login drop-in that `auth reconcile` keeps.
         * @param {{port?: number, rootPolicy?: boolean}} [params]
         * @memberof UnderpostSystemProvisionig
         * @returns {string[]}
         */
        sshd: ({ port = 22, rootPolicy = false } = {}) => {
          const drop = SSHD_BASELINE_DROP_IN;
          return [
            `install -d -m 0755 /etc/ssh/sshd_config.d`,
            ...(rootPolicy
              ? [
                  `printf '%s' ${shellArgumentFactory(ROOT_LOGIN_POLICY)} > ${ROOT_LOGIN_DROP_IN}`,
                  `chmod 0600 ${ROOT_LOGIN_DROP_IN}`,
                ]
              : []),
            `grep -qE '^[[:space:]]*Include[[:space:]]+/etc/ssh/sshd_config\\.d/\\*\\.conf' /etc/ssh/sshd_config || { echo 'sshd_config reads no sshd_config.d drop-in' >&2; exit 1; }`,
            `printf '%s\\n' ${sshdBaselineFactory({ port }).map(shellArgumentFactory).join(' ')} > ${drop}`,
            `chmod 0600 ${drop}`,
            ...(Number(port) === 22
              ? []
              : [
                  `semanage port -a -t ssh_port_t -p tcp ${Number(port)} 2>/dev/null || semanage port -m -t ssh_port_t -p tcp ${Number(port)}`,
                ]),
            `ssh-keygen -A`,
            `sshd -t`,
            `systemctl enable sshd`,
          ];
        },
        /**
         * @method accounts
         * @description The Unix account of each binding of the node beside root, with the sudoers file that `auth
         * reconcile` keeps. An account gets no password and no login key here. A person gets a shell, a service a
         * system account.
         * @param {Array<{principalId: string, unixUsername: string, privilege: string}>} bindings
         * @memberof UnderpostSystemProvisionig
         * @returns {string[]}
         */
        accounts: (bindings) =>
          bindings
            .filter(({ unixUsername }) => unixUsername !== 'root')
            .flatMap(({ principalId, unixUsername, privilege }) => {
              const user = shellArgumentFactory(unixUsername);
              const rule = sudoRuleOf(unixUsername, privilege);
              const file = shellArgumentFactory(sudoersPath(unixUsername));
              return [
                `id -u ${user} >/dev/null 2>&1 || ${accountCommandOf({ principalId, user: unixUsername })}`,
                ...(rule
                  ? [
                      `printf '%s\\n' ${shellArgumentFactory(rule)} > ${file}`,
                      `chmod 0440 ${file}`,
                      `visudo -cf ${file} >/dev/null`,
                    ]
                  : []),
              ];
            }),
        /**
         * @method firewall
         * @description firewalld on, with SSH open in its default zone. It never disables the firewall.
         * @param {{port?: number}} [params]
         * @memberof UnderpostSystemProvisionig
         * @returns {string[]}
         */
        firewall: ({ port = 22 } = {}) => [
          `systemctl unmask firewalld`,
          `systemctl enable firewalld`,
          `firewall-offline-cmd --add-service=ssh`,
          ...(Number(port) === 22 ? [] : [`firewall-offline-cmd --add-port=${Number(port)}/tcp`]),
          `if [ "$UNDERPOST_LIVE" = 1 ]; then systemctl start firewalld && firewall-cmd --reload; fi`,
        ],
        /**
         * @method selinux
         * @description The SELinux mode of the spec. Enforcing: a chroot labels the target at its first boot, and a
         * running host switches at once. Disabled: an NFS root, whose NFSv3 files carry no labels.
         * @param {'enforcing'|'disabled'} [mode='enforcing']
         * @memberof UnderpostSystemProvisionig
         * @returns {string[]}
         */
        selinux: (mode = 'enforcing') =>
          mode === 'disabled'
            ? [`sed -i -E 's/^SELINUX=.*/SELINUX=disabled/' /etc/selinux/config`]
            : [
                `sed -i -E 's/^SELINUX=.*/SELINUX=enforcing/' /etc/selinux/config`,
                `if [ "$UNDERPOST_LIVE" = 1 ]; then ${selinuxEnforcingCommandsFactory().slice(1).join(' && ')}; else touch /.autorelabel; fi`,
              ],
        /**
         * @method packages
         * @description The packages of a node: the baseline the installer writes and the system provider checks.
         * @memberof UnderpostSystemProvisionig
         * @returns {{packages: string[], modules: string[]}}
         */
        packages: rockyPackages,
        /**
         * @method provisionScript
         * @description The one script of the Rocky baseline of a node, from the `system`, `network`, `ssh` and
         * `auth` sections of its provisioning spec. The installer runs it in the chroot of the target, the NFS root build
         * in the chroot of the release, and a running host runs the same script. It installs only the packages that
         * are missing. An NFS root keeps the interface its initramfs configured: a profile of its own would take
         * the root down.
         * @param {{hostname: string, system: object, network: object, ssh: {port: number},
         *   auth: {bindings: object[]}, nfsRoot?: boolean}} spec
         * @memberof UnderpostSystemProvisionig
         * @returns {string}
         */
        provisionScript: ({ hostname, system, network, ssh, auth, nfsRoot = false }) => {
          const rocky = UnderpostSystemProvisionig.API.factory.rocky;
          const { packages } = rocky.packages();
          const steps = [
            `mapfile -t missing < <(rpm -q ${packages.join(' ')} | awk '/is not installed/ { print $2 }')`,
            `[ "\${#missing[@]}" = 0 ] || dnf -y install "\${missing[@]}"`,
            ...rocky.nodejs(),
            `printf '%s\\n' ${shellArgumentFactory(hostname)} > /etc/hostname`,
            ...(nfsRoot ? [] : rocky.network(network)),
            ...rocky.timezone({ timezone: system.timezone, ntpServers: system.ntp }),
            ...rocky.keyboard(system.keyboard),
            ...rocky.selinux(system.selinux),
            ...rocky.accounts(auth.bindings),
            ...rocky.sshd({ port: ssh.port, rootPolicy: true }),
            ...rocky.firewall({ port: ssh.port }),
            `systemctl enable NetworkManager`,
          ];
          return [
            '#!/bin/bash',
            '# The Rocky baseline of one node, rendered by the Underpost system provider from its provisioning spec.',
            'set -euo pipefail',
            'if systemd-detect-virt --chroot >/dev/null 2>&1; then UNDERPOST_LIVE=0; else UNDERPOST_LIVE=1; fi',
            ...steps,
            '',
          ].join('\n');
        },
      },
    },
  };
}

export { SSHD_BASELINE_DROP_IN, sshdBaselineFactory };

export default UnderpostSystemProvisionig;
