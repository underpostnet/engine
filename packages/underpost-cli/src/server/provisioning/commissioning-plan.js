/**
 * The signed commissioning plan of the authority: one commissioning session of a node of one workflow type. It binds
 * the provisioning spec, the MAAS provisioning controller and the authority, the management network MAAS resolved,
 * the one-time commissioning key of the node and the digest of each artifact of its type ({@link ARTIFACTS_OF_TYPE}).
 * The plan of an `iso-ram` node authorizes the install of the one disk that its storage policy selects, and nothing
 * else. The plan of a `chroot-container` node binds the signed manifest of its NFS root release, the boot service and
 * the NFS target of its spec, and authorizes no disk write. It is canonical JSON, signed in the namespace {@link COMMISSIONING_NAMESPACE}, and holds public keys and
 * digests only: no password, private key or token. The session token stays on the boot medium or in the NFS root of
 * the node, and beside the commissioning key of the authority: {@link bootProofOf} proves the boot with it, and it
 * opens the `console` artifact, the sealed password hashes of the console logins.
 * @module packages/underpost-cli/src/server/provisioning/commissioning-plan.js
 * @namespace CommissioningPlan
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { isIP } from 'node:net';
import { storageRootsFactory } from '@underpostnet/runtime/storage';
import { canonicalJson } from '../runtime/canonical-json.js';
import { sshPublicKeyOf } from '../auth/policy.js';
import { signReleaseFile, verifyReleaseFile } from '../release/private-release-manifest.js';
import { PROVISIONING_SCHEMAS, provisioningSpecDigest, provisioningSpecProblems } from './node-provisioning-spec.js';
import { cidrContains } from './management-address.js';
import { rootfsManifestProblems } from './nfs-root.js';

/** The namespace of commissioning signatures: a policy or release signature never verifies a plan. */
const COMMISSIONING_NAMESPACE = 'underpost-commissioning';

const PLAN_KIND = 'underpost-commissioning-plan';
/** The format of the plan of each workflow type, which follows the format of its spec. */
const PLAN_SCHEMAS = PROVISIONING_SCHEMAS;
const PLAN_ID = /^cp-[0-9]{8}T[0-9]{9}Z-[0-9a-f]{6}$/;
const DIGEST = /^[0-9a-f]{64}$/;

/** The longest time a plan stays valid, and its default. */
const PLAN_MAX_LIFETIME_MS = 7 * 24 * 3600 * 1000;
const PLAN_DEFAULT_LIFETIME_MS = 24 * 3600 * 1000;

/** The artifacts of a plan, by name, and their file in the plan directory. */
const PLAN_ARTIFACTS = Object.freeze({
  kickstart: 'ks.cfg',
  library: 'lib.sh',
  system: 'system.sh',
  commission: 'commission.sh',
  console: 'console',
  rootfs: 'rootfs.json',
});

/**
 * The artifacts of a plan of each workflow type. `rootfs` is the signed manifest of the NFS root release, which binds
 * the scripts of the release.
 */
const ARTIFACTS_OF_TYPE = Object.freeze({
  'iso-ram': Object.freeze(['kickstart', 'library', 'system', 'commission', 'console']),
  'chroot-container': Object.freeze(['rootfs']),
});

/** The artifacts of the workflow type of a plan. */
const artifactsOf = (plan) => ARTIFACTS_OF_TYPE[plan?.workflowType] ?? [];

/** The other files of a plan directory. */
const PLAN_FILES = Object.freeze({
  plan: 'plan.json',
  signature: 'plan.json.sig',
  inventory: 'inventory.json',
  record: 'record.json',
  report: 'report.json',
  log: 'run.log',
});

/** The commissioning directory of the state root of this account. */
const commissioningRoot = () => nodePath.join(storageRootsFactory().stateRoot, 'commissioning');

/**
 * The files of one plan under a commissioning root: the plan directory, and beside it the one-time commissioning key
 * and the session token, which the authority holds only.
 * @param {{root: string, nodeId: string, planId: string}} params
 * @returns {{base: string, plan: string, key: string, token: string}}
 * @memberof CommissioningPlan
 */
const commissioningPathsOf = ({ root, nodeId, planId }) => {
  const base = nodePath.join(root, nodeId, planId);
  return {
    base,
    plan: nodePath.join(base, 'plan'),
    key: nodePath.join(base, 'commissioning_ed25519'),
    token: nodePath.join(base, 'boot_token'),
  };
};

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

/** A new plan id: its prefix, its UTC time and 6 random hex digits. */
const planIdOf = (now = new Date(), random = crypto.randomBytes(3), prefix = 'cp') =>
  `${prefix}-${now.toISOString().replace(/[-:]/g, '').replace('.', '')}-${random.toString('hex')}`;

