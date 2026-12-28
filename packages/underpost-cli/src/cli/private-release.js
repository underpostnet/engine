/**
 * `underpost private-release`: one private production release, phase by phase. `plan` pins every source from private
 * repositories, the build profile and the dependency policy; `approve` signs the plan; `acquire` reads the sources on
 * the control host; `prepare-context` installs what the product commands of the deploy need, in an isolated context;
 * `dependencies` resolves the public dependencies through the egress proxy; `build` builds every image in its profile
 * and signs the manifest; `transfer` puts the images on the nodes of the plan; `deploy` runs the release group of the
 * workload on the control node; `verify`, `show` and `recover` read and close it. No phase reads a
 * public source repository, pushes, dispatches a workflow or publishes a package or an image.
 * @module packages/underpost-cli/src/cli/private-release.js
 * @namespace UnderpostPrivateRelease
 */

import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { loadConfInstances } from '@underpostnet/runtime/config';
import { nodeCapabilitiesOf } from '@underpostnet/runtime/edge';
import { buildResourcesOf, loadDeployCatalog } from '@underpostnet/runtime/catalog';
import { credentialFileToken, repositoryIdentityFactory } from '@underpostnet/runtime/git';
import { runCommand, runCommandSync } from '../server/runtime/process.js';
import { withOutputStatus } from '../server/runtime/progress.js';
import { listPrinter } from '../server/runtime/list-output.js';
import { megabytes } from '../server/runtime/resource-governor.js';
import { installToolchainOf } from '../server/build/evidence.js';
import { prepareContexts, preparedContextProblems, runHostOperation } from '../server/release/context-preparation.js';
import { BUILD_PROFILES, dependencyPolicyOf } from '../server/release/dependency-policy.js';
import { contextSourcesOf } from '../server/release/image-build.js';
import { releaseContextsFactory } from '../server/release/release-context.js';
import { groupOpen, groupState, releaseGroups } from '../server/release/release-group.js';
import {
  OPEN_STATES,
  OPERATION_ENV,
  SUPERVISED_STAGES,
  cancelOperation,
  followOperation,
  launchOperation,
  openOperation,
  releaseOperations,
  releaseProgress,
  resumeStep,
  runSupervised,
  unitOf,
} from '../server/release/release-operation.js';
import {
  BUILDER_LOCK,
  builderAccountOf,
  builderRunFactory,
  layerCacheBytes,
  pruneLayerCache,
} from '../server/release/rootless-builder.js';
import { reclaimReleases, reclaimedProblem, storeRetention } from '../server/release/release-retention.js';
import { acquireHostLock } from '../server/runtime/host-lock.js';
import { podReleaseIds } from './image.js';
import {
  buildCandidate,
  buildNodeReport,
  buildRelease,
  executeBuild,
  rankCandidates,
  releaseBuildAction,
  releaseDependencies,
  releaseNeed,
  selectBuildNode,
} from '../server/release/release-build.js';
import {
  admissionPolicy,
  admissionProbes,
  canIChecks,
  deployerRole,
  matrixProblems,
  permissionMatrix,
  stagingAuditPolicy,
} from '../server/release/deployer-access.js';
import {
  BUILD_NODE_CAPABILITY,
  planProblems,
  privateReleasePlanFactory,
  releaseIdFactory,
  signReleaseFile,
} from '../server/release/private-release-manifest.js';
import {
  acquireRelease,
  allowedSignersOf as releaseAllowedSigners,
  checkoutProblems,
  createSourceBundle,
  findReleaseDirectory,
  generatedConfiguration,
  hostCheckoutProblems,
  missingTransfers,
  prepareDependencies,
  publishControlPlaneSource,
  releaseCheckoutsDir,
  readManifest,
  readPlan,
  releaseGroupOf,
  releaseAccessProblems,
  releaseNodesFactory,
  releaseTransfers,
  resolvePlanSources,
  runtimeDependencyProblems,
  savePlan,
  transferRelease,
} from '../server/release/private-release.js';
import { IMPORT_ACCOUNT, nodePlatform, receiveImage } from '../server/release/image-import.js';
import { installSecretScanner } from '../server/release/secret-scanner.js';
import {
  SIGNED_DOCUMENTS,
  authContext,
  checkSigner,
  fleetNodes,
  knownHostsFiles,
  masterKeyOf,
  nodeConnection,
  releaseSigners,
  signingKeyFor,
} from './auth.js';
import { authPaths } from '../server/auth/auth-paths.js';
import { keyFingerprint, sendRequest } from '../server/auth/request-client.js';
import { catalogDigest, freshnessOf } from '../server/auth/operation-registry.js';
import {
  EXECUTOR_ACTIONS,
  PRIVATE_RELEASE_STAGES,
  RELEASE_DEPLOY_STARTS,
  RELEASE_OPERATION_STAGES,
  argumentDigestOf,
} from '../server/auth/executor-actions.js';
import { signatureKeyOf } from '../server/auth/policy.js';
import { sameCatalog } from './commissioning.js';
import { readNodeIdentity } from './wireguard.js';
import Underpost from '../index.js';

const logger = loggerFactory(import.meta);

const parseList = (value) =>
  `${value ?? ''}`
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

/** `name=sha,...`: an exact commit per source. */
const parseCommits = (value) =>
  Object.fromEntries(
    parseList(value).map((pair) => {
      const [name, commit] = pair.split('=');
      if (!name || !/^[0-9a-f]{40}$/.test(`${commit}`)) throw new Error(`Invalid commit "${pair}": use <source>=<sha>`);
      return [name, commit];
    }),
  );

/** The allowed signers of release signatures: the signers the verified policy of this host names. */
const allowedSignersOf = () => releaseAllowedSigners();

/** The SSH signature namespace of a control-plane publication receipt. */
const CONTROL_PLANE_RECEIPT_NAMESPACE = 'underpost-control-plane';

/**
 * Makes the directory of a new receipt file, for root only, and refuses a file that exists. It runs before the push,
 * so a publication never ends without its receipt.
 * @param {string} file
 * @returns {string} The file.
 * @memberof UnderpostPrivateRelease
 */
const receiptFileOf = (file) => {
  fs.mkdirSync(nodePath.dirname(nodePath.resolve(file)), { recursive: true, mode: 0o700 });
  if (fs.existsSync(file)) throw new Error(`${file} exists: give a new receipt file`);
  return file;
};

const PLAN_BEGIN = '-----BEGIN UNDERPOST PLAN-----';
const PLAN_END = '-----END UNDERPOST PLAN-----';

/**
 * The linked key a signing phase uses, checked against the purpose of the document it signs before it signs.
 * @param {object} options - `auth` is set by {@link UnderpostPrivateRelease.API.callback}.
 * @param {{operation: string, document: string, releaseId: string}} params
 * @returns {{key: string, fingerprint: string, credential: object}}
 */
const signerOf = (options, { operation, document, releaseId }) => {
  const { auth } = options;
  const signer = signingKeyFor({ context: auth.context, options, purpose: SIGNED_DOCUMENTS[document].purpose });
  checkSigner({
    context: auth.context,
    operation,
    scope: auth.scope,
    releaseId,
    document,
    principal: signer.credential.principalId,
    fingerprint: signer.fingerprint,
  });
  return signer;
};

/** A release as far as it is signed: the manifest when it exists, else the plan. */
const readRelease = (releaseId, directory) =>
  fs.existsSync(nodePath.join(directory, 'manifest.json'))
    ? readManifest({ releaseId, allowedSigners: allowedSignersOf() })
    : (({ plan, signer }) => ({ directory, plan, approvedBy: signer }))(
        readPlan({ releaseId, allowedSigners: allowedSignersOf() }),
      );

/** The operations that take no release and read no signed document of one. */
const UNBOUND_OPERATIONS = Object.freeze([
  'publish-control-plane',
  'builder-check',
  'builder-setup',
  'deployer-evidence',
]);

/**
 * The authorization context of one command. The CLI guard authorized the operation for its deploy id before the
 * command started; here the signer of each signed document must hold the key of its purpose. `show` and `plan` read
 * no signed document.
 * @param {string} operation
 * @param {string} subject
 * @param {object} options
 * @returns {{context: object, scope: object, signers: object[]}|null}
 */
const gate = (operation, subject, options) => {
  if (UNBOUND_OPERATIONS.includes(operation)) return null;
  const context = authContext();
  if (['show', 'status', 'follow'].includes(operation)) return { context, scope: null, signers: [] };
  if (['plan', 'builders', 'prune'].includes(operation)) return { context, scope: { deployId: subject }, signers: [] };
  const directory = findReleaseDirectory(subject);
  const reclaimed = reclaimedProblem(directory, subject);
  if (reclaimed) throw new Error(reclaimed);
  if (['approve', 'cancel'].includes(operation))
    return {
      context,
      scope: { deployId: fs.readJsonSync(nodePath.join(directory, 'plan.json')).deployId },
      signers: [],
    };
  const read = readRelease(subject, directory);
  return {
    context,
    scope: { deployId: read.plan.deployId },
    signers: releaseSigners({ context, operation: `private-release.${operation}`, read }),
  };
};

/** The authorization evidence a manifest records: IDs and fingerprints only. */
const authorizationOf = ({ context, signers }, builder) => {
  const approval = signers.find(({ document }) => document === 'plan');
  return {
    actor: context.actor.principalId,
    executor: {
      account: context.identity.unixUsername,
      node: context.identity.nodeId,
      role: context.identity.nodeRole,
    },
    approval: { principal: approval.principal, credentialId: approval.credentialId, fingerprint: approval.fingerprint },
    builder: {
      principal: builder.credential.principalId,
      credentialId: builder.credential.id,
      fingerprint: builder.fingerprint,
    },
    policy: { revision: context.verified.policy.revision, digest: context.verified.digest },
  };
};

