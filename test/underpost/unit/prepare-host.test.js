'use strict';

/**
 * @module prepare-host.test
 * @description Covers the host preparation helpers of `deploy/lib/host.sh`. Drives the real shell helpers with
 * `deploy_step` stubbed out, so nothing is executed — no host, no root.
 *
 * Uses 'chai' for assertions.
 */

import { expect } from 'chai';
import { afterEach, beforeEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { callProblems, runnerCalls } from '../support/runner-calls.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const hostLib = path.join(repoRoot, 'deploy/lib/host.sh');
// Defined before and after the source: the library pulls in the real logging helpers, which
// would otherwise run the steps instead of printing them.
const STUB = `deploy_step() { printf '%s :: %s\\n' "$1" "${'$'}{*:2}"; };`;

describe('a node installs the deploy own package manifest', () => {
  const run = (script) =>
    execFileSync('bash', ['-c', `${STUB} source "${hostLib}"; ${STUB} ${script}`], {
      encoding: 'utf8',
    });

  it('installs from engine-private/conf/<deploy-id>/package.json, then relinks the CLI', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'underpost-prepare-host-'));
    try {
      fs.outputFileSync(path.join(root, 'engine-private/conf/dd-x/package.json'), '{}');
      const emitted = run(`install_deploy_dependencies ${root} dd-x`).trim().split('\n');
      expect(emitted.map((line) => line.split(' :: ')[0])).to.deep.equal([
        'Install dependencies (dd-x)',
        'Link underpost CLI',
      ]);
      expect(emitted[0]).to.include('cp -a ./engine-private/conf/dd-x/package.json ./package.json && npm install');
    } finally {
      fs.removeSync(root);
    }
  });

  it('installs the checkout own manifest when the deploy ships none', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'underpost-prepare-host-'));
    try {
      const emitted = run(`install_deploy_dependencies ${root} dd-absent`).trim().split('\n');
      expect(emitted[0]).to.equal(`Install dependencies :: as_root /bin/bash -lc cd ${root} && npm install`);
      // The link is a symlink onto the checkout's entrypoint, and a restored checkout can leave
      // that file without its executable mode, so the link step restores it before linking.
      expect(emitted[1]).to.include(
        `Link underpost CLI :: as_root /bin/bash -lc cd ${root} && chmod +x ./bin/index.js && npm link --force`,
      );
      expect(emitted[1]).to.include('test -x ./bin/index.js');
    } finally {
      fs.removeSync(root);
    }
  });
});

const deployRoot = path.join(repoRoot, 'deploy');
const cyberiaDeployScript = path.join(deployRoot, 'dd-cyberia/sync-deploy.sh');
// The base template restores `deploy/lib` and nothing that deploys, so a checkout carrying no
// deploy id of its own has no manifest script to hold to this contract. Read as "ships deploy
// ids", not as "the filter below found something" — that stays an assertion, not a skip.
const shipsDeployIds = fs.existsSync(deployRoot) && fs.readdirSync(deployRoot).some((e) => e.startsWith('dd-'));

describe.skipIf(!shipsDeployIds)('every deploy ships a package script for its own manifest', () => {
  // A deploy id directory is one that carries a deploy script; lib/ and the project-scope
  // directories are not deployments.
  const deployDirectories = fs
    .readdirSync(deployRoot)
    .filter((entry) => fs.existsSync(path.join(deployRoot, entry, 'sync-deploy.sh')) || entry.startsWith('cyberia-'));

  it('covers every deploy id and instance directory', () => {
    expect(deployDirectories).to.not.be.empty;
    for (const directory of deployDirectories)
      expect(fs.existsSync(path.join(deployRoot, directory, 'package.sh')), directory).to.equal(true);
  });

  it('names a deploy id and does nothing but install its manifest', () => {
    for (const directory of deployDirectories) {
      const source = fs.readFileSync(path.join(deployRoot, directory, 'package.sh'), 'utf8');
      expect(source, directory).to.match(/^DEPLOY_ID=dd-[a-z0-9-]+$/m);
      expect(source, directory).to.include('install_deploy_dependencies "$ENGINE_ROOT" "$DEPLOY_ID"');
      expect(source, directory).to.not.include('kubectl');
    }
  });

  it('installs the manifest of the deploy id the entry point names, for a deploy with no script of its own', () => {
    const source = fs.readFileSync(path.join(deployRoot, 'lib/generic/package.sh'), 'utf8');
    expect(source).to.include('DEPLOY_ID="${DEPLOY_ID:?deploy/target.sh names DEPLOY_ID}"');
    expect(source).to.include('install_deploy_dependencies "$ENGINE_ROOT" "$DEPLOY_ID"');
    expect(source).to.not.include('kubectl');
  });
});

