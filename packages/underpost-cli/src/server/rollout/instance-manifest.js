/**
 * The manifest render of the custom instances of a deployment, and the image build of an instance project. The render
 * is local: it reads no cluster and builds no image.
 * @module packages/underpost-cli/src/server/rollout/instance-manifest.js
 * @namespace InstanceManifest
 */

import fs from 'fs-extra';
import nodePath from 'node:path';
import dotenv from 'dotenv';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { instanceProjectPathFactory } from '@underpostnet/runtime/config';
import { writeEnv } from '@underpostnet/runtime/state';
import {
  dispatchBuildInstanceEnv,
  instanceEnvFilePath,
  instanceHttpRouteRulesFactory,
  instancePortFactory,
  instanceProxyRoutesFactory,
  instanceStatusPageEntriesFactory,
  loadConfInstances,
  loadProjectInstanceEnvBuilder,
  resolveEnvScoped,
  selectConfInstances,
  undeclaredInstanceBuildsFactory,
} from '../runtime/conf.js';
import { buildKindPorts } from '../network/router.js';
import Underpost from '../../index.js';

const logger = loggerFactory(import.meta);

const refusal = (message) => Object.assign(new Error(message), { expected: true });

/** The manifests a render writes beside `deployment.yaml`, in the project and in the private build. */
const SIBLING_MANIFESTS = Object.freeze([
  'pv-pvc.yaml',
  'traffic-service.yaml',
  'proxy.yaml',
  'gateway.yaml',
  'httproute.yaml',
  'grpc-service.yaml',
]);

/** The image an instance runs: its own, else the engine image of this version. */
const instanceImageOf = (instance) => instance.image || `underpost/underpost-engine:${Underpost.version}`;

/**
 * The instances a render selects. A template id selects every world of its family; `instanceOnly` selects the one id.
 * @param {object} params
 * @param {string} params.deployId
 * @param {string} params.instanceId
 * @param {boolean} [params.instanceOnly]
 * @returns {{instances: object[], selected: object[]}}
 * @memberof InstanceManifest
 */
const selectInstances = ({ deployId, instanceId, instanceOnly = false }) => {
  const instances = loadConfInstances(deployId);
  const selected = instanceOnly
    ? instances.filter((instance) => instance.id === instanceId)
    : selectConfInstances(instances, instanceId);
  if (selected.length === 0)
    throw refusal(`Instance with id '${instanceId}' not found in conf.instances.json for deployId '${deployId}'`);
  return { instances, selected };
};

/**
 * Builds the image of an instance project from its Dockerfile and loads it into the cluster.
 * @param {object} params
 * @param {string} params.deployId
 * @param {string} params.instanceId
 * @param {string} params.env
 * @param {'kind'|'kubeadm'|'k3s'} params.cluster
 * @param {boolean} [params.reset] - Removes the earlier image first.
 * @returns {{image: string, cluster: string, path: string}}
 * @memberof InstanceManifest
 */
const buildInstanceImage = ({ deployId, instanceId, env, cluster, reset = false }) => {
  const {
    selected: [instance],
  } = selectInstances({ deployId, instanceId, instanceOnly: true });
  const path = instanceProjectPathFactory(instance);
  const image = instanceImageOf(instance);
  Underpost.image.build({
    path,
    imageName: image,
    podmanSave: true,
    imageOutPath: path,
    kind: cluster === 'kind',
    kubeadm: cluster === 'kubeadm',
    k3s: cluster === 'k3s',
    reset,
    dev: env === 'development',
  });
  logger.info('Instance image built and loaded', { image, cluster });
  return { image, cluster, path };
};

