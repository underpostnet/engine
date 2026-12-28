/**
 * The identity of a Kubernetes workload: a projected ServiceAccount token of the policy audience, bound to the pod that
 * holds it. The signature is verified against the issuer and the signing keys the authority pinned in the signed
 * policy; the ServiceAccount must be a registered workload of that policy. A pod label or annotation is never identity.
 * @module src/server/auth/workload-identity.js
 * @namespace AuthWorkloadIdentity
 */

import crypto from 'node:crypto';

/** The audience every workload token names: a token of another audience is no Underpost identity. */
const WORKLOAD_AUDIENCE = 'underpost';

/** The lifetime bounds of a workload token: the shortest a projected token takes, the longest a pin allows. */
const MIN_LIFETIME_S = 600;
const MAX_LIFETIME_S = 3600;
const CLOCK_SKEW_S = 60;

/** The age bounds of a JWKS pin: a pin older than its maximum age verifies no token until it is pinned again. */
const MIN_PIN_AGE_S = 3600;
const DEFAULT_PIN_AGE_S = 30 * 24 * 3600;
const MAX_PIN_AGE_S = 90 * 24 * 3600;

/** The token algorithms a cluster signs with, and the key type of each. `none` is never one. */
const ALGORITHMS = Object.freeze({ RS256: 'RSA', ES256: 'EC' });

/** The fields of a public JWK; a JWK with any other field is refused, so no private part reaches the policy. */
const PUBLIC_JWK_FIELDS = Object.freeze(['kty', 'kid', 'alg', 'use', 'n', 'e', 'crv', 'x', 'y']);

const CLUSTER_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const DNS_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const DNS_SUBDOMAIN = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;

/**
 * The principal id of a workload: its cluster, namespace and ServiceAccount.
 * @param {{cluster: string, namespace: string, serviceAccount: string}} workload
 * @returns {string}
 * @memberof AuthWorkloadIdentity
 */
const workloadIdOf = ({ cluster, namespace, serviceAccount }) => `workload:${cluster}/${namespace}/${serviceAccount}`;

/** The public key of a JWK; throws when it is no key. */
const publicKeyOf = (jwk) => crypto.createPublicKey({ key: jwk, format: 'jwk' });

/** The SHA-256 of the public keys of a JWKS, sorted by kid: the same keys give the same digest. */
const jwksDigestOf = (keys) =>
  `sha256:${crypto
    .createHash('sha256')
    .update(
      JSON.stringify(
        [...keys]
          .sort((a, b) => `${a.kid}`.localeCompare(`${b.kid}`))
          .map((key) => PUBLIC_JWK_FIELDS.filter((field) => key[field] !== undefined).map((f) => [f, key[f]])),
      ),
    )
    .digest('hex')}`;

/**
 * Why a pinned cluster is invalid: its id, issuer, audience, token lifetime, JWKS record and signing keys.
 * @param {object} cluster
 * @returns {string[]}
 * @memberof AuthWorkloadIdentity
 */
