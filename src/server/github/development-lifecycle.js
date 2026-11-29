/**
 * The Underpost development lifecycle: Issue → branch → commit → pull request → CI → merge → CD.
 *
 * The Issue is the record of the work, the typed branch is its workspace, Conventional Commits
 * describe it and the pull request is the review and integration record into the default branch.
 * The organization Project tracks the Issue and the pull request; native auto-add workflows add them.
 *
 * {@link publishPullRequest} is the pull request mode of `underpost run template-deploy`: it publishes
 * the checked out development branch and opens or updates its pull request. It never publishes the
 * default branch, never pushes private configuration and never dispatches a workflow.
 * @module src/server/github/development-lifecycle.js
 * @namespace DevelopmentLifecycle
 */

import fs from 'fs-extra';
import nodePath from 'node:path';
import { loggerFactory, traceOperation } from '../ops/logger.js';
import { environmentValueFactory } from '../runtime/environment.js';
import { repositoryIdentityFactory } from '../storage/repository.js';
import { conventionalSubject } from '../release/commit-message.js';
import { githubCredential } from './github-credential.js';
import {
  GithubError,
  addLabels,
  branchPullRequests,
  createLinkedBranch,
  createPullRequest,
  issueLinkedBranches,
  issueMetadata,
  issueProjectItems,
  repositoryMetadata,
  updatePullRequestBody,
} from './github-client.js';
import {
  branchRelation,
  commitHistory,
  currentBranch,
  fetchRepository,
  githubSlug,
  mergeBase,
  pushRepository,
  remoteUrl,
  repositoryRoot,
  unpushedCommits,
  workingTreeChanges,
} from '../git/git.js';

const logger = loggerFactory(import.meta);

/**
 * The development types: the branch prefix, the Conventional Commit type a generated pull request
 * title takes, and the label of the Issue Form and of the pull request.
 * @type {Readonly<Object<string, {name: string, commit: string, label: string}>>}
 * @memberof DevelopmentLifecycle
 */
const DEVELOPMENT_TYPES = Object.freeze({
  feat: { name: 'Feature', commit: 'feat', label: 'type: feature' },
  chg: { name: 'Change', commit: 'refactor', label: 'type: change' },
  fix: { name: 'Bug fix', commit: 'fix', label: 'type: fix' },
  chore: { name: 'Maintenance', commit: 'chore', label: 'type: chore' },
  exp: { name: 'Experiment', commit: 'feat', label: 'type: experiment' },
});

/** The markers of the block of a pull request body the lifecycle owns. @memberof DevelopmentLifecycle */
const MANAGED_BLOCK = Object.freeze({
  start: '<!-- underpost:development:start -->',
  end: '<!-- underpost:development:end -->',
});

/** The pull request template, relative to the repository root. @memberof DevelopmentLifecycle */
const PULL_REQUEST_TEMPLATE = '.github/pull_request_template.md';

const BRANCH = new RegExp(`^(${Object.keys(DEVELOPMENT_TYPES).join('|')})/([a-z0-9]+(?:-[a-z0-9]+)*)$`);
const ISSUE_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)\/?$/i;
const ISSUE_TEXT = /^(?:([\w.-]+\/[\w.-]+)?#)?(\d+)$/;
const ISSUE_KEYWORD = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?)\b:?\s+(?:[\w.-]+\/[\w.-]+)?#[1-9]\d*/i;
const PULL_REQUEST_COMMITS = 50;

/** An expected refusal: the CLI reports its message without a stack. */
const refusal = (message) => Object.assign(new Error(message), { expected: true });

/**
 * A development branch: `<type>/<slug>`, a type of {@link DEVELOPMENT_TYPES} and a lowercase kebab-case slug.
 * @param {string} name
 * @returns {{name: string, type: string, slug: string, title: string, commit: string, label: string}}
 *   `title` is the name of the development type.
 * @throws {Error} For any other name.
 * @memberof DevelopmentLifecycle
 */
const developmentBranch = (name) => {
  const value = `${name ?? ''}`.trim();
  const match = BRANCH.exec(value);
  if (!match)
    throw refusal(
      `'${value}' is not a development branch: <type>/<slug>, type one of ${Object.keys(DEVELOPMENT_TYPES).join(', ')}, ` +
        'slug in lowercase kebab-case (feat/spatial-index)',
    );
  const { name: title, commit, label } = DEVELOPMENT_TYPES[match[1]];
  return { name: value, type: match[1], slug: match[2], title, commit, label };
};