/** Copies the Dockerfile of an instance into its manifest directory: `Dockerfile.dev` first in development. */
const copyDockerfile = ({ instance, rootPath, env, target }) => {
  const base = instance.runtime ? `src/runtime/${instance.runtime}` : rootPath;
  const candidates = env === 'development' ? [`${base}/Dockerfile.dev`, `${base}/Dockerfile`] : [`${base}/Dockerfile`];
  const source = candidates.find((path) => fs.existsSync(path));
  if (!source) return logger.warn(`Dockerfile not found; tried: ${candidates.join(', ')}`);
  if (env === 'development' && !source.endsWith('.dev'))
    logger.warn(`The development render found no Dockerfile.dev; it uses ${source}`);
  fs.copyFileSync(source, target);
};

/** Writes both environment files of a world from the files of its template, through the deploy env builder. */
const writeInstanceEnvs = ({ deployId, instance, builder }) => {
  const containerOf = (env) => `${deployId}-${instance.id}-${env}`;
  fs.mkdirpSync(nodePath.dirname(instanceEnvFilePath(deployId, instance.id, 'production')));
  for (const env of ['development', 'production']) {
    const templateEnvPath = instanceEnvFilePath(deployId, instance.templateId, env);
    if (!fs.existsSync(templateEnvPath)) throw new Error(`Missing canonical env file: ${templateEnvPath}`);
    writeEnv(
      instanceEnvFilePath(deployId, instance.id, env),
      dispatchBuildInstanceEnv({
        deployId,
        instance,
        environment: env,
        baseEnv: dotenv.parse(fs.readFileSync(templateEnvPath, 'utf8')),
        containerDeployId: containerOf(env),
        builders: builder ? { [deployId]: builder } : {},
      }),
    );
  }
  logger.info('Instance env written', { instance: instance.id, builder: builder?.name || 'canonical-copy' });
};

/** Copies the production artifacts of the default world to the project root, with its image workflows. */
const publishToProjectRoot = ({ instance, rootPath, envManifestPath }) => {
  const dockerfile = `${envManifestPath}/Dockerfile`;
  if (fs.existsSync(dockerfile)) fs.copyFileSync(dockerfile, `${rootPath}/Dockerfile`);
  fs.copyFileSync(`${envManifestPath}/deployment.yaml`, `${rootPath}/deployment.yaml`);
  // Absence is mirrored too: the project never ships a manifest the render stopped producing.
  for (const name of SIBLING_MANIFESTS) {
    const source = `${envManifestPath}/${name}`;
    if (fs.existsSync(source)) fs.copyFileSync(source, `${rootPath}/${name}`);
    else fs.removeSync(`${rootPath}/${name}`);
  }
  const copies = [];
  const runtime = instance.runtime;
  if (runtime) {
    copies.push([`src/runtime/${runtime}/Dockerfile.dev`, `${rootPath}/Dockerfile.dev`]);
    copies.push([`./.github/workflows/docker-image.${runtime}.dev.ci.yml`, `${rootPath}/.github/workflows/`]);
  }
  copies.push([`./.github/workflows/docker-image.${runtime}.ci.yml`, `${rootPath}/.github/workflows/`]);
  for (const [source, target] of copies) {
    if (!fs.existsSync(source)) continue;
    const destination = target.endsWith('/') ? `${target}${nodePath.basename(source)}` : target;
    fs.mkdirpSync(nodePath.dirname(destination));
    fs.copyFileSync(source, destination);
  }
  logger.info('Production artifacts copied to the project root', { rootPath });
};

/**
 * Renders the manifests of one world into `<project>/manifests/deployments/<id>-<env>/` and into the private build of
 * the instance. The default world of a family also publishes its production artifacts to the project root.
 * @param {object} params
 * @param {string} params.deployId
 * @param {object} params.instance - The conf entry of the world.
 * @param {string} params.env
 * @param {string} params.traffic - The colour the manifests carry.
 * @param {number} params.replicas
 * @param {object} params.options - The scope: cluster, namespaces, routes, node and pod resources.
 * @returns {{instanceId: string, path: string}}
 * @memberof InstanceManifest
 */
