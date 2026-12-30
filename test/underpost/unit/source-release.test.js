import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { load } from 'js-yaml';
import Underpost from '../../../packages/underpost-cli/src/index.js';
import {
  RELEASE_PROFILES,
  SOURCE_CHANNELS,
  assertReleaseId,
  assertSourceChannel,
  assertSourceRevision,
} from '@underpostnet/runtime/release';
import { channelRepository } from '@underpostnet/runtime/repository';
import {
  releaseJobManifestFactory,
  releaseJobName,
} from '../../../packages/underpost-cli/src/server/release/release-job.js';
import { podSchedulingFactory } from '../../../packages/underpost-cli/src/server/runtime/pod-scheduling.js';

const hostLib = new URL('../../../deploy/lib/host.sh', import.meta.url).pathname;

describe('source channels', () => {
  it('resolve a product repository to itself on public and to its private counterpart on private', () => {
    expect(SOURCE_CHANNELS).toEqual(['public', 'private']);
    expect(Underpost.repo.sourceRepoFactory('underpostnet/cyberia-content')).toBe('underpostnet/cyberia-content');
    expect(Underpost.repo.sourceRepoFactory('underpostnet/cyberia-audio', 'private')).toBe(
      'underpostnet/cyberia-audio-private',
    );
  });

  it('resolve the Core and Builder package projections to their own private repositories', () => {
    expect(channelRepository('underpostnet/underpost', 'private')).toBe('underpostnet/underpost-private');
    expect(channelRepository('underpostnet/pwa-builder', 'private')).toBe('underpostnet/pwa-builder-private');
    expect(channelRepository('underpostnet/pwa-builder')).toBe('underpostnet/pwa-builder');
    expect(() => channelRepository('pwa-builder', 'private')).toThrow(/owner\/name/);
  });

  it('refuse an unknown channel and a private counterpart given as the public repository', () => {
    expect(() => Underpost.repo.sourceRepoFactory('underpostnet/cyberia-content', 'staging')).toThrow(
      /Invalid source channel/,
    );
    expect(() => Underpost.repo.sourceRepoFactory('underpostnet/cyberia-content-private', 'private')).toThrow(
      /private counterpart/,
    );
    expect(() => assertSourceChannel('test')).toThrow(/public or private/);
  });

  it('keep the engine on its own mirror pair, resolved without the CLI', () => {
    const engine = (channel) =>
      execFileSync('bash', ['-c', `source "${hostLib}"; engine_source_repo dd-cyberia ${channel}`], {
        encoding: 'utf8',
      });
    expect(engine('public')).toBe('underpostnet/engine-cyberia');
    expect(engine('private')).toBe('underpostnet/engine-cyberia-private');
    for (const channel of SOURCE_CHANNELS)
      expect(`underpostnet/${Underpost.repo.engineSourceRepoFactory('dd-cyberia', channel)}`).toBe(engine(channel));
    expect(() => Underpost.repo.engineSourceRepoFactory('dd-cyberia', 'staging')).toThrow(/public or private/);
    expect(() =>
      execFileSync('bash', ['-c', `source "${hostLib}"; engine_source_repo dd-cyberia staging`], { stdio: 'pipe' }),
    ).toThrow();
  });
});

describe('release identity', () => {
  it('takes only an exact source revision', () => {
    const revision = 'a'.repeat(40);
    expect(assertSourceRevision(` ${revision} `)).toBe(revision);
    for (const value of ['main', 'HEAD', 'a'.repeat(12), 'A'.repeat(40)])
      expect(() => assertSourceRevision(value)).toThrow(/exact 40-character/);
  });

  it('takes release ids that name a database and a Job', () => {
    expect(assertReleaseId(' v3-4-5-8b4d643-04f978b0 ')).toBe('v3-4-5-8b4d643-04f978b0');
    for (const id of ['', 'Upper', 'has space', 'v3.4.5', 'a'.repeat(49)]) expect(() => assertReleaseId(id)).toThrow();
  });

  it('names the four release profiles', () => {
    expect(Object.keys(RELEASE_PROFILES)).toEqual([
      'application-release',
      'data-release',
      'container-release',
      'source-sync',
      'package-release',
    ]);
  });
});

describe('the Release Job', () => {
  const manifest = (params = {}) =>
    load(
      releaseJobManifestFactory({
        name: 'dd-x-release-v1-abc',
        image: 'engine:1',
        argv: ['bin/x', 'build', 'v1-abc'],
        secretName: 'dd-x-production-data-release',
        variables: { NODE_ENV: 'production' },
        deployId: 'dd-x',
        releaseId: 'v1-abc',
        scheduling: podSchedulingFactory({ hostnames: ['node-1'] }),
        storePath: '/store',
        ...params,
      }),
    );

  it('runs one product command once, with one Secret, as its workload, and reads the release store read only', () => {
    const job = manifest();
    expect(job.kind).toBe('Job');
    expect(job.spec.backoffLimit).toBe(0);
    const pod = job.spec.template.spec;
    expect(pod.restartPolicy).toBe('Never');
    expect(pod.serviceAccountName).toBe('dd-x-release');
    expect(pod.automountServiceAccountToken).toBe(false);
    expect(pod.affinity).toEqual(podSchedulingFactory({ hostnames: ['node-1'] }).affinity);
    expect(pod.initContainers).toBeUndefined();
    const [container] = pod.containers;
    expect(container.envFrom).toEqual([{ secretRef: { name: 'dd-x-production-data-release' } }]);
    expect(container.env).toEqual([
      { name: 'NODE_ENV', value: 'production' },
      { name: 'UNDERPOST_RELEASE_STORE', value: '/store' },
    ]);
    expect(container.command).toEqual([
      '/bin/sh',
      '-c',
      'rm -f .env && exec node "$@"',
      'release-job',
      'bin/x',
      'build',
      'v1-abc',
    ]);
    expect(container.volumeMounts[0]).toEqual({ name: 'release-store', mountPath: '/store', readOnly: true });
    expect(container.volumeMounts.every(({ readOnly }) => readOnly)).toBe(true);
    expect(pod.volumes[0].hostPath).toEqual({ path: '/store', type: 'Directory' });
  });

  it('gives its command to node as arguments that no shell parses, and refuses a Job without a command or Secret', () => {
    const argv = ['bin/x', 'build', '"$(id -u)";', 'a b'];
    const [, , script, name, ...rest] = manifest({ argv, stage: true }).spec.template.spec.containers[0].command;
    expect(script).toMatch(/&& rm -f \.env && exec node "\$@"$/);
    expect(script).not.toContain('build');
    expect([name, ...rest]).toEqual(['release-job', ...argv]);
    expect(() => manifest({ argv: [] })).toThrow(/needs argv/);
    expect(() => manifest({ secretName: '' })).toThrow(/needs secretName/);
  });

  it('names each run of a release with a valid, unique Job name', () => {
    const long = releaseJobName({ deployId: 'dd-cyberia', releaseId: 'v3-4-5-8b4d643-04f978b0', now: 1 });
    expect(long.length).toBeLessThanOrEqual(63);
    expect(long).toMatch(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/);
    expect(releaseJobName({ deployId: 'dd-x', releaseId: 'r1', now: 1 })).not.toBe(
      releaseJobName({ deployId: 'dd-x', releaseId: 'r1', now: 2 }),
    );
  });
});
