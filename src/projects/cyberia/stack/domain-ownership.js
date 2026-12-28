/**
 * Domain ownership of the dd-cyberia deploy: which host owns which API, which client serves
 * which host, and the checks a deploy runs before it builds anything.
 *
 * @module src/projects/cyberia/stack/domain-ownership.js
 * @namespace CyberiaDomainOwnership
 */
import fs from 'node:fs';
import { apiExtensionUrl, ownsApi } from '../../../runtime/express/domain/consumed-api.js';
import { domainOrigin } from '../../../runtime/express/domain/domain-client.js';
import { CONTENT_PARTITION } from '../content/content-release.js';
import { PROCEDURAL_APIS } from '../procedural/engine.js';

/** The Cyberia host of accounts, Studio and the Cyberia APIs. */
export const CYBERIA_SERVICES_HOST = 'services.cyberiaonline.com';

/** The Cyberia public website: static documents, no API. */
export const CYBERIA_PUBLIC_HOST = 'www.cyberiaonline.com';

/** Hosts of the deploy, their main client, and the domain key other domains address them by. */
export const DOMAIN_HOSTS = Object.freeze({
  'underpost.net': { client: 'underpost', domain: '' },
  'objectlayer.org': { client: 'objectlayer', domain: 'object-layer' },
  'itemledger.com': { client: 'itemledger', domain: 'item-ledger' },
  'cryptokoyn.net': { client: 'cryptokoyn', domain: '' },
  [CYBERIA_SERVICES_HOST]: { client: 'cyberia-portal', domain: 'cyberia' },
  [CYBERIA_PUBLIC_HOST]: { client: 'cyberia-public', domain: '' },
});

/** Runtime capabilities the public website never carries. */
const PUBLIC_SITE_FORBIDDEN = Object.freeze(['db', 'mailer', 'ws', 'peer', 'valkey', 'grpc', 'redirect']);

/** The APIs each domain owns. An API no domain lists here is shared platform infrastructure. */
export const DOMAIN_APIS = Object.freeze({
  'object-layer': Object.freeze(['object-layer', 'object-layer-render-frames', 'atlas-sprite-sheet', 'ipfs']),
  'item-ledger': Object.freeze([
    'item-ledger',
    'item-ledger-transfer',
    'item-ledger-balance',
    'item-ledger-checkpoint',
  ]),
});

/**
 * Cyberia records of accounts and their players: the universes that scope the profiles, profiles
 * and the operator trail of their sessions, the joint operations, the stacks dropped in a world,
 * market listings and claims, sessions, tickets, social links and profiles, quest progress.
 */
export const CYBERIA_PLAYER_APIS = Object.freeze([
  'cyberia-universe',
  'cyberia-player',
  'cyberia-player-audit',
  'cyberia-economy-operation',
  'cyberia-world-drop',
  'cyberia-market-listing',
  'cyberia-market-claim',
  'cyberia-game-session',
  'cyberia-game-ticket',
  'cyberia-social',
  'cyberia-social-profile',
  'cyberia-quest-progress',
]);

/** Cyberia records that are runtime state, Studio workflow or lifecycle history: never inside a content release. */
export const CYBERIA_RUNTIME_APIS = Object.freeze([
  ...CYBERIA_PLAYER_APIS,
  'cyberia-server-registry',
  'cyberia-global-map-code-registry',
  'cyberia-content-release',
  'cyberia-content-lifecycle',
  'cyberia-content-lifecycle-event',
  'cyberia-saga-workflow',
  ...PROCEDURAL_APIS,
]);

/** Object Layer APIs the Cyberia Studio extends on the Cyberia host (`apiExtensions`). */
export const CYBERIA_STUDIO_EXTENSIONS = Object.freeze(['object-layer', 'atlas-sprite-sheet']);

/** Domain names retired from the ecosystem. None may appear in any configuration. */
export const STALE_DOMAINS = Object.freeze([/itemledger\.org/, /object-layer\.org/, /cryptokoin\.net/]);

