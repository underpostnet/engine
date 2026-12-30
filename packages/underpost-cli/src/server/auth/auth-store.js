/**
 * The host files of the auth domain: the system trust anchor that verifies the policy, the applied state that refuses
 * a rollback, the user sessions of `auth login`, the local key links and the decision journal. A system file belongs
 * to root and no other user can write it; a user file belongs to the effective account with an owner-only mode. A
 * file that breaks its rule is refused. Every write is atomic. Private keys stay where their owner keeps them: a link
 * holds a path and a fingerprint.
 * @module packages/underpost-cli/src/server/auth/auth-store.js
 * @namespace AuthStore
 */

import crypto from 'node:crypto';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import { runCommandSync } from '../runtime/process.js';
import { signReleaseFile, verifyReleaseFile } from '../release/private-release-manifest.js';
import { authPaths, signedPolicyFiles, systemOwner } from './auth-paths.js';
import { REQUEST_NAMESPACE, REQUEST_TTL_MS, CLOCK_SKEW_MS, assertionText } from './request-assertion.js';
import {
  POLICY_NAMESPACE,
  SESSION_NAMESPACE,
  activeCredentialOf,
  authorityFingerprint,
  credentialById,
  policyDigest,
  policyProblems,
  releaseSignersOf,
  revokedOf,
  signatureKeyOf,
  sshPublicKeyOf,
} from './policy.js';

const refusal = (message) => Object.assign(new Error(`[auth] ${message}`), { expected: true });

/** The principal name of the authority key in the trust anchor. */
const AUTHORITY_PRINCIPAL = 'authority';

/**
 * Refuses a system file of the auth domain that is a link, that another user than root owns or can write, or whose
 * directory another user can write.
 * @param {string} path
 * @memberof AuthStore
 */
const assertSystemFile = (path) => {
  const owner = systemOwner();
  const file = fs.lstatSync(path);
  if (file.isSymbolicLink()) throw refusal(`${path} is a link`);
  if (file.uid !== owner) throw refusal(`${path} belongs to uid ${file.uid}, not ${owner}`);
  if (file.mode & 0o022) throw refusal(`${path} has mode ${(file.mode & 0o777).toString(8)}: no other user writes it`);
  for (let directory = nodePath.dirname(path); ; directory = nodePath.dirname(directory)) {
    const stat = fs.statSync(directory);
    if ((stat.uid !== owner && stat.uid !== 0) || (stat.mode & 0o022 && !(stat.mode & 0o1000)))
      throw refusal(`${directory} is writable by another user`);
    if (directory === nodePath.dirname(directory)) break;
  }
};

/**
 * Refuses a user file that is a link, belongs to another user or that another user can read or write.
 * @param {string} path
 * @memberof AuthStore
 */
const assertOwnerOnly = (path) => {
  const { uid } = os.userInfo();
  const file = fs.lstatSync(path);
  if (file.isSymbolicLink()) throw refusal(`${path} is a link`);
  if (file.uid !== uid) throw refusal(`${path} belongs to uid ${file.uid}, not ${uid}`);
  if (file.mode & 0o077) throw refusal(`${path} has mode ${(file.mode & 0o777).toString(8)}: use 600`);
};

