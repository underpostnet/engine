// A temporary authorization state under one root: the system files, the user state, an engine checkout with a
// two-node fleet and OpenSSH keys. It never reads or writes /etc/underpost, /var/lib/underpost or a real policy.

import childProcess from 'node:child_process';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';

const MACHINE = '0123456789abcdef0123456789abcdef';
const WORKSTATION = Object.freeze({ nodeName: 'ws-01', role: 'workstation' });
const WORKER = Object.freeze({ nodeName: 'worker-01', role: 'worker' });

/**
 * The module of `auth-paths.js` inside a sandbox: `state.root` holds every system file and the policy, `state.owner`
 * (else `state.uid`) owns them and `state.host` is the host evidence.
 * @param {object} original - The real module.
 * @param {{root: string, uid: number, owner?: number, host: object}} state
 * @returns {object}
 */
const sandboxAuthPaths = (original, state) => ({
  ...original,
  authPaths: (params) => ({
    ...original.authPaths(params),
    policy: `${state.root}/engine/engine-private/deploy/conf.identity.json`,
    trustAnchor: `${state.root}/system/etc/trust_anchor`,
    master: `${state.root}/system/etc/master.json`,
    applied: `${state.root}/system/state/applied.json`,
    executor: `${state.root}/system/libexec/exec`,
    requests: `${state.root}/system/state/requests`,
    delegations: `${state.root}/system/run/delegations`,
    deploymentSet: `${state.root}/system/state/deployment-set.json`,
    machineId: `${state.root}/system/machine-id`,
    authorityKeys: `${state.root}/keys`,
  }),
  systemOwner: () => state.owner ?? state.uid,
  hostEvidence: () => state.host,
});

/** The evidence of a host process: no container, systemd as PID 1. */
const hostProcess = () => ({ container: [], init: 'systemd', workload: { token: '', podUid: '' } });

/**
 * Creates the sandbox: a machine id, an engine checkout with the nodes ws-01 (workstation) and worker-01 (worker), the
 * user state under XDG roots and one ed25519 key per name. It clears the sudo caller, so root keeps its state there.
 * @param {{state: {root: string}, keyNames: string[]}} params
 * @returns {{engine: string, keys: object, restore: Function}}
 */
const createAuthSandbox = ({ state, keyNames }) => {
  state.root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-auth-'));
  const saved = {};
  for (const name of ['XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'SUDO_USER', 'SUDO_UID']) saved[name] = process.env[name];
  delete process.env.SUDO_USER;
  delete process.env.SUDO_UID;
  process.env.XDG_CONFIG_HOME = nodePath.join(state.root, 'config');
  process.env.XDG_STATE_HOME = nodePath.join(state.root, 'state');
  fs.outputFileSync(nodePath.join(state.root, 'system/machine-id'), `${MACHINE}\n`);
  const engine = nodePath.join(state.root, 'engine');
  fs.outputJsonSync(nodePath.join(engine, 'package.json'), { name: 'engine-test', private: true });
  for (const [node, role] of [
    ['ws-01', 'workstation'],
    ['worker-01', 'worker'],
  ])
    fs.outputJsonSync(nodePath.join(engine, `engine-private/deploy/nodes/${node}.json`), {
      role,
      hubHost: '203.0.113.10',
      peerId: node,
    });
  fs.outputJsonSync(nodePath.join(engine, 'engine-private/deploy/conf.wireguard.json'), {
    '203.0.113.10': { peers: [{ id: 'worker-01', address: '10.13.0.2', managementHost: '127.0.0.1' }] },
  });
  const keys = {};
  for (const name of keyNames) {
    const file = nodePath.join(state.root, 'keys', name);
    fs.mkdirpSync(nodePath.dirname(file));
    childProcess.execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', file]);
    const [type, data] = fs.readFileSync(`${file}.pub`, 'utf8').trim().split(/\s+/);
    const fingerprint = childProcess
      .execFileSync('ssh-keygen', ['-l', '-E', 'sha256', '-f', `${file}.pub`], { encoding: 'utf8' })
      .split(' ')[1];
    keys[name] = { file, pub: `${file}.pub`, type, data, key: `${type} ${data}`, fingerprint };
  }
  const restore = () => {
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    fs.removeSync(state.root);
  };
  return { engine, keys, restore };
};

export { WORKER, WORKSTATION, createAuthSandbox, hostProcess, sandboxAuthPaths };
