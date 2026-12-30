/**
 * The actions of the root-owned executor (`executor.js`): the only requests a service key reaches on a node. Each
 * action has an argument check, the operations it is and their scope. `status` is the one action without a signed
 * request: it reads the identity of the node and of the account. It imports no package, so every sender (the root
 * workstation, a CI runner, a job image) builds a request with this table.
 * @module packages/underpost-cli/src/server/auth/executor-actions.js
 * @namespace AuthExecutorActions
 */

import crypto from 'node:crypto';

const REPOSITORY = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const DEPLOY_ID = /^dd-[a-z0-9]+(-[a-z0-9]+)*$/;
const DEPLOYMENT_ID = /^dep-[0-9]{8}T[0-9]{9}Z-[0-9a-f]{6}$/;
const RELEASE_ID = /^rel-[0-9]{8}T[0-9]{9}Z-[0-9a-f]{6}$/;
const OPERATION_ID = /^op-[0-9]{8}T[0-9]{9}Z-[0-9a-f]{6}$/;
const INSTANCE_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const RESTORE_POINT = /^[A-Za-z0-9_.:/@-]{1,200}$/;
const CONTENT_RELEASE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Why live changes stop serving: one word of a Release Job command line, which may hold spaces. */
const DISCARD_REASON = /^[A-Za-z0-9._:/=,@+ ][A-Za-z0-9._:/=,@+ -]{0,199}$/;

/**
 * The access inventory of a node, read-only: checkouts, boot, login keys by fingerprint, sudo rules, accounts and
 * groups, sshd, kubeconfigs, units, crontabs, and each place that holds a GitHub credential, by path only. It prints
 * no key and no credential value.
 */
const ACCESS_INVENTORY = String.raw`set -u
echo "hostname $(hostname)"
echo "boot $(cat /proc/sys/kernel/random/boot_id)"
for dir in /home/dd/engine /home/dd/engine/engine-private; do
  [ -d "$dir/.git" ] || continue
  echo "checkout $dir $(git -c safe.directory='*' -C "$dir" rev-parse HEAD) owner=$(stat -c %U "$dir")"
  git -c safe.directory='*' -C "$dir" config --get-regexp '^remote\..*\.url$' 2> /dev/null | grep -q '://[^/]*@' &&
    echo "credential remote-url $dir"
  git -c safe.directory='*' -C "$dir" config --get-regexp '^http\..*\.extraheader$' > /dev/null 2>&1 &&
    echo "credential extraheader $dir"
done
for file in /root/.ssh/authorized_keys /home/*/.ssh/authorized_keys; do
  [ -f "$file" ] || continue
  ssh-keygen -l -E sha256 -f "$file" 2> /dev/null | awk -v f="$file" '{ print "key " f " " $2 }'
done
sshd -T 2> /dev/null | awk '$1 ~ /^(permitrootlogin|passwordauthentication|authorizedkeysfile)$/ { print "sshd " $0 }'
for rule in /etc/sudoers /etc/sudoers.d/*; do
  [ -f "$rule" ] && grep -hv '^\s*\(#\|$\|Defaults\)' "$rule" | sed "s|^|sudoers $rule: |"
done
getent group wheel | sed 's/^/group /'
awk -F: '$3 >= 1000 && $3 < 60000 { print $1 }' /etc/passwd | while read -r account; do
  echo "account $account $(id -nG "$account" | tr ' ' ,)"
done
grep -h 'NOPASSWD' /etc/sudoers /etc/sudoers.d/* 2> /dev/null | grep -v '^\s*#' | awk '$1 !~ /^%/ { print $1 }' | sort -u |
  while read -r account; do
    sudo -l -U "$account" 2> /dev/null | grep -E '^\s+\(' | sed "s|^\s*|sudo-l $account: |"
  done
echo "rootfs $(findmnt -n -o FSTYPE /)"
[ ! -d /etc/cloud/cloud.cfg.d ] || echo "cloud-init $(find /etc/cloud/cloud.cfg.d -maxdepth 1 -type f -printf '%f ')"
for config in /root/.kube/config /home/*/.kube/config /etc/kubernetes/admin.conf /etc/kubernetes/super-admin.conf; do
  [ -f "$config" ] && echo "kubeconfig $config $(stat -c '%U %a' "$config")"
done
ls /etc/systemd/system/underpost-*.service 2> /dev/null | sed 's/^/unit /'
for user in root $(ls /home); do crontab -l -u "$user" 2> /dev/null | grep -v '^\s*#' | sed "s/^/cron $user: /"; done
[ ! -e /etc/underpost/secrets/github/release-read ] ||
  echo "credential release-read /etc/underpost/secrets/github/release-read $(stat -c '%U %a' /etc/underpost/secrets/github/release-read)"
for file in /etc/underpost/secrets/host.env /usr/lib/node_modules/underpost/.env /usr/local/lib/node_modules/underpost/.env   /root/.config/underpost/.env /home/*/.config/underpost/.env /home/dd/engine/.env; do
  [ -f "$file" ] && grep -qE '^\s*(export\s+)?(GITHUB_TOKEN|GH_TOKEN)\s*=\s*[^[:space:]#]' "$file" &&
    echo "credential env $file $(stat -c '%U %a' "$file")"
done
for file in /root/.git-credentials /home/*/.git-credentials /root/.config/gh/hosts.yml /home/*/.config/gh/hosts.yml; do
  [ -f "$file" ] && echo "credential login $file"
done
true`;

/** The hardware of a node or of a VM for its MAAS machine, read-only: one `<name> <value>` line for each value. */
const HARDWARE_INVENTORY = String.raw`set -u
. /etc/os-release
echo "os $NAME"
echo "release $VERSION_ID"
echo "kernel $(uname -m)"
echo "cpus $(nproc --all)"
echo "cpu $(lscpu | sed -n 's/^Model name: *//p' | head -n 1)"
echo "cpu-khz $(cat /sys/devices/system/cpu/cpu0/cpufreq/cpuinfo_max_freq 2> /dev/null)"
memory=$(lsmem -b --summary=only 2> /dev/null | sed -n 's/^Total online memory: *//p')
[ -n "$memory" ] || memory=$(awk '$1 == "MemTotal:" { print $2 * 1024 }' /proc/meminfo)
echo "memory $memory"
for name in sys_vendor product_name product_version product_serial product_uuid; do
  echo "$name $(cat "/sys/class/dmi/id/$name" 2> /dev/null)"
done
echo "disks $(lsblk -J -b -d -o NAME,SIZE,MODEL,SERIAL,ROTA,RM,RO,TYPE,TRAN | tr -d '\n')"
echo "links $(ip -j address show)"`;

/** The fixed diagnostics of a node, by name: no request text enters them. */
const DIAGNOSTICS = Object.freeze({
  cpu: 'ps aux --sort=-%cpu | head -n 10',
  memory: 'ps aux --sort=-%mem | head -n 10',
  disk: 'df -h / && du -sh /var/log/* 2>/dev/null | sort -rh | head -n 10',
  network: 'ss -tunp state established | head -n 20 && cat /proc/net/dev',
  access: ACCESS_INVENTORY,
  hardware: HARDWARE_INVENTORY,
});

/** The operation of a diagnostic: the access inventory is read by the fleet authority only. */
const diagnosticOperation = (name) => (name === 'access' ? 'host.access.read' : 'host.diagnose');

const NAME = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const PROBE_TARGET = /^[A-Za-z0-9.:/_-]{1,253}$/;

