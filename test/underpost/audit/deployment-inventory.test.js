// The deployment and CD inventory is complete: each route, deployment and instance family has its CD workflow, one CD
// identity, one executor action and an exact grant scope. No workflow reaches a host except through the executor.

import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import {
  deploymentInventory,
  inventoryDefects,
  scriptOperations,
} from '../../../packages/underpost-cli/src/server/release/deployment-inventory.js';
import { instanceTargetsOf } from '../../../packages/underpost-cli/src/server/release/deployment-target.js';
import { loadDeployCatalog } from '../../../packages/underpost-runtime/src/catalog.js';
import { unslicedTree } from '../../support/tree.js';

// The inventory reads the private configuration: only an engine checkout with engine-private holds it.
const withConfiguration = it.skipIf(!unslicedTree || !fs.existsSync('engine-private/deploy/dd.routes'));

/** The CD workflows that reach no host, each with what it does instead. */
const WORKFLOW_ONLY = {
  '.github/workflows/release.cd.yml': 'starts the image build of the engine',
  '.github/workflows/pwa-microservices-template-page.cd.yml': 'publishes the static page of the template',
};

describe('the deployment and CD inventory', () => {
  withConfiguration('has no defect', async () => {
    expect(inventoryDefects(await deploymentInventory())).toEqual([]);
  });

  withConfiguration('maps each route of dd.routes to one active deployment with its CD workflow', async () => {
    const { entries } = await deploymentInventory();
    const routes = fs
      .readFileSync('engine-private/deploy/dd.routes', 'utf8')
      .split(/[\s,]+/)
      .filter(Boolean);
    for (const deployId of routes) {
      const [entry, ...more] = entries.filter(
        (candidate) => candidate.deployId === deployId && candidate.instanceId.startsWith('not-applicable'),
      );
      expect(more, deployId).toEqual([]);
      expect(entry, deployId).toMatchObject({
        routeId: deployId,
        routeStatus: 'active',
        executorAction: 'deploy-target',
        grantScopes: { deployIds: [deployId], environments: ['production'] },
      });
      expect(entry.workflowIdentity.principalId, deployId).toBe(`service:cd-${entry.githubRepository.split('/')[1]}`);
    }
  });

  withConfiguration('deploys each Cyberia instance family with its own identity and instance scope', async () => {
    const { entries } = await deploymentInventory();
    for (const [runtime, instanceId] of [
      ['cyberia-client', 'mmo-client'],
      ['cyberia-server', 'mmo-server'],
    ])
      expect(entries.find((entry) => entry.instanceId === instanceId)).toMatchObject({
        deployId: 'dd-cyberia',
        githubRepository: `underpostnet/${runtime}`,
        workflowFile: `.github/workflows/${runtime}.cd.yml`,
        workflowIdentity: { principalId: `service:cd-${runtime}`, unixUsername: `cd-${runtime}` },
        executorAction: 'deploy-instance',
        executorScript: `deploy/${runtime}/deploy.sh`,
        operationIds: ['run.instance', 'run.instance-promote'],
        grantScopes: { deployIds: ['dd-cyberia'], instanceIds: [instanceId], environments: ['production'] },
        grants: [
          {
            role: 'workload-operator',
            scope: { deployIds: ['dd-cyberia'], environments: ['production'], instanceIds: [instanceId] },
          },
          { role: 'cluster-viewer', scope: { deployIds: ['dd-cyberia'], environments: ['production'] } },
        ],
      });
  });

  withConfiguration(
    'grants each CD identity the roles its request and its scripts need, and no host role',
    async () => {
      const { entries } = await deploymentInventory();
      for (const entry of entries.filter(({ grants }) => Array.isArray(grants))) {
        const label = `${entry.deployId}/${entry.instanceId}`;
        const roles = entry.grants.map(({ role }) => role);
        expect(roles, label).toContain('workload-operator');
        expect(roles, label).not.toContain('host-operator');
        expect(entry.scriptOperationIds, label).not.toContain('run.pull');
        for (const { scope } of entry.grants)
          expect(scope.deployIds ?? [entry.deployId], label).toEqual([entry.deployId]);
      }
    },
  );

  withConfiguration('resolves each product CLI call of every deploy script to an operation', async () => {
    const owners = new Map();
    for (const deployId of fs.readdirSync('deploy').filter((name) => name.startsWith('dd-')))
      for (const { script } of instanceTargetsOf(deployId)) if (script) owners.set(nodePath.dirname(script), deployId);
    const unresolved = [];
    for (const directory of fs.readdirSync('deploy').filter((name) => name !== 'lib')) {
      const deployId = owners.get(`deploy/${directory}`) ?? directory;
      if (!fs.statSync(`deploy/${directory}`).isDirectory() || !deployId.startsWith('dd-')) continue;
      const catalog = await loadDeployCatalog(deployId);
      for (const file of fs.readdirSync(`deploy/${directory}`).filter((name) => name.endsWith('.sh')))
        for (const call of scriptOperations('.', `deploy/${directory}/${file}`, catalog).productCommands)
          if (!call.operation) unresolved.push(`deploy/${directory}/${file}: ${call.command} ${call.problem}`);
    }
    expect(unresolved).toEqual([]);
  });

  withConfiguration('classifies each CD workflow, and names what each one that reaches no host does', async () => {
    const { workflows, entries } = await deploymentInventory();
    const inventoried = new Set(entries.map(({ workflowFile }) => workflowFile));
    for (const workflow of workflows.filter(({ workflowFile }) => workflowFile.endsWith('.cd.yml'))) {
      if (workflow.kind === 'workflow-only') {
        expect(Object.keys(WORKFLOW_ONLY), workflow.workflowFile).toContain(workflow.workflowFile);
        expect(workflow.readsHostSecrets, workflow.workflowFile).toBe(false);
        continue;
      }
      expect(inventoried.has(workflow.workflowFile), workflow.workflowFile).toBe(true);
      expect(workflow).toMatchObject({ sendsRequest: true, legacyShell: false });
    }
  });
});

