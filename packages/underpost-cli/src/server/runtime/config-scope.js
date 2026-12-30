/**
 * Ownership of configuration keys, and the projections that carry a value out of its owner.
 *
 * The platform's domains are `app`, `host`, `secret` and `state`; this module does not add a
 * fifth. What it adds is the missing half of the host domain's model: its durable source is one
 * env file, but the values in it answer to different concerns with different consumers and very
 * different blast radii. Provisioning credentials, registry credentials and the cron jobs' own
 * connection settings were reaching every workload that read that file, because "the host
 * environment" was the only granularity the system had.
 *
 * Ownership and visibility are separate questions, and only ownership is answered by pattern.
 *
 * {@link CONFIG_OWNERSHIP} says where a key lives. A family pattern is right for that: a new
 * `MAAS_` key is a provisioning key wherever it came from.
 *
 * {@link SCOPE_ENTITLEMENTS} says what a workload may read, and is an exact key list. A pattern
 * there would mean the next credential added to a family silently inherits that family's audience
 * — `GITHUB_NEW_SENSITIVE_TOKEN` becoming cron-visible because `GITHUB_` once was. So the policy
 * is readable from the table alone: what cron can see is what the table names, and nothing a
 * naming convention implies.
 *
 * Classification is closed at both ends: {@link classifyConfigKeys} reports anything it cannot
 * place instead of defaulting it into a scope, and an entitlement the table does not name is
 * refused. An unknown key is a design question, not a value to guess at.
 *
 * @module packages/underpost-cli/src/server/runtime/config-scope.js
 * @namespace ConfigScope
 */

import dotenv from 'dotenv';

/**
 * @constant CONFIG_SCOPES
 * @description The scopes a configuration key can belong to, and what consumes each.
 * @memberof ConfigScope
 */
const CONFIG_SCOPES = Object.freeze({
  runtime: 'Process settings a manifest states about a workload; never carried by a projection.',
  host: 'Node-level operation: the edge, the observability stack, cluster mail and deployment targets.',
  cron: 'The scheduled jobs: their APIs, their DNS providers and the connection they reach the fleet on.',
  baremetal: 'Machine provisioning: MAAS, its database, and the network a commissioned node boots on.',
  publishing: 'Release identities: the registries and package indexes a publish authenticates to.',
  app: "A deployment's own runtime: its database, its sessions, its integrations.",
  'data-release':
    'A data release Job: the database it writes, the IPFS node it pins to and the authority it publishes to.',
});

/**
 * @constant CONFIG_OWNERSHIP
 * @description Key patterns in resolution order, each naming its owner and the scopes it is
 * projected into. First match wins, so a specific rule is placed above the family it narrows.
 * @memberof ConfigScope
 */
const CONFIG_OWNERSHIP = Object.freeze([
  { match: /^(NODE_ENV|NODE_OPTIONS|DOTENV_CONFIG_QUIET|ENABLE_FILE_LOGS|TIME_ZONE)$/, owner: 'runtime' },
  { match: /^(DISABLE_API_RATE_LIMIT|DEV_PROXY_PORT_OFFSET)$/, owner: 'runtime' },

  { match: /^(VULTR_|DDNS_|HTTP_PLAIN_IP_URL$)/, owner: 'cron' },

  { match: /^(MAAS_|DB_PG_MAAS_)/, owner: 'baremetal' },
  { match: /^(TFTP_ROOT|NETMASK|NFS_EXPORT_PATH)$/, owner: 'baremetal' },

  { match: /^(NPM_|DOCKER_HUB_|POSTMAN_)/, owner: 'publishing' },

  { match: /^(GITHUB_|DEFAULT_SSH_|FORWARD_PROXY_|DEFAULT_DEPLOY_)/, owner: 'host' },
  { match: /^(GF_SECURITY_|CLUSTER_MAILER_)/, owner: 'host' },
  { match: /^UNDERPOST_EVENT_TOKEN$/, owner: 'host' },
  // Certificate paths of a host; a workload reads its TLS from the Gateway.
  { match: /^CERTBOT_LIVE_PATH(_WINDOWS)?$/, owner: 'host' },
  // The Socket audit runs on hosts and in CI, never in a workload.
  { match: /^SOCKET_CLI_/, owner: 'host' },

  { match: /^(DB_|MARIADB_|VALKEY_|IPFS_)/, owner: 'app' },
  { match: /^(JWT_SECRET|ACCESS_EXPIRE_MINUTES|REFRESH_EXPIRE_MINUTES|PORT|DEPLOY_ID)$/, owner: 'app' },
  { match: /^(DEFAULT_ADMIN_|CLOUDINARY_|WP_)/, owner: 'app' },
  { match: /^(ANTHROPIC_API_KEY|NVIDIA_API_KEY|HUGGINGFACE_API_KEY)$/, owner: 'app' },
  { match: /^(DOMAIN_API_SERVICE_KEY|GOOGLE_CLIENT_ID|GOOGLE_CLIENT_SECRET)$/, owner: 'app' },
  // The mail transport `conf.server.json` names through `env:` references, and the origin of each API domain.
  { match: /^(SMTP_|MAILER_SENDER_)/, owner: 'app' },
  { match: /^[A-Z][A-Z0-9_]*_API_ORIGIN$/, owner: 'app' },
]);

