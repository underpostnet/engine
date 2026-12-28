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

const { STUDIO, PUBLIC, WORLDS } = vi.hoisted(() => ({
  STUDIO: 'http://localhost:4004',
  PUBLIC: 'http://localhost:4006',
  WORLDS: [
    { path: '/', instanceCode: 'root', server: 'http://localhost:8083' },
    { path: '/deep', instanceCode: 'deep', server: 'http://localhost:8093/deep' },
  ],
}));

vi.mock(import('../../../src/projects/cyberia/compose-stack.js'), async (importOriginal) => ({
  ...(await importOriginal()),
  stackAddresses: () => ({
    hosts: { 'studio.cyberiaonline.com': STUDIO, 'www.cyberiaonline.com': PUBLIC },
    dataPlane: 'studio.cyberiaonline.com',
    client: 'http://localhost:8082',
    worlds: WORLDS,
  }),
}));

const { openContentArtifact } = await import('../../../src/projects/cyberia/content/content-artifact.js');
const { STACK_IMAGES } = await import('../../../src/projects/cyberia/compose-stack.js');
const { RELEASE_CONTENT } = await import('../../../src/projects/cyberia/content/release-content.js');
const { universeDefect } = await import('../../../src/api/cyberia-universe/cyberia-universe.service.js');
const {
  LOCAL_RUNTIMES,
  STACK_BUILDER_STAGE,
  STACK_IMAGE_IDS,
  assertDockerStack,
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

  it('takes --docker-stack only in a container of the stack: never on a host, never in a pod', () => {
    const marker = path.join(tempDir('local-stack-marker-'), '.dockerenv');
    const argv = ['content', 'import', '--docker-stack'];
    expect(() => assertDockerStack(argv, { env: {}, marker })).toThrow('only in a container of the Docker stack');
    fs.writeFileSync(marker, '');
    expect(() => assertDockerStack(argv, { env: {}, marker })).not.toThrow();
    for (const flag of ['--docker-stack', '--docker-stack=1'])
      expect(() =>
        assertDockerStack(['content', 'import', flag], { env: { KUBERNETES_SERVICE_HOST: '10.96.0.1' }, marker }),
      ).toThrow('only in a container of the Docker stack');
    expect(() =>
      assertDockerStack(['content', 'import'], { env: { KUBERNETES_SERVICE_HOST: '10.96.0.1' } }),
    ).not.toThrow();
  });

  it('probes Studio, its assets, the content, the website and each world on localhost', () => {
    expect(stackProbes().map(({ url }) => url)).toEqual([
      `${STUDIO}/`,
      `${STUDIO}/assets/ui-icons/bag.png`,
      `${STUDIO}/api/v1/cyberia-content-release/active`,
      `${STUDIO}/api/v1/cyberia-universe/instance/root`,
      `${PUBLIC}/`,
      'http://localhost:8082/',
      'http://localhost:8083/api/v1/health/ready',
      'ws://localhost:8083/ws',
      'http://localhost:8082/deep',
      'http://localhost:8093/deep/api/v1/health/ready',
      'ws://localhost:8093/deep/ws',
    ]);
  });

  it('probes every world of a debug run through its gateway, and changes no other address', () => {
    const docker = stackProbes('docker').map(({ url }) => url);
    expect(stackProbes('debug').map(({ url }) => url)).toEqual(
      docker.map((url) => url.replace('localhost:8093', 'localhost:8083')),
    );
    expect(Object.keys(LOCAL_RUNTIMES)).toEqual(['debug', 'docker']);
  });

  it('accepts a page probe below 400, and names the error of a closed port', async () => {
    const probe = { url: 'http://localhost:8082/' };
    const request = vi.spyOn(globalThis, 'fetch');
    request.mockResolvedValueOnce({ status: 200, ok: true });
    expect(await requestProbe(probe)).toEqual({ status: 200, ok: true });
    request.mockResolvedValueOnce({ status: 502, ok: false });
    expect(await requestProbe(probe)).toEqual({ status: 502, ok: false });
    request.mockRejectedValueOnce(new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }));
    expect(await requestProbe(probe)).toEqual({ status: 'ECONNREFUSED', ok: false });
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
