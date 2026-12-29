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
const dispatch = (params = {}) => dispatchDeployment({ deployId: 'dd-core', owner: 'acme', root, ...params });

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
      branch: 'release/next',
      owner: 'acme',
      root,
    });
    expect({ repository, ref }).toEqual({ repository: 'acme/engine-core', ref: 'main' });
    expect(target.inputs).toEqual({ deploy_id: 'dd-core', release_branch: 'release/next' });
    expect(requests.map(({ route }) => route)).toEqual([
      'GET /repos/acme/engine-core',
      `GET /repos/acme/engine-core/contents/${WORKFLOW}?ref=main`,
    ]);
  });

  it('sends nothing on a dry run', async () => {
    const result = await dispatch({ dryRun: true });
    expect(result).toMatchObject({ dryRun: true, repository: 'acme/engine-core', ref: 'main' });
    expect(result.run).toBe(undefined);
    expect(sent()).toEqual([]);
  });

  it('sends one request with the inputs of the target, on the default branch', async () => {
    const result = await dispatch();
    expect(sent()).toEqual([
      {
        route: DISPATCH,
        body: {
          ref: 'main',
          inputs: { deploy_id: 'dd-core', release_branch: 'main' },
          return_run_details: true,
        },
      },
    ]);
    expect(result).toMatchObject({ dryRun: false, ref: 'main', run: { runId: 7, workflow: 'engine-core.cd.yml' } });
  });

  it('refuses a deployment the checkout does not configure before any request', async () => {
    await expect(dispatch({ deployId: 'dd-ghost' })).rejects.toMatchObject({
      expected: true,
      message: expect.stringContaining('Unknown deployment "dd-ghost"'),
    });
    await expect(dispatch({ owner: '' })).rejects.toThrow('GITHUB_USERNAME');
    expect(requests).toEqual([]);
  });

  it('refuses a target with no workflow in the checkout before any request, and names the generator', async () => {
    fs.removeSync(nodePath.join(root, WORKFLOW));
    await expect(dispatch()).rejects.toThrow('Run "release --generic-target dd-core", then publish engine-core.');
    expect(requests).toEqual([]);
  });

  it('sends nothing when the repository has no such workflow, or one of another deployment', async () => {
    published['acme/engine-core'] = null;
    await expect(dispatch()).rejects.toThrow('acme/engine-core has no engine-core.cd.yml on main');
    published['acme/engine-core'] = cdWorkflow({ deployIds: ['dd-test'] });
    await expect(dispatch()).rejects.toThrow('deploy_id takes dd-test, not dd-core');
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
    const lines = dispatchReport(await dispatch({ branch: 'release/next' }));
    expect(lines).toEqual([
      'CD            the private release plan of dd-core from release/next',
      'Dispatch      engine-core.cd.yml of acme/engine-core on main  https://github.com/acme/engine-core/actions/runs/7',
      'Inputs        deploy_id=dd-core release_branch=release/next',
      'The plan waits for the approval of the operator. Nothing builds or deploys before it.',
    ]);
  });

  it('says that a dry run dispatched nothing', async () => {
    expect(dispatchReport(await dispatch({ dryRun: true })).at(-1)).toBe('Dry run: nothing was dispatched.');
  });
});
