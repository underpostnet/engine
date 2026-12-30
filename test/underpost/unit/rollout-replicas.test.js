// The pod count of a rollout: one order of sources, and no count when no source names one. The declared profile comes
// from a catalog in a scratch checkout.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import { PLATFORM_RUNTIME_CATALOGS } from '@underpostnet/runtime/catalog';
import {
  declaredReplicas,
  replicasFactory,
  rolloutDeclaration,
} from '../../../packages/underpost-cli/src/server/rollout/scope.js';

const descriptor = (replicas) => ({ rollout: { replicas } });

describe('replicasFactory', () => {
  const sources = {
    explicit: 5,
    descriptor: descriptor(4),
    profile: { replicas: 3, baselineReplicas: 1 },
    serving: 2,
  };

  it('takes the first source that names a count: --replicas, the deployment, the profile, the colour that serves', () => {
    expect(replicasFactory(sources)).toEqual({ replicas: 5, source: '--replicas' });
    expect(replicasFactory({ ...sources, explicit: null })).toEqual({ replicas: 4, source: 'deployment' });
    expect(replicasFactory({ ...sources, explicit: null, descriptor: descriptor(null) })).toEqual({
      replicas: 3,
      source: 'profile',
    });
    expect(replicasFactory({ serving: 2, profile: { baselineReplicas: 1 } })).toEqual({
      replicas: 2,
      source: 'serving-colour',
    });
  });

  it('keeps the pods of the colour that serves on a re-deployment: the baseline is for a first deployment only', () => {
    expect(replicasFactory({ profile: { baselineReplicas: 1 }, serving: 6 })).toEqual({
      replicas: 6,
      source: 'serving-colour',
    });
    expect(replicasFactory({ profile: { baselineReplicas: 1 }, serving: 6, first: true })).toEqual({
      replicas: 1,
      source: 'profile-baseline',
    });
  });

  it('gives no count when no source names one: there is no hidden default', () => {
    expect(replicasFactory({})).toBe(null);
    expect(replicasFactory({ profile: {}, first: true })).toBe(null);
    expect(replicasFactory({ profile: { baselineReplicas: 1 } })).toBe(null);
    expect(replicasFactory({ profile: { baselineReplicas: 1 }, serving: null })).toBe(null);
  });

  it('takes no count that is not a positive integer', () => {
    for (const count of [0, -1, 1.5, '2', NaN, undefined])
      expect(replicasFactory({ explicit: count, serving: count, descriptor: descriptor(count) }), `${count}`).toBe(
        null,
      );
  });
});

describe('the rollout profile a catalog declares', () => {
  let cwd;
  let scratch;
  const platformCatalog = (capabilities) =>
    fs.outputFileSync(
      PLATFORM_RUNTIME_CATALOGS.nodejs,
      `export default { runtime: 'nodejs', capabilities: ${JSON.stringify(capabilities)} };\n`,
    );

  beforeEach(() => {
    cwd = process.cwd();
    scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-replicas-'));
    process.chdir(scratch);
  });
  afterEach(() => {
    process.chdir(cwd);
    fs.removeSync(scratch);
  });

  it('gives a deployment with no product catalog the profile and the build of the framework', async () => {
    const build = { strategy: 'framework-default', image: 'example/workload', dockerfile: 'Dockerfile', sources: [] };
    platformCatalog({ build, rollout: { baselineReplicas: 2 } });
    expect(await rolloutDeclaration('dd-any')).toEqual({ profile: { baselineReplicas: 2 }, build });
    expect(await declaredReplicas('dd-any')).toBe(2);
  });

  it('takes the count of the profile over its baseline', async () => {
    platformCatalog({ rollout: { baselineReplicas: 1, replicas: 3 } });
    expect(await declaredReplicas('dd-any')).toBe(3);
  });

  it('refuses a manifest with no count when the catalog declares no profile', async () => {
    platformCatalog({});
    expect(await rolloutDeclaration('dd-any')).toEqual({ profile: {}, build: null });
    await expect(declaredReplicas('dd-any')).rejects.toMatchObject({
      expected: true,
      message: 'dd-any takes --replicas <n>: its catalog declares no rollout profile',
    });
  });
});
