/**
 * Storage placement: where the data of a PersistentVolume lives. A local or host path PersistentVolume keeps its data
 * on the nodes it names, never on shared storage. It reads no cluster.
 *
 * @module packages/underpost-cli/src/server/runtime/storage-placement.js
 * @namespace StoragePlacement
 */
import { HOSTNAME_LABEL } from './pod-scheduling.js';

/**
 * The record of a PersistentVolume: its claim, its host path, the nodes its data lives on, its reclaim policy.
 * `affinity` is `none`, `hostname` (the nodes are known) or `other` (a topology this planner cannot read).
 * A volume without a host path keeps its data on storage that each node attaches.
 * @param {Object} item - A PersistentVolume as the API returns it.
 * @returns {{name:string, storageClass:string, claim:string, hostPath:string, nodes:string[], affinity:string,
 *   attachable:boolean, reclaim:string, phase:string}}
 * @memberof StoragePlacement
 */
const volumeRecord = (item) => {
  const terms = item.spec?.nodeAffinity?.required?.nodeSelectorTerms ?? [];
  const expressions = terms.flatMap(({ matchExpressions = [] }) => matchExpressions);
  const named = expressions.filter(({ key, operator }) => key === HOSTNAME_LABEL && operator === 'In');
  const hostPath = item.spec?.hostPath?.path ?? item.spec?.local?.path ?? '';
  return {
    name: item.metadata.name,
    storageClass: item.spec?.storageClassName ?? '',
    claim: item.spec?.claimRef ? `${item.spec.claimRef.namespace}/${item.spec.claimRef.name}` : '',
    hostPath,
    nodes: [...new Set(named.flatMap(({ values = [] }) => values))].sort(),
    affinity: !terms.length ? 'none' : named.length === expressions.length && terms.length === 1 ? 'hostname' : 'other',
    attachable: !hostPath,
    reclaim: item.spec?.persistentVolumeReclaimPolicy ?? '',
    phase: item.status?.phase ?? '',
  };
};

export { volumeRecord };