const clusterProblems = (cluster) => {
  const label = `cluster ${cluster?.id}`;
  const problems = [];
  if (!CLUSTER_ID.test(`${cluster?.id}`)) problems.push(`${label}: the id is no name`);
  if (!/^https:\/\/\S+$/.test(`${cluster?.issuer}`)) problems.push(`${label}: issuer is no https URL`);
  else if (/\/openid\/v1\/jwks\/?$/.test(cluster.issuer))
    problems.push(`${label}: issuer is the JWKS URL, not the issuer`);
  if (cluster?.audience !== WORKLOAD_AUDIENCE) problems.push(`${label}: audience is not ${WORKLOAD_AUDIENCE}`);
  const lifetime = cluster?.maxTokenSeconds;
  if (!Number.isInteger(lifetime) || lifetime < MIN_LIFETIME_S || lifetime > MAX_LIFETIME_S)
    problems.push(`${label}: maxTokenSeconds is no integer from ${MIN_LIFETIME_S} to ${MAX_LIFETIME_S}`);
  if (!/^sha256:[0-9a-f]{64}$/.test(`${cluster?.jwks?.digest}`) || Number.isNaN(Date.parse(cluster?.jwks?.capturedAt)))
    problems.push(`${label}: jwks is no record of a digest and a capture time`);
  const maxAge = cluster?.jwks?.maxAgeSeconds;
  if (!Number.isInteger(maxAge) || maxAge < MIN_PIN_AGE_S || maxAge > MAX_PIN_AGE_S)
    problems.push(`${label}: jwks.maxAgeSeconds is no integer from ${MIN_PIN_AGE_S} to ${MAX_PIN_AGE_S}`);
  const keys = cluster?.keys;
  if (!Array.isArray(keys) || !keys.length || keys.length > 8)
    return [...problems, `${label}: keys is no list of 1 to 8 signing keys`];
  for (const key of keys) {
    const { notAfter, ...jwk } = key ?? {};
    if (
      !jwk.kid ||
      ALGORITHMS[jwk.alg] !== jwk.kty ||
      Object.keys(jwk).some((field) => !PUBLIC_JWK_FIELDS.includes(field))
    ) {
      problems.push(`${label}: key ${jwk.kid} is no public RSA or EC key with a kid and its algorithm`);
      continue;
    }
    if (notAfter !== undefined && Number.isNaN(Date.parse(notAfter)))
      problems.push(`${label}: key ${jwk.kid}: notAfter is no time`);
    try {
      publicKeyOf(jwk);
    } catch (error) {
      problems.push(`${label}: key ${jwk.kid}: ${error.message}`);
    }
  }
  if (keys.every(({ notAfter }) => notAfter !== undefined)) problems.push(`${label}: every key is retiring`);
  return problems;
};

/**
 * The pin of a cluster from its JWKS: the issuer, the token lifetime, the JWKS digest, capture time and maximum age,
 * and its public keys. A key of the previous pin that the JWKS no longer lists stays until the last token it signed expires
 * (`notAfter`), and then leaves. A JWKS with a private field, or a kid whose key changed, is refused.
 * @param {{id: string, issuer: string, jwks: object, previous?: object, maxTokenSeconds?: number,
 *   maxPinAgeSeconds?: number, now?: Date}} params
 * @returns {object}
 * @memberof AuthWorkloadIdentity
 */
const pinnedClusterOf = ({
  id,
  issuer,
  jwks,
  previous,
  maxTokenSeconds = MIN_LIFETIME_S,
  maxPinAgeSeconds = DEFAULT_PIN_AGE_S,
  now = new Date(),
}) => {
  const keys = jwks?.keys;
  if (!Array.isArray(keys) || !keys.length) throw new Error('the JWKS has no keys');
  for (const key of keys) {
    const extra = Object.keys(key).filter((field) => !PUBLIC_JWK_FIELDS.includes(field));
    if (extra.length) throw new Error(`the JWKS key ${key.kid} has fields that are no public key: ${extra.join(', ')}`);
    const old = previous?.keys?.find(({ kid }) => kid === key.kid);
    if (old && jwksDigestOf([old]) !== jwksDigestOf([key]))
      throw new Error(`the JWKS key ${key.kid} changed its key: a kid names one key`);
  }
  const retireAt = new Date(now.getTime() + (maxTokenSeconds + CLOCK_SKEW_S) * 1000).toISOString();
  const retiring = (previous?.keys ?? [])
    .filter(({ kid }) => !keys.some((key) => key.kid === kid))
    .filter(({ notAfter }) => notAfter === undefined || Date.parse(notAfter) > now.getTime())
    .map((key) => ({ ...key, notAfter: key.notAfter ?? retireAt }));
  return {
    id,
    issuer,
    audience: WORKLOAD_AUDIENCE,
    maxTokenSeconds,
    jwks: { digest: jwksDigestOf(keys), capturedAt: now.toISOString(), maxAgeSeconds: maxPinAgeSeconds },
    keys: [...keys.map((key) => ({ ...key })), ...retiring],
  };
};

const decodeSegment = (segment) => JSON.parse(Buffer.from(`${segment}`, 'base64url').toString('utf8'));

/**
 * Verifies the token of a workload against the clusters and workloads of a verified policy, for the pod uid the
 * kubelet wrote. The token must verify against a pinned key of its issuer, name the policy audience, be in its time
 * window, belong to the pod and to a registered, active workload.
 * @param {{token: string, podUid: string, policy: object, now?: Date}} params
 * @returns {{workload: object|null, reasons: string[]}}
 * @memberof AuthWorkloadIdentity
 */
