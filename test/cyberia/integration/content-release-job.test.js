// A content release runs in a Release Job: deploy/lib/content-release.sh gives the engine CLI one argument vector,
// and the CLI guard decides `source-release job --dry-run` against the signed policy of a temporary sandbox before the
// Job is planned. Real OpenSSH keys sign the policy; no file of the host policy is read or written.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { load } from 'js-yaml';

const authState = vi.hoisted(() => ({ root: '', node: null, uid: process.getuid(), host: null }));
vi.mock('../../../packages/underpost-cli/src/server/auth/auth-paths.js', async (importOriginal) =>
  (await import('../../support/auth-sandbox.js')).sandboxAuthPaths(await importOriginal(), authState),
);
vi.mock('../../../packages/underpost-cli/src/cli/wireguard.js', async (importOriginal) => ({
  ...(await importOriginal()),
  readNodeIdentity: () => authState.node,
}));

const { WORKER, WORKSTATION, createAuthSandbox, hostProcess } = await import('../../support/auth-sandbox.js');
const { authPaths } = await import('../../../packages/underpost-cli/src/server/auth/auth-paths.js');
const { resolveInvocation } = await import('../../../packages/underpost-cli/src/cli/index.js');
const { default: Underpost } = await import('../../../packages/underpost-cli/src/index.js');
const { guardProduct } = await import('../../../packages/underpost-cli/src/cli/auth.js');