/**
 * @constant SCOPE_ENTITLEMENTS
 * @description Exactly what each workload scope may read, by key name.
 *
 * Every entry is a key some code in this repository reads. A value the workload does not consume
 * is not listed, because projecting one is not merely waste: `*_SSH_KEY_PATH` named a path that
 * only exists on a host, and handing it to a pod made the resolver prefer it over the Secret
 * mount holding the actual key.
 * @memberof ConfigScope
 */
const SCOPE_ENTITLEMENTS = Object.freeze({
  cron: Object.freeze([
    // vultr: the API it meters against, and the edge it toggles egress on.
    'VULTR_API_KEY',
    'VULTR_INSTANCE_ID',
    'VULTR_BANDWIDTH_THRESHOLD',
    'VULTR_VPS_IP',
    'VULTR_SSH_USER',
    'VULTR_SSH_PORT',
    'FORWARD_PROXY_API_KEY',
    'FORWARD_PROXY_HOST',
    'FORWARD_PROXY_PORT',
    // backup and vultr: the connection out of the pod. The key itself is a Secret volume.
    'DEFAULT_SSH_USER',
    'DEFAULT_SSH_HOST',
    'DEFAULT_SSH_PORT',
    // backup: the identity its git operations authenticate as.
    'GITHUB_TOKEN',
    'GITHUB_USERNAME',
    // dns: the provider it updates and the host it probes.
    'DDNS_HOST',
    'DDNS_PROVIDER',
    'DDNS_API_KEY',
    'DDNS_USER',
    'HTTP_PLAIN_IP_URL',
    'DEFAULT_DEPLOY_HOST',
  ]),
  'data-release': Object.freeze([
    // The host the release belongs to.
    'DEFAULT_DEPLOY_ID',
    'DEFAULT_DEPLOY_HOST',
    'DEFAULT_DEPLOY_PATH',
    // Its database: the release ledger and the content partition it writes.
    'DB_HOST',
    'DB_USER',
    'DB_PASSWORD',
    'DB_REPLICA_SET',
    'DB_AUTH_SOURCE',
    // The names of its databases are the keys its product catalog declares: see {@link scopeCatalogKeys}.
    // The write it makes to the Object Layer authority.
    'DOMAIN_API_SERVICE_KEY',
    // The IPFS node and cluster that store and pin its files.
    'IPFS_API_URL',
    'IPFS_CLUSTER_API_URL',
    'IPFS_GATEWAY_URL',
  ]),
});

/**
 * The owning scope of a key, and the scopes it reaches.
 * @param {string} key - Environment variable name.
 * @returns {{owner: string, projectedTo: string[]}|null} Ownership, or null when unclassified.
 * @memberof ConfigScope
 */
const configOwnershipFactory = (key) => {
  const name = `${key || ''}`;
  const rule = CONFIG_OWNERSHIP.find((entry) => entry.match.test(name));
  if (!rule) return null;
  const projectedTo = Object.entries(SCOPE_ENTITLEMENTS)
    .filter(([scope, keys]) => scope !== rule.owner && keys.includes(name))
    .map(([scope]) => scope);
  return { owner: rule.owner, projectedTo };
};

