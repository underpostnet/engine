/**
 * The GitHub client: repository metadata, workflow dispatch, repository contents, Issues, pull
 * requests and the branches linked to an Issue, authenticated by {@link githubCredential} as a bearer
 * header only. It runs Node `fetch` against the REST and GraphQL APIs; no GitHub CLI and no SDK.
 *
 * A failed request throws a {@link GithubError} whose `reason` tells an authorization problem from a
 * missing resource, a refused input and an unavailable service. Dispatches and downloads log one trace
 * record each; the development lifecycle traces its pull request operation as one record.
 * @module packages/underpost-cli/src/server/github/github-client.js
 * @namespace GithubClient
 */

import fs from 'fs-extra';
import nodePath from 'node:path';
import { loggerFactory, traceOperation } from '@underpostnet/runtime/logging';
import { githubCredential, githubSlug, remoteUrlFactory } from '@underpostnet/runtime/git';

const logger = loggerFactory(import.meta);

const API_ROOT = 'https://api.github.com';
const API_VERSION = '2022-11-28';

/**
 * A GitHub request that failed: `reason` is `authentication` (401), `forbidden` (403), `rate-limited`,
 * `not-found` (404), `conflict` (409), `invalid` (422), `unavailable` (5xx) or `error`.
 * @memberof GithubClient
 */
class GithubError extends Error {
  constructor(message, { status = 0, reason = 'error' } = {}) {
    super(message);
    this.name = 'GithubError';
    this.status = status;
    this.reason = reason;
  }
}

const statusReason = (status, response) => {
  if (status === 403 && response.headers.get('x-ratelimit-remaining') === '0') return 'rate-limited';
  return (
    {
      401: 'authentication',
      403: 'forbidden',
      404: 'not-found',
      409: 'conflict',
      422: 'invalid',
    }[status] ?? (status >= 500 ? 'unavailable' : 'error')
  );
};

/**
 * The `owner/repo` of a GitHub repository reference.
 * @param {string} repository - `owner/repo` or a GitHub URL.
 * @returns {string}
 * @throws {GithubError} When the reference names no GitHub repository.
 * @memberof GithubClient
 */
const githubRepository = (repository) => {
  const slug = githubSlug(remoteUrlFactory(repository));
  if (!slug) throw new GithubError(`'${repository}' names no GitHub repository`, { reason: 'invalid' });
  return slug;
};

/**
 * One GitHub REST request.
 * @param {string} method
 * @param {string} route - Path below the API root, e.g. `/repos/o/r`.
 * @param {object} [options]
 * @param {object} [options.body] - JSON body.
 * @param {string} [options.token] - A token for this request only.
 * @param {boolean} [options.raw] - The response is the raw content of a file, as bytes.
 * @returns {Promise<{status: number, data: *}>} `data` is the parsed JSON, the bytes when `raw`, or null for an empty response.
 * @throws {GithubError}
 * @memberof GithubClient
 */
