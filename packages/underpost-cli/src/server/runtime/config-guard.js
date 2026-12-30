/**
 * The configuration a workload pod reads, and the guard that keeps every credential out of it. One allowlist serves
 * the configuration repository and the immutable ConfigMap: a path outside it is never published. Findings name a
 * path, a line and a rule, never a value.
 * @module packages/underpost-cli/src/server/runtime/config-guard.js
 * @namespace ConfigGuard
 */

import { CREDENTIAL_TOKEN_SOURCE, PRIVATE_KEY_HEADER_SOURCE, sensitiveField } from '@underpostnet/runtime/logging';

/**
 * The classes of a configuration path.
 * @constant {Readonly<Object<string, string>>}
 * @memberof ConfigGuard
 */
const CONFIG_CLASSES = Object.freeze({
  runtime: 'Pod runtime configuration: the configuration repository and the ConfigMap carry it.',
  generated: 'A reference the deploy writes: the ConfigMap and the deployment descriptor carry it, Git never.',
  secret: 'Credential material: only the SOPS secret domain holds it.',
  host: 'Host tooling input: it stays in engine-private.',
});

/** Credential material by name or by directory, wherever it sits. */
const SECRET_PATH = new RegExp(
  [
    String.raw`(^|/)(\.env(?!\.example$)(\.[^/]*)?|[^/]+\.env)$`,
    String.raw`(^|/)(id_[a-z0-9]+(\.pub)?|[a-z0-9]+-(password|username|keyfile)|ipfs-cluster-(secret|identity\.json))$`,
    String.raw`(^|/)(client_secret_[^/]*|credentials[^/]*|service-account[^/]*)\.json$`,
    String.raw`(^|/)[^/]+\.(pem|key|p12|pfx|jks|keystore|enc\.yaml)$`,
    String.raw`(^|/)(\.netrc|\.git-credentials|kubeconfig(\.ya?ml)?)$`,
    String.raw`(^|/)(scopes|users|nodes|secrets|ssl)/`,
  ].join('|'),
);

const DEPLOY_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const assertDeployId = (deployId) => {
  if (!DEPLOY_ID.test(`${deployId}`)) throw new Error(`Invalid deploy id "${deployId}"`);
  return deployId;
};

/**
 * The runtime files of a deploy, relative to the root of a configuration tree (`engine-private` or the configuration
 * repository): its `conf.*.json`, its dependency manifest and the conf of its replicas.
 * @param {string} deployId
 * @returns {RegExp[]}
 * @memberof ConfigGuard
 */
const runtimeConfigPatterns = (deployId) => {
  const id = assertDeployId(deployId);
  return [
    new RegExp(`^conf/${id}/conf\\.[a-z0-9.-]+\\.json$`),
    new RegExp(`^conf/${id}/package\\.json$`),
    new RegExp(`^replica/${id}-[a-z0-9-]+/conf\\.[a-z0-9.-]+\\.json$`),
  ];
};

/**
 * The secret files of a deploy for one environment: its `.env.<env>` with every overlay, and the overlays of its
 * replicas. Only the SOPS secret domain seals them.
 * @param {string} deployId
 * @param {string} env
 * @returns {RegExp[]}
 * @memberof ConfigGuard
 */
const secretConfigPatterns = (deployId, env) => {
  const id = assertDeployId(deployId);
  if (!DEPLOY_ID.test(`${env}`)) throw new Error(`Invalid environment "${env}"`);
  return [
    new RegExp(`^conf/${id}/\\.env\\.${env}(\\.[a-z0-9-]+)?$`),
    new RegExp(`^replica/${id}-[a-z0-9-]+/\\.env\\.${env}(\\.[a-z0-9-]+)?$`),
  ];
};

/** The generated client bundle reference of a deploy. */
const generatedConfigPath = (deployId) => `conf/${assertDeployId(deployId)}/client-bundle.json`;

/**
 * The class of a path of a configuration tree, for one deploy. Credential material wins over every other rule.
 * @param {string} path - Relative to the root of the tree.
 * @param {string} deployId
 * @returns {'runtime'|'generated'|'secret'|'host'}
 * @memberof ConfigGuard
 */
const configPathClass = (path, deployId) => {
  if (SECRET_PATH.test(path)) return 'secret';
  if (path === generatedConfigPath(deployId)) return 'generated';
  if (runtimeConfigPatterns(deployId).some((pattern) => pattern.test(path))) return 'runtime';
  return 'host';
};

const PRIVATE_KEY_HEADER = new RegExp(PRIVATE_KEY_HEADER_SOURCE);
const CREDENTIAL_TOKEN = new RegExp(`\\b(?:${CREDENTIAL_TOKEN_SOURCE})\\b`);
const URL_CREDENTIAL = /[a-z][a-z0-9+.-]*:\/\/[^/\s:@'"]+:[^/\s@'"]+@/i;
const ASSIGNMENT = /["']?([A-Za-z_][\w.-]*)["']?\s*[:=]\s*("(?:[^"\\]|\\.)*"|'[^']*'|[^\s,;}\]]+)/g;

/** The last word of a name that makes its value a reference to a credential, not the credential. */
const REFERENCE_WORDS = new Set(['name', 'names', 'ref', 'path', 'file', 'dir', 'url', 'uri', 'type', 'mode']);