/** The `allowed_signers` line of the authority for the signatures of one namespace. */
const commissioningSignerLine = (publicKey, namespace = COMMISSIONING_NAMESPACE) =>
  `authority namespaces="${namespace}" ${sshPublicKeyOf(publicKey).key}`;

/** The public key and fingerprint of an SSH public key line. */
const keyOf = (line) => {
  const { key, fingerprint } = sshPublicKeyOf(line);
  return { publicKey: key, fingerprint };
};

/**
 * A plan, unsigned.
 * @param {{spec: object, controller: {nodeId: string, address?: string, bootUrl?: string, publicKey?: string},
 *   network: object, authority: string, commissioningKey: string, artifacts: object, lifetimeMs?: number, now?: Date,
 *   random?: Buffer}} params - `controller`: an `iso-ram` controller serves the boot over `bootUrl` and reaches the
 *   installer with the key of `publicKey`, and the one of an NFS root only observes the machine in MAAS; `network`: the management network the controller read from MAAS;
 *   `authority`: its IPv4 address on the provisioning path; `commissioningKey`: the public key of the one-time key of
 *   the node; `artifacts`: the texts of the {@link ARTIFACTS_OF_TYPE} of the workflow type.
 * @returns {object}
 * @memberof CommissioningPlan
 */
const commissioningPlanOf = ({
  spec,
  controller,
  network,
  authority,
  commissioningKey,
  artifacts,
  lifetimeMs = PLAN_DEFAULT_LIFETIME_MS,
  now = new Date(),
  random,
}) => {
  const specDigest = provisioningSpecDigest(spec);
  const workflowType = spec.workflow.type;
  const install = workflowType === 'iso-ram';
  return {
    kind: PLAN_KIND,
    schemaVersion: PLAN_SCHEMAS[workflowType],
    planId: planIdOf(now, random),
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + lifetimeMs).toISOString(),
    nodeId: spec.identity.nodeId,
    workflowId: spec.workflow.id,
    workflowType,
    specDigest,
    spec,
    approval: install ? { destructive: true, storage: spec.storage, specDigest } : { destructive: false, specDigest },
    controller: install
      ? {
          nodeId: controller.nodeId,
          address: controller.address,
          bootUrl: controller.bootUrl,
          ...keyOf(controller.publicKey),
        }
      : { nodeId: controller.nodeId },
    ...(install ? {} : { rootfs: { releaseId: JSON.parse(artifacts.rootfs).releaseId } }),
    network,
    authority: { address: authority, fingerprint: spec.auth.authority.fingerprint },
    commissioning: keyOf(commissioningKey),
    artifacts: Object.fromEntries(ARTIFACTS_OF_TYPE[workflowType].map((name) => [name, sha256(artifacts[name])])),
  };
};

/**
 * The digest of a signed document: the SHA-256 of its canonical JSON, which is the text of its file.
 * @param {object} document
 * @returns {string}
 * @memberof CommissioningPlan
 */
const commissioningPlanDigest = (document) => sha256(canonicalJson(document));

/**
 * Why a plan is not valid now; an empty list when it is.
 * @param {object} plan
 * @param {{now?: Date, artifacts?: object}} [params] - `artifacts`: the texts to check against the digests of the plan.
 * @returns {string[]}
 * @memberof CommissioningPlan
 */