const renderInstanceManifest = async ({ deployId, instance, env, traffic, replicas, options }) => {
  const id = instance.id;
  const rootPath = instanceProjectPathFactory(instance);
  const envManifestPath = `${rootPath}/manifests/deployments/${id}-${env}`;
  const namespace = Underpost.namespace.of('workloads', { options });
  fs.mkdirpSync(envManifestPath);
  copyDockerfile({ instance, rootPath, env, target: `${envManifestPath}/Dockerfile` });

  const workload = `${deployId}-${id}`;
  const image = instanceImageOf(instance);
  const fromPort = instancePortFactory({ instance, env });
  const toPort = instancePortFactory({ instance, env, container: true });
  const cmd = instance.cmd[env].map((line) =>
    line.replaceAll(
      '{{grpc-service-dns}}',
      Underpost.namespace.serviceFqdn({
        service: Underpost.deploy.grpcServiceNameFactory({ deployId, env }),
        namespace,
        port: 50051,
        options,
      }),
    ),
  );
  // An env-scoped lifecycle block can carry the image pull policy of the container.
  const { lifecycle, imagePullPolicy } = Underpost.deploy.extractInstanceImagePullPolicy(
    resolveEnvScoped(instance.lifecycle, env),
  );
  const deploymentYaml =
    `---\n` +
    Underpost.deploy
      .deploymentYamlPartsFactory({
        deployId: workload,
        env,
        suffix: traffic,
        resources: Underpost.deploy.resourcesFactory(options),
        replicas,
        image,
        namespace,
        volumes: instance.volumes,
        cmd,
        lifecycle,
        readinessProbe: Underpost.deploy.requiredReadinessProbeFactory({
          probe: resolveEnvScoped(instance.readinessProbe, env),
          port: toPort,
        }),
        livenessProbe: resolveEnvScoped(instance.livenessProbe, env),
        containerPort: toPort,
        imagePullPolicy: options.imagePullPolicy || imagePullPolicy,
        scheduling: Underpost.namespace.podScheduling({
          resource: 'workloads',
          environment: env,
          node: options.nodeName,
        }),
      })
      .replace('{{ports}}', buildKindPorts(fromPort, toPort));
  fs.writeFileSync(`${envManifestPath}/deployment.yaml`, deploymentYaml, 'utf8');

  // The same set `run instance` applies, scoped to this world: one PV and PVC per volume claim.
  const dataNodes = Underpost.deploy.resolveDeployNodes({
    node: options.nodeName,
    kind: options.kind,
    kubeadm: options.kubeadm,
    k3s: options.k3s,
    env,
  });
  const pvPvcYaml = (instance.volumes || [])
    .filter((volume) => volume.claimName)
    .map((volume) => {
      const pvId = `${volume.claimName.replace('pvc-', 'pv-')}-${workload}-${env}-${traffic}`;
      return `---\n${Underpost.deploy.persistentVolumeFactory({
        pvcId: `${volume.claimName}-${workload}-${env}-${traffic}`,
        namespace,
        hostPath: `/home/dd/engine/volume/${pvId}`,
        nodeNames: dataNodes,
      })}\n`;
    })
    .join('');
  // A status route goes only to a page the project ships; the render reads it and never places it.
  const statusPageEntries = instanceStatusPageEntriesFactory({ instances: [instance] }).filter((entry) =>
    fs.existsSync(entry.sourcePath),
  );
  const gatewayName = Underpost.ingress.gatewayNameFactory({ deployId, env });
  const parentGrpcServicePath = `./engine-private/conf/${deployId}/build/${env}/grpc-service.yaml`;
  const instanceBuildDir = `./engine-private/conf/${deployId}/instances/${id}/build/${env}`;
  fs.mkdirpSync(instanceBuildDir);
  fs.writeFileSync(`${instanceBuildDir}/deployment.yaml`, deploymentYaml, 'utf8');
  const siblings = {
    'pv-pvc.yaml': pvPvcYaml,
    'traffic-service.yaml': Underpost.deploy.trafficServiceYamlFactory({
      deployId: workload,
      env,
      traffic,
      namespace,
      fromPort,
      toPort,
    }),
    // The route of this world only; `instance-promote` applies the whole host proxy.
    'proxy.yaml':
      Underpost.ingress.baseProxyYamlFactory({ host: instance.host, env, options }) +
      instanceProxyRoutesFactory({ deployId, instances: [instance], env, trafficById: { [id]: traffic } }),
    // The parent deploy owns the one Gateway of the host.
    'gateway.yaml': '',
    'httproute.yaml': Underpost.ingress.httpRouteYamlFactory({
      host: instance.host,
      options,
      parentName: gatewayName,
      owner: gatewayName,
      rules: instanceHttpRouteRulesFactory({
        deployId,
        instances: [instance],
        env,
        trafficById: { [id]: traffic },
        options,
        servedStatuses: statusPageEntries.map((page) => `${page.status}`),
      }),
    }),
    'grpc-service.yaml': fs.existsSync(parentGrpcServicePath) ? fs.readFileSync(parentGrpcServicePath, 'utf8') : '',
  };
  // An empty manifest fails `kubectl apply`: writeManifest removes it instead.
  for (const [name, content] of Object.entries(siblings))
    for (const dir of [envManifestPath, instanceBuildDir])
      Underpost.deploy.writeManifest({ filePath: `${dir}/${name}`, content });
  const { gatewayClassName, http3 } = Underpost.ingress.gatewayApiConfigFactory(options, env);
  logger.info('Instance manifests written', {
    instance: id,
    env,
    traffic,
    image,
    project: envManifestPath,
    enginePrivate: instanceBuildDir,
    gatewayClass: gatewayClassName,
    http3,
    statusPages: statusPageEntries.length,
  });

  if (instance.templateId)
    writeInstanceEnvs({ deployId, instance, builder: await loadProjectInstanceEnvBuilder(deployId) });
  const isDefaultInstance = !instance.templateId || instance.id === instance.templateId;
  if (env === 'production' && isDefaultInstance) publishToProjectRoot({ instance, rootPath, envManifestPath });
  return { instanceId: id, path: envManifestPath };
};