/**
 * The API path of one Blackbox Exporter probe, through the service proxy of the API server.
 * @param {{namespace: string, service: string, port: number, module: string, target: string}} probe
 * @returns {string}
 * @memberof AuthExecutorActions
 */
const probePath = ({ namespace, service, port, module, target }) =>
  `/api/v1/namespaces/${namespace}/services/${service}:${port}/proxy/probe` +
  `?module=${encodeURIComponent(module)}&target=${encodeURIComponent(target)}`;

/** The operations the CD target script runs as, by lifecycle operation. */
const TARGET_OPERATIONS = Object.freeze({ deploy: 'run.deploy', init: 'run.sync', 'sync-deploy': 'run.sync' });

/** The operations the deploy of one instance family runs as: its rollout and its promotion. */
const INSTANCE_OPERATIONS = Object.freeze(['run.instance', 'run.instance-promote']);

/** Why the optional source channel and pod count of a deploy are invalid. */
const rolloutProblems = (args) => [
  ...(args.sourceChannel !== undefined && !['private', 'public'].includes(args.sourceChannel)
    ? ['sourceChannel is private or public']
    : []),
  ...(args.replicas !== undefined && !/^([1-9][0-9]?)?$/.test(`${args.replicas}`)
    ? ['replicas is empty or a count from 1 to 99']
    : []),
];

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** Why a value is not an object of exactly these keys. */
const shapeProblems = (label, value, keys) => {
  if (!isObject(value)) return [`${label} is no object`];
  const extra = Object.keys(value).filter((key) => !keys.includes(key));
  return extra.length ? [`${label} has unknown fields: ${extra.join(', ')}`] : [];
};

/** The largest Git bundle of one checkout a `deployment-set` request carries. */
const SOURCE_BUNDLE_LIMIT = 4 * 1024 ** 3;

/** A checkout of a deployment set: one commit of a branch, and the Git bundle in the body that holds it. */
const checkoutProblems = (label, value) => {
  const problems = shapeProblems(label, value, ['repository', 'branch', 'commit', 'bundle']);
  if (problems.length) return problems;
  if (!REPOSITORY.test(`${value.repository}`)) problems.push(`${label}.repository is no <owner>/<name>`);
  if (!BRANCH.test(`${value.branch}`) || `${value.branch}`.includes('..')) problems.push(`${label}.branch is invalid`);
  if (!COMMIT.test(`${value.commit}`)) problems.push(`${label}.commit is no full commit id`);
  const bundle = shapeProblems(`${label}.bundle`, value.bundle, ['size', 'sha256', 'basis']);
  if (bundle.length) return [...problems, ...bundle];
  if (!Number.isInteger(value.bundle.size) || value.bundle.size < 1 || value.bundle.size > SOURCE_BUNDLE_LIMIT)
    problems.push(`${label}.bundle.size is no size of 1 to ${SOURCE_BUNDLE_LIMIT} bytes`);
  if (!DIGEST.test(`${value.bundle.sha256}`)) problems.push(`${label}.bundle.sha256 is no sha256 digest`);
  if (value.bundle.basis !== null && !COMMIT.test(`${value.bundle.basis}`))
    problems.push(`${label}.bundle.basis is no full commit id or null`);
  return problems;
};

const policyProblems = (label, value) => {
  const problems = shapeProblems(label, value, ['revision', 'digest']);
  if (problems.length) return problems;
  if (!Number.isInteger(value.revision) || value.revision < 1) problems.push(`${label}.revision is invalid`);
  if (!DIGEST.test(`${value.digest}`)) problems.push(`${label}.digest is no sha256 digest`);
  return problems;
};

/**
 * The stages a private-release runner runs, in order, each with the operation the control node decides. `transfer`
 * sends one `image-import` request per image and workload node. `deploy` is no runner stage: it is the `release-deploy`
 * action of the root binding of the control node (ADR 0035).
 */
const PRIVATE_RELEASE_STAGES = Object.freeze({
  plan: 'private-release.plan',
  show: 'private-release.show',
  approve: 'private-release.record-approval',
  acquire: 'private-release.acquire',
  'prepare-context': 'private-release.prepare-context',
  dependencies: 'private-release.dependencies',
  build: 'private-release.build',
  transfer: 'private-release.transfer',
  verify: 'private-release.verify',
});

/** The largest image archive an `image-import` request streams. */
const IMAGE_ARCHIVE_LIMIT = 8 * 1024 ** 3;

/**
 * The fields of an `image-import` request: one image of one approved release for one workload node. `vm`: the VM of
 * the hypervisor that takes the image; empty for the node itself.
 */
const IMAGE_IMPORT_FIELDS = Object.freeze([
  'releaseId',
  'deployId',
  'approvalDigest',
  'component',
  'reference',
  'digest',
  'sha256',
  'size',
  'platform',
  'vm',
]);

/** Why the arguments of an `image-import` request are invalid. */
const imageImportProblems = (args) => {
  const problems = shapeProblems('args', args, IMAGE_IMPORT_FIELDS);
  if (problems.length) return problems;
  const missing = IMAGE_IMPORT_FIELDS.filter((field) => args[field] === undefined);
  if (missing.length) return [`args has no ${missing.join(', ')}`];
  if (!RELEASE_ID.test(`${args.releaseId}`)) problems.push('releaseId is no rel-<time>-<hex>');
  if (!DEPLOY_ID.test(`${args.deployId}`)) problems.push('deployId is no dd-<id>');
  if (!DIGEST.test(`${args.approvalDigest}`)) problems.push('approvalDigest is no approved plan digest');
  if (!NAME.test(`${args.component}`)) problems.push('component is no component name');
  if (!/^sha256:[0-9a-f]{64}$/.test(`${args.digest}`)) problems.push('digest is no sha256:<hex> OCI digest');
  const [repository, ...rest] = `${args.reference}`.split('@');
  if (!/^[a-z0-9][a-z0-9._/-]{0,199}$/.test(repository) || repository.includes('..') || rest.join('@') !== args.digest)
    problems.push('reference is no <repository>@<digest> of this digest');
  if (!DIGEST.test(`${args.sha256}`)) problems.push('sha256 is no archive sha256');
  if (!Number.isInteger(args.size) || args.size < 1 || args.size > IMAGE_ARCHIVE_LIMIT)
    problems.push(`size is no archive size from 1 to ${IMAGE_ARCHIVE_LIMIT} bytes`);
  if (!/^linux\/(amd64|arm64)$/.test(`${args.platform}`)) problems.push('platform is not linux/amd64 or linux/arm64');
  if (args.vm !== '' && !NODE_NAME.test(`${args.vm}`)) problems.push('vm is no VM name');
  return problems;
};

/** An armored SSH signature: the approval of a plan, made with the release-approval key of the authority. */
const SSH_SIGNATURE = /^-----BEGIN SSH SIGNATURE-----\n[A-Za-z0-9+/=\n]{1,4000}-----END SSH SIGNATURE-----\n?$/;

/** The fields of a private release request, in their digest order. */
const PRIVATE_RELEASE_FIELDS = Object.freeze([
  'stage',
  'releaseId',
  'deployId',
  'environment',
  'workloadNodes',
  'branch',
  'approvalDigest',
  'signature',
  'buildNode',
]);

/**
 * The sha256 of the arguments of a private release request, without the digest itself.
 * @param {object} args
 * @returns {string}
 * @memberof AuthExecutorActions
 */
const argumentDigestOf = (args) =>
  crypto
    .createHash('sha256')
    .update(JSON.stringify(PRIVATE_RELEASE_FIELDS.map((field) => [field, args[field]])))
    .digest('hex');

