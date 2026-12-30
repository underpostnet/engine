/**
 * The names of Kubernetes objects: the DNS name of a Service in its cluster, and the names of the objects of a
 * deployment. Every module that names a Service of another namespace uses this rule.
 * @module @underpostnet/runtime/service-dns
 */

import crypto from 'node:crypto';

/** The cluster domain of a cluster that sets no other: the kubelet default. */
const DEFAULT_CLUSTER_DOMAIN = 'cluster.local';

/**
 * The fully qualified name of a Service, of one member of its StatefulSet, or of either on a port.
 * @param {Object} params
 * @param {string} params.service - The Service; a headless Service names its StatefulSet members.
 * @param {string} params.namespace - The namespace of the Service.
 * @param {string} [params.clusterDomain] - The DNS domain of the cluster.
 * @param {string} [params.member] - One pod of the StatefulSet the headless Service governs: `mongodb-0`.
 * @param {number|string} [params.port] - A port the name carries: `<name>:<port>`.
 * @returns {string} `[<member>.]<service>.<namespace>.svc.<cluster domain>[:<port>]`.
 */
const serviceDnsName = ({ service, namespace, clusterDomain = DEFAULT_CLUSTER_DOMAIN, member = '', port = '' }) =>
  `${member ? `${member}.` : ''}${service}.${namespace}.svc.${clusterDomain}${port ? `:${port}` : ''}`;

/**
 * A name within the DNS-1123 label limit of 63 characters. A name within the limit stays as it is; a longer one keeps
 * its first 54 characters and takes an 8-character hash of the whole name, so it stays unique and deterministic.
 * @param {string} name
 * @returns {string}
 */
const kubernetesLabelName = (name) => {
  if (typeof name !== 'string' || name.length <= 63) return name;
  return `${name.slice(0, 54)}-${crypto.createHash('sha1').update(name).digest('hex').slice(0, 8)}`;
};

/**
 * The colour Service of a deployment.
 * @param {string} deployId - A deploy or instance deploy id.
 * @param {string} env
 * @param {string} colour - The traffic colour.
 * @returns {string}
 */
const colourServiceName = (deployId, env, colour) => kubernetesLabelName(`${deployId}-${env}-${colour}-service`);

/**
 * The stable traffic Service of a deployment: its selector moves between the colours.
 * @param {{deployId: string, env: string}} params
 * @returns {string}
 */
const trafficServiceName = ({ deployId, env }) => kubernetesLabelName(`${deployId}-${env}-traffic-service`);

export { DEFAULT_CLUSTER_DOMAIN, colourServiceName, kubernetesLabelName, serviceDnsName, trafficServiceName };