const commissioningPlanProblems = (plan, { now = new Date(), artifacts } = {}) => {
  const schema = PLAN_SCHEMAS[plan?.workflowType];
  if (plan?.kind !== PLAN_KIND || !schema || plan.schemaVersion !== schema)
    return [`not a ${PLAN_KIND} ${schema ?? Object.values(PLAN_SCHEMAS).join(' or ')}`];
  const problems = [...provisioningSpecProblems(plan.spec)];
  const need = (condition, problem) => condition || problems.push(problem);
  need(PLAN_ID.test(`${plan.planId}`), `plan id '${plan.planId}' is malformed`);
  need(provisioningSpecDigest(plan.spec) === plan.specDigest, 'the spec does not match its digest');
  need(plan.nodeId === plan.spec.identity.nodeId, 'the plan names another node than its spec');
  need(plan.workflowId === plan.spec.workflow.id, 'the plan names another workflow than its spec');
  need(plan.workflowType === plan.spec.workflow.type, 'the plan names another workflow type than its spec');
  const install = plan.workflowType === 'iso-ram';
  const created = Date.parse(plan.createdAt);
  const expires = Date.parse(plan.expiresAt);
  need(Number.isFinite(created) && Number.isFinite(expires) && expires > created, 'the plan has no valid lifetime');
  need(expires - created <= PLAN_MAX_LIFETIME_MS, 'the plan is valid for more than 7 days');
  need(expires > now.getTime(), `the plan expired at ${plan.expiresAt}`);
  if (install)
    need(
      plan.approval?.destructive === true &&
        canonicalJson(plan.approval.storage ?? null) === canonicalJson(plan.spec.storage) &&
        plan.approval.specDigest === plan.specDigest,
      'the plan approves no install under the storage policy of its spec',
    );
  else
    need(
      canonicalJson(plan.approval ?? null) === canonicalJson({ destructive: false, specDigest: plan.specDigest }),
      'the plan of an NFS root approves a disk write',
    );
  need(
    plan.controller?.nodeId === plan.spec.controller.nodeId,
    `the plan names controller ${plan.controller?.nodeId}, not ${plan.spec.controller.nodeId} of its spec`,
  );
  const { network = {} } = plan;
  const { macAddress, address } = plan.spec.network;
  need(
    network.address === address && network.macAddress === macAddress,
    'the plan names another management network than its spec',
  );
  need(cidrContains(network.subnet?.cidr, address), 'the management subnet of the plan does not hold its address');
  need(
    network.reservation?.ip === address && network.reservation?.macAddress === macAddress,
    'the plan holds no MAAS reservation of its management address',
  );
  if (install) {
    need(isIP(`${plan.controller?.address}`) === 4, 'the plan names no IPv4 controller');
    need(
      `${plan.controller?.bootUrl}` ===
        `http://${plan.controller?.address}:${/:([0-9]{1,5})\//.exec(`${plan.controller?.bootUrl}`)?.[1]}/${plan.nodeId}`,
      'the plan names no http://<controller>:<port>/<node> boot URL of its controller',
    );
  } else
    need(
      canonicalJson(Object.keys(plan.controller ?? {})) === canonicalJson(['nodeId']),
      'the plan of an NFS root gives its controller more than its node id',
    );
  need(isIP(`${plan.authority?.address}`) === 4, 'the plan names no IPv4 authority address');
  need(plan.authority?.fingerprint === plan.spec.auth.authority.fingerprint, 'the plan names another authority');
  const fingerprints = [];
  for (const name of install ? ['controller', 'commissioning'] : ['commissioning'])
    try {
      need(
        keyOf(plan[name]?.publicKey).fingerprint === plan[name].fingerprint,
        `the ${name} key has another fingerprint`,
      );
      fingerprints.push(plan[name].fingerprint);
    } catch {
      problems.push(`the plan names no ${name} key`);
    }
  need(
    new Set([...fingerprints, plan.spec.auth.authority.fingerprint]).size === fingerprints.length + 1,
    `the authority and ${install ? 'controller and ' : ''}commissioning keys are not ${fingerprints.length + 1} keys`,
  );
  need(
    canonicalJson(Object.keys(plan.artifacts ?? {}).sort()) === canonicalJson([...artifactsOf(plan)].sort()),
    `the plan binds other artifacts than a ${plan.workflowType} plan`,
  );
  for (const name of artifactsOf(plan)) {
    const bound = plan.artifacts?.[name];
    need(DIGEST.test(`${bound}`), `the plan binds no ${PLAN_ARTIFACTS[name]}`);
    if (artifacts) need(sha256(artifacts[name] ?? '') === bound, `${PLAN_ARTIFACTS[name]} is not the file of the plan`);
  }
  if (!install && artifacts?.rootfs) {
    let manifest = null;
    try {
      manifest = JSON.parse(artifacts.rootfs);
    } catch {
      problems.push(`${PLAN_ARTIFACTS.rootfs} is no JSON`);
    }
    if (manifest) {
      problems.push(...rootfsManifestProblems(manifest, plan.spec).map((problem) => `rootfs: ${problem}`));
      need(manifest.releaseId === plan.rootfs?.releaseId, 'the plan names another release than its manifest');
    }
  }
  return problems;
};

/**
 * Writes a document as canonical JSON and signs it with the authority key in a namespace, the commissioning one by
 * default. The file must not exist.
 * @param {{file: string, document: object, key: string, namespace?: string, run?: Function}} params
 * @returns {string} The signature file.
 * @memberof CommissioningPlan
 */
const writeSignedDocument = ({ file, document, key, namespace = COMMISSIONING_NAMESPACE, run }) => {
  fs.writeFileSync(file, canonicalJson(document), { flag: 'wx', mode: 0o644 });
  return signReleaseFile({ file, key, namespace, ...(run ? { run } : {}) });
};

/**
 * Reads a document that the authority signed in a namespace, the commissioning one by default: its signature and its
 * canonical text.
 * @param {{file: string, authorityKey: string, namespace?: string, run?: Function}} params
 * @returns {object}
 * @memberof CommissioningPlan
 */