/**
 * An Issue reference: `123`, `#123`, `owner/repo#123` or an Issue URL.
 * @param {string|number} value
 * @param {object} [options]
 * @param {string} [options.repository] - The `owner/repo` of a reference without one.
 * @returns {{repository: string, number: number, reference: string}} `reference` is `owner/repo#number`.
 * @throws {Error} When the value is no reference, or names no repository.
 * @memberof DevelopmentLifecycle
 */
const issueReference = (value, { repository = '' } = {}) => {
  const text = `${value ?? ''}`.trim();
  const match = ISSUE_URL.exec(text) ?? ISSUE_TEXT.exec(text);
  if (!match || !(Number(match[2]) > 0))
    throw refusal(`'${text}' is not an Issue reference: 123, #123, owner/repo#123 or an Issue URL`);
  const slug = match[1] || repository;
  if (!slug) throw refusal(`'${text}' names no repository: give owner/repo#${match[2]}`);
  const number = Number(match[2]);
  return { repository: slug, number, reference: `${slug}#${number}` };
};

/**
 * The owners whose repositories hold the Issues of a development: the repository owner and the organization.
 * @returns {string[]}
 * @memberof DevelopmentLifecycle
 */
const developmentOwners = () => {
  const { owner, organization } = repositoryIdentityFactory();
  return [...new Set([owner, organization].filter(Boolean))];
};

/**
 * The Project that tracks the development: number `GITHUB_PROJECT_NUMBER` of `GITHUB_PROJECT_OWNER`,
 * the organization of the repository identity by default.
 * @returns {{owner: string, number: number}|null} null while no Project is configured.
 * @memberof DevelopmentLifecycle
 */
const developmentProject = () => {
  const number = Number.parseInt(environmentValueFactory('GITHUB_PROJECT_NUMBER'), 10);
  const owner = environmentValueFactory('GITHUB_PROJECT_OWNER') || repositoryIdentityFactory().organization;
  return number > 0 ? { owner, number } : null;
};

/**
 * The GitHub repository a checkout publishes, when it is the root repository of the platform: the
 * repository of the identity, under the owner or the organization.
 * @param {string} [path='.']
 * @returns {string} `owner/repo`.
 * @throws {Error} When `origin` is not that repository.
 * @memberof DevelopmentLifecycle
 */
const rootRepository = (path = '.') => {
  const slug = githubSlug(remoteUrl(path));
  const { name } = repositoryIdentityFactory();
  const [owner, repository] = slug.split('/');
  if (!slug || repository !== name || !developmentOwners().includes(owner))
    throw refusal(
      `origin of ${nodePath.resolve(path)} is ${slug || 'no GitHub repository'}; template-deploy publishes the root ` +
        `repository ${developmentOwners()
          .map((candidate) => `${candidate}/${name}`)
          .join(' or ')}`,
    );
  return slug;
};

/**
 * The title of a new pull request: the Issue title when it is a Conventional Commit subject, else the
 * Issue title behind the commit type of the development type, so a squash merge commits a
 * Conventional subject.
 * @param {{title: string}} issue
 * @param {{commit: string}} branch - A {@link developmentBranch}.
 * @returns {string}
 * @memberof DevelopmentLifecycle
 */
const pullRequestTitle = (issue, branch) =>
  conventionalSubject(issue.title) ? issue.title.trim() : `${branch.commit}: ${issue.title.trim()}`;

/**
 * The block of a pull request body the lifecycle owns: the Issue keyword, the development type and the commits.
 * @param {object} params
 * @param {string} params.keyword - `Closes` or `Refs`.
 * @param {{reference: string}} params.issue
 * @param {ReturnType<typeof developmentBranch>} params.branch
 * @param {Array<{shortRevision: string, subject: string}>} [params.commits]
 * @returns {string}
 * @memberof DevelopmentLifecycle
 */
const developmentBlock = ({ keyword, issue, branch, commits = [] }) =>
  [
    MANAGED_BLOCK.start,
    `${keyword} ${issue.reference}`,
    '',
    `**Development type:** ${branch.title} · \`${branch.name}\``,
    ...(commits.length
      ? ['', '**Commits**', '', ...commits.map(({ shortRevision, subject }) => `- \`${shortRevision}\` ${subject}`)]
      : []),
    MANAGED_BLOCK.end,
  ].join('\n');

