/**
 * SSH module for managing SSH key generation and connection setup.
 * @module packages/underpost-cli/src/cli/ssh.js
 * @namespace UnderpostSSH
 */

import { chownHostPath, hostAccount, removeHostPath, runCommandSync, shellExec } from '../server/runtime/process.js';
import { loggerFactory, redactSensitiveText } from '@underpostnet/runtime/logging';
import { generateSecurePassword, waitForPort } from '../server/runtime/conf.js';
import {
  runSELinuxCommands,
  selinuxPackagesCommandFactory,
  selinuxRestoreconCommandFactory,
  selinuxSshContextCommandsFactory,
  selinuxSshPortCommandsFactory,
  shellArgumentFactory,
} from '../server/security/selinux.js';
import ContainerStorageService from '../server/security/container-storage.js';
import fs from 'fs-extra';
import {
  connectionFor,
  fleetNodes,
  hostKeyOptions,
  invocationOperations,
  knownHostsFiles,
  nodeConnection,
} from './auth.js';
import { principalTypeOf } from '../server/auth/policy.js';
import { sendRequest } from '../server/auth/request-client.js';
import { DIAGNOSTICS, EGRESS_STATES, probePath } from '../server/auth/executor-actions.js';
import { sudoersPath } from '../server/auth/ssh-access.js';
import { SSHD_BASELINE_DROP_IN, sshdBaselineFactory } from './system.js';
import Underpost from '../index.js';

const logger = loggerFactory(import.meta);

/** Restricts a private key to its owner, as ssh requires. A key of another user keeps its mode. */
const restrictKeyMode = (key) => {
  try {
    fs.chmodSync(key, 0o600);
  } catch {
    // The key belongs to another user, who keeps it as it is.
  }
};

/** The host-key options of `ssh` as shell words: an unknown or changed host key fails the connection. */
const hostKeyShellOptions = () => hostKeyOptions().map(shellArgumentFactory).join(' ');

/** The options of a key-only, non-interactive `ssh` session that checks the host key strictly. */
const sshSessionOptionsFactory = (key, port) => `-i ${key} -o BatchMode=yes ${hostKeyShellOptions()} -p ${port}`;

const shellExecRedacted = (command, options = {}) => {
  const silent = options.silent === true;
  try {
    const result = shellExec(command, { ...options, silent: true });
    if (!silent) {
      if (result.stdout) process.stdout.write(redactSensitiveText(result.stdout));
      if (result.stderr) process.stderr.write(redactSensitiveText(result.stderr));
    }
    return result.stdout;
  } catch (error) {
    error.stdout = redactSensitiveText(error.stdout || '');
    error.stderr = redactSensitiveText(error.stderr || '');
    error.message = redactSensitiveText(error.message || error);
    if (!silent) {
      if (error.stdout) process.stdout.write(error.stdout);
      if (error.stderr) process.stderr.write(error.stderr);
    }
    throw error;
  }
};

/**
 * A writer of request output to this terminal that redacts each whole line: a secret never splits across two writes.
 * @param {Array<'stdout'|'stderr'>} names - The streams it writes.
 * @returns {(name: 'stdout'|'stderr', text: string, end?: boolean) => void}
 */
const redactedWriter = (names) => {
  const pending = { stdout: '', stderr: '' };
  return (name, text, end = false) => {
    if (!names.includes(name)) return;
    pending[name] += text;
    const cut = end ? pending[name].length : pending[name].lastIndexOf('\n') + 1;
    if (cut > 0) process[name].write(redactSensitiveText(pending[name].slice(0, cut)));
    pending[name] = pending[name].slice(cut);
  };
};

/** SSH connections come from the account bindings of the policy (`auth.js`). */
const DEFAULT_SSH_PORT = 22;
/** Where a workload receives its connection key: a projected Secret volume. */
const SECRET_KEY_PATH = '/etc/underpost/secrets/ssh/id_rsa';

/**
 * The private key this process authenticates with: the caller's own path, else the projected Secret of a pod. On a
 * host the key is per target, so only the caller or the policy connection names it.
 * @param {string} [keyPath] - Explicit path, which always wins.
 * @returns {string} Path to the private key, or '' when none applies.
 * @memberof UnderpostSSH
 */
const sshKeyPathFactory = (keyPath = '') =>
  `${keyPath || ''}`.trim() || (fs.existsSync(SECRET_KEY_PATH) ? SECRET_KEY_PATH : '');

/** The key of a connection to a host; refused when no key applies. */
const connectionKeyOf = (keyPath, host) => {
  const key = sshKeyPathFactory(keyPath);
  if (!key)
    throw Object.assign(
      new Error(`[ssh] no key reaches ${host}: link the key of its account binding (auth link) or give the key path`),
      { expected: true },
    );
  return key;
};

/**
 * @method hostNameFactory
 * @description A host as a connection compares it: the bare address, so a value written with a prefix
 * (`10.0.0.2/32`) matches one without.
 * @param {string} host - Host or IP, with or without a CIDR suffix.
 * @returns {string} Normalized host.
 * @memberof UnderpostSSH
 */
const hostNameFactory = (host) => `${host || ''}`.trim().split('/')[0];

/**
 * The `ssh` arguments of an interactive login: one key, no SSH configuration file, no password and no other
 * identity, and the strict host-key options.
 * @param {{user: string, host: string, port: number, keyPath: string}} connection
 * @param {string[]} hostKeys - {@link hostKeyOptions}.
 * @returns {string[]}
 */