const fieldWords = (key) =>
  `${key}`
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/**
 * Whether a value written to a sensitive name is the credential itself. References are not: `env:NAME` (resolved by
 * `resolveConfSecrets`), `${NAME}`, `{{ name }}`, `<placeholder>`, scalars, structure openers and version ranges.
 * @param {string} raw
 * @returns {boolean}
 * @memberof ConfigGuard
 */
const credentialLiteral = (raw) => {
  const value = `${raw}`.trim().replace(/^(["'])([\s\S]*)\1$/, '$2');
  if (!value) return false;
  return !(
    /^env:[A-Za-z_]\w*(:|$)/.test(value) ||
    /^\$\{?[A-Za-z_]\w*\}?$/.test(value) ||
    /^\{\{.*\}\}$/.test(value) ||
    /^<[^>]*>$/.test(value) ||
    /^(null|true|false|-?\d+(\.\d+)?)$/i.test(value) ||
    /^[{[]/.test(value) ||
    /^[~^<>=]*\d+(\.[\dx*]+)*([-+][\w.-]*)?$/.test(value)
  );
};

/**
 * The credentials a text holds, as line numbers and rules: a private key, a provider token, a URL with a password,
 * or a literal written to a sensitive name. Never the value.
 * @param {string} text
 * @returns {Array<{line: number, rule: string}>}
 * @memberof ConfigGuard
 */
const credentialFindings = (text) => {
  const findings = [];
  `${text ?? ''}`.split('\n').forEach((content, index) => {
    const line = index + 1;
    if (PRIVATE_KEY_HEADER.test(content)) findings.push({ line, rule: 'private-key' });
    else if (CREDENTIAL_TOKEN.test(content)) findings.push({ line, rule: 'provider-token' });
    else if (URL_CREDENTIAL.test(content)) findings.push({ line, rule: 'url-credential' });
    else
      for (const [, key, value] of content.matchAll(ASSIGNMENT)) {
        const words = fieldWords(key);
        if (!sensitiveField(key) || REFERENCE_WORDS.has(words[words.length - 1]) || !credentialLiteral(value)) continue;
        findings.push({ line, rule: 'sensitive-literal' });
        break;
      }
  });
  return findings;
};

/**
 * The problems of a configuration tree a deploy publishes: each path outside the runtime allowlist, and each
 * credential a file holds. Empty when the tree may be published.
 * @param {object} params
 * @param {Array<{path: string, content: string}>} params.files - Relative to the root of the tree.
 * @param {string} params.deployId
 * @param {string[]} [params.allow] - Classes the caller publishes; `runtime` by default.
 * @returns {Array<{path: string, class: string, line?: number, rule?: string}>}
 * @memberof ConfigGuard
 */
const configTreeProblems = ({ files, deployId, allow = ['runtime'] }) => {
  const problems = [];
  for (const { path, content } of files) {
    const pathClass = configPathClass(path, deployId);
    if (!allow.includes(pathClass)) {
      problems.push({ path, class: pathClass, rule: 'not-allowlisted' });
      continue;
    }
    for (const finding of credentialFindings(content)) problems.push({ path, class: pathClass, ...finding });
  }
  return problems;
};

/**
 * The paths of a source projection that name credential material. A source projection carries none: its content is
 * scanned by gitleaks.
 * @param {string[]} paths - Relative to the root of the projection.
 * @returns {string[]}
 * @memberof ConfigGuard
 */
const credentialPaths = (paths) => paths.filter((path) => SECRET_PATH.test(path));

/**
 * The data key of a configuration path in a ConfigMap or a Secret, whose keys hold no `/`; the volume item maps it
 * back to the path.
 * @param {string} path - Relative to the root of the tree.
 * @returns {string}
 * @memberof ConfigGuard
 */
const configDataKey = (path) => {
  const key = `${path}`.replaceAll('/', '__');
  if (!/^[-._a-zA-Z0-9]+$/.test(key) || key.length > 253) throw new Error(`${path} has no valid data key`);
  return key;
};

/**
 * The volume items of configuration paths: one data key per path, never two paths on one key.
 * @param {string[]} paths
 * @returns {Array<{key: string, path: string}>} Sorted by path.
 * @memberof ConfigGuard
 */
const configItems = (paths) => {
  const items = [...paths].sort().map((path) => ({ key: configDataKey(path), path }));
  if (new Set(items.map(({ key }) => key)).size !== items.length)
    throw new Error('Two configuration paths share a key');
  return items;
};

/**
 * One line per problem, for a refusal: path, line and rule only.
 * @param {Array<{path: string, class: string, line?: number, rule?: string}>} problems
 * @returns {string}
 * @memberof ConfigGuard
 */
const configProblemsSummary = (problems) =>
  problems
    .map(({ path, class: pathClass, line, rule }) => `${path}${line ? `:${line}` : ''} ${pathClass} ${rule}`)
    .join('; ');

export {
  CONFIG_CLASSES,
  configDataKey,
  configItems,
  configPathClass,
  configProblemsSummary,
  configTreeProblems,
  credentialFindings,
  credentialPaths,
  credentialLiteral,
  generatedConfigPath,
  runtimeConfigPatterns,
  secretConfigPatterns,
};
