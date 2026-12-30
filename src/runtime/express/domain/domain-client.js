/**
 * Cross-domain service client.
 *
 * A domain reads another domain over its public REST contract, never over its database. This
 * module holds the one transport: origin per domain, timeout, bounded retry of transient
 * failures, and a short read cache. Reads are public; writes carry the service key.
 *
 * It holds no list of domains. A domain is named by the API its owner host serves, as `consumes`
 * names it in the server conf. `<DOMAIN>_API_ORIGIN` sets the origin of a domain; when it is not
 * set, the host of this deploy that owns the API answers on its local port.
 *
 * @module src/runtime/express/domain/domain-client.js
 * @namespace DomainClient
 */
import { loggerFactory } from '@underpostnet/runtime/logging';
import { hostPortsFactory } from '@underpostnet/runtime/http';
import { deployConfServer, ownerHostOf } from './consumed-api.js';
import { API_BASE_PATH, DOMAIN_API_VERSION } from '@underpostnet/runtime/routes';
import { retryAfterMs, retryDelayMs } from '@underpostnet/runtime/retry';

const logger = loggerFactory(import.meta);

const DEFAULTS = {
  timeoutMs: Number(process.env.DOMAIN_API_TIMEOUT_MS || 5000),
  writeTimeoutMs: Number(process.env.DOMAIN_API_WRITE_TIMEOUT_MS || process.env.DOMAIN_API_TIMEOUT_MS || 5000),
  retries: Number(process.env.DOMAIN_API_RETRIES || 2),
  cacheTtlMs: Number(process.env.DOMAIN_API_CACHE_TTL_MS || 30000),
};

/** The variable that sets the origin of a domain: `OBJECT_LAYER_API_ORIGIN` for `object-layer`. */
const originVariableOf = (domain) => `${String(domain).toUpperCase().replaceAll('-', '_')}_API_ORIGIN`;

/** The host of this deploy that owns the API a domain is named by, or '' when none does. */
const ownerHost = (domain) => ownerHostOf(deployConfServer(), domain);

/**
 * The local origin of a domain this deploy serves itself: the port its owning host listens on,
 * from the same port map the proxy routes by. Empty when no host of the deploy owns the domain.
 * @param {string} domain
 * @returns {string}
 */
const localDomainUrl = (domain) => {
  const host = process.env.PORT ? ownerHost(domain) : '';
  const port = host ? hostPortsFactory(deployConfServer())[`${host}/`] : undefined;
  return port ? `http://127.0.0.1:${port}` : '';
};

/**
 * Origin of each domain's API: the configured one, else the local origin of the host of this
 * deploy that owns it. A domain with neither is unreachable, never a database. The contract path
 * (`/api/v1`) is the client's, never configuration.
 * @param {string} domain - The API the domain is named by, such as `object-layer`.
 * @returns {string}
 * @memberof DomainClient
 */
export const domainOrigin = (domain) => process.env[originVariableOf(domain)] || localDomainUrl(domain);

/**
 * The public host of a domain, as provenance names it: the host of the configured origin, else the
 * host of this deploy that owns the domain. Never the local address {@link domainOrigin} reads by.
 * @param {string} domain - The API the domain is named by.
 * @returns {string} '' when the domain is unreachable.
 * @memberof DomainClient
 */
export const domainHost = (domain) => {
  const origin = process.env[originVariableOf(domain)];
  if (origin) return new URL(origin).host;
  return localDomainUrl(domain) ? ownerHost(domain) : '';
};

/**
 * A domain that did not answer: the caller reads it as unavailable, never as an empty answer.
 * `ambiguous` marks a write the domain may have applied although no answer came back.
 */
const unavailable = (domain, path, reason, retryable, ambiguous = false) =>
  new DomainError(`The ${domain} domain is unavailable: ${reason}`, {
    domain,
    path,
    status: 503,
    retryable,
    ambiguous,
  });

/** A domain this deploy has no origin for: unavailable here. */
const unconfigured = (domain, path) =>
  new DomainError(`No API origin configured for domain "${domain}"`, { domain, path, status: 503, retryable: false });

/** Status codes worth another attempt: the request never reached a decision. */
const RETRYABLE = new Set([408, 425, 429, 500, 502, 503, 504]);

/** Status codes of a write a gateway may have passed on before it gave up. */
const AMBIGUOUS = new Set([500, 502, 504]);

class DomainError extends Error {
  /**
   * @param {string} message
   * @param {{domain:string,path:string,status:number,retryable:boolean,ambiguous?:boolean,retryAfterMs?:number}} context
   */
  constructor(message, context) {
    super(message);
    this.name = 'DomainError';
    Object.assign(this, context);
  }
}

const cache = new Map();

