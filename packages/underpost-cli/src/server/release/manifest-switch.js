/**
 * The manifest switch plan: each workload manifest a deploy runs today, beside the manifest that starts the product
 * image of its catalog, with the difference and the checks of the switch. It reads the generated manifests and
 * writes only into a directory outside the checkout: it never writes `engine-private` or applies anything.
 * @module packages/underpost-cli/src/server/release/manifest-switch.js
 * @namespace ManifestSwitch
 */

import fs from 'fs-extra';
import nodePath from 'node:path';
import { dump, loadAll } from 'js-yaml';
import { runCommandSync } from '../runtime/process.js';

/** The environments whose generated Deployments a switch plan reads. */
const SWITCH_ENVIRONMENTS = Object.freeze(['production', 'development']);

/** The readiness path of a Node product image (its HEALTHCHECK). */
const NODE_READINESS_PATH = '/_internal/ready';

/** The host path of the engine mirror the engine-image CronJobs mount. */
const ENGINE_MIRROR_PATH = '/opt/engine';

const clone = (value) => JSON.parse(JSON.stringify(value ?? null));
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** The pod spec of a Deployment or a CronJob. */
const podSpecOf = (doc) =>
  doc.kind === 'CronJob' ? doc.spec?.jobTemplate?.spec?.template?.spec : doc.spec?.template?.spec;

/**
 * The workload manifest files of a deploy: the Deployments of each built environment, or the CronJobs of a job deploy.
 * @param {{root: string, deployId: string, runtime: string}} params
 * @returns {string[]} Paths relative to the root.
 * @memberof ManifestSwitch
 */
const workloadManifestPaths = ({ root, deployId, runtime }) =>
  runtime === 'core-job'
    ? fs.globSync(`manifests/cronjobs/${deployId}/*.yaml`, { cwd: root }).sort()
    : SWITCH_ENVIRONMENTS.map((env) => `engine-private/conf/${deployId}/build/${env}/deployment.yaml`).filter((path) =>
        fs.existsSync(nodePath.join(root, path)),
      );

/** The Deployment and CronJob documents of a manifest file. */
const workloadDocuments = (text) => loadAll(text).filter((doc) => doc && ['Deployment', 'CronJob'].includes(doc.kind));

/**
 * The images the current workload manifests of a deploy start.
 * @param {{root: string, deployId: string, runtime: string}} params
 * @returns {{paths: string[], images: string[]}}
 * @memberof ManifestSwitch
 */
const currentWorkloadImages = ({ root, deployId, runtime }) => {
  const paths = workloadManifestPaths({ root, deployId, runtime });
  const images = new Set();
  for (const path of paths)
    for (const doc of workloadDocuments(fs.readFileSync(nodePath.join(root, path), 'utf8')))
      for (const { image } of podSpecOf(doc)?.containers ?? []) images.add(image);
  return { paths, images: [...images].sort() };
};

/** The repository name of an image reference: `registry/name:tag@digest` → `name`. */
const imageNameOf = (reference = '') =>
  reference
    .split('@')[0]
    .split('/')
    .pop()
    .replace(/:[^:]*$/, '');

/**
 * The reference of a product image: `<registry>/<name>@<digest>`, or `<registry>/<name>:<digest pending>` until a
 * build records its digest.
 * @param {{registry: string, name: string, digest?: string}} params
 * @returns {string}
 * @memberof ManifestSwitch
 */
const productImageReference = ({ registry, name, digest = '' }) =>
  digest ? `${registry}/${name}@${digest}` : `${registry}/${name}:digest-pending`;

/** The job, the deploy list and the cluster flags of an engine-image CronJob command. */
const cronCommandOf = (container) => {
  const text = (container.command ?? []).join(' ');
  const match = /node bin cron (\S+) (\S+)((?: --[a-z-]+)*)/.exec(text);
  if (!match) return null;
  const flags = match[3].trim().split(/\s+/).filter(Boolean);
  const cluster = flags.map((flag) => flag.slice(2)).find((flag) => ['kind', 'k3s', 'kubeadm'].includes(flag));
  return { deployList: match[1], job: match[2], cluster: cluster ?? '', dryRun: flags.includes('--dry-run') };
};

