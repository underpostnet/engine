'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import { githubCredential, isGithubHttpsUrl, githubSlug, remoteUrl } from '@underpostnet/runtime/git';
import {
  branchPullRequests,
  dispatchWorkflow,
  downloadDirectory,
  githubGraphql,
  githubRequest,
  issueMetadata,
  ownerRepositories,
  repositoryMetadata,
} from '../../../packages/underpost-cli/src/server/github/github-client.js';
import UnderpostGithub from '../../../packages/underpost-cli/src/cli/github.js';

const TOKEN = 'ghp_fixturefixturefixturefixture0001';

/** A GitHub API stand-in: answers each `METHOD /route` from the table and records every request. */
const github = (routes) => {
  const requests = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url, init = {}) => {
      const route = `${init.method ?? 'GET'} ${url.replace('https://api.github.com', '')}`;
      requests.push({ route, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
      const answer = routes[route] ?? { status: 404, body: { message: 'Not Found' } };
      const { status = 200, body, headers = {} } = typeof answer === 'function' ? answer() : answer;
      const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body === undefined ? '' : JSON.stringify(body));
      return {
        ok: status >= 200 && status < 300,
        status,
        headers: new Headers(headers),
        arrayBuffer: async () => bytes,
      };
    }),
  );
  return requests;
};

