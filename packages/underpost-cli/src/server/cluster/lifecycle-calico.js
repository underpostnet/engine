/**
 * The Calico stage of a cluster lifecycle plan: it upgrades a Calico that the Tigera operator installed to a pinned
 * release. The release table holds the Kubernetes range each Calico minor is tested with, and for each release the
 * stage installs the operator version and the SHA-256 of its manifests. The node downloads each manifest, checks its
 * digest, then applies it server-side: the custom resource definitions first, the operator after them. The stage
 * keeps the Installation resource as it is, and never downgrades. Typha of 3.32 refuses an older calico-node, so an
 * upgrade across 3.32 holds Typha until each calico-node is new.
 * @module packages/underpost-cli/src/server/cluster/lifecycle-calico.js
 * @namespace ClusterLifecycleCalico
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import nodePath from 'node:path';
import { cidrContains } from '../provisioning/management-address.js';
import { backupStepOf } from './lifecycle-maintenance.js';
import {
  ADMIN_CONF,
  backupOf,
  compareVersions,
  imageTagOf,
  isReady,
  kubectl,
  kubectlJson,
  minorOf,
  quiet,
  refusal,
  required,
  settled,
} from './lifecycle-step.js';

const CALICO_SOURCE = 'https://raw.githubusercontent.com/projectcalico/calico';
const CRDS = 'operator-crds.yaml';
const OPERATOR = 'tigera-operator.yaml';
/** The first Calico whose Typha refuses an older calico-node, and which enforces no AdminNetworkPolicy. */
const STRICT_TYPHA = '3.32.0';
/** The first Calico that has no FIPS images. */
const NO_FIPS = '3.33.0';
/** The annotation that keeps the Tigera operator from changing an object. */
const OPERATOR_IGNORE = 'unsupported.operator.tigera.io/ignore';
const TYPHA = Object.freeze({ namespace: 'calico-system', name: 'calico-typha' });
/** The polls of five seconds that the rollout of a release gets. */
const ROLLOUT_TRIES = 120;
/** The characters of the reason that a component gives. */
const REASON_LENGTH = 300;

/**
 * Each Calico minor release: the Kubernetes minor releases it is tested with (the requirements page of the release),
 * and the one release the stage installs, when its manifests are pinned. `from` is the oldest minor release that can
 * move to it.
 * @constant
 * @memberof ClusterLifecycleCalico
 */
const CALICO_RELEASES = Object.freeze({
  3.29: { kubernetes: ['1.29', '1.32'] },
  '3.30': { kubernetes: ['1.31', '1.35'] },
  3.31: {
    kubernetes: ['1.32', '1.35'],
    version: '3.31.7',
    operator: 'v1.40.15',
    manifests: {
      [CRDS]: '380414d5756e9a1af29ddb1ad70cada07aa344ae7a2680ba7355248621f8adbf',
      [OPERATOR]: '092c10b3d0cb73617aca51367ca59755348f4647e6d2e63fa4e5b81266203214',
    },
  },
  3.32: {
    kubernetes: ['1.34', '1.36'],
    version: '3.32.4',
    operator: 'v1.42.8',
    manifests: {
      [CRDS]: 'fdbd28647e516b895e36c4360467593e9b3d730e3fce1a855d203a0b8d9a281c',
      [OPERATOR]: 'f0b81283d3900bce30ffb9fb9ff068e2c9f72da66ae6ba50411271637b8d852f',
    },
  },
  3.33: {
    kubernetes: ['1.35', '1.37'],
    from: '3.31',
    version: '3.33.1',
    operator: 'v1.44.1',
    manifests: {
      [CRDS]: 'bf24f4d32cbbfe2f8c418e88bcbe5699917c5aaa2e91161747a186e0731a74ba',
      [OPERATOR]: '45b60c303e2f00c94bf742fe198a83c435157cd7be3e064cae153afae6d54694',
    },
  },
});

/** The releases the stage installs, oldest first. */
const PINNED_RELEASES = Object.freeze(
  Object.values(CALICO_RELEASES)
    .filter(({ version }) => version)
    .sort((a, b) => compareVersions(a.version, b.version)),
);

/**
 * Why a Calico version is out of range of a Kubernetes minor release; empty when it is tested with it.
 * @param {string} calico
 * @param {string} minor - A Kubernetes `1.<minor>`.
 * @returns {string}
 * @memberof ClusterLifecycleCalico
 */
const calicoRangeProblem = (calico, minor) => {
  const range = CALICO_RELEASES[minorOf(calico)]?.kubernetes;
  if (!range) return `Calico ${calico || 'is not found and'} has no recorded Kubernetes range`;
  return compareVersions(minor, range[0]) < 0 || compareVersions(minor, range[1]) > 0
    ? `Calico ${calico} is tested with Kubernetes ${range[0]} to ${range[1]}, not ${minor}`
    : '';
};

