/**
 * The GitHub Actions workflows a push starts: for each workflow of a tree, whether a push to one branch of one
 * repository runs it, directly or through a `workflow_run` chain, which jobs its conditions admit, and which of them
 * can write outside the repository. It fails closed: a condition it cannot decide admits the job, and a reusable
 * workflow, a dynamic or unknown action, or a token whose permissions the workflow does not state counts as an
 * external write. Static and read-only: it reads workflow files, never GitHub.
 * @module packages/underpost-cli/src/server/github/workflow-audit.js
 * @namespace WorkflowAudit
 */

import nodePath from 'node:path';
import { load as yamlLoad } from 'js-yaml';

/** The script and input content that can write outside the repository, by indicator name. */
const EXTERNAL_WRITE_INDICATORS = Object.freeze({
  secrets: /\$\{\{\s*(secrets\.|github\.token\b)/,
  'npm-publish': /\bnpm publish\b/,
  'image-push': /\b(docker|podman|buildah)\s+push\b/,
  'ssh-deploy': /\bssh\s+-|\bscp\s/,
  'workflow-dispatch': /\bgh workflow run\b|\/dispatches\b|\bgh api\b/,
  'git-push': /\bgit push\b/,
  'http-write':
    /\b(curl|wget)\b[^\n]*(\s-X\s*(POST|PUT|PATCH|DELETE)\b|\s--data|\s-d\s|\s-T\s|\s--upload-file|\s-F\s|\s--post-)/,
});

/** The actions that write outside the repository, by `owner/name`, with their indicator. */
const WRITER_ACTIONS = Object.freeze({
  'coverallsapp/github-action': 'coveralls',
  'docker/build-push-action': 'image-push',
  'docker/login-action': 'registry-login',
  'appleboy/ssh-action': 'ssh-deploy',
  'actions/upload-artifact': 'artifact-upload',
  'actions/upload-pages-artifact': 'pages',
  'actions/deploy-pages': 'pages',
});

/** The actions that only read or prepare the runner. Any other action is unknown. */
const READ_ONLY_ACTIONS = Object.freeze([
  'actions/checkout',
  'actions/setup-node',
  'actions/download-artifact',
  'docker/metadata-action',
  'docker/setup-buildx-action',
]);

const UNKNOWN = Symbol('unknown');

/** A GitHub branch filter as a regular expression: `*` stops at `/`, `**` does not; `?`, `+` and `[` match anything. */
const branchPattern = (glob) =>
  /[?+[]/.test(glob)
    ? /^/
    : new RegExp(
        `^${`${glob}`
          .replace(/[.^${}()|\\]/g, '\\$&')
          .replace(/\*\*/g, '\u0000')
          .replace(/\*/g, '[^/]*')
          .replace(/\u0000/g, '.*')}$`,
      );

/** Whether a branch passes a filter list: the last pattern that matches decides, and a `!` pattern excludes. */
const branchesMatch = (patterns, branch) =>
  [].concat(patterns).reduce((matched, pattern) => {
    const negated = `${pattern}`.startsWith('!');
    return branchPattern(negated ? `${pattern}`.slice(1) : pattern).test(branch) ? !negated : matched;
  }, false);

/** The event names of an `on:` value. */
const eventsOf = (on) => (typeof on === 'string' ? [on] : Array.isArray(on) ? on : Object.keys(on ?? {}));

/**
 * Whether a push to a branch starts a workflow, from its `on:` value. A push filter with tags only starts no branch
 * push; `paths` filters count as a match, since any change may touch them.
 * @param {*} on
 * @param {string} branch
 * @returns {boolean}
 * @memberof WorkflowAudit
 */
const pushStarts = (on, branch) => {
  if (!eventsOf(on).includes('push')) return false;
  const push = typeof on === 'object' && !Array.isArray(on) ? on.push : null;
  if (!push) return true;
  const { branches, 'branches-ignore': ignored, tags } = push;
  if (branches) return branchesMatch(branches, branch);
  if (ignored) return !branchesMatch(ignored, branch);
  return !tags;
};

/** The tokens of a GitHub expression. */
const tokenize = (text) => {
  const pattern = /\s*(?:('(?:[^']|'')*')|(\d+(?:\.\d+)?)|(&&|\|\||==|!=|<=|>=|[!<>(),[\].*])|([A-Za-z_][\w-]*))/y;
  const tokens = [];
  let index = 0;
  while (text.slice(index).trim()) {
    pattern.lastIndex = index;
    const match = pattern.exec(text);
    if (!match) throw new Error('unreadable expression');
    index = pattern.lastIndex;
    const [, string, number, operator, name] = match;
    if (string !== undefined) tokens.push({ type: 'value', value: string.slice(1, -1).replaceAll("''", "'") });
    else if (number !== undefined) tokens.push({ type: 'value', value: Number(number) });
    else if (operator) tokens.push({ type: operator });
    else tokens.push({ type: 'name', value: name });
  }
  return tokens;
};

const truth = (value) =>
  value === UNKNOWN
    ? UNKNOWN
    : !(value === false || value === null || value === 0 || value === '' || Number.isNaN(value));
const lower = (value) => (typeof value === 'string' ? value.toLowerCase() : value);
const equal = (a, b) => {
  if (a === UNKNOWN || b === UNKNOWN) return UNKNOWN;
  if (typeof a !== typeof b && [a, b].every((value) => ['string', 'number', 'boolean'].includes(typeof value)))
    return Number(a) === Number(b);
  return lower(a) === lower(b);
};
const not = (value) => (value === UNKNOWN ? UNKNOWN : !value);

const FUNCTIONS = Object.freeze({
  always: () => true,
  contains: (haystack, needle) =>
    [haystack, needle].includes(UNKNOWN)
      ? UNKNOWN
      : Array.isArray(haystack)
        ? haystack.some((entry) => equal(entry, needle) === true)
        : `${lower(haystack)}`.includes(`${lower(needle)}`),
  startsWith: (text, prefix) =>
    [text, prefix].includes(UNKNOWN) ? UNKNOWN : `${lower(text)}`.startsWith(`${lower(prefix)}`),
  endsWith: (text, suffix) =>
    [text, suffix].includes(UNKNOWN) ? UNKNOWN : `${lower(text)}`.endsWith(`${lower(suffix)}`),
  fromJSON: (text) => {
    if (typeof text !== 'string') return UNKNOWN;
    try {
      return JSON.parse(text);
    } catch {
      return UNKNOWN;
    }
  },
});

/**
 * Evaluates a GitHub expression with three values: true, false and unknown. Known context paths take their value;
 * every other path, status function and unsupported function is unknown, and unknown propagates by Kleene logic.
 * @param {string} text - The expression, with or without `${{ }}`.
 * @param {Object<string, *>} context - Values by dotted path.
 * @returns {boolean|symbol} true, false or {@link UNKNOWN}.
 * @memberof WorkflowAudit
 */
const evaluateExpression = (text, context) => {
  const wrapped = /^\s*\$\{\{([\s\S]*)\}\}\s*$/.exec(text);
  if (!wrapped && text.includes('${{')) return true;
  let tokens;
  try {
    tokens = tokenize(wrapped ? wrapped[1] : text);
  } catch {
    return UNKNOWN;
  }
  let position = 0;
  const peek = () => tokens[position]?.type;
  const take = (type) => {
    if (peek() !== type) throw new Error(`expected ${type}`);
    return tokens[position++];
  };
  const primary = () => {
    const token = tokens[position++];
    if (!token) throw new Error('unexpected end');
    if (token.type === 'value') return token.value;
    if (token.type === '(') {
      const value = or();
      take(')');
      return value;
    }
    if (token.type !== 'name') throw new Error(`unexpected ${token.type}`);
    if (['true', 'false', 'null'].includes(token.value)) return JSON.parse(token.value);
    if (peek() === '(') {
      position++;
      const args = [];
      while (peek() !== ')') {
        args.push(or());
        if (peek() === ',') position++;
      }
      take(')');
      return Object.hasOwn(FUNCTIONS, token.value) ? FUNCTIONS[token.value](...args) : UNKNOWN;
    }
    let path = token.value;
    let known = true;
    while (peek() === '.' || peek() === '[') {
      if (take(peek()).type === '.') path += `.${peek() === '*' ? take('*').type : take('name').value}`;
      else {
        or();
        take(']');
        known = false;
      }
    }
    return known && Object.hasOwn(context, path) ? context[path] : UNKNOWN;
  };
  const unary = () => (peek() === '!' ? (position++, not(truth(unary()))) : primary());
  const comparison = () => {
    const left = unary();
    if (!['==', '!=', '<', '>', '<=', '>='].includes(peek())) return left;
    const operator = tokens[position++].type;
    const right = unary();
    if (operator === '==') return equal(left, right);
    if (operator === '!=') return not(equal(left, right));
    return UNKNOWN;
  };
  const and = () => {
    let value = comparison();
    while (peek() === '&&') {
      position++;
      const [left, right] = [truth(value), truth(comparison())];
      value = left === false || right === false ? false : left === UNKNOWN || right === UNKNOWN ? UNKNOWN : true;
    }
    return value;
  };
  function or() {
    let value = and();
    while (peek() === '||') {
      position++;
      const [left, right] = [truth(value), truth(and())];
      value = left === true || right === true ? true : left === UNKNOWN || right === UNKNOWN ? UNKNOWN : false;
    }
    return value;
  }
  try {
    const value = truth(or());
    return position === tokens.length ? value : UNKNOWN;
  } catch {
    return UNKNOWN;
  }
};

/** The context of a run that a push to a branch of a repository starts. */
const runContext = (slug, branch, event = 'push') => ({
  'github.repository': slug,
  'github.repository_owner': slug.split('/')[0],
  'github.event.repository.name': slug.split('/')[1],
  'github.event.repository.full_name': slug,
  'github.event_name': event,
  'github.ref': `refs/heads/${branch}`,
  'github.ref_name': branch,
  'github.ref_type': 'branch',
});

/**
 * Whether a job condition can let a run go: true unless it is false in the run context.
 * @param {string} [condition]
 * @param {Object<string, *>} context - {@link runContext}.
 * @returns {boolean}
 * @memberof WorkflowAudit
 */
const conditionAdmits = (condition, context) =>
  condition === undefined || condition === null || evaluateExpression(`${condition}`, context) !== false;

/** Whether a permission block grants a write. */
const grantsWrite = (permissions) =>
  permissions === 'write-all' ||
  (typeof permissions === 'object' && Object.values(permissions ?? {}).some((access) => access === 'write'));

/** The external writes of one admitted job. */
const jobIndicators = (job, workflowPermissions) => {
  const found = new Set();
  if (job.uses) found.add('reusable-workflow');
  const permissions = job.permissions ?? workflowPermissions;
  if (permissions === undefined) found.add('default-permissions');
  else if (grantsWrite(permissions)) found.add('write-permission');
  const texts = [
    JSON.stringify({ env: job.env ?? {}, with: job.with ?? {}, secrets: job.secrets ?? {} }),
    ...(job.steps ?? []).flatMap(({ run, with: inputs, env }) => [`${run ?? ''}`, JSON.stringify({ inputs, env })]),
  ];
  for (const [name, pattern] of Object.entries(EXTERNAL_WRITE_INDICATORS))
    if (texts.some((text) => pattern.test(text))) found.add(name);
  for (const { uses } of job.steps ?? []) {
    if (!uses) continue;
    const action = `${uses}`.toLowerCase();
    const name = action.split('@')[0].split('/').slice(0, 2).join('/');
    if (action.includes('${{') || action.startsWith('./') || action.startsWith('docker://'))
      found.add('unknown-action');
    else if (WRITER_ACTIONS[name]) found.add(WRITER_ACTIONS[name]);
    else if (!READ_ONLY_ACTIONS.includes(name)) found.add('unknown-action');
  }
  return [...found].sort();
};

/** One started workflow: the jobs its conditions admit and their external writes. */
const auditWorkflow = ({ file, workflow, context, trigger }) => {
  const jobs = Object.entries(workflow.jobs ?? {}).filter(([, job]) => conditionAdmits(job?.if, context));
  const indicators = [...new Set(jobs.flatMap(([, job]) => jobIndicators(job ?? {}, workflow.permissions)))].sort();
  return {
    file,
    trigger,
    risk: !jobs.length ? 'none' : indicators.length ? 'external-write' : 'runs',
    jobs: jobs.map(([id]) => id),
    indicators,
  };
};

/**
 * The workflows of a tree that a push to a branch of a repository runs, and the external writes each can make.
 * `risk` is `none` when the push starts no admitted job, `runs` when it does, and `external-write` when an admitted
 * job can write outside the repository. A `workflow_run` workflow that follows a started one is started too.
 * @param {object} params
 * @param {Array<{path: string, content: string}>} params.files - The files of the tree.
 * @param {string} params.repository - `owner/name` the push goes to.
 * @param {string} params.branch
 * @returns {Array<{file: string, trigger: string, risk: string, jobs: string[], indicators: string[]}>}
 * @memberof WorkflowAudit
 */
const pushWorkflows = ({ files, repository, branch }) => {
  const workflows = files
    .filter(({ path }) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path))
    .map(({ path, content }) => {
      const file = nodePath.posix.basename(path);
      try {
        const workflow = yamlLoad(content) ?? {};
        return { file, workflow, on: workflow.on ?? workflow.true, name: `${workflow.name ?? file}` };
      } catch {
        return { file, error: true };
      }
    });
  const results = new Map();
  for (const entry of workflows) {
    if (entry.error) {
      results.set(entry.file, {
        file: entry.file,
        trigger: 'unknown',
        risk: 'external-write',
        jobs: [],
        indicators: ['unreadable'],
      });
      continue;
    }
    if (pushStarts(entry.on, branch))
      results.set(entry.file, auditWorkflow({ ...entry, context: runContext(repository, branch), trigger: 'push' }));
  }
  for (let added = true; added;) {
    added = false;
    const started = workflows.filter(({ file }) => results.get(file)?.risk && results.get(file).risk !== 'none');
    for (const entry of workflows) {
      if (entry.error || results.has(entry.file) || !eventsOf(entry.on).includes('workflow_run')) continue;
      const names = [].concat(entry.on?.workflow_run?.workflows ?? []);
      const parent = started.find(({ name, file }) => !names.length || names.includes(name) || names.includes(file));
      if (!parent) continue;
      const context = runContext(repository, branch, 'workflow_run');
      results.set(entry.file, auditWorkflow({ ...entry, context, trigger: `workflow_run:${parent.file}` }));
      added = true;
    }
  }
  return workflows.map(
    ({ file }) => results.get(file) ?? { file, trigger: 'none', risk: 'none', jobs: [], indicators: [] },
  );
};

export {
  EXTERNAL_WRITE_INDICATORS,
  READ_ONLY_ACTIONS,
  UNKNOWN,
  WRITER_ACTIONS,
  conditionAdmits,
  evaluateExpression,
  pushStarts,
  pushWorkflows,
  runContext,
};
