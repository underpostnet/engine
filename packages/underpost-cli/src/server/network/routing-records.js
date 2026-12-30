/**
 * The observation records of the routing objects of a cluster: Gateways, HTTPRoutes, ReferenceGrants, HTTPProxies and
 * the Envoy Gateway policies. The traffic report, the ingress checks and the cluster observation read one record
 * shape. It reads nothing: a caller gives the objects as the API returns them.
 * @module packages/underpost-cli/src/server/network/routing-records.js
 * @namespace RoutingRecords
 */

/** A record of a namespaced object: its kind, namespace and name. */
const objectOf = ({ kind, metadata }) => ({
  kind,
  namespace: metadata.namespace,
  name: metadata.name,
  uid: metadata.uid ?? '',
});

/** The conditions of an object status, by type. */
const conditionsOf = (conditions = []) =>
  Object.fromEntries(
    conditions.map(({ type, status, reason = '', message = '' }) => [type, { status, reason, message }]),
  );

/**
 * The record a capture keeps of an Envoy Gateway policy: its labels, the objects it targets as `<kind>/<name>`,
 * and the listener sections it targets as `<kind>/<name>/<section>`.
 */
const policyRecord = (item) => {
  const refs = [...(item.spec?.targetRefs ?? []), ...(item.spec?.targetRef ? [item.spec.targetRef] : [])];
  return {
    ...objectOf(item),
    labels: item.metadata.labels ?? {},
    targets: refs.map(({ kind, name }) => `${kind}/${name}`),
    sections: refs
      .filter(({ sectionName }) => sectionName)
      .map(({ kind, name, sectionName }) => `${kind}/${name}/${sectionName}`),
  };
};

/**
 * The routing objects an observation reads when the cluster serves their CRD: the group that holds the records, and
 * the record of one object.
 * @constant {Readonly<Object<string, {group: string, record: (item: object) => object}>>}
 * @memberof RoutingRecords
 */
const ROUTING_READS = Object.freeze({
  'gateways.gateway.networking.k8s.io': {
    group: 'gateways',
    record: (item) => ({
      ...objectOf(item),
      labels: item.metadata.labels ?? {},
      className: item.spec?.gatewayClassName ?? '',
      conditions: conditionsOf(item.status?.conditions),
      listeners: (item.spec?.listeners ?? []).map((listener) => ({
        name: listener.name,
        hostname: listener.hostname ?? '',
        protocol: listener.protocol ?? '',
        port: listener.port ?? 0,
        allowedRoutes: listener.allowedRoutes?.namespaces?.from ?? 'Same',
        certificates: (listener.tls?.certificateRefs ?? []).map(
          (ref) => `${ref.namespace ?? item.metadata.namespace}/${ref.name}`,
        ),
        conditions: conditionsOf(item.status?.listeners?.find(({ name }) => name === listener.name)?.conditions),
      })),
    }),
  },
  'httproutes.gateway.networking.k8s.io': {
    group: 'routes',
    record: (item) => ({
      ...objectOf(item),
      labels: item.metadata.labels ?? {},
      hostnames: item.spec?.hostnames ?? [],
      parents: (item.spec?.parentRefs ?? []).map((ref) => `${ref.namespace ?? item.metadata.namespace}/${ref.name}`),
      backends: (item.spec?.rules ?? []).flatMap((rule) =>
        (rule.backendRefs ?? []).map(
          (ref) => `${ref.namespace ?? item.metadata.namespace}/${ref.name}:${ref.port ?? ''}`,
        ),
      ),
      unresolved: (item.status?.parents ?? []).some((parent) =>
        (parent.conditions ?? []).some(
          ({ type, status }) => ['Accepted', 'ResolvedRefs'].includes(type) && status !== 'True',
        ),
      ),
      accepted:
        (item.status?.parents ?? []).length > 0 &&
        item.status.parents.every((parent) =>
          ['Accepted', 'ResolvedRefs'].every((type) =>
            (parent.conditions ?? []).some((condition) => condition.type === type && condition.status === 'True'),
          ),
        ),
    }),
  },
  'referencegrants.gateway.networking.k8s.io': {
    group: 'grants',
    record: (item) => ({
      ...objectOf(item),
      from: (item.spec?.from ?? []).map((from) => `${from.kind}/${from.namespace}`),
      to: (item.spec?.to ?? []).map((to) => `${to.kind}/${to.name ?? '*'}`),
    }),
  },
  'httpproxies.projectcontour.io': {
    group: 'proxies',
    record: (item) => ({
      ...objectOf(item),
      fqdn: item.spec?.virtualhost?.fqdn ?? '',
      tls: item.spec?.virtualhost?.tls?.secretName ?? '',
      services: (item.spec?.routes ?? []).flatMap((route) => (route.services ?? []).map(({ name }) => name)),
      status: item.status?.currentStatus ?? '',
      description: item.status?.description ?? '',
    }),
  },
  'clienttrafficpolicies.gateway.envoyproxy.io': { group: 'clientPolicies', record: policyRecord },
  'backendtrafficpolicies.gateway.envoyproxy.io': { group: 'backendPolicies', record: policyRecord },
});

/**
 * The observation records of the routing objects of one custom resource.
 * @param {string} crd - A key of {@link ROUTING_READS}: `httproutes.gateway.networking.k8s.io`, ….
 * @param {Object[]} items - Its objects as the API returns them.
 * @returns {Object[]}
 * @memberof RoutingRecords
 */
const routingRecordsOf = (crd, items) => items.map(ROUTING_READS[crd].record);

export { ROUTING_READS, conditionsOf, objectOf, routingRecordsOf };