/** The tested range of a Calico version, as a plan shows it. */
const calicoRangeText = (calico) => {
  const range = CALICO_RELEASES[minorOf(calico)]?.kubernetes;
  return range ? `tested with Kubernetes ${range.join(' to ')}` : 'no recorded Kubernetes range';
};

/** The calico-node DaemonSet of the cluster, or null. The Tigera operator labels its pods, not the DaemonSet. */
const calicoNodeOf = (run) =>
  (kubectlJson(run, ['get', 'daemonsets', '-A']).items ?? []).find(({ metadata }) => metadata.name === 'calico-node') ??
  null;

/** The version of a calico-node DaemonSet, or empty. */
const calicoVersionOf = (daemonSet) =>
  daemonSet ? imageTagOf(daemonSet.spec.template.spec.containers[0].image).replace(/^v/, '') : '';

/** A kubectl read that answers null for an object or a kind the cluster does not have. */
const optionalJson = (run, args) => {
  const answer = run('kubectl', ['--kubeconfig', ADMIN_CONF, ...args, '-o', 'json'], quiet);
  return answer.code === 0 ? JSON.parse(`${answer.stdout}`) : null;
};

const operatorTagOf = (run) =>
  imageTagOf(
    optionalJson(run, ['-n', 'tigera-operator', 'get', 'deployment', 'tigera-operator'])?.spec?.template?.spec
      ?.containers?.[0]?.image,
  );

/** Why a component of the Tigera operator is not settled, with its reason; empty when each one is available. */
const componentProblemsOf = (run) => {
  const items = optionalJson(run, ['get', 'tigerastatuses.operator.tigera.io'])?.items ?? [];
  if (!items.length) return ['the Tigera operator reports no component'];
  return items.flatMap(({ metadata, status }) => {
    const active = (type) =>
      (status?.conditions ?? []).find((condition) => condition.type === type && condition.status === 'True');
    for (const type of ['Degraded', 'Progressing']) {
      const condition = active(type);
      if (!condition) continue;
      const reason = `${condition.message ?? ''}`.trim().replace(/\s+/g, ' ').slice(0, REASON_LENGTH);
      return [`Calico component ${metadata.name} is ${type.toLowerCase()}${reason ? `: ${reason}` : ''}`];
    }
    return active('Available') ? [] : [`Calico component ${metadata.name} is not available`];
  });
};

/** The names of the objects of a kind; empty for a kind the cluster does not have. */
const namesOf = (run, kind) => (optionalJson(run, ['get', kind])?.items ?? []).map(({ metadata }) => metadata.name);

/**
 * The Calico facts of the control plane: the version of calico-node and of the operator, the state of each component,
 * its address pools, and what a newer release does not support. It reads only.
 * @param {{run: Function}} params
 * @returns {{version: string, operator: string, nativeDefinitions: boolean, fips: boolean, adminPolicies: string[],
 *   pools: string[], problems: string[]}}
 * @memberof ClusterLifecycleCalico
 */
const calicoFactsOf = ({ run }) => ({
  version: calicoVersionOf(calicoNodeOf(run)),
  operator: operatorTagOf(run),
  nativeDefinitions: Boolean(optionalJson(run, ['get', 'customresourcedefinition', 'tiers.projectcalico.org'])),
  fips: (optionalJson(run, ['get', 'installations.operator.tigera.io'])?.items ?? []).some(
    ({ spec }) => spec?.fipsMode === 'Enabled',
  ),
  adminPolicies: ['adminnetworkpolicies', 'baselineadminnetworkpolicies'].flatMap((kind) =>
    namesOf(run, `${kind}.policy.networking.k8s.io`),
  ),
  pools: (optionalJson(run, ['get', 'ippools.crd.projectcalico.org'])?.items ?? []).map(({ spec }) => spec.cidr),
  problems: componentProblemsOf(run),
});

/** Why a pinned release is no target of the running Calico and Kubernetes; empty when it is one. */
const releaseProblem = ({ version, from }, { current, kubernetes }) => {
  if (compareVersions(version, current) <= 0) return `Calico ${version} is not newer than ${current}: no downgrade`;
  if (from && compareVersions(minorOf(current), from) < 0)
    return `Calico ${version} upgrades Calico ${from} or newer, not ${current}`;
  return calicoRangeProblem(version, kubernetes);
};

