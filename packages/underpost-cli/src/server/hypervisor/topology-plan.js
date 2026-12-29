/**
 * The signed topology plan of a hypervisor. The authority signs the declared topology with the digest of its VM image.
 * The authority keeps each plan with its record. The hypervisor keeps one plan, its desired state, and takes no older
 * one. A plan has no end date and holds no secret.
 * @module packages/underpost-cli/src/server/hypervisor/topology-plan.js
 * @namespace TopologyPlan
 */

import fs from 'node:fs';
import nodePath from 'node:path';
import { storageRootsFactory } from '@underpostnet/runtime/storage';
import { canonicalJson } from '../runtime/canonical-json.js';
import {
  PLAN_FILES,
  commissioningPlanDigest,
  planIdOf,
  readSignedDocument,
  writeSignedDocument,
} from '../provisioning/commissioning-plan.js';
import { newCommissioningRecord, passStage, writeCommissioningRecord } from '../provisioning/commissioning-record.js';
import { HYPERVISOR_PROFILE } from './hypervisor-profile.js';

const TOPOLOGY_NAMESPACE = 'underpost-hypervisor-topology';
const PLAN_KIND = 'underpost-topology-plan';
const PLAN_SCHEMA = 1;

/** The catalog of the LXD image server. */
const IMAGE_CATALOG_URL = 'https://images.lxd.canonical.com/streams/v1/images.json';
const IMAGE_CATALOG_LIMIT_MS = 60 * 1000;

const refusal = (message) => Object.assign(new Error(`[hypervisor] ${message}`), { expected: true });

/** The topology plans of the state root of this account, by hypervisor. */
const topologyRoot = () => nodePath.join(storageRootsFactory().stateRoot, 'hypervisor');

/** The plan directories of a hypervisor on the authority, the oldest first. */
const topologyPlansOf = (nodeId, root = topologyRoot()) => {
  const base = nodePath.join(root, nodeId);
  return (fs.existsSync(base) ? fs.readdirSync(base).sort() : [])
    .filter((name) => name.startsWith('tp-'))
    .map((planId) => nodePath.join(base, planId))
    .filter((directory) => fs.existsSync(nodePath.join(directory, PLAN_FILES.signature)));
};

/**
 * The newest VM image of an alias on the LXD image server, with the digest that LXD knows it by.
 * @param {{alias: string, architecture: string, request?: Function}} params - `architecture`: the one of the hypervisor.
 * @returns {Promise<{alias: string, serial: string, fingerprint: string}>}
 * @memberof TopologyPlan
 */
const resolveImage = async ({ alias, architecture, request = fetch }) => {
  const response = await request(IMAGE_CATALOG_URL, { signal: AbortSignal.timeout(IMAGE_CATALOG_LIMIT_MS) });
  if (!response.ok) throw refusal(`the image catalog answers ${response.status}: run the command again`);
  const { products } = await response.json();
  const product = Object.values(products).find(
    ({ aliases, arch }) => arch === architecture && `${aliases}`.split(',').includes(alias),
  );
  const versions = Object.entries(product?.versions ?? {})
    .map(([serial, { items }]) => ({
      serial,
      fingerprint: Object.values(items).find((item) => item['combined_disk-kvm-img_sha256'])?.[
        'combined_disk-kvm-img_sha256'
      ],
    }))
    .filter(({ fingerprint }) => /^[0-9a-f]{64}$/.test(`${fingerprint}`))
    .sort((a, b) => a.serial.localeCompare(b.serial));
  if (!versions.length) throw refusal(`the image catalog has no VM image ${alias} for ${architecture}`);
  return { alias, ...versions.at(-1) };
};

/**
 * Signs a topology plan and starts its record.
 * @param {{spec: object, image: object, key: string, root?: string, now?: Date, run?: Function}} params - `spec`:
 *   `topologySpecOf`; `key`: the master key.
 * @returns {{directory: string, plan: object, digest: string}}
 * @memberof TopologyPlan
 */
