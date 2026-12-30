'use strict';

import path from 'node:path';

import { expect } from 'chai';
import dotenv from 'dotenv';
import fs from 'fs-extra';
import shell from 'shelljs';

import UnderpostGraphify from '../../../src/cli/graphify.js';
import UnderpostRelease, { buildCliDoc, bumpAuxiliaryFiles } from '../../../src/cli/release.js';
import UnderpostRepository from '../../../src/cli/repository.js';
import { Ip } from '../../../src/server/network/ip.js';
import { isReachable } from '../../../src/server/git/git.js';

// The Git runtime records what the release flows ask of it and answers from a fixture history.
const gitState = vi.hoisted(() => ({ calls: [], history: [], reachable: true }));
vi.mock('../../../src/server/git/git.js', async (importOriginal) => {
  const record = (operation) =>
    vi.fn((params) => {
      gitState.calls.push({ operation, ...params });
      return {};
    });
  return {
    ...(await importOriginal()),
    cloneRepository: record('clone'),
    commitChanges: record('commit'),
    commitHistory: vi.fn(() => gitState.history),
    discardChanges: record('discard'),
    firstParentRevision: vi.fn(() => ''),
    headRevision: vi.fn(() => 'f'.repeat(40)),
    isReachable: vi.fn(() => gitState.reachable),
    pullRepository: record('pull'),
    pushRepository: record('push'),
    remoteUrl: vi.fn(() => 'https://github.com/fixture-org/engine'),
  };
});
const gitOperations = (operation) => gitState.calls.filter((call) => call.operation === operation);
beforeEach(() => Object.assign(gitState, { calls: [], history: [], reachable: true }));

// No dispatch reaches GitHub: each one is recorded.
const dispatches = vi.hoisted(() => []);
vi.mock('../../../src/server/github/github-client.js', async (importOriginal) => ({
  ...(await importOriginal()),
  dispatchWorkflow: vi.fn(async (params) => {
    dispatches.push(params);
    return { runId: null };
  }),
}));
beforeEach(() => dispatches.splice(0));

const DOC_ROOT = 'src/client/public';
const VERSION_HEADER = /\*\*(?:Current )?[Vv]ersion:\*\* (\d+\.\d+\.\d+)/;

// `bumpp` mutates package.json and every lockfile it is handed, so the release
// pipeline drives a stand-in and the file list it was asked to bump is asserted.
const bumpped = vi.hoisted(() => []);
vi.mock('bumpp', () => ({
  versionBump: async (options) => {
    bumpped.push(options);
    return { updatedFiles: options.files };
  },
}));

const markdownFiles = (dir) => {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...markdownFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.md')) out.push(full);
  }
  return out;
};