/** The Unix account of the private-release runner of a control node: it runs one stage per signed request. */
const RUNNER_ACCOUNT = 'private-release-runner';

/** A stage that renews the policy confirmation of its node first: one whose freshness tier a read does not hold. */
const renews = (operation) => ['write', 'sensitive'].includes(freshnessOf(operation));

/**
 * Prints how to reach a release again when Ctrl-C ends the output of a supervised operation here: the node keeps
 * running what it accepted.
 * @param {{releaseId: string, deployId: string, node: string, approvalDigest?: string}} target - `approvalDigest`: a
 *   stage before the deploy, which `resume` continues.
 * @returns {() => void} Stops the listener.
 */
const detachOnInterrupt = ({ releaseId, deployId, node, approvalDigest }) => {
  const detach = () => {
    const at = `${releaseId} --node ${node} --deploy-id ${deployId}`;
    process.stderr.write(
      `\nDetached from ${releaseId}. An operation that ${node} accepted continues there.\n` +
        `Read it:   node bin private-release status ${at}\n` +
        `Follow it: node bin private-release follow ${at}\n` +
        (approvalDigest
          ? `Continue:  node bin private-release resume ${at} --expect-plan ${approvalDigest}\n` +
            '           It follows this stage to its end, then sends the stages after it, up to verify.\n'
          : ''),
    );
    process.exit(130);
  };
  process.once('SIGINT', detach);
  return () => process.off('SIGINT', detach);
};

/**
 * Sends one stage of a release to the private-release runner of a control node, as the root-workstation authority. A
 * stage that changes something renews the policy confirmation of the node first. A streamed stage shows a status line
 * while its output is quiet; Ctrl-C ends the output of a supervised stage here, never the stage.
 * The request names the stage, the release, its deployment and the approved plan digest, and for plan the workload
 * nodes; the runner builds the command itself.
 * @param {{node: string, args: object, stream?: boolean|Function}} params - `args`: the request without its digest;
 *   `stream`: false for no output here, or the writer of the output.
 * @returns {Promise<string>} The output of the stage.
 */
const runnerStage = async ({ node, args, stream = true }) => {
  const context = authContext();
  if (context.actor.kind !== 'authority')
    throw new Error('Only the root-workstation authority sends a stage to a private-release runner');
  const connection = nodeConnection({ node, user: RUNNER_ACCOUNT, context });
  if (!connection)
    throw new Error(`No linked key of the ${RUNNER_ACCOUNT} binding reaches ${node}: link it with auth link`);
  const request = {
    environment: 'production',
    workloadNodes: [],
    branch: '',
    approvalDigest: '',
    signature: '',
    buildNode: '',
    ...args,
  };
  const send = (output) =>
    sendRequest({
      connection: { ...connection, knownHosts: knownHostsFiles(), keepAlive: true },
      action: 'private-release',
      args: { ...request, argumentDigest: argumentDigestOf(request) },
      stream: output,
      expect: (status) => {
        if (status.nodeId !== node) throw new Error(`${connection.host} is node ${status.nodeId}, not ${node}`);
      },
    });
  const work = () =>
    stream
      ? withOutputStatus({
          label: `${args.stage} on ${node}`,
          work: send,
          ...(typeof stream === 'function' ? { write: stream } : {}),
        })
      : send(false);
  const attached = SUPERVISED_STAGES.includes(args.stage) ? detachOnInterrupt({ node, ...args }) : () => {};
  try {
    const result = renews(PRIVATE_RELEASE_STAGES[args.stage])
      ? await Underpost.wireguard.withConfirmation(node, work)
      : await work();
    if (!result.ok) throw new Error(`The ${args.stage} stage failed on ${node}: exit ${result.code}`);
    return result.stdout;
  } finally {
    attached();
  }
};

/**
 * Sends one `release-operation` request for a release to its control node: `status` and `follow` read its journal
 * through the private-release runner and renew nothing; `cancel` goes to root, on a fresh confirmation.
 * @param {{node: string, args: object, stream?: boolean}} params - `args`: the request.
 * @returns {Promise<string>} The output of the request.
 */
const operationRequest = async ({ node, args, stream = true }) => {
  const context = authContext();
  if (context.actor.kind !== 'authority')
    throw new Error('Only the root-workstation authority reads a release operation of a control node');
  const user = args.stage === 'cancel' ? 'root' : RUNNER_ACCOUNT;
  const connection = nodeConnection({ node, user, context });
  if (!connection) throw new Error(`No linked key of the ${user} binding reaches ${node}: link it with auth link`);
  const send = () =>
    sendRequest({
      connection: { ...connection, knownHosts: knownHostsFiles(), keepAlive: true },
      action: 'release-operation',
      args,
      stream,
      expect: (status) => {
        if (status.nodeId !== node) throw new Error(`${connection.host} is node ${status.nodeId}, not ${node}`);
        sameCatalog(status);
      },
    });
  const attached = args.stage === 'follow' ? detachOnInterrupt({ node, ...args }) : () => {};
  try {
    const result = renews(RELEASE_OPERATION_STAGES[args.stage])
      ? await Underpost.wireguard.withConfirmation(node, send)
      : await send();
    if (!result.ok) throw new Error(`The ${args.stage} of ${args.releaseId} failed on ${node}: exit ${result.code}`);
    return result.stdout;
  } finally {
    attached();
  }
};

/**
 * Sends one `image-import` request with its archive to a node and returns the receipt of the node. The control node
 * imports its own image through the same checks, with no connection to itself.
 * @param {{node: string, args: object, archive: string}} request
 * @returns {Promise<object>}
 */
const sendImageRequest = async ({ node, args, archive }) => {
  if (node === readNodeIdentity().nodeName)
    return receiveImage({ args, body: fs.createReadStream(archive), requestId: crypto.randomUUID(), nodeId: node });
  const connection = nodeConnection({ node, user: IMPORT_ACCOUNT });
  if (!connection)
    throw new Error(`No linked key of the ${IMPORT_ACCOUNT} binding reaches ${node}: link it with auth link`);
  const result = await sendRequest({
    connection: { ...connection, knownHosts: knownHostsFiles() },
    action: 'image-import',
    args,
    body: archive,
    expect: (status) => {
      if (status.nodeId !== node) throw new Error(`${connection.host} is node ${status.nodeId}, not ${node}`);
    },
  });
  if (!result.ok) throw new Error(`${node} refused ${args.component}: ${`${result.stderr}`.trim().slice(-300)}`);
  return JSON.parse(`${result.stdout}`.trim().split('\n').pop());
};

/** The account of the `release-build` binding on a build node. */
const BUILD_ACCOUNT = 'underpost-build';

/** The `--build-node` of a plan: `auto` or a node id, always named. */
const buildNodeOption = ({ buildNode }) => {
  if (!buildNode) throw new Error('plan needs --build-node auto or --build-node <node id>');
  return buildNode;
};

/**
 * The signed `release-build` requests of this coordinator to one build node, sent with the linked key of its
 * `underpost-build` binding.
 * @param {string} node
 * @returns {import('../server/release/release-build.js').BuildNodeLink}
 */
const buildNodeLink = (node) => {
  const connection = nodeConnection({ node, user: BUILD_ACCOUNT });
  if (!connection)
    throw new Error(`No linked key of the ${BUILD_ACCOUNT} binding reaches ${node}: link it with auth link`);
  const send = async (args, { body = [], stream = false, output = '' } = {}) => {
    const result = await sendRequest({
      connection: { ...connection, knownHosts: knownHostsFiles(), keepAlive: true },
      action: 'release-build',
      args,
      body,
      stream,
      output,
      expect: (status) => {
        if (status.nodeId !== node) throw new Error(`${connection.host} is node ${status.nodeId}, not ${node}`);
      },
    });
    if (!result.ok) throw new Error(`${node} refused ${args.stage}: ${`${result.stderr}`.trim().slice(-300)}`);
    return result.stdout;
  };
  return {
    request: (args, options) => send(args, options),
    fetch: async (args, out) => {
      await send(args, { output: out });
    },
  };
};

/** The node id of this host: its node document. */
const thisNode = () => readNodeIdentity().nodeName || os.hostname();

/** The link to the build node of a plan when it is another node: null when this node builds. */
const remoteBuildNode = (plan) => {
  const node = plan.buildNode?.selected;
  return node && node !== thisNode() ? buildNodeLink(node) : null;
};

/** The dependency step of this node for a release it builds. */
const prepareHere = (releaseId) =>
  prepareDependencies({
    releaseId,
    allowedSigners: allowedSignersOf(),
    engineRoot: process.cwd(),
    builder: builderAccountOf(),
    resolveBase: Underpost.image.resolveBase,
  });

/** The build step of this node for a release it builds. */
const buildHere = (releaseId) =>
  executeBuild({
    releaseId,
    node: thisNode(),
    allowedSigners: allowedSignersOf(),
    engineRoot: process.cwd(),
    builder: builderAccountOf(),
    catalog: catalogDigest(),
    reclaim: () =>
      reclaimReleases({ kept: storeRetention({ inUse: podReleaseIds() }) ?? new Map(), protect: [releaseId] }),
  });

/**
 * Answers one `release-build` request on this build node, for the executor: the plan of a handoff must be signed by
 * an approver of the policy this node verified.
 * @param {{args: object, body?: AsyncIterable<Buffer>, verified: object, node: string,
 *   output?: import('node:stream').Writable}} params
 * @returns {Promise<object|null>}
 */