/** Client components each client must carry, and the ones it must not. */
export const CLIENT_COMPONENTS = Object.freeze({
  objectlayer: {
    required: { 'objectlayer-studio': ['ObjectLayerProtocol', 'ObjectLayerEngine', 'ObjectLayerEngineViewer'] },
  },
  // ItemLedger views a definition read at its authority, and never authors one.
  itemledger: {
    required: { 'objectlayer-studio': ['ObjectLayerProtocol', 'ObjectLayerEngineViewer'] },
    forbidden: { 'objectlayer-studio': ['ObjectLayerEngine', 'ObjectLayerEngineModal'] },
  },
  cryptokoyn: {
    required: { wallet: ['WalletProvider', 'EmbeddedWallet', 'WalletView'] },
    forbidden: { 'objectlayer-studio': ['*'] },
  },
  'cyberia-portal': {
    required: { cyberia: ['ObjectLayerProfileCyberia'], 'objectlayer-studio': ['ObjectLayerEngineViewer'] },
  },
  'cyberia-public': {
    forbidden: { core: ['*'], cyberia: ['*'], 'cyberia-portal': ['*'], 'objectlayer-studio': ['*'] },
  },
  underpost: { forbidden: { 'objectlayer-studio': ['*'], wallet: ['*'] } },
});

const ownerDomainOf = (api) => Object.keys(DOMAIN_APIS).find((domain) => DOMAIN_APIS[domain].includes(api)) ?? '';
const hostOfDomain = (domain) => Object.keys(DOMAIN_HOSTS).find((host) => DOMAIN_HOSTS[host].domain === domain) ?? '';

/**
 * Checks the deploy's configuration against the ownership table.
 *
 * @param {Object} params
 * @param {Object} params.confServer - Resolved `conf.server.json`.
 * @param {Object} params.confClient - `conf.client.json`.
 * @param {string} [params.env='development'] - Deploy environment; production also checks the cross-domain wiring.
 * @returns {string[]} One line per defect; empty when the configuration is consistent.
 * @memberof CyberiaDomainOwnership
 */
