import { describe, it, expect } from 'vitest';
import {
  REPOSITORY_ROLES,
  WORKLOAD_REPOSITORY_NAMES,
  assertWorkloadId,
  channelRepository,
  confIdFactory,
  configRepoFactory,
  engineSourceRepoFactory,
  parseRepositoryName,
  publicationBranch,
  repositoryName,
} from '@underpostnet/runtime/repository';

const IDS = ['core', 'cyberia', 'static', 'prototype', 'test'];

/** The engine-family repositories of the five PWA workloads, by role. */
const NAMES = {
  'workload-source': IDS.map((id) => `engine-${id}`),
  'private-source-channel': IDS.map((id) => `engine-${id}-private`),
  'workload-config': IDS.map((id) => `engine-${id}-config-private`),
  'package-projection': ['engine-ghpkg-cyberia'],
};

describe('repository roles', () => {
  it('name each engine-family role once, with a role the catalog knows', () => {
    expect(Object.keys(REPOSITORY_ROLES)).toEqual([
      'canonical-monorepo',
      'product-projection',
      'organization-mirror',
      'private-source-channel',
      'workload-source',
      'workload-config',
      'package-projection',
      'deployment-product',
      'control-plane-source',
    ]);
    for (const role of Object.keys(WORKLOAD_REPOSITORY_NAMES)) expect(REPOSITORY_ROLES).toHaveProperty(role);
    expect(new Set(Object.values(WORKLOAD_REPOSITORY_NAMES)).size).toBe(Object.keys(WORKLOAD_REPOSITORY_NAMES).length);
  });

  it('parse every workload repository to its role and id, and compose it back', () => {
    for (const [role, names] of Object.entries(NAMES))
      for (const name of names) {
        const parsed = parseRepositoryName(`underpostnet/${name}.git`);
        expect(parsed, name).toEqual({ name, role, id: parsed.id });
        expect(repositoryName({ role, id: parsed.id }), name).toBe(name);
      }
    expect(parseRepositoryName('engine-test-private')).toEqual({
      name: 'engine-test-private',
      role: 'private-source-channel',
      id: 'test',
    });
    expect(parseRepositoryName('engine-test-config-private')).toMatchObject({ role: 'workload-config', id: 'test' });
  });

  it('give the engine and its shared configuration no workload id', () => {
    expect(parseRepositoryName('engine')).toEqual({ name: 'engine', role: 'canonical-monorepo', id: '' });
    expect(parseRepositoryName('https://github.com/underpostnet/engine-private.git')).toEqual({
      name: 'engine-private',
      role: 'workload-config',
      id: '',
    });
    expect(repositoryName({ role: 'canonical-monorepo' })).toBe('engine');
    expect(repositoryName({ role: 'workload-config' })).toBe('engine-private');
    expect(() => repositoryName({ role: 'private-source-channel' })).toThrow(/engine has no private-source-channel/);
  });

  it('give the private control-plane source its own role, never a workload private source', () => {
    expect(parseRepositoryName('git@github.com:underpostnet/engine-control-private.git')).toEqual({
      name: 'engine-control-private',
      role: 'control-plane-source',
      id: '',
    });
    expect(repositoryName({ role: 'control-plane-source' })).toBe('engine-control-private');
    expect(confIdFactory('engine-control-private')).toBe('');
    expect(() => assertWorkloadId('control')).toThrow(/Invalid workload id/);
  });

  it('publish to the default branch of a role, or to a valid branch channel the operator names', () => {
    expect(publicationBranch('control-plane-source')).toBe('main');
    expect(publicationBranch('workload-config', 'release/cyberia-x')).toBe('release/cyberia-x');
    for (const invalid of ['-x', 'a..b', 'a b', 'x.lock', 'x/', 'a:b'])
      expect(() => publicationBranch('private-source-channel', invalid)).toThrow(/not a valid branch name/);
    expect(() => publicationBranch('canonical-monorepo', 'main')).toThrow(/takes no private publication/);
  });

  it('give a product name its channel only: the catalog declares its role', () => {
    expect(parseRepositoryName('underpostnet/cyberia-server')).toEqual({
      name: 'cyberia-server',
      product: 'cyberia-server',
      channel: 'public',
    });
    expect(parseRepositoryName('underpost-private')).toEqual({
      name: 'underpost-private',
      role: 'private-source-channel',
      product: 'underpost',
      channel: 'private',
    });
    expect(repositoryName({ role: 'private-source-channel', name: 'cyberia-server' })).toBe('cyberia-server-private');
    for (const role of ['product-projection', 'organization-mirror', 'deployment-product'])
      expect(() => repositoryName({ role, name: 'underpost' }), role).toThrow(/no name pattern/);
    expect(() => repositoryName({ role: 'private-source-channel', name: 'engine-x' })).toThrow(/Invalid product/);
    expect(() => repositoryName({ role: 'mirror', id: 'x' })).toThrow(/Unknown repository role/);
  });

  it('refuse a workload id that would make one role read as another', () => {
    for (const id of ['core', 'cyberia', 'shop-2', 'test', 'test-shop']) expect(assertWorkloadId(id)).toBe(id);
    for (const id of [
      '',
      'Shop',
      'engine',
      'private',
      'config',
      'ghpkg',
      'control',
      'ghpkg-x',
      'x-private',
      'x-config',
    ])
      expect(() => assertWorkloadId(id), id).toThrow(/Invalid workload id/);
    expect(() => parseRepositoryName('engine-')).toThrow(/names no repository/);
    expect(() => parseRepositoryName('engine-ghpkg')).toThrow(/matches no engine repository role/);
  });
});