beforeEach(() => {
  vi.stubEnv('GITHUB_TOKEN', '');
  vi.stubEnv('GH_TOKEN', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('GitHub credential', () => {
  // The CLI loads its host configuration store into the environment at startup: the environment is the one source.
  it('resolves in one order: explicit, GITHUB_TOKEN, then GH_TOKEN', () => {
    expect(githubCredential()).to.equal(null);
    vi.stubEnv('GH_TOKEN', 'gh-token');
    expect(githubCredential()).to.deep.equal({ token: 'gh-token', source: 'GH_TOKEN' });
    vi.stubEnv('GITHUB_TOKEN', ' actions-token ');
    expect(githubCredential()).to.deep.equal({ token: 'actions-token', source: 'GITHUB_TOKEN' });
    expect(githubCredential({ token: 'operation-token' })).to.deep.equal({
      token: 'operation-token',
      source: 'explicit',
    });
  });

  it('is sent to GitHub over HTTPS only', () => {
    for (const url of ['https://github.com/o/r', 'https://GitHub.com/o/r.git'])
      expect(isGithubHttpsUrl(url), url).to.equal(true);
    for (const url of [
      'http://github.com/o/r',
      'https://github.com.example.test/o/r',
      'https://gitlab.com/o/r',
      'git@github.com:o/r.git',
      'ssh://git@github.com/o/r',
      'o/r',
      '',
    ])
      expect(isGithubHttpsUrl(url), url).to.equal(false);
  });
});

describe('GitHub REST client', () => {
  it('authenticates with a bearer header only, and pins the API version', async () => {
    vi.stubEnv('GITHUB_TOKEN', TOKEN);
    const requests = github({ 'GET /repos/o/r': { body: { full_name: 'o/r', default_branch: 'trunk' } } });
    await githubRequest('GET', '/repos/o/r');
    expect(requests[0].headers).to.include({ Authorization: `Bearer ${TOKEN}`, 'X-GitHub-Api-Version': '2022-11-28' });
    expect(requests[0].route).to.not.include(TOKEN);
  });

  it('sends no authorization without a credential', async () => {
    const requests = github({ 'GET /repos/o/r': { body: {} } });
    await githubRequest('GET', '/repos/o/r');
    expect(requests[0].headers).to.not.have.property('Authorization');
  });

  it('tells an authorization problem from a missing resource, a refused input and an outage', async () => {
    const cases = {
      'GET /a': [{ status: 401, body: { message: 'Bad credentials' } }, 'authentication'],
      'GET /b': [{ status: 403, body: { message: 'Resource not accessible by integration' } }, 'forbidden'],
      'GET /c': [{ status: 403, body: { message: 'rate' }, headers: { 'x-ratelimit-remaining': '0' } }, 'rate-limited'],
      'GET /d': [{ status: 404, body: { message: 'Not Found' } }, 'not-found'],
      'GET /e': [{ status: 422, body: { message: 'No ref found for: nope' } }, 'invalid'],
      'GET /f': [{ status: 502, body: 'Bad gateway' }, 'unavailable'],
    };
    github(Object.fromEntries(Object.entries(cases).map(([route, [answer]]) => [route, answer])));
    for (const [route, [answer, reason]] of Object.entries(cases)) {
      const error = await githubRequest('GET', route.slice(4)).catch((thrown) => thrown);
      expect(error.reason, route).to.equal(reason);
      expect(error.status, route).to.equal(answer.status);
    }
    const error = await githubRequest('GET', '/e').catch((thrown) => thrown);
    expect(error.message).to.equal('GET /e: 422 No ref found for: nope');
  });

  it('reads the metadata of a repository named by a slug or a URL', async () => {
    github({
      'GET /repos/o/r': {
        body: {
          full_name: 'o/r',
          default_branch: 'main',
          visibility: 'private',
          archived: false,
          permissions: { push: true },
          html_url: 'https://github.com/o/r',
          node_id: 'R_kgDO',
        },
      },
    });
    for (const reference of ['o/r', 'https://github.com/o/r.git', 'git@github.com:o/r.git'])
      expect(await repositoryMetadata(reference), reference).to.deep.equal({
        repository: 'o/r',
        defaultBranch: 'main',
        visibility: 'private',
        archived: false,
        permissions: { push: true },
        url: 'https://github.com/o/r',
        nodeId: 'R_kgDO',
      });
    await expect(repositoryMetadata('https://gitlab.com/o/r')).rejects.toThrow('names no GitHub repository');
  });
});

describe('owner repository listings', () => {
  const repo = (owner, name, visibility, extra = {}) => ({
    full_name: `${owner}/${name}`,
    name,
    visibility,
    private: visibility !== 'public',
    archived: false,
    fork: false,
    is_template: false,
    default_branch: 'main',
    description: null,
    html_url: `https://github.com/${owner}/${name}`,
    updated_at: '2026-12-05T00:00:00Z',
    pushed_at: '2026-12-04T00:00:00Z',
    ...extra,
  });

  it('lists every page of the own private repositories of the credential user, and checks the counts', async () => {
    vi.stubEnv('GITHUB_TOKEN', TOKEN);
    const first = Array.from({ length: 100 }, (_, index) =>
      repo('me', `r${String(index).padStart(3, '0')}`, 'private'),
    );
    const requests = github({
      'GET /users/me': { body: { login: 'me', type: 'User', public_repos: 1 } },
      'GET /user': { body: { login: 'me', public_repos: 1, owned_private_repos: 100, total_private_repos: 100 } },
      'GET /user/repos?affiliation=owner&visibility=all&per_page=100&page=1': { body: first },
      'GET /user/repos?affiliation=owner&visibility=all&per_page=100&page=2': {
        body: [repo('me', 'a-public', 'public', { archived: true })],
      },
    });
    const listing = await ownerRepositories('me');
    expect(listing).to.deep.include({
      owner: 'me',
      ownerType: 'user',
      credential: { login: 'me', source: 'GITHUB_TOKEN' },
      listed: { public: 1, private: 100, internal: 0 },
      reported: { public: 1, private: 100 },
      complete: true,
    });
    expect(listing.repositories).to.have.length(101);
    expect(listing.pages).to.equal(2);
    expect(listing.repositories[0]).to.deep.equal({
      repository: 'me/a-public',
      name: 'a-public',
      visibility: 'public',
      archived: true,
      fork: false,
      template: false,
      defaultBranch: 'main',
      description: '',
      url: 'https://github.com/me/a-public',
      updatedAt: '2026-12-05T00:00:00Z',
      pushedAt: '2026-12-04T00:00:00Z',
    });
    expect(requests.map(({ route }) => route).join(' ')).to.not.include(TOKEN);
  });

  it('lists all the repositories of an organization, and says partial when GitHub hides its private count', async () => {
    vi.stubEnv('GITHUB_TOKEN', TOKEN);
    github({
      'GET /users/acme': { body: { login: 'acme', type: 'Organization', public_repos: 1 } },
      'GET /user': { body: { login: 'me' } },
      'GET /orgs/acme': { body: { login: 'acme', public_repos: 1 } },
      'GET /orgs/acme/repos?type=all&per_page=100&page=1': {
        body: [repo('acme', 'mirror', 'public'), repo('acme', 'inner', 'internal')],
      },
    });
    const listing = await ownerRepositories('acme');
    expect(listing).to.deep.include({
      ownerType: 'organization',
      listed: { public: 1, private: 0, internal: 1 },
      reported: { public: 1, private: null },
      complete: false,
    });
  });

  it('lists only the public repositories of another user, and without a credential', async () => {
    github({
      'GET /users/other': { body: { login: 'other', type: 'User', public_repos: 1 } },
      'GET /users/other/repos?type=owner&per_page=100&page=1': { body: [repo('other', 'pub', 'public')] },
    });
    const listing = await ownerRepositories('other');
    expect(listing).to.deep.include({
      credential: null,
      complete: false,
      listed: { public: 1, private: 0, internal: 0 },
    });
    await expect(ownerRepositories('not a login')).rejects.toThrow('is not a GitHub login');
  });

  it('prints one JSON document with --json, and a line per repository otherwise', async () => {
    github({
      'GET /users/other': { body: { login: 'other', type: 'User', public_repos: 1 } },
      'GET /users/other/repos?type=owner&per_page=100&page=1': { body: [repo('other', 'pub', 'public')] },
    });
    const lines = [];
    vi.spyOn(console, 'log').mockImplementation((line) => lines.push(line));
    await UnderpostGithub.API.reposObserved('other', { json: true });
    expect(JSON.parse(lines[0]).repositories[0].name).to.equal('pub');
    await UnderpostGithub.API.reposObserved('other');
    expect(lines.slice(1)).to.deep.equal([
      'public    active    pub',
      'other (user): listed 1 public, 0 private, 0 internal; GitHub reports 1 public, ? private: partial',
    ]);
  });
});

describe('Issues, pull requests and GraphQL', () => {
  it('reads an Issue, and refuses a pull request named as one', async () => {
    github({
      'GET /repos/o/r/issues/7': {
        body: { number: 7, title: 'x', state: 'open', html_url: 'u', node_id: 'I_7', labels: [{ name: 'type: fix' }] },
      },
      'GET /repos/o/r/issues/8': { body: { number: 8, pull_request: {} } },
    });
    expect(await issueMetadata({ repository: 'o/r', number: '7' })).to.deep.equal({
      repository: 'o/r',
      number: 7,
      title: 'x',
      state: 'open',
      url: 'u',
      nodeId: 'I_7',
      labels: ['type: fix'],
    });
    const error = await issueMetadata({ repository: 'o/r', number: 8 }).catch((thrown) => thrown);
    expect(error).to.include({ reason: 'invalid', message: 'o/r#8 is a pull request, not an Issue' });
  });

  it('lists the pull requests of a branch in any state, merged ones told apart', async () => {
    const requests = github({
      'GET /repos/o/r/pulls?head=o%3Afeat%2Fx&base=master&state=all&per_page=100': {
        body: [
          { number: 2, state: 'closed', merged_at: '2026-11-01', head: { ref: 'feat/x' }, base: { ref: 'master' } },
          { number: 1, state: 'closed', merged_at: null, head: { ref: 'feat/x' }, base: { ref: 'master' } },
        ],
      },
    });
    const pulls = await branchPullRequests({ repository: 'o/r', head: 'feat/x', base: 'master' });
    expect(pulls.map(({ number, state }) => `${number}:${state}`)).to.deep.equal(['2:merged', '1:closed']);
    expect(requests).to.have.length(1);
  });

  it('throws on a GraphQL answer with errors, classified, even with partial data', async () => {
    const cases = [
      ['INSUFFICIENT_SCOPES', 'forbidden'],
      ['FORBIDDEN', 'forbidden'],
      ['NOT_FOUND', 'not-found'],
      ['UNPROCESSABLE', 'invalid'],
    ];
    for (const [type, reason] of cases) {
      github({
        'POST /graphql': { body: { data: { repository: null }, errors: [{ type, message: `${type} said` }] } },
      });
      const error = await githubGraphql('query { viewer { login } }').catch((thrown) => thrown);
      expect(error, type).to.include({ name: 'GithubError', reason, message: `graphql: ${type} said` });
    }
    const requests = github({ 'POST /graphql': { body: { data: { viewer: { login: 'u' } } } } });
    expect(await githubGraphql('query($a: Int) { viewer { login } }', { a: 1 })).to.deep.equal({
      viewer: { login: 'u' },
    });
    expect(requests[0].body).to.deep.equal({ query: 'query($a: Int) { viewer { login } }', variables: { a: 1 } });
  });
});

describe('workflow dispatch', () => {
  it('dispatches on the default branch with string inputs, and names the run GitHub created', async () => {
    vi.stubEnv('GITHUB_TOKEN', TOKEN);
    const requests = github({
      'GET /repos/o/r': { body: { full_name: 'o/r', default_branch: 'trunk' } },
      'POST /repos/o/r/actions/workflows/engine-core.ci.yml/dispatches': {
        body: { workflow_run_id: 42, html_url: 'https://github.com/o/r/actions/runs/42' },
      },
    });
    const output = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => output.push(`${chunk}`) || true);
    const run = await dispatchWorkflow({
      repository: 'o/r',
      workflow: 'engine-core.ci.yml',
      inputs: { publish: true, deploy_id: '', change_summary: '{"schema":1}', deploy_operation: undefined },
    });
    vi.mocked(process.stdout.write).mockRestore();
    expect(run).to.deep.equal({
      repository: 'o/r',
      workflow: 'engine-core.ci.yml',
      ref: 'trunk',
      runId: 42,
      url: 'https://github.com/o/r/actions/runs/42',
    });
    expect(requests.at(-1).body).to.deep.equal({
      ref: 'trunk',
      inputs: { publish: 'true', change_summary: '{"schema":1}' },
      return_run_details: true,
    });
    expect(output.join('')).to.not.include(TOKEN);
  });

  it('reports an accepted dispatch without a run as accepted, never as completed', async () => {
    github({ 'POST /repos/o/r/actions/workflows/x.yml/dispatches': { status: 204 } });
    expect(await dispatchWorkflow({ repository: 'o/r', workflow: 'x.yml', ref: 'main' })).to.deep.equal({
      repository: 'o/r',
      workflow: 'x.yml',
      ref: 'main',
      runId: null,
      url: 'https://github.com/o/r/actions/workflows/x.yml',
    });
  });

  it('fails on a missing workflow or an invalid ref, and refuses a workflow name that is a path', async () => {
    github({
      'POST /repos/o/r/actions/workflows/missing.yml/dispatches': { status: 404, body: { message: 'Not Found' } },
      'POST /repos/o/r/actions/workflows/x.yml/dispatches': {
        status: 422,
        body: { message: 'No ref found for: nope' },
      },
    });
    expect(
      (await dispatchWorkflow({ repository: 'o/r', workflow: 'missing.yml', ref: 'main' }).catch((e) => e)).reason,
    ).to.equal('not-found');
    expect(
      (await dispatchWorkflow({ repository: 'o/r', workflow: 'x.yml', ref: 'nope' }).catch((e) => e)).reason,
    ).to.equal('invalid');
    await expect(dispatchWorkflow({ repository: 'o/r', workflow: '../x.yml' })).rejects.toThrow(
      'is not a workflow file name',
    );
  });

  it('takes repeated --input entries whose values hold separators, newlines and JSON', async () => {
    const requests = github({ 'POST /repos/o/r/actions/workflows/x.yml/dispatches': { status: 204 } });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await UnderpostGithub.API.dispatch('o/r', 'x.yml', {
      ref: 'main',
      input: ['change_summary={"a":"b=c, d"}', 'message=one\ntwo'],
    });
    expect(requests[0].body.inputs).to.deep.equal({ change_summary: '{"a":"b=c, d"}', message: 'one\ntwo' });
    await expect(UnderpostGithub.API.dispatch('o/r', 'x.yml', { input: ['novalue'] })).rejects.toThrow(
      "--input takes key=value, not 'novalue'",
    );
  });
});

describe('repository contents', () => {
  let root;
  beforeEach(() => (root = fs.mkdtempSync(path.join(os.tmpdir(), 'underpost-contents-'))));
  afterEach(() => fs.removeSync(root));

  it('downloads a directory recursively, bytes as they are, at the ref asked for', async () => {
    const requests = github({
      'GET /repos/o/r/contents/images/rocky?ref=main': {
        body: [
          { name: 'a.json', path: 'images/rocky/a.json', type: 'file' },
          { name: 'sub', path: 'images/rocky/sub', type: 'dir' },
          { name: 'link', path: 'images/rocky/link', type: 'symlink' },
        ],
      },
      'GET /repos/o/r/contents/images/rocky/a.json?ref=main': { body: Buffer.from([0, 255, 1]) },
      'GET /repos/o/r/contents/images/rocky/sub?ref=main': {
        body: [{ name: 'b.txt', path: 'images/rocky/sub/b.txt', type: 'file' }],
      },
      'GET /repos/o/r/contents/images/rocky/sub/b.txt?ref=main': { body: Buffer.from('b') },
    });
    const target = path.join(root, 'rocky');
    const { files } = await downloadDirectory({ repository: 'o/r', directory: 'images/rocky', target, ref: 'main' });
    expect(files).to.deep.equal([path.join(target, 'a.json'), path.join(target, 'sub/b.txt')]);
    expect([...fs.readFileSync(path.join(target, 'a.json'))]).to.deep.equal([0, 255, 1]);
    expect(requests.filter(({ headers }) => headers.Accept === 'application/vnd.github.raw+json')).to.have.length(2);
  });

  it('refuses an existing target, and removes a partial one when the download fails', async () => {
    github({ 'GET /repos/o/r/contents/d': { body: [{ name: 'x', path: 'd/x', type: 'file' }] } });
    await expect(downloadDirectory({ repository: 'o/r', directory: 'd', target: root })).rejects.toThrow('exists');
    const target = path.join(root, 'partial');
    const error = await downloadDirectory({ repository: 'o/r', directory: 'd', target }).catch((thrown) => thrown);
    expect(error.reason).to.equal('not-found');
    expect(fs.existsSync(target)).to.equal(false);
  });
});

describe('the github command', () => {
  it('acts on the GitHub origin of the working directory when no repository is named', async () => {
    const origin = githubSlug(remoteUrl('.'));
    if (!origin) return;
    github({
      [`GET /repos/${origin}`]: {
        body: { full_name: origin, default_branch: 'trunk', visibility: 'public', archived: false, html_url: 'u' },
      },
    });
    const printed = [];
    vi.spyOn(console, 'log').mockImplementation((line) => printed.push(line));
    expect(await UnderpostGithub.API.repo()).to.include({ repository: origin, defaultBranch: 'trunk' });
    expect(JSON.parse(printed[0])).to.include({ repository: origin });
  });

  it('asks for a repository outside a GitHub checkout', async () => {
    const previous = process.cwd();
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'underpost-no-origin-'));
    process.chdir(plain);
    try {
      await expect(UnderpostGithub.API.repo()).rejects.toThrow('Name a repository');
    } finally {
      process.chdir(previous);
      fs.removeSync(plain);
    }
  });
});