/** The variables a switched Deployment adds: the image entry reads its deploy and environment from them. */
const SWITCH_VARIABLES = Object.freeze(['DEPLOY_ID', 'NODE_ENV']);

/**
 * The Deployment of a deploy on its product image: the image, its entry with no shell, the deploy id and environment
 * as variables, the deploy configuration read only from a ConfigMap, and a non-root container where the runtime
 * allows one. Everything else stays.
 * @param {object} doc - The current Deployment.
 * @param {{deployId: string, environment: string, image: string, entryPoint: string, nonRoot: boolean}} params
 * @returns {object}
 * @memberof ManifestSwitch
 */
const switchedDeployment = (doc, { deployId, environment, image, entryPoint, nonRoot }) => {
  const next = clone(doc);
  const pod = podSpecOf(next);
  pod.volumes = [...(pod.volumes ?? []), { name: 'deploy-conf', configMap: { name: `${deployId}-conf` } }];
  for (const container of pod.containers) {
    container.image = image;
    container.imagePullPolicy = 'IfNotPresent';
    container.command = ['node', entryPoint];
    container.env = [
      ...(container.env ?? []).filter(({ name }) => !SWITCH_VARIABLES.includes(name)),
      { name: 'DEPLOY_ID', value: deployId },
      { name: 'NODE_ENV', value: environment },
    ];
    container.volumeMounts = [
      ...(container.volumeMounts ?? []),
      { name: 'deploy-conf', mountPath: `/app/engine-private/conf/${deployId}`, readOnly: true },
    ];
    if (nonRoot)
      container.securityContext = {
        runAsNonRoot: true,
        allowPrivilegeEscalation: false,
        capabilities: { drop: ['ALL'] },
      };
  }
  return next;
};

/**
 * The CronJob of a job on the Core Job image: the job and its deploy list as arguments of the image entry, the inputs
 * of the catalog read only from a ConfigMap, the writable paths of the catalog, no engine mirror, no service account
 * token and a non-root container.
 * @param {object} doc - The current CronJob.
 * @param {{image: string, catalog: object, cronDeployId: string}} params
 * @returns {object}
 * @memberof ManifestSwitch
 */
const switchedCronJob = (doc, { image, catalog, cronDeployId }) => {
  const next = clone(doc);
  const pod = podSpecOf(next);
  const mirror = new Set(
    (pod.volumes ?? []).filter(({ hostPath }) => hostPath?.path === ENGINE_MIRROR_PATH).map(({ name }) => name),
  );
  const inputs = catalog.inputs.map((path) => path.replaceAll('<deploy-id>', cronDeployId));
  const key = (path) => path.replaceAll('/', '.');
  pod.automountServiceAccountToken = catalog.cluster !== 'none';
  pod.securityContext = { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000 };
  pod.volumes = [
    ...(pod.volumes ?? []).filter(({ name }) => !mirror.has(name)),
    {
      name: 'core-job-inputs',
      configMap: { name: `${catalog.image.name}-inputs`, items: inputs.map((path) => ({ key: key(path), path })) },
    },
    { name: 'core-job-store', hostPath: { path: '/var/lib/underpost', type: 'DirectoryOrCreate' } },
    { name: 'core-job-tmp', emptyDir: {} },
  ];
  for (const container of pod.containers) {
    const request = cronCommandOf(container);
    container.image = image;
    container.imagePullPolicy = 'IfNotPresent';
    delete container.command;
    container.args = request
      ? [
          request.job,
          request.deployList,
          ...(request.cluster ? ['--cluster', request.cluster] : []),
          ...(request.dryRun ? ['--dry-run'] : []),
        ]
      : [];
    container.securityContext = {
      readOnlyRootFilesystem: true,
      allowPrivilegeEscalation: false,
      capabilities: { drop: ['ALL'] },
    };
    container.volumeMounts = [
      ...(container.volumeMounts ?? []).filter(({ name }) => !mirror.has(name)),
      ...inputs.map((path) => ({ name: 'core-job-inputs', mountPath: `/app/${path}`, subPath: path, readOnly: true })),
      { name: 'core-job-store', mountPath: '/var/lib/underpost' },
      { name: 'core-job-tmp', mountPath: '/tmp' },
    ];
  }
  return next;
};

