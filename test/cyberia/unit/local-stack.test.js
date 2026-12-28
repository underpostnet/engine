import { describe, it, expect, vi, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import Underpost from '../../../packages/underpost-cli/src/index.js';

vi.mock(import('../../../src/projects/cyberia/content/content-artifact.js'), async (importOriginal) => ({
  ...(await importOriginal()),
  openContentArtifact: vi.fn(),
}));

vi.mock(import('@underpostnet/runtime/config'), async (importOriginal) => ({
  ...(await importOriginal()),
  readConfInstances: vi.fn(() => [{ runtime: 'cyberia-server', redirect: 'https://www.game.test', servicePaths: [] }]),
}));

const { openContentArtifact } = await import('../../../src/projects/cyberia/content/content-artifact.js');
const { STACK_IMAGES } = await import('../../../src/projects/cyberia/compose-stack.js');
const { RELEASE_CONTENT } = await import('../../../src/projects/cyberia/content/release-content.js');
const { CYBERIA_PUBLIC_HOST, CYBERIA_STUDIO_HOST } =
  await import('../../../src/projects/cyberia/stack/domain-ownership.js');
const { universeDefect } = await import('../../../src/api/cyberia-universe/cyberia-universe.service.js');
const {
  STACK_BUILDER_STAGE,
  STACK_IMAGE_IDS,
  assertStackImages,
  assertStackSource,
  engineCloneArgs,
  localImage,
  localImageEnv,
  requestProbe,
  stackProbes,
  stackUniverse,
  stageLocalEngineSource,
} = await import('../../../src/projects/cyberia/stack/local-stack.js');

const hostLib = new URL('../../../deploy/lib/host.sh', import.meta.url).pathname;

const scratch = [];
const tempDir = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratch.push(dir);
  return dir;
};

/** A git working tree with one tracked, one untracked, one ignored and one deleted tracked file. */
const workingTree = (name) => {
  const root = tempDir(`local-stack-${name}-`);
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
  git('init', '-q');
  fs.outputFileSync(path.join(root, '.gitignore'), 'ignored.txt\n');
  fs.outputFileSync(path.join(root, 'tracked/file.txt'), `${name} tracked`);
  fs.outputFileSync(path.join(root, 'deleted.txt'), 'gone');
  git('add', '.');
  fs.removeSync(path.join(root, 'deleted.txt'));
  fs.outputFileSync(path.join(root, 'untracked.txt'), `${name} untracked`);
  fs.outputFileSync(path.join(root, 'ignored.txt'), 'private');
  return root;
};

afterEach(() => {
  for (const dir of scratch.splice(0)) fs.removeSync(dir);
  vi.mocked(openContentArtifact).mockReset();
  vi.restoreAllMocks();
});

