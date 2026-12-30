/**
 * The retention plan of the immutable objects of a workload: which ConfigMaps, Secrets and images of its deployments
 * may be deleted, and why every other one stays. The plan is a report with a digest. Deletion is a separate step that
 * names that digest, reads everything again and refuses when any object or reference changed.
 * @module packages/underpost-cli/src/server/release/prune-plan.js
 * @namespace PrunePlan
 */

import crypto from 'node:crypto';
import { canonicalJson } from '../runtime/canonical-json.js';
import { OPEN_STATES, imageDigestOf } from './deployment-descriptor.js';

/** The verified release groups kept for a rollback besides the serving one: the operator retention policy. */
const RETAINED_PREVIOUS_GROUPS = 2;

/** Why an object stays, in the order the plan reports them. */
const PROTECTIONS = Object.freeze({
  active: 'referenced by the active verified deployment',
  previous: 'referenced by the previous verified deployment',
  'rollback-eligible': `referenced by a deployment of the serving verified release group or of the ${RETAINED_PREVIOUS_GROUPS} before it`,
  open: 'referenced by an open deployment',
  live: 'referenced by a live Pod, ReplicaSet, controller revision, Job or CronJob',
  retention: 'unreferenced, within the retention period',
  'no-retention-policy': 'unreferenced, and no retention period is set',
});

/** The ConfigMaps, Secrets and image digests a deployment descriptor names. */
const descriptorReferences = (descriptor) => {
  const configuration = descriptor.configuration ?? {};
  return [
    configuration.configMap?.name && `configmap/${configuration.configMap.name}`,
    configuration.secret?.name && `secret/${configuration.secret.name}`,
    configuration.release?.secret?.name && `secret/${configuration.release.secret.name}`,
    ...Object.values(configuration.secrets ?? {}).map(({ name }) => `secret/${name}`),
    imageDigestOf(descriptor.artifacts?.image?.digest) && `image/${imageDigestOf(descriptor.artifacts.image.digest)}`,
  ].filter(Boolean);
};

/** The pod template of a workload object, or the spec of a pod. */
const podSpecOf = (item) => {
  const { kind } = item;
  if (kind === 'Pod') return item.spec ?? {};
  if (kind === 'CronJob') return item.spec?.jobTemplate?.spec?.template?.spec ?? {};
  if (kind === 'ControllerRevision') return item.data?.spec?.template?.spec ?? {};
  return item.spec?.template?.spec ?? {};
};

/**
 * The ConfigMaps, Secrets and image digests the live objects of a namespace reference: every container, init and
 * ephemeral container, every volume (projected included) and the image each running container reports.
 * @param {Array<object>} items - Kubernetes objects.
 * @returns {Set<string>} `configmap/<name>`, `secret/<name>`, `image/sha256:<hex>`.
 * @memberof PrunePlan
 */
const liveReferences = (items) => {
  const found = new Set();
  for (const item of items) {
    const spec = podSpecOf(item);
    const containers = [
      ...(spec.initContainers ?? []),
      ...(spec.containers ?? []),
      ...(spec.ephemeralContainers ?? []),
    ];
    for (const container of containers) {
      for (const { configMapRef, secretRef } of container.envFrom ?? []) {
        if (configMapRef?.name) found.add(`configmap/${configMapRef.name}`);
        if (secretRef?.name) found.add(`secret/${secretRef.name}`);
      }
      for (const { valueFrom } of container.env ?? []) {
        if (valueFrom?.configMapKeyRef?.name) found.add(`configmap/${valueFrom.configMapKeyRef.name}`);
        if (valueFrom?.secretKeyRef?.name) found.add(`secret/${valueFrom.secretKeyRef.name}`);
      }
      const digest = imageDigestOf(container.image);
      if (digest) found.add(`image/${digest}`);
    }
    for (const volume of spec.volumes ?? []) {
      if (volume.configMap?.name) found.add(`configmap/${volume.configMap.name}`);
      if (volume.secret?.secretName) found.add(`secret/${volume.secret.secretName}`);
      for (const source of volume.projected?.sources ?? []) {
        if (source.configMap?.name) found.add(`configmap/${source.configMap.name}`);
        if (source.secret?.name) found.add(`secret/${source.secret.name}`);
      }
    }
    for (const { imageID } of item.status?.containerStatuses ?? []) {
      const digest = imageDigestOf(imageID);
      if (digest) found.add(`image/${digest}`);
    }
  }
  return found;
};