/** Why the arguments of a private release stage are invalid. */
const privateReleaseProblems = (args) => {
  const problems = shapeProblems('args', args, [...PRIVATE_RELEASE_FIELDS, 'argumentDigest']);
  if (problems.length) return problems;
  const { stage, releaseId, deployId, environment, workloadNodes, branch, approvalDigest, signature, buildNode } = args;
  if (!Object.hasOwn(PRIVATE_RELEASE_STAGES, stage))
    return [`stage is not ${Object.keys(PRIVATE_RELEASE_STAGES).join(', ')}`];
  if (!DEPLOY_ID.test(`${deployId}`)) problems.push('deployId is no dd-<id>');
  if (environment !== 'production') problems.push('environment is not production');
  if (
    !Array.isArray(workloadNodes) ||
    workloadNodes.length > (stage === 'plan' ? 16 : 0) ||
    workloadNodes.some((node) => !NAME.test(`${node}`)) ||
    new Set(workloadNodes).size !== workloadNodes.length
  )
    problems.push('workloadNodes is at most 16 distinct node names for plan and empty otherwise');
  if (stage === 'plan' ? releaseId !== '' : !RELEASE_ID.test(`${releaseId}`))
    problems.push('releaseId is empty for plan and a rel-<time>-<hex> otherwise');
  if (stage === 'plan' ? !BRANCH.test(`${branch}`) || `${branch}`.includes('..') : branch !== '')
    problems.push('branch is the release channel for plan and empty otherwise');
  if (['plan', 'show'].includes(stage) ? approvalDigest !== '' : !DIGEST.test(`${approvalDigest}`))
    problems.push('approvalDigest is the approved plan digest after show and empty before');
  if (stage === 'approve' ? !SSH_SIGNATURE.test(`${signature}`) : signature !== '')
    problems.push('signature is the armored approval of the plan for approve and empty otherwise');
  if (stage === 'plan' ? buildNode !== 'auto' && !NODE_NAME.test(`${buildNode}`) : buildNode !== '')
    problems.push('buildNode is auto or a node name for plan and empty otherwise');
  if (args.argumentDigest !== argumentDigestOf(args))
    problems.push('argumentDigest is not the digest of the arguments');
  return problems;
};

/**
 * The CLI words the executor runs for one private release stage: no word comes from the request but validated ids.
 * @param {object} args - Valid arguments of a `private-release` request.
 * @param {string} [signatureFile] - For approve: the file the executor wrote the signature to.
 * @returns {string[]}
 * @memberof AuthExecutorActions
 */
const privateReleaseArgv = (
  { stage, releaseId, deployId, workloadNodes, branch, approvalDigest, buildNode },
  signatureFile = '',
) => [
  'private-release',
  stage,
  ...(stage === 'plan'
    ? [
        deployId,
        ...(workloadNodes.length ? ['--workload-node', workloadNodes.join(',')] : []),
        '--branch',
        branch,
        '--build-node',
        buildNode,
      ]
    : [releaseId]),
  ...(stage === 'show' ? ['--plan-document'] : []),
  ...(stage === 'approve' ? ['--signature', signatureFile] : []),
  ...(['plan', 'show'].includes(stage) ? [] : ['--expect-plan', approvalDigest]),
];

/**
 * The stages of a `release-operation` request, by operation: `status` and `follow` read the journal of a release on
 * its control node; `cancel` stops one open operation.
 * @constant
 * @memberof AuthExecutorActions
 */
const RELEASE_OPERATION_STAGES = Object.freeze({
  status: 'private-release.status',
  follow: 'private-release.status',
  cancel: 'private-release.cancel',
});

/** The fields of a `release-operation` request. */
const RELEASE_OPERATION_FIELDS = Object.freeze(['stage', 'releaseId', 'deployId', 'operationId', 'from', 'json']);

/** Why the arguments of a `release-operation` request are invalid. */
const releaseOperationProblems = (args) => {
  const problems = shapeProblems('args', args, RELEASE_OPERATION_FIELDS);
  if (problems.length) return problems;
  const { stage, releaseId, deployId, operationId, from, json } = args;
  if (!Object.hasOwn(RELEASE_OPERATION_STAGES, stage))
    return [`stage is not ${Object.keys(RELEASE_OPERATION_STAGES).join(', ')}`];
  if (!RELEASE_ID.test(`${releaseId}`)) problems.push('releaseId is no rel-<time>-<hex>');
  if (!DEPLOY_ID.test(`${deployId}`)) problems.push('deployId is no dd-<id>');
  if (
    stage === 'cancel'
      ? !OPERATION_ID.test(`${operationId}`)
      : operationId !== '' && !OPERATION_ID.test(`${operationId}`)
  )
    problems.push('operationId is an op-<time>-<hex>, empty for the newest operation, and named for cancel');
  if (!Number.isSafeInteger(from) || from < 0 || (stage !== 'follow' && from !== 0))
    problems.push('from is a byte offset of follow and 0 otherwise');
  if (typeof json !== 'boolean') problems.push('json is not true or false');
  return problems;
};

/**
 * The CLI words the executor runs for a `release-operation` request.
 * @param {object} args - Valid arguments of a `release-operation` request.
 * @returns {string[]}
 * @memberof AuthExecutorActions
 */
const releaseOperationArgv = ({ stage, releaseId, operationId, from, json }) => [
  'private-release',
  stage,
  releaseId,
  ...(operationId ? ['--operation', operationId] : []),
  ...(from ? ['--from', `${from}`] : []),
  ...(json ? ['--json'] : []),
];

/** How a deploy of a private release may start: from a serving target, a target with no deployment, or a stopped one. */
const RELEASE_DEPLOY_STARTS = Object.freeze(['sync', 'init', 'recover']);

/**
 * The fields of a `release-deploy` request: one approved release, its expected start, its restore point, the active
 * content release whose live changes stop serving (`active` for the one the engine serves) with the reason, whether the
 * runtime keeps the content release that serves, and whether the log holds every line of each step.
 */
const RELEASE_DEPLOY_FIELDS = Object.freeze([
  'releaseId',
  'deployId',
  'environment',
  'approvalDigest',
  'start',
  'replicas',
  'restorePoint',
  'restorePointVerifiedBy',
  'discardLiveChanges',
  'discardReason',
  'skipContentRelease',
  'debug',
]);

/** Why the arguments of a `release-deploy` request are invalid. */
const releaseDeployProblems = (args) => {
  const problems = shapeProblems('args', args, RELEASE_DEPLOY_FIELDS);
  if (problems.length) return problems;
  const missing = RELEASE_DEPLOY_FIELDS.filter((field) => args[field] === undefined);
  if (missing.length) return [`args has no ${missing.join(', ')}`];
  if (!RELEASE_ID.test(`${args.releaseId}`)) problems.push('releaseId is no rel-<time>-<hex>');
  if (!DEPLOY_ID.test(`${args.deployId}`)) problems.push('deployId is no dd-<id>');
  if (args.environment !== 'production') problems.push('environment is not production');
  if (!DIGEST.test(`${args.approvalDigest}`)) problems.push('approvalDigest is no approved plan digest');
  if (!RELEASE_DEPLOY_STARTS.includes(args.start)) problems.push(`start is not ${RELEASE_DEPLOY_STARTS.join(', ')}`);
  problems.push(...rolloutProblems(args));
  if (args.start !== 'sync' && args.replicas === '') problems.push(`replicas is a count for a ${args.start} start`);
  // Both are empty for a release with no restore point.
  if (args.restorePoint !== '' || args.restorePointVerifiedBy !== '')
    for (const field of ['restorePoint', 'restorePointVerifiedBy'])
      if (!RESTORE_POINT.test(`${args[field]}`) || `${args[field]}`.startsWith('-'))
        problems.push(`${field} is no restore point name`);
  if (args.discardLiveChanges !== '' && !CONTENT_RELEASE.test(`${args.discardLiveChanges}`))
    problems.push('discardLiveChanges is no content release id');
  if (args.discardLiveChanges === '' ? args.discardReason !== '' : !DISCARD_REASON.test(`${args.discardReason}`))
    problems.push('discardReason is one plain line with discardLiveChanges and empty without it');
  if (typeof args.skipContentRelease !== 'boolean') problems.push('skipContentRelease is not true or false');
  else if (args.skipContentRelease && args.discardLiveChanges !== '')
    problems.push('discardLiveChanges needs the content release: skipContentRelease keeps the one that serves');
  if (typeof args.debug !== 'boolean') problems.push('debug is not true or false');
  return problems;
};