/** Writes a file through a temporary file, an fsync and a rename: after a crash it holds the old or the new content. */
const writeAtomic = (path, content, mode) => {
  const staged = `${path}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const file = fs.openSync(staged, 'wx', mode);
  try {
    fs.writeFileSync(file, content);
    fs.fsyncSync(file);
  } finally {
    fs.closeSync(file);
  }
  fs.renameSync(staged, path);
};

/** Writes a user file of the auth domain: mode 600 in mode 700 directories of the effective account. */
const writeUserFile = (path, content) => {
  fs.mkdirSync(nodePath.dirname(path), { recursive: true, mode: 0o700 });
  writeAtomic(path, content, 0o600);
};

const readOwnedJson = (path) => {
  if (!fs.existsSync(path)) return null;
  assertOwnerOnly(path);
  return fs.readJsonSync(path);
};

/**
 * Writes a system file of the auth domain: root only, mode 644 (or `mode`) in mode 755 directories; `<file>.prev`
 * keeps the prior one.
 */
const writeSystemFile = (path, content, mode = 0o644) => {
  if (process.getuid() !== 0 && process.getuid() !== systemOwner())
    throw refusal(`${path} is a system file: run as root`);
  fs.mkdirSync(nodePath.dirname(path), { recursive: true, mode: 0o755 });
  if (fs.existsSync(path)) fs.copyFileSync(path, `${path}.prev`);
  writeAtomic(path, content, mode);
};

/** A root-only directory of the auth domain: mode 700, refused when another user owns or can reach it. */
const systemDirectory = (path) => {
  fs.mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== systemOwner() || stat.mode & 0o077)
    throw refusal(`${path} is not a root-only directory`);
  return path;
};

/** Runs a change of the system state under an exclusive lock: a second reconcile waits for no one and is refused. */
const withSystemLock = (paths, change) => {
  const lock = `${paths.applied}.lock`;
  fs.mkdirSync(nodePath.dirname(lock), { recursive: true, mode: 0o755 });
  let held;
  try {
    held = fs.openSync(lock, 'wx', 0o600);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (Date.now() - fs.statSync(lock).mtimeMs < 10 * 60 * 1000)
      throw refusal(`${lock} is held: another reconcile runs on this host`);
    fs.removeSync(lock);
    held = fs.openSync(lock, 'wx', 0o600);
  }
  try {
    return change();
  } finally {
    fs.closeSync(held);
    fs.removeSync(lock);
  }
};

/**
 * Reads the policy file of a checkout, unverified, or null when it is absent.
 * @param {string} path
 * @returns {object|null}
 * @memberof AuthStore
 */
const readPolicyFile = (path) => (fs.existsSync(path) ? fs.readJsonSync(path) : null);

/**
 * Writes the signed policy file of a checkout. It signs a staged copy with `key`, then calls `accept` with the staged
 * path. Only when both succeed does it replace the policy file and its signature; a failure leaves both as they were.
 * Under root both files take the owner of their directory, so the checkout stays its owner's.
 * @param {{path: string, policy: object, key: string, accept?: (staged: string) => void, run?: Function}} params
 * @memberof AuthStore
 */
const writeSignedPolicy = ({ path, policy, key, accept = () => {}, run = runCommandSync }) => {
  const directory = nodePath.dirname(path);
  fs.mkdirpSync(directory);
  const staged = `${path}.${process.pid}.tmp`;
  try {
    fs.removeSync(`${staged}.sig`);
    fs.writeFileSync(staged, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o644 });
    signReleaseFile({ file: staged, key, namespace: POLICY_NAMESPACE, run });
    accept(staged);
    if (process.getuid() === 0) {
      const { uid, gid } = fs.statSync(directory);
      fs.chownSync(staged, uid, gid);
      fs.chownSync(`${staged}.sig`, uid, gid);
    }
    fs.renameSync(`${staged}.sig`, `${path}.sig`);
    fs.renameSync(staged, path);
  } finally {
    fs.removeSync(staged);
    fs.removeSync(`${staged}.sig`);
  }
};

/**
 * The fingerprint of a key file: a public key, or a private key in the OpenSSH format.
 * @param {string} path
 * @param {Function} [run]
 * @returns {string}
 * @memberof AuthStore
 */
const keyFileFingerprint = (path, run = runCommandSync) => {
  if (!fs.existsSync(path)) throw refusal(`no key at ${path}`);
  const { stdout } = run('ssh-keygen', ['-l', '-E', 'sha256', '-f', path], { disableLog: true, input: '' });
  const fingerprint = /SHA256:[A-Za-z0-9+/]+/.exec(`${stdout}`)?.[0];
  if (!fingerprint) throw refusal(`${path} holds no SSH key`);
  return fingerprint;
};

/** The public key text of a key path: a `.pub` file, or the `.pub` beside a private key. */
const publicKeyText = (path) => {
  const file = path.endsWith('.pub') ? path : `${path}.pub`;
  if (!fs.existsSync(file)) throw refusal(`no public key at ${file}`);
  return fs.readFileSync(file, 'utf8');
};

/**
 * The keys of the trust anchor of this host.
 * @param {ReturnType<typeof authPaths>} paths
 * @returns {Array<{fingerprint: string, key: string}>}
 * @memberof AuthStore
 */
const readTrustAnchor = (paths) => {
  if (!fs.existsSync(paths.trustAnchor)) return [];
  assertSystemFile(paths.trustAnchor);
  return fs
    .readFileSync(paths.trustAnchor, 'utf8')
    .split('\n')
    .filter((line) => line.trim() && !line.startsWith('#'))
    .map((line) => {
      const parsed = sshPublicKeyOf(line.trim().split(/\s+/).slice(2).join(' '));
      return { fingerprint: parsed.fingerprint, key: parsed.key };
    });
};

const writeTrustAnchor = (paths, entries) =>
  writeSystemFile(
    paths.trustAnchor,
    entries
      .map(({ key }) => `${AUTHORITY_PRINCIPAL} namespaces="${POLICY_NAMESPACE}" ${key}\n`)
      .sort()
      .join(''),
  );

/**
 * Adds an authority key to the trust anchor of this host. The fingerprint, read out of band, must match the key.
 * @param {{paths: object, publicKey: string, fingerprint: string, dryRun?: boolean}} params
 * @returns {{changed: boolean, anchor: string[]}}
 * @memberof AuthStore
 */
const installTrustAnchor = ({ paths, publicKey, fingerprint, dryRun = false }) => {
  const parsed = sshPublicKeyOf(publicKey);
  if (parsed.fingerprint !== fingerprint)
    throw refusal(`the key is ${parsed.fingerprint}, not the confirmed fingerprint ${fingerprint}`);
  const entries = readTrustAnchor(paths);
  const held = entries.some((entry) => entry.fingerprint === parsed.fingerprint);
  const next = held ? entries : [...entries, parsed];
  if (!held && !dryRun) writeTrustAnchor(paths, next);
  return { changed: !held, anchor: next.map((entry) => entry.fingerprint) };
};

/**
 * Removes an authority key from the trust anchor of this host. The last key stays.
 * @param {{paths: object, fingerprint: string, dryRun?: boolean}} params
 * @returns {{changed: boolean, anchor: string[]}}
 * @memberof AuthStore
 */
const removeTrustAnchor = ({ paths, fingerprint, dryRun = false }) => {
  const entries = readTrustAnchor(paths);
  const next = entries.filter((entry) => entry.fingerprint !== fingerprint);
  if (next.length === entries.length) throw refusal(`the trust anchor holds no ${fingerprint}`);
  if (!next.length) throw refusal('the last key of the trust anchor stays: stage its successor first');
  if (!dryRun) writeTrustAnchor(paths, next);
  return { changed: true, anchor: next.map((entry) => entry.fingerprint) };
};

const readApplied = (paths) => {
  if (!fs.existsSync(paths.applied)) return null;
  assertSystemFile(paths.applied);
  return fs.readJsonSync(paths.applied);
};

/**
 * The policy of this host, verified: `absent` (no trust anchor), `invalid` (a trust anchor exists, but the policy does
 * not verify or breaks a rule) or `verified`. Only `verified` authorizes. The authority key of the policy signs it and
 * the trust anchor holds that key; the policy is not older than the one this host applied.
 * @param {{engineRoot?: string, paths?: object, run?: Function}} [params]
 * @returns {{state: 'absent'|'invalid'|'verified', policy: object|null, digest: string, signer: string,
 *   problems: string[], applied: object|null, current: boolean, paths: object}}
 * @memberof AuthStore
 */
const readAuthPolicy = ({ engineRoot, paths = authPaths({ engineRoot }), run } = {}) => {
  const result = (state, fields = {}) => ({
    state,
    policy: null,
    digest: '',
    signer: '',
    problems: [],
    applied: null,
    current: false,
    paths,
    ...fields,
  });
  try {
    const anchor = readTrustAnchor(paths);
    const applied = readApplied(paths);
    if (!anchor.length)
      return applied
        ? result('invalid', { applied, problems: ['this host applied a policy, but its trust anchor is gone'] })
        : result('absent', {
            problems: [`no trust anchor at ${paths.trustAnchor}: every protected operation is denied`],
          });
    const [policyFile, signatureFile] = signedPolicyFiles(paths);
    const missing = [
      ...(fs.existsSync(policyFile) ? [] : [`no policy at ${policyFile}`]),
      ...(fs.existsSync(signatureFile) ? [] : [`no policy signature at ${signatureFile}`]),
    ];
    if (missing.length) return result('invalid', { applied, problems: missing });
    const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-anchor-'));
    try {
      const signers = nodePath.join(scratch, 'allowed_signers');
      fs.copyFileSync(paths.trustAnchor, signers);
      verifyReleaseFile({ file: policyFile, allowedSigners: signers, namespace: POLICY_NAMESPACE, run });
    } finally {
      fs.removeSync(scratch);
    }
    const signer = signatureKeyOf(fs.readFileSync(signatureFile, 'utf8')).fingerprint;
    const policy = readPolicyFile(policyFile);
    const problems = policyProblems(policy, { previous: applied ?? undefined });
    if (!problems.length && signer !== authorityFingerprint(policy))
      problems.push(`the policy is signed by ${signer}, not by its authority key ${authorityFingerprint(policy)}`);
    if (problems.length) return result('invalid', { applied, signer, problems });
    const digest = policyDigest(policy);
    return result('verified', { policy, digest, signer, applied, current: applied?.digest === digest });
  } catch (error) {
    return result('invalid', { problems: [error.message] });
  }
};

/**
 * Why a policy that is not verified authorizes nothing: its state and its problems.
 * @param {{state: string, problems?: string[]}} verified - A result of {@link readAuthPolicy}.
 * @param {string} [holder='host'] - What reads the policy: `host` or `pod`.
 * @returns {string}
 * @memberof AuthStore
 */
const policyStateReason = ({ state, problems = [] }, holder = 'host') =>
  `the policy of this ${holder} is ${state}${problems.length ? `: ${problems.join('; ')}` : ''}`;

/**
 * Records a verified policy as applied on this host (root only), under the system lock, and converges the trust
 * anchor with it: a staged successor key joins it, a retired authority key leaves it. Each run renews `checkedAt`.
 * `confirmedAt`, the freshness the decisions read, stays while the digest stays; the authority renews it with
 * `confirm` (on its own host) and a fleet-sync request renews it with {@link confirmPolicyState}.
 * @param {{verified: object, dryRun?: boolean, confirm?: boolean, now?: Date}} params
 * @returns {{revision: number, digest: string, changed: boolean, checkedAt?: string, confirmedAt?: string|null,
 *   anchor: {added: string[], removed: string[]}}}
 * @memberof AuthStore
 */
const applyPolicyState = ({ verified, dryRun = false, confirm = false, now = new Date() }) => {
  if (verified.state !== 'verified') throw refusal(policyStateReason(verified));
  const { policy, digest, paths, applied } = verified;
  const anchor = readTrustAnchor(paths);
  const successor = policy.authority.successor ? sshPublicKeyOf(policy.authority.successor.publicKey) : null;
  const retired = new Set((policy.authority.retired ?? []).map(({ fingerprint }) => fingerprint));
  const added =
    successor && !anchor.some(({ fingerprint }) => fingerprint === successor.fingerprint) ? [successor] : [];
  const removed = anchor.filter(({ fingerprint }) => retired.has(fingerprint));
  const report = {
    revision: policy.revision,
    digest,
    changed: applied?.digest !== digest || Boolean(added.length || removed.length),
    anchor: {
      added: added.map(({ fingerprint }) => fingerprint),
      removed: removed.map(({ fingerprint }) => fingerprint),
    },
  };
  if (dryRun) return report;
  return withSystemLock(paths, () => {
    if (added.length || removed.length)
      writeTrustAnchor(paths, [...anchor.filter(({ fingerprint }) => !retired.has(fingerprint)), ...added]);
    const revoked = [...(applied?.revoked ?? []), ...revokedOf(policy)].filter(
      (entry, index, all) => all.findIndex(({ fingerprint }) => fingerprint === entry.fingerprint) === index,
    );
    const checkedAt = now.toISOString();
    const confirmedAt = confirm ? checkedAt : applied?.digest === digest ? (applied.confirmedAt ?? null) : null;
    const state = {
      revision: policy.revision,
      digest,
      signer: verified.signer,
      appliedAt: applied?.digest === digest ? applied.appliedAt : checkedAt,
      checkedAt,
      confirmedAt,
      revoked,
    };
    writeSystemFile(paths.applied, `${JSON.stringify(state, null, 2)}\n`);
    return { ...report, checkedAt, confirmedAt };
  });
};

/**
 * Renews the confirmation of the applied policy (root only): the authority holds the policy this host applied.
 * @param {{verified: object, policy: {revision: number, digest: string}, now?: Date}} params - `policy`: the policy
 *   the authority holds, from a signed fleet-sync request.
 * @returns {{revision: number, digest: string, confirmedAt: string}}
 * @memberof AuthStore
 */
const confirmPolicyState = ({ verified, policy, now = new Date() }) => {
  if (verified.state !== 'verified') throw refusal(policyStateReason(verified));
  if (!verified.current) throw refusal(`policy revision ${verified.policy.revision} is not applied: reconcile first`);
  if (policy.digest !== verified.digest)
    throw refusal(
      `the authority holds policy revision ${policy.revision}; this host applied ${verified.policy.revision}`,
    );
  return withSystemLock(verified.paths, () => {
    const confirmedAt = now.toISOString();
    writeSystemFile(verified.paths.applied, `${JSON.stringify({ ...verified.applied, confirmedAt }, null, 2)}\n`);
    return { revision: verified.policy.revision, digest: verified.digest, confirmedAt };
  });
};

/**
 * Records a request id once (root only): a second record of the same id is a replay and is refused. Records older
 * than the life of a request are dropped.
 * @param {{paths: object, requestId: string, now?: Date}} params
 * @memberof AuthStore
 */
const recordRequest = ({ paths, requestId, now = new Date() }) => {
  const directory = systemDirectory(paths.requests);
  const horizon = now.getTime() - REQUEST_TTL_MS - CLOCK_SKEW_MS;
  for (const name of fs.readdirSync(directory)) {
    const file = nodePath.join(directory, name);
    if (fs.statSync(file).mtimeMs < horizon) fs.removeSync(file);
  }
  try {
    fs.closeSync(fs.openSync(nodePath.join(directory, requestId), 'wx', 0o600));
  } catch (error) {
    if (error.code === 'EEXIST') throw refusal(`request ${requestId} was received already: a request runs once`);
    throw error;
  }
};

/**
 * Verifies the signature of a request assertion against the login key of its binding.
 * @param {{assertion: object, signature: string, publicKey: string, run?: Function}} params
 * @memberof AuthStore
 */
const verifyRequestSignature = ({ assertion, signature, publicKey, run = runCommandSync }) => {
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-request-'));
  try {
    const file = nodePath.join(scratch, 'request.json');
    fs.writeFileSync(file, assertionText(assertion));
    fs.writeFileSync(`${file}.sig`, `${signature ?? ''}`);
    const signers = nodePath.join(scratch, 'allowed_signers');
    fs.writeFileSync(signers, `request namespaces="${REQUEST_NAMESPACE}" ${sshPublicKeyOf(publicKey).key}\n`);
    verifyReleaseFile({ file, allowedSigners: signers, namespace: REQUEST_NAMESPACE, run });
  } catch (error) {
    throw refusal(`the request signature does not verify: ${error.message}`);
  } finally {
    fs.removeSync(scratch);
  }
};

/**
 * How long the CLI processes of one request act under its delegation: a release operation it starts ends within it.
 * @constant {number}
 * @memberof AuthStore
 */
const DELEGATION_TTL_MS = 2 * 3600 * 1000;

const delegationPath = (paths, requestId) => {
  if (!/^[0-9a-f-]{36}$/.test(`${requestId}`)) throw refusal(`request ${requestId} is no request id`);
  return nodePath.join(paths.delegations, `${requestId}.json`);
};

/**
 * Writes the delegation of one verified request (root only): the CLI processes the executor starts for it act as the
 * binding of the request, inside its scope, until it ends.
 * @param {{paths: object, delegation: object}} params
 * @returns {() => void} Removes the delegation.
 * @memberof AuthStore
 */
const writeDelegation = ({ paths, delegation }) => {
  systemDirectory(paths.delegations);
  const file = delegationPath(paths, delegation.requestId);
  writeAtomic(file, `${JSON.stringify(delegation, null, 2)}\n`, 0o600);
  return () => fs.removeSync(file);
};

/**
 * Removes the delegation of a request; an absent one is no error.
 * @param {{paths: object, requestId: string}} params
 * @memberof AuthStore
 */
const removeDelegation = ({ paths, requestId }) => fs.removeSync(delegationPath(paths, requestId));

/**
 * The delegation of a request, or null when it is absent. A delegation file that another user owns or can read is
 * refused.
 * @param {{paths: object, requestId: string}} params
 * @returns {object|null}
 * @memberof AuthStore
 */
const readDelegation = ({ paths, requestId }) => {
  const file = delegationPath(paths, requestId);
  if (!fs.existsSync(file)) return null;
  const stat = fs.lstatSync(file);
  const directory = fs.lstatSync(paths.delegations);
  if (stat.isSymbolicLink() || stat.uid !== systemOwner() || stat.mode & 0o077 || directory.mode & 0o077)
    throw refusal(`${file} is not a root-only file`);
  return fs.readJsonSync(file);
};

/**
 * The authority key link of this host: the path of the master key that signs the policy (root only).
 * @param {object} paths
 * @returns {{keyPath: string, fingerprint: string}|null}
 * @memberof AuthStore
 */
const readMasterLink = (paths) => {
  if (!fs.existsSync(paths.master)) return null;
  assertSystemFile(paths.master);
  return fs.readJsonSync(paths.master);
};

const writeMasterLink = (paths, link) => writeSystemFile(paths.master, `${JSON.stringify(link, null, 2)}\n`);

/**
 * Writes the `allowed_signers` of release signatures from a verified policy and returns its path.
 * @param {object} verified
 * @returns {string}
 * @memberof AuthStore
 */
const releaseSignersFile = (verified) => {
  if (verified.state !== 'verified') throw refusal(`release signatures do not verify: ${policyStateReason(verified)}`);
  writeUserFile(verified.paths.releaseSigners, releaseSignersOf(verified.policy));
  return verified.paths.releaseSigners;
};

/**
 * The local key links of this user: credential id to `{provider, path, fingerprint}`.
 * @param {object} paths
 * @returns {Object<string, {provider: 'ssh-agent'|'file', path: string, fingerprint: string}>}
 * @memberof AuthStore
 */
const readLocalCredentials = (paths) => readOwnedJson(paths.credentials)?.credentials ?? {};

/**
 * Links a credential of the policy to a local key: a `.pub` file signs through the SSH agent, another path is the
 * private key file. The key must have the fingerprint of the credential.
 * @param {{paths: object, credential: object, key: string, dryRun?: boolean, run?: Function}} params
 * @returns {{credentialId: string, provider: string, path: string, fingerprint: string}}
 * @memberof AuthStore
 */
const linkLocalCredential = ({ paths, credential, key, dryRun = false, run = runCommandSync }) => {
  const path = nodePath.resolve(key);
  const fingerprint = keyFileFingerprint(path, run);
  if (fingerprint !== credential.fingerprint)
    throw refusal(`${path} is ${fingerprint}; credential ${credential.id} is ${credential.fingerprint}`);
  const entry = { provider: path.endsWith('.pub') ? 'ssh-agent' : 'file', path, fingerprint };
  if (!dryRun)
    writeUserFile(
      paths.credentials,
      `${JSON.stringify({ schemaVersion: 1, credentials: { ...readLocalCredentials(paths), [credential.id]: entry } }, null, 2)}\n`,
    );
  return { credentialId: credential.id, ...entry };
};

/** Whether the SSH agent of this process holds a key. */
const agentHolds = (fingerprint, run) =>
  `${run('ssh-add', ['-l', '-E', 'sha256'], { disableLog: true, silentOnError: true, input: '' }).stdout}`
    .split('\n')
    .some((line) => line.split(/\s+/)[1] === fingerprint);

/**
 * The active credentials of a purpose that this user linked to a key that still holds them.
 * @param {{paths: object, policy: object, purpose: string, run?: Function}} params
 * @returns {Array<{credential: object, provider: string, path: string}>}
 * @memberof AuthStore
 */
const linkedCredentials = ({ paths, policy, purpose, run = runCommandSync }) =>
  Object.entries(readLocalCredentials(paths)).flatMap(([id, entry]) => {
    const credential = credentialById(policy, id);
    if (credential?.purpose !== purpose || !activeCredentialOf(policy, credential.fingerprint)) return [];
    if (entry.fingerprint !== credential.fingerprint) return [];
    try {
      if (keyFileFingerprint(entry.path, run) !== credential.fingerprint) return [];
    } catch {
      return [];
    }
    return [{ credential, provider: entry.provider, path: entry.path }];
  });

/**
 * The local key that signs for a purpose: the linked credential given, else the one linked credential of that
 * purpose. An agent link needs the key in the SSH agent.
 * @param {{paths: object, policy: object, purpose: string, credentialId?: string, run?: Function}} params
 * @returns {{key: string, credential: object}}
 * @memberof AuthStore
 */
const localSigningKey = ({ paths, policy, purpose, credentialId = '', run = runCommandSync }) => {
  const linked = linkedCredentials({ paths, policy, purpose, run }).filter(
    ({ credential }) => !credentialId || credential.id === credentialId,
  );
  if (linked.length !== 1)
    throw refusal(
      linked.length
        ? `several ${purpose} credentials are linked (${linked.map(({ credential }) => credential.id).join(', ')}): ` +
            'give --credential <id>'
        : `no ${credentialId || purpose} credential is linked on this host: run auth link <credential> --key <file>`,
    );
  const [{ credential, provider, path }] = linked;
  if (provider === 'ssh-agent' && !agentHolds(credential.fingerprint, run))
    throw refusal(`the SSH agent does not hold ${credential.id} (${credential.fingerprint})`);
  return { key: path, credential };
};

const PROFILE = /^[a-z0-9][a-z0-9_.-]{0,62}$/;

const profilePath = (paths, profile) => {
  if (!PROFILE.test(`${profile}`)) throw refusal(`profile ${profile} is no name`);
  return nodePath.join(paths.profiles, `${profile}.json`);
};

/**
 * Signs a session with the login key of its binding. The signature proves possession of that key; the key may sign
 * here for a session that a node reads, so the private key never leaves this host.
 * @param {{session: object, key: string, run?: Function}} params
 * @returns {{text: string, signature: string}}
 * @memberof AuthStore
 */
const signSession = ({ session, key, run = runCommandSync }) => {
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-session-'));
  try {
    const file = nodePath.join(scratch, 'session.json');
    const text = `${JSON.stringify(session, null, 2)}\n`;
    fs.writeFileSync(file, text, { mode: 0o600 });
    signReleaseFile({ file, key, namespace: SESSION_NAMESPACE, run });
    return { text, signature: fs.readFileSync(`${file}.sig`, 'utf8') };
  } finally {
    fs.removeSync(scratch);
  }
};

/**
 * Writes a session and its signature by the login key of the binding, and selects its profile.
 * @param {{paths: object, session: object, key: string, run?: Function}} params
 * @memberof AuthStore
 */
const writeSession = ({ paths, session, key, run = runCommandSync }) => {
  const file = profilePath(paths, session.profile);
  const { text, signature } = signSession({ session, key, run });
  writeUserFile(`${file}.sig`, signature);
  writeUserFile(file, text);
  writeUserFile(paths.current, `${session.profile}\n`);
};

/**
 * Reads a session and verifies its signature against one public key.
 * @param {{paths: object, profile: string, publicKey: string, run?: Function}} params
 * @returns {object} The session.
 * @throws {Error} When the session is absent, not owner-only or its signature does not verify.
 * @memberof AuthStore
 */
const readSession = ({ paths, profile, publicKey, run = runCommandSync }) => {
  const file = profilePath(paths, profile);
  if (!fs.existsSync(file)) throw refusal(`no session for profile ${profile}`);
  assertOwnerOnly(file);
  assertOwnerOnly(`${file}.sig`);
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-session-'));
  try {
    const signers = nodePath.join(scratch, 'allowed_signers');
    fs.writeFileSync(signers, `session namespaces="${SESSION_NAMESPACE}" ${sshPublicKeyOf(publicKey).key}\n`);
    verifyReleaseFile({ file, allowedSigners: signers, namespace: SESSION_NAMESPACE, run });
  } finally {
    fs.removeSync(scratch);
  }
  return fs.readJsonSync(file);
};

/** The selected profile of this user, or `default`. */
const currentProfile = (paths) => {
  if (!fs.existsSync(paths.current)) return 'default';
  assertOwnerOnly(paths.current);
  return fs.readFileSync(paths.current, 'utf8').trim() || 'default';
};

const selectProfile = (paths, profile) => {
  if (!fs.existsSync(profilePath(paths, profile))) throw refusal(`no profile ${profile}: run auth login ${profile}`);
  writeUserFile(paths.current, `${profile}\n`);
};

/** The sessions of this user, unverified: name, principal, node and expiry. */
const listProfiles = (paths) =>
  fs.existsSync(paths.profiles)
    ? fs
        .readdirSync(paths.profiles)
        .filter((name) => name.endsWith('.json'))
        .map((name) => {
          const { profile, principalId, nodeId, unixUsername, expiresAt } = fs.readJsonSync(
            nodePath.join(paths.profiles, name),
          );
          return { profile, principalId, nodeId, unixUsername, expiresAt };
        })
    : [];

const removeSession = (paths, profile) => {
  const file = profilePath(paths, profile);
  const existed = fs.existsSync(file);
  fs.removeSync(file);
  fs.removeSync(`${file}.sig`);
  if (currentProfile(paths) === profile) fs.removeSync(paths.current);
  return existed;
};

/** The namespace of a key proof: a proof signature verifies nothing else. */
const PROOF_NAMESPACE = 'underpost-key-proof';

/**
 * Signs a challenge with a key and verifies it against a public key: it proves that this process can use the key.
 * @param {{key: string, publicKey: string, run?: Function}} params
 * @memberof AuthStore
 */
const proveKey = ({ key, publicKey, run = runCommandSync }) => {
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-proof-'));
  try {
    const file = nodePath.join(scratch, 'challenge');
    fs.writeFileSync(file, `underpost key proof ${Date.now()} ${Math.random()}\n`);
    signReleaseFile({ file, key, namespace: PROOF_NAMESPACE, run });
    const signers = nodePath.join(scratch, 'allowed_signers');
    fs.writeFileSync(signers, `proof namespaces="${PROOF_NAMESPACE}" ${sshPublicKeyOf(publicKey).key}\n`);
    verifyReleaseFile({ file, allowedSigners: signers, namespace: PROOF_NAMESPACE, run });
  } finally {
    fs.removeSync(scratch);
  }
};

/**
 * Appends one record to the decision journal of this account and to the system log (`authpriv`), which no account can
 * rewrite. A host without `logger` keeps the account journal only.
 * @param {object} paths
 * @param {object} record - IDs, fingerprints and reasons only: never a secret value.
 * @param {{run?: Function}} [options]
 * @memberof AuthStore
 */
const appendDecision = (paths, record, { run = runCommandSync } = {}) => {
  const line = JSON.stringify(record);
  fs.mkdirSync(nodePath.dirname(paths.decisions), { recursive: true, mode: 0o700 });
  fs.appendFileSync(paths.decisions, `${line}\n`, { mode: 0o600 });
  try {
    run('logger', ['-t', 'underpost-auth', '-p', 'authpriv.notice', '--', line], {
      disableLog: true,
      silentOnError: true,
      input: '',
    });
  } catch {
    // No system logger on this host.
  }
};

/**
 * The content of `/etc/machine-id`, or ''.
 * @param {object} paths
 * @returns {string}
 * @memberof AuthStore
 */
const readMachineId = (paths) =>
  fs.existsSync(paths.machineId) ? fs.readFileSync(paths.machineId, 'utf8').trim() : '';

export {
  DELEGATION_TTL_MS,
  appendDecision,
  applyPolicyState,
  confirmPolicyState,
  currentProfile,
  installTrustAnchor,
  keyFileFingerprint,
  linkLocalCredential,
  linkedCredentials,
  listProfiles,
  localSigningKey,
  policyStateReason,
  proveKey,
  publicKeyText,
  readAuthPolicy,
  readDelegation,
  readLocalCredentials,
  readMachineId,
  readMasterLink,
  readPolicyFile,
  readSession,
  readTrustAnchor,
  recordRequest,
  releaseSignersFile,
  removeDelegation,
  removeSession,
  removeTrustAnchor,
  selectProfile,
  signSession,
  verifyRequestSignature,
  writeDelegation,
  writeMasterLink,
  writeSession,
  writeSignedPolicy,
  writeSystemFile,
};