const createTopologyPlan = ({ spec, image, key, root = topologyRoot(), now = new Date(), run }) => {
  const { nodeId } = spec.hypervisor;
  const planId = planIdOf(now, undefined, 'tp');
  const plan = {
    kind: PLAN_KIND,
    schemaVersion: PLAN_SCHEMA,
    planId,
    nodeId,
    workflowType: HYPERVISOR_PROFILE,
    createdAt: now.toISOString(),
    spec: { ...spec, image },
  };
  const digest = commissioningPlanDigest(plan);
  const directory = nodePath.join(root, nodeId, planId);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeSignedDocument({
    file: nodePath.join(directory, PLAN_FILES.plan),
    document: plan,
    key,
    namespace: TOPOLOGY_NAMESPACE,
    run,
  });
  const evidence = { planDigest: digest, cluster: spec.cluster.id, machines: spec.machines.map(({ id }) => id) };
  writeCommissioningRecord(
    nodePath.join(directory, PLAN_FILES.record),
    passStage(newCommissioningRecord({ ...plan, digest }), 'planned', evidence, { actor: 'authority', now }),
  );
  return { directory, plan, digest };
};

/**
 * Reads a signed topology plan of a directory. A plan of another kind, schema or hypervisor is refused.
 * @param {{directory: string, authorityKey: string, nodeId: string, run?: Function}} params
 * @returns {{plan: object, digest: string}}
 * @memberof TopologyPlan
 */
const readTopologyPlan = ({ directory, authorityKey, nodeId, run }) => {
  const plan = readSignedDocument({
    file: nodePath.join(directory, PLAN_FILES.plan),
    authorityKey,
    namespace: TOPOLOGY_NAMESPACE,
    run,
  });
  if (plan.kind !== PLAN_KIND || plan.schemaVersion !== PLAN_SCHEMA)
    throw refusal(
      `the plan is ${plan.kind} of schema ${plan.schemaVersion}, not ${PLAN_KIND} of schema ${PLAN_SCHEMA}`,
    );
  if (plan.nodeId !== nodeId) throw refusal(`the plan is for ${plan.nodeId}, not ${nodeId}`);
  return { plan, digest: commissioningPlanDigest(plan) };
};

/** Where a hypervisor keeps the plan it holds. */
const heldPlanDirectory = (nodeId, root = topologyRoot()) => nodePath.join(root, nodeId, 'current');

/** The plan that a hypervisor holds, or null. */
const heldTopologyPlan = ({ nodeId, authorityKey, root = topologyRoot(), run }) => {
  const directory = heldPlanDirectory(nodeId, root);
  return fs.existsSync(directory) ? readTopologyPlan({ directory, authorityKey, nodeId, run }).plan : null;
};

/** The two files of a plan as the body of a request. */
const topologyPlanBody = (directory) =>
  canonicalJson({
    plan: fs.readFileSync(nodePath.join(directory, PLAN_FILES.plan), 'utf8'),
    signature: fs.readFileSync(nodePath.join(directory, PLAN_FILES.signature), 'utf8'),
  });

/**
 * Takes a plan on its hypervisor: it verifies the signature, then replaces the plan that the host holds.
 * @param {{body: string, planId: string, nodeId: string, authorityKey: string, root?: string, run?: Function}} params -
 *   `body`: {@link topologyPlanBody}.
 * @returns {{planId: string, digest: string}}
 * @memberof TopologyPlan
 */
const receiveTopologyPlan = ({ body, planId, nodeId, authorityKey, root = topologyRoot(), run }) => {
  const { plan: text, signature } = JSON.parse(body);
  const staged = nodePath.join(root, nodeId, `.staged-${process.pid}`);
  fs.rmSync(staged, { recursive: true, force: true });
  fs.mkdirSync(staged, { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(nodePath.join(staged, PLAN_FILES.plan), text, { mode: 0o600 });
    fs.writeFileSync(nodePath.join(staged, PLAN_FILES.signature), signature, { mode: 0o600 });
    const { plan, digest } = readTopologyPlan({ directory: staged, authorityKey, nodeId, run });
    if (plan.planId !== planId) throw refusal(`the request names ${planId}, and its plan is ${plan.planId}`);
    const held = heldTopologyPlan({ nodeId, authorityKey, root, run });
    // A plan id starts with its time.
    if (held && held.planId > planId) throw refusal(`${nodeId} holds the newer plan ${held.planId}`);
    fs.rmSync(heldPlanDirectory(nodeId, root), { recursive: true, force: true });
    fs.renameSync(staged, heldPlanDirectory(nodeId, root));
    return { planId, digest };
  } finally {
    fs.rmSync(staged, { recursive: true, force: true });
  }
};

export {
  TOPOLOGY_NAMESPACE,
  createTopologyPlan,
  heldPlanDirectory,
  heldTopologyPlan,
  readTopologyPlan,
  receiveTopologyPlan,
  resolveImage,
  topologyPlanBody,
  topologyPlansOf,
  topologyRoot,
};