describe('moved_traffic reads from the record whether a failed rollout has a route to restore', () => {
  /** `states` are the states the record answers, in order: a recover moves it to the next one. */
  const run = (...states) => {
    const script = `source "${hostLib}"
DEPLOYMENT_ID=dep-1 STATES=(${states.join(' ')}) RECOVERED="$(mktemp -u)"
deployment() { case "$1" in recover) touch "$RECOVERED" ;; *) [ -e "$RECOVERED" ] && echo "\${STATES[1]}" || echo "\${STATES[0]}" ;; esac; }
moved_traffic 2>/dev/null && echo moved || echo held
[ ! -e "$RECOVERED" ] || { rm "$RECOVERED"; echo recovered; }`;
    return execFileSync('bash', ['-c', script], { encoding: 'utf8' }).trim().split('\n');
  };

  it('holds none after a stop before the promotion, and one after it', () => {
    expect(run('failed-before-promotion')).to.deep.equal(['held']);
    for (const state of ['promoted', 'rollback-started', 'recovery-required'])
      expect(run(state)).to.deep.equal(['moved']);
  });

  it('closes a rollout that a signal ended before it decides', () => {
    expect(run('ready', 'failed-before-promotion')).to.deep.equal(['held', 'recovered']);
    expect(run('applied', 'rollback-started')).to.deep.equal(['moved', 'recovered']);
  });
});

describe('node bootstrap installs a runtime a unit can execute', () => {
  // Regression: both scripts said "home-directory runtimes cannot be used by hardened systemd
  // services under SELinux" and then gated on `command -v node`, which an nvm runtime under $HOME
  // satisfies. A node whose operator had nvm Node 24 on PATH was left with no system Node at all,
  // and every supervised service failed 203/EXEC with nothing able to repair it.
  const scripts = [
    'packages/underpost-cli/scripts/kubeadm-node-setup.sh',
    'packages/underpost-cli/scripts/lxd-vm-engine-setup.sh',
  ];

  it('decides on a system path rather than on whatever is on PATH', () => {
    for (const script of scripts) {
      const source = fs.readFileSync(path.join(repoRoot, script), 'utf8');
      expect(source, script).to.include('system_node_path()');
      expect(source, script).to.include('/usr/bin/node /usr/local/bin/node /bin/node');
      expect(source, script).to.not.match(/^\s*if.*command -v node .*grep -q .\^v24/m);
    }
  });

  it('resolves only an executable Node 24 at a system path', () => {
    // The candidate paths are faked under a temp root rather than the real /usr/bin, /usr/local/bin,
    // /bin: the host running this suite may itself have a genuine system Node 24 at one of those
    // paths, which would make the probe correctly resolve it and defeat the regression check below.
    const probe = (bin, candidates) =>
      execFileSync(
        'bash',
        [
          '-c',
          'set -euo pipefail; system_node_path() { local c; for c in ' +
            candidates +
            '; do if [ -x "$c" ] && "$c" --version 2>/dev/null | grep -q "^v24"; then printf "%s" "$c"; return 0; fi; ' +
            `done; return 1; }; PATH=${bin}:$PATH; if p="$(system_node_path)"; then printf 'system:%s' "$p"; ` +
            "else printf 'none'; fi",
        ],
        { encoding: 'utf8' },
      );

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'underpost-nvm-'));
    try {
      const home = path.join(root, 'home');
      const candidates = ['/usr/bin', '/usr/local/bin', '/bin'].map((d) => path.join(root, 'fake', d, 'node'));

      // A Node 24 reachable only through PATH, the way nvm publishes one, resolves to nothing.
      fs.outputFileSync(path.join(home, 'node'), '#!/bin/sh\necho v24.15.0\n');
      fs.chmodSync(path.join(home, 'node'), 0o755);
      expect(probe(home, candidates.join(' '))).to.equal('none');
    } finally {
      fs.removeSync(root);
    }
  });
});

