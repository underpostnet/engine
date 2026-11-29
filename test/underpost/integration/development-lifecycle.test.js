'use strict';

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { PULL_REQUEST_TEMPLATE, publishPullRequest } from '../../../src/server/github/development-lifecycle.js';
import { commitMessageFactory } from '../../../src/server/release/commit-message.js';
import {
  changeMessage,
  changeSummaryFactory,
  resolveChangeSummary,
} from '../../../src/server/release/change-summary.js';
import UnderpostRun from '../../../src/cli/run.js';
import { shellHarness } from '../../support/shell-harness.js';
import { unslicedTree } from '../../support/tree.js';

// The Underpost env store: the tests decide what it holds, so no workstation value leaks in.
const store = vi.hoisted(() => ({ values: {} }));
vi.mock('../../../src/server/runtime/environment.js', async (importOriginal) => ({
  ...(await importOriginal()),
  environmentValueFactory: (key) => store.values[key] ?? '',
}));

const TOKEN = 'ghp_lifecyclefixturefixturefixture01';
const REPOSITORY = 'underpostnet/engine';
const ORIGIN = `https://github.com/${REPOSITORY}.git`;
const ISSUE_TITLE = 'feat(cyberia): add spatial entity indexing';

/**
 * A GitHub stand-in for one repository: its metadata, Issues, pull requests, linked branches and Project
 * items, answered over REST and GraphQL. Every request is recorded; `createLinkedBranch` creates the
 * branch in the bare remote, as GitHub does.
 */
const githubFake = ({ remote }) => {
  const state = {
    repository: {
      full_name: REPOSITORY,
      default_branch: 'master',
      visibility: 'public',
      archived: false,
      permissions: { push: true },
      html_url: `https://github.com/${REPOSITORY}`,
      node_id: 'R_engine',
    },
    issues: {
      [`${REPOSITORY}#7`]: { number: 7, title: ISSUE_TITLE, state: 'open', node_id: 'I_7', labels: [] },
    },
    pulls: [],
    linked: {},
    projectItems: [],
    failures: {},
  };
  const requests = [];
  const answer = (status, body) => ({ status, body });
  const route = (method, url, body) => {
    const failure = Object.entries(state.failures).find(([match]) => `${method} ${url}`.includes(match));
    if (failure) return failure[1];
    const [pathname, search = ''] = url.split('?');
    if (method === 'POST' && pathname === '/graphql') {
      const { query, variables } = body;
      const key = `${variables.owner}/${variables.name}#${variables.number}`;
      if (query.includes('createLinkedBranch')) {
        const { issueId, name, oid } = variables.input;
        execFileSync('git', ['--git-dir', remote, 'update-ref', `refs/heads/${name}`, oid]);
        const issue = Object.entries(state.issues).find(([, value]) => value.node_id === issueId)[0];
        (state.linked[issue] ??= []).push({ ref: { name, repository: { nameWithOwner: REPOSITORY } } });
        return answer(200, { data: { createLinkedBranch: { linkedBranch: { ref: { name } } } } });
      }
      if (query.includes('linkedBranches'))
        return answer(200, {
          data: { repository: { issue: { linkedBranches: { nodes: state.linked[key] ?? [] } } } },
        });
      if (query.includes('projectItems'))
        return answer(200, { data: { repository: { issue: { projectItems: { nodes: state.projectItems } } } } });
    }
    if (method === 'GET' && pathname === `/repos/${REPOSITORY}`) return answer(200, state.repository);
    const issue = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(pathname);
    if (method === 'GET' && issue) {
      const found = state.issues[`${issue[1]}#${issue[2]}`];
      return found
        ? answer(200, { ...found, html_url: `https://github.com/${issue[1]}/issues/${issue[2]}` })
        : answer(404, { message: 'Not Found' });
    }
    if (method === 'GET' && pathname === `/repos/${REPOSITORY}/pulls`) {
      const query = new URLSearchParams(search);
      const head = query.get('head').split(':')[1];
      return answer(
        200,
        state.pulls.filter((pull) => pull.head.ref === head && pull.base.ref === query.get('base')).toReversed(),
      );
    }
    if (method === 'POST' && pathname === `/repos/${REPOSITORY}/pulls`) {
      const number = state.pulls.length + 1;
      const pull = {
        number,
        state: 'open',
        merged_at: null,
        title: body.title,
        body: body.body,
        head: { ref: body.head },
        base: { ref: body.base },
        labels: [],
        html_url: `https://github.com/${REPOSITORY}/pull/${number}`,
      };
      state.pulls.push(pull);
      return answer(201, pull);
    }
    const pull = /^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/.exec(pathname);
    if (method === 'PATCH' && pull) {
      const found = state.pulls.find(({ number }) => number === Number(pull[1]));
      found.body = body.body;
      return answer(200, found);
    }
    const labels = /^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/labels$/.exec(pathname);
    if (method === 'POST' && labels) {
      const found = state.pulls.find(({ number }) => number === Number(labels[1]));
      found.labels.push(...body.labels.map((name) => ({ name })));
      return answer(200, found.labels);
    }
    return answer(404, { message: 'Not Found' });
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url, init = {}) => {
      const method = init.method ?? 'GET';
      const relative = url.replace('https://api.github.com', '');
      const body = init.body ? JSON.parse(init.body) : undefined;
      requests.push({ method, url: relative, body, headers: init.headers });
      const { status, body: payload } = route(method, relative, body);
      const bytes = Buffer.from(payload === undefined ? '' : JSON.stringify(payload));
      return { ok: status < 300, status, headers: new Headers(), arrayBuffer: async () => bytes };
    }),
  );
  const writes = () =>
    requests.filter(
      ({ method, body }) => method !== 'GET' && !(method === 'POST' && body?.query && !body.query.includes('mutation')),
    );
  return { state, requests, writes };
};