const sessionArgsOf = ({ user, host, port, keyPath }, hostKeys) => [
  '-t',
  '-F',
  'none',
  '-o',
  'IdentitiesOnly=yes',
  '-o',
  'PreferredAuthentications=publickey',
  '-o',
  'PasswordAuthentication=no',
  '-i',
  keyPath,
  '-p',
  `${port}`,
  ...hostKeys,
  `${user}@${host}`,
];

const sshRefusal = (message) => Object.assign(new Error(`[ssh] ${message}`), { expected: true });

/**
 * @class UnderpostSSH
 * @description Manages SSH key generation and connection setup.
 * @memberof UnderpostSSH
 */

/**
 * The main sshd configuration of `ssh --init-service`. It reads the drop-ins first: sshd keeps the first value of a
 * keyword, so the root policy (`00-underpost-root.conf`) and the baseline (`10-underpost-baseline.conf`) win.
 */
const SSHD_MAIN_CONFIG = `Include /etc/ssh/sshd_config.d/*.conf
HostKey /etc/ssh/ssh_host_ed25519_key
SyslogFacility AUTHPRIV
LogLevel VERBOSE
PermitRootLogin prohibit-password
StrictModes yes
MaxAuthTries 3
LoginGraceTime 60
UsePAM yes
ClientAliveInterval 300
ClientAliveCountMax 0
UseDNS no
Subsystem sftp /usr/libexec/openssh/sftp-server
`;