/**
 * The checks of one switched workload against the current one.
 * @param {object} current
 * @param {object} next
 * @param {{name: string, digest?: string, entryPoint?: string, catalog: object, nonRoot?: boolean}} target
 * @returns {Array<{id: string, state: 'pass'|'fail'|'pending'|'warn', detail: string}>}
 * @memberof ManifestSwitch
 */
const switchChecks = (current, next, target) => {
  const checks = [];
  const check = (id, state, detail) => checks.push({ id, state, detail });
  const before = podSpecOf(current);
  const after = podSpecOf(next);
  const [was] = before.containers;
  const [now] = after.containers;
  check(
    'image-family',
    imageNameOf(now.image) === target.name ? 'pass' : 'fail',
    `starts ${imageNameOf(now.image)} (was ${imageNameOf(was.image)})`,
  );
  check(
    'image-digest',
    /@sha256:[0-9a-f]{64}$/.test(now.image) ? 'pass' : 'pending',
    /@sha256:/.test(now.image) ? now.image : 'no digest until the image is built and verified (Iteration 3)',
  );
  const shell = ['/bin/sh', 'sh', '/bin/bash', 'bash'].includes(now.command?.[0]);
  check(
    'no-shell',
    shell ? 'fail' : 'pass',
    now.command ? now.command.join(' ') : `entry ${(now.args ?? []).join(' ')}`,
  );
  check(
    'secrets',
    same(now.envFrom, was.envFrom) ? 'pass' : 'fail',
    (now.envFrom ?? []).map(({ secretRef }) => secretRef?.name).join(', ') || 'none',
  );
  const kept = (was.env ?? []).every((variable) => (now.env ?? []).some((entry) => same(entry, variable)));
  const added = (now.env ?? []).filter((variable) => !(was.env ?? []).some((entry) => same(entry, variable)));
  check(
    'environment',
    kept && added.every(({ name }) => SWITCH_VARIABLES.includes(name)) ? 'pass' : 'fail',
    `kept ${(was.env ?? []).map(({ name }) => name).join(', ') || 'none'}; added ${added.map(({ name }) => name).join(', ') || 'none'}`,
  );
  check(
    'namespace',
    same(next.metadata.namespace, current.metadata.namespace) ? 'pass' : 'fail',
    next.metadata.namespace,
  );
  check(
    'placement',
    ['affinity', 'tolerations', 'nodeSelector'].every((field) => same(after[field], before[field])) ? 'pass' : 'fail',
    'affinity, tolerations and node selector kept',
  );
  const mounts = new Set((after.volumes ?? []).map(({ name }) => name));
  const unbound = (now.volumeMounts ?? []).filter(({ name }) => !mounts.has(name)).map(({ name }) => name);
  check(
    'volumes',
    unbound.length === 0 ? 'pass' : 'fail',
    unbound.length ? `no volume for ${unbound.join(', ')}` : 'every mount has a volume',
  );
  if (current.kind === 'Deployment') {
    check(
      'ports',
      same(now.ports, was.ports) ? 'pass' : 'fail',
      (now.ports ?? []).map(({ containerPort }) => containerPort).join(', ') || 'none',
    );
    const probes = ['readinessProbe', 'livenessProbe', 'startupProbe'];
    check(
      'probes',
      probes.every((probe) => same(now[probe], was[probe])) ? 'pass' : 'fail',
      'readiness, liveness and startup kept',
    );
    const path = now.readinessProbe?.httpGet?.path;
    check(
      'readiness-path',
      !target.nonRoot || path === NODE_READINESS_PATH ? 'pass' : 'warn',
      path ? `${path}` : 'not an HTTP probe',
    );
    check(
      'selectors',
      same(next.spec.selector, current.spec.selector) &&
        same(next.spec.template.metadata.labels, current.spec.template.metadata.labels)
        ? 'pass'
        : 'fail',
      'the Service selectors keep matching',
    );
    check(
      'resources',
      now.resources?.limits ? (same(now.resources, was.resources) ? 'pass' : 'fail') : 'warn',
      now.resources?.limits ? 'requests and limits kept' : 'no resource limits in the current manifest',
    );
    check(
      'configuration',
      'pending',
      `ConfigMap ${next.spec.template.spec.volumes.at(-1).configMap.name}: the conf.*.json files of the deploy; ` +
        'its .env files stay in the existing Secrets',
    );
    check(
      'non-root',
      'warn',
      target.nonRoot
        ? 'runs as the image user: the writable paths of the runtime are verified in Iteration 3'
        : 'the runtime image runs as root',
    );
    check(
      'rollback',
      next.metadata.name === current.metadata.name && same(next.spec.selector, current.spec.selector) ? 'pass' : 'fail',
      'same name and selector: a rollback changes the image only',
    );
  } else {
    const jobs = Object.keys(target.catalog.jobs ?? {});
    const [job] = now.args ?? [];
    check('job-allowlist', jobs.includes(job) ? 'pass' : 'fail', `${job ?? 'no job'} of ${jobs.join(', ')}`);
    const mirror = (after.volumes ?? []).some(({ hostPath }) => hostPath?.path === ENGINE_MIRROR_PATH);
    check(
      'no-engine-mirror',
      mirror ? 'fail' : 'pass',
      mirror ? `${ENGINE_MIRROR_PATH} is mounted` : 'no engine checkout',
    );
    check(
      'service-account',
      after.automountServiceAccountToken === false ? 'pass' : 'fail',
      `cluster access: ${target.catalog.cluster}`,
    );
    check(
      'inputs-read-only',
      (now.volumeMounts ?? []).filter(({ name }) => name === 'core-job-inputs').every(({ readOnly }) => readOnly)
        ? 'pass'
        : 'fail',
      target.catalog.inputs.join(', '),
    );
    check(
      'schedule',
      same(next.spec.schedule, current.spec.schedule) &&
        same(next.spec.concurrencyPolicy, current.spec.concurrencyPolicy)
        ? 'pass'
        : 'fail',
      `${next.spec.schedule} ${next.spec.concurrencyPolicy}`,
    );
    check('configuration', 'pending', `ConfigMap ${target.catalog.image.name}-inputs: created by the switch`);
    const volumes = new Map((after.volumes ?? []).map((volume) => [volume.name, volume]));
    const hostWrites = (now.volumeMounts ?? [])
      .filter(({ name, readOnly }) => !readOnly && volumes.get(name)?.hostPath)
      .map(({ mountPath }) => mountPath);
    // fsGroup never applies to a hostPath volume: the host directory itself must admit the job user.
    check(
      'host-paths-writable',
      hostWrites.length === 0 ? 'pass' : 'pending',
      hostWrites.length === 0
        ? 'no writable host path'
        : `${hostWrites.join(', ')}: writable by uid ${after.securityContext?.runAsUser} on the host (a host change)`,
    );
    const secretReads = (now.volumeMounts ?? [])
      .filter(({ name }) => volumes.get(name)?.secret)
      .map(({ mountPath, name }) => `${mountPath} (mode ${volumes.get(name).secret.defaultMode ?? 'default'})`);
    check(
      'secret-reads',
      secretReads.length === 0 ? 'pass' : 'warn',
      secretReads.length === 0
        ? 'no Secret volume'
        : `${secretReads.join(', ')}: uid ${after.securityContext?.runAsUser} reads them through fsGroup ` +
            `${after.securityContext?.fsGroup}; verify on a validation cluster`,
    );
  }
  return checks;
};