describe('release version bump targets', () => {
  const version = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;

  it('bumps every shipped doc that stamps the current version in its header', () => {
    // A doc tree the target table does not name is bumped by nothing, and the stale
    // header only surfaces after the release is out.
    const stamped = markdownFiles(DOC_ROOT).filter(
      (file) => fs.readFileSync(file, 'utf8').match(VERSION_HEADER)?.[1] === version,
    );
    const bumped = new Set(bumpAuxiliaryFiles(version, '0.0.0', { dryRun: true }).map(({ file }) => file));

    for (const file of stamped) expect(bumped.has(file), file).to.equal(true);
  });

  it('reports nothing at all when the version does not move', () => {
    expect(bumpAuxiliaryFiles(version, version, { dryRun: true })).to.deep.equal([]);
  });

  it('leaves every file on disk untouched under a dry run', () => {
    const written = vi.spyOn(fs, 'writeFileSync');
    try {
      bumpAuxiliaryFiles(version, '0.0.0', { dryRun: true });
      expect(written.mock.calls.length).to.equal(0);
    } finally {
      written.mockRestore();
    }
  });

  it('rewrites only the occurrences carrying the pre-bump version', () => {
    // A doc naming several historical tags must keep them; only the version the
    // release is moving away from is a bump target.
    const readme = ['[![v3.2.9](https://socket.dev/api/badge/npm/package/underpost/3.2.9)]', 'ci/cd cli v3.2.9'].join(
      '\n',
    );
    const files = new Map([['README.md', readme]]);
    vi.spyOn(fs, 'existsSync').mockImplementation((filePath) => files.has(`${filePath}`));
    vi.spyOn(fs, 'readdirSync').mockReturnValue([]);
    vi.spyOn(fs, 'readFileSync').mockImplementation((filePath) => files.get(`${filePath}`));
    const writes = new Map();
    vi.spyOn(fs, 'writeFileSync').mockImplementation((filePath, value) => writes.set(`${filePath}`, value));
    try {
      expect(bumpAuxiliaryFiles('3.2.9', '3.3.0')).to.deep.equal([{ file: 'README.md', count: 2 }]);
      expect(writes.get('README.md')).to.include('package/underpost/3.3.0');
      expect(writes.get('README.md')).to.include('ci/cd cli v3.3.0');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('preserves narrative references to other versions', () => {
    const files = new Map([['README.md', 'ci/cd cli v3.2.9 — upgrading from ci/cd cli v3.1.0']]);
    vi.spyOn(fs, 'existsSync').mockImplementation((filePath) => files.has(`${filePath}`));
    vi.spyOn(fs, 'readdirSync').mockReturnValue([]);
    vi.spyOn(fs, 'readFileSync').mockImplementation((filePath) => files.get(`${filePath}`));
    const writes = new Map();
    vi.spyOn(fs, 'writeFileSync').mockImplementation((filePath, value) => writes.set(`${filePath}`, value));
    try {
      expect(bumpAuxiliaryFiles('3.2.9', '3.3.0')).to.deep.equal([{ file: 'README.md', count: 1 }]);
      expect(writes.get('README.md')).to.equal('ci/cd cli v3.3.0 — upgrading from ci/cd cli v3.1.0');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('never rewrites the changelog, logs, vendored trees or private env files', () => {
    // These paths hold history, runtime output and secrets: a regex sweep over
    // them is destructive in a way no release needs.
    const skipped = [
      'CHANGELOG.md',
      'logs/start.js/all.log',
      'node_modules/pkg/README.md',
      '.git/COMMIT_EDITMSG',
      'engine-private/conf/dd-cron/.env.production',
    ];
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    vi.spyOn(fs, 'readdirSync').mockImplementation((dir) =>
      `${dir}` === 'logs'
        ? skipped.map((file) => ({ name: path.basename(file), isDirectory: () => false, isFile: () => true }))
        : [],
    );
    vi.spyOn(fs, 'readFileSync').mockReturnValue('ci/cd cli v3.2.9');
    const written = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);
    try {
      bumpAuxiliaryFiles('3.2.9', '3.3.0');
      for (const file of written.mock.calls.map(([filePath]) => `${filePath}`)) {
        expect(
          skipped.some((skip) => file.includes(skip)),
          file,
        ).to.equal(false);
      }
    } finally {
      vi.restoreAllMocks();
    }
  });
});

// Every release command is a chain of host commands against /home/dd. The suite
// asserts the command vector and its ordering; nothing is allowed to reach the
// real shell, the real repositories or the real production env file.
describe('release pipeline commands', () => {
  let commands;
  let directories;
  let graph;

  const PACKAGE = { version: '3.2.9' };

  beforeEach(() => {
    commands = [];
    directories = [];
    bumpped.length = 0;
    vi.spyOn(shell, 'exec').mockImplementation((command) => {
      commands.push(command);
      return { code: 0, stdout: '', stderr: '', toString: () => '' };
    });
    vi.spyOn(process, 'chdir').mockImplementation((dir) => directories.push(`${dir}`));
    // File operations join the command log: no real path is touched.
    vi.spyOn(fs, 'removeSync').mockImplementation((target) => commands.push(`remove ${target}`));
    vi.spyOn(fs, 'moveSync').mockImplementation((from, to) => commands.push(`move ${from} ${to}`));
    // `release build` and `release deploy` load dd-cron's production env with
    // `override: true`; on a checkout that carries it, that would replace this
    // process's own environment with live deploy credentials.
    vi.spyOn(dotenv, 'config').mockReturnValue({ parsed: {} });
    vi.spyOn(UnderpostRepository.API, 'initLocalRepo').mockImplementation(() => undefined);
    graph = vi.spyOn(UnderpostGraphify.API, 'build').mockReturnValue({ built: true, version: '0.9.97' });
  });

  afterEach(() => vi.restoreAllMocks());

  // `buildAndTestTemplate` waits 5.5s for the template dev server to write its
  // startup log. The wait is the only real time in the pipeline, so it is faked
  // rather than slept through.
  const runTemplateBuild = async (...args) => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const pending = UnderpostRelease.API.build(...args);
      // The caller gets a rejection: it must not surface while the timers run.
      pending.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(6000);
      return await pending;
    } finally {
      vi.useRealTimers();
    }
  };

  const stubStartingTemplate = () => {
    vi.spyOn(fs, 'existsSync').mockImplementation((filePath) => `${filePath}`.endsWith('logs/start.js/all.log'));
    vi.spyOn(fs, 'readFileSync').mockImplementation((filePath) => {
      if (`${filePath}` === 'package.json') return JSON.stringify(PACKAGE);
      if (`${filePath}`.endsWith('all.log')) return 'server listening\n';
      return '';
    });
    vi.spyOn(fs, 'readdirSync').mockReturnValue([]);
    vi.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);
    vi.spyOn(Ip, 'getLocalIPv4Address').mockReturnValue('10.0.0.8');
  };

  const stubPackageJson = () => {
    vi.spyOn(fs, 'readFileSync').mockImplementation((filePath) =>
      `${filePath}` === 'package.json' ? JSON.stringify(PACKAGE) : '',
    );
  };

  describe('build', () => {
    it('previews the canonical and auxiliary changes without touching the working tree', async () => {
      stubPackageJson();
      vi.spyOn(fs, 'existsSync').mockReturnValue(false);
      vi.spyOn(fs, 'readdirSync').mockReturnValue([]);
      const written = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);

      const result = await UnderpostRelease.API.build('3.3.0', { dryRun: true });

      expect(result).to.deep.equal({ from: '3.2.9', to: '3.3.0', files: [], dryRun: true });
      expect(bumpped.length).to.equal(0);
      expect(written.mock.calls.length).to.equal(0);
      expect(commands.length).to.equal(0);
      expect(graph).not.toHaveBeenCalled();
    });

    it('lists the manifests whose canonical version would move', async () => {
      const manifests = new Map([
        ['package.json', JSON.stringify(PACKAGE)],
        ['package-lock.json', JSON.stringify({ version: '3.3.0' })],
      ]);
      vi.spyOn(fs, 'readFileSync').mockImplementation((filePath) => {
        if (manifests.has(`${filePath}`)) return manifests.get(`${filePath}`);
        throw new Error(`ENOENT ${filePath}`);
      });
      vi.spyOn(fs, 'existsSync').mockReturnValue(false);
      vi.spyOn(fs, 'readdirSync').mockReturnValue([]);

      await UnderpostRelease.API.build('3.3.0', { dryRun: true });

      expect(commands.length).to.equal(0);
    });

    it('defaults to the version already in package.json', async () => {
      stubPackageJson();
      vi.spyOn(fs, 'existsSync').mockReturnValue(false);
      vi.spyOn(fs, 'readdirSync').mockReturnValue([]);

      const result = await UnderpostRelease.API.build(undefined, { dryRun: true });

      expect(result).to.include({ from: '3.2.9', to: '3.2.9' });
    });

    it('aborts the whole release when the template smoke test fails', async () => {
      stubPackageJson();
      vi.spyOn(fs, 'existsSync').mockReturnValue(false);
      vi.spyOn(fs, 'readdirSync').mockReturnValue([]);
      vi.spyOn(fs, 'removeSync').mockImplementation(() => undefined);
      vi.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);
      vi.spyOn(Ip, 'getLocalIPv4Address').mockReturnValue('10.0.0.8');

      expect(await runTemplateBuild('3.3.0')).to.equal(undefined);
      // The template log is absent, so the runner result is empty and the build
      // must stop before bumpp and before any downstream regeneration.
      expect(bumpped.length).to.equal(0);
      expect(commands).not.to.include('node bin --help');
    });

    it('bumps and regenerates once the template starts cleanly', async () => {
      const envExample = 'DB_HOST=127.0.0.1\nDB_USER=root\nDB_PASSWORD=\nVALKEY_HOST=127.0.0.1\n';
      const writes = new Map();
      vi.spyOn(fs, 'existsSync').mockImplementation((filePath) => `${filePath}`.endsWith('logs/start.js/all.log'));
      vi.spyOn(fs, 'readFileSync').mockImplementation((filePath) => {
        if (`${filePath}` === 'package.json') return JSON.stringify(PACKAGE);
        if (`${filePath}`.endsWith('.env.example')) return envExample;
        if (`${filePath}`.endsWith('all.log')) return 'server listening\n';
        return '';
      });
      vi.spyOn(fs, 'readdirSync').mockReturnValue([]);
      vi.spyOn(fs, 'writeFileSync').mockImplementation((filePath, value) => writes.set(`${filePath}`, value));
      vi.spyOn(Ip, 'getLocalIPv4Address').mockReturnValue('10.0.0.8');

      const result = await runTemplateBuild('3.3.0', {
        mongoHost: 'mongo.fixture.test',
        mongoUser: 'fixture',
        mongoPassword: 'secret',
        valkeyHost: 'valkey.fixture.test',
      });

      expect(result).to.include({ from: '3.2.9', to: '3.3.0', dryRun: false });
      expect(bumpped[0].files).to.deep.equal(['package.json', 'package-lock.json']);
      expect(bumpped[0]).to.include({ release: '3.3.0', commit: false, tag: false, push: false, confirm: false });

      const templateEnv = writes.get('../pwa-microservices-template/.env.example');
      expect(templateEnv).to.include('DB_HOST=mongo.fixture.test');
      expect(templateEnv).to.include('DB_USER=fixture');
      expect(templateEnv).to.include('DB_PASSWORD=secret');
      expect(templateEnv).to.include('VALKEY_HOST=valkey.fixture.test');
      // The example ships 127.0.0.1; the smoke test has to reach the host over
      // the address the containers can route to.
      expect(templateEnv).not.to.include('127.0.0.1');
      expect(templateEnv).to.include('ENABLE_FILE_LOGS=true');

      expect(commands).to.include('node bin --help');
      expect(writes.get('CHANGELOG.md')).to.equal('# Changelog\n\nNo changelog entries found.\n');
      // The template smoke test starts and ends on both engine checkouts without changes.
      expect(gitOperations('discard').map(({ path, force, root }) => [path, force, root])).to.deep.equal([
        ['/home/dd/engine', true, true],
        ['/home/dd/engine/engine-private', true, true],
        ['/home/dd/engine', true, true],
        ['/home/dd/engine/engine-private', true, true],
      ]);
      // The default conf is generated and removed again — leaving it behind
      // makes the next `dd` fan-out build a deploy the release never declared.
      expect(commands.filter((command) => command === 'remove ./engine-private/conf/dd-default').length).to.equal(2);
      // The code graph describes the release tree: it runs once, after every other regeneration.
      expect(result.graph).to.deep.equal({ built: true, version: '0.9.97' });
      expect(graph).toHaveBeenCalledTimes(1);
      expect(graph.mock.invocationCallOrder[0]).to.be.greaterThan(Math.max(...shell.exec.mock.invocationCallOrder));
    });

    it('builds no code graph with --no-graphify', async () => {
      stubStartingTemplate();

      const result = await runTemplateBuild('3.3.0', { graphify: false });

      expect(result).to.include({ dryRun: false, graph: undefined });
      expect(graph).not.toHaveBeenCalled();
    });

    it('fails on a code graph error and names --no-graphify', async () => {
      stubStartingTemplate();
      graph.mockImplementation(() => {
        throw new Error('graphify is not on the PATH: run pipx install --force graphifyy==0.9.97');
      });

      const error = await runTemplateBuild('3.3.0').catch((thrown) => thrown);

      expect(error?.message).to.equal(
        'graphify is not on the PATH: run pipx install --force graphifyy==0.9.97; --no-graphify builds without the code graph',
      );
    });

    it('runs the template smoke test in an isolated environment', async () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(false);
      vi.spyOn(fs, 'readFileSync').mockImplementation((filePath) =>
        `${filePath}` === 'package.json' ? JSON.stringify(PACKAGE) : '',
      );
      vi.spyOn(fs, 'readdirSync').mockReturnValue([]);
      vi.spyOn(fs, 'removeSync').mockImplementation(() => undefined);
      vi.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);
      vi.spyOn(Ip, 'getLocalIPv4Address').mockReturnValue(null);

      await runTemplateBuild('3.3.0');

      const devCommand = commands.find((command) => command.includes('npm run dev'));
      expect(devCommand).to.include('env -i HOME="$HOME" PATH="$PATH"');
      expect(devCommand).to.include('ENABLE_FILE_LOGS=true');
      expect(commands.filter((command) => command.startsWith('node bin run kill')).length).to.equal(8);
    });
  });

  describe('ci', () => {
    it('strips every accepted deploy id prefix down to one repository name', async () => {
      for (const deployId of ['cyberia', 'dd-cyberia', 'engine-cyberia']) {
        commands = [];
        const { triggerCmd } = await UnderpostRelease.API.ci(deployId, 'fixture message');
        expect(triggerCmd, deployId).to.include('/engine-cyberia');
        // `--coverage`: the published source must carry the reports the deploy declares, or
        // every pod started from it serves the unavailable page.
        expect(commands, deployId).to.include("node bin/build 'dd-cyberia' --coverage");
      }
    });

    it('replaces the template git directory with the bare clone of the target repository', async () => {
      await UnderpostRelease.API.ci('core', 'fixture message');
      expect(commands).to.include('remove /home/dd/pwa-microservices-template/.git');
      expect(commands).to.include('move /home/dd/engine-core.git /home/dd/pwa-microservices-template/.git');
      expect(commands).to.include('git config --local core.bare false');
      expect(directories).to.include('/home/dd/pwa-microservices-template');
    });

    it('falls back to the change summary of the latest engine commit when none is passed', async () => {
      gitState.history = [
        { revision: 'a'.repeat(40), shortRevision: 'aaaaaaa', subject: '[cli] generated message', date: '' },
      ];
      const { triggerCmd } = await UnderpostRelease.API.ci('core');
      expect(triggerCmd).to.include("git commit -m '[cli] generated message\n\nChange-Summary: {");
    });

    it('falls back to a generic message when the changelog yields nothing', async () => {
      const { triggerCmd } = await UnderpostRelease.API.ci('core', '   ');
      expect(triggerCmd).to.include("git commit -m 'Update engine-core repository'");
    });

    it('passes the commit message to git as one literal argument', async () => {
      const { triggerCmd } = await UnderpostRelease.API.ci('core', "Quote `x`, $(id) and it's");
      expect(triggerCmd).to.include(`git commit -m 'Quote \`x\`, $(id) and it'\\''s'`);
    });
  });

  describe('pwa', () => {
    it('re-clones, rebuilds and stages the template', async () => {
      const { triggerCmd } = await UnderpostRelease.API.pwa('fixture message');
      expect(gitOperations('clone').map(({ destination, replace }) => [destination, replace])).to.deep.equal([
        ['/home/dd/pwa-microservices-template', true],
      ]);
      expect(commands).to.include('npm run build:template');
      expect(commands).to.include('git add .');
      expect(triggerCmd).to.include("git commit -m 'fixture message'");
    });

    it('falls back to the change summary of the latest engine commit', async () => {
      gitState.history = [
        { revision: 'b'.repeat(40), shortRevision: 'bbbbbbb', subject: '[cli] changelog line', date: '' },
      ];
      const { triggerCmd } = await UnderpostRelease.API.pwa();
      expect(triggerCmd).to.include("git commit -m '[cli] changelog line\n\nChange-Summary: {");
    });

    it('falls back to a generic message', async () => {
      const { triggerCmd } = await UnderpostRelease.API.pwa('');
      expect(triggerCmd).to.include('Update pwa-microservices-template repository');
    });
  });

  describe('deploy', () => {
    it('syncs the secrets, commits and pushes both repositories', async () => {
      const previous = process.env.GITHUB_USERNAME;
      process.env.GITHUB_USERNAME = 'fixture-org';
      try {
        await UnderpostRelease.API.deploy('3.3.0');
        // Host configuration, loaded by domain rather than by a hardcoded env-file path.
        expect(commands).to.include('node bin host load');
        expect(gitOperations('commit').map(({ path, message }) => [path, message])).to.deep.equal([
          [
            '.',
            'ci(package-pwa-microservices-template): ⚙️ New release v:3.3.0\n\n' +
              'Change-Summary: {"schema":1,"source":{},"entries":[{"subject":"New release v:3.3.0"}]}',
          ],
          [
            './engine-private',
            'ci(package-pwa-microservices-template): ⚙️ CI pipeline changes (GitHub Actions, runners, caching)',
          ],
        ]);
        // Each checkout is pushed to the remote its branch tracks.
        expect(gitOperations('push')).to.deep.equal([
          { operation: 'push', path: '.' },
          { operation: 'push', path: './engine-private' },
        ]);
        // A direct push to master publishes nothing: the release dispatches the pipeline with its summary.
        expect(dispatches).to.deep.equal([
          {
            repository: 'fixture-org/engine',
            workflow: 'npmpkg.ci.yml',
            inputs: { change_summary: '{"schema":1,"source":{},"entries":[{"subject":"New release v:3.3.0"}]}' },
          },
        ]);
      } finally {
        if (previous === undefined) delete process.env.GITHUB_USERNAME;
        else process.env.GITHUB_USERNAME = previous;
      }
    });
  });
});