// The pull request template belongs to the engine repository, which takes the pull requests.
describe.skipIf(!unslicedTree)('the pull request mode of the development lifecycle', () => {
  let base;
  let remote;
  let work;
  let github;
  let cwd;

  const git = (dir, ...args) =>
    execFileSync('git', args, { cwd: dir, env: process.env, encoding: 'utf8', stdio: 'pipe' }).trim();
  const commit = (dir, file, content, message) => {
    fs.outputFileSync(path.join(dir, file), content);
    git(dir, 'add', '--', file);
    git(dir, 'commit', '-q', '-m', message);
    return git(dir, 'rev-parse', 'HEAD');
  };
  const remoteHead = (branch) =>
    execFileSync('git', ['--git-dir', remote, 'rev-parse', '--verify', '-q', `refs/heads/${branch}`], {
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim();
  const hasRemoteBranch = (branch) => {
    try {
      return Boolean(remoteHead(branch));
    } catch {
      return false;
    }
  };
  /** A clone whose GitHub origin Git reaches as the local bare remote. */
  const checkout = (name, branch = '') => {
    const dir = path.join(base, name);
    git(base, 'clone', '-q', `file://${remote}`, dir);
    git(dir, 'config', 'user.name', 'fixture');
    git(dir, 'config', 'user.email', 'fixture@example.test');
    git(dir, 'config', `url.file://${remote}.insteadOf`, ORIGIN);
    git(dir, 'remote', 'set-url', 'origin', ORIGIN);
    if (branch) git(dir, 'switch', '-q', '-c', branch);
    return dir;
  };
  const publish = (options = {}) => publishPullRequest({ path: work, issue: '7', ...options });
  const refusalOf = async (run) => {
    const error = await run().catch((thrown) => thrown);
    expect(error, 'expected a refusal').to.be.instanceOf(Error);
    return error.message;
  };

  beforeEach(() => {
    cwd = process.cwd();
    store.values = {};
    vi.stubEnv('GITHUB_TOKEN', TOKEN);
    vi.stubEnv('GH_TOKEN', '');
    // Git reaches nothing but the local remotes, whatever a URL says.
    vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'underpost-lifecycle-'));
    remote = path.join(base, 'engine.git');
    git(base, 'init', '-q', '--bare', '-b', 'master', remote);
    const seed = checkout('seed');
    git(seed, 'symbolic-ref', 'HEAD', 'refs/heads/master');
    fs.copySync(PULL_REQUEST_TEMPLATE, path.join(seed, PULL_REQUEST_TEMPLATE));
    fs.outputFileSync(path.join(seed, '.gitignore'), 'engine-private/\n');
    fs.outputJsonSync(path.join(seed, 'package.json'), { name: 'underpost-engine' });
    git(seed, 'add', '.');
    git(seed, 'commit', '-q', '-m', 'chore: seed');
    git(seed, 'push', '-q', 'origin', 'master');
    work = checkout('work', 'feat/spatial-index');
    commit(work, 'src/index.js', 'export default 1;\n', 'feat(cyberia): add spatial entity indexing');
    github = githubFake({ remote });
  });

  afterEach(() => {
    process.chdir(cwd);
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    fs.removeSync(base);
  });

  it('links a new branch to the Issue, pushes it and opens its pull request into the default branch', async () => {
    const forkPoint = git(work, 'rev-parse', 'origin/master');
    const result = await publish();

    expect(result).to.deep.include({ repository: REPOSITORY, base: 'master', branch: 'feat/spatial-index' });
    expect(result.link).to.equal('linked');
    expect(result.pullRequest).to.deep.include({ action: 'created', number: 1, title: ISSUE_TITLE });
    expect(result.branchUrl).to.equal(`https://github.com/${REPOSITORY}/tree/feat/spatial-index`);
    // GitHub creates the linked branch where the branch forks, so the push fast-forwards it.
    const mutation = github.requests.find(({ body }) => body?.query?.includes('createLinkedBranch'));
    expect(mutation.body.variables.input).to.deep.equal({
      issueId: 'I_7',
      repositoryId: 'R_engine',
      name: 'feat/spatial-index',
      oid: forkPoint,
    });
    expect(remoteHead('feat/spatial-index')).to.equal(git(work, 'rev-parse', 'HEAD'));
    expect(remoteHead('master')).to.equal(forkPoint);

    const [pull] = github.state.pulls;
    expect(pull).to.deep.include({ title: ISSUE_TITLE, head: { ref: 'feat/spatial-index' }, base: { ref: 'master' } });
    expect(pull.body).to.include('Closes underpostnet/engine#7');
    expect(pull.body).to.include('**Development type:** Feature · `feat/spatial-index`');
    expect(pull.body).to.include('feat(cyberia): add spatial entity indexing');
    for (const section of [
      '## Summary',
      '## Testing',
      '## Compatibility and breaking changes',
      '## Acceptance criteria',
    ])
      expect(pull.body).to.include(section);
    expect(pull.labels.map(({ name }) => name)).to.deep.equal(['type: feature']);
    expect(github.requests.some(({ url }) => url.includes('/dispatches'))).to.equal(false);
    expect(github.requests.every(({ headers }) => headers.Authorization === `Bearer ${TOKEN}`)).to.equal(true);
  });

  it('changes nothing on a repeated run, and keeps the edits people made around the managed block', async () => {
    await publish();
    const writes = github.writes().length;
    const again = await publish();
    expect(again.pullRequest).to.deep.include({ action: 'unchanged', number: 1 });
    expect(again.push).to.equal('up-to-date');
    expect(github.writes()).to.have.length(writes);
    expect(github.state.pulls).to.have.length(1);

    const [pull] = github.state.pulls;
    pull.title = 'feat(cyberia): add spatial entity indexing by cell';
    pull.body = `${pull.body}\n\nReviewer note: measured on the sample world.`;
    commit(work, 'src/index.js', 'export default 2;\n', 'test(cyberia): cover spatial entity indexing');
    const updated = await publish();
    expect(updated.pullRequest).to.deep.include({ action: 'updated', number: 1 });
    expect(github.state.pulls).to.have.length(1);
    expect(pull.title).to.equal('feat(cyberia): add spatial entity indexing by cell');
    expect(pull.body).to.include('Reviewer note: measured on the sample world.');
    expect(pull.body).to.include('test(cyberia): cover spatial entity indexing');
    expect(pull.body.match(/<!-- underpost:development:start -->/g)).to.have.length(1);
    expect(remoteHead('feat/spatial-index')).to.equal(git(work, 'rev-parse', 'HEAD'));
  });

  it('leaves a body without the managed block as it is, and says so', async () => {
    await publish();
    github.state.pulls[0].body = 'Written by hand. Closes underpostnet/engine#7';
    commit(work, 'b.txt', 'b', 'feat(cyberia): index portals');
    const result = await publish();
    expect(result.pullRequest.action).to.equal('unchanged');
    expect(github.state.pulls[0].body).to.equal('Written by hand. Closes underpostnet/engine#7');
    expect(result.warnings.join('\n')).to.include('has no managed block');
  });

  it('references the Issue without closing it for one step of a development', async () => {
    await publish({ keepIssueOpen: true });
    expect(github.state.pulls[0].body).to.include('Refs underpostnet/engine#7');
    expect(github.state.pulls[0].body).to.not.match(/Closes underpostnet\/engine#7/);
  });

  it('takes an Issue of another repository of the organization, and refuses one outside it', async () => {
    github.state.issues['underpost/cyberia-server#3'] = {
      number: 3,
      title: 'Index entities on the server',
      state: 'open',
      node_id: 'I_server_3',
      labels: [],
    };
    const result = await publish({ issue: 'underpost/cyberia-server#3' });
    expect(result.issue.reference).to.equal('underpost/cyberia-server#3');
    expect(github.state.pulls[0].body).to.include('Closes underpost/cyberia-server#3');
    // A plain Issue title takes the commit type of the development type.
    expect(github.state.pulls[0].title).to.equal('feat: Index entities on the server');
    const mutation = github.requests.find(({ body }) => body?.query?.includes('createLinkedBranch'));
    expect(mutation.body.variables.input).to.include({ issueId: 'I_server_3', repositoryId: 'R_engine' });

    expect(await refusalOf(() => publish({ issue: 'someone/else#3' }))).to.include(
      'outside underpostnet and underpost',
    );
  });

  it('reads only on a dry run', async () => {
    const result = await publish({ dryRun: true });
    expect(result).to.deep.include({ dryRun: true, link: 'to-link', push: 'push' });
    expect(result.pullRequest).to.deep.include({ action: 'created', title: ISSUE_TITLE });
    expect(github.writes()).to.deep.equal([]);
    expect(hasRemoteBranch('feat/spatial-index')).to.equal(false);
  });

  it('refuses the default branch, a branch outside the five types and a detached HEAD', async () => {
    git(work, 'switch', '-q', 'master');
    expect(await refusalOf(publish)).to.include('master is the default branch');
    git(work, 'switch', '-q', '-c', 'feature/Spatial_Index');
    expect(await refusalOf(publish)).to.include("'feature/Spatial_Index' is not a development branch");
    git(work, 'switch', '-q', '--detach', 'HEAD');
    expect(await refusalOf(publish)).to.include('HEAD is detached');
    expect(github.writes()).to.deep.equal([]);
  });

  it('refuses a missing, an unknown and a closed Issue, and a pull request named as one', async () => {
    expect(await refusalOf(() => publish({ issue: '' }))).to.include('--pr needs --issue');
    expect(await refusalOf(() => publish({ issue: 'next week' }))).to.include('is not an Issue reference');
    expect(await refusalOf(() => publish({ issue: '404' }))).to.include('underpostnet/engine#404 does not exist');
    github.state.issues[`${REPOSITORY}#7`].state = 'closed';
    expect(await refusalOf(publish)).to.include('underpostnet/engine#7 is closed');
    github.state.issues[`${REPOSITORY}#8`] = { number: 8, title: 'x', state: 'open', node_id: 'P', pull_request: {} };
    expect(await refusalOf(() => publish({ issue: '8' }))).to.include('is a pull request, not an Issue');
    expect(github.writes()).to.deep.equal([]);
    expect(hasRemoteBranch('feat/spatial-index')).to.equal(false);
  });

  it('refuses a work tree or an engine-private checkout with unpublished changes', async () => {
    fs.outputFileSync(path.join(work, 'notes.txt'), 'draft');
    expect(await refusalOf(publish)).to.include('the work tree holds 1 uncommitted changes (notes.txt)');
    fs.removeSync(path.join(work, 'notes.txt'));

    const privateCheckout = path.join(work, 'engine-private');
    git(base, 'init', '-q', '-b', 'master', privateCheckout);
    fs.outputFileSync(path.join(privateCheckout, 'conf/dd-core/.env.production'), 'SECRET=1\n');
    expect(await refusalOf(publish)).to.include('engine-private holds 1 unpublished changes');
    expect(github.writes()).to.deep.equal([]);
  });

  it('refuses without a credential, without push access and when GitHub rejects the credential', async () => {
    vi.stubEnv('GITHUB_TOKEN', '');
    expect(await refusalOf(publish)).to.include('needs a GitHub credential');
    vi.stubEnv('GITHUB_TOKEN', TOKEN);
    github.state.repository.permissions = { push: false };
    expect(await refusalOf(publish)).to.include('cannot push to underpostnet/engine');
    github.state.failures[`GET /repos/${REPOSITORY}`] = { status: 401, body: { message: 'Bad credentials' } };
    expect(await refusalOf(publish)).to.include(
      'the GitHub credential is not allowed (GET /repos/underpostnet/engine: 401',
    );
    expect(hasRemoteBranch('feat/spatial-index')).to.equal(false);
  });

  it('stops on a failed request after the push, with what GitHub said', async () => {
    github.state.failures[`POST /repos/${REPOSITORY}/pulls`] = {
      status: 422,
      body: { message: 'Validation Failed' },
    };
    const error = await publish().catch((thrown) => thrown);
    expect(error.reason).to.equal('invalid');
    expect(error.message).to.include('422 Validation Failed');
    github.state.failures[`POST /repos/${REPOSITORY}/pulls`] = {
      status: 403,
      body: { message: 'Resource not accessible by personal access token' },
    };
    expect(await refusalOf(publish)).to.include('opening the pull request of feat/spatial-index');
  });

  it('opens the pull request when the linked branches are unreadable, and warns', async () => {
    github.state.failures['POST /graphql'] = {
      status: 200,
      body: {
        errors: [{ type: 'INSUFFICIENT_SCOPES', message: 'Your token has not been granted the required scopes' }],
      },
    };
    const result = await publish();
    expect(result.link).to.equal('unlinked');
    expect(result.pullRequest.action).to.equal('created');
    expect(result.warnings.join('\n')).to.include('unreadable');
  });

  it('warns that a branch already on origin cannot be linked, and still opens its pull request', async () => {
    git(work, 'push', '-q', 'origin', 'HEAD:refs/heads/feat/spatial-index');
    const result = await publish();
    expect(result.link).to.equal('unlinked');
    expect(result.warnings.join('\n')).to.include('exists on origin and is not linked');
    expect(github.requests.some(({ body }) => body?.query?.includes('createLinkedBranch'))).to.equal(false);
    expect(result.pullRequest.action).to.equal('created');
  });

  it('refuses a branch behind origin, and replaces a diverged one only with force, under a lease', async () => {
    await publish();
    const other = checkout('other');
    git(other, 'switch', '-q', 'feat/spatial-index');
    const theirs = commit(other, 'c.txt', 'c', 'feat(cyberia): index chunks');
    git(other, 'push', '-q', 'origin', 'feat/spatial-index');
    expect(await refusalOf(publish)).to.include('holds 1 commits this checkout lacks: underpost pull . first');

    commit(work, 'd.txt', 'd', 'feat(cyberia): index regions');
    expect(await refusalOf(publish)).to.include('diverged (1 ahead, 1 behind)');
    expect(remoteHead('feat/spatial-index')).to.equal(theirs);
    const forced = await publish({ force: true });
    expect(forced.push).to.equal('force-with-lease');
    expect(remoteHead('feat/spatial-index')).to.equal(git(work, 'rev-parse', 'HEAD'));
    expect(github.state.pulls).to.have.length(1);
  });

  it('refuses a branch whose pull request was closed or merged, before it pushes', async () => {
    await publish();
    commit(work, 'e.txt', 'e', 'feat(cyberia): index paths');
    github.state.pulls[0].state = 'closed';
    expect(await refusalOf(publish)).to.include('pull request #1 of feat/spatial-index is closed');
    github.state.pulls[0].merged_at = '2026-11-28T00:00:00Z';
    expect(await refusalOf(publish)).to.include('is merged');
    expect(remoteHead('feat/spatial-index')).to.not.equal(git(work, 'rev-parse', 'HEAD'));
  });

  it('refuses a branch with no commit the default branch lacks', async () => {
    git(work, 'reset', '-q', '--hard', 'origin/master');
    expect(await refusalOf(publish)).to.include('holds no commit that master lacks');
  });

  it('runs the preflight after the local checks and before any write', async () => {
    const preflight = vi.fn(() => {
      throw new Error('Secrets detected');
    });
    expect(await refusalOf(() => publish({ preflight }))).to.equal('Secrets detected');
    expect(preflight).toHaveBeenCalledOnce();
    expect(github.writes()).to.deep.equal([]);
    expect(hasRemoteBranch('feat/spatial-index')).to.equal(false);
  });

  it('reports the Status of the Issue in the configured Project, and warns when it cannot read it', async () => {
    store.values.GITHUB_PROJECT_NUMBER = '4';
    github.state.projectItems = [
      { project: { number: 4, title: 'Underpost', owner: { login: 'underpost' } }, status: { name: 'In Progress' } },
    ];
    expect((await publish()).project).to.deep.equal({
      owner: 'underpost',
      number: 4,
      tracked: true,
      status: 'In Progress',
    });
    github.state.projectItems = [];
    const missing = await publish();
    expect(missing.project.tracked).to.equal(false);
    expect(missing.warnings.join('\n')).to.include('is not in Project underpost#4');

    store.values.GITHUB_PROJECT_OWNER = 'underpostnet';
    github.state.projectItems = [
      { project: { number: 4, title: 'Underpost', owner: { login: 'underpostnet' } }, status: { name: 'Ready' } },
    ];
    expect((await publish()).project).to.include({ owner: 'underpostnet', tracked: true, status: 'Ready' });

    github.state.failures['POST /graphql'] = {
      status: 200,
      body: { errors: [{ type: 'INSUFFICIENT_SCOPES', message: "The 'projectsV2' field requires read:project" }] },
    };
    const unreadable = await publish();
    expect(unreadable.project).to.include({ tracked: null });
    expect(unreadable.pullRequest.action).to.equal('unchanged');
    expect(unreadable.warnings.join('\n')).to.include('Project underpostnet#4 is unreadable');
  });

  describe('as template-deploy', () => {
    let harness;
    beforeEach(() => {
      process.chdir(work);
      harness = shellHarness();
    });
    afterEach(() => {
      harness.restore();
      vi.mocked(console.log).mockRestore?.();
    });

    it('publishes the pull request, runs the secrets scan, and dispatches no workflow', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const result = await UnderpostRun.RUNNERS['template-deploy']('', { pr: true, issue: '7' });
      expect(result.pullRequest.action).to.equal('created');
      expect(harness.ran('npm run security:secrets')).to.equal(true);
      expect(harness.ran('push-bundle')).to.equal(false);
      expect(harness.ran('shared-dir')).to.equal(false);
      expect(github.requests.some(({ url }) => url.includes('/dispatches'))).to.equal(false);
      expect(hasRemoteBranch('master') && remoteHead('master')).to.equal(git(work, 'rev-parse', 'origin/master'));
    });

    it('takes no deploy path and no --build in pull request mode', async () => {
      for (const [target, options] of [
        ['sync-engine-core', { pr: true, issue: '7' }],
        ['', { pr: true, issue: '7', build: true }],
      ])
        await expect(UnderpostRun.RUNNERS['template-deploy'](target, options)).rejects.toThrow(
          'it takes no deploy path and no --build',
        );
      await expect(UnderpostRun.RUNNERS['template-deploy']('', { issue: '7' })).rejects.toThrow('take --pr');
      expect(github.requests).to.deep.equal([]);
    });

    it('refuses to deploy from a development branch, before it scans, pushes or dispatches', async () => {
      await expect(UnderpostRun.RUNNERS['template-deploy']('sync-engine-core', {})).rejects.toThrow(
        'template-deploy publishes master, and feat/spatial-index is checked out',
      );
      expect(harness.calls).to.deep.equal([]);
      expect(github.writes()).to.deep.equal([]);
      expect(hasRemoteBranch('feat/spatial-index')).to.equal(false);
    });

    it('refuses to push private configuration to a repository that is not private', async () => {
      git(work, 'switch', '-q', 'master');
      const privateRemote = path.join(base, 'engine-private.git');
      git(base, 'init', '-q', '--bare', '-b', 'master', privateRemote);
      const privateCheckout = path.join(work, 'engine-private');
      git(base, 'clone', '-q', `file://${privateRemote}`, privateCheckout);
      git(privateCheckout, 'config', 'user.name', 'fixture');
      git(privateCheckout, 'config', 'user.email', 'fixture@example.test');
      commit(privateCheckout, 'conf/dd-core/conf.server.json', '{}', 'chore: conf');
      git(privateCheckout, 'push', '-q', 'origin', 'master');
      const privateOrigin = 'https://github.com/underpostnet/engine-private.git';
      git(privateCheckout, 'config', `url.file://${privateRemote}.insteadOf`, privateOrigin);
      git(privateCheckout, 'remote', 'set-url', 'origin', privateOrigin);
      commit(privateCheckout, 'conf/dd-core/conf.client.json', '{}', 'chore: unpublished conf');
      const published = execFileSync('git', ['--git-dir', privateRemote, 'rev-parse', 'master'], { encoding: 'utf8' });
      const metadata = github.state.repository;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url) => {
          const body = url.endsWith('/engine-private')
            ? { ...metadata, full_name: 'underpostnet/engine-private' }
            : metadata;
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            arrayBuffer: async () => Buffer.from(JSON.stringify(body)),
          };
        }),
      );
      await expect(UnderpostRun.RUNNERS['template-deploy']('', {})).rejects.toThrow(
        'underpostnet/engine-private is public: private configuration is pushed to private repositories only',
      );
      expect(execFileSync('git', ['--git-dir', privateRemote, 'rev-parse', 'master'], { encoding: 'utf8' })).to.equal(
        published,
      );
      expect(vi.mocked(fetch).mock.calls.some(([url]) => url.includes('/dispatches'))).to.equal(false);
    });
  });
});