const releaseBuildRequest = ({ args, body, verified, node, output }) =>
  releaseBuildAction({
    args,
    body,
    node,
    catalog: catalogDigest(),
    allowedSigners: releaseAllowedSigners(),
    checkApproval: (read) =>
      releaseSigners({ context: { verified }, operation: 'private-release.build-execute', read }),
    steps: {
      report: () =>
        buildNodeReport({ node, builder: builderAccountOf(), engineRoot: process.cwd(), catalog: catalogDigest() }),
      dependencies: prepareHere,
      build: buildHere,
    },
    ...(output ? { output } : {}),
  });

/**
 * Every build node candidate of the images of a release: each control or worker node of the fleet, with the report
 * of each node its document assigns the build capability. This node reports with no connection.
 * @param {object[]} components - {@link componentsOf}.
 * @returns {Promise<{candidates: object[], platform: string, catalog: string, need: object}>}
 */
const buildCandidates = async (components) => {
  const need = releaseNeed(components);
  const platform = nodePlatform();
  const catalog = catalogDigest();
  const self = thisNode();
  const nodes = fleetNodes().filter(({ role }) => ['control', 'worker'].includes(role));
  const candidates = [];
  for (const node of nodes) {
    let report = null;
    let error = '';
    if (nodeCapabilitiesOf(node).includes(BUILD_NODE_CAPABILITY) && !node.lifecycle)
      try {
        report =
          node.nodeName === self
            ? buildNodeReport({ node: self, builder: builderAccountOf(), engineRoot: process.cwd(), catalog })
            : JSON.parse(`${await buildNodeLink(node.nodeName).request({ stage: 'report' })}`.trim().split('\n').pop());
      } catch (failure) {
        error = `${failure.message}`.split('\n')[0];
      }
    candidates.push(buildCandidate({ node, report, error, need, platform, catalog }));
  }
  return { candidates, platform, catalog, need };
};

/**
 * The plan of a release as the runner of a control node holds it: the exact bytes of plan.json, checked here. Its
 * nodes are the requested workload nodes, or for a later stage nodes of the placement.
 * @param {{node: string, releaseId: string, deployId: string, requested?: string[]}} params
 * @returns {{text: string, plan: object}}
 */
const runnerPlan = async ({ node, releaseId, deployId, requested }) => {
  const output = await runnerStage({ node, args: { stage: 'show', releaseId, deployId }, stream: false });
  if (!output.includes(PLAN_BEGIN) || !output.includes(PLAN_END)) throw new Error(`${node} sent no plan`);
  const text = output.slice(output.indexOf(PLAN_BEGIN) + PLAN_BEGIN.length + 1, output.indexOf(PLAN_END));
  const plan = JSON.parse(text);
  const problems = planProblems(plan);
  if (problems.length) throw new Error(`${node} sent an invalid plan: ${problems.join('; ')}`);
  if (plan.releaseId !== releaseId || plan.deployId !== deployId)
    throw new Error(`${node} sent the plan of ${plan.deployId} ${plan.releaseId}, not of ${deployId} ${releaseId}`);
  const target = await releaseNodesOf(deployId, requested ?? plan.target.workloadNodes);
  for (const [name, expected] of Object.entries(target)) {
    const planned = plan.target[name] ?? [];
    if ([...planned].sort().join(',') !== [...expected].sort().join(','))
      throw new Error(
        `The plan of ${releaseId} has ${name} ${planned.join(', ') || 'none'}, not ${expected.join(', ')}`,
      );
  }
  return { text, plan };
};

/**
 * Prints one value of a release document by its path.
 * @param {string} releaseId
 * @param {object} document
 * @param {string} field - Such as `digest` or `sources.shared.commit`.
 * @returns {string|number|boolean} The value.
 */
const printField = (releaseId, document, field) => {
  const value = `${field}`.split('.').reduce((node, part) => node?.[part], document);
  // An object, or a list that holds one, is no value a script can read.
  if ([value].flat().some((entry) => entry === undefined || entry === null || typeof entry === 'object'))
    throw new Error(`${releaseId} holds no value at ${field}`);
  console.log(`${value}`);
  return value;
};

/** Writes the output of a node to stderr, so stdout holds the value of `--field` alone. */
const toStderr = (name, text) => process.stderr.write(text);

/**
 * Runs one stage on the private-release runner of `--node`. `approve` reads the plan there, signs it here with the
 * linked release-approval key and sends the signature: the approval key never leaves this machine. Every later stage
 * names the plan digest the authority approved (`--expect-plan`). With `field`, `plan`, `show` and `approve` print that
 * value of the plan document alone on stdout.
 * @param {string} stage
 * @param {string} subject - The deploy id (plan) or the release id.
 * @param {object} options - `node`, `workloadNode`, `branch`, `deployId`, `expectPlan`, `credential`, `field`.
 * @returns {Promise<string|object>}
 */
const dispatchStage = async (stage, subject, options) => {
  if (!Object.hasOwn(PRIVATE_RELEASE_STAGES, stage))
    throw new Error(`${stage} is no runner stage: a runner runs ${Object.keys(PRIVATE_RELEASE_STAGES).join(', ')}`);
  const node = options.node;
  const releaseDeployId = stage === 'plan' ? subject : options.deployId;
  if (!releaseDeployId) throw new Error(`${stage} --node needs --deploy-id <deploy id> of the release`);
  const { field } = options;
  const stream = field ? toStderr : true;
  if (stage === 'plan') {
    if (!options.branch) throw new Error('plan --node needs --branch <release channel>');
    const workloadNodes = parseList(options.workloadNode);
    const args = {
      stage,
      releaseId: '',
      deployId: subject,
      workloadNodes,
      branch: options.branch,
      buildNode: buildNodeOption(options),
    };
    const output = await runnerStage({ node, args, stream });
    if (!field) return output;
    const planned = output.trim().split('\n').pop();
    const { plan } = await runnerPlan({ node, releaseId: planned, deployId: subject, requested: workloadNodes });
    return printField(planned, plan, field);
  }
  const releaseId = subject;
  const deployId = releaseDeployId;
  if (stage === 'show' && field) {
    const { plan } = await runnerPlan({ node, releaseId, deployId });
    return printField(releaseId, plan, field);
  }
  if (stage === 'show') return runnerStage({ node, args: { stage, releaseId, deployId } });
  if (stage === 'approve') {
    const { text, plan } = await runnerPlan({ node, releaseId, deployId });
    const context = authContext();
    const signer = signerOf(
      { ...options, auth: { context, scope: { deployId } } },
      { operation: 'private-release.approve', document: 'plan', releaseId },
    );
    const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-approve-'));
    try {
      const file = nodePath.join(scratch, 'plan.json');
      fs.writeFileSync(file, text);
      const signature = fs.readFileSync(signReleaseFile({ file, key: signer.key }), 'utf8');
      const args = { stage, releaseId, deployId, approvalDigest: plan.digest, signature };
      await runnerStage({ node, args, stream });
    } finally {
      fs.removeSync(scratch);
    }
    if (field) printField(releaseId, plan, field);
    else
      logger.info('Private release approved', {
        releaseId,
        node,
        credential: signer.credential.id,
        digest: plan.digest,
      });
    return { releaseId, deployId, digest: plan.digest, fingerprint: signer.fingerprint };
  }
  if (!/^[0-9a-f]{64}$/.test(`${options.expectPlan ?? ''}`))
    throw new Error(`${stage} --node needs --expect-plan <the plan digest the authority approved>`);
  return runnerStage({ node, args: { stage, releaseId, deployId, approvalDigest: options.expectPlan } });
};

/**
 * Refuses a plan whose production runtime cannot start: engine-private on this host is not the planned commit, a
 * consumer of the workload environment cannot be sealed or has no sealed Secret at that commit, a database, Valkey
 * or mailer block of the planned server configuration reads a key the sealed environment has no value for, or a grant
 * does not reach a node of the release.
 * @param {string} deployId
 * @param {{sources: object, serverConfig: object|null, nodes: string[], policy: object}} resolved -
 *   {@link resolvePlanSources}, the nodes of the release and the policy of this host.
 * @returns {Promise<{secrets: string[], dependencies: string[]}>} Names only.
 */
const releasePreflight = async (deployId, { sources, serverConfig, nodes, policy }) => {
  const env = 'production';
  const root = './engine-private';
  const commit = sources.shared.commit;
  const checkout = checkoutProblems({
    name: 'engine-private',
    dir: root,
    source: sources.shared,
    generated: generatedConfiguration(deployId),
  });
  const problems = [...checkout];
  const seal = await Underpost.secret.workloadSealPlan({ deployId, env, root });
  const secrets = [];
  for (const { report } of seal) {
    problems.push(...report.problems.map((problem) => `${report.consumer}: ${problem}`));
    if (checkout.length) continue;
    try {
      secrets.push(Underpost.secret.workloadRevision({ deployId, env, commit, consumer: report.consumer, root }).path);
    } catch (error) {
      problems.push(error.message);
    }
  }
  const keys = seal
    .filter(({ report }) => report.kind === 'workload')
    .flatMap(({ data }) => Object.values(data).flatMap((text) => Object.entries(dotenv.parse(text))))
    .filter(([, value]) => value !== '')
    .map(([key]) => key);
  const runtime = serverConfig
    ? runtimeDependencyProblems({ server: serverConfig, keys })
    : {
        problems: [`${sources.workloadConfig.repository} holds no conf/${deployId}/conf.server.json`],
        dependencies: [],
      };
  problems.push(
    ...runtime.problems,
    ...releaseAccessProblems({ policy, deployId, nodes, controlNode: thisNode(), fleet: fleetNodes() }),
  );
  for (const problem of problems) logger.error(`private release: ${problem}`);
  if (problems.length) throw new Error(`${deployId} cannot be planned: ${problems.length} problems`);
  logger.info('Private release preflight passed', { deployId, secrets, dependencies: runtime.dependencies });
  return { secrets, dependencies: runtime.dependencies };
};