describe('the completeness check', () => {
  const entry = (fields = {}) => ({
    deployId: 'dd-a',
    instanceId: 'not-applicable: the deployment as a whole',
    routeStatus: 'active',
    routes: ['a.example/'],
    workflowFile: '.github/workflows/engine-a.cd.yml',
    workflowIdentity: { principalId: 'service:cd-engine-a', unixUsername: 'cd-engine-a' },
    ...fields,
  });
  const workflow = (fields = {}) => ({
    workflowFile: '.github/workflows/engine-a.cd.yml',
    kind: 'deployment-target',
    guardRepositories: ['owner/engine-a'],
    readsHostSecrets: true,
    sendsRequest: true,
    legacyShell: false,
    triggers: ['workflow_dispatch'],
    tokenPermissions: { workflow: {}, jobs: [{ contents: 'read' }] },
    ...fields,
  });

  it('refuses a routed deployment with no configuration or no CD workflow', () => {
    expect(inventoryDefects({ entries: [entry({ routes: null })], workflows: [workflow()] })).toEqual([
      'dd-a: no engine-private/conf/dd-a',
    ]);
    expect(inventoryDefects({ entries: [entry({ workflowFile: 'not-applicable: none' })], workflows: [] })).toEqual([
      'dd-a: a routed deployment has no CD workflow',
    ]);
  });

  it('refuses an instance family with no deploy script or no CD workflow', () => {
    const instance = entry({
      instanceId: 'web',
      executorScript: 'not-applicable: none',
      workflowFile: 'not-applicable: none',
      workflowIdentity: 'not-applicable: none',
    });
    expect(inventoryDefects({ entries: [instance], workflows: [] })).toEqual([
      'dd-a/web: no deploy script declares the instance',
      'dd-a/web: no CD workflow sends its deploy-instance request',
    ]);
  });

  it('refuses one CD identity for two targets, a raw SSH workflow and a workflow outside the inventory', () => {
    const shared = entry({ deployId: 'dd-b', instanceId: 'web', executorScript: 'deploy/b/deploy.sh' });
    expect(inventoryDefects({ entries: [entry(), shared], workflows: [workflow()] })).toEqual([
      'service:cd-engine-a: one CD identity deploys dd-a/not-applicable: the deployment as a whole, dd-b/web',
    ]);
    const stray = workflow({ workflowFile: '.github/workflows/x.cd.yml', sendsRequest: false, legacyShell: true });
    expect(inventoryDefects({ entries: [entry()], workflows: [workflow(), stray] })).toEqual([
      '.github/workflows/x.cd.yml: it reaches a host over a raw SSH action, ssh or sudo',
      '.github/workflows/x.cd.yml: it reaches a host but deploys no inventoried target',
      '.github/workflows/x.cd.yml: it reads host secrets but sends no executor request',
    ]);
  });

  it('refuses a CD with no repository guard, or with more than one', () => {
    const open = workflow({ guardRepositories: [] });
    const shared = workflow({ guardRepositories: ['owner/engine-a', 'owner/engine-b'] });
    const only = workflow({
      workflowFile: '.github/workflows/w.cd.yml',
      kind: 'workflow-only',
      readsHostSecrets: false,
      sendsRequest: false,
      guardRepositories: [],
    });
    expect(inventoryDefects({ entries: [entry()], workflows: [open] })).toEqual([
      '.github/workflows/engine-a.cd.yml: a CD that reaches a host runs in exactly one repository',
    ]);
    expect(inventoryDefects({ entries: [entry()], workflows: [shared] })).toEqual([
      '.github/workflows/engine-a.cd.yml: a CD that reaches a host runs in exactly one repository',
    ]);
    expect(inventoryDefects({ entries: [entry()], workflows: [workflow(), only] })).toEqual([
      '.github/workflows/w.cd.yml: a CD runs only in the repositories its guard names',
    ]);
  });

  it('refuses a CD that reaches a host with a write token, an undeclared token or a pull request trigger', () => {
    const defectsOf = (fields) => inventoryDefects({ entries: [entry()], workflows: [workflow(fields)] });
    const token =
      '.github/workflows/engine-a.cd.yml: the job token of a CD that reaches a host declares read access at most';
    expect(defectsOf({})).toEqual([]);
    expect(defectsOf({ tokenPermissions: { workflow: null, jobs: [] } })).toEqual([token]);
    expect(defectsOf({ tokenPermissions: { workflow: 'write-all', jobs: [] } })).toEqual([token]);
    expect(defectsOf({ tokenPermissions: { workflow: {}, jobs: [{ contents: 'write' }] } })).toEqual([token]);
    expect(defectsOf({ triggers: ['pull_request_target', 'workflow_dispatch'] })).toEqual([
      '.github/workflows/engine-a.cd.yml: a pull request never runs a CD that reaches a host',
    ]);
  });

  withConfiguration('records the commits of the engine and engine-private it reads', async () => {
    const { revisions } = await deploymentInventory();
    expect(revisions.engine).toMatch(/^[0-9a-f]{40}$/);
    expect(revisions.engine_private).toMatch(/^[0-9a-f]{40}$/);
  });

  it('refuses a product command that names no operation of the catalog', () => {
    const productCommands = [
      { command: 'node bin/x a b', operation: 'db.read' },
      { command: 'node bin/x a', operation: null, problem: 'names its command at run time' },
      { command: 'node bin/x c', operation: 'x.unknown' },
    ];
    expect(inventoryDefects({ entries: [entry({ productCommands })], workflows: [workflow()] })).toEqual([
      'dd-a: node bin/x a names its command at run time',
      'dd-a: node bin/x c names x.unknown, no operation of the catalog',
    ]);
  });
});