/**
 * The CLI words the executor runs for a `release-deploy` request: no word comes from the request but validated values.
 * @param {object} args - Valid arguments of a `release-deploy` request.
 * @returns {string[]}
 * @memberof AuthExecutorActions
 */
const releaseDeployArgv = ({
  releaseId,
  approvalDigest,
  start,
  replicas,
  restorePoint,
  restorePointVerifiedBy,
  discardLiveChanges,
  discardReason,
  skipContentRelease,
  debug,
}) => [
  'private-release',
  'deploy',
  releaseId,
  '--expect-plan',
  approvalDigest,
  ...(restorePoint ? ['--restore-point', restorePoint, '--restore-point-verified-by', restorePointVerifiedBy] : []),
  ...(replicas ? ['--replicas', `${replicas}`] : []),
  ...(start === 'sync' ? [] : [`--${start}`]),
  ...(discardLiveChanges ? ['--discard-live-changes', discardLiveChanges, '--discard-reason', discardReason] : []),
  ...(skipContentRelease ? ['--skip-content-release'] : []),
  ...(debug ? ['--debug'] : []),
];

/** The egress states of a node, and the one `ip` option that sets each. */
const EGRESS_STATES = Object.freeze({ blocked: '--block-all-egress', open: '--unblock-all-egress' });

/** The node a fleet request changes, as its scope. */
const nodeScope = ({ nodeId }) => [{ nodeIds: [nodeId] }];

const TOKEN_ID = /^[a-z0-9]{6}$/;
const UID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PACKAGE_VERSION = /^1\.[0-9]{1,2}\.[0-9]{1,3}$/;

/** The one cluster topology the typed membership operations reach: physical machines joined by kubeadm. */
const KUBEADM_TOPOLOGY = 'baremetal-kubeadm';
const NODE_NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;

const PLAN_ID = /^cp-[0-9]{8}T[0-9]{9}Z-[0-9a-f]{6}$/;
const TOPOLOGY_PLAN_ID = /^tp-[0-9]{8}T[0-9]{9}Z-[0-9a-f]{6}$/;
const ROOTFS_RELEASE_ID = /^rf-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}$/;
const MAC = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;
const HOST = /^[A-Za-z0-9.-]{1,253}$/;
const IPV4 = /^((25[0-5]|2[0-4][0-9]|1?[0-9]{1,2})\.){3}(25[0-5]|2[0-4][0-9]|1?[0-9]{1,2})$/;
const HOST_PATH = /^(\/[A-Za-z0-9][A-Za-z0-9._-]*)+$/;
const STABLE_DEVICE = /^\/dev\/disk\/by-(id|uuid)\/[A-Za-z0-9._:-]+$/;
const DISK_SERIAL = /^[A-Za-z0-9._:-]{1,128}$/;
const PEM_CERTIFICATE = /^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]{1,8192}\n-----END CERTIFICATE-----\n?$/;

/** Why the storage policy of an NFS target is malformed; empty when it is not. */
const nfsStorageProblems = (storage) => {
  const problems = shapeProblems('storage', storage, [
    'exportRoot',
    'mountPoint',
    'device',
    'serial',
    'primaryDisk',
    'minFreeBytes',
    'address',
  ]);
  if (problems.length) return problems;
  for (const name of ['exportRoot', 'mountPoint'])
    if (!HOST_PATH.test(`${storage[name]}`)) problems.push(`storage.${name} is no absolute path`);
  if (!STABLE_DEVICE.test(`${storage.device}`)) problems.push('storage.device is no /dev/disk/by-id or by-uuid name');
  if (!DISK_SERIAL.test(`${storage.serial}`)) problems.push('storage.serial is no serial number of a disk');
  if (typeof storage.primaryDisk !== 'boolean') problems.push('storage.primaryDisk is no boolean');
  if (!Number.isSafeInteger(storage.minFreeBytes) || storage.minFreeBytes < 1)
    problems.push('storage.minFreeBytes is no size');
  if (!IPV4.test(`${storage.address}`)) problems.push('storage.address is no IPv4 address');
  return problems;
};

/** Why the inventory entry of a node is malformed; empty when it is not. An empty text is an unknown value. */
const inventoryMachineProblems = (machine) => {
  const texts = {
    maasSystemId: /^[a-z0-9]{4,16}$/,
    architecture: /^(amd64|arm64)$/,
    workflow: /^[a-z0-9][a-z0-9-]{0,62}$/,
    address: IPV4,
    addressSource: /^(node-document|wireguard-peer)$/,
    requestedMac: MAC,
    requestedAddress: IPV4,
  };
  const problems = shapeProblems('machine', machine, ['inService', 'macAddresses', ...Object.keys(texts)]);
  if (problems.length) return problems;
  if (typeof machine.inService !== 'boolean') problems.push('machine.inService is no boolean');
  const { macAddresses } = machine;
  if (!Array.isArray(macAddresses) || macAddresses.length > 8 || !macAddresses.every((mac) => MAC.test(`${mac}`)))
    problems.push('machine.macAddresses is no list of 8 MAC addresses at most');
  for (const [name, pattern] of Object.entries(texts))
    if (typeof machine[name] !== 'string' || (machine[name] && !pattern.test(machine[name])))
      problems.push(`machine.${name} is not valid`);
  return problems;
};

/** The fields a commissioning stage can take beside `stage`, `nodeId` and `planId`, each with its check. */
const STAGE_FIELDS = Object.freeze({
  macAddresses: (value) =>
    Array.isArray(value) && value.length && value.length <= 8 && value.every((mac) => MAC.test(`${mac}`))
      ? []
      : ['macAddresses is no list of 1 to 8 MAC addresses'],
  address: (value) => (IPV4.test(`${value}`) ? [] : ['address is no IPv4 address']),
  networkMode: (value) => (['', 'dhcp', 'static'].includes(value) ? [] : ['networkMode is not dhcp, static or empty']),
  architecture: (value) => (['amd64', 'arm64'].includes(value) ? [] : ['architecture is not amd64 or arm64']),
  releaseId: (value) => (ROOTFS_RELEASE_ID.test(`${value}`) ? [] : ['releaseId is no NFS root release id']),
  tokenSha256: (value) => (DIGEST.test(`${value}`) ? [] : ['tokenSha256 is no SHA-256 digest']),
  planSha256: (value) => (DIGEST.test(`${value}`) ? [] : ['planSha256 is no SHA-256 digest']),
  storage: nfsStorageProblems,
  serial: (value) => (DISK_SERIAL.test(`${value}`) ? [] : ['serial is no serial number of a disk']),
  machine: inventoryMachineProblems,
  vm: (value) => (NODE_NAME.test(`${value}`) ? [] : ['vm is no VM name']),
  volume: (value) => (DISK_SERIAL.test(`${value}`) ? [] : ['volume is no volume name']),
  agent: (value) => (NODE_NAME.test(`${value}`) ? [] : ['agent is no VM name']),
  tokenId: (value) => (TOKEN_ID.test(`${value}`) ? [] : ['tokenId is no token id']),
  vms: (value) =>
    Array.isArray(value) &&
    value.length <= 64 &&
    value.every(
      (vm) =>
        !shapeProblems('vm', vm, ['name', 'macAddress']).length &&
        NODE_NAME.test(`${vm.name}`) &&
        MAC.test(`${vm.macAddress}`),
    )
      ? []
      : ['vms is no list of 64 VMs at most, each with a name and a MAC address'],
  certificate: (value) => (PEM_CERTIFICATE.test(`${value}`) ? [] : ['certificate is no PEM certificate']),
});

