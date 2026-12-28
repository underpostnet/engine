// The execution contexts of a release plan: a product that declares no host operation gets none, one that does gets one
// context bound to its source, configuration, lockfile, toolchain and limits, and a changed input changes the plan.

import { describe, expect, it } from 'vitest';
import { catalogCapabilityProblems } from '@underpostnet/runtime/catalog';
import {
  releaseContextProblems,
  releaseContextsFactory,
} from '../../../packages/underpost-cli/src/server/release/release-context.js';
import { dependencyPolicyOf } from '../../../packages/underpost-cli/src/server/release/dependency-policy.js';

const commit = (c) => c.repeat(40);
const policy = dependencyPolicyOf({
  capabilities: { build: { endpoints: [{ host: 'registry.npmjs.org', category: 'npm-registry' }] } },
});
const toolchain = { node: 'v24.15.0', npm: '11.6.2', platform: 'linux-x64' };
const sources = {
  workload: { repository: 'o/engine-x-private', commit: commit('a'), tree: commit('b') },
  workloadConfig: { repository: 'o/engine-x-config-private', commit: commit('c'), tree: commit('d') },
};
const manifestOf = (dependencies) => JSON.stringify({ name: 'x', dependencies });
const lockfileOf = (dependencies, host = 'registry.npmjs.org') =>
  JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { dependencies },
      ...Object.fromEntries(
        Object.keys(dependencies).map((name) => [
          `node_modules/${name}`,
          { version: '1.0.0', resolved: `https://${host}/${name}.tgz`, integrity: 'sha512-x' },
        ]),
      ),
    },
  });
const installation = { manifest: manifestOf({ kit: '1.0.0' }), lockfile: lockfileOf({ kit: '1.0.0' }) };
const capabilities = {
  commands: { check: 'product.local', 'content load': 'db.change' },
  releaseGroup: { components: ['data'] },
  hostOperations: {
    'check-domains': { command: ['check', '--env', 'production'], component: 'engine', values: ['PORT'] },
    'check-data': { command: ['check'], component: 'content', presence: ['SERVICE_KEY'] },
  },
};
const catalog = { runtime: 'express', packageName: 'x', packageBin: { x: 'bin/index.js' }, capabilities };
const contextsOf = (overrides = {}) =>
  releaseContextsFactory({
    ...{ deployId: 'dd-x', catalog, components: [{ component: 'engine' }], sources, installation },
    ...{ policy, toolchain, node: 'control', ...overrides },
  });
const planOf = (executionContexts, lockfile = executionContexts[0]?.lockfile) => ({
  ...{ deployId: 'dd-x', sources, executionContexts },
  dependencies: {
    policy,
    toolchain: { ...toolchain, podman: 'podman 5' },
    lockfiles: [{ path: 'workload/package-lock.json', sha256: lockfile }],
  },
});

describe('the execution contexts of a release plan', () => {
  it('are none for a product with no host operation, whatever its configuration holds', () => {
    const plain = { runtime: 'express', capabilities: { releaseGroup: { components: [] } } };
    expect(contextsOf({ catalog: plain, installation: { manifest: null, lockfile: null } })).toEqual([]);
    expect(releaseContextProblems(planOf([]))).toEqual([]);
  });

  it('hold the operations of the components the release carries, and every input of their install', () => {
    const contexts = contextsOf();
    expect(contexts).toHaveLength(1);
    expect(contexts[0]).toMatchObject({
      ...{ contextId: 'dd-x-host', product: 'dd-x', adapter: 'x', runtime: 'express', node: 'control', packages: 1 },
      ...{ isolation: 'transient-unit', privileges: 'none', network: { install: 'dependency-policy', run: 'none' } },
      source: { commit: commit('a'), tree: commit('b') },
      configuration: { commit: commit('c'), tree: commit('d'), path: 'conf/dd-x' },
      ...{ toolchain, policy: policy.revision },
      operations: [
        {
          ...{ name: 'check-domains', component: 'engine', values: ['PORT'], presence: [] },
          argv: ['bin/x', 'check', '--env', 'production'],
        },
      ],
    });
    expect(releaseContextProblems(planOf(contexts))).toEqual([]);
  });

  it('refuse a product whose lockfile is absent, inconsistent or outside the dependency policy', () => {
    expect(() => contextsOf({ installation: { ...installation, lockfile: null } })).toThrow(
      /engine-x-private holds no package.json and package-lock.json: check-domains/,
    );
    expect(() =>
      contextsOf({ installation: { ...installation, manifest: manifestOf({ kit: '1.0.0', late: '2.0.0' }) } }),
    ).toThrow(/the lockfile dependencies differ from the manifest/);
    expect(() =>
      contextsOf({ installation: { ...installation, lockfile: lockfileOf({ kit: '1.0.0' }, 'mirror.test') } }),
    ).toThrow(/packages resolve from mirror.test, outside the policy/);
  });

  it('are refused when an input is not the one the plan binds', () => {
    const [context] = contextsOf();
    const problemsOf = (changed) => releaseContextProblems(planOf([{ ...context, ...changed }], context.lockfile));
    const at = 'context dd-x-host: ';
    expect(problemsOf({ source: { commit: commit('e'), tree: commit('b') } })).toEqual([
      `${at}its source is not the workload source of the plan`,
    ]);
    expect(problemsOf({ lockfile: 'f'.repeat(64) })).toEqual([`${at}its lockfile is no lockfile of the plan`]);
    expect(problemsOf({ toolchain: { ...toolchain, node: 'v22.0.0' } })).toEqual([
      `${at}its toolchain is not the toolchain of the plan`,
    ]);
    expect(problemsOf({ privileges: 'root', isolation: 'none', operations: [] })).toEqual([
      `${at}isolation none is unknown`,
      `${at}it asks for a privilege`,
      `${at}no operation`,
    ]);
    expect(problemsOf({ product: 'dd-y' })).toEqual([`${at}it belongs to dd-y, not to dd-x`]);
    expect(releaseContextProblems(planOf([context, context]))).toEqual([`${at}no unique id`]);
  });
});

describe('the hostOperations capability', () => {
  const problemsOf = (hostOperations) => catalogCapabilityProblems({ ...capabilities, hostOperations });

  it('takes the local commands of the product CLI', () => {
    expect(problemsOf(capabilities.hostOperations)).toEqual([]);
  });

  it('refuses a command that is not local, an unknown one, a shell word and a key that is no environment key', () => {
    expect(problemsOf({ load: { command: ['content', 'load'], component: 'engine' } })).toEqual([
      'hostOperations.load.command is no product.local command of the catalog',
    ]);
    expect(problemsOf({ other: { command: ['absent'], component: 'engine' } })).toEqual([
      'hostOperations.other.command is no product.local command of the catalog',
    ]);
    expect(problemsOf({ check: { command: ['check', '$(id)'], component: '' } })).toEqual([
      'hostOperations.check.component is not a component name',
      'hostOperations.check.command is not a list of command words',
    ]);
    expect(problemsOf({ check: { command: ['check'], component: 'engine', values: ['port'] } })).toEqual([
      'hostOperations.check.values port is not an environment key',
    ]);
  });
});