describe('the change summary of a merge into the default branch', () => {
  let base;
  let repo;
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim();
  const commit = (file, message, date) => {
    fs.outputFileSync(path.join(repo, file), `${file}\n`);
    git('add', '--', file);
    execFileSync('git', ['commit', '-q', '-m', message], {
      cwd: repo,
      env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
      stdio: 'pipe',
    });
    return git('rev-parse', 'HEAD');
  };
  const entries = (since) =>
    changeSummaryFactory({ path: repo, since }).entries.map(({ scope, subject }) => [scope, subject]);

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'underpost-merge-summary-'));
    repo = path.join(base, 'engine');
    execFileSync('git', ['init', '-q', '-b', 'master', repo]);
    git('config', 'user.name', 'fixture');
    git('config', 'user.email', 'fixture@example.test');
    git('remote', 'add', 'origin', ORIGIN);
    commit('seed', 'chore: seed', '2026-11-01T00:00:00Z');
  });
  afterEach(() => fs.removeSync(base));

  it('summarizes the squash commit by its Conventional subject, the pull request title', () => {
    const before = git('rev-parse', 'HEAD');
    commit('squash', 'feat(github): add pull request mode (#12)', '2026-11-03T00:00:00Z');
    expect(entries(before)).to.deep.equal([['github', 'add pull request mode (#12)']]);
  });

  it('summarizes the commits a merge commit brings, and none it already held', () => {
    git('switch', '-q', '-c', 'feat/pull-request-mode');
    commit('one', 'feat(github): ✨ add pull request mode', '2026-11-02T00:00:00Z');
    commit('two', '[cli] Add the --pr option', '2026-11-02T01:00:00Z');
    git('switch', '-q', 'master');
    // Committed after the branch commits: a count of commits would take it, a range does not.
    commit('master', 'fix(engine): 🐛 keep the default branch', '2026-11-04T00:00:00Z');
    const before = git('rev-parse', 'HEAD');
    execFileSync(
      'git',
      [
        'merge',
        '-q',
        '--no-ff',
        '-m',
        'Merge pull request #12 from underpostnet/feat/pull-request-mode',
        'feat/pull-request-mode',
      ],
      {
        cwd: repo,
        env: { ...process.env, GIT_COMMITTER_DATE: '2026-11-05T00:00:00Z', GIT_AUTHOR_DATE: '2026-11-05T00:00:00Z' },
        stdio: 'pipe',
      },
    );
    expect(entries(before)).to.deep.equal([
      ['cli', 'Add the --pr option'],
      ['github', 'add pull request mode'],
    ]);
  });

  it('summarizes every commit a rebase brings, and the head commit when the history was rewritten', () => {
    const before = git('rev-parse', 'HEAD');
    commit('a', 'refactor(github): centralize pull request operations', '2026-11-02T00:00:00Z');
    commit('b', 'ci(engine): add pull request validation', '2026-11-02T01:00:00Z');
    expect(entries(before)).to.deep.equal([
      ['engine', 'add pull request validation'],
      ['github', 'centralize pull request operations'],
    ]);
    expect(entries('0'.repeat(40))).to.deep.equal([['engine', 'add pull request validation']]);
  });

  it('keeps the Change-Summary trailer and the Refs footer in one footer block Git reads', () => {
    const summary = resolveChangeSummary('[cli] Add the --pr option');
    const message = commitMessageFactory({
      type: 'ci',
      scope: 'package-pwa-microservices-template-ghpkg',
      description: changeMessage(summary),
      issue: 'underpostnet/engine#12',
    });
    const trailers = execFileSync('git', ['interpret-trailers', '--parse'], { input: message, encoding: 'utf8' });
    expect(
      trailers
        .split('\n')
        .filter(Boolean)
        .map((line) => line.split(':')[0]),
    ).to.deep.equal(['Change-Summary', 'Refs']);
    expect(resolveChangeSummary(message)).to.deep.equal(summary);
  });
});