/**
 * The stages of a `commission` request, on the MAAS controller or on the boot service of a plan: the fields of each
 * one, whether it names a node and a plan, and its operation.
 */
const COMMISSION_STAGES = Object.freeze({
  'controller-key': { fields: [], node: false, plan: false, operation: 'baremetal.read' },
  network: { fields: ['macAddresses', 'address', 'networkMode'], plan: false, operation: 'baremetal.read' },
  'inventory-status': { fields: ['machine'], plan: false, operation: 'baremetal.read' },
  'inventory-apply': { fields: ['machine'], plan: false, operation: 'baremetal.session' },
  'vm-host-status': { fields: ['address'], plan: false, operation: 'baremetal.read' },
  'vm-host-register': { fields: ['address', 'vms'], plan: false, operation: 'baremetal.session' },
  'vm-host-refresh': { fields: ['address'], plan: false, operation: 'baremetal.session' },
  receive: { fields: [], operation: 'baremetal.session' },
  start: { fields: [], operation: 'baremetal.session' },
  record: { fields: [], operation: 'baremetal.read' },
  discover: { fields: [], operation: 'baremetal.session' },
  'boot-status': { fields: ['architecture', 'address'], plan: false, operation: 'baremetal.read' },
  'boot-publish': { fields: [], operation: 'baremetal.session' },
  'boot-activate': { fields: ['releaseId'], plan: false, operation: 'baremetal.session' },
  'boot-requests': { fields: ['macAddresses', 'address'], plan: false, operation: 'baremetal.read' },
});

/** The stages of an `nfs-root` request on an NFS target: its disk and its service, then the releases of one node. */
const NFS_ROOT_STAGES = Object.freeze({
  'storage-inspect': { fields: [], node: false, plan: false, operation: 'nfs-root.read' },
  'storage-prepare': { fields: ['storage'], node: false, plan: false, operation: 'nfs-root.storage' },
  'storage-format': { fields: ['storage', 'serial'], node: false, plan: false, operation: 'nfs-root.storage-format' },
  service: { fields: [], node: false, plan: false, operation: 'nfs-root.service' },
  status: { fields: ['storage', 'address'], plan: false, operation: 'nfs-root.read' },
  plan: { fields: [], operation: 'nfs-root.publish' },
  receive: { fields: [], operation: 'nfs-root.publish' },
  export: { fields: ['tokenSha256'], operation: 'nfs-root.publish' },
  mounted: { fields: [], operation: 'nfs-root.read' },
  settle: { fields: [], operation: 'nfs-root.publish' },
  restore: { fields: [], operation: 'nfs-root.publish' },
});

/**
 * The stages of a `hypervisor` request on an LXD host: its state, the hardware of a VM, its signed topology plan, the
 * steps of that plan, and the access of the MAAS controller or of Prometheus at `address`. The `k3s-*` stages with no
 * plan are of the host of the server VM, which also serves the agents of other hosts.
 */
const HYPERVISOR_STAGES = Object.freeze({
  status: { fields: [], plan: false, operation: 'hypervisor.read' },
  'vm-hardware': { fields: ['vm'], plan: false, operation: 'hypervisor.read' },
  plan: { fields: ['planSha256'], operation: 'hypervisor.reconcile' },
  daemon: { fields: [], operation: 'hypervisor.reconcile' },
  storage: { fields: [], operation: 'hypervisor.reconcile' },
  network: { fields: [], operation: 'hypervisor.reconcile' },
  'maas-access': { fields: ['certificate', 'address'], plan: false, operation: 'hypervisor.reconcile' },
  'metrics-access': { fields: ['certificate', 'address'], plan: false, operation: 'hypervisor.reconcile' },
  'vm-remove': { fields: ['vm'], plan: false, operation: 'hypervisor.reconcile' },
  'volume-remove': { fields: ['volume'], plan: false, operation: 'hypervisor.reconcile' },
  'vm-create': { fields: ['vm'], operation: 'hypervisor.reconcile' },
  'vm-setup': { fields: ['vm'], operation: 'hypervisor.reconcile' },
  'vm-identity': { fields: ['vm'], operation: 'hypervisor.reconcile' },
  'vm-tunnel': { fields: ['vm'], operation: 'hypervisor.reconcile' },
  'k3s-server': { fields: ['vm'], operation: 'hypervisor.reconcile' },
  'k3s-agent': { fields: ['vm', 'tokenSha256'], operation: 'hypervisor.reconcile' },
  'k3s-members': { fields: ['vm'], plan: false, operation: 'hypervisor.read' },
  'k3s-label': { fields: ['vm', 'agent'], plan: false, operation: 'hypervisor.reconcile' },
  'k3s-forget': { fields: ['vm', 'agent'], plan: false, operation: 'hypervisor.reconcile' },
  'k3s-token': { fields: ['vm', 'agent'], plan: false, operation: 'hypervisor.join-token' },
  'k3s-revoke': { fields: ['vm', 'tokenId'], plan: false, operation: 'hypervisor.join-token' },
  'k3s-access': { fields: ['vm'], plan: false, operation: 'hypervisor.cluster-access' },
});

/** Why the arguments of a staged commissioning request are not one stage of its table; empty when they are. */
const stagedProblems = (stages, args, planId = PLAN_ID) => {
  const problems = shapeProblems('args', args, ['stage', 'nodeId', 'planId', ...Object.keys(STAGE_FIELDS)]);
  if (problems.length) return problems;
  if (!Object.hasOwn(stages, args.stage)) return [`stage is not ${Object.keys(stages).join(', ')}`];
  const { fields, node = true, plan = true } = stages[args.stage];
  for (const [field, check] of Object.entries(STAGE_FIELDS)) {
    if (fields.includes(field)) problems.push(...check(args[field]));
    else if (Object.hasOwn(args, field)) {
      const owners = Object.keys(stages).filter((stage) => stages[stage].fields.includes(field));
      problems.push(owners.length ? `${field} belongs to the ${owners.join(', ')} stage only` : `${field} is unknown`);
    }
  }
  if (node ? !NODE_NAME.test(`${args.nodeId}`) : args.nodeId !== '')
    problems.push(node ? 'nodeId is no node name' : `${args.stage} names no node`);
  if (plan ? !planId.test(`${args.planId}`) : args.planId !== '')
    problems.push(plan ? 'planId is no plan id' : `${args.stage} names no plan`);
  return problems;
};

/** The one action of a table of stages: a signed plan, a stage or a read, for the node that runs it. */
const stagedAction = (stages, planId) =>
  Object.freeze({
    ids: [...new Set(Object.values(stages).map(({ operation }) => operation))],
    signed: true,
    args: (args) => stagedProblems(stages, args, planId),
    operations: (args, node) => [{ operation: stages[args.stage].operation, scope: nodeScope(node)[0] }],
  });