const blockPattern = () => new RegExp(`${MANAGED_BLOCK.start}[\\s\\S]*?${MANAGED_BLOCK.end}`);

/**
 * A pull request body with its managed block replaced; the text around the block stays as people wrote it.
 * @param {string} body - The template for a new pull request, or the body of an open one.
 * @param {string} block - A {@link developmentBlock}.
 * @returns {string|null} null when the body holds no managed block.
 * @memberof DevelopmentLifecycle
 */
const replaceDevelopmentBlock = (body, block) => {
  const text = `${body ?? ''}`;
  return blockPattern().test(text) ? text.replace(blockPattern(), () => block) : null;
};

/**
 * The protocol checks of a pull request: a development branch, a Conventional Commit title and an Issue
 * keyword in the body. The pull request validation workflow runs them.
 * @param {object} params
 * @param {string} params.branch - The head branch.
 * @param {string} params.title
 * @param {string} [params.body]
 * @returns {Array<{check: string, ok: boolean, detail: string}>}
 * @memberof DevelopmentLifecycle
 */
const pullRequestFindings = ({ branch, title, body = '' }) => {
  const findings = [];
  try {
    const { title: type } = developmentBranch(branch);
    findings.push({ check: 'branch', ok: true, detail: `${branch} (${type})` });
  } catch (error) {
    findings.push({ check: 'branch', ok: false, detail: error.message });
  }
  findings.push(
    conventionalSubject(title)
      ? { check: 'title', ok: true, detail: title }
      : {
          check: 'title',
          ok: false,
          detail: `'${title}' is not a Conventional Commit subject: type(scope): description`,
        },
  );
  const keyword = ISSUE_KEYWORD.exec(`${body ?? ''}`.replace(/<!--[\s\S]*?-->/g, ''))?.[0];
  findings.push(
    keyword
      ? { check: 'issue', ok: true, detail: keyword }
      : { check: 'issue', ok: false, detail: 'the body names no Issue: Closes owner/repo#123, or Refs for one step' },
  );
  return findings;
};

/** What GitHub refused, said in the terms of the step that needed it. */
const githubRefusal = (error, step) =>
  error instanceof GithubError && ['authentication', 'forbidden'].includes(error.reason)
    ? refusal(`${step}: the GitHub credential is not allowed (${error.message})`)
    : error;

/**
 * Publishes the checked out development branch and opens or updates its pull request into the
 * default branch of the repository. Every check runs before the first write:
 *
 * - `origin` is the root repository and the credential can push to it;
 * - the branch is a development branch, not the default branch, and holds commits the default branch lacks;
 * - the Issue exists, is open and belongs to a repository of the owner or the organization;
 * - the work tree and `engine-private` hold no unpublished change, and `preflight` passes;
 * - `origin` holds no commit of the branch this checkout lacks; a diverged branch needs `force`,
 *   which replaces it only while it holds what this checkout fetched (force-with-lease);
 * - no closed or merged pull request of the branch exists without an open one.
 *
 * Then it links a branch `origin` does not hold yet to the Issue, pushes the branch, and creates the
 * pull request, or replaces the managed block of the open one. Its title and the rest of its body stay.
 * A repeated run changes nothing more. With `dryRun` it reads only.
 * @param {object} params
 * @param {string} [params.path='.']
 * @param {string} params.issue - An {@link issueReference}.
 * @param {boolean} [params.keepIssueOpen] - `Refs` instead of `Closes`: one step of a development.
 * @param {boolean} [params.force] - Replace a diverged branch with a lease.
 * @param {boolean} [params.dryRun]
 * @param {Function} [params.preflight] - Runs after the local checks; throws to stop.
 * @param {string} [params.token]
 * @returns {Promise<object>} The repository, branch, Issue, link, pull request, Project and warnings.
 * @memberof DevelopmentLifecycle
 */
