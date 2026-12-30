// The dispatch of the CD workflow of one deployment. The target comes from a scratch checkout; a stand-in answers
// each GitHub request and records it. No request leaves the process.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import {
  dispatchDeployment,
  dispatchPlan,
  dispatchReport,
} from '../../../packages/underpost-cli/src/server/release/deployment-dispatch.js';
import { cdWorkflow } from '../support/cd-workflow.js';

const WORKFLOW = '.github/workflows/engine-core.cd.yml';
const DISPATCH = 'POST /repos/acme/engine-core/actions/workflows/engine-core.cd.yml/dispatches';

let root;
let requests;
/** The workflow file each repository carries on its default branch; null for none. */
let published;

const github = () => {
  requests = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url, init = {}) => {
      const route = `${init.method ?? 'GET'} ${url.replace('https://api.github.com', '')}`;
      requests.push({ route, body: init.body ? JSON.parse(init.body) : undefined });
      const repository = /^\w+ \/repos\/(acme\/[\w-]+)/.exec(route)?.[1];
      const answer = (status, body) => ({
        ok: status < 300,
        status,
        headers: new Headers(),
        arrayBuffer: async () => Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)),
      });
      if (route === `GET /repos/${repository}`)
        return answer(200, {
          full_name: repository,
          default_branch: 'main',
          html_url: `https://github.com/${repository}`,
        });
      if (route === `GET /repos/${repository}/contents/${WORKFLOW}?ref=main`)
        return published[repository] ? answer(200, published[repository]) : answer(404, { message: 'Not Found' });
      if (route.startsWith('POST ') && route.endsWith('/dispatches'))
        return answer(200, { workflow_run_id: 7, html_url: `https://github.com/${repository}/actions/runs/7` });
      return answer(404, { message: 'Not Found' });
    }),
  );
};
const sent = () => requests.filter(({ route }) => route.startsWith('POST '));
const dispatch = (params = {}) =>
  dispatchDeployment({ deployId: 'dd-core', operation: 'deploy', owner: 'acme', root, ...params });

beforeEach(() => {
  root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-dispatch-'));
  fs.outputFileSync(nodePath.join(root, 'engine-private/conf/dd-core/conf.server.json'), '{}');
  fs.outputFileSync(nodePath.join(root, WORKFLOW), cdWorkflow());
  published = { 'acme/engine-core': cdWorkflow(), 'acme/engine': cdWorkflow() };
  vi.stubEnv('GITHUB_TOKEN', '');
  vi.stubEnv('GH_TOKEN', '');
  github();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fs.removeSync(root);
});

describe('the dispatch of a deployment', () => {
  it('plans from the checkout, then reads the default branch and the workflow of the source repository', async () => {
    const { target, repository, ref } = await dispatchPlan({
      deployId: 'dd-core',
      operation: 'init',
      owner: 'acme',
      root,
    });
    expect({ repository, ref }).toEqual({ repository: 'acme/engine-core', ref: 'main' });
    expect(target.inputs).toEqual({
      deploy_id: 'dd-core',
      deploy_conf_id: 'engine-core',
      deploy_operation: 'init',
      deployment_id: '',
    });
    expect(requests.map(({ route }) => route)).toEqual([
      'GET /repos/acme/engine-core',
      `GET /repos/acme/engine-core/contents/${WORKFLOW}?ref=main`,
    ]);
  });

  it('sends nothing on a dry run', async () => {
    const result = await dispatch({ dryRun: true, operation: 'sync-and-deploy' });
    expect(result).toMatchObject({ dryRun: true, repository: 'acme/engine-core', ref: 'main' });
    expect(result.run).toBe(undefined);
    expect(sent()).toEqual([]);
  });

  it('sends one request with the three inputs of the target, on the default branch', async () => {
    const result = await dispatch({ operation: 'sync-and-deploy' });
    expect(sent()).toEqual([
      {
        route: DISPATCH,
        body: {
          ref: 'main',
          // An empty input is not sent: the workflow takes its default.
          inputs: { deploy_id: 'dd-core', deploy_conf_id: 'engine-core', deploy_operation: 'sync-and-deploy' },
          return_run_details: true,
        },
      },
    ]);
    expect(result).toMatchObject({ dryRun: false, ref: 'main', run: { runId: 7, workflow: 'engine-core.cd.yml' } });
  });

  it('sends the verified deployment a deploy reconciles', async () => {
    const deployment = 'dep-20261207T000000000Z-abcdef';
    const result = await dispatch({ deployment });
    expect(sent()[0].body.inputs).toMatchObject({ deploy_operation: 'deploy', deployment_id: deployment });
    expect(dispatchReport(result)[2]).toContain(`deploy_operation=deploy deployment_id=${deployment}`);
  });

  it('dispatches the workflow of the monorepo with --engine-workflow', async () => {
    await dispatch({ engineWorkflow: true });
    expect(sent().map(({ route }) => route)).toEqual([
      'POST /repos/acme/engine/actions/workflows/engine-core.cd.yml/dispatches',
    ]);
  });

  it('refuses a deployment the checkout does not configure before any request', async () => {
    await expect(dispatch({ deployId: 'dd-ghost' })).rejects.toMatchObject({
      expected: true,
      message: expect.stringContaining('Unknown deployment "dd-ghost"'),
    });
    await expect(dispatch({ operation: 'reset' })).rejects.toThrow('Unknown deployment operation "reset"');
    await expect(dispatch({ owner: '' })).rejects.toThrow('GITHUB_USERNAME');
    expect(requests).toEqual([]);
  });

  it('refuses a target with no workflow in the checkout before any request, and names the generator', async () => {
    fs.removeSync(nodePath.join(root, WORKFLOW));
    await expect(dispatch()).rejects.toThrow('Run "release --generic-target dd-core", then publish engine-core.');
    expect(requests).toEqual([]);
  });

  it('sends nothing when the repository has no such workflow, or one that does not take the operation', async () => {
    published['acme/engine-core'] = null;
    await expect(dispatch()).rejects.toThrow('acme/engine-core has no engine-core.cd.yml on main');
    published['acme/engine-core'] = cdWorkflow({ operations: ['deploy'] });
    await expect(dispatch({ operation: 'init' })).rejects.toThrow('deploy_operation takes deploy, not init');
    expect(sent()).toEqual([]);
  });

  it('never dispatches the workflow of an instance repository: only a configured deployment resolves', async () => {
    for (const deployId of ['cyberia-client', 'cyberia-server', 'engine-core'])
      await expect(dispatch({ deployId }), deployId).rejects.toMatchObject({ expected: true });
    expect(requests).toEqual([]);
  });
});

describe('the report of a dispatch', () => {
  it('names the target, the workflow, the repository, the branch, the inputs and the run', async () => {
    const lines = dispatchReport(await dispatch({ operation: 'init' }));
    expect(lines).toEqual([
      'CD            dd-core init',
      'Dispatch      engine-core.cd.yml of acme/engine-core on main  https://github.com/acme/engine-core/actions/runs/7',
      'Inputs        deploy_id=dd-core deploy_conf_id=engine-core deploy_operation=init',
      'The request starts a new run. It pushes no source and no configuration.',
    ]);
  });

  it('says that a dry run dispatched nothing', async () => {
    expect(dispatchReport(await dispatch({ dryRun: true })).at(-1)).toBe('Dry run: nothing was dispatched.');
  });
});