/** Whether a value is one `<host>:<port>` endpoint. */
const isEndpoint = (value) => {
  const [host, port, ...rest] = `${value}`.split(':');
  return HOST.test(host) && Number(port) >= 1 && Number(port) <= 65535 && !rest.length;
};

/** The membership operations of `cluster-join` on the node itself, with the operations each one is. */
const CLUSTER_JOIN_OPERATIONS = Object.freeze({
  'prepare-member': ['cluster.membership-join', 'cluster.host'],
  'join-worker': ['cluster.membership-join', 'cluster.host'],
  'join-control-plane': ['cluster.membership-join', 'cluster.host'],
  'leave-worker': ['cluster.membership-join', 'cluster.host'],
});

/** What a `cluster-token` request changes on the control plane. */
const MEMBER_STAGES = Object.freeze(['issue', 'revoke', 'role', 'remove']);

/** Why the cluster and node fields of a membership request are invalid. */
const memberProblems = (args) => [
  ...(NODE_NAME.test(`${args.nodeName}`) ? [] : ['nodeName is no Kubernetes node name']),
  ...(UID.test(`${args.clusterFingerprint}`) ? [] : ['clusterFingerprint is not the UID of kube-system']),
];

/**
 * Why the arguments of a `cluster-join` request are invalid. A join names its token by id: the token is the body.
 * The endpoint is the `cluster-info` endpoint of the cluster, and the versions pin the packages of the node. A
 * preparation names the versions and no token. A leave names its node only.
 */
const clusterJoinProblems = (args) => {
  const leaves = args?.operation === 'leave-worker';
  const prepares = args?.operation === 'prepare-member';
  const joinFields = prepares ? [] : ['endpoint', 'caHash', 'tokenId', 'advertiseAddress', 'secretSha256'];
  const problems = shapeProblems('args', args, [
    ...['operation', 'topology', 'nodeName'],
    ...(leaves ? [] : [...joinFields, 'kubernetesVersion', 'crioVersion']),
  ]);
  if (problems.length) return problems;
  if (!Object.hasOwn(CLUSTER_JOIN_OPERATIONS, args.operation))
    return [`operation is not ${Object.keys(CLUSTER_JOIN_OPERATIONS).join(', ')}`];
  if (args.topology !== KUBEADM_TOPOLOGY) problems.push(`topology is not ${KUBEADM_TOPOLOGY}`);
  if (!NODE_NAME.test(`${args.nodeName}`)) problems.push('nodeName is no Kubernetes node name');
  if (leaves) return problems;
  const valid = {
    kubernetesVersion: PACKAGE_VERSION.test(`${args.kubernetesVersion}`),
    crioVersion: PACKAGE_VERSION.test(`${args.crioVersion}`),
    ...(prepares
      ? {}
      : {
          endpoint: isEndpoint(args.endpoint),
          caHash: /^sha256:[0-9a-f]{64}$/.test(`${args.caHash}`),
          tokenId: TOKEN_ID.test(`${args.tokenId}`),
          secretSha256: DIGEST.test(`${args.secretSha256}`),
        }),
  };
  for (const [field, ok] of Object.entries(valid)) if (!ok) problems.push(`${field} is invalid for ${args.operation}`);
  if (prepares) return problems;
  const advertise = args.operation === 'join-control-plane';
  if (advertise ? !IPV4.test(`${args.advertiseAddress}`) : args.advertiseAddress !== '')
    problems.push('advertiseAddress is the IPv4 address of a control-plane join and empty otherwise');
  return problems;
};

/** The stages of a `cluster-lifecycle` request, with the operation of each. */
const LIFECYCLE_STAGES = Object.freeze({
  inventory: 'cluster.lifecycle-inventory',
  progress: 'cluster.lifecycle-inventory',
  step: 'cluster.lifecycle-maintain',
});
const LIFECYCLE_PLAN_ID = /^lp-[0-9]{8}T[0-9]{9}Z-[0-9a-f]{6}$/;
const STEP_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;
/** The fact sets an inventory reads: the endpoint facts always, each other set when a stage needs it. */
const LIFECYCLE_FACTS = Object.freeze(['maintenance', 'baseline', 'kubernetes', 'rename', 'access']);

/**
 * Why the arguments of a `cluster-lifecycle` request are invalid: an inventory names no plan, a step and its progress no
 * endpoint, and a progress no digest.
 */
const lifecycleProblems = (args) => {
  const fields = ['stage', 'clusterFingerprint', 'endpoint', 'facts', 'planId', 'step', 'planSha256'];
  const problems = shapeProblems('args', args, fields);
  if (problems.length) return problems;
  if (!Object.hasOwn(LIFECYCLE_STAGES, args.stage)) return [`stage is not ${Object.keys(LIFECYCLE_STAGES).join(', ')}`];
  if (!UID.test(`${args.clusterFingerprint}`)) problems.push('clusterFingerprint is not the UID of kube-system');
  const facts = Array.isArray(args.facts) ? args.facts : null;
  if (!facts || facts.some((name) => !LIFECYCLE_FACTS.includes(name)) || new Set(facts).size !== facts.length)
    problems.push(`facts is no list of ${LIFECYCLE_FACTS.join(', ')}`);
  if (args.stage === 'inventory') {
    if (args.endpoint !== '' && !isEndpoint(args.endpoint)) problems.push('endpoint is no <host>:<port>');
    if (args.planId !== '' || args.step !== '' || args.planSha256 !== '')
      problems.push('an inventory names no plan, step or plan digest');
    return problems;
  }
  if (args.endpoint !== '' || facts?.length) problems.push('a step names no endpoint and no facts');
  if (!LIFECYCLE_PLAN_ID.test(`${args.planId}`)) problems.push('planId is no lifecycle plan id');
  if (!STEP_ID.test(`${args.step}`)) problems.push('step is no step id');
  if (args.stage === 'progress') {
    if (args.planSha256 !== '') problems.push('a progress names no plan digest');
  } else if (!DIGEST.test(`${args.planSha256}`)) problems.push('planSha256 is no SHA-256');
  return problems;
};

/**
 * The stages a build node runs for its coordinator, each with the operation the build node decides: its report, the
 * handoff of the signed plan and the sources of one release, its dependency step, its build, the read of one file it
 * returned, and the removal of the release once the coordinator sealed it.
 */
const RELEASE_BUILD_STAGES = Object.freeze({
  report: 'private-release.build-report',
  handoff: 'private-release.build-execute',
  dependencies: 'private-release.build-execute',
  build: 'private-release.build-execute',
  fetch: 'private-release.build-execute',
  clean: 'private-release.build-execute',
});

/** The files a build node returns, relative to the release directory. */
const RELEASE_BUILD_FILE =
  /^(dependencies\.json|egress\.jsonl|images\/(receipts|builder-report)\.json|images\/[a-z][a-z0-9-]{0,62}\.oci\.tar)$/;

/** The parts of a handoff body: the signed plan, then one source pack per source. */
const HANDOFF_PART = /^(plan\.json|plan\.json\.sig|source:[a-z0-9][a-z0-9-]{0,62})$/;