/** The release a target selects, why it selects none, and what limits `latest`. */
const releaseOf = ({ target, ...running }) => {
  if (target !== 'latest') {
    const release = PINNED_RELEASES.find(({ version }) => version === target);
    const problem = release
      ? releaseProblem(release, running)
      : `Calico ${target} has no pinned manifests: ${PINNED_RELEASES.map(({ version }) => version).join(', ')}`;
    return problem ? { blockers: [problem] } : { release };
  }
  const newer = PINNED_RELEASES.filter(({ version }) => compareVersions(version, running.current) > 0);
  const release = newer.filter((candidate) => !releaseProblem(candidate, running)).at(-1);
  const next = newer.find(({ version }) => !release || compareVersions(version, release.version) > 0);
  return { release, limits: next ? [releaseProblem(next, running)] : [] };
};

/** Why the cluster can not take a release that it can reach by version. */
const supportProblemsOf = ({ facts, release, crosses }) => [
  ...facts.problems.map((problem) => `${problem}: Calico must be settled before its upgrade`),
  ...(facts.nativeDefinitions
    ? ['the cluster serves native projectcalico.org/v3 definitions: the pinned manifests are the v1 ones']
    : []),
  ...(crosses(STRICT_TYPHA)
    ? facts.adminPolicies.map(
        (name) => `Calico ${release.version} does not enforce AdminNetworkPolicy ${name}: use a ClusterNetworkPolicy`,
      )
    : []),
  ...(crosses(NO_FIPS) && facts.fips ? [`Calico ${release.version} has no FIPS mode: disable it first`] : []),
];

/**
 * The Calico stage of a plan: a backup of the control plane, then the upgrade to one pinned release that is tested
 * with the running Kubernetes.
 * @param {{target: string, facts: object, apiServer: string, control: object, inventory: object[]}} params -
 *   `target`: `latest` or a pinned version of {@link CALICO_RELEASES}; `facts`: {@link calicoFactsOf}; `control`:
 *   the inventory of the control plane; `inventory`: the inventory of each node.
 * @returns {{stage: object|null, blockers: string[], warnings: string[], interruptions: string[],
 *   components: object[]}}
 * @memberof ClusterLifecycleCalico
 */
const calicoStageOf = ({ target, facts, apiServer, control, inventory }) => {
  const empty = { stage: null, blockers: [], warnings: [], interruptions: [], components: [] };
  if (!facts?.version || !facts.operator)
    return {
      ...empty,
      blockers: [
        `no Tigera operator runs Calico (calico-node ${facts?.version || 'not found'}, tigera-operator ` +
          `${facts?.operator || 'not found'}): the stage upgrades an operator installation only`,
      ],
    };
  const {
    release,
    blockers = [],
    limits = [],
  } = releaseOf({ target, current: facts.version, kubernetes: minorOf(apiServer) });
  const warnings = [
    ...limits.map((limit) => `no newer Calico: ${limit}`),
    ...facts.pools.flatMap((cidr) =>
      inventory
        .filter(({ managementHost }) => cidrContains(cidr, managementHost))
        .map(
          ({ nodeId, managementHost }) =>
            `the Calico pool ${cidr} contains ${managementHost} of ${nodeId}: Calico does not support that overlap, ` +
            'and releases before 3.32.2 can lose the route to the node',
        ),
    ),
  ];
  if (!release) return { ...empty, blockers, warnings };
  const crosses = (version) =>
    compareVersions(facts.version, version) < 0 && compareVersions(release.version, version) >= 0;
  const problems = supportProblemsOf({ facts, release, crosses });
  if (problems.length) return { ...empty, blockers: problems, warnings };
  const held = crosses(STRICT_TYPHA);
  const nodes = control.controlPlane.nodes.map(({ name }) => name);
  const typhaStep = (id, hold) => ({
    id,
    kind: 'calico-typha',
    node: control.nodeId,
    args: { hold, version: release.version, nodes },
    before: { held: !hold },
    after: { held: hold },
  });
  return {
    stage: {
      id: 'calico',
      kind: 'calico',
      from: facts.version,
      to: release.version,
      steps: [
        backupStepOf({ prefix: 'calico', control: control.nodeId, kubernetesNodeName: control.kubernetesNodeName }),
        ...(held ? [typhaStep('calico-typha-hold', true)] : []),
        {
          id: 'calico-upgrade',
          kind: 'calico-upgrade',
          node: control.nodeId,
          args: {
            version: release.version,
            manifests: [CRDS, OPERATOR].map((name) => ({
              name,
              url: `${CALICO_SOURCE}/v${release.version}/manifests/${name}`,
              sha256: release.manifests[name],
            })),
            typhaHeld: held,
            nodes,
          },
          before: { operator: facts.operator },
          after: { operator: release.operator },
        },
        ...(held ? [typhaStep('calico-typha-release', false)] : []),
      ],
    },
    blockers: [],
    warnings,
    interruptions: [
      'calico-node restarts on one node at a time: running pods keep their network, a new pod waits for it',
    ],
    components: [
      { name: 'calico', from: facts.version, to: release.version, reason: calicoRangeText(release.version) },
      {
        name: 'tigera-operator',
        from: facts.operator,
        to: release.operator,
        reason: `the manifests of Calico ${release.version}, pinned by SHA-256`,
      },
    ],
  };
};