/**
 * The switch plan of one deploy: for each workload of its current manifests, the switched manifest, the difference
 * and the checks. The files go to `<out>/<deploy-id>/`; nothing else is written.
 * @param {object} params
 * @param {string} params.root - The workspace.
 * @param {string} params.deployId
 * @param {object} params.catalog - {@link loadDeployCatalog} output.
 * @param {{name: string}} params.image - The image target of the plan.
 * @param {string} params.registry - The OCI registry.
 * @param {string} [params.digest] - The verified image digest; pending otherwise.
 * @param {string} params.out - A directory outside the checkout.
 * @returns {{deployId: string, workloads: object[], state: 'ready'|'pending'|'blocked'}}
 * @memberof ManifestSwitch
 */
const manifestSwitchPlan = ({ root, deployId, catalog, image, registry, digest = '', out }) => {
  const runtime = catalog.runtime || 'nodejs';
  const reference = productImageReference({ registry, name: image.name, digest });
  const nonRoot = runtime !== 'lampp';
  const cronDeployId = runtime === 'core-job' ? deployId : '';
  const workloads = [];
  for (const path of workloadManifestPaths({ root, deployId, runtime })) {
    const environment = /\/build\/([^/]+)\//.exec(path)?.[1] ?? '';
    for (const current of workloadDocuments(fs.readFileSync(nodePath.join(root, path), 'utf8'))) {
      const next =
        current.kind === 'CronJob'
          ? switchedCronJob(current, { image: reference, catalog, cronDeployId })
          : switchedDeployment(current, {
              deployId,
              environment,
              image: reference,
              entryPoint: catalog.entryPoints[0],
              nonRoot,
            });
      const directory = nodePath.join(out, deployId, `${environment || 'cron'}-${current.metadata.name}`);
      fs.mkdirpSync(directory);
      const files = { current: nodePath.join(directory, 'current.yaml'), next: nodePath.join(directory, 'next.yaml') };
      fs.writeFileSync(files.current, dump(current, { lineWidth: 120, noRefs: true }));
      fs.writeFileSync(files.next, dump(next, { lineWidth: 120, noRefs: true }));
      const diff = runCommandSync(
        'diff',
        ['-u', '--label', `${path} (current)`, '--label', `${path} (switched)`, files.current, files.next],
        {
          silentOnError: true,
          disableLog: true,
        },
      ).stdout;
      fs.writeFileSync(nodePath.join(directory, 'switch.diff'), diff);
      const checks = switchChecks(current, next, { name: image.name, catalog, nonRoot });
      fs.writeFileSync(nodePath.join(directory, 'checks.json'), `${JSON.stringify(checks, null, 2)}\n`);
      workloads.push({ source: path, kind: current.kind, name: current.metadata.name, directory, checks });
    }
  }
  const states = workloads.flatMap(({ checks }) => checks.map(({ state }) => state));
  return {
    deployId,
    runtime,
    image: reference,
    workloads,
    state:
      workloads.length === 0 || states.includes('fail') ? 'blocked' : states.includes('pending') ? 'pending' : 'ready',
  };
};

export {
  ENGINE_MIRROR_PATH,
  SWITCH_VARIABLES,
  SWITCH_ENVIRONMENTS,
  currentWorkloadImages,
  imageNameOf,
  manifestSwitchPlan,
  productImageReference,
  switchChecks,
  switchedCronJob,
  switchedDeployment,
  workloadManifestPaths,
};