/** Why the arguments of a `release-build` request are invalid. */
const releaseBuildProblems = (args) => {
  const problems = shapeProblems('args', args, ['stage', 'releaseId', 'deployId', 'approvalDigest', 'file', 'parts']);
  if (problems.length) return problems;
  if (!Object.hasOwn(RELEASE_BUILD_STAGES, args.stage))
    return [`stage is not ${Object.keys(RELEASE_BUILD_STAGES).join(', ')}`];
  if (args.stage === 'report') return Object.keys(args).length === 1 ? [] : ['a report request names its stage alone'];
  if (!RELEASE_ID.test(`${args.releaseId}`)) problems.push('releaseId is no rel-<time>-<hex>');
  if (!DEPLOY_ID.test(`${args.deployId}`)) problems.push('deployId is no dd-<id>');
  if (!DIGEST.test(`${args.approvalDigest}`)) problems.push('approvalDigest is no approved plan digest');
  if (args.stage === 'fetch' ? !RELEASE_BUILD_FILE.test(`${args.file}`) : args.file !== undefined)
    problems.push('file is a returned file of the release for fetch and absent otherwise');
  if (args.stage !== 'handoff') {
    if (args.parts !== undefined) problems.push('parts is the body of a handoff alone');
    return problems;
  }
  const { parts } = args;
  if (
    !Array.isArray(parts) ||
    parts.length < 3 ||
    parts.length > 32 ||
    parts.some(
      (part) =>
        shapeProblems('part', part, ['name', 'size', 'sha256']).length ||
        !HANDOFF_PART.test(`${part.name}`) ||
        !Number.isInteger(part.size) ||
        part.size < 1 ||
        part.size > SOURCE_BUNDLE_LIMIT ||
        !DIGEST.test(`${part.sha256}`),
    ) ||
    new Set(parts.map(({ name }) => name)).size !== parts.length
  )
    problems.push('parts is a list of 3 to 32 distinct plan and source parts, each with its size and sha256');
  return problems;
};

/**
 * Every executor action.
 * - `ids`: every operation the action can be; empty when the sender resolves them (`cli`).
 * - `args(args)`: why the arguments are invalid; empty when they are valid.
 * - `operations(args, node)`: the operations with their scope, or null when the sender resolves them.
 * @constant
 * @memberof AuthExecutorActions
 */
