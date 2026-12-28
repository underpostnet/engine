import { describe, expect, it } from 'vitest';
import { loadDeployCatalog } from '@underpostnet/runtime/catalog';
import { clusterIpfsFactory, instanceImageFactory } from '../../../packages/underpost-cli/src/server/build/catalog.js';
import { productVersionTargets } from '../../../packages/underpost-cli/src/cli/release.js';
import fs from 'fs-extra';
import dotenv from 'dotenv';
import {
  HOST_ONLY_OWNERS,
  SCOPE_ENTITLEMENTS,
  WORKLOAD_HOST_KEYS,
  configOwnershipFactory,
  scopeCatalogKeys,
  workloadKeyClass,
} from '../../../packages/underpost-cli/src/server/runtime/config-scope.js';

describe('what Cyberia declares to Core', () => {
  it('declares its IPFS node, its development images, its version files and its data release databases', async () => {
    const catalog = await loadDeployCatalog('dd-cyberia');
    expect(clusterIpfsFactory([catalog])).toEqual({ replicas: 1 });
    const development = { environment: 'development', version: 'v5.0.0' };
    expect(instanceImageFactory(catalog, { ...development, instanceId: 'mmo-server' })).toBe(
      'underpost/cyberia-server-dev:v5.0.0',
    );
    expect(instanceImageFactory(catalog, { ...development, instanceId: 'mmo-client' })).toBe(
      'underpost/cyberia-client-dev:v5.0.0',
    );
    expect(instanceImageFactory(catalog, { ...development, environment: 'production', instanceId: 'mmo-server' })).toBe(
      undefined,
    );
    expect(productVersionTargets([{ ...catalog, deployId: 'dd-cyberia' }]).map(({ file }) => file)).toEqual([
      'src/projects/cyberia/readme.md',
      'src/runtime/engine-cyberia/docker-compose.yml',
      'engine-private/conf/dd-cyberia/docker-compose/cyberia/docker-compose.yml',
      'bin/cyberia.js',
    ]);
    expect(scopeCatalogKeys('data-release', catalog.capabilities)).toEqual([
      'DB_NAME_CYBERIA',
      'DB_NAME_CYBERIA_CONTENT',
    ]);
  });

  it('declares exactly the application keys its code reads, and no key without a reader', async () => {
    const { keys } = (await loadDeployCatalog('dd-cyberia')).capabilities.environment;
    expect(keys).toEqual(['CYBERIA_SERVER_API_KEY', 'CYBERIA_SESSION_MODE']);
    // No code, conf or generated file reads it: it stays unclassified and stops a seal.
    expect(workloadKeyClass('CYBERIA_DEFAULT_WORLD_NAME', keys)).toBe('unclassified');
    const example = dotenv.parse(fs.readFileSync('src/runtime/engine-cyberia/compose.env.example', 'utf8'));
    expect(example).not.toHaveProperty('CYBERIA_DEFAULT_WORLD_NAME');
  });

  it('lists the exact keys each instance runtime reads, and stages the engine image from its locked sources', async () => {
    const { environment, build } = (await loadDeployCatalog('dd-cyberia')).capabilities;
    expect(Object.keys(environment.instances)).toEqual(['cyberia-server', 'cyberia-client']);
    expect(environment.instances['cyberia-client']).toEqual([
      'CONTAINER_DEPLOY_ID',
      'CYBERIA_BASE_PATH',
      'CYBERIA_DATA_SERVER_URL',
      'CYBERIA_WS_ORIGIN',
    ]);
    expect(environment.instances['cyberia-server']).toContain('CYBERIA_SERVER_API_KEY');
    expect(build).toEqual({
      strategy: 'project-hook',
      image: 'underpost/engine-cyberia',
      dockerfile: 'src/runtime/engine-cyberia/Dockerfile.staged',
      sources: ['cyberia-deployment', 'cyberia-content'],
      client: 'image',
      resources: { engine: { memory: '5g' }, server: { disk: '4g' }, client: { disk: '4g' } },
      endpoints: expect.any(Array),
    });
    // A connected build reads public dependencies from these kinds of endpoint only.
    expect([...new Set(build.endpoints.map(({ category }) => category))]).toEqual([
      'oci-registry',
      'npm-registry',
      'go-proxy',
      'go-checksum',
      'rpm-repository',
      'tool-archive',
    ]);
    expect(fs.existsSync(build.dockerfile)).toBe(true);
  });

  it('declares its rollout profile and its own CD workflow: Core holds no value of them', async () => {
    const { rollout, cdWorkflow } = (await loadDeployCatalog('dd-cyberia')).capabilities;
    expect(rollout).toEqual({ baselineReplicas: 1, timeoutResponse: '10000ms' });
    expect(cdWorkflow).toBe('.github/workflows/engine-cyberia.cd.yml');
  });

  it('lets no host-only key into an instance pod or a data-release Job', async () => {
    const { capabilities } = await loadDeployCatalog('dd-cyberia');
    const consumers = {
      ...capabilities.environment.instances,
      'data-release': [...SCOPE_ENTITLEMENTS['data-release'], ...scopeCatalogKeys('data-release', capabilities)],
    };
    const hostOnly = Object.entries(consumers).flatMap(([consumer, keys]) =>
      keys
        .filter((key) => !WORKLOAD_HOST_KEYS.includes(key))
        .filter((key) => HOST_ONLY_OWNERS.includes(configOwnershipFactory(key)?.owner))
        .map((key) => `${consumer}: ${key}`),
    );
    expect(hostOnly).toEqual([]);
  });
});