export function validateDomainConf({ confServer, confClient, env = 'development' }) {
  const errors = [];
  const text = JSON.stringify({ confServer, confClient });
  for (const stale of STALE_DOMAINS) if (stale.test(text)) errors.push(`stale domain ${stale.source} in configuration`);

  const clientsServed = new Map();
  for (const [host, expected] of Object.entries(DOMAIN_HOSTS)) {
    const hostConf = confServer[host]?.['/'];
    if (!hostConf) {
      errors.push(`${host}: missing from conf.server.json`);
      continue;
    }
    if (hostConf.client !== expected.client)
      errors.push(`${host}: main client is "${hostConf.client}", expected "${expected.client}"`);
    clientsServed.set(hostConf.client, host);

    for (const api of hostConf.apis ?? []) {
      const owner = ownerDomainOf(api);
      if (!owner || owner === expected.domain) continue;
      if (hostConf.consumes?.[api] !== owner)
        errors.push(`${host}: mounts ${api}, owned by ${owner}, without declaring it consumed from ${owner}`);
    }
    for (const [api, domain] of Object.entries(hostConf.consumes ?? {})) {
      if (ownerDomainOf(api) !== domain) errors.push(`${host}: consumes ${api} from ${domain}, which does not own it`);
      if (domain === 'item-ledger')
        errors.push(`${host}: mounts ItemLedger API ${api}; read it over the ItemLedger API instead`);
      if (env === 'production' && !domainOrigin(domain))
        errors.push(`${host}: consumes ${domain} but its API origin is not configured`);
    }
    for (const [api, project] of Object.entries(hostConf.apiExtensions ?? {})) {
      if (!(hostConf.apis ?? []).includes(api)) errors.push(`${host}: extends ${api}, which it does not mount`);
      if (project === 'cyberia' && expected.domain !== 'cyberia')
        errors.push(`${host}: carries the Cyberia extension of ${api}`);
      try {
        if (!fs.existsSync(apiExtensionUrl(api, project)))
          errors.push(`${host}: extension ${project}/${api} does not exist`);
      } catch (error) {
        errors.push(`${host}: ${error.message}`);
      }
    }
    if (env === 'production' && Object.keys(hostConf.consumes ?? {}).length && !process.env.DOMAIN_API_SERVICE_KEY)
      errors.push(`${host}: consumes another domain but DOMAIN_API_SERVICE_KEY is not configured`);
  }

  const publicSite = confServer[CYBERIA_PUBLIC_HOST]?.['/'];
  if (publicSite) {
    if ((publicSite.apis ?? []).length > 0) errors.push(`${CYBERIA_PUBLIC_HOST}: the public website mounts APIs`);
    for (const key of PUBLIC_SITE_FORBIDDEN)
      if (publicSite[key]) errors.push(`${CYBERIA_PUBLIC_HOST}: the public website declares ${key}`);
  }

  const cyberia = confServer[CYBERIA_SERVICES_HOST]?.['/'];
  if (cyberia) {
    for (const api of CYBERIA_STUDIO_EXTENSIONS)
      if ((cyberia.apis ?? []).includes(api) && cyberia.apiExtensions?.[api] !== 'cyberia')
        errors.push(`${CYBERIA_SERVICES_HOST}: mounts ${api} without its Cyberia Studio extension`);
    const partition = cyberia.db?.partitions?.[CONTENT_PARTITION];
    if (!partition?.name) errors.push(`${CYBERIA_SERVICES_HOST}: no "${CONTENT_PARTITION}" database partition`);
    else {
      for (const api of partition.apis ?? []) {
        if (!(cyberia.apis ?? []).includes(api))
          errors.push(`${CYBERIA_SERVICES_HOST}: content partition names unmounted api ${api}`);
        if (CYBERIA_RUNTIME_APIS.includes(api))
          errors.push(`${CYBERIA_SERVICES_HOST}: runtime api ${api} is inside the content partition`);
        if (ownerDomainOf(api) && ownsApi(cyberia, api))
          errors.push(`${CYBERIA_SERVICES_HOST}: owned authority ${api} is inside the content partition`);
      }
      for (const api of cyberia.apis ?? []) {
        if (api.startsWith('cyberia-') && !CYBERIA_RUNTIME_APIS.includes(api) && !partition.apis?.includes(api))
          errors.push(`${CYBERIA_SERVICES_HOST}: content api ${api} is outside the content partition`);
      }
      if (partition.name === cyberia.db.name)
        errors.push(`${CYBERIA_SERVICES_HOST}: content and runtime share one database`);
    }
  }

  for (const [clientId, client] of Object.entries(confClient)) {
    if (!client || typeof client !== 'object') continue;
    const host = clientsServed.get(clientId);
    const hostConf = host ? confServer[host]['/'] : null;

    const paths = (client.views ?? []).map((view) => view.path);
    for (const path of new Set(paths.filter((path, index) => paths.indexOf(path) !== index)))
      errors.push(`${clientId}: duplicate view ${path}`);

    const rules = CLIENT_COMPONENTS[clientId] ?? {};
    for (const [group, names] of Object.entries(rules.required ?? {})) {
      for (const name of names)
        if (!client.components?.[group]?.includes(name)) errors.push(`${clientId}: missing component ${group}/${name}`);
    }
    for (const [group, names] of Object.entries(rules.forbidden ?? {})) {
      const present = client.components?.[group] ?? [];
      for (const name of names.includes('*') ? present : names.filter((name) => present.includes(name)))
        errors.push(`${clientId}: carries component ${group}/${name} it does not use`);
    }

    if (!hostConf) continue;
    const ownDomain = DOMAIN_HOSTS[host].domain;
    for (const service of client.services ?? []) {
      const owner = ownerDomainOf(service);
      if (!owner || (hostConf.apis ?? []).includes(service)) continue;
      const ownerHost = hostOfDomain(owner);
      if (client.apiHosts?.[service] !== ownerHost)
        errors.push(`${clientId}: service ${service} is ${owner}'s; map it to ${ownerHost} in apiHosts`);
    }
    for (const [service, apiHost] of Object.entries(client.apiHosts ?? {})) {
      const origins = confServer[apiHost]?.['/']?.origins ?? [];
      if (!origins.includes(`https://${host}`))
        errors.push(`${clientId}: ${apiHost} does not allow the origin https://${host} for ${service}`);
    }

    const docs = client.docs ?? {};
    for (const entry of docs.typedoc?.entryPoints ?? []) {
      const api = /\.\/src\/api\/([^/]+)/.exec(entry)?.[1];
      const owner = api ? ownerDomainOf(api) : '';
      if (owner && owner !== ownDomain) errors.push(`${clientId}: typedoc documents ${api}, owned by ${owner}`);
    }
  }

  return errors;
}