describe('the local stack', () => {
  it('takes a local or a clone source', () => {
    expect(assertStackSource('local')).toBe('local');
    expect(assertStackSource('clone')).toBe('clone');
    expect(() => assertStackSource('remote')).toThrow('--source is local or clone, not "remote"');
  });

  it('builds every stack image unless some are named', () => {
    expect(assertStackImages([])).toEqual(['engine-cyberia', 'cyberia-server', 'cyberia-client']);
    expect(assertStackImages(['cyberia-client'])).toEqual(['cyberia-client']);
    expect(() => assertStackImages(['cyberia-portal'])).toThrow('cyberia-portal: not a stack image');
  });

  it('runs compose on the image each build names', () => {
    const env = localImageEnv();
    expect(Object.keys(env)).toHaveLength(2 * STACK_IMAGE_IDS.length);
    for (const [id, prefix] of Object.entries(STACK_IMAGES)) {
      const { name, repository, tag } = localImage(id);
      // Podman stores a local build as `localhost/<name>`, which is what Docker loads.
      expect(`localhost/${name}`).toBe(`${repository}:${tag}`);
      expect(env[`${prefix}_IMAGE`]).toBe(repository);
      expect(env[`${prefix}_TAG`]).toBe(Underpost.version);
    }
  });

  it('keeps one builder cache tag for each image, whatever the version', () => {
    expect(STACK_BUILDER_STAGE).toBe('builder');
    for (const id of STACK_IMAGE_IDS) expect(localImage(id).builder).toBe(`${id}-dev:builder`);
    for (const id of STACK_IMAGE_IDS) {
      const dockerfile = fs.readFileSync(`./src/runtime/${id}/Dockerfile.dev`, 'utf8');
      expect(dockerfile, id).toMatch(new RegExp(`^FROM \\S+ AS ${STACK_BUILDER_STAGE}$`, 'm'));
    }
  });

  it.each(['public', 'private'])('clones the %s channel from the repositories a deploy fetches', (channel) => {
    const args = engineCloneArgs({
      channel,
      deploymentRepository: 'underpostnet/cyberia-deployment',
      contentRepository: 'underpostnet/cyberia-content',
    });
    const engine = execFileSync('bash', ['-c', `source "${hostLib}"; engine_source_repo dd-cyberia ${channel}`], {
      encoding: 'utf8',
    });
    const mirror = channel === 'private' ? '-private' : '';
    expect(args).toEqual({
      CYBERIA_SOURCE: 'clone',
      ENGINE_REPOSITORY: engine,
      DEPLOYMENT_REPOSITORY: `underpostnet/cyberia-deployment${mirror}`,
      CONTENT_REPOSITORY: `underpostnet/cyberia-content${mirror}`,
    });
  });

  it('probes the engine, the seeded universe, both websites and each world through the gateway names', () => {
    const probes = stackProbes();
    expect(probes).toHaveLength(4 + 4 * RELEASE_CONTENT.instances.length);
    expect(probes.map(({ url }) => url)).toEqual(
      expect.arrayContaining([
        `http://${CYBERIA_STUDIO_HOST}/`,
        `http://${CYBERIA_PUBLIC_HOST}/`,
        'http://engine-cyberia/api/v1/cyberia-content-release/active',
        `http://engine-cyberia/api/v1/cyberia-universe/instance/${RELEASE_CONTENT.instances[0].instanceCode}`,
        'http://cyberia-client/',
        'http://cyberia-server/api/v1/health/ready',
        `http://cyberia-client${RELEASE_CONTENT.instances[1].path}/`,
        `http://cyberia-server${RELEASE_CONTENT.instances[1].path}/api/v1/health/ready`,
        'ws://cyberia-server/ws',
        `ws://cyberia-server${RELEASE_CONTENT.instances[1].path}/ws`,
      ]),
    );
    expect(probes.filter(({ location }) => location)).toEqual(
      RELEASE_CONTENT.instances.map(({ path: world, instanceCode }) => ({
        name: `cyberia-server redirect ${instanceCode}`,
        url: `http://cyberia-server${world === '/' ? '' : world}/`,
        location: 'http://www.game.test/',
      })),
    );
  });

  it('accepts a redirect probe only at its location, and a page probe below 400', async () => {
    const answer = (status, location) =>
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({ status, headers: new Headers(location ? { location } : {}) });
    const redirect = { url: 'http://cyberia-server/', location: 'http://www.game.test/' };
    answer(301, 'http://www.game.test/');
    expect(await requestProbe(redirect)).toEqual({ status: 301, ok: true });
    expect(fetch).toHaveBeenLastCalledWith(redirect.url, expect.objectContaining({ redirect: 'manual' }));
    answer(301, 'http://other.test/');
    expect((await requestProbe(redirect)).ok).toBe(false);
    answer(200);
    expect((await requestProbe(redirect)).ok).toBe(false);
    expect((await requestProbe({ url: 'http://cyberia-client/' })).ok).toBe(true);
    answer(502);
    expect((await requestProbe({ url: 'http://cyberia-client/' })).ok).toBe(false);
  });

  it('seeds one valid universe of the release worlds, each linked both ways to the world at /', () => {
    const universe = stackUniverse();
    const [root, ...others] = RELEASE_CONTENT.instances.map(({ instanceCode }) => instanceCode);
    expect(universeDefect(universe)).toBe('');
    expect(universe.instances.map(({ instanceCode }) => instanceCode)).toEqual([root, ...others]);
    expect(universe.links).toEqual(
      others.map((target) => ({ sourceInstanceCode: root, targetInstanceCode: target, bidirectional: true })),
    );
  });

  it('stages the working trees, the content sources among them, and the content artifact of the workspace', () => {
    const context = tempDir('local-stack-context-');
    fs.outputFileSync(path.join(context, 'source/stale.txt'), 'old');
    const contentRoot = workingTree('content');
    fs.outputFileSync(path.join(contentRoot, '.gitignore'), 'ignored.txt\ndist/\n');
    fs.outputFileSync(path.join(contentRoot, 'dist/manifest.json'), '{}');

    const source = stageLocalEngineSource({
      context,
      engineRoot: workingTree('engine'),
      deploymentRoot: workingTree('deployment'),
      contentRoot,
    });

    expect(vi.mocked(openContentArtifact)).toHaveBeenCalledWith(contentRoot);
    expect(source).toBe(path.join(context, 'source'));
    const files = (dir) => fs.readdirSync(path.join(source, dir), { recursive: true }).sort();
    expect(files('engine')).toEqual(['.gitignore', 'tracked', 'tracked/file.txt', 'untracked.txt']);
    expect(fs.readFileSync(path.join(source, 'cyberia-deployment/untracked.txt'), 'utf8')).toBe('deployment untracked');
    expect(files('cyberia-content')).toEqual([
      '.gitignore',
      'dist',
      'dist/manifest.json',
      'tracked',
      'tracked/file.txt',
      'untracked.txt',
    ]);
    expect(fs.existsSync(path.join(source, 'stale.txt'))).toBe(false);
  });

  it('stages nothing from a content artifact that does not open', () => {
    vi.mocked(openContentArtifact).mockImplementation(() => {
      throw new Error('No content artifact');
    });
    const context = tempDir('local-stack-context-');
    expect(() =>
      stageLocalEngineSource({ context, engineRoot: '.', deploymentRoot: '.', contentRoot: context }),
    ).toThrow('No content artifact');
    expect(fs.existsSync(path.join(context, 'source'))).toBe(false);
  });
});