describe('the product CLI calls of a deploy script', () => {
  const catalog = {
    packageBin: { x: 'bin/index.js' },
    capabilities: {
      commands: { 'a b': 'db.read', 'a c': 'db.read', 'a c --apply': 'db.change', 'd e': 'product.local' },
    },
  };
  const scan = (text) => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'product-calls-'));
    try {
      fs.mkdirSync(nodePath.join(root, 'deploy/dd-x'), { recursive: true });
      fs.writeFileSync(nodePath.join(root, 'deploy/dd-x/run.sh'), text);
      return scriptOperations(root, 'deploy/dd-x/run.sh', catalog).productCommands;
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };

  it('resolves a literal call by its words and the options that qualify it', () => {
    expect(scan('node bin/x a b "$ID"\nnode bin/x a c --apply\n')).toEqual([
      { command: 'node bin/x a b', operation: 'db.read' },
      { command: 'node bin/x a c', operation: 'db.change' },
    ]);
  });

  it('resolves each call of a wrapper that hands its arguments on', () => {
    const text = [
      'job() {',
      '    local id="$1"',
      '    shift',
      '    run_in_pod "$id" "node bin/x a $*"',
      '}',
      'main() {',
      '    job "job-$1" c --apply',
      '    job b-job b',
      '}',
      'main "$@"',
      '',
    ].join('\n');
    expect(scan(text)).toEqual([
      { command: 'node bin/x a c', operation: 'db.change' },
      { command: 'node bin/x a b', operation: 'db.read' },
    ]);
  });

  it('names a call that selects its command at run time, an unknown command and another CLI', () => {
    expect(scan('node bin/x $VERB\nnode bin/x z\nnode bin/y d e\n')).toEqual([
      { command: 'node bin/x $VERB', operation: null, problem: 'names no command of the catalog' },
      { command: 'node bin/x z', operation: null, problem: 'names no command of the catalog' },
      { command: 'node bin/y', operation: null, problem: 'bin/y is no CLI of this deployment' },
    ]);
    expect(scan('main() {\n    node bin/x "$@"\n}\nmain "$@"\n')).toEqual([
      { command: 'node bin/x', operation: null, problem: 'names its command at run time' },
    ]);
  });
});