describe('the pod bootstrap can write what it installs', () => {
  const bootstrap = (args) =>
    execFileSync('bash', ['-c', `source "${hostLib}"; pod_bootstrap_cmd ${args}`], { encoding: 'utf8' })
      .split(',')
      .map((step) => step.trim());

  it('takes the global npm prefix before installing or linking into it', () => {
    // Regression: the manifest's `install` hook installs global tooling and `npm link` publishes
    // the CLI there, and the image leaves that tree owned by root — both failed with EACCES.
    const steps = bootstrap('dd-cyberia production owner/engine-cyberia-private');
    const grant = steps.findIndex((step) => step.startsWith('sudo chown -R'));

    expect(grant, 'ownership of the npm prefix').to.be.greaterThan(-1);
    expect(steps[grant]).to.include('$(npm prefix -g)/lib/node_modules');
    expect(steps[grant]).to.include('$(npm prefix -g)/bin');
    // Resolved in the container, by the user the container runs as.
    expect(steps[grant]).to.include('$(id -u):$(id -g)');
    expect(grant).to.be.lessThan(steps.indexOf('npm install'));
    expect(steps.indexOf('npm install')).to.be.lessThan(steps.indexOf('npm link --force'));
    const verifyLink = steps.findIndex((step) => step.includes('command -v underpost'));
    const setStatus = steps.findIndex((step) => step.startsWith('underpost state set'));
    expect(verifyLink, 'linked underpost path verification').to.be.greaterThan(steps.indexOf('npm link --force'));
    expect(verifyLink).to.be.lessThan(setStatus);
    expect(steps[verifyLink]).to.include('readlink -f ./bin/index.js');
  });
});

describe('the pod bootstrap places the cloned source at the engine directory', () => {
  const bootstrap = (repo) =>
    execFileSync('bash', ['-c', `source "${hostLib}"; pod_bootstrap_cmd dd-core production ${repo}`], {
      encoding: 'utf8',
    })
      .split(',')
      .map((step) => step.trim());

  it('moves a product repository clone onto the engine directory', () => {
    const steps = bootstrap('owner/engine-core-private');

    expect(steps).to.include('cp -a /home/dd/engine-core-private/. /home/dd/engine/');
    expect(steps).to.include('rm -rf /home/dd/engine-core-private');
  });

  it('does not copy the monorepo clone onto itself', () => {
    const steps = bootstrap('owner/engine');

    expect(steps.filter((step) => step.startsWith('cp -a'))).to.deep.equal([]);
    expect(steps.indexOf('underpost clone owner/engine')).to.be.lessThan(steps.indexOf('cd /home/dd/engine'));
  });

  // The image ships /home/dd/engine: the CLI of an older image deletes a clone target and the CLI of a newer
  // one refuses it, so the bootstrap removes it itself, right before the clone.
  it('removes the clone target before cloning, whatever the CLI of the image does with one', () => {
    for (const [repo, name] of [
      ['owner/engine', 'engine'],
      ['owner/engine-core-private', 'engine-core-private'],
    ]) {
      const steps = bootstrap(repo);
      expect(steps.indexOf(`rm -rf /home/dd/${name}`), repo).to.equal(steps.indexOf(`underpost clone ${repo}`) - 1);
    }
  });
});