/**
 * The retention plan of a workload. An object stays when a protection holds; it is `eligible` only when none does and
 * an explicit retention period has passed since its creation.
 * @param {object} params
 * @param {string} params.deployId
 * @param {string} params.env
 * @param {Array<{kind: string, name: string, namespace?: string, uid?: string, createdAt: string}>} params.objects -
 *   The immutable objects: `configmap`, `secret` or `image` (named by digest).
 * @param {Array<object>} params.descriptors - Every deployment descriptor of the workload and its instance families.
 * @param {Array<object>} [params.groups] - Its release groups, newest first, each with its `state`.
 * @param {Set<string>} params.references - {@link liveReferences}.
 * @param {number} [params.retentionDays] - No default: without it nothing is eligible.
 * @param {Date} [params.now]
 * @returns {{deployId: string, env: string, retentionDays: number|null, digest: string, entries: object[]}}
 * @memberof PrunePlan
 */
const prunePlan = ({
  deployId,
  env,
  objects,
  descriptors,
  groups = [],
  references,
  retentionDays,
  now = new Date(),
}) => {
  const byOwner = new Map();
  for (const descriptor of descriptors)
    byOwner.set(descriptor.deployId, [...(byOwner.get(descriptor.deployId) ?? []), descriptor]);
  const reasons = new Map();
  const protect = (reference, reason) =>
    reasons.set(reference, [...new Set([...(reasons.get(reference) ?? []), reason])]);
  for (const owned of byOwner.values()) {
    const verified = owned
      .filter(({ state }) => state === 'verified')
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    for (const reference of verified[0] ? descriptorReferences(verified[0]) : []) protect(reference, 'active');
    for (const reference of verified[1] ? descriptorReferences(verified[1]) : []) protect(reference, 'previous');
  }
  for (const descriptor of descriptors)
    if (OPEN_STATES.includes(descriptor.state))
      for (const reference of descriptorReferences(descriptor)) protect(reference, 'open');
  const kept = groups.filter(({ state }) => state === 'verified').slice(0, 1 + RETAINED_PREVIOUS_GROUPS);
  const members = new Set(kept.flatMap(({ components }) => Object.values(components ?? {})));
  for (const descriptor of descriptors)
    if (members.has(descriptor.deploymentId))
      for (const reference of descriptorReferences(descriptor)) protect(reference, 'rollback-eligible');
  for (const reference of references) protect(reference, 'live');
  const days = Number.isFinite(retentionDays) && retentionDays >= 0 ? retentionDays : null;
  const entries = [...objects]
    .sort((a, b) => `${a.kind}/${a.name}`.localeCompare(`${b.kind}/${b.name}`))
    .map((object) => {
      const reference = `${object.kind}/${object.name}`;
      const found = [...(reasons.get(reference) ?? [])];
      const age = (now.getTime() - new Date(object.createdAt).getTime()) / 86400000;
      if (!found.length) found.push(days === null ? 'no-retention-policy' : age < days ? 'retention' : '');
      const protections = found
        .filter(Boolean)
        .sort((a, b) => Object.keys(PROTECTIONS).indexOf(a) - Object.keys(PROTECTIONS).indexOf(b));
      return {
        kind: object.kind,
        name: object.name,
        namespace: object.namespace ?? '',
        uid: object.uid ?? '',
        createdAt: object.createdAt,
        status: protections.length ? 'protected' : 'eligible',
        reasons: protections,
      };
    });
  const content = { deployId, env, retentionDays: days, entries };
  return { ...content, digest: crypto.createHash('sha256').update(canonicalJson(content)).digest('hex') };
};

export { PROTECTIONS, RETAINED_PREVIOUS_GROUPS, descriptorReferences, liveReferences, prunePlan };