const readSignedDocument = ({ file, authorityKey, namespace = COMMISSIONING_NAMESPACE, run }) => {
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-plan-'));
  try {
    const allowedSigners = nodePath.join(scratch, 'allowed_signers');
    fs.writeFileSync(allowedSigners, `${commissioningSignerLine(authorityKey, namespace)}\n`, { mode: 0o600 });
    verifyReleaseFile({ file, allowedSigners, namespace, ...(run ? { run } : {}) });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  const text = fs.readFileSync(file, 'utf8');
  const document = JSON.parse(text);
  if (canonicalJson(document) !== text)
    throw new Error(`[commissioning] ${nodePath.basename(file)} is not canonical JSON`);
  return document;
};

/**
 * Writes and signs a plan directory with the authority key. The directory must not exist.
 * @param {{directory: string, plan: object, artifacts: object, key: string, run?: Function}} params - `key`: the
 *   master key, or its public key when the agent holds it.
 * @returns {{directory: string, digest: string}}
 * @memberof CommissioningPlan
 */
const writeCommissioningPlan = ({ directory, plan, artifacts, key, run }) => {
  const problems = commissioningPlanProblems(plan, { artifacts });
  if (problems.length) throw new Error(`[commissioning] the plan is invalid: ${problems.join('; ')}`);
  fs.mkdirSync(nodePath.dirname(directory), { recursive: true, mode: 0o700 });
  fs.mkdirSync(directory, { mode: 0o700 });
  const file = nodePath.join(directory, PLAN_FILES.plan);
  fs.writeFileSync(file, canonicalJson(plan), { flag: 'wx', mode: 0o644 });
  for (const name of artifactsOf(plan))
    fs.writeFileSync(nodePath.join(directory, PLAN_ARTIFACTS[name]), artifacts[name], {
      flag: 'wx',
      mode: name === 'console' ? 0o600 : 0o644,
    });
  signReleaseFile({ file, key, namespace: COMMISSIONING_NAMESPACE, ...(run ? { run } : {}) });
  return { directory, digest: commissioningPlanDigest(plan) };
};

/**
 * Reads a plan directory: the signature of the authority key, the canonical text and the digest of each artifact.
 * A plan that fails one check is refused.
 * @param {{directory: string, authorityKey: string, now?: Date, run?: Function}} params - `authorityKey`: the
 *   public key of the trust anchor or the verified policy.
 * @returns {{plan: object, digest: string, artifacts: object}}
 * @memberof CommissioningPlan
 */
const readCommissioningPlan = ({ directory, authorityKey, now = new Date(), run }) => {
  const plan = readSignedDocument({ file: nodePath.join(directory, PLAN_FILES.plan), authorityKey, run });
  const artifacts = Object.fromEntries(
    artifactsOf(plan).map((name) => {
      const file = nodePath.join(directory, PLAN_ARTIFACTS[name]);
      return [name, fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''];
    }),
  );
  const problems = commissioningPlanProblems(plan, { now, artifacts });
  if (problems.length) throw new Error(`[commissioning] the plan is not valid: ${problems.join('; ')}`);
  return { plan, digest: commissioningPlanDigest(plan), artifacts };
};

/**
 * The proof of the boot of a plan: the HMAC-SHA256, keyed by the session token, of the plan digest, the host key
 * of the ephemeral environment and the host keys of the node. The library of an `iso-ram` plan computes it from the
 * token the medium gave the kernel; an NFS root computes it from the token in its root, with no ephemeral key.
 * @param {{token: string, planDigest: string, ephemeralHostKey: string, hostKeys: string[]}} params - `token`: 64
 *   hex digits; `ephemeralHostKey`: empty for an NFS root.
 * @returns {string}
 * @memberof CommissioningPlan
 */
const bootProofOf = ({ token, planDigest, ephemeralHostKey, hostKeys }) =>
  crypto
    .createHmac('sha256', Buffer.from(token, 'hex'))
    .update(['underpost-commissioning-proof', planDigest, ephemeralHostKey, ...[...hostKeys].sort()].join('\n'))
    .digest('hex');

export {
  ARTIFACTS_OF_TYPE,
  COMMISSIONING_NAMESPACE,
  PLAN_ARTIFACTS,
  PLAN_DEFAULT_LIFETIME_MS,
  PLAN_FILES,
  PLAN_MAX_LIFETIME_MS,
  bootProofOf,
  commissioningPathsOf,
  commissioningPlanDigest,
  commissioningPlanOf,
  commissioningPlanProblems,
  commissioningRoot,
  commissioningSignerLine,
  planIdOf,
  readCommissioningPlan,
  readSignedDocument,
  writeCommissioningPlan,
  writeSignedDocument,
};