describe('prepare_control_plane prepares the control plane without replacing it', () => {
  const sudo = `sudo() { shift 2; "$@"; };`;
  const run = (script) =>
    execFileSync('bash', ['-c', `${STUB} source "${hostLib}"; ${STUB} ${sudo} ${script}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  let root;
  let commit;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'underpost-control-plane-'));
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
    git('init', '-q');
    fs.outputFileSync(path.join(root, 'engine-private/conf/dd-x/package.json'), '{}');
    fs.outputFileSync(path.join(root, 'README.md'), 'engine\n');
    git('add', 'README.md');
    git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '-m', 'engine');
    commit = git('rev-parse', 'HEAD');
  });
  afterEach(() => fs.removeSync(root));

  it('installs and loads the host config from the approved commit, and pulls nothing', () => {
    const titles = run(`prepare_control_plane ${root} ${commit} dd-x`)
      .trim()
      .split('\n')
      .map((line) => line.split(' :: ')[0]);
    expect(titles).to.deep.equal(['Install dependencies (dd-x)', 'Link underpost CLI', 'Load host config']);
  });

  it('refuses an empty or another commit before any step', () => {
    for (const [approved, message] of [
      ['""', 'CONTROL_PLANE_COMMIT is empty'],
      ['f'.repeat(40), 'not at the approved control-plane commit'],
    ]) {
      let error;
      try {
        run(`prepare_control_plane ${root} ${approved} dd-x`);
      } catch (caught) {
        error = caught;
      }
      expect(error?.stderr).to.include(message);
      expect(error?.stdout ?? '').to.equal('');
    }
  });
});

describe('prepare_release_host verifies a private release and changes no checkout', () => {
  // A release runs as root: the stubs answer `id -u` with 0 and print each engine CLI call.
  const root = `id() { echo 0; }; cd() { :; }; node() { echo "node $*"; };`;
  const run = (script) =>
    execFileSync('bash', ['-c', `${STUB} source "${hostLib}"; ${STUB} ${root} ${script}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

  it('verifies the release, then loads the host config: no install, no pull, no sync', () => {
    const output = run('prepare_release_host /engine rel-20261207T120000000Z-abcdef');
    const titles = output
      .trim()
      .split('\n')
      .map((line) => line.split(' :: ')[0]);
    expect(titles).to.deep.equal(['Verify private release rel-20261207T120000000Z-abcdef', 'Load host config']);
    expect(output).to.include('release_cli /engine private-release verify rel-20261207T120000000Z-abcdef');
    expect(output).to.not.match(/npm install|run pull|node bin sync|discard/);
  });

  it('runs the engine CLI as root with an argument vector, and refuses another user', () => {
    expect(run(`release_cli /engine private-release show 'rel-1; id' --field checkouts`)).to.equal(
      'node bin private-release show rel-1; id --field checkouts\n',
    );
    let error;
    try {
      execFileSync('bash', ['-c', `source "${hostLib}"; id() { echo 1000; }; release_cli /engine host load`], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (caught) {
      error = caught;
    }
    expect(error?.stderr).to.include('A private release runs as root on the control host');
    const body = fs.readFileSync(hostLib, 'utf8').match(/\nprepare_release_host\(\) \{\n[\s\S]*?\n\}\n/)[0];
    expect(body).to.not.match(/bash -lc|sudo|as_root/);
  });

  it('names the product checkouts of the release for every later root shell', () => {
    const stub =
      `id() { echo 0; }; cd() { :; }; sudo() { shift 2; echo "$*"; }; ` +
      `node() { case "$*" in *'--field checkouts'*) echo /state/rel/checkouts ;; *) echo "node $*" ;; esac; };`;
    const output = execFileSync(
      'bash',
      [
        '-c',
        `${STUB} source "${hostLib}"; ${STUB} ${stub} prepare_release_host /engine rel-20261207T120000000Z-abcdef >/dev/null; ` +
          'echo "sources=$UNDERPOST_RELEASE_SOURCES"; id() { echo 1000; }; ' +
          'engine_shell "node bin/cyberia release verify" extra',
      ],
      { encoding: 'utf8' },
    );
    expect(output).to.include('sources=/state/rel/checkouts');
    expect(output).to.include(
      '/bin/bash -lc export UNDERPOST_RELEASE_SOURCES=/state/rel/checkouts; node bin/cyberia release verify extra',
    );
  });

  it('refuses a missing or malformed release id before any step', () => {
    for (const id of ['""', 'latest', 'rel-1']) {
      let error;
      try {
        run(`prepare_release_host /engine ${id}`);
      } catch (caught) {
        error = caught;
      }
      expect(error?.stderr, id).to.include('is no private release id');
      expect(error?.stdout ?? '', id).to.equal('');
    }
  });

  it('runs the generic release group as root through the release CLI only: no sudo, login shell or sync', () => {
    const group = fs.readFileSync(path.join(deployRoot, 'lib/generic/release-group.sh'), 'utf8');
    expect(group).to.include('prepare_release_host "$ENGINE_ROOT" "$RELEASE_ID"');
    expect(group).to.include('release_cli "$ENGINE_ROOT" "$@"');
    expect(group.indexOf('require_deploy_state "--$DEPLOY_START"')).to.be.lessThan(group.indexOf('group-plan'));
    expect(group).to.include('--operation "$RELEASE_OPERATION"');
    expect(group).to.not.match(/bash -lc|sudo|as_root|engine_shell|sync_checkout|--install|bin discard/);
  });

  it.skipIf(!fs.existsSync(cyberiaDeployScript))(
    'is the only preparation of a production deploy: no sync, install or discard runs in production',
    () => {
      const group = fs.readFileSync(path.join(deployRoot, 'dd-cyberia/release-group.sh'), 'utf8');
      expect(group).to.include('RELEASE_ID="${RELEASE_ID:?');
      expect(group).to.include('group-plan "$DEPLOY_ID" --env "$DEPLOY_ENV" --release "$RELEASE_ID"');
      // The group names the supervised operation of the deploy.
      expect(group).to.include('--operation "$RELEASE_OPERATION"');
      expect(group).to.include('RELEASE_OPERATION="${RELEASE_OPERATION:?');
      expect(group).to.include('release_cli "$ENGINE_ROOT" deployment "$@"');
      // The start of the target is checked before the group exists.
      expect(group.indexOf('require_deploy_state "--$DEPLOY_START"')).to.be.lessThan(group.indexOf('group group-plan'));
      expect(group).to.include('export RELEASE_GROUP RELEASE_ID DEPLOY_START REPLICAS ENGINE_FIRST');
      expect(group).to.not.match(/bash -lc|sudo|as_root/);
      expect(group).to.not.include('CONTROL_PLANE_COMMIT');
      for (const script of ['dd-cyberia/sync-deploy.sh', 'cyberia-server/deploy.sh', 'cyberia-client/deploy.sh']) {
        const text = fs.readFileSync(path.join(deployRoot, script), 'utf8');
        expect(text, script).to.match(
          /if \[ "\$DEPLOY_ENV" = production \]; then\n\s+prepare_release_host "\$ENGINE_ROOT" "\$RELEASE_ID"\n/,
        );
      }
      const sync = fs.readFileSync(path.join(deployRoot, 'dd-cyberia/sync-deploy.sh'), 'utf8');
      expect(sync).to.include('[ "$DEPLOY_ENV" = production ] || stage_install');
      expect(sync).to.include('${RELEASE_ID:+--release $RELEASE_ID}');
    },
  );
});

describe.skipIf(!fs.existsSync(cyberiaDeployScript))(
  'a dd-cyberia pod reads the configuration of its descriptor',
  () => {
    const source = fs.existsSync(cyberiaDeployScript) ? fs.readFileSync(cyberiaDeployScript, 'utf8') : '';

    it('clones nothing in the pod and passes no pod command', () => {
      expect(source).to.not.include('underpost clone');
      expect(source).to.not.include('pod_bootstrap_cmd');
      expect(source).to.not.match(/--cmd\b/);
    });

    it('publishes no configuration repository: it materializes the descriptor configuration instead', () => {
      expect(source).to.not.match(/bin\/build \$DEPLOY_ID --conf/);
      expect(source).to.include('deployment configure');
      expect(source).to.include('--deployment $DEPLOYMENT_ID');
    });

    it('plans the descriptor before the build, and leaves the rollout states to run sync', () => {
      const order = [
        'stage_plan\n',
        'stage_build\n',
        'stage_configuration\n',
        'stage_rollout\n',
        'stage_promotion\n',
      ].map((step) => source.lastIndexOf(`    ${step}`));
      expect(order.every((index) => index > -1)).to.equal(true);
      expect([...order].sort((a, b) => a - b)).to.deep.equal(order);
      expect(source).to.not.match(/record --state (applied|ready|promoted)|deployment verify/);
      expect(source).to.include('deployment record --state verified');
    });

    it('records the end of every failed run, and verifies the previous pods after a rollback', () => {
      expect(source).to.include('trap finish_deployment EXIT');
      expect(source).to.include('--state failed-before-host-change');
      expect(source).to.include('--state failed-before-kubernetes-change');
      expect(source.indexOf('HOST_CHANGED=1')).to.be.lessThan(source.indexOf('deployment build ${DEPLOY_SSH_KEY_PATH'));
      expect(source).to.include('group_step "$GROUP_STEP_OPEN" failed');
      expect(source).to.include('--state failed-before-promotion');
      expect(source).to.include('record_rollback rollback-started');
      // The promotion of a rollback verifies the pods of the previous deployment before it routes to them.
      expect(source).to.include('node bin run promote --deployment $DEPLOYMENT_ID --rollback --recover $ROUTING_FLAGS');
    });

    it('never replaces the control plane: it checks the approved commit and builds the image from the workload commit', () => {
      for (const script of ['dd-cyberia/sync-deploy.sh', 'cyberia-server/deploy.sh', 'cyberia-client/deploy.sh']) {
        const text = fs.readFileSync(path.join(deployRoot, script), 'utf8');
        expect(text, script).to.include('prepare_control_plane "$ENGINE_ROOT" "$CONTROL_PLANE_COMMIT" "$DEPLOY_ID"');
      }
      expect(source).to.include('WORKLOAD_REVISION="$(deployment show --field sources.workload.commit | tail -n 1)"');
      expect(source).to.include('deployment build ${DEPLOY_SSH_KEY_PATH:+--ssh-key-path "$DEPLOY_SSH_KEY_PATH"}');
      expect(source).to.not.match(/image --release|--build-secret-env|apply_release_secret/);
    });

    it('closes a stopped run from its descriptor, never from shell state alone', () => {
      expect(source).to.include('RECOVER_DEPLOYMENT="${RECOVER_DEPLOYMENT:-}"');
      expect(source).to.include('output="$(deployment recover)"');
      expect(source).to.include('deployment record --previous-content-release');
      expect(source.indexOf('deployment record --previous-content-release')).to.be.lessThan(
        source.indexOf('RELEASE_STATE=promoting'),
      );
    });

    it('never lets a private image fall back to a pull', () => {
      expect(source).to.include('IMAGE_PULL_POLICY=Never');
    });
  },
);

// Every script under deploy/ is the same shape on purpose: one entry point, one constants block,
// and no value repeated across files. A second shape is how the drift starts, so it is asserted
// here rather than left to review.
describe.skipIf(!shipsDeployIds)('every deploy script is written to one shape', () => {
  const libDirectory = path.join(deployRoot, 'lib');
  const shellFiles = (directory) =>
    fs
      .readdirSync(path.join(deployRoot, directory))
      .filter((file) => file.endsWith('.sh'))
      .map((file) => ({
        id: `${directory}/${file}`,
        file,
        source: fs.readFileSync(path.join(deployRoot, directory, file), 'utf8'),
      }));
  const scripts = [
    ...fs
      .readdirSync(deployRoot)
      .filter((entry) => fs.statSync(path.join(deployRoot, entry)).isDirectory() && entry !== 'lib')
      .flatMap(shellFiles),
    ...shellFiles('lib/generic'),
  ];
  const libraries = fs
    .readdirSync(libDirectory)
    .filter((file) => file.endsWith('.sh'))
    .map((file) => ({ id: `lib/${file}`, source: fs.readFileSync(path.join(libDirectory, file), 'utf8') }));

  it('opens and closes every entry point the same way', () => {
    expect(scripts).to.not.be.empty;
    for (const { id, source } of scripts) {
      expect(source.startsWith('#!/bin/bash\nset -euo pipefail\n'), id).to.equal(true);
      const logging = id.startsWith('lib/generic/')
        ? '../github-actions-logging.sh'
        : '../lib/github-actions-logging.sh';
      expect(source, id).to.include(`source "$SCRIPT_DIR/${logging}"`);
      expect(source.trimEnd().endsWith('main "$@"'), id).to.equal(true);
    }
  });

  it('leaves the shared values to lib/config.sh and the nodes to conf.cluster.json, so no script carries a copy', () => {
    for (const { id, source } of scripts) {
      expect(source, id).to.not.match(/^ENGINE_ROOT=/m);
      expect(source, id).to.not.match(/--node(-name)? |--ingress-node/);
      expect(source, id).to.not.include('/home/dd/engine');
      expect(source, id).to.not.include('hp-envy');
      expect(source, id).to.not.include('underpost/wp:');
    }
  });

  it('states its deploy id once and reads it back from there', () => {
    // A fleet-level script names no deploy of its own; one that names a deploy declares it.
    for (const { id, source } of scripts.filter(({ source: text }) => /dd-[a-z0-9]/.test(text))) {
      expect(source, id).to.match(/^DEPLOY_ID=dd-[a-z0-9-]+$/m);
      const belowDeclaration = source.slice(source.indexOf('\n', source.search(/^DEPLOY_ID=/m)));
      expect(belowDeclaration, id).to.not.match(/dd-[a-z0-9]/);
    }
  });

  it('carries no library shebang and no trailing whitespace anywhere', () => {
    for (const { id, source } of libraries) expect(source.startsWith('#!'), id).to.equal(false);
    for (const { id, source } of [...scripts, ...libraries]) expect(source, id).to.not.match(/[ \t]+$/m);
  });
});

// One entry point runs each lifecycle operation of each deployment: no deployment needs a script of its own.
describe('deploy/target.sh runs the script of the product, else the generic script', () => {
  const OPERATIONS = ['deploy', 'init', 'package', 'release-group', 'state', 'sync-deploy'];
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'underpost-target-'));
    fs.copySync(path.join(repoRoot, 'deploy/target.sh'), path.join(root, 'deploy/target.sh'));
    for (const operation of OPERATIONS)
      fs.outputFileSync(
        path.join(root, `deploy/lib/generic/${operation}.sh`),
        `printf 'generic ${operation} %s [%s]' "$DEPLOY_ID" "$*"\n`,
      );
    fs.outputFileSync(path.join(root, 'deploy/dd-shop/state.sh'), `printf 'own state %s [%s]' "$DEPLOY_ID" "$*"\n`);
  });

  afterEach(() => fs.removeSync(root));

  const target = (...args) => {
    try {
      const stdout = execFileSync('bash', [path.join(root, 'deploy/target.sh'), ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: process.env.PATH },
      });
      return { code: 0, stdout, stderr: '' };
    } catch (error) {
      return { code: error.status, stdout: `${error.stdout}`, stderr: `${error.stderr}` };
    }
  };

  it('runs the generic script of each operation for a deploy id with no directory', () => {
    for (const operation of OPERATIONS)
      expect(target('dd-new', operation)).to.deep.equal({
        code: 0,
        stdout: `generic ${operation} dd-new []`,
        stderr: '',
      });
  });

  it('runs the script a product owns, and the generic script of each other operation', () => {
    expect(target('dd-shop', 'state', '--sync').stdout).to.equal('own state dd-shop [--sync]');
    expect(target('dd-shop', 'init').stdout).to.equal('generic init dd-shop []');
  });

  it('refuses a name that is no deploy id and an operation it does not run, before any script', () => {
    for (const args of [[], ['shop', 'state'], ['dd-shop; id', 'state'], ['../lib', 'state'], ['dd-Shop', 'state']]) {
      const result = target(...args);
      expect(result.code, args.join(' ')).to.equal(2);
      expect(result.stdout, args.join(' ')).to.equal('');
      expect(result.stderr, args.join(' ')).to.include('is not a deploy id dd-<id>');
    }
    for (const operation of ['', 'reset', '../generic/state', 'state.sh']) {
      const result = target('dd-shop', operation);
      expect(result.code, operation).to.equal(2);
      expect(result.stdout, operation).to.equal('');
      expect(result.stderr, operation).to.include('is not deploy, init, package, release-group, state or sync-deploy');
    }
  });

  it('is the only entry point of the generic operations: no generic deployment has a directory', () => {
    const generic = fs.readdirSync(path.join(repoRoot, 'deploy/lib/generic')).filter((file) => file.endsWith('.sh'));
    expect(generic.sort()).to.deep.equal(OPERATIONS.map((operation) => `${operation}.sh`).sort());
    for (const file of generic)
      expect(fs.readFileSync(path.join(repoRoot, 'deploy/lib/generic', file), 'utf8'), file).to.include(
        'DEPLOY_ID="${DEPLOY_ID:?deploy/target.sh names DEPLOY_ID}"',
      );
  });
});