class UnderpostSSH {
  static API = {
    /**
     * The interactive login of a person to a fleet node, by its node id: the account binding of this user on that
     * node, the login key linked on this host and the pinned host key. It refuses a service binding, which runs the
     * executor only, and never takes a password or another key.
     * @method
     * @function session
     * @memberof UnderpostSSH
     * @param {{nodeId: string, user?: string, run?: Function, nodes?: object[], connect?: Function,
     *   hostKeys?: Function}} params - `hostKeys`: the strict host-key options ({@link hostKeyOptions}).
     * @returns {number} The exit status of `ssh`.
     */
    session: ({
      nodeId,
      user = '',
      run = runCommandSync,
      nodes = fleetNodes(),
      connect = nodeConnection,
      hostKeys = hostKeyOptions,
    } = {}) => {
      const target = nodes.find(({ nodeName }) => nodeName === nodeId);
      if (!target)
        throw sshRefusal(`no node document names ${nodeId}: the nodes are ${nodes.map((n) => n.nodeName).join(', ')}`);
      if (!target.host) throw sshRefusal(`node ${nodeId} has no management address in the WireGuard topology`);
      const connection = connect({ node: nodeId, user });
      if (!connection)
        throw sshRefusal(
          `no login key of yours reaches ${user ? `${user}@` : ''}${nodeId}: give your account on ${nodeId} a ` +
            'binding with auth users add, link its key with auth link, then let a fleet sync run auth reconcile',
        );
      if (principalTypeOf(connection.principalId) !== 'human')
        throw sshRefusal(
          `the binding of ${connection.user} on ${nodeId} is the service ${connection.principalId}: it runs the ` +
            'executor only. Log in with the account of a person (--user <account>)',
        );
      restrictKeyMode(connection.keyPath);
      logger.info(
        `[ssh] ${connection.user}@${nodeId} (${connection.host}:${connection.port}) with ${connection.credentialId}`,
      );
      const { code: status } = run('ssh', sessionArgsOf(connection, hostKeys()), {
        disableLog: true,
        silentOnError: true,
        terminal: true,
      });
      if (status === 255)
        logger.error(
          `[ssh] no session on ${nodeId} at ${connection.host}:${connection.port}: check the route to the node, the ` +
            'host key its document pins, and auth reconcile on the node',
        );
      return status;
    },

    /**
     * Resolves the connection this host uses to reach one host: the account binding and the linked key the policy
     * gives for the node at that address ({@link connectionFor}).
     * @method
     * @function resolveConnection
     * @memberof UnderpostSSH
     * @param {object} params
     * @param {string} params.host - Management address of the node.
     * @param {string} [params.user] - Restrict the lookup to this account.
     * @returns {Object|undefined} The connection `{ node, user, host, port, keyPath, principalId, credentialId }`, or
     *   undefined
     */
    resolveConnection: ({ host, user = '' } = {}) => {
      const target = hostNameFactory(host);
      return (target && connectionFor({ host: target, user })) || undefined;
    },

    /**
     * The management address and sshd port of the one fleet node with a role: the address its host key is pinned at.
     * @method
     * @function fleetTarget
     * @memberof UnderpostSSH
     * @param {string} role - The node role, such as `control`.
     * @returns {{node: string, host: string, port: number}} The target.
     * @throws {Error} When the node documents name no such node with an address, or several.
     */
    fleetTarget: (role) => {
      const nodes = fleetNodes().filter((entry) => entry.role === role && entry.host);
      if (nodes.length !== 1)
        throw Object.assign(
          new Error(
            `[ssh] the node documents name ${nodes.length || 'no'} ${role} node${nodes.length > 1 ? 's' : ''} with a ` +
              'management address: one is necessary',
          ),
          { expected: true },
        );
      const [{ nodeName, host, sshPort }] = nodes;
      return { node: nodeName, host, port: sshPort };
    },

    /**
     * Checks if a system user exists.
     * @method
     * @function checkUserExists
     * @memberof UnderpostSSH
     * @param {string} username - Username to check
     * @returns {boolean} True if user exists, false otherwise
     */
    checkUserExists: (username) => {
      const result = shellExec(`id -u ${shellArgumentFactory(username)} 2>/dev/null || echo "not_found"`, {
        silent: true,
        stdout: true,
      }).trim();
      return result !== 'not_found';
    },

    /**
     * Gets the home directory for a given user.
     * @method
     * @function getUserHome
     * @memberof UnderpostSSH
     * @param {string} username - Username to get home directory for
     * @returns {string} User's home directory path
     */
    getUserHome: (username) => hostAccount(username).home,

    /**
     * Creates a system user with password and groups.
     * @method
     * @function createSystemUser
     * @memberof UnderpostSSH
     * @param {string} username - Username to create
     * @param {string} password - Password for the user
     * @param {string} groups - Comma-separated list of groups
     * @returns {void}
     */
    createSystemUser: (username, password, groups) => {
      if (!/^[a-z_][a-z0-9_-]*[$]?$/i.test(username)) throw new TypeError('Invalid system username');
      shellExec(`useradd -m -s /bin/bash ${shellArgumentFactory(username)}`);
      shellExec(`printf '%s\n' ${shellArgumentFactory(`${username}:${password}`)} | chpasswd`, { disableLog: true });
      if (groups) {
        for (const group of groups.split(',').map((g) => g.trim())) {
          if (!/^[a-z_][a-z0-9_-]*[$]?$/i.test(group)) throw new TypeError('Invalid system group');
          shellExec(`usermod -aG ${shellArgumentFactory(group)} ${shellArgumentFactory(username)}`);
        }
      }
    },

    /**
     * Ensures SSH directory exists with proper permissions.
     * @method
     * @function ensureSSHDirectory
     * @memberof UnderpostSSH
     * @param {string} sshDir - Path to SSH directory
     * @returns {void}
     */
    ensureSSHDirectory: (sshDir) => {
      if (!fs.existsSync(sshDir)) fs.mkdirSync(sshDir, { recursive: true, mode: 0o700 });
    },

    /**
     * Sets proper permissions on SSH files.
     * @method
     * @function setSSHFilePermissions
     * @memberof UnderpostSSH
     * @param {string} sshDir - SSH directory path
     * @param {string} username - Username for ownership
     * @param {string} [keyPath] - Optional private key path
     * @param {string} [pubKeyPath] - Optional public key path
     * @returns {void}
     */
    setSSHFilePermissions: (sshDir, username, keyPath, pubKeyPath) => {
      for (const [file, mode] of [
        [`${sshDir}/authorized_keys`, 0o600],
        [`${sshDir}/known_hosts`, 0o644],
        [keyPath, 0o600],
        [pubKeyPath, 0o644],
      ])
        if (file) fs.chmodSync(file, mode);
      chownHostPath(sshDir, { owner: hostAccount(username), reason: `gives the SSH directory to ${username}` });
      runSELinuxCommands(selinuxSshContextCommandsFactory({ sshDirectory: sshDir }), { execute: shellExec });
    },

    /**
     * Main callback of `ssh`: the SSH service of this host and its Unix accounts. It never authorizes a key and never
     * grants sudo: the account bindings of the policy do both (`auth reconcile`).
     * @async
     * @function callback
     * @memberof UnderpostSSH
     * @param {string} [nodeId] - Log in to this fleet node ({@link session}); it takes only `--user`.
     * @param {Object} options - Configuration options for SSH operations
     * @param {string} [options.user=''] - The Unix account (defaults to 'root')
     * @param {string} [options.password=''] - The account password for --user-add; generated unless --disable-password
     * @param {string} [options.filter=''] - Filter for user/group listings
     * @param {string} [options.groups=''] - For --user-add: comma-separated Unix groups; none by default
     * @param {number} [options.port=22] - SSH port number
     * @param {boolean} [options.start=false] - Start the SSH service with hardened configuration
     * @param {boolean} [options.userAdd=false] - Create the Unix account and its ~/.ssh
     * @param {boolean} [options.userRemove=false] - Remove the Unix account and its managed sudoers file
     * @param {boolean} [options.userLs=false] - List the Unix users and groups
     * @param {boolean} [options.reset=false] - Clear the authorized_keys and known_hosts of the account
     * @param {boolean} [options.keysList=false] - List the authorized keys of the account
     * @param {boolean} [options.hostsList=false] - List the known hosts of the account
     * @param {boolean} [options.disablePassword=false] - Create the account key-only instead of generating a password
     * @param {boolean} [options.stop=false] - Stop the SSH service
     * @param {boolean} [options.status=false] - Check the SSH service status
     * @returns {Promise<void>}
     */
    callback: async (nodeId, options = {}) => {
      if (nodeId) {
        try {
          const others = Object.keys(options).filter((name) => name !== 'user' && options[name] !== undefined);
          if (others.length) throw sshRefusal(`a login to ${nodeId} takes only --user, not --${others.join(', --')}`);
          process.exitCode = Underpost.ssh.session({ nodeId, user: options.user || '' });
        } catch (error) {
          logger.error(error.message);
          process.exitCode = error.expected ? 3 : 1;
        }
        return;
      }
      if (!options.user) options.user = 'root';
      if (!options.port) options.port = DEFAULT_SSH_PORT;
      if (!options.password && options.userAdd && !options.disablePassword)
        options.password = generateSecurePassword(16);
      const sshDirFactory = () => `${Underpost.ssh.getUserHome(options.user)}/.ssh`;

      logger.info('options', { ...options, password: options.password ? '(set)' : '' });

      if (options.reset) {
        const sshDir = sshDirFactory();
        shellExec(`> ${sshDir}/authorized_keys`);
        shellExec(`> ${sshDir}/known_hosts`);
      }

      if (options.userLs) {
        const filter = options.filter ? `${options.filter}` : '';
        const groupsOut = shellExec(`getent group${filter ? ` | grep '${filter}'` : ''}`, {
          silent: true,
          stdout: true,
        });
        const usersOut = shellExec(`getent passwd${filter ? ` | grep '${filter}'` : ''}`, {
          silent: true,
          stdout: true,
        });
        console.log('Groups'.bold.blue);
        console.log(`group_name : password_x : GID(Internal Group ID) : user_list`.blue);
        console.log(filter ? groupsOut.replaceAll(filter, filter.red) : groupsOut);
        console.log('Users'.bold.blue);
        console.log(`user : x : UID : GID : GECOS : home_dir : shell`.blue);
        console.log(filter ? usersOut.replaceAll(filter, filter.red) : usersOut);
      }

      if (options.userRemove) {
        const groups = shellExec(`id -Gn ${options.user}`, { silent: true, stdout: true }).trim().replace(/ /g, ', ');
        shellExec(`userdel -r ${options.user}`);
        if (fs.existsSync(sudoersPath(options.user))) {
          removeHostPath(sudoersPath(options.user), { reason: `removes the sudoers rule of ${options.user}` });
          logger.info(`Sudoers file removed: ${sudoersPath(options.user)}`);
        }
        logger.info(`User removed`);
        if (groups) logger.info(`User removed from groups: ${groups}`);
        return;
      }

      if (options.userAdd) {
        if (!Underpost.ssh.checkUserExists(options.user))
          Underpost.ssh.createSystemUser(options.user, options.password, options.groups);
        const sshDir = sshDirFactory();
        Underpost.ssh.ensureSSHDirectory(sshDir);
        fs.ensureFileSync(`${sshDir}/authorized_keys`);
        Underpost.ssh.chmod({ user: options.user });
        logger.info('User added: its login key and its privilege come from its account binding', {
          user: options.user,
          groups: options.groups || '(none)',
          next:
            `node bin auth users add <principal> --node <node> --user ${options.user} --ssh-key <key>.pub, ` +
            'then node bin auth reconcile --nodes <node>',
        });
        return;
      }

      if (options.keysList) shellExec(`cat ${sshDirFactory()}/authorized_keys`);
      if (options.hostsList) shellExec(`cat ${sshDirFactory()}/known_hosts`);

      if (options.stop) shellExec('service sshd stop');

      if (options.start) {
        if (!Underpost.ssh.checkUserExists(options.user))
          throw new Error(
            `[ssh] account ${options.user} does not exist: create it with --user-add; ` +
              'its login key comes from its account binding (auth reconcile)',
          );
        Underpost.ssh.chmod({ user: options.user });
        Underpost.ssh.initService({ port: options.port });
      }

      if (options.status) shellExec('service sshd status');
    },

    /**
     * Synchronously copies a local directory to a remote host over key-only SSH,
     * streaming it as a tar archive (no intermediate file) and fixing ownership.
     * Mirrors the kind-node `tar | docker cp` provisioning pattern but targets a
     * real node via SSH, so node-local hostPath volumes can be materialized on the
     * node where the pod will actually run.
     *
     * Idempotent and re-runnable: `mkdir -p` + `tar -x` overwrite in place. Throws
     * on any SSH/tar failure so an empty-volume deploy is never produced silently.
     *
     * @function copyDirToNode
     * @memberof UnderpostSSH
     * @param {object} params
     * @param {string} params.host - Target host/IP (key-only SSH reachable).
     * @param {string} params.localDir - Local source directory.
     * @param {string} params.remoteDir - Destination directory on the node.
     * @param {number} [params.port=22] - SSH port.
     * @param {string} [params.user='root'] - SSH user (key-only); another user writes through `sudo`.
     * @param {string} [params.keyPath] - Private key path; resolved by {@link connectionKeyOf} when empty.
     * @param {string} [params.owner='1000:1000'] - chown target on the node (empty to skip).
     * @param {string} [params.mode='755'] - chmod mode on the node (empty to skip).
     * @param {boolean} [params.containerStorage=false] - Give the destination tree the persistent
     *   `container_file_t` mapping on the node. Required for a hostPath volume: the label has to
     *   exist on the node that actually mounts it, and a directory created here by `mkdir -p`
     *   otherwise inherits whatever the parent carries — which no unprivileged pod can read.
     * @returns {void}
     */
    copyDirToNode: ({
      host,
      localDir,
      remoteDir,
      port = 22,
      user = 'root',
      keyPath = '',
      owner = '1000:1000',
      mode = '755',
      containerStorage = false,
    }) => {
      if (!host) throw new Error('copyDirToNode requires a host');
      if (!localDir || !fs.existsSync(localDir)) throw new Error(`copyDirToNode: local dir not found: ${localDir}`);
      if (!remoteDir) throw new Error('copyDirToNode requires a remoteDir');
      const key = connectionKeyOf(keyPath, host);
      const sudo = user === 'root' ? '' : 'sudo ';
      try {
        restrictKeyMode(key);
        const sshOpts = sshSessionOptionsFactory(key, port);
        shellExec(`ssh ${sshOpts} ${user}@${host} '${sudo}mkdir -p ${remoteDir}'`, {
          silent: true,
          disableLog: true,
        });
        shellExec(`tar -C ${localDir} -c . | ssh ${sshOpts} ${user}@${host} '${sudo}tar -C ${remoteDir} -x'`, {
          silent: true,
          disableLog: true,
        });
        const fixups = [
          ...(owner ? [`${sudo}chown -R ${owner} ${remoteDir}`] : []),
          ...(mode ? [`${sudo}chmod -R ${mode} ${remoteDir}`] : []),
        ].join('; ');
        if (fixups)
          shellExec(`ssh ${sshOpts} ${user}@${host} '${fixups}'`, {
            silent: true,
            disableLog: true,
          });
        // After the fixups, so the restorecon pass covers the files tar just extracted. A no-op
        // on a node without SELinux, and it never runs unless the caller asked for it.
        if (containerStorage)
          shellExec(
            `ssh ${sshOpts} ${user}@${host} ${shellArgumentFactory(
              `${sudo}sh -c ${shellArgumentFactory(ContainerStorageService.containerStorageSubtreeCommandsFactory(remoteDir).join('; '))}`,
            )}`,
            { silent: true, disableLog: true },
          );
      } catch (err) {
        logger.error(`copyDirToNode failed`);
        process.exit(1);
      }
    },

    /**
     * A command that needs root on a remote host: as it is for root, else through `sudo -n`, since a key-only
     * session has no terminal to ask for a password.
     * @function rootCommandFactory
     * @memberof UnderpostSSH
     * @param {string} user - The remote account.
     * @param {string} command
     * @returns {string}
     */
    rootCommandFactory: (user, command) => (user === 'root' ? command : `sudo -n ${command}`),

    /**
     * The `ssh` command that runs a shell command as root on a host over key-only SSH
     * ({@link UnderpostSSH.rootCommandFactory}). Its stdin is the stdin of the remote command.
     * @function rootSshCommandFactory
     * @memberof UnderpostSSH
     * @param {{host:string, port?:number, user?:string, keyPath?:string}} target
     * @param {string} command
     * @returns {string}
     */
    rootSshCommandFactory: ({ host, port = 22, user = 'root', keyPath = '' }, command) => {
      const key = connectionKeyOf(keyPath, host);
      restrictKeyMode(key);
      return `ssh ${sshSessionOptionsFactory(key, port)} ${user}@${host} ${shellArgumentFactory(
        Underpost.ssh.rootCommandFactory(user, `sh -c ${shellArgumentFactory(command)}`),
      )}`;
    },

    /**
     * Whether a key-only account can write on a host the way {@link UnderpostSSH.copyDirToNode} does: it
     * runs a command, through `sudo -n` for a user other than root.
     * @async
     * @function writeAccess
     * @memberof UnderpostSSH
     * @param {{host:string, port?:number, user?:string, keyPath?:string}} params
     * @returns {Promise<boolean>}
     */
    writeAccess: async ({ host, port = 22, user = 'root', keyPath = '' }) =>
      (
        await Underpost.ssh.sshExecBatch({
          host,
          port,
          user,
          keyPath,
          command: Underpost.ssh.rootCommandFactory(user, 'true'),
          retries: 1,
          connectTimeoutSec: 10,
        })
      ).ok,

    /**
     * The private key this process authenticates with; see {@link sshKeyPathFactory}.
     * @function keyPathFactory
     * @param {string} [keyPath] - Explicit path, which always wins.
     * @returns {string} Path to the private key.
     * @memberof UnderpostSSH
     */
    keyPathFactory: sshKeyPathFactory,

    /**
     * Runs one request here, or sends it to the executor of a node when `remote` holds. A request is a CLI argument
     * vector (`cli`), a fixed diagnostic (`diagnose`), a Blackbox probe read (`probe`) or one egress state (`egress`):
     * no shell reads its text.
     * The connection of a remote request is `keyPath` with `host` and `user` when a key is given or a pod projects
     * one, else the connection of the policy for the node at `host`; with no host a pod reaches its `DEFAULT_SSH_*`
     * target. A `cli` request names its operations as the CLI of the node resolves them.
     * @async
     * @function runRequest
     * @param {{action: 'cli'|'diagnose'|'probe'|'egress', args: object, remote?: boolean, host?: string, user?: string,
     *   port?: number, keyPath?: string, cd?: string, silent?: boolean|'stdout', body?: string[]}} request - `cd`: the checkout a local
     *   `cli` request runs in. `silent`: writes no output here; `stdout` still writes the progress on stderr. `body`:
     *   the files of a remote request that `args` names by digest.
     * @returns {Promise<string>} The output.
     * @memberof UnderpostSSH
     */
    runRequest: async ({
      action,
      args,
      remote = false,
      host = '',
      user = '',
      port = 0,
      keyPath = '',
      cd = '/home/dd/engine',
      silent = false,
      body = [],
    }) => {
      if (!remote) {
        const command =
          action === 'cli'
            ? `node bin ${args.argv.map(shellArgumentFactory).join(' ')}`
            : action === 'egress'
              ? `node bin ip ${EGRESS_STATES[args.state]}`
              : action === 'diagnose'
                ? DIAGNOSTICS[args.name]
                : `kubectl get --raw ${shellArgumentFactory(probePath(args))}`;
        const cwd = ['cli', 'egress'].includes(action) && cd && fs.existsSync(cd) ? cd : '';
        return shellExecRedacted(command, { ...(cwd ? { cwd } : {}), silent, disableLog: true });
      }
      const key = sshKeyPathFactory(keyPath);
      const target = hostNameFactory(host) || process.env.DEFAULT_SSH_HOST || '';
      const account = user || process.env.DEFAULT_SSH_USER || '';
      const connection =
        key && target && account
          ? {
              host: target,
              user: account,
              port: Number(port || process.env.DEFAULT_SSH_PORT) || DEFAULT_SSH_PORT,
              keyPath: key,
            }
          : Underpost.ssh.resolveConnection({ host: target, user });
      if (!connection)
        throw Object.assign(
          new Error(
            `[ssh] no connection reaches ${user ? `${user}@` : ''}${host || 'the DEFAULT_SSH_* target'}: give the ` +
              'account of the node a binding with auth users add and link its key with auth link',
          ),
          { expected: true },
        );
      restrictKeyMode(connection.keyPath);
      const operations =
        action === 'cli'
          ? async (status) => {
              const { resolveInvocation } = await import('./index.js');
              const resolved = invocationOperations({ ...(await resolveInvocation(args.argv)), node: status.nodeId });
              const unclassified = resolved.find((entry) => entry.unclassified);
              if (unclassified) throw new Error(`[ssh] ${unclassified.unclassified}`);
              return resolved.map(({ operation, scope }) => ({ operation, scope }));
            }
          : undefined;
      const result = await sendRequest({
        connection: { ...connection, knownHosts: knownHostsFiles() },
        action,
        args,
        body,
        operations,
        stream: silent === true ? false : redactedWriter(silent ? ['stderr'] : ['stdout', 'stderr']),
      });
      const stdout = redactSensitiveText(result.stdout);
      if (!result.ok)
        throw Object.assign(
          new Error(`[ssh] the ${action} request to ${connection.host} failed: exit ${result.code}`),
          {
            stdout,
            stderr: redactSensitiveText(result.stderr),
          },
        );
      return stdout;
    },

    /**
     * Waits until a TCP SSH port becomes reachable on a host. Delegates to
     * {@link ServerConfBuilder.waitForPort}, which owns the probe.
     * @function waitForSshPort
     * @memberof UnderpostSSH
     * @param {object} params
     * @param {string} params.host - Target host/IP.
     * @param {number} [params.port=22] - SSH port.
     * @param {number} [params.timeoutMs=600000] - Maximum wait window.
     * @param {number} [params.intervalMs=3000] - Poll interval.
     * @returns {Promise<boolean>} True once the port accepts connections, false on timeout.
     */
    waitForSshPort: ({ host, port = 22, timeoutMs = 10 * 60 * 1000, intervalMs = 3000 }) =>
      waitForPort({ host, port, open: true, timeoutMs, intervalMs }),

    /**
     * Waits until a host's SSH port stops accepting connections (e.g. while it
     * reboots). Used to detect a reboot edge before waiting for the port to come
     * back up, so callers don't latch onto the pre-reboot (ephemeral) sshd.
     * Delegates to {@link ServerConfBuilder.waitForPort}.
     * @function waitForSshPortClosed
     * @memberof UnderpostSSH
     * @param {object} params
     * @param {string} params.host - Target host/IP.
     * @param {number} [params.port=22] - SSH port.
     * @param {number} [params.timeoutMs=180000] - Maximum wait window.
     * @param {number} [params.intervalMs=3000] - Poll interval.
     * @returns {Promise<boolean>} True once the port is closed, false on timeout.
     */
    waitForSshPortClosed: ({ host, port = 22, timeoutMs = 3 * 60 * 1000, intervalMs = 3000 }) =>
      waitForPort({ host, port, open: false, timeoutMs, intervalMs }),

    /**
     * Orchestrates a non-interactive, key-only SSH session against a freshly
     * provisioned host: waits for the port, attempts key-based auth, runs a
     * remote command batch, and returns a structured result. Used by the
     * commissioning flow once the ephemeral runtime reports SSH readiness.
     * @async
     * @function sshExecBatch
     * @memberof UnderpostSSH
     * @param {object} params
     * @param {string} params.host - Target host/IP.
     * @param {string} params.command - Remote command batch to execute.
     * @param {number} [params.port=22] - SSH port.
     * @param {string} [params.user='root'] - SSH user (key-only).
     * @param {string} [params.keyPath] - Private key path; resolved by {@link connectionKeyOf} when empty.
     * @param {number} [params.connectTimeoutSec=15] - Per-attempt SSH connect timeout.
     * @param {number} [params.retries=3] - Auth/exec retry attempts.
     * @param {number} [params.retryDelayMs=5000] - Base backoff between retries.
     * @param {number} [params.waitForPortMs=0] - When > 0, wait for the port first.
     * @returns {Promise<{ok: boolean, code: number, stdout: string, stderr: string, attempts: number}>}
     */
    sshExecBatch: async ({
      host,
      command,
      port = 22,
      user = 'root',
      keyPath = '',
      connectTimeoutSec = 15,
      retries = 3,
      retryDelayMs = 5000,
      waitForPortMs = 0,
    }) => {
      if (!host) throw new Error('sshExecBatch requires a host');
      if (!command) throw new Error('sshExecBatch requires a command');

      if (waitForPortMs > 0) {
        const reachable = await Underpost.ssh.waitForSshPort({ host, port, timeoutMs: waitForPortMs });
        if (!reachable) return { ok: false, code: 255, stdout: '', stderr: 'ssh port unreachable', attempts: 0 };
      }

      const key = connectionKeyOf(keyPath, host);
      restrictKeyMode(key);

      const sshOpts = [
        `-i ${key}`,
        `-o BatchMode=yes`,
        `-o PreferredAuthentications=publickey`,
        `-o PubkeyAuthentication=yes`,
        `-o PasswordAuthentication=no`,
        hostKeyShellOptions(),
        `-o ConnectTimeout=${connectTimeoutSec}`,
        // Tolerate a freshly-booted node whose network briefly flaps (e.g. while
        // NetworkManager applies a static profile): retry the TCP connect and
        // keep the session alive across short stalls.
        `-o ConnectionAttempts=3`,
        `-o ServerAliveInterval=10`,
        `-o ServerAliveCountMax=6`,
        `-p ${port}`,
      ].join(' ');

      let last = { ok: false, code: 255, stdout: '', stderr: '', attempts: 0 };
      for (let attempt = 1; attempt <= retries; attempt++) {
        const result = shellExec(
          `ssh ${sshOpts} ${user}@${host} bash -s <<'UNDERPOST_SSH_BATCH_EOF'\n${command}\nUNDERPOST_SSH_BATCH_EOF`,
          {
            stdout: false,
            silentOnError: true,
            disableLog: true,
          },
        );
        last = {
          ok: result.code === 0,
          code: result.code,
          stdout: result.stdout || '',
          stderr: result.stderr || '',
          attempts: attempt,
        };
        if (last.ok) {
          logger.info(`sshExecBatch succeeded on ${user}@${host}:${port} (attempt ${attempt})`);
          return last;
        }
        logger.warn(`sshExecBatch attempt ${attempt}/${retries} failed on ${user}@${host}:${port}`, {
          code: last.code,
          stderr: last.stderr.slice(-400),
        });
        if (attempt < retries) await new Promise((r) => setTimeout(r, retryDelayMs * attempt));
      }
      return last;
    },

    /**
     * Transfers a local script to a remote host and runs it over key-only SSH.
     * The script is base64-encoded so no shell-quoting/escaping is needed, then
     * decoded, made executable, and executed with the given arguments. Reuses
     * sshExecBatch for the actual transport, retries, and structured result.
     * @async
     * @function sshRunScript
     * @memberof UnderpostSSH
     * @param {object} params
     * @param {string} params.host - Target host/IP.
     * @param {string} params.scriptPath - Local path to the script to run.
     * @param {string} [params.args=''] - Arguments appended to the remote invocation.
     * @param {object} [params.env={}] - Environment variables exported for the remote run (e.g. secrets). Passed inline to the command, never echoed.
     * @param {string} [params.remotePath='/tmp/underpost-remote-script.sh'] - Remote path to write the script.
     * @param {number} [params.port=22] - SSH port.
     * @param {string} [params.user='root'] - SSH user (key-only).
     * @param {string} [params.keyPath] - Private key path (defaults to engine deploy key).
     * @param {number} [params.retries=3] - Retry attempts.
     * @param {number} [params.waitForPortMs=0] - When > 0, wait for the port first.
     * @returns {Promise<{ok: boolean, code: number, stdout: string, stderr: string, attempts: number}>}
     */
    sshRunScript: async ({
      host,
      scriptPath,
      args = '',
      env = {},
      remotePath = '/tmp/underpost-remote-script.sh',
      port = 22,
      user = 'root',
      keyPath = '',
      retries = 3,
      waitForPortMs = 0,
    }) => {
      if (!fs.existsSync(scriptPath)) throw new Error(`sshRunScript: script not found: ${scriptPath}`);
      const b64 = Buffer.from(fs.readFileSync(scriptPath, 'utf8'), 'utf8').toString('base64');
      // Inline env assignments (single-quote escaped) so secrets are exported for
      // the remote run without appearing as logged CLI args.
      const sq = (v) => `'${String(v).replace(/'/g, "'\\''")}'`;
      const envPrefix = Object.entries(env)
        .filter(([, v]) => v !== undefined && v !== null && `${v}` !== '')
        .map(([k, v]) => `${k}=${sq(v)}`)
        .join(' ');
      const command = [
        'set -e',
        `echo '${b64}' | base64 -d > ${remotePath}`,
        `chmod +x ${remotePath}`,
        `${envPrefix ? `${envPrefix} ` : ''}bash ${remotePath} ${args}`,
      ].join('\n');
      return Underpost.ssh.sshExecBatch({ host, port, user, keyPath, retries, waitForPortMs, command });
    },

    /**
     * Sets proper permissions and ownership for SSH directories and files.
     * @function chmod
     * @memberof UnderpostSSH
     * @param {Object} params - Permission configuration parameters
     * @param {string} params.user - Username for setting ownership
     * @returns {void}
     * @description
     * Applies secure permissions to SSH files:
     * - ~/.ssh/ directory: 700
     * - ~/.ssh/authorized_keys: 600
     * - ~/.ssh/known_hosts: 644
     * - ~/.ssh/id_rsa: 600
     * - /etc/ssh/ssh_host_ed25519_key: 600
     * Sets ownership to specified user for ~/.ssh/ and contents.
     */
    chmod: ({ user }) => {
      const account = hostAccount(user);
      const sshDirectory = `${account.home}/.ssh`;
      const reason = `secures the SSH files of ${user}`;
      chownHostPath(sshDirectory, { owner: account, mode: '0700', reason });
      for (const [file, mode] of [
        ['authorized_keys', '0600'],
        ['known_hosts', '0644'],
        ['id_rsa', '0600'],
      ])
        chownHostPath(`${sshDirectory}/${file}`, { owner: account, mode, reason });
      chownHostPath('/etc/ssh/ssh_host_ed25519_key', { owner: { uid: 0, gid: 0 }, mode: '0600', reason });
      runSELinuxCommands(
        [
          ...selinuxSshContextCommandsFactory({ sshDirectory }),
          selinuxRestoreconCommandFactory('/etc/ssh/ssh_host_ed25519_key', { recursive: false }),
        ],
        { execute: shellExec },
      );
    },

    /**
     * Initializes and hardens SSH service configuration for RHEL-based systems.
     * @function initService
     * @memberof UnderpostSSH
     * @param {Object} params - Service configuration parameters
     * @param {number} params.port - Port number for SSH service
     * @returns {void}
     * @description
     * Configures the SSH daemon. sshd keeps the first value it reads, so `sshd_config` reads its drop-ins first:
     * - the SSH baseline drop-in: key-only logins, no forwarding, no tunnel, no X11
     * - the root login drop-in of `auth reconcile`, on a node whose root has a service binding
     * - then the defaults of `sshd_config`: the ED25519 host key, key-only root login, client alive intervals, PAM
     *
     * After configuration:
     * - Enables sshd service for auto-start on boot
     * - Restarts sshd service to apply changes
     * - Displays service status with colored output
     */
    initService: ({ port }) => {
      const sshPort = Number(port || 22);
      const portCommands = selinuxSshPortCommandsFactory({ port: sshPort });
      const temporaryPath = `/tmp/underpost-sshd-config-${process.pid}`;
      const baselinePath = `${temporaryPath}.baseline`;
      fs.writeFileSync(temporaryPath, SSHD_MAIN_CONFIG, { mode: 0o600 });
      fs.writeFileSync(baselinePath, `${sshdBaselineFactory({ port: sshPort }).join('\n')}\n`, { mode: 0o600 });
      try {
        if (sshPort !== 22) {
          shellExec(
            `if command -v dnf >/dev/null 2>&1 && ! command -v semanage >/dev/null 2>&1; then ${selinuxPackagesCommandFactory()}; fi`,
            { privileged: 'installs the SELinux userspace' },
          );
        }
        runSELinuxCommands(portCommands, { execute: shellExec });
        shellExec(`sudo ssh-keygen -A`);
        shellExec(`sudo install -d -m 0755 /etc/ssh/sshd_config.d`);
        shellExec(
          `sudo install -m 0600 -o root -g root ${shellArgumentFactory(baselinePath)} ${SSHD_BASELINE_DROP_IN}`,
        );
        shellExec(`sudo /usr/sbin/sshd -t -f ${shellArgumentFactory(temporaryPath)}`);
        const effective = shellExec(
          `sudo /usr/sbin/sshd -T -f ${shellArgumentFactory(temporaryPath)} -C user=root,host=localhost,addr=127.0.0.1`,
          { silent: true, stdout: true },
        );
        const rootLogin = /^permitrootlogin (\S+)$/m.exec(`${effective}`)?.[1] ?? 'unknown';
        // `sshd -T` prints prohibit-password as `without-password`.
        if (!['without-password', 'prohibit-password', 'forced-commands-only', 'no'].includes(rootLogin))
          throw new Error(
            `[ssh] a drop-in of /etc/ssh/sshd_config.d sets PermitRootLogin ${rootLogin}: remove it first`,
          );
        shellExec(`sudo install -m 0600 -o root -g root ${shellArgumentFactory(temporaryPath)} /etc/ssh/sshd_config`);
        runSELinuxCommands(
          [
            selinuxRestoreconCommandFactory([
              '/etc/ssh/sshd_config',
              SSHD_BASELINE_DROP_IN,
              '/etc/ssh/ssh_host_ed25519_key',
            ]),
          ],
          { execute: shellExec },
        );
        if (sshPort !== 22) {
          shellExec(
            `if command -v firewall-cmd >/dev/null 2>&1 && sudo firewall-cmd --state >/dev/null 2>&1; then sudo firewall-cmd --permanent --add-port=${sshPort}/tcp && sudo firewall-cmd --reload; fi`,
          );
        }
        shellExec(`sudo systemctl enable sshd`);
        shellExec(`sudo systemctl restart sshd`);
      } finally {
        fs.removeSync(temporaryPath);
        fs.removeSync(baselinePath);
      }

      const status = shellExec(`sudo systemctl status sshd`, { silent: true, stdout: true });
      if (status.match('running')) console.log(status.replaceAll(`running`, `running`.green));
      else {
        logger.error('SSHD service failed to start');
        console.log(status);
      }
    },
  };
}

export { SSHD_MAIN_CONFIG, hostNameFactory, sessionArgsOf };

export default UnderpostSSH;