/**
 * The nodes of a release of a deploy, from its catalog and its production placement: {@link releaseNodesFactory}.
 * @param {string} deployId
 * @param {string[]} [requested] - The nodes of `--workload-node`.
 * @returns {Promise<{workloadNodes: string[], nodes: string[]}>}
 */
const releaseNodesOf = async (deployId, requested = []) => {
  const placement = { environment: 'production', deployId };
  return releaseNodesFactory({
    deployId,
    group: await releaseGroupOf(deployId),
    workloadNodes: Underpost.namespace.workloadNodes({ ...placement, nodes: requested }),
    jobNodesOf: () => Underpost.namespace.schedule({ ...placement, resource: 'releases' }).nodes,
  });
};

/**
 * The arguments of one deploy of an approved release, checked: the `release-deploy` request names them, and the control
 * node runs them.
 * @param {string} releaseId
 * @param {object} options - `deployId`, `expectPlan`, `restorePoint`, `restorePointVerifiedBy`, `replicas`, `init`,
 *   `recover`, `discardLiveChanges`, `discardReason`, `skipContentRelease`, `debug`.
 * @returns {object}
 */
const releaseDeployArgs = (releaseId, options) => {
  const starts = RELEASE_DEPLOY_STARTS.filter((start) => options[start]);
  if (starts.length > 1) throw new Error(`deploy takes one of --${starts.join(' and --')}`);
  const args = {
    releaseId,
    deployId: options.deployId ?? '',
    environment: 'production',
    approvalDigest: options.expectPlan ?? '',
    start: starts[0] ?? 'sync',
    replicas: `${options.replicas ?? ''}`,
    restorePoint: options.restorePoint ?? '',
    restorePointVerifiedBy: options.restorePointVerifiedBy ?? '',
    discardLiveChanges: options.discardLiveChanges ?? '',
    discardReason: options.discardReason ?? '',
    skipContentRelease: Boolean(options.skipContentRelease),
    debug: Boolean(options.debug),
  };
  const problems = EXECUTOR_ACTIONS['release-deploy'].args(args);
  if (problems.length) throw new Error(`deploy needs --deploy-id and --expect-plan: ${problems.join('; ')}`);
  return args;
};

/**
 * Sends the deploy of one approved release to root of its control node, as the root-workstation authority, on a fresh
 * policy confirmation. The node checks the signatures, the plan digest and the host, then runs the release group as a
 * supervised operation. Ctrl-C or a lost connection ends the output here, never the deploy.
 * @param {string} releaseId
 * @param {object} options - `node` and the options of {@link releaseDeployArgs}.
 * @returns {Promise<string>} The output of the deploy.
 */
const dispatchDeploy = async (releaseId, options) => {
  const context = authContext();
  if (context.actor.kind !== 'authority')
    throw new Error('Only the root-workstation authority sends the deploy of a private release');
  const { node } = options;
  const args = releaseDeployArgs(releaseId, options);
  const connection = nodeConnection({ node, user: 'root', context });
  if (!connection) throw new Error(`No linked key of the root binding reaches ${node}: link the fleet-sync key`);
  const attached = detachOnInterrupt({ releaseId, deployId: args.deployId, node });
  const result = await Underpost.wireguard
    .withConfirmation(node, () =>
      withOutputStatus({
        label: `deploy on ${node}`,
        work: (stream) =>
          sendRequest({
            connection: { ...connection, knownHosts: knownHostsFiles(), keepAlive: true },
            action: 'release-deploy',
            args,
            stream,
            expect: (status) => {
              if (status.nodeId !== node) throw new Error(`${connection.host} is node ${status.nodeId}, not ${node}`);
              sameCatalog(status);
            },
          }),
      }),
    )
    .finally(attached);
  if (!result.ok)
    throw new Error(
      `The deploy of ${releaseId} on ${node} ended with exit ${result.code}: read it with private-release status ` +
        `${releaseId} --node ${node} --deploy-id ${args.deployId} before another deploy`,
    );
  return result.stdout;
};

/** Refuses a stage when the plan of its release is not the one the authority approved. */
const assertExpectedPlan = (releaseId, expected) => {
  const { digest } = fs.readJsonSync(nodePath.join(findReleaseDirectory(releaseId), 'plan.json'));
  if (digest !== expected) throw new Error(`The plan of ${releaseId} is ${digest}, not the approved ${expected}`);
};

/**
 * The images a release of a workload builds: the workload image its catalog build declares, and one image per
 * instance family whose product repository it names, each with the build resources of the catalog.
 * @param {string} deployId
 * @param {string[]} families - The instance families; every family with a product repository when empty.
 * @returns {Promise<object[]>}
 */
const componentsOf = async (deployId, families) => {
  const { build } = (await loadDeployCatalog(deployId)).capabilities ?? {};
  if (!build || build.strategy === 'prebuilt') throw new Error(`The catalog of ${deployId} declares no image build`);
  const instances = loadConfInstances(deployId).filter(({ id, templateId, metadata }) => {
    const family = templateId || id;
    return metadata?.repository && (families.length ? families.includes(family) : id === family);
  });
  const missing = families.filter((family) => !instances.some(({ id, templateId }) => (templateId || id) === family));
  if (missing.length) throw new Error(`${deployId} declares no instance family ${missing.join(', ')}`);
  const seen = new Set();
  const products = instances
    .filter(({ templateId, id }) => !seen.has(templateId || id) && seen.add(templateId || id))
    .map(({ runtime, image, metadata }) => ({
      component: `${runtime}`.replace(/^.*-/, ''),
      repository: `${image}`.replace(/[:@].*$/, ''),
      source: metadata.repository.split('/')[1],
    }));
  const components = [
    {
      component: 'engine',
      repository: build.image,
      source: 'workload',
      dockerfile: build.dockerfile,
      with: contextSourcesOf(build),
      buildArgs: { UNDERPOST_VERSION: Underpost.version },
    },
    ...products,
  ];
  const unknown = Object.keys(build.resources ?? {}).filter(
    (name) => !components.some(({ component }) => component === name),
  );
  if (unknown.length) throw new Error(`The build resources of ${deployId} name no image ${unknown.join(', ')}`);
  return components.map((component) => ({
    ...component,
    resources: buildResourcesOf(build.resources?.[component.component]),
  }));
};

/**
 * What `verify` prints of a release: its runtime, its execution contexts and the product packages they hold.
 * @param {{plan: object, runtime: string, adapter: string, contexts: Array<{context: object, problems: string[]}>,
 *   problems: string[]}} params - `contexts`: each context of the plan with what keeps it from running; `problems`:
 *   everything that stops the release.
 * @returns {string}
 */
const verificationReport = ({ plan, runtime, adapter, contexts, problems }) =>
  [
    `Release: ${plan.releaseId}`,
    `Runtime: ${runtime}`,
    `Project adapter: ${adapter || 'none'}`,
    '',
    'Execution contexts:',
    ...(contexts.length
      ? contexts.map(
          ({ context: { contextId, node }, problems: found }) =>
            `  ${contextId}: ${found.length ? 'refused' : 'verified'} on ${node}`,
        )
      : ['  host: not-required']),
    `  image-build: verified on ${plan.buildNode?.selected ?? plan.controlHost}`,
    '',
    'Product dependencies:',
    ...(contexts.length
      ? contexts.map(
          ({ context }) => `  ${context.product}: ${context.packages} locked packages in ${context.contextId}`,
        )
      : [`  ${plan.deployId}: none`]),
    '',
    `Result: ${problems.length ? 'refused' : 'ready-to-deploy'}`,
  ].join('\n');

/** The release groups of a release, newest first. */
const groupsOf = (deployId, releaseId) =>
  releaseGroups(deployId, 'production').filter(({ release }) => release?.releaseId === releaseId);

/** One line that names the end of an operation. */
const operationLine = (record) =>
  `[release-operation] ${record.operationId} ${record.stage} of ${record.releaseId}: ${record.state}` +
  `${record.deploymentGroupId ? `, release group ${record.deploymentGroupId}` : ''}` +
  `${record.error ? `: ${record.error}` : ''}`;

/**
 * Follows an operation of a release to its end and prints its result line. A reader that goes away ends the follow,
 * never the operation.
 * @param {string} directory
 * @param {string} operationId
 * @param {{from?: number, json?: boolean}} [options]
 * @returns {Promise<object>} The record.
 * @throws {Error} When the operation did not succeed.
 */
const followToEnd = async (directory, operationId, { from = 0, json = false } = {}) => {
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => process.exit(141));
  const { record } = await followOperation({ directory, operationId, from, json });
  if (!json) process.stderr.write(`${operationLine(record)}\n`);
  if (record.state !== 'succeeded') throw new Error(operationLine(record));
  return record;
};

/**
 * Runs one stage of a release as a supervised operation of this control host. The process that asks for it records
 * the operation, starts its transient service and follows its log; the service runs `work`. Ctrl-C or a lost
 * connection ends the follow, never the stage.
 * @param {string} stage - One of `SUPERVISED_STAGES`.
 * @param {string} releaseId
 * @param {object} options - `auth` from {@link gate}.
 * @param {() => Promise<*>} work
 * @returns {Promise<*>}
 */