/**
 * The keys a product catalog adds to the entitlement of a scope: a data release reads the database names its
 * product declares (`capabilities.database.keys`, each a `DB_NAME_` key). Other scopes take no product key.
 * @param {string} scope - Scope name.
 * @param {object} [capabilities] - The capabilities of the product catalog of the deploy.
 * @returns {string[]}
 * @memberof ConfigScope
 */
const scopeCatalogKeys = (scope, capabilities = {}) =>
  scope === 'data-release' ? [...(capabilities.database?.keys ?? [])] : [];

/**
 * Whether a scope receives a key.
 *
 * A scope with an entitlement list reads that list, and the keys its product catalog declares
 * ({@link scopeCatalogKeys}), and nothing else — owning a key is not by itself permission to ship
 * it to a workload, which is what keeps a new member of an owned family from arriving in a pod
 * unreviewed. Scopes without a list are host-side and read what they own.
 *
 * `runtime` is never a pass-through: process settings are what a manifest states about the
 * workload it defines, not credentials a projection carries.
 * @param {string} key - Environment variable name.
 * @param {string} scope - Scope name.
 * @param {string[]} [catalogKeys] - The keys the product catalog adds to the scope.
 * @returns {boolean} True when the scope may see the key.
 * @memberof ConfigScope
 */
const scopeReceivesKey = (key, scope, catalogKeys = []) => {
  const ownership = configOwnershipFactory(key);
  if (!ownership) return false;
  const entitlement = SCOPE_ENTITLEMENTS[scope];
  if (entitlement) return entitlement.includes(`${key || ''}`) || catalogKeys.includes(`${key || ''}`);
  return ownership.owner === scope;
};