const EXECUTOR_ACTIONS = Object.freeze({
  status: Object.freeze({
    ids: ['fleet.status'],
    signed: false,
    args: (args) => shapeProblems('args', args, []),
    operations: (args, node) => [{ operation: 'fleet.status', scope: nodeScope(node)[0] }],
  }),
  // Brings both checkouts to one pinned pair from the Git bundles of the body, installs it and applies its policy.
  'deployment-set': Object.freeze({
    ids: ['fleet.deployment-set'],
    signed: true,
    args: (args) => {
      const problems = shapeProblems('args', args, ['engine', 'enginePrivate', 'policy', 'catalog']);
      if (problems.length) return problems;
      return [
        ...checkoutProblems('engine', args.engine),
        ...checkoutProblems('enginePrivate', args.enginePrivate),
        ...policyProblems('policy', args.policy),
        ...(DIGEST.test(`${args.catalog}`) ? [] : ['catalog is no sha256 digest']),
      ];
    },
    operations: (args, node) => [{ operation: 'fleet.deployment-set', scope: nodeScope(node)[0] }],
  }),
  // Records that the authority holds the policy this node applied: it renews the freshness of the node.
  confirm: Object.freeze({
    ids: ['fleet.confirm'],
    signed: true,
    args: (args) => {
      const problems = shapeProblems('args', args, ['policy']);
      return problems.length ? problems : policyProblems('policy', args.policy);
    },
    operations: (args, node) => [{ operation: 'fleet.confirm', scope: nodeScope(node)[0] }],
  }),
  // One invocation of the Underpost CLI as an argument vector: no shell reads it. `stdinSha256` names the body, which the
  // invocation reads from stdin: a secret is no argument.
  cli: Object.freeze({
    ids: [],
    signed: true,
    args: (args) => {
      const problems = shapeProblems('args', args, ['argv', 'confirmation', 'stdinSha256']);
      if (problems.length) return problems;
      const { argv, confirmation, stdinSha256 } = args;
      if (stdinSha256 !== undefined && !DIGEST.test(`${stdinSha256}`)) return ['stdinSha256 is no SHA-256'];
      if (!Array.isArray(argv) || !argv.length || argv.length > 64) return ['argv is no list of 1 to 64 words'];
      if (
        confirmation !== undefined &&
        (!isObject(confirmation?.document) || typeof confirmation.signature !== 'string')
      )
        return ['confirmation is a signed confirmation document of auth confirm'];
      return argv.some((word) => typeof word !== 'string' || !word || word.length > 4096 || word.includes('\0'))
        ? ['argv holds a word that is empty, too long or not text']
        : [];
    },
    operations: () => null,
  }),
  // One diagnostic of DIAGNOSTICS, by name.
  diagnose: Object.freeze({
    ids: ['host.diagnose', 'host.access.read'],
    signed: true,
    args: (args) => {
      const problems = shapeProblems('args', args, ['name']);
      return problems.length || Object.hasOwn(DIAGNOSTICS, args.name)
        ? problems
        : [`name is not ${Object.keys(DIAGNOSTICS).join(', ')}`];
    },
    operations: (args, node) => [{ operation: diagnosticOperation(args.name), scope: nodeScope(node)[0] }],
  }),
  // One read of a Blackbox Exporter probe, as Prometheus reads it.
  probe: Object.freeze({
    ids: ['event.read'],
    signed: true,
    args: (args) => {
      const problems = shapeProblems('args', args, ['namespace', 'service', 'port', 'module', 'target']);
      if (problems.length) return problems;
      if (![args.namespace, args.service, args.module].every((value) => NAME.test(`${value}`)))
        problems.push('namespace, service and module are DNS labels');
      if (!Number.isInteger(args.port) || args.port < 1 || args.port > 65535) problems.push('port is no TCP port');
      if (!PROBE_TARGET.test(`${args.target}`)) problems.push('target is no host, address or URL');
      return problems;
    },
    operations: (args, node) => [{ operation: 'event.read', scope: nodeScope(node)[0] }],
  }),
  // One egress state of this node: the fixed `ip` invocation of EGRESS_STATES, no other CLI word.
  egress: Object.freeze({
    ids: ['network.firewall'],
    signed: true,
    args: (args) => {
      const problems = shapeProblems('args', args, ['state']);
      return problems.length || Object.hasOwn(EGRESS_STATES, args.state)
        ? problems
        : [`state is not ${Object.keys(EGRESS_STATES).join(', ')}`];
    },
    operations: (args, node) => [{ operation: 'network.firewall', scope: nodeScope(node)[0] }],
  }),
  // One lifecycle operation of one deployment: `deploy/target.sh` of the node checkout.
  'deploy-target': Object.freeze({
    ids: [...new Set(Object.values(TARGET_OPERATIONS))],
    signed: true,
    args: (args) => {
      const problems = shapeProblems('args', args, [
        'deployId',
        'operation',
        'deploymentId',
        'environment',
        'sourceChannel',
        'replicas',
      ]);
      if (problems.length) return problems;
      problems.push(...rolloutProblems(args));
      if (!DEPLOY_ID.test(`${args.deployId}`)) problems.push('deployId is no dd-<id>');
      if (!Object.hasOwn(TARGET_OPERATIONS, args.operation))
        problems.push(`operation is not ${Object.keys(TARGET_OPERATIONS).join(', ')}`);
      if (args.environment !== 'production') problems.push('environment is not production');
      if (args.operation === 'deploy' ? !DEPLOYMENT_ID.test(`${args.deploymentId}`) : args.deploymentId !== '')
        problems.push('deploymentId is a dep-<time>-<hex> for deploy and empty otherwise');
      return problems;
    },
    operations: (args) => [
      {
        operation: TARGET_OPERATIONS[args.operation],
        scope: { deployIds: [args.deployId], environments: [args.environment] },
      },
    ],
  }),
  // One stage of one private release on the control node, requested by the root-workstation authority.
  'private-release': Object.freeze({
    ids: [...Object.values(PRIVATE_RELEASE_STAGES)],
    signed: true,
    args: privateReleaseProblems,
    operations: (args) => [{ operation: PRIVATE_RELEASE_STAGES[args.stage], scope: { deployIds: [args.deployId] } }],
  }),
  // One stage of the build of an approved release, on its build node: no command or path comes from the request.
  'release-build': Object.freeze({
    ids: [...new Set(Object.values(RELEASE_BUILD_STAGES))],
    signed: true,
    args: releaseBuildProblems,
    operations: (args, node) => [
      {
        operation: RELEASE_BUILD_STAGES[args.stage],
        scope: args.stage === 'report' ? nodeScope(node)[0] : { deployIds: [args.deployId], ...nodeScope(node)[0] },
      },
    ],
  }),
  // The release group of one approved private release, run by root of the control node.
  'release-deploy': Object.freeze({
    ids: ['private-release.deploy'],
    signed: true,
    args: releaseDeployProblems,
    operations: (args) => [
      {
        operation: 'private-release.deploy',
        scope: { deployIds: [args.deployId], environments: [args.environment] },
      },
    ],
  }),
  // The journal of a release on its control node: read its state, follow an operation, or stop one.
  'release-operation': Object.freeze({
    ids: ['private-release.status', 'private-release.cancel'],
    signed: true,
    args: releaseOperationProblems,
    operations: (args) => [{ operation: RELEASE_OPERATION_STAGES[args.stage], scope: { deployIds: [args.deployId] } }],
  }),
  // One image of an approved private release into the runtime of this node: its archive follows the request line.
  'image-import': Object.freeze({
    ids: ['private-release.import'],
    signed: true,
    args: imageImportProblems,
    operations: (args, node) => [
      { operation: 'private-release.import', scope: { deployIds: [args.deployId], ...nodeScope(node)[0] } },
    ],
  }),
  // One commissioning stage on a MAAS provisioning controller or on a boot service: its controller key, the management
  // address of a target, the MAAS inventory of a node, a signed plan in the body, the controller stages, their record,
  // the MAAS discovery of a machine, or the boot files of an NFS root.
  commission: stagedAction(COMMISSION_STAGES),
  // One stage of an NFS root on its NFS target: its state, a signed plan or a release archive in the body, the export
  // with the session token in the body, the mount of the node, the outcome, or a retained release.
  'nfs-root': stagedAction(NFS_ROOT_STAGES),
  // On a hypervisor: the steps of its signed topology plan, and the join tokens of its server VM.
  hypervisor: stagedAction(HYPERVISOR_STAGES, TOPOLOGY_PLAN_ID),
  // On a control-plane node, for one node: a bootstrap token issued for 15 minutes or revoked by id, the role of a
  // worker, or the removal of a worker that runs no workload.
  'cluster-token': Object.freeze({
    ids: ['cluster.membership-token'],
    signed: true,
    args: (args) => {
      const fields = ['stage', 'nodeName', 'clusterFingerprint', 'controlPlane', 'tokenId'];
      const problems = shapeProblems('args', args, fields);
      if (problems.length) return problems;
      if (!MEMBER_STAGES.includes(args.stage)) problems.push(`stage is not ${MEMBER_STAGES.join(', ')}`);
      problems.push(...memberProblems(args));
      if (typeof args.controlPlane !== 'boolean') problems.push('controlPlane is no boolean');
      if (['role', 'remove'].includes(args.stage) && args.controlPlane)
        problems.push(`${args.stage} is for a worker only`);
      if (args.stage === 'revoke' ? !TOKEN_ID.test(`${args.tokenId}`) : args.tokenId !== '')
        problems.push('tokenId is the token id for revoke and empty for the other stages');
      return problems;
    },
    operations: (args, node) => [{ operation: 'cluster.membership-token', scope: nodeScope(node)[0] }],
  }),
  // The membership of one node and the endpoint, certificate and versions of its cluster, as the control plane reads them.
  'cluster-member': Object.freeze({
    ids: ['cluster.membership-read'],
    signed: true,
    args: (args) => {
      const problems = shapeProblems('args', args, ['nodeName', 'clusterFingerprint']);
      return problems.length ? problems : memberProblems(args);
    },
    operations: (args, node) => [{ operation: 'cluster.membership-read', scope: nodeScope(node)[0] }],
  }),
  // The inventory of this node, the progress of a step, or one step of the signed lifecycle plan in the body.
  'cluster-lifecycle': Object.freeze({
    ids: [...Object.values(LIFECYCLE_STAGES)],
    signed: true,
    args: lifecycleProblems,
    operations: (args, node) => [{ operation: LIFECYCLE_STAGES[args.stage], scope: nodeScope(node)[0] }],
  }),
  // One Kubernetes membership operation of this node: `scripts/kubeadm-node-setup.sh` with a root-only join file, first
  // to prepare the node with no token and then to join, or the kubeadm reset of a worker that left its cluster.
  'cluster-join': Object.freeze({
    ids: [...new Set(Object.values(CLUSTER_JOIN_OPERATIONS).flat())],
    signed: true,
    args: clusterJoinProblems,
    operations: (args, node) =>
      CLUSTER_JOIN_OPERATIONS[args.operation].map((operation) => ({ operation, scope: nodeScope(node)[0] })),
  }),
  // One instance family of a deployment from one signed private release: the deploy script of its runtime.
  'deploy-instance': Object.freeze({
    ids: [...INSTANCE_OPERATIONS],
    signed: true,
    args: (args) => {
      const problems = shapeProblems('args', args, [
        'deployId',
        'instanceId',
        'environment',
        'releaseId',
        'sourceChannel',
        'replicas',
      ]);
      if (problems.length) return problems;
      problems.push(...rolloutProblems(args));
      if (!DEPLOY_ID.test(`${args.deployId}`)) problems.push('deployId is no dd-<id>');
      if (!INSTANCE_ID.test(`${args.instanceId}`) || `${args.instanceId}`.length > 63)
        problems.push('instanceId is no instance id');
      if (args.environment !== 'production') problems.push('environment is not production');
      if (!RELEASE_ID.test(`${args.releaseId}`)) problems.push('releaseId is no rel-<time>-<hex>');
      return problems;
    },
    operations: (args) =>
      INSTANCE_OPERATIONS.map((operation) => ({
        operation,
        scope: { deployIds: [args.deployId], instanceIds: [args.instanceId], environments: [args.environment] },
      })),
  }),
});

export {
  CLUSTER_JOIN_OPERATIONS,
  KUBEADM_TOPOLOGY,
  DIAGNOSTICS,
  HYPERVISOR_STAGES,
  EGRESS_STATES,
  EXECUTOR_ACTIONS,
  IMAGE_ARCHIVE_LIMIT,
  INSTANCE_OPERATIONS,
  LIFECYCLE_FACTS,
  PRIVATE_RELEASE_STAGES,
  RELEASE_BUILD_STAGES,
  RELEASE_DEPLOY_STARTS,
  RELEASE_OPERATION_STAGES,
  SOURCE_BUNDLE_LIMIT,
  TARGET_OPERATIONS,
  argumentDigestOf,
  privateReleaseArgv,
  probePath,
  releaseDeployArgv,
  releaseOperationArgv,
};