const verifyWorkloadToken = ({ token, podUid, policy, now = new Date() }) => {
  const deny = (reason) => ({ workload: null, reasons: [reason] });
  const parts = `${token ?? ''}`.trim().split('.');
  if (parts.length !== 3) return deny('the workload token is no signed JWT');
  let header;
  let claims;
  try {
    [header, claims] = [decodeSegment(parts[0]), decodeSegment(parts[1])];
  } catch {
    return deny('the workload token is no signed JWT');
  }
  if (!Object.hasOwn(ALGORITHMS, header?.alg)) return deny(`the workload token algorithm ${header?.alg} is refused`);
  const cluster = (policy?.clusters ?? []).find(({ issuer }) => issuer === claims?.iss);
  if (!cluster) return deny(`the workload token issuer ${claims?.iss} is no cluster of the policy`);
  const staleAt = Date.parse(cluster.jwks?.capturedAt) + (cluster.jwks?.maxAgeSeconds ?? 0) * 1000;
  if (!(now.getTime() <= staleAt)) return deny(`the JWKS pin of cluster ${cluster.id} is stale: pin it again`);
  const { notAfter, ...jwk } = cluster.keys.find(({ kid }) => typeof kid === 'string' && kid === header.kid) ?? {};
  if (!jwk.kid) return deny(`the workload token key ${header.kid} is no pinned key of cluster ${cluster.id}`);
  if (jwk.alg !== header.alg)
    return deny(`the workload token algorithm ${header.alg} is not the ${jwk.alg} of key ${jwk.kid}`);
  if (notAfter !== undefined && now.getTime() > Date.parse(notAfter))
    return deny(`the key ${jwk.kid} of cluster ${cluster.id} is retired`);
  const key = publicKeyOf(jwk);
  const verifies = crypto.verify(
    'sha256',
    Buffer.from(`${parts[0]}.${parts[1]}`),
    header.alg === 'ES256' ? { key, dsaEncoding: 'ieee-p1363' } : key,
    Buffer.from(parts[2], 'base64url'),
  );
  if (!verifies) return deny(`the workload token signature does not verify for cluster ${cluster.id}`);
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(cluster.audience))
    return deny(`the workload token is not for the ${cluster.audience} audience`);
  const seconds = Math.floor(now.getTime() / 1000);
  const { exp, iat, nbf } = claims;
  if (![exp, iat, nbf].every(Number.isInteger)) return deny('the workload token has no exp, iat and nbf times');
  if (nbf < iat || exp <= nbf) return deny('the workload token times are not in order: iat, nbf, exp');
  if (exp <= seconds - CLOCK_SKEW_S) return deny('the workload token expired');
  if (nbf > seconds + CLOCK_SKEW_S || iat > seconds + CLOCK_SKEW_S) return deny('the workload token is not valid yet');
  if (exp - iat > cluster.maxTokenSeconds)
    return deny(`the workload token lives longer than ${cluster.maxTokenSeconds}s`);
  const kubernetes = claims['kubernetes.io'] ?? {};
  const namespace = kubernetes.namespace;
  const serviceAccount = kubernetes.serviceaccount?.name;
  if (!DNS_LABEL.test(`${namespace}`) || !DNS_SUBDOMAIN.test(`${serviceAccount}`))
    return deny('the workload token names no namespace and ServiceAccount');
  if (claims.sub !== `system:serviceaccount:${namespace}:${serviceAccount}`)
    return deny('the workload token subject is not its ServiceAccount');
  if (!kubernetes.pod?.uid) return deny('the workload token is bound to no pod');
  if (kubernetes.pod.uid !== podUid) return deny('the workload token belongs to another pod');
  const id = workloadIdOf({ cluster: cluster.id, namespace, serviceAccount });
  const workload = (policy.workloads ?? []).find((entry) => entry.id === id);
  if (!workload) return deny(`${id} is no registered workload of the policy`);
  if (workload.status !== 'active') return deny(`${id} is ${workload.status}`);
  return { workload, reasons: [] };
};

export {
  CLUSTER_ID,
  DNS_LABEL,
  DNS_SUBDOMAIN,
  WORKLOAD_AUDIENCE,
  clusterProblems,
  jwksDigestOf,
  pinnedClusterOf,
  verifyWorkloadToken,
  workloadIdOf,
};