describe('repository factories', () => {
  it('reduce a deploy id or any repository of a workload to its id', () => {
    for (const reference of [
      'dd-cyberia',
      'engine-cyberia',
      'underpostnet/engine-cyberia-private',
      'https://github.com/underpostnet/engine-cyberia-config-private.git',
      'engine-ghpkg-cyberia',
    ])
      expect(confIdFactory(reference), reference).toBe('cyberia');
    expect(confIdFactory('engine')).toBe('');
    expect(confIdFactory('engine-private')).toBe('');
    expect(confIdFactory('static')).toBe('static');
    expect(confIdFactory('static-private')).toBe('static');
  });

  it('name the engine source of each channel and the configuration repository', () => {
    expect(engineSourceRepoFactory('dd-core')).toBe('engine-core');
    expect(engineSourceRepoFactory('dd-core', 'private')).toBe('engine-core-private');
    expect(engineSourceRepoFactory('engine-private', 'private')).toBe('engine');
    expect(() => engineSourceRepoFactory('dd-core', 'staging')).toThrow(/public or private/);
    expect(configRepoFactory('dd-core')).toBe('engine-core-config-private');
    expect(configRepoFactory('engine-core-private')).toBe('engine-core-config-private');
    expect(configRepoFactory('')).toBe('engine-private');
  });

  it('give a product repository its private counterpart, and refuse an engine-family one', () => {
    expect(channelRepository('underpostnet/cyberia-server')).toBe('underpostnet/cyberia-server');
    expect(channelRepository('underpostnet/cyberia-server', 'private')).toBe('underpostnet/cyberia-server-private');
    expect(channelRepository('underpostnet/underpost', 'private')).toBe('underpostnet/underpost-private');
    expect(() => channelRepository('underpostnet/cyberia-server-private', 'private')).toThrow(/private counterpart/);
    for (const slug of ['underpostnet/engine', 'underpostnet/engine-cyberia', 'underpostnet/engine-private'])
      expect(() => channelRepository(slug, 'private'), slug).toThrow(/resolve an engine source/);
    expect(() => channelRepository('cyberia-server')).toThrow(/give owner\/name/);
  });
});