const publishPullRequest = ({
  path = '.',
  issue: issueValue = '',
  keepIssueOpen = false,
  force = false,
  dryRun = false,
  preflight = () => {},
  token,
}) =>
  traceOperation(logger, 'github pull-request', { path: nodePath.resolve(path), dryRun }, async (record) => {
    const warnings = [];
    const warn = (message) => {
      warnings.push(message);
      logger.warn(message);
    };

    const root = repositoryRoot(path);
    const repository = rootRepository(root);
    record.repository = repository;
    if (!githubCredential({ token }))
      throw refusal('pull request mode needs a GitHub credential: GITHUB_TOKEN, GH_TOKEN or the Underpost env store');
    const metadata = await repositoryMetadata(repository, { token }).catch((error) => {
      throw githubRefusal(error, `reading ${repository}`);
    });
    if (metadata.archived) throw refusal(`${repository} is archived`);
    if (!metadata.permissions.push) throw refusal(`the GitHub credential cannot push to ${repository}`);
    const base = metadata.defaultBranch;

    const name = currentBranch(root);
    if (!name) throw refusal('HEAD is detached: check out the development branch');
    if (name === base)
      throw refusal(
        `${name} is the default branch: pull request mode publishes a development branch ` +
          `(git switch -c feat/<slug>); template-deploy without --pr publishes ${base}`,
      );
    const branch = developmentBranch(name);
    record.ref = branch.name;

    if (!`${issueValue ?? ''}`.trim()) throw refusal('--pr needs --issue: the Issue the development records');
    const reference = issueReference(issueValue, { repository });
    if (!developmentOwners().includes(reference.repository.split('/')[0]))
      throw refusal(`${reference.reference} is outside ${developmentOwners().join(' and ')}`);
    const issue = await issueMetadata({ ...reference, token }).catch((error) => {
      if (error instanceof GithubError && error.reason === 'not-found')
        throw refusal(`${reference.reference} does not exist, or the credential cannot read it`);
      throw githubRefusal(error, `reading ${reference.reference}`);
    });
    if (issue.state !== 'open')
      throw refusal(`${reference.reference} is ${issue.state}: reopen it, or record the work in a new Issue`);
    const keyword = keepIssueOpen ? 'Refs' : 'Closes';

    const changes = workingTreeChanges(root);
    if (changes.length)
      throw refusal(
        `the work tree holds ${changes.length} uncommitted changes (${changes
          .slice(0, 3)
          .map((entry) => entry.path)
          .join(', ')}): commit them with underpost cmt, or discard them`,
      );
    const privatePath = nodePath.join(root, 'engine-private');
    if (fs.existsSync(nodePath.join(privatePath, '.git'))) {
      const privateChanges = workingTreeChanges(privatePath).length;
      const privateCommits = privateChanges ? 0 : unpushedCommits({ path: privatePath, token }).count;
      if (privateChanges || privateCommits)
        throw refusal(
          `engine-private holds ${privateChanges || privateCommits} unpublished ${privateChanges ? 'changes' : 'commits'}: ` +
            'pull request mode never publishes private configuration; publish it from the default branch with ' +
            'template-deploy, or discard it',
        );
    }

    await preflight();

    fetchRepository({ path: root, remote: 'origin', prune: true, token });
    const baseRef = `refs/remotes/origin/${base}`;
    const commits = commitHistory({ path: root, since: baseRef });
    if (!commits.length) throw refusal(`${branch.name} holds no commit that ${base} lacks`);
    const state = branchRelation(root, `refs/remotes/origin/${branch.name}`);
    if (state.relation === 'behind')
      throw refusal(`origin/${branch.name} holds ${state.behind} commits this checkout lacks: underpost pull . first`);
    if (state.relation === 'diverged' && !force)
      throw refusal(
        `${branch.name} and origin/${branch.name} diverged (${state.ahead} ahead, ${state.behind} behind): ` +
          'integrate them, or --force replaces the remote branch while it holds what this checkout fetched',
      );

    const pulls = await branchPullRequests({ repository, head: branch.name, base, token });
    const open = pulls.find((pull) => pull.state === 'open');
    if (!open && pulls.length) {
      const [latest] = pulls;
      throw refusal(
        latest.state === 'merged'
          ? `pull request #${latest.number} of ${branch.name} is merged (${latest.url}): start a new branch from ${base}`
          : `pull request #${latest.number} of ${branch.name} is closed (${latest.url}): reopen it on GitHub and rerun, ` +
              'or publish the work from a new branch',
      );
    }

    const linked = await issueLinkedBranches({ ...reference, token }).then(
      (branches) => branches.some((entry) => entry.name === branch.name && entry.repository === repository),
      (error) => {
        warn(`the branches linked to ${reference.reference} are unreadable: ${error.message}`);
        return null;
      },
    );
    const linkable = linked === false && state.relation === 'missing';
    let link = linked ? 'linked' : linkable ? 'to-link' : 'unlinked';
    const block = developmentBlock({
      keyword,
      issue: reference,
      branch,
      commits: commits.slice(0, PULL_REQUEST_COMMITS),
    });
    const template = nodePath.join(root, PULL_REQUEST_TEMPLATE);
    const body = open
      ? replaceDevelopmentBlock(open.body, block)
      : (fs.existsSync(template) && replaceDevelopmentBlock(fs.readFileSync(template, 'utf8'), block)) || block;
    const result = {
      repository,
      base,
      branch: branch.name,
      branchUrl: `https://github.com/${repository}/tree/${branch.name}`,
      issue: { reference: reference.reference, title: issue.title, url: issue.url, keyword },
      link,
      push: state.relation === 'equal' ? 'up-to-date' : state.relation === 'diverged' ? 'force-with-lease' : 'push',
      pullRequest: open
        ? { action: body === null || body === open.body ? 'unchanged' : 'updated', number: open.number, url: open.url }
        : { action: 'created', title: pullRequestTitle(issue, branch) },
      project: null,
      dryRun,
      warnings,
    };
    if (open && body === null)
      warn(
        `pull request #${open.number} has no managed block: its body stays as it is; keep ${keyword} ${reference.reference} in it`,
      );

    if (!dryRun) {
      if (linkable) {
        // GitHub links only a branch it creates: it starts where the branch forks, so the push fast-forwards it.
        link = await createLinkedBranch({
          issueId: issue.nodeId,
          repositoryId: metadata.nodeId,
          name: branch.name,
          oid: mergeBase(root, 'HEAD', baseRef),
          token,
        }).then(
          () => 'linked',
          (error) => {
            warn(`${branch.name} is not linked to ${reference.reference}: ${error.message}`);
            return 'unlinked';
          },
        );
      } else if (linked === false)
        warn(
          `${branch.name} exists on origin and is not linked to ${reference.reference}: GitHub links a branch it creates ` +
            `from the Issue; the pull request ${keepIssueOpen ? 'references' : 'links'} the Issue through its keyword`,
        );
      result.link = link;
      if (state.relation !== 'equal')
        pushRepository({
          path: root,
          remote: 'origin',
          branch: branch.name,
          forceWithLease: state.relation === 'diverged',
          token,
        });
      if (open && result.pullRequest.action === 'updated')
        await updatePullRequestBody({ repository, number: open.number, body, token }).catch((error) => {
          throw githubRefusal(error, `updating pull request #${open.number}`);
        });
      const pull =
        open ??
        (await createPullRequest({
          repository,
          head: branch.name,
          base,
          title: result.pullRequest.title,
          body,
          token,
        }).catch((error) => {
          throw githubRefusal(error, `opening the pull request of ${branch.name}`);
        }));
      Object.assign(result.pullRequest, { number: pull.number, url: pull.url });
      if (!pull.labels?.includes(branch.label))
        await addLabels({ repository, number: pull.number, labels: [branch.label], token }).catch((error) =>
          warn(`label '${branch.label}' not added to #${pull.number}: ${error.message}`),
        );
    }

    const project = developmentProject();
    if (project)
      result.project = await issueProjectItems({ ...reference, token }).then(
        (items) => {
          const item = items.find((entry) => entry.owner === project.owner && entry.number === project.number);
          if (!item)
            warn(
              `${reference.reference} is not in Project ${project.owner}#${project.number}: ` +
                'its auto-add workflow adds new Issues; add it from the Projects field of the Issue',
            );
          return { ...project, tracked: Boolean(item), status: item?.status ?? '' };
        },
        (error) => {
          warn(`Project ${project.owner}#${project.number} is unreadable: ${error.message} (needs read:project)`);
          return { ...project, tracked: null, status: '' };
        },
      );
    Object.assign(record, { pullRequest: result.pullRequest.number ?? null, action: result.pullRequest.action });
    return result;
  });

export {
  DEVELOPMENT_TYPES,
  MANAGED_BLOCK,
  PULL_REQUEST_TEMPLATE,
  developmentBlock,
  developmentBranch,
  developmentOwners,
  developmentProject,
  issueReference,
  publishPullRequest,
  pullRequestFindings,
  pullRequestTitle,
  replaceDevelopmentBlock,
  rootRepository,
};