const digestOf = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** Downloads a pinned manifest beside the backups of its step; a file of another digest never stays. */
const manifestOf = ({ name, url, sha256 }, { id, run, directory }) => {
  const file = nodePath.join(directory, `${id}.${name}`);
  if (fs.existsSync(file) && digestOf(file) === sha256) return file;
  const staged = `${file}.tmp`;
  try {
    required(run, 'curl', ['-fsSL', '--proto', '=https', '--retry', '3', '--max-time', '300', '-o', staged, url]);
    const found = digestOf(staged);
    if (found !== sha256) throw refusal(`${url} has SHA-256 ${found}, not the pinned ${sha256}: nothing is applied`);
    fs.renameSync(staged, file);
  } finally {
    fs.rmSync(staged, { force: true });
  }
  return file;
};

/** Why calico-node of a release is not rolled out to each node; empty when it is. */
const rolloutProblemsOf = (run, { version, nodes }) => {
  const daemonSet = calicoNodeOf(run);
  const running = calicoVersionOf(daemonSet);
  if (running !== version) return [`calico-node is ${running || 'absent'}, not ${version}`];
  const {
    desiredNumberScheduled: desired = 0,
    updatedNumberScheduled: updated = 0,
    numberReady: ready = 0,
  } = daemonSet.status ?? {};
  if (!desired || updated < desired || ready < desired)
    return [`calico-node ${version} is updated on ${updated} and ready on ${ready} of ${desired} nodes`];
  const registered = kubectlJson(run, ['get', 'nodes']).items ?? [];
  return nodes
    .filter((name) => !isReady(registered.find(({ metadata }) => metadata.name === name)))
    .map((name) => `node ${name} is not Ready`);
};

/** Why a release is not complete: its calico-node, or a component of the operator. */
const releaseProblemsOf = (run, args) => [...rolloutProblemsOf(run, args), ...componentProblemsOf(run)];

/** True when the Tigera operator leaves Typha as it is. */
const typhaHeldOf = (run) =>
  kubectlJson(run, ['-n', TYPHA.namespace, 'get', 'deployment', TYPHA.name]).metadata.annotations?.[OPERATOR_IGNORE] ===
  'true';

/**
 * The Calico step kinds, as the executor of the control plane runs them.
 * @constant
 * @memberof ClusterLifecycleCalico
 */
const CALICO_STEPS = Object.freeze({
  'calico-typha': Object.freeze({
    control: true,
    observe: (step, { run }) => ({ held: typhaHeldOf(run) }),
    apply: ({ args }, { run }) => {
      const value = args.hold ? [`${OPERATOR_IGNORE}=true`, '--overwrite'] : [`${OPERATOR_IGNORE}-`];
      kubectl(run, ['-n', TYPHA.namespace, 'annotate', 'deployment', TYPHA.name, ...value]);
    },
    verify: ({ args }, { run }) => (args.hold ? [] : settled(run, () => releaseProblemsOf(run, args), ROLLOUT_TRIES)),
  }),
  'calico-upgrade': Object.freeze({
    control: true,
    reapply: true,
    observe: (step, { run }) => ({ operator: operatorTagOf(run) }),
    backup: ({ id }, { run, directory }) =>
      [
        ['installation', ['get', 'installations.operator.tigera.io']],
        ['operator', ['-n', 'tigera-operator', 'get', 'deployment', 'tigera-operator']],
      ].map(([name, args]) =>
        backupOf({ directory, name: `${id}.${name}.json`, data: kubectl(run, [...args, '-o', 'json']) }),
      ),
    apply: ({ id, args }, { run, directory }) => {
      const files = args.manifests.map((manifest) => manifestOf(manifest, { id, run, directory }));
      for (const file of files) kubectl(run, ['apply', '--server-side', '--force-conflicts', '-f', file]);
    },
    // A held Typha can keep its component from settling: the components count after the release.
    verify: ({ args }, { run }) =>
      settled(run, () => (args.typhaHeld ? rolloutProblemsOf : releaseProblemsOf)(run, args), ROLLOUT_TRIES),
  }),
});

export {
  CALICO_RELEASES,
  CALICO_STEPS,
  calicoFactsOf,
  calicoNodeOf,
  calicoRangeProblem,
  calicoRangeText,
  calicoStageOf,
  calicoVersionOf,
  componentProblemsOf,
};