/** The characters a MongoDB database name cannot hold on any platform. */
const DATABASE_NAME_FORBIDDEN = /[/\\. "$*<>:|?\0]/;

/**
 * The problems of the database names some keys give: a key with no value, a name MongoDB refuses (a forbidden
 * character, or more than 63 bytes), or two keys that name one database.
 * @param {Object<string, string>} values - Parsed environment.
 * @param {string[]} keys - The keys that name databases.
 * @returns {string[]} Empty when every name is valid and distinct.
 * @memberof ConfigScope
 */
const databaseNameProblems = (values = {}, keys = []) => {
  const problems = [];
  const owners = new Map();
  for (const key of keys) {
    const name = `${values[key] ?? ''}`;
    if (!name) problems.push(`${key} names no database`);
    else if (DATABASE_NAME_FORBIDDEN.test(name) || Buffer.byteLength(name) > 63)
      problems.push(`${key} is not a MongoDB database name`);
    else if (owners.has(name)) problems.push(`${key} and ${owners.get(name)} name one database`);
    else owners.set(name, key);
  }
  return problems;
};

/**
 * Splits an environment into the scopes that receive each key.
 *
 * `unclassified` is the fail-closed half: a key no rule places is reported rather than dropped
 * into a default scope, because the two wrong answers — hiding it from a consumer that needs it,
 * or handing a credential to a workload that does not — are both silent.
 * @param {Object<string, string>} values - Parsed environment.
 * @returns {{scopes: Object<string, string[]>, unclassified: string[]}} Key names per scope.
 * @memberof ConfigScope
 */
const classifyConfigKeys = (values = {}) => {
  const scopes = Object.fromEntries(Object.keys(CONFIG_SCOPES).map((scope) => [scope, []]));
  const unclassified = [];

  for (const key of Object.keys(values)) {
    const ownership = configOwnershipFactory(key);
    if (!ownership) {
      unclassified.push(key);
      continue;
    }
    scopes[ownership.owner].push(key);
  }

  return { scopes, unclassified };
};

/**
 * The subset of an environment a scope is entitled to.
 * @param {Object<string, string>} values - Parsed environment.
 * @param {string} scope - Scope name.
 * @param {string[]} [catalogKeys] - The keys the product catalog adds to the scope.
 * @returns {Object<string, string>} Entitled key/value pairs.
 * @memberof ConfigScope
 */
const scopeValuesFactory = (values = {}, scope = '', catalogKeys = []) =>
  Object.fromEntries(Object.entries(values).filter(([key]) => scopeReceivesKey(key, scope, catalogKeys)));

/** The owners whose keys never reach a workload pod. */
const HOST_ONLY_OWNERS = Object.freeze(['host', 'cron', 'baremetal', 'publishing']);

/** The host-owned keys a workload environment keeps: where its deployment lives. */
const WORKLOAD_HOST_KEYS = Object.freeze(['DEFAULT_DEPLOY_ID', 'DEFAULT_DEPLOY_HOST', 'DEFAULT_DEPLOY_PATH']);

/**
 * The class of a key of a workload environment: `kept` for its own `runtime` and `app` keys and
 * {@link WORKLOAD_HOST_KEYS}, `dropped` for a host-only owner, `unclassified` otherwise. A key no ownership rule names
 * is an `app` key only when the product catalog declares it (`capabilities.environment.keys`); a rule always wins.
 * @param {string} key - Environment variable name.
 * @param {string[]} [catalogKeys] - The application keys the product catalog declares.
 * @returns {'kept'|'dropped'|'unclassified'}
 * @memberof ConfigScope
 */
const workloadKeyClass = (key, catalogKeys = []) => {
  if (WORKLOAD_HOST_KEYS.includes(key)) return 'kept';
  const owner = configOwnershipFactory(key)?.owner ?? (catalogKeys.includes(key) ? 'app' : '');
  if (!owner) return 'unclassified';
  return HOST_ONLY_OWNERS.includes(owner) ? 'dropped' : 'kept';
};

const quoteEnvValue = (value) => {
  if (/^[\w./:@,+=%-]*$/.test(value)) return value;
  if (!/['\n]/.test(value)) return `'${value}'`;
  if (!/["\\]/.test(value)) return `"${value.replace(/\n/g, '\\n')}"`;
  if (!/[`\n]/.test(value)) return `\`${value}\``;
  throw new Error('An environment value carries every quote character and cannot be written as dotenv');
};

/**
 * The environment file a workload pod receives: the `kept` keys of {@link workloadKeyClass}, written so that
 * `dotenv.parse` reads them back unchanged. Refuses a text that would not read back.
 * @param {string} content - A dotenv file.
 * @param {{catalogKeys?: string[]}} [options]
 * @returns {{text: string, kept: string[], dropped: string[], unclassified: string[]}} Key names only besides the text.
 * @memberof ConfigScope
 */
const workloadEnvText = (content, { catalogKeys = [] } = {}) =>
  classifiedEnvText(content, (key) => workloadKeyClass(key, catalogKeys));

/**
 * The environment one consumer receives: exactly the keys it is entitled to. Another key is `dropped` when an owner,
 * a workload host key or the product catalog classifies it, and `unclassified` otherwise.
 * @param {string} content - A dotenv file.
 * @param {{entitled: string[], known?: string[]}} options - `known`: the keys the product catalog names.
 * @returns {{text: string, kept: string[], dropped: string[], unclassified: string[]}} Key names only besides the text.
 * @memberof ConfigScope
 */
const entitledEnvText = (content, { entitled, known = [] }) =>
  classifiedEnvText(content, (key) =>
    entitled.includes(key)
      ? 'kept'
      : configOwnershipFactory(key) || WORKLOAD_HOST_KEYS.includes(key) || known.includes(key)
        ? 'dropped'
        : 'unclassified',
  );

/** The kept keys of a dotenv file as a text `dotenv.parse` reads back unchanged, with the class of every key. */
const classifiedEnvText = (content, classOf) => {
  const values = dotenv.parse(content);
  const classes = { kept: [], dropped: [], unclassified: [] };
  for (const key of Object.keys(values)) classes[classOf(key)].push(key);
  const text = `${classes.kept.map((key) => `${key}=${quoteEnvValue(values[key])}`).join('\n')}\n`;
  const read = dotenv.parse(text);
  if (Object.keys(read).length !== classes.kept.length || classes.kept.some((key) => read[key] !== values[key]))
    throw new Error('The workload environment does not read back unchanged: check its quoting');
  return { text, ...classes };
};

export {
  CONFIG_OWNERSHIP,
  CONFIG_SCOPES,
  HOST_ONLY_OWNERS,
  SCOPE_ENTITLEMENTS,
  WORKLOAD_HOST_KEYS,
  classifyConfigKeys,
  entitledEnvText,
  configOwnershipFactory,
  databaseNameProblems,
  scopeCatalogKeys,
  scopeReceivesKey,
  scopeValuesFactory,
  workloadEnvText,
  workloadKeyClass,
};