const cacheGet = (key, ttlMs) => {
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (Date.now() - hit.at > ttlMs) {
    cache.delete(key);
    return undefined;
  }
  return hit.value;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Reads one resource of a domain.
 *
 * A read is idempotent and safe to retry: a transient failure is attempted `retries` times with
 * a growing delay, a refusal (4xx other than the retryable ones) is raised at once. `null` is
 * the answer to a 404, never an exception.
 *
 * @param {Object} params
 * @param {string} params.domain - The API the domain is named by.
 * @param {string} params.path - Path under the domain's API base, without a leading slash.
 * @param {Object} [params.query] - Query parameters.
 * @param {number} [params.cacheTtlMs] - Read cache lifetime; 0 disables the cache.
 * @returns {Promise<Object|null>} The `data` of the response, or null when absent.
 * @memberof DomainClient
 */
export async function domainRead({ domain, path, query = {}, cacheTtlMs = DEFAULTS.cacheTtlMs }) {
  const base = domainOrigin(domain);
  if (!base) throw unconfigured(domain, path);

  const url = new URL(`${base.replace(/\/$/, '')}/${API_BASE_PATH}/${path}`);
  for (const [key, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(key, value);
  const key = url.toString();

  if (cacheTtlMs > 0) {
    const hit = cacheGet(key, cacheTtlMs);
    if (hit !== undefined) return hit;
  }

  let lastError;
  for (let attempt = 0; attempt <= DEFAULTS.retries; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), DEFAULTS.timeoutMs);
    try {
      const response = await fetch(key, {
        method: 'GET',
        headers: { accept: 'application/json', 'x-domain-api-version': DOMAIN_API_VERSION },
        signal: controller.signal,
      });
      if (response.status === 404) {
        if (cacheTtlMs > 0) cache.set(key, { at: Date.now(), value: null });
        return null;
      }
      if (!response.ok) {
        const retryable = RETRYABLE.has(response.status);
        lastError = new DomainError(`GET ${key} answered ${response.status}`, {
          domain,
          path,
          status: response.status,
          retryable,
          retryAfterMs: retryAfterMs(response.headers?.get?.('retry-after')),
        });
        if (!retryable) throw lastError;
      } else {
        const body = await response.json();
        const value = body?.data ?? null;
        if (cacheTtlMs > 0) cache.set(key, { at: Date.now(), value });
        return value;
      }
    } catch (error) {
      if (error instanceof DomainError && !error.retryable) throw error;
      lastError = unavailable(
        domain,
        path,
        error.name === 'AbortError'
          ? `GET ${key} timed out after ${DEFAULTS.timeoutMs}ms`
          : `GET ${key} failed: ${error.message}`,
        true,
      );
    } finally {
      clearTimeout(timeout);
    }
    if (attempt < DEFAULTS.retries)
      await sleep(
        retryDelayMs({ attempt: attempt + 1, baseDelayMs: 200, maxDelayMs: 5000, retryAfter: lastError?.retryAfterMs }),
      );
  }
  logger.warn(`Domain read failed: ${lastError?.message}`);
  throw lastError;
}

/**
 * Writes to a domain. A write carries the service key and is never retried: the caller decides,
 * because only the caller knows whether the operation is idempotent.
 *
 * A failure says what the caller may do: `retryable` when no decision was reached, `ambiguous`
 * when the domain may have applied the write anyway (a timeout, a lost connection, a gateway
 * error), and `retryAfterMs` when the domain asked for a wait. An ambiguous write is reconciled
 * by reading the resource before it is sent again.
 *
 * @param {Object} params
 * @param {string} params.domain - Target domain.
 * @param {string} params.path - Path under the domain's API base.
 * @param {Object} params.body - JSON body.
 * @param {string} [params.method='POST']
 * @param {number} [params.timeoutMs] - Budget of this write; `DOMAIN_API_WRITE_TIMEOUT_MS` by default.
 * @returns {Promise<Object|null>} The `data` of the response.
 * @memberof DomainClient
 */
export async function domainWrite({ domain, path, body, method = 'POST', timeoutMs = DEFAULTS.writeTimeoutMs }) {
  const base = domainOrigin(domain);
  if (!base) throw unconfigured(domain, path);
  const serviceKey = process.env.DOMAIN_API_SERVICE_KEY || '';
  if (!serviceKey) throw new DomainError('DOMAIN_API_SERVICE_KEY is required for a cross-domain write', { domain, path, status: 500, retryable: false });

  const url = `${base.replace(/\/$/, '')}/${API_BASE_PATH}/${path}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method,
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'x-domain-api-version': DOMAIN_API_VERSION,
        'x-domain-origin': process.env.DEFAULT_DEPLOY_HOST || '',
        authorization: `Bearer ${serviceKey}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    }).catch((error) => {
      throw unavailable(
        domain,
        path,
        error.name === 'AbortError'
          ? `${method} ${url} timed out after ${timeoutMs}ms`
          : `${method} ${url} failed: ${error.message}`,
        true,
        true,
      );
    });
    if (!response.ok) {
      throw new DomainError(`${method} ${url} answered ${response.status}`, {
        domain,
        path,
        status: response.status,
        retryable: RETRYABLE.has(response.status),
        ambiguous: AMBIGUOUS.has(response.status),
        retryAfterMs: retryAfterMs(response.headers?.get?.('retry-after')),
      });
    }
    return (
      (
        await response.json().catch((error) => {
          throw unavailable(
            domain,
            path,
            `${method} ${url} answered with an unreadable body: ${error.message}`,
            true,
            true,
          );
        })
      )?.data ?? null
    );
  } finally {
    clearTimeout(timeout);
  }
}

/** Empties the read cache. */
export const clearDomainCache = () => cache.clear();

export { DomainError };