// A document root that was never materialized is what Apache turns into a blanket 403, and the
// 403 carries nothing naming this step — so the branch that skipped provisioning has to be
// distinguishable in the log it leaves behind.
describe('site root provisioning', () => {
  let commands;

  beforeEach(() => {
    commands = [];
    // An unprivileged user: the ownership change of the document root reaches the shell, never the disk.
    vi.spyOn(process, 'getuid').mockReturnValue(1000);
    vi.stubEnv('CI', 'true');
    vi.spyOn(shell, 'exec').mockImplementation((command) => {
      commands.push(command);
      return { code: 0, stdout: '', stderr: '', toString: () => '' };
    });
    vi.spyOn(fs, 'removeSync').mockImplementation(
      (target) => target.endsWith('.tmp') || commands.push(`remove ${target}`),
    );
    vi.spyOn(fs, 'copySync').mockImplementation((from, to) => commands.push(`copy ${from} ${to}`));
    vi.spyOn(fs, 'moveSync').mockImplementation((from, to) => commands.push(`move ${from} ${to}`));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('separates an unresolved conf reference from an unreachable remote', () => {
    vi.mocked(isReachable).mockClear();
    for (const repository of ['', '   ', undefined, null]) {
      const result = UnderpostRepository.API.provisionSiteRoot({
        host: 'www.example.com',
        siteRoot: '/home/dd/netlify_example',
        repository,
      });
      expect(result).to.deep.equal({ accessible: false, cloned: false });
    }
    // The remote was never consulted: an empty reference is a conf fault, not a GitHub one.
    expect(isReachable).not.toHaveBeenCalled();
    expect(commands).to.deep.equal([]);
  });

  it('reports an unreachable remote without touching the document root', () => {
    gitState.reachable = false;
    const existsSync = vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    expect(
      UnderpostRepository.API.provisionSiteRoot({
        host: 'www.example.com',
        siteRoot: '/home/dd/netlify_example',
        repository: 'owner/netlify_example',
      }),
    ).to.deep.equal({ accessible: false, cloned: false });
    expect(gitOperations('clone')).to.deep.equal([]);
    existsSync.mockRestore();
  });

  it('treats an existing checkout as provisioned and leaves it alone', () => {
    vi.spyOn(fs, 'existsSync').mockImplementation((target) => `${target}` === '/home/dd/netlify_example/.git');
    expect(
      UnderpostRepository.API.provisionSiteRoot({
        host: 'www.example.com',
        siteRoot: '/home/dd/netlify_example',
        repository: 'owner/netlify_example',
      }),
    ).to.deep.equal({ accessible: true, cloned: false });
    expect(commands).to.deep.equal([]);
  });

  // The runtime image ships the document-root directories. Reading their existence as
  // "provisioned" skipped the clone on every fresh pod and left Apache serving 403 from a
  // directory nothing would ever populate.
  it('provisions a document root the image shipped but never populated', () => {
    vi.spyOn(fs, 'existsSync').mockImplementation((target) => `${target}` === '/home/dd/netlify_example');
    vi.spyOn(fs, 'mkdirSync').mockImplementation(() => undefined);
    expect(
      UnderpostRepository.API.provisionSiteRoot({
        host: 'www.example.com',
        siteRoot: '/home/dd/netlify_example',
        repository: 'owner/netlify_example',
      }),
    ).to.deep.equal({ accessible: true, cloned: true });
    expect(gitOperations('clone')).to.deep.equal([
      { operation: 'clone', repository: 'owner/netlify_example', destination: '/home/dd/netlify_example.tmp' },
    ]);
    // Copied in, not renamed over: the path can be image-provided or a mount point, and a
    // rename onto one fails where a copy succeeds.
    expect(commands).to.include('copy /home/dd/netlify_example.tmp /home/dd/netlify_example');
    expect(commands.some((command) => command.startsWith('move'))).to.equal(false);
    // The web server user takes the document root: the only step that needs root.
    expect(commands.at(-1)).to.match(/find .*\/home\/dd\/netlify_example.* -xdev -exec chown -h \d+:\d+ /);
  });

  it('renames the clone into place when the document root does not exist at all', () => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    vi.spyOn(fs, 'mkdirSync').mockImplementation(() => undefined);
    expect(
      UnderpostRepository.API.provisionSiteRoot({
        host: 'www.example.com',
        siteRoot: '/home/dd/netlify_example',
        repository: 'owner/netlify_example',
      }),
    ).to.deep.equal({ accessible: true, cloned: true });
    expect(commands).to.include('move /home/dd/netlify_example.tmp /home/dd/netlify_example');
  });
});

describe('CLI documentation', () => {
  const HELP_ROOT = [
    'Usage: underpost [options] [command]',
    'Underpost CI/CD CLI v3.2.9',
    '',
    'Options:',
    '  -V, --version          output the version number',
    '  -h, --help             display help',
    '',
    'Commands:',
    '  cron [options] <deploy-list>   Cron jobs management,',
    '                                 scheduled on the cluster',
    '  site                           Provisions sites',
    '  help [command]                 display help for command',
    '',
  ].join('\n');

  const HELP_CRON = [
    'Usage: underpost cron [options] <deploy-list> <job-list>',
    'Cron jobs management',
    '',
    'Arguments:',
    '  deploy-list            Comma separated deploy ids',
    '',
    'Options:',
    '  --apply                Apply the manifests',
    '',
  ].join('\n');

  const HELP_SITE = [
    'Usage: underpost site [options] [command]',
    'Provisions sites',
    '',
    'Commands:',
    '  create [options] <host>   Creates a site',
    '  help [command]            display help for command',
    '',
  ].join('\n');

  const HELP_SITE_CREATE = [
    'Usage: underpost site create [options] <host>',
    'Creates a site',
    '',
    'Arguments:',
    '  host                   Site hostname',
    '',
  ].join('\n');

  const HELP = {
    'node bin --help': HELP_ROOT,
    'node bin cron --help': HELP_CRON,
    'node bin site --help': HELP_SITE,
    'node bin site create --help': HELP_SITE_CREATE,
  };

  afterEach(() => vi.restoreAllMocks());

  it('renders the command index and per command reference from commander help', () => {
    const written = new Map();
    vi.spyOn(shell, 'exec').mockImplementation((command) => {
      const stdout = HELP[command] ?? '';
      return { code: 0, stdout, stderr: '', toString: () => stdout };
    });
    vi.spyOn(fs, 'readFileSync').mockReturnValue(
      ['# Engine v3.2.9', '<!-- cli-index-start -->', 'stale', '<!-- cli-index-end -->', 'tail'].join('\n'),
    );
    vi.spyOn(fs, 'writeFileSync').mockImplementation((filePath, value) => written.set(`${filePath}`, `${value}`));

    buildCliDoc('3.2.9', '3.3.0');

    const cliHelp = written.get('./CLI-HELP.md');
    // One title, so the generated reference is a document of the Nexodev domain like any other.
    expect(cliHelp).to.include('# Underpost CLI');
    expect(cliHelp).to.include('> Underpost CI/CD CLI v3.3.0');
    expect(cliHelp).to.include('| [`cron`](#underpost-cron) | Cron jobs management, scheduled on the cluster |');
    expect(cliHelp).to.include('## underpost cron');
    expect(cliHelp).to.include('### Arguments');
    expect(cliHelp).to.include('### Options');
    // The index only lists commands; `help` is commander's own and never a documented one.
    expect(cliHelp).not.to.include('## underpost help');
    expect(written.get('./src/client/public/docs/nexodev/reference/underpost-cli.md')).to.equal(cliHelp);

    const readme = written.get('./README.md');
    expect(readme).to.include('# Engine v3.3.0');
    expect(readme).to.include('(CLI-HELP.md#underpost-cron)');
    expect(readme).not.to.include('stale');
    expect(readme.endsWith('tail')).to.equal(true);
  });

  it('documents each subcommand in a section of its own', () => {
    const written = new Map();
    vi.spyOn(shell, 'exec').mockImplementation((command) => {
      const stdout = HELP[command] ?? '';
      return { code: 0, stdout, stderr: '', toString: () => stdout };
    });
    vi.spyOn(fs, 'readFileSync').mockReturnValue('# Engine v3.2.9\n');
    vi.spyOn(fs, 'writeFileSync').mockImplementation((filePath, value) => written.set(`${filePath}`, `${value}`));

    buildCliDoc('3.2.9', '3.2.9');

    const cliHelp = written.get('./CLI-HELP.md');
    expect(cliHelp).to.include('### Commands');
    expect(cliHelp).to.include('## underpost site create');
    expect(cliHelp).to.include('**Usage:** `underpost site create [options] <host>`');
    expect(cliHelp).not.to.include('## underpost site help');
  });

  it('leaves a README carrying no CLI index tags alone apart from the version', () => {
    const written = new Map();
    vi.spyOn(shell, 'exec').mockReturnValue({ code: 0, stdout: '', toString: () => '' });
    vi.spyOn(fs, 'readFileSync').mockReturnValue('# Engine v3.2.9\n');
    vi.spyOn(fs, 'writeFileSync').mockImplementation((filePath, value) => written.set(`${filePath}`, `${value}`));

    buildCliDoc('3.2.9', '3.3.0');

    expect(written.get('./README.md')).to.equal('# Engine v3.3.0\n');
  });
});