/**
 * Renders the manifests of an instance, or of every world of its family. A family render first removes the builds of
 * the worlds the topology no longer declares.
 * @param {object} params
 * @param {string} params.deployId
 * @param {string} params.instanceId
 * @param {boolean} [params.instanceOnly]
 * @param {string} params.env
 * @param {string} params.traffic
 * @param {number} params.replicas
 * @param {object} params.options - The scope of {@link renderInstanceManifest}.
 * @returns {Promise<{removed: string[], rendered: Array<{instanceId: string, path: string}>}>}
 * @memberof InstanceManifest
 */
const renderInstanceManifests = async ({
  deployId,
  instanceId,
  instanceOnly = false,
  env,
  traffic,
  replicas,
  options,
}) => {
  const { instances, selected } = selectInstances({ deployId, instanceId, instanceOnly });
  const removed = instanceOnly
    ? []
    : undeclaredInstanceBuildsFactory({
        family: instanceId,
        instances,
        env,
        deploymentsPath: `${instanceProjectPathFactory(selected[0])}/manifests/deployments`,
        buildsPath: `./engine-private/conf/${deployId}/instances`,
      });
  for (const target of removed) fs.removeSync(target);
  if (removed.length) logger.info('Removed the builds of undeclared worlds', removed);
  const rendered = [];
  for (const instance of selected)
    rendered.push(await renderInstanceManifest({ deployId, instance, env, traffic, replicas, options }));
  return { removed, rendered };
};

export { SIBLING_MANIFESTS, buildInstanceImage, renderInstanceManifest, renderInstanceManifests };
