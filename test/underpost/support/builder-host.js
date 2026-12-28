'use strict';

/**
 * A stand-in for the command runner of a control host whose rootless builder is fit to build: it answers what the
 * builder report reads, and gives each Podman command of the builder to the caller.
 * @module test/underpost/support/builder-host.js
 */

import { EGRESS_TABLE } from '../../../packages/underpost-cli/src/server/release/rootless-builder.js';

const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
const failed = Object.freeze({ code: 1, stdout: '', stderr: '' });

/**
 * @param {object} params
 * @param {{account: string, uid: number, gid: number, home: string, root: string}} params.builder
 * @param {string[]} [params.readable] - The protected paths the builder reads.
 * @param {string[]} [params.writable] - The paths the builder writes besides its output area.
 * @param {(protocol: string, host: string, port: string) => string} [params.probe] - The state of one egress probe.
 * @param {(argv: string[], options: object) => (object|undefined)} [params.asBuilder] - Answers a command the builder
 *   runs; undefined leaves it to the stand-in.
 * @param {(command: string, args: string[], options: object) => object} [params.fallback] - Every other command.
 * @returns {Function} A `run` with the contract of `runCommandSync`.
 */
const builderHostFactory = ({
  builder,
  readable = [],
  writable = [],
  probe = () => 'blocked',
  asBuilder = () => undefined,
  fallback = () => ok(),
}) => {
  const { account, uid, gid, home, root } = builder;
  const output = `${root}/output`;
  const files = {
    '/etc/subuid': `admin:100000:65536\n${account}:165536:65536\n`,
    '/etc/subgid': `${account}:165536:65536\n`,
  };
  const info = {
    version: { Version: '5.8.5' },
    host: { security: { rootless: true }, networkBackend: 'netavark', cgroupVersion: 'v2' },
    store: {
      graphRoot: `${home}/storage`,
      runRoot: `/run/user/${uid}/containers`,
      graphDriverName: 'overlay',
      graphStatus: { 'Backing Filesystem': 'xfs' },
      graphOptions: { 'overlay.mount_program': { Executable: '/usr/bin/fuse-overlayfs' } },
    },
  };
  return (command, args = [], options = {}) => {
    if (command === 'runuser') {
      const inner = args.slice(args.indexOf('--') + 1);
      if (inner[0] === 'test') {
        const paths = inner[1] === '-r' ? readable : [output, ...writable];
        return paths.includes(inner[2]) ? ok() : failed;
      }
      const argv = inner.slice(inner.findIndex((arg) => arg.startsWith('PATH=')) + 1);
      const answer = asBuilder(argv, options);
      if (answer) return answer;
      if (argv.includes('info')) return ok(JSON.stringify(info));
      if (argv[0] === 'node') return ok(argv[1] === '-e' ? probe(...argv.slice(-3)) : 'v24.15.0\n');
      return ok();
    }
    if (command === 'test') return failed;
    if (command === 'cat') return ok(files[args[0]] ?? 'cpu memory pids');
    if (command === 'getcap') return ok(`${args[0]} cap_set${args[0].endsWith('uidmap') ? 'uid' : 'gid'}=ep\n`);
    if (command === 'nft')
      return ok(
        `table inet ${EGRESS_TABLE} {\n meta skuid ${uid} oifname != "lo" drop\n meta skuid ${uid} oifname "lo" drop\n}\n`,
      );
    if (command === 'stat') return ok(args[2] === output ? `${uid}\n` : '0\n');
    if (command === 'id') return ok(`${account}\n`);
    if (command === 'getent') return ok(`${account}:x:${uid}:${gid}::${home}:/sbin/nologin\n`);
    if (command === 'uname') return ok('Linux 5.14.0\n');
    if (args.includes('gitleaks version')) return ok('8.30.1\n');
    return fallback(command, args, options);
  };
};

export { builderHostFactory };