const superviseStage = async (stage, releaseId, options, work) => {
  const directory = findReleaseDirectory(releaseId);
  const plan = fs.readJsonSync(nodePath.join(directory, 'plan.json'));
  const operationId = process.env[OPERATION_ENV];
  if (operationId)
    return runSupervised({
      directory,
      operationId,
      releaseId,
      stage,
      work,
      settle: () => {
        if (stage !== 'deploy') return null;
        const group = groupsOf(plan.deployId, releaseId).find(({ release }) => release?.operationId === operationId);
        return group ? { deploymentGroupId: group.groupId, groupState: groupState(group) } : null;
      },
    });
  const record = launchOperation(
    directory,
    await openOperation({
      directory,
      releaseId,
      deployId: plan.deployId,
      stage,
      planDigest: plan.digest,
      controlNode: thisNode(),
      buildNode: plan.buildNode?.selected ?? '',
      engineRoot: process.cwd(),
      argv: [process.execPath, ...process.argv.slice(1)],
      delegation: options.auth?.context?.actor?.delegation ?? null,
    }),
  );
  process.stderr.write(`[release-operation] ${record.operationId} ${stage} of ${releaseId} runs as ${record.unit}\n`);
  return followToEnd(directory, record.operationId);
};

/**
 * The state of a release on this control host: the stages done, each operation, each release group and what a resume
 * does next.
 * @param {string} releaseId
 * @returns {object}
 */
const releaseStatus = (releaseId) => {
  const directory = findReleaseDirectory(releaseId);
  const plan = fs.readJsonSync(nodePath.join(directory, 'plan.json'));
  const groups = groupsOf(plan.deployId, releaseId).map((group) => ({
    groupId: group.groupId,
    state: groupState(group),
    open: groupOpen(group),
    operationId: group.release?.operationId ?? '',
  }));
  const operations = releaseOperations(directory).map(({ argv, delegation, engineRoot, ...record }) => ({
    ...record,
    deploymentGroupId:
      record.deploymentGroupId || groups.find(({ operationId }) => operationId === record.operationId)?.groupId || '',
  }));
  const progress = releaseProgress(directory);
  return {
    releaseId,
    deployId: plan.deployId,
    controlNode: thisNode(),
    buildNode: plan.buildNode?.selected ?? '',
    planDigest: plan.digest,
    progress,
    operations,
    groups,
    resume: resumeStep({ progress, operations, groups }),
  };
};

/** The arguments of one `release-operation` request, from the options of the command. */
const releaseOperationArgs = (stage, releaseId, options) => {
  if (!options.deployId) throw new Error(`${stage} --node needs --deploy-id <deploy id> of the release`);
  return {
    stage,
    releaseId,
    deployId: options.deployId,
    operationId: options.operation ?? '',
    from: Number(options.from ?? 0),
    json: Boolean(options.json),
  };
};

/** What {@link resumeRelease} sends to the control node: a status read, a follow and one stage. */
const resumeRequests = (releaseId, options) => ({
  status: async () =>
    JSON.parse(
      await operationRequest({
        node: options.node,
        args: releaseOperationArgs('status', releaseId, { ...options, json: true }),
        stream: false,
      }),
    ),
  follow: (operationId) =>
    operationRequest({
      node: options.node,
      args: releaseOperationArgs('follow', releaseId, { ...options, operation: operationId }),
    }),
  stage: (stage) => dispatchStage(stage, releaseId, options),
});

/**
 * Resumes a release from the workstation: it reads the release on its control node, follows an open operation to
 * its end, then sends the stages the release still needs, up to verify. A followed operation that fails ends the
 * resume. It never sends a deploy.
 * @param {string} releaseId
 * @param {object} options - `node`, `deployId`, `nodes`, `expectPlan`.
 * @param {{status: Function, follow: Function, stage: Function}} [requests] - {@link resumeRequests}.
 * @returns {Promise<object>} What the resume found.
 */
const resumeRelease = async (releaseId, options, requests = resumeRequests(releaseId, options)) => {
  const { node } = options;
  const status = await requests.status();
  if (status.planDigest !== options.expectPlan)
    throw new Error(
      `The plan of ${releaseId} on ${node} is ${status.planDigest}, not --expect-plan ${options.expectPlan}`,
    );
  let step = status.resume;
  logger.info('Private release resume', { releaseId, node, outcome: step.outcome, reason: step.reason });
  if (step.outcome === 'already-running') {
    await requests.follow(step.operationId);
    step = (await requests.status()).resume;
  }
  if (['not-approved', 'recovery-required', 'already-running'].includes(step.outcome))
    throw Object.assign(new Error(`${releaseId} is ${step.outcome}: ${step.reason}`), { expected: true });
  for (const stage of step.stages) await requests.stage(stage);
  const ended = step.stages.length ? (await requests.status()).resume : step;
  const at = `${releaseId} --node ${node} --deploy-id ${options.deployId}`;
  logger.info(
    ended.outcome === 'verified'
      ? `${releaseId} is deployed: ${ended.reason}`
      : `${releaseId} is ready to deploy (${ended.reason}): read the target with run deploy-state, then send ` +
          `private-release deploy ${at} with the start it names`,
  );
  return ended;
};

/**
 * @class UnderpostPrivateRelease
 * @memberof UnderpostPrivateRelease
 */