const githubRequest = async (method, route, { body, token, raw = false } = {}) => {
  const credential = githubCredential({ token });
  const response = await fetch(`${API_ROOT}${route}`, {
    method,
    headers: {
      Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
      'User-Agent': 'underpost-cli',
      'X-GitHub-Api-Version': API_VERSION,
      ...(credential ? { Authorization: `Bearer ${credential.token}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!response.ok) {
    const text = bytes.toString('utf8');
    let detail = text.trim().slice(0, 300);
    try {
      detail = JSON.parse(text).message || detail;
    } catch {
      // A body that is not JSON is reported as it is.
    }
    throw new GithubError(`${method} ${route}: ${response.status} ${detail}`, {
      status: response.status,
      reason: statusReason(response.status, response),
    });
  }
  if (raw) return { status: response.status, data: bytes };
  return { status: response.status, data: bytes.length ? JSON.parse(bytes.toString('utf8')) : null };
};

const trace = (operation, context, token, run) =>
  traceOperation(
    logger,
    `github ${operation}`,
    { ...context, credential: githubCredential({ token })?.source ?? 'none' },
    run,
  );

/**
 * The metadata of a repository.
 * @param {string} repository - `owner/repo` or a GitHub URL.
 * @param {object} [options]
 * @param {string} [options.token]
 * @returns {Promise<{repository: string, defaultBranch: string, visibility: string, archived: boolean,
 *   permissions: object, url: string, nodeId: string}>}
 * @memberof GithubClient
 */
const repositoryMetadata = async (repository, { token } = {}) => {
  const slug = githubRepository(repository);
  const { data } = await githubRequest('GET', `/repos/${slug}`, { token });
  return {
    repository: data.full_name,
    defaultBranch: data.default_branch,
    visibility: data.visibility,
    archived: data.archived,
    permissions: data.permissions ?? {},
    url: data.html_url,
    nodeId: data.node_id,
  };
};

/** Items per page of a REST listing: the GitHub maximum. */
const PAGE_SIZE = 100;

/** Every item of a REST listing route, page by page. */
const listAll = async (route, { token } = {}) => {
  const items = [];
  for (let page = 1; ; page++) {
    const separator = route.includes('?') ? '&' : '?';
    const { data } = await githubRequest('GET', `${route}${separator}per_page=${PAGE_SIZE}&page=${page}`, { token });
    items.push(...data);
    if (data.length < PAGE_SIZE) return items;
  }
};

/** The account of the credential, or null when there is none or it is not a user (an Actions token). */
const viewerAccount = async ({ token } = {}) => {
  if (!githubCredential({ token })) return null;
  try {
    return (await githubRequest('GET', '/user', { token })).data;
  } catch (error) {
    if (error.reason === 'forbidden') return null;
    throw error;
  }
};

/**
 * Every repository of a user or an organization that the credential can read. GitHub lists the private
 * repositories of a user only to that user, and those of an organization only to its members. `complete`
 * is true only when the listed counts equal the public and private counts GitHub reports for the owner.
 * @param {string} owner - A user or organization login.
 * @param {object} [options]
 * @param {string} [options.token]
 * @returns {Promise<{owner: string, ownerType: string, credential: {login: string, source: string}|null,
 *   listed: {public: number, private: number, internal: number}, reported: {public: number|null, private: number|null},
 *   pages: number, complete: boolean, observedAt: string, repositories: object[]}>}
 * @throws {GithubError} `invalid` for a malformed login, `not-found` for an unknown owner.
 * @memberof GithubClient
 */
const ownerRepositories = async (owner, { token } = {}) => {
  const login = `${owner ?? ''}`.trim();
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login))
    throw new GithubError(`'${owner}' is not a GitHub login`, { reason: 'invalid' });
  const { data: account } = await githubRequest('GET', `/users/${login}`, { token });
  const viewer = await viewerAccount({ token });
  const organization = account.type === 'Organization';
  const self = !organization && viewer?.login?.toLowerCase() === account.login.toLowerCase();
  const route = organization
    ? `/orgs/${account.login}/repos?type=all`
    : self
      ? '/user/repos?affiliation=owner&visibility=all'
      : `/users/${account.login}/repos?type=owner`;
  const details = organization
    ? (await githubRequest('GET', `/orgs/${account.login}`, { token })).data
    : self
      ? viewer
      : account;
  const repositories = (await listAll(route, { token }))
    .map((repository) => ({
      repository: repository.full_name,
      name: repository.name,
      visibility: repository.visibility ?? (repository.private ? 'private' : 'public'),
      archived: repository.archived === true,
      fork: repository.fork === true,
      template: repository.is_template === true,
      defaultBranch: repository.default_branch ?? null,
      description: repository.description ?? '',
      url: repository.html_url,
      updatedAt: repository.updated_at ?? null,
      pushedAt: repository.pushed_at ?? null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const listed = { public: 0, private: 0, internal: 0 };
  for (const { visibility } of repositories) listed[visibility] = (listed[visibility] ?? 0) + 1;
  const reported = {
    public: details.public_repos ?? null,
    private: details.owned_private_repos ?? details.total_private_repos ?? null,
  };
  return {
    owner: account.login,
    ownerType: organization ? 'organization' : 'user',
    credential: viewer ? { login: viewer.login, source: githubCredential({ token }).source } : null,
    listed,
    reported,
    pages: Math.floor(repositories.length / PAGE_SIZE) + 1,
    observedAt: new Date().toISOString(),
    complete:
      reported.public === listed.public &&
      reported.private !== null &&
      reported.private === listed.private + listed.internal,
    repositories,
  };
};

/** The GraphQL error types that mean the credential may not read or write the resource. */
const GRAPHQL_FORBIDDEN = new Set(['FORBIDDEN', 'INSUFFICIENT_SCOPES']);

/**
 * One GitHub GraphQL request. An answer that carries errors throws, partial data included.
 * @param {string} query
 * @param {object} [variables]
 * @param {object} [options]
 * @param {string} [options.token]
 * @returns {Promise<object>} The `data` of the answer.
 * @throws {GithubError} `forbidden`, `not-found` or `invalid` for an answer with errors.
 * @memberof GithubClient
 */
const githubGraphql = async (query, variables = {}, { token } = {}) => {
  const { data } = await githubRequest('POST', '/graphql', { token, body: { query, variables } });
  const errors = data?.errors ?? [];
  if (!errors.length) return data?.data ?? {};
  const [{ type }] = errors;
  throw new GithubError(`graphql: ${errors.map(({ message }) => message).join('; ')}`, {
    reason: GRAPHQL_FORBIDDEN.has(type) ? 'forbidden' : type === 'NOT_FOUND' ? 'not-found' : 'invalid',
  });
};

/**
 * An Issue. A pull request shares the number space of Issues and is refused.
 * @param {object} params
 * @param {string} params.repository - `owner/repo` or a GitHub URL.
 * @param {number} params.number
 * @param {string} [params.token]
 * @returns {Promise<{repository: string, number: number, title: string, state: string, url: string,
 *   nodeId: string, labels: string[]}>}
 * @throws {GithubError} `not-found` for no Issue, `invalid` for a pull request.
 * @memberof GithubClient
 */
const issueMetadata = async ({ repository, number, token }) => {
  const slug = githubRepository(repository);
  const { data } = await githubRequest('GET', `/repos/${slug}/issues/${Number.parseInt(number, 10)}`, { token });
  if (data.pull_request)
    throw new GithubError(`${slug}#${data.number} is a pull request, not an Issue`, { reason: 'invalid' });
  return {
    repository: slug,
    number: data.number,
    title: data.title,
    state: data.state,
    url: data.html_url,
    nodeId: data.node_id,
    labels: (data.labels ?? []).map((label) => label.name ?? label),
  };
};

/** A pull request of the REST API; `state` is `open`, `closed` or `merged`. */
const pullRequestFactory = (data) => ({
  number: data.number,
  state: data.merged_at ? 'merged' : data.state,
  title: data.title,
  body: data.body ?? '',
  url: data.html_url,
  head: data.head?.ref,
  base: data.base?.ref,
  labels: (data.labels ?? []).map((label) => label.name ?? label),
});

/**
 * The pull requests from a branch of a repository into a base branch, newest first, in any state.
 * @param {object} params
 * @param {string} params.repository
 * @param {string} params.head - The branch, in the same repository.
 * @param {string} params.base
 * @param {string} [params.token]
 * @returns {Promise<ReturnType<typeof pullRequestFactory>[]>}
 * @memberof GithubClient
 */
const branchPullRequests = async ({ repository, head, base, token }) => {
  const slug = githubRepository(repository);
  const query = new URLSearchParams({ head: `${slug.split('/')[0]}:${head}`, base, state: 'all', per_page: '100' });
  const { data } = await githubRequest('GET', `/repos/${slug}/pulls?${query}`, { token });
  return data.map(pullRequestFactory);
};

/**
 * Opens a pull request.
 * @param {object} params
 * @param {string} params.repository
 * @param {string} params.head
 * @param {string} params.base
 * @param {string} params.title
 * @param {string} params.body
 * @param {string} [params.token]
 * @returns {Promise<ReturnType<typeof pullRequestFactory>>}
 * @memberof GithubClient
 */
const createPullRequest = async ({ repository, head, base, title, body, token }) => {
  const slug = githubRepository(repository);
  const { data } = await githubRequest('POST', `/repos/${slug}/pulls`, { token, body: { title, head, base, body } });
  return pullRequestFactory(data);
};

/**
 * Replaces the body of a pull request; its title and its state stay.
 * @param {object} params
 * @param {string} params.repository
 * @param {number} params.number
 * @param {string} params.body
 * @param {string} [params.token]
 * @returns {Promise<ReturnType<typeof pullRequestFactory>>}
 * @memberof GithubClient
 */
const updatePullRequestBody = async ({ repository, number, body, token }) => {
  const slug = githubRepository(repository);
  const { data } = await githubRequest('PATCH', `/repos/${slug}/pulls/${number}`, { token, body: { body } });
  return pullRequestFactory(data);
};

/**
 * Adds labels to an Issue or a pull request, keeping the labels it has.
 * @param {object} params
 * @param {string} params.repository
 * @param {number} params.number
 * @param {string[]} params.labels
 * @param {string} [params.token]
 * @returns {Promise<string[]>} The labels it holds afterwards.
 * @memberof GithubClient
 */
const addLabels = async ({ repository, number, labels, token }) => {
  const slug = githubRepository(repository);
  const { data } = await githubRequest('POST', `/repos/${slug}/issues/${number}/labels`, { token, body: { labels } });
  return data.map((label) => label.name ?? label);
};

const repositoryVariables = (repository) => {
  const [owner, name] = githubRepository(repository).split('/');
  return { owner, name };
};

/**
 * The branches linked to an Issue in its Development section.
 * @param {object} params
 * @param {string} params.repository
 * @param {number} params.number
 * @param {string} [params.token]
 * @returns {Promise<Array<{name: string, repository: string}>>}
 * @memberof GithubClient
 */
const issueLinkedBranches = async ({ repository, number, token }) => {
  const data = await githubGraphql(
    `query($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) {
        issue(number: $number) { linkedBranches(first: 50) { nodes { ref { name repository { nameWithOwner } } } } }
      }
    }`,
    { ...repositoryVariables(repository), number: Number.parseInt(number, 10) },
    { token },
  );
  return (data.repository?.issue?.linkedBranches?.nodes ?? [])
    .filter(({ ref }) => ref)
    .map(({ ref }) => ({ name: ref.name, repository: ref.repository.nameWithOwner }));
};

/**
 * Creates a branch on GitHub at a commit and links it to an Issue: the relation `gh issue develop` and
 * the "Create a branch" action of an Issue make. GitHub links only a branch it creates this way.
 * @param {object} params
 * @param {string} params.issueId - The node id of the Issue.
 * @param {string} params.repositoryId - The node id of the repository the branch is created in.
 * @param {string} params.name - The branch name.
 * @param {string} params.oid - The commit the branch starts at; the repository must hold it.
 * @param {string} [params.token]
 * @returns {Promise<string>} The name of the linked branch.
 * @memberof GithubClient
 */
const createLinkedBranch = async ({ issueId, repositoryId, name, oid, token }) => {
  const data = await githubGraphql(
    `mutation($input: CreateLinkedBranchInput!) {
      createLinkedBranch(input: $input) { linkedBranch { ref { name } } }
    }`,
    { input: { issueId, repositoryId, name, oid } },
    { token },
  );
  return data.createLinkedBranch?.linkedBranch?.ref?.name ?? name;
};

/**
 * The organization or user Projects an Issue is an item of, with the Status of each item. Reading
 * a Project needs the `read:project` scope; a repository token reads none.
 * @param {object} params
 * @param {string} params.repository
 * @param {number} params.number
 * @param {string} [params.token]
 * @returns {Promise<Array<{owner: string, number: number, title: string, status: string}>>}
 * @memberof GithubClient
 */
const issueProjectItems = async ({ repository, number, token }) => {
  const data = await githubGraphql(
    `query($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) {
        issue(number: $number) {
          projectItems(first: 20) {
            nodes {
              project { number title owner { ... on Organization { login } ... on User { login } } }
              status: fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } }
            }
          }
        }
      }
    }`,
    { ...repositoryVariables(repository), number: Number.parseInt(number, 10) },
    { token },
  );
  return (data.repository?.issue?.projectItems?.nodes ?? []).map(({ project, status }) => ({
    owner: project.owner?.login ?? '',
    number: project.number,
    title: project.title,
    status: status?.name ?? '',
  }));
};

/**
 * Dispatches a `workflow_dispatch` workflow. GitHub accepting it means a run was created, never that
 * it ran: the result names the run to follow.
 * @param {object} params
 * @param {string} params.repository - `owner/repo` or a GitHub URL.
 * @param {string} params.workflow - Workflow file name or id.
 * @param {string} [params.ref] - The default branch of the repository otherwise.
 * @param {Object<string, *>} [params.inputs] - Empty values are left out.
 * @param {string} [params.token]
 * @returns {Promise<{repository: string, workflow: string, ref: string, runId: number|null, url: string}>}
 * @memberof GithubClient
 */
const dispatchWorkflow = async ({ repository, workflow, ref = '', inputs = {}, token }) => {
  const slug = githubRepository(repository);
  const file = `${workflow ?? ''}`.trim();
  if (!/^[\w.-]+$/.test(file))
    throw new GithubError(`'${workflow}' is not a workflow file name or id`, { reason: 'invalid' });
  return trace('dispatch', { repository: slug, workflow: file, inputs: Object.keys(inputs) }, token, async (record) => {
    record.ref = ref || (await repositoryMetadata(slug, { token })).defaultBranch;
    const values = Object.fromEntries(
      Object.entries(inputs)
        .filter(([, value]) => value !== undefined && value !== null && `${value}` !== '')
        .map(([key, value]) => [key, `${value}`]),
    );
    const { data } = await githubRequest('POST', `/repos/${slug}/actions/workflows/${file}/dispatches`, {
      token,
      body: { ref: record.ref, inputs: values, return_run_details: true },
    });
    record.runId = data?.workflow_run_id ?? null;
    record.url = data?.html_url ?? `https://github.com/${slug}/actions/workflows/${file}`;
    return { repository: slug, workflow: file, ref: record.ref, runId: record.runId, url: record.url };
  });
};

/**
 * The text of one file of a repository.
 * @param {object} params
 * @param {string} params.repository - `owner/repo` or a GitHub URL.
 * @param {string} params.path - Path inside the repository.
 * @param {string} [params.ref] - The default branch otherwise.
 * @param {string} [params.token]
 * @returns {Promise<string|null>} Null when the repository has no such file on that ref.
 * @memberof GithubClient
 */
const repositoryFile = async ({ repository, path, ref = '', token }) => {
  const route = `/repos/${githubRepository(repository)}/contents/${path.split('/').map(encodeURIComponent).join('/')}`;
  try {
    const { data } = await githubRequest('GET', `${route}${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`, {
      token,
      raw: true,
    });
    return data.toString('utf8');
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
};

/**
 * Downloads a directory of a repository, recursively, through the contents API.
 * @param {object} params
 * @param {string} params.repository
 * @param {string} params.directory - Path inside the repository.
 * @param {string} params.target - Local directory; it must not exist unless `overwrite`.
 * @param {string} [params.ref] - The default branch otherwise.
 * @param {boolean} [params.overwrite]
 * @param {string} [params.token]
 * @returns {Promise<{files: string[], target: string}>}
 * @memberof GithubClient
 */
const downloadDirectory = async ({ repository, directory, target, ref = '', overwrite = false, token }) => {
  const slug = githubRepository(repository);
  if (!directory || !target) throw new GithubError('a directory and a target are required', { reason: 'invalid' });
  return trace('download', { repository: slug, directory, path: target, ref }, token, async (record) => {
    if (fs.existsSync(target) && !overwrite)
      throw new GithubError(`${target} exists: pass overwrite to replace it`, { reason: 'conflict' });
    const query = ref ? `?ref=${encodeURIComponent(ref)}` : '';
    const contents = (entry, raw = false) =>
      githubRequest('GET', `/repos/${slug}/contents/${entry.split('/').map(encodeURIComponent).join('/')}${query}`, {
        token,
        raw,
      });
    const files = [];
    const copy = async (entry, destination) => {
      const { data } = await contents(entry);
      if (!Array.isArray(data)) throw new GithubError(`${entry} is not a directory of ${slug}`, { reason: 'invalid' });
      fs.mkdirpSync(destination);
      for (const item of data) {
        const local = nodePath.join(destination, item.name);
        if (item.type === 'dir') await copy(item.path, local);
        else if (item.type === 'file') {
          fs.writeFileSync(local, (await contents(item.path, true)).data);
          files.push(local);
        } else logger.warn(`Skipping ${item.type} ${item.path}`);
      }
    };
    try {
      await copy(directory, target);
    } catch (error) {
      fs.removeSync(target);
      throw error;
    }
    record.files = files.length;
    return { files, target };
  });
};

export {
  GithubError,
  addLabels,
  branchPullRequests,
  createLinkedBranch,
  createPullRequest,
  dispatchWorkflow,
  downloadDirectory,
  githubGraphql,
  githubRepository,
  githubRequest,
  issueLinkedBranches,
  issueMetadata,
  issueProjectItems,
  ownerRepositories,
  repositoryFile,
  repositoryMetadata,
  updatePullRequestBody,
};