// The rollout of a deployment takes its pods, its route timeout, its cron policy and its image from its catalog and
// its deployment: a host script names none of them.
describe('the generic rollout scripts hold no value of a deployment', () => {
  let store;

  beforeEach(() => {
    // An empty host configuration store: the node of the test gives no source repository.
    store = fs.mkdtempSync(path.join(os.tmpdir(), 'underpost-store-'));
  });

  afterEach(() => fs.removeSync(store));

  const run = (env, script) =>
    execFileSync('bash', ['-c', `source "${hostLib}"; ${STUB} cluster_placement() { :; }; ${script}`], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: store, UNDERPOST_CONFIG_DIR: store, ...env },
    });

  it('gives a production rollout its target only: no pod count, no image and no pod command', () => {
    const flags = run(
      { DEPLOY_ID: 'dd-shop', DEPLOY_ENV: 'production', DEPLOY_SSH_KEY_PATH: '/keys/k' },
      'rollout_flags',
    );
    expect(flags).to.equal('--deploy-id dd-shop --env production --kubeadm --ssh-key-path /keys/k');
  });

  it('names K3s for a deployment of a further cluster', () => {
    const flags = run(
      { DEPLOY_ID: 'dd-shop', DEPLOY_ENV: 'production', UNDERPOST_CLUSTER_ID: 'shop-k3s', DEPLOY_SSH_KEY_PATH: '/k' },
      'rollout_flags',
    );
    expect(flags).to.equal('--deploy-id dd-shop --env production --k3s --ssh-key-path /k');
  });

  it('passes a pod count only when the operator names one', () => {
    const flags = run(
      { DEPLOY_ID: 'dd-shop', DEPLOY_ENV: 'production', DEPLOY_SSH_KEY_PATH: '/keys/k', REPLICAS: '3' },
      'rollout_flags',
    );
    expect(flags).to.equal('--deploy-id dd-shop --env production --kubeadm --replicas 3 --ssh-key-path /keys/k');
  });

  it('gives a non-production pod the command that clones and builds its private source', () => {
    const flags = run(
      { DEPLOY_ID: 'dd-shop', DEPLOY_ENV: 'development', DEPLOY_SSH_KEY_PATH: '/keys/k' },
      'rollout_flags',
    );
    expect(flags).to.include("--cmd 'cd /home/dd, ");
    expect(flags).to.include('underpost clone underpostnet/engine-shop-private');
    expect(flags).to.include('underpost start dd-shop development --build --run --skip-pull-repo-base');
    expect(flags).to.not.match(/--replicas|--image/);
  });

  it('prints flags the sync contract takes, for each environment and with a pod count', () => {
    const base = { DEPLOY_ID: 'dd-shop', DEPLOY_SSH_KEY_PATH: '/keys/k' };
    for (const env of [
      { ...base, DEPLOY_ENV: 'production' },
      { ...base, DEPLOY_ENV: 'production', REPLICAS: '3' },
      { ...base, DEPLOY_ENV: 'development', REPLICAS: '2' },
    ])
      for (const operation of ['', '--init '])
        expect(
          runnerCalls(`node bin run sync ${operation}${run(env, 'rollout_flags')}`).flatMap(callProblems),
          JSON.stringify(env),
        ).to.deep.equal([]);
    // The check refuses a flag the contract does not take.
    expect(
      runnerCalls('node bin run sync --deploy-id dd-shop --env production --image x').flatMap(callProblems),
    ).to.have.length(1);
  });

  it('runs init and sync through the same use case, behind the state policy of each operation', () => {
    const read = (operation) => fs.readFileSync(path.join(repoRoot, `deploy/lib/generic/${operation}.sh`), 'utf8');
    const init = read('init');
    const sync = read('sync-deploy');
    expect(init).to.include('require_deploy_state --init');
    expect(init).to.include('node bin run sync --init $(rollout_flags)');
    expect(sync).to.include('require_deploy_state --sync');
    expect(sync).to.include('node bin run sync $(rollout_flags)');
    for (const source of [init, sync]) {
      expect(source.indexOf('require_deploy_state')).to.be.lessThan(source.indexOf('node bin run sync'));
      expect(source).to.not.match(/node bin (deploy|monitor|tls) |--replicas|--image|--timeout-response|--versions/);
    }
  });
});