class UnderpostPrivateRelease {
  static API = {
    /**
     * Plans a private release of a workload and prints its id on the last line. Every source is an exact commit and
     * tree of a private repository: `--commit <source>=<sha>,...`, else the head of its branch (`--branch` for the
     * engine sources, `main` otherwise); the products stand at the revisions the deployment lock pins. The plan
     * records the build profile (`connected` by default), the dependency policy of the catalog and the nodes of the
     * release ({@link releaseNodesOf}). It is written unsigned: review it, then `approve` it.
     * @param {string} deployId
     * @param {{workloadNode?: string, instances?: string, commit?: string, branch?: string, profile?: string}} options
     * @returns {Promise<object>} The plan.
     * @memberof UnderpostPrivateRelease
     */
    async plan(deployId, options = {}) {
      const target = await releaseNodesOf(deployId, parseList(options.workloadNode));
      const profile = options.profile || 'connected';
      if (!BUILD_PROFILES.includes(profile)) throw new Error(`--profile is one of ${BUILD_PROFILES.join(', ')}`);
      const requested = buildNodeOption(options);
      const catalog = await loadDeployCatalog(deployId);
      const components = await componentsOf(deployId, parseList(options.instances));
      const buildNode = selectBuildNode({ requested, ...(await buildCandidates(components)) });
      const resolved = await resolvePlanSources({
        deployId,
        releaseRepositories: catalog.releaseRepositories.map(({ name, repository }) => ({ name, repository })),
        commits: parseCommits(options.commit),
        branch: options.branch,
        routes: catalog.capabilities?.build?.routes === 'image',
        token: credentialFileToken('release-read'),
        owner: repositoryIdentityFactory().owner,
      });
      await releasePreflight(deployId, {
        ...resolved,
        nodes: target.nodes,
        policy: options.auth.context.verified.policy,
      });
      const toolchain = installToolchainOf();
      const policy = dependencyPolicyOf(catalog);
      const executionContexts = releaseContextsFactory({
        ...{ deployId, catalog, components, policy, toolchain, node: thisNode() },
        ...{ sources: resolved.sources, installation: resolved.installation },
      });
      const plan = privateReleasePlanFactory({
        releaseId: releaseIdFactory(),
        deployId,
        actor: options.auth.context.actor.principalId,
        controlHost: os.hostname(),
        sources: resolved.sources,
        dependencies: {
          profile,
          policy,
          toolchain: {
            ...toolchain,
            podman:
              `${runCommandSync('podman', ['--version'], { disableLog: true, silentOnError: true }).stdout}`.trim(),
          },
          lockfiles: resolved.lockfiles,
        },
        components: resolved.routes
          ? components.map((image) => (image.source === 'workload' ? { ...image, routes: resolved.routes } : image))
          : components,
        target: {
          namespace: Underpost.namespace.of('workloads', { options: { env: 'production', deployId } }),
          ...target,
        },
        previousGroup:
          releaseGroups(deployId, 'production').find((group) => groupState(group) === 'verified')?.groupId ?? '',
        visibility: resolved.visibility,
        buildNode,
        executionContexts,
      });
      const saved = savePlan({ plan });
      logger.info('Private release planned: review plan.json, then approve it', {
        releaseId: plan.releaseId,
        plan: saved.plan,
        coordinator: plan.controlHost,
        buildNode: { requested, selected: buildNode.selected, platform: buildNode.platform, cache: buildNode.cache },
        images: components.map(({ component, resources }) => ({ component, ...resources })),
        executionContexts: executionContexts.map(({ contextId, node, packages, operations }) => ({
          contextId,
          node,
          packages,
          operations: operations.map(({ name }) => name),
        })),
      });
      console.log(plan.releaseId);
      return plan;
    },

    /**
     * Approves the plan of a release: the signature of a release-approval key is the approval. `--node <control node>`
     * signs on this workstation and sends the signature; `--signature <file|->` takes such a signature on the control
     * host; else the linked release-approval key of this host signs. The control host checks every signature before it
     * keeps it.
     * @param {string} releaseId
     * @param {{node?: string, signature?: string, credential?: string}} options
     * @returns {string|object} The signature path, or the remote approval.
     * @memberof UnderpostPrivateRelease
     */
    approve(releaseId, options = {}) {
      const directory = findReleaseDirectory(releaseId);
      const file = nodePath.join(directory, 'plan.json');
      if (fs.existsSync(`${file}.sig`)) throw new Error(`${releaseId} is approved already`);
      const operation = 'private-release.approve';
      if (options.signature) {
        const text = fs.readFileSync(options.signature === '-' ? 0 : options.signature, 'utf8');
        signatureKeyOf(text);
        fs.writeFileSync(`${file}.sig`, text, { mode: 0o600 });
      } else signReleaseFile({ file, key: signerOf(options, { operation, document: 'plan', releaseId }).key });
      try {
        const { plan, signer } = readPlan({ releaseId, allowedSigners: allowedSignersOf() });
        releaseSigners({ context: options.auth.context, operation, read: { directory, plan, approvedBy: signer } });
      } catch (error) {
        fs.removeSync(`${file}.sig`);
        throw error;
      }
      logger.info('Private release approved', { releaseId, signature: `${file}.sig` });
      return `${file}.sig`;
    },

    /**
     * Writes a signed Git bundle of the control-plane source of an approved plan: the recovery transport to a control
     * host that cannot reach the private remote.
     * @param {string} releaseId
     * @param {{out: string, credential?: string}} options
     * @returns {object}
     * @memberof UnderpostPrivateRelease
     */
    bundle(releaseId, options = {}) {
      if (!options.out) throw new Error('bundle needs --out <file>');
      const { plan } = readPlan({ releaseId, allowedSigners: allowedSignersOf() });
      const { key } = signerOf(options, { operation: 'private-release.bundle', document: 'bundle', releaseId });
      const written = createSourceBundle({
        repository: plan.sources.controlPlane.repository,
        commit: plan.sources.controlPlane.commit,
        out: options.out,
        key,
        token: credentialFileToken('release-read'),
      });
      console.log(JSON.stringify(written));
      return written;
    },

    /**
     * Acquires the sources of an approved plan on the control host, from private remotes or `--bundle`, and checks the
     * control plane and the shared configuration against the plan.
     * @param {string} releaseId
     * @param {{bundle?: string}} [options]
     * @returns {object}
     * @memberof UnderpostPrivateRelease
     */
    acquire(releaseId, options = {}) {
      return acquireRelease({
        releaseId,
        allowedSigners: allowedSignersOf(),
        engineRoot: process.cwd(),
        bundle: options.bundle,
        token: credentialFileToken('release-read'),
      });
    },

    /**
     * Prepares the execution contexts of an approved, acquired release on this control node: the isolated environments
     * of the product commands its deploy runs here ({@link prepareContexts}). A plan with none installs nothing.
     * @param {string} releaseId
     * @returns {Promise<object[]>}
     * @memberof UnderpostPrivateRelease
     */
    async prepareContext(releaseId) {
      const operationId = process.env[OPERATION_ENV];
      const contexts = await prepareContexts({
        releaseId,
        allowedSigners: allowedSignersOf(),
        node: thisNode(),
        boundTo: operationId ? unitOf(operationId) : '',
      });
      console.log(JSON.stringify(contexts));
      return contexts;
    },

    /**
     * Runs one host operation of the signed plan in its execution context ({@link runHostOperation}), with the
     * environment of the deploy as the source of its values.
     * @param {string} releaseId
     * @param {{hostOperation?: string}} options
     * @memberof UnderpostPrivateRelease
     */
    async hostOperation(releaseId, options = {}) {
      if (!options.hostOperation) throw new Error('host-operation needs --host-operation <name>');
      const { plan, directory } = readPlan({ releaseId, allowedSigners: allowedSignersOf() });
      await runHostOperation({
        plan,
        directory,
        name: options.hostOperation,
        node: thisNode(),
        values: Underpost.app.read({ env: 'production', args: { 'deploy-id': plan.deployId } }),
      });
      logger.info('Host operation done', { releaseId, operation: options.hostOperation });
    },

    /**
     * Resolves the public dependencies of an approved, acquired release on its build node, through the egress proxy of
     * its dependency policy: the build inputs of each Dockerfile, every lockfile, each base image by digest and the
     * pinned Node distribution; the offline profile also fills the dependency cache. Base images go into the store of
     * the rootless builder. Another build node first receives the signed plan and the acquired sources. Public reads
     * only, approved apart.
     * @param {string} releaseId
     * @returns {Promise<object>} The resolved inventory.
     * @memberof UnderpostPrivateRelease
     */
    async dependencies(releaseId) {
      const allowedSigners = allowedSignersOf();
      const { plan } = readPlan({ releaseId, allowedSigners });
      const resolved = await releaseDependencies({
        releaseId,
        node: thisNode(),
        allowedSigners,
        prepare: () => prepareHere(releaseId),
        link: remoteBuildNode(plan),
      });
      console.log(JSON.stringify({ baseImages: resolved.baseImages.length, lockfiles: resolved.lockfiles.length }));
      return resolved;
    },

    /**
     * Builds every image of an approved, acquired release on its build node as the rootless builder, checks each
     * archive here, then seals the manifest and signs it with the linked release-manifest-signing key of the builder
     * service of this host. The key never leaves this host.
     * @param {string} releaseId
     * @param {{credential?: string}} options
     * @returns {Promise<object>} The manifest.
     * @memberof UnderpostPrivateRelease
     */
    async build(releaseId, options = {}) {
      const signer = signerOf(options, { operation: 'private-release.build', document: 'manifest', releaseId });
      const allowedSigners = allowedSignersOf();
      const { plan } = readPlan({ releaseId, allowedSigners });
      const manifest = await buildRelease({
        releaseId,
        node: thisNode(),
        allowedSigners,
        key: signer.key,
        authorization: authorizationOf(options.auth, signer),
        engineRoot: process.cwd(),
        version: Underpost.version,
        execute: () => buildHere(releaseId),
        link: remoteBuildNode(plan),
      });
      console.log(manifest.digest);
      return manifest;
    },

    /**
     * Transfers every image of a signed manifest to its workload nodes: one signed `image-import` request per image and
     * node, sent with the linked key of the `underpost-import` binding of that node. Each node checks the archive and
     * the digest. Needs `--expect-plan`.
     * @param {string} releaseId
     * @param {{expectPlan?: string}} [options]
     * @returns {Promise<object[]>}
     * @memberof UnderpostPrivateRelease
     */
    async transfer(releaseId, options = {}) {
      if (!options.expectPlan) throw new Error('transfer needs --expect-plan <the approved plan digest>');
      const transfers = await transferRelease({
        releaseId,
        allowedSigners: allowedSignersOf(),
        approvalDigest: options.expectPlan,
        sendImage: sendImageRequest,
      });
      for (const { component, node, digest, result } of transfers)
        console.log(`${result} ${component} ${node} ${digest}`);
      return transfers;
    },

    /**
     * What stops a release from deploying: the signatures, the control host, the receipt of each execution context and
     * the transfers. Prints the contexts and the result, and throws when anything stops it.
     * @param {string} releaseId
     * @returns {Promise<string[]>} The problems: none.
     * @memberof UnderpostPrivateRelease
     */
    async verify(releaseId) {
      const { manifest, plan, directory } = readManifest({ releaseId, allowedSigners: allowedSignersOf() });
      const missing = missingTransfers({ manifest, directory });
      const contexts = (plan.executionContexts ?? []).map((context) => ({
        context,
        problems: preparedContextProblems({ plan, context, directory, node: thisNode() }),
      }));
      const problems = [
        ...hostCheckoutProblems({ plan, engineRoot: process.cwd(), directory }),
        ...contexts.flatMap(({ problems: found }) => found),
        ...missing.map((pair) => `${pair} is not transferred`),
      ];
      const { runtime, packageName } = await loadDeployCatalog(plan.deployId);
      console.log(verificationReport({ plan, runtime, adapter: packageName, contexts, problems }));
      for (const problem of problems) logger.error(`private release: ${problem}`);
      if (problems.length)
        throw new Error(
          `${releaseId} cannot deploy: ${problems.length} problems` +
            (contexts.some(({ problems: found }) => found.length) ? '; send its prepare-context stage again' : '') +
            (missing.length ? '; send its other stages with private-release resume' : ''),
        );
      logger.info('Private release verified', { releaseId, manifest: manifest.digest });
      return problems;
    },

    /**
     * Deploys one approved release as root of the control node: verifies it, then runs
     * `deploy/target.sh <deploy-id> release-group`, which plans the release group and every component descriptor from
     * the manifest. `--init` starts a target with no deployment and `--recover` a stopped one; the target refuses another
     * start than the one it needs. It runs as a supervised operation: its release group records the operation id.
     * `--node <control node>` sends the deploy from the workstation ({@link dispatchDeploy}).
     * @param {string} releaseId
     * @param {{expectPlan: string, restorePoint?: string, restorePointVerifiedBy?: string, replicas?: string,
     *   init?: boolean, recover?: boolean, discardLiveChanges?: string, discardReason?: string,
     *   skipContentRelease?: boolean, debug?: boolean}} options - `restorePoint`: the backup the release group records;
     *   only a group with an irreversible step needs one. `skipContentRelease`: the runtime keeps the content release
     *   that serves, with its live changes.
     * @returns {Promise<string>} The operation id.
     * @memberof UnderpostPrivateRelease
     */
    async deploy(releaseId, options = {}) {
      await UnderpostPrivateRelease.API.verify(releaseId, options);
      const { manifest } = readManifest({ releaseId, allowedSigners: allowedSignersOf() });
      const args = releaseDeployArgs(releaseId, { ...options, deployId: manifest.deployId });
      await releaseGroupOf(manifest.deployId);
      logger.info('Private release deploy', {
        releaseId,
        start: args.start,
        skipContentRelease: args.skipContentRelease,
      });
      // The commands of the script run in this operation: none of them opens another.
      const { [OPERATION_ENV]: operationId, ...env } = process.env;
      await runCommand('bash', [nodePath.resolve('deploy/target.sh'), manifest.deployId, 'release-group'], {
        env: {
          ...env,
          DEPLOY_ID: manifest.deployId,
          RELEASE_ID: releaseId,
          RELEASE_OPERATION: operationId ?? '',
          DEPLOY_START: args.start,
          REPLICAS: args.replicas,
          RESTORE_POINT: args.restorePoint,
          RESTORE_POINT_VERIFIED_BY: args.restorePointVerifiedBy,
          DISCARD_LIVE_CHANGES: args.discardLiveChanges,
          DISCARD_REASON: args.discardReason,
          SKIP_CONTENT_RELEASE: args.skipContentRelease ? '1' : '0',
          RUN_QUIET_DEBUG: args.debug ? '1' : '',
        },
        inherit: true,
        disableLog: true,
      });
      return operationId;
    },

    /**
     * Prints a release: its plan and manifest digests and signers, build profile, sources, product checkouts, images,
     * transfers and release groups. `--field <path>` prints one value, e.g. `checkouts`.
     * @param {string} releaseId
     * @param {{field?: string}} [options]
     * @returns {object}
     * @memberof UnderpostPrivateRelease
     */
    show(releaseId, options = {}) {
      const directory = findReleaseDirectory(releaseId);
      if (options.planDocument) {
        const text = fs.readFileSync(nodePath.join(directory, 'plan.json'), 'utf8');
        process.stdout.write(`${PLAN_BEGIN}\n${text}${PLAN_END}\n`);
        return text;
      }
      const allowedSigners = allowedSignersOf();
      const approved = fs.existsSync(nodePath.join(directory, 'plan.json.sig'));
      const { plan, signer: approvedBy } = approved
        ? readPlan({ releaseId, allowedSigners })
        : { plan: fs.readJsonSync(nodePath.join(directory, 'plan.json')), signer: null };
      const sealed = fs.existsSync(nodePath.join(directory, 'manifest.json'))
        ? readManifest({ releaseId, allowedSigners })
        : null;
      const signers =
        approved && options.auth.context.verified.policy
          ? releaseSigners({
              context: options.auth.context,
              operation: 'private-release.show',
              read: {
                directory,
                plan,
                approvedBy,
                ...(sealed ? { manifest: sealed.manifest, signer: sealed.signer } : {}),
              },
              enforce: false,
            }).map(({ document, principal, credentialId, decision, reasons }) => ({
              document,
              principal,
              credentialId,
              decision,
              reasons,
            }))
          : [];
      const view = {
        releaseId,
        deployId: plan.deployId,
        directory,
        plan: { digest: plan.digest, approvedBy, createdAt: plan.createdAt, profile: plan.dependencies.profile },
        manifest: sealed
          ? { digest: sealed.manifest.digest, signedBy: sealed.signer, sealedAt: sealed.manifest.sealedAt }
          : null,
        sources: plan.sources,
        checkouts: releaseCheckoutsDir(directory),
        executionContexts: plan.executionContexts ?? [],
        images: sealed?.manifest.images ?? {},
        transfers: releaseTransfers(directory),
        signers,
        groups: groupsOf(plan.deployId, releaseId).map((group) => ({
          groupId: group.groupId,
          state: groupState(group),
          components: group.components,
          previous: group.previous,
        })),
      };
      if (options.field) return printField(releaseId, view, options.field);
      console.log(JSON.stringify(view, null, 2));
      return view;
    },

    /**
     * Closes the open release group of a release whose run stopped (`deployment group-recover`): failed when nothing
     * irreversible or promoted happened, a rollback to the previous verified group when every promoted component can
     * return, `recovery-required` otherwise.
     * @param {string} releaseId
     * @returns {Promise<object>}
     * @memberof UnderpostPrivateRelease
     */
    async recover(releaseId, options = {}) {
      const { plan } = readPlan({ releaseId, allowedSigners: allowedSignersOf() });
      const [group] = groupsOf(plan.deployId, releaseId);
      if (!group) throw new Error(`${releaseId} has no release group`);
      return Underpost.deployment.groupRecover(group.groupId);
    },

    /**
     * Publishes the private control-plane source from one reviewed commit of this engine checkout: the authority
     * alone runs it, with `--dry-run` first, then `--expect-head` and `--source-commit` from that receipt. `--receipt`
     * writes the receipt to a new file and signs it with the master key (namespace `underpost-control-plane`).
     * @param {{dryRun?: boolean, expectHead?: string, branch?: string, sourceCommit?: string, receipt?: string,
     *   masterKey?: string, run?: Function}} [options]
     * @returns {Promise<object>} The receipt.
     * @memberof UnderpostPrivateRelease
     */
    async publishControlPlane(options = {}) {
      const key = options.receipt ? masterKeyOf(authPaths(), options) : '';
      if (options.receipt) receiptFileOf(options.receipt);
      const published = await publishControlPlaneSource({
        dryRun: options.dryRun,
        expectHead: options.expectHead,
        branch: options.branch,
        sourceCommit: options.sourceCommit,
      });
      // A signed receipt names the policy and catalog it was published under, the authority key and the namespace of
      // its signature, and its UTC time.
      const receipt = options.receipt
        ? {
            ...published,
            policy: { digest: authContext({ run: options.run }).verified.digest ?? '' },
            catalog: catalogDigest(),
            authority: { fingerprint: keyFingerprint(key) },
            signature: { namespace: CONTROL_PLANE_RECEIPT_NAMESPACE },
            signedAt: new Date().toISOString(),
          }
        : published;
      if (options.receipt) {
        fs.writeFileSync(options.receipt, `${JSON.stringify(receipt, null, 2)}\n`, { flag: 'wx' });
        signReleaseFile({ file: options.receipt, key, namespace: CONTROL_PLANE_RECEIPT_NAMESPACE, run: options.run });
      }
      console.log(JSON.stringify(receipt));
      return receipt;
    },

    /**
     * Prints the host report of the rootless builder of this control host: account, id ranges, store, network, limits,
     * egress rule, reachable protected paths and tree areas. Fails when the builder cannot build a release.
     * @returns {{report: object, problems: string[]}}
     * @memberof UnderpostPrivateRelease
     */
    builderCheck() {
      const node = thisNode();
      const report = buildNodeReport({
        node,
        builder: builderAccountOf(),
        engineRoot: process.cwd(),
        catalog: catalogDigest(),
      });
      const capabilities = nodeCapabilitiesOf(readNodeIdentity());
      const problems = [
        ...(capabilities.includes(BUILD_NODE_CAPABILITY)
          ? []
          : [`node ${node} is assigned no ${BUILD_NODE_CAPABILITY}`]),
        ...report.problems,
      ];
      console.log(JSON.stringify({ ...report, problems }, null, 2));
      if (problems.length) throw new Error(`the builder cannot build a release: ${problems.join('; ')}`);
      return { ...report, problems };
    },

    /**
     * Prints every build node candidate of the images of a deployment, ranked as `plan --build-node auto` ranks them:
     * the node, its role, its platform, CPUs, memory and storage above their reserves (the layer cache counts as free
     * storage), and what keeps it from building. `--json` prints the candidates as one document; `--field` prints the named fields.
     * @param {string} deployId
     * @param {{instances?: string, json?: boolean, field?: string}} [options]
     * @returns {Promise<object[]>} The ranked candidates.
     * @memberof UnderpostPrivateRelease
     */
    async builders(deployId, options = {}) {
      const size = (value) => (value === undefined ? undefined : megabytes(value));
      const print = listPrinter({
        columns: {
          node: 'NODE',
          role: 'ROLE',
          platform: 'PLATFORM',
          cpus: 'CPUS',
          memoryBytes: 'MEMORY',
          diskBytes: 'DISK',
          eligibility: 'ELIGIBILITY',
        },
        fields: ['problems', 'availableMemoryBytes', 'reserveBytes', 'freeBytes', 'cacheBytes', 'diskReserveBytes'],
        format: { memoryBytes: size, diskBytes: size },
        field: options.field,
        json: options.json,
      });
      const { candidates } = await buildCandidates(await componentsOf(deployId, parseList(options.instances)));
      const rows = rankCandidates(candidates).map((candidate) => ({
        ...candidate,
        memoryBytes:
          candidate.availableMemoryBytes === undefined
            ? undefined
            : candidate.availableMemoryBytes - candidate.reserveBytes,
        diskBytes:
          candidate.freeBytes === undefined
            ? undefined
            : candidate.freeBytes + candidate.cacheBytes - candidate.diskReserveBytes,
        eligibility: candidate.problems.join('; ') || 'eligible',
      }));
      print(rows);
      return rows;
    },

    /**
     * Removes what no release of a deployment needs on this host: the OCI archives, source packs and checkouts of each
     * release its retention does not keep (active, rollback and incoming stay), and the layer cache of the rootless
     * builder. The signed records of every release stay, so `show` still reads it. It prints one row for each release
     * and one for the layer cache. `--dry-run` measures and removes nothing; `--active-only` keeps the active releases
     * alone.
     * @param {string} deployId
     * @param {{dryRun?: boolean, activeOnly?: boolean, json?: boolean, field?: string}} [options]
     * @returns {Promise<object[]>}
     * @memberof UnderpostPrivateRelease
     */
    async prune(deployId, options = {}) {
      const dryRun = Boolean(options.dryRun);
      const print = listPrinter({
        columns: { releaseId: 'RELEASE', bytes: 'SIZE', result: 'RESULT', reason: 'REASON' },
        fields: ['deployId'],
        format: { bytes: megabytes },
        field: options.field,
        json: options.json,
      });
      const kept = storeRetention({ inUse: podReleaseIds(), activeOnly: Boolean(options.activeOnly) }) ?? new Map();
      const rows = reclaimReleases({ kept, deployId, dryRun });
      const builder = (() => {
        try {
          return builderAccountOf();
        } catch {
          return null;
        }
      })();
      if (builder) {
        const run = builderRunFactory({ builder });
        const row = { deployId, releaseId: 'layer cache', bytes: layerCacheBytes({ builder }), reason: '' };
        const lock = dryRun ? null : await acquireHostLock({ name: BUILDER_LOCK, timeoutMs: 1 });
        if (dryRun) rows.push({ ...row, result: row.bytes ? 'removable' : 'empty' });
        else if (!lock) rows.push({ ...row, result: 'kept', reason: 'an image build runs' });
        else
          try {
            pruneLayerCache(run);
            rows.push({ ...row, result: 'removed' });
          } finally {
            lock.release();
          }
      }
      print(rows);
      return rows;
    },

    /**
     * Installs the tools the build stage needs on this build node, as root: the pinned secret scanner. Each fleet
     * sync runs it on a node that holds `private-release-build`; a host that holds them changes nothing.
     * @returns {{scanner: {version: string, result: string}}}
     * @memberof UnderpostPrivateRelease
     */
    builderSetup() {
      const tools = { scanner: installSecretScanner() };
      logger.info('Release builder tools', tools);
      return tools;
    },

    /**
     * Prints the staging evidence of the deployer as JSON. With no `--audit`: the audit policy to enable on the
     * staging cluster. With `--audit <log> --namespace <ns>`: the permission matrix of the deployer calls, its
     * problems, and when there is none the Role and RoleBinding of each stage, the admission policy of the namespace,
     * the `kubectl auth can-i` checks and the admission probes. It changes nothing.
     * @param {{audit?: string, namespace?: string, allowServiceAccounts?: string, allowSecrets?: string}} options
     * @returns {object}
     * @memberof UnderpostPrivateRelease
     */
    deployerEvidence(options = {}) {
      const auditPolicy = stagingAuditPolicy();
      if (!options.audit) {
        console.log(JSON.stringify({ auditPolicy }, null, 2));
        return { auditPolicy };
      }
      const { namespace } = options;
      if (!namespace) throw new Error('deployer-evidence --audit needs --namespace <deployment namespace>');
      const serviceAccounts = parseList(options.allowServiceAccounts);
      const secrets = parseList(options.allowSecrets);
      const matrix = permissionMatrix({ audit: fs.readFileSync(options.audit, 'utf8'), namespace });
      const problems = matrixProblems(matrix, namespace);
      if (!serviceAccounts.length)
        problems.push('name the ServiceAccounts of the release pods: --allow-service-accounts');
      const evidence = { auditPolicy, matrix, problems };
      if (!problems.length) {
        evidence.access = Object.fromEntries(
          ['deploy', 'recover'].map((identity) => {
            const access = deployerRole(matrix, { namespace, identity });
            return [identity, { ...access, canI: canIChecks(access, { namespace, identity }) }];
          }),
        );
        evidence.admission = admissionPolicy({ namespace, serviceAccounts, secrets });
        evidence.probes = admissionProbes({ namespace, serviceAccounts });
      }
      console.log(JSON.stringify(evidence, null, 2));
      if (problems.length) throw new Error(`the deployer evidence has ${problems.length} problems: no Role is derived`);
      return evidence;
    },

    /**
     * Prints the state of a release on this control host: the stages done, each operation with its state and its
     * release group, and what a resume does next. It reads only: it renews, starts and stops nothing.
     * @param {string} releaseId
     * @param {{json?: boolean}} [options]
     * @returns {object}
     * @memberof UnderpostPrivateRelease
     */
    status(releaseId, options = {}) {
      const status = releaseStatus(releaseId);
      if (options.json) {
        console.log(JSON.stringify(status, null, 2));
        return status;
      }
      const stages = Object.entries(status.progress).map(([stage, done]) => `${stage} ${done ? 'done' : 'pending'}`);
      console.log(`${releaseId} of ${status.deployId} on ${status.controlNode}, build node ${status.buildNode}`);
      console.log(`plan ${status.planDigest}: ${stages.join(', ')}`);
      listPrinter({
        columns: {
          operationId: 'OPERATION',
          stage: 'STAGE',
          stageAttempt: 'ATTEMPT',
          state: 'STATE',
          startedAt: 'STARTED',
          updatedAt: 'UPDATED',
          deploymentGroupId: 'GROUP',
          error: 'ERROR',
        },
      })(status.operations);
      console.log(`resume: ${status.resume.outcome}: ${status.resume.reason}`);
      return status;
    },

    /**
     * Prints the log of an operation of a release from a byte offset (`--from`, 0 by default) until it ends, then its
     * result: the newest operation, or `--operation <id>`. An operation that ended prints its log and result at once.
     * `--json` prints one line per chunk with its offset. It reads only.
     * @param {string} releaseId
     * @param {{operation?: string, from?: string, json?: boolean}} [options]
     * @returns {Promise<object>} The record.
     * @memberof UnderpostPrivateRelease
     */
    async follow(releaseId, options = {}) {
      const directory = findReleaseDirectory(releaseId);
      const operationId = options.operation || releaseOperations(directory)[0]?.operationId;
      if (!operationId) throw new Error(`${releaseId} has no operation to follow`);
      return followToEnd(directory, operationId, { from: Number(options.from ?? 0), json: Boolean(options.json) });
    },

    /**
     * Stops an open operation of a release (`--operation <id>`): each of its processes receives SIGTERM and ends its
     * steps; the deploy records its release group as it does at any failure. Ctrl-C never cancels.
     * @param {string} releaseId
     * @param {{operation?: string}} [options]
     * @returns {object} The record.
     * @memberof UnderpostPrivateRelease
     */
    cancel(releaseId, options = {}) {
      if (!options.operation) throw new Error('cancel needs --operation <id>: read it with private-release status');
      const record = cancelOperation(findReleaseDirectory(releaseId), options.operation);
      logger.info(OPEN_STATES.includes(record.state) ? 'Release operation stopping' : 'Release operation ended', {
        operationId: record.operationId,
        stage: record.stage,
        state: record.state,
      });
      return record;
    },

    /**
     * Commander action: `private-release <operation> [subject]`.
     * @param {string} operation
     * @param {string} [subject]
     * @param {object} [options]
     * @returns {Promise<*>}
     * @memberof UnderpostPrivateRelease
     */
    async callback(operation, subject, options = {}) {
      const { API } = UnderpostPrivateRelease;
      const operations = {
        plan: API.plan,
        approve: API.approve,
        bundle: API.bundle,
        acquire: API.acquire,
        'prepare-context': API.prepareContext,
        dependencies: API.dependencies,
        build: API.build,
        transfer: API.transfer,
        verify: API.verify,
        'host-operation': API.hostOperation,
        deploy: API.deploy,
        show: API.show,
        status: API.status,
        follow: API.follow,
        cancel: API.cancel,
        resume: () => {
          throw new Error('resume runs on the workstation: add --node, --deploy-id and --expect-plan');
        },
        recover: API.recover,
        'publish-control-plane': (_, opts) => API.publishControlPlane(opts),
        builders: API.builders,
        prune: API.prune,
        'builder-check': () => API.builderCheck(),
        'builder-setup': () => API.builderSetup(),
        'deployer-evidence': (_, opts) => API.deployerEvidence(opts),
      };
      if (!operations[operation])
        throw new Error(`Unknown private-release operation "${operation}": use ${Object.keys(operations).join(', ')}`);
      if (!UNBOUND_OPERATIONS.includes(operation) && !subject)
        throw new Error(`private-release ${operation} needs a subject`);
      if (
        options.field &&
        !['show', 'builders', 'prune'].includes(operation) &&
        !(options.node && ['plan', 'approve'].includes(operation))
      )
        throw new Error('--field prints values of show, builders and prune, or of plan and approve with --node');
      if (options.node) {
        if (operation === 'deploy') return dispatchDeploy(subject, options);
        if (operation === 'resume') return resumeRelease(subject, options);
        if (RELEASE_OPERATION_STAGES[operation])
          return operationRequest({ node: options.node, args: releaseOperationArgs(operation, subject, options) });
        return dispatchStage(operation, subject, options);
      }
      if (options.expectPlan && !['plan', ...UNBOUND_OPERATIONS].includes(operation))
        assertExpectedPlan(subject, options.expectPlan);
      const auth = gate(operation, subject, options);
      if (SUPERVISED_STAGES.includes(operation))
        return superviseStage(operation, subject, { ...options, auth }, () =>
          operations[operation](subject, { ...options, auth }),
        );
      return operations[operation](subject, { ...options, auth });
    },
  };
}

export default UnderpostPrivateRelease;
export {
  UnderpostPrivateRelease,
  authorizationOf,
  componentsOf,
  receiptFileOf,
  releaseDeployArgs,
  resumeRelease,
  sendImageRequest,
  verificationReport,
};