describe('a content release Job, under a signed policy of a sandbox', () => {
  const libDir = new URL('../../../deploy/lib/', import.meta.url).pathname;
  const cwd = process.cwd();
  let sandbox;
  let getuid;

  // The words the shell gives the engine CLI: a stub `node` prints them.
  const releaseJobArgv = (env = 'development') =>
    execFileSync(
      'bash',
      [
        '-c',
        `unset OBJECT_LAYER_API_ORIGIN; source ${libDir}github-actions-logging.sh; source ${libDir}host.sh; ` +
          `source ${libDir}content-release.sh; ` +
          `engine_shell() { local s="$1"; shift; ` +
          `bash -c "node() { shift; printf '%s\\0' \\"\\$@\\"; }; cd() { :; }; $s" "$@"; }; ` +
          `DEPLOY_ID=dd-cyberia DEPLOY_ENV=${env} ENGINE_ROOT=/engine; ` +
          'content_release_job v1-abc engine:1 build v1-abc --from source --instances a,b',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    )
      .split('\0')
      .slice(0, -1);

  const actAs = (node, root = false) => {
    authState.node = node;
    getuid.mockReturnValue(root ? 0 : authState.uid);
  };

  // The CLI order: the guard decides the parsed invocation, then the action runs.
  const dryRun = async (argv) => {
    const at = argv.includes('--') ? argv.indexOf('--') : argv.length;
    const invocation = await resolveInvocation([...argv.slice(0, at), '--dry-run', ...argv.slice(at)]);
    Underpost.auth.authorizeProcess(invocation);
    const printed = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await Underpost.sourceRelease.callback(...invocation.args, invocation.options);
      return load(printed.mock.calls.map(([line]) => line).join('\n'));
    } finally {
      printed.mockRestore();
    }
  };

  beforeEach(() => {
    authState.host = hostProcess();
    sandbox = createAuthSandbox({ state: authState, keyNames: ['master', 'stranger', 'operator'] });
    getuid = vi.spyOn(process, 'getuid');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    process.chdir(sandbox.engine);
    actAs(WORKSTATION, true);
  });

  afterEach(() => {
    process.chdir(cwd);
    vi.restoreAllMocks();
    sandbox.restore();
  });

  /** The authority grants the operator one role on worker-01; the operator logs in there. */
  const grant = (role, scope) => {
    Underpost.auth.bootstrap({
      masterNode: 'ws-01',
      masterKey: sandbox.keys.master.file,
      confirmFingerprint: sandbox.keys.master.fingerprint,
    });
    Underpost.auth.usersAdd('user:operator', {
      node: 'worker-01',
      user: os.userInfo().username,
      sshKey: sandbox.keys.operator.pub,
      grant: role,
      scope,
    });
    actAs(WORKER);
    Underpost.auth.login('default', { key: sandbox.keys.operator.file });
    process.chdir(cwd);
  };

  /** The release of dd-cyberia development. */
  const grantOperator = () => grant('private-release-operator', ['deployIds=dd-cyberia', 'environments=development']);

  it('gives the engine CLI the product command of the content release as words, after --', () => {
    expect(releaseJobArgv()).toEqual([
      'source-release',
      'job',
      'v1-abc',
      '--deploy-id',
      'dd-cyberia',
      '--env',
      'development',
      '--scope',
      'data-release',
      '--image',
      'engine:1',
      '--domain-origin',
      'object-layer=https://objectlayer.org',
      '--',
      'content',
      'release',
      'build',
      'v1-abc',
      '--from',
      'source',
      '--instances',
      'a,b',
    ]);
  });

  it('plans a Job with the data-release Secret alone, outside production its projection, for a granted operator', async () => {
    grantOperator();
    const manifest = await dryRun(releaseJobArgv());
    const [container] = manifest.spec.template.spec.containers;
    expect(container.envFrom).toEqual([{ secretRef: { name: 'dd-cyberia-development-data-release' } }]);
    expect(Object.fromEntries(container.env.map(({ name, value }) => [name, value]))).toMatchObject({
      NODE_ENV: 'development',
      DEFAULT_DEPLOY_ID: 'dd-cyberia',
      OBJECT_LAYER_API_ORIGIN: 'https://objectlayer.org',
    });
    // The shell runs fixed text: the staged engine over the image, then `node` with the command as its arguments.
    expect(container.command).toEqual([
      '/bin/sh',
      '-c',
      'cp -r --no-preserve=mode "$UNDERPOST_RELEASE_STORE/.engine/." /home/dd/engine/ && ' +
        'cd /home/dd/engine && npm install --no-audit --no-fund && rm -f .env && exec node "$@"',
      'release-job',
      'bin/cyberia',
      'content',
      'release',
      'build',
      'v1-abc',
      '--from',
      'source',
      '--instances',
      'a,b',
    ]);
    expect(container.volumeMounts.every(({ readOnly }) => readOnly)).toBe(true);
    // The pod is the workload of its deployment: a projected token for the policy audience, the policy read-only.
    const spec = manifest.spec.template.spec;
    expect(spec.serviceAccountName).toBe('dd-cyberia-release');
    expect(spec.automountServiceAccountToken).toBe(false);
    const token = spec.volumes.find(({ projected }) => projected).projected.sources[0].serviceAccountToken;
    expect(token).toEqual({ audience: 'underpost', expirationSeconds: 600, path: 'token' });
    expect(container.volumeMounts.map(({ subPath }) => subPath).filter(Boolean)).toEqual([
      'trust_anchor',
      'applied.json',
      'conf.identity.json',
      'conf.identity.json.sig',
    ]);
    expect(JSON.stringify(manifest)).not.toMatch(/underpost-config|GITHUB_TOKEN|underpost clone/);
  });

  it('gives the reason of a discard to the command as one word', async () => {
    grantOperator();
    const argv = releaseJobArgv();
    const command = [
      ...['content', 'release', 'promote', 'v2', '--discard-live-changes', 'v1'],
      ...['--discard-reason', 'the hotfix is in the next release'],
    ];
    const manifest = await dryRun([...argv.slice(0, argv.indexOf('--') + 1), ...command]);
    expect(manifest.spec.template.spec.containers[0].command.slice(4)).toEqual(['bin/cyberia', ...command]);
  });

  it('refuses a command its catalog does not name, a word with shell syntax and an origin that is no https origin', async () => {
    grantOperator();
    const argv = releaseJobArgv();
    const at = argv.indexOf('--');
    const withCommand = (...words) => [...argv.slice(0, at + 1), ...words];
    await expect(dryRun(withCommand('content', 'nosuch'))).rejects.toThrow(/is no command of the dd-cyberia catalog/);
    await expect(dryRun(withCommand('content', 'release', 'build', 'v1;id'))).rejects.toThrow(/refuses the word/);
    await expect(dryRun(argv.slice(0, at + 1))).rejects.toThrow(/needs the product command after --/);
    const origin = argv.indexOf('--domain-origin') + 1;
    for (const value of [
      'object-layer=http://objectlayer.org',
      'object-layer=https://objectlayer.org/x',
      'X=https://a.b',
    ]) {
      const changed = [...argv];
      changed[origin] = value;
      await expect(dryRun(changed)).rejects.toThrow(/is no <domain>=<https origin>/);
    }
  });

  it('refuses the dry run without a policy, out of scope, with an expired session, a changed or foreign policy', async () => {
    actAs(WORKER);
    await expect(dryRun(releaseJobArgv())).rejects.toThrow(/source-release.job: /);
    actAs(WORKSTATION, true);
    grantOperator();
    await expect(dryRun(releaseJobArgv('production'))).rejects.toThrow(
      /environments production is outside the private-release-operator grant/,
    );
    const { policy, profiles, trustAnchor } = authPaths();
    const session = nodePath.join(profiles, 'default.json');
    const refusedWith = async (file, change) => {
      const text = fs.readFileSync(file, 'utf8');
      fs.writeFileSync(file, change(text));
      try {
        await expect(dryRun(releaseJobArgv())).rejects.toThrow(/source-release.job: /);
      } finally {
        fs.writeFileSync(file, text);
      }
    };
    await refusedWith(session, (text) =>
      text.replace(/"expiresAt": "[^"]+"/, '"expiresAt": "2020-01-01T00:00:00.000Z"'),
    );
    await refusedWith(policy, (text) => text.replace('dd-cyberia', 'dd-core'));
    await refusedWith(trustAnchor, () => fs.readFileSync(sandbox.keys.stranger.pub, 'utf8'));
    expect((await dryRun(releaseJobArgv())).kind).toBe('Job');
  });

  // The guard of bin/cyberia: the catalog of this checkout names the operation of each command line.
  const guard = (argv, deployId = 'dd-cyberia') => guardProduct('cyberia', argv, { deployId, root: cwd });

  it('decides a cyberia command line by the operation its catalog names, for the deployment it acts on', async () => {
    grant('cluster-viewer', ['deployIds=dd-cyberia']);
    expect(await guard(['content', 'release', 'status'])).toMatchObject({
      path: 'cyberia content release status',
      operation: 'db.read',
    });
    await expect(guard(['content', 'release', 'status'], 'dd-core')).rejects.toThrow(
      /db.read: deployIds dd-core is outside the cluster-viewer grant/,
    );
    await expect(guard(['content', 'release', 'build', 'v1'])).rejects.toThrow(
      /db.change: user:operator holds no grant of a role that grants db.change/,
    );
    await expect(guard(['content', 'release', 'status'], '')).rejects.toThrow(/names no deployIds/);
  });

  it('runs a cyberia command its catalog does not name for no actor, the authority included', async () => {
    Underpost.auth.bootstrap({
      masterNode: 'ws-01',
      masterKey: sandbox.keys.master.file,
      confirmFingerprint: sandbox.keys.master.fingerprint,
    });
    await expect(guard(['content', 'nosuch'])).rejects.toThrow(/names no command of the cyberia catalog/);
    await expect(guard(['content', '--dev', 'release', 'build'])).rejects.toThrow(/names no command/);
    expect((await guard(['content', 'release', 'build', 'v1'])).operation).toBe('db.change');
  });
});
