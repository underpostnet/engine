/**
 * The local dd-cyberia Docker stack: the dev images of engine-cyberia, cyberia-server and
 * cyberia-client, built from one source, and the compose stack run on them. Nothing is published.
 *
 *   local  the working trees of this workspace: the engine, the deployment, the content artifact
 *          and the game checkouts.
 *   clone  the repositories of a source channel: the deployment at its branch tip, every other
 *          repository at the revision its lock pins.
 *
 * @module src/projects/cyberia/stack/local-stack.js
 * @namespace CyberiaLocalStack
 */

import fs from 'fs-extra';
import nodePath from 'path';
import { API_BASE_PATH } from '@underpostnet/runtime/routes';
import { channelRepository, engineSourceRepoFactory } from '@underpostnet/runtime/repository';
import { safeGitOutput } from '@underpostnet/runtime/git';
import { CYBERIA_VERSION } from './product-version.js';
import { resolveGraphLayout } from '../../../client/components/cyberia/SharedDefaultsCyberia.js';
import { openContentArtifact } from '../content/content-artifact.js';
import { SERVER_READY_PATH, STACK_IMAGES, stackAddresses } from '../compose-stack.js';
import { RELEASE_CONTENT } from '../content/release-content.js';
import { CYBERIA_PUBLIC_HOST } from './domain-ownership.js';

/**
 * The sources an image build can take.
 * @memberof CyberiaLocalStack
 */
const STACK_SOURCES = Object.freeze(['local', 'clone']);

/**
 * The images of the stack, in build order.
 * @memberof CyberiaLocalStack
 */
const STACK_IMAGE_IDS = Object.freeze(Object.keys(STACK_IMAGES));

/**
 * The work directory of the local stack: build contexts, clones and image archives.
 * @memberof CyberiaLocalStack
 */
const STACK_WORKDIR = nodePath.resolve('build', 'dev-env');

/**
 * @param {string} source
 * @returns {string} The source.
 * @throws {Error} When the source is unknown.
 * @memberof CyberiaLocalStack
 */
const assertStackSource = (source) => {
  if (!STACK_SOURCES.includes(source)) throw new Error(`--source is ${STACK_SOURCES.join(' or ')}, not "${source}"`);
  return source;
};

/**
 * @param {string[]} ids
 * @returns {string[]} The ids, or every stack image when none is named.
 * @throws {Error} When an id names no stack image.
 * @memberof CyberiaLocalStack
 */
const assertStackImages = (ids) => {
  const unknown = ids.filter((id) => !STACK_IMAGE_IDS.includes(id));
  if (unknown.length) throw new Error(`${unknown.join(', ')}: not a stack image; use ${STACK_IMAGE_IDS.join(', ')}`);
  return ids.length ? ids : [...STACK_IMAGE_IDS];
};

/**
 * The stage every stack Dockerfile builds its image in. Its tagged image is the build cache.
 * @memberof CyberiaLocalStack
 */
const STACK_BUILDER_STAGE = 'builder';

/**
 * The local dev image of a stack image: the name its build gives it, the reference compose runs, and
 * the name of its builder stage, which keeps one tag across versions.
 * @param {string} id
 * @returns {{name:string, repository:string, tag:string, builder:string}}
 * @memberof CyberiaLocalStack
 */
const localImage = (id) => ({
  name: `${id}-dev:${CYBERIA_VERSION}`,
  repository: `localhost/${id}-dev`,
  tag: CYBERIA_VERSION,
  builder: `${id}-dev:${STACK_BUILDER_STAGE}`,
});

/**
 * The compose variables that run the stack on the local dev images. They go in the process
 * environment of the compose command, which wins over compose.env.
 * @returns {Object<string,string>}
 * @memberof CyberiaLocalStack
 */
const localImageEnv = () =>
  Object.fromEntries(
    Object.entries(STACK_IMAGES).flatMap(([id, prefix]) => {
      const { repository, tag } = localImage(id);
      return [
        [`${prefix}_IMAGE`, repository],
        [`${prefix}_TAG`, tag],
      ];
    }),
  );

/**
 * The build args of an engine image that clones its sources: the engine repository of the channel,
 * and the channel's repositories of the deployment and the content.
 * @param {object} params
 * @param {string} params.channel - `public` or `private`.
 * @param {string} params.deploymentRepository - The public deployment repository, `owner/repo`.
 * @param {string} params.contentRepository - The public content repository, `owner/repo`.
 * @returns {Object<string,string>}
 * @memberof CyberiaLocalStack
 */
const engineCloneArgs = ({ channel, deploymentRepository, contentRepository }) => {
  const [owner] = deploymentRepository.split('/');
  return {
    CYBERIA_SOURCE: 'clone',
    ENGINE_REPOSITORY: `${owner}/${engineSourceRepoFactory('dd-cyberia', channel)}`,
    DEPLOYMENT_REPOSITORY: channelRepository(deploymentRepository, channel),
    CONTENT_REPOSITORY: channelRepository(contentRepository, channel),
  };
};

/**
 * Copies the tracked and untracked files of a working tree; the ignored ones stay out.
 * @param {string} from - A git working tree.
 * @param {string} to
 * @memberof CyberiaLocalStack
 */
const copyWorkingTree = (from, to) => {
  for (const file of safeGitOutput(from, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0'))
    if (file && fs.existsSync(nodePath.join(from, file)))
      fs.copySync(nodePath.join(from, file), nodePath.join(to, file));
};

/**
 * Stages the local sources of the engine image under `<context>/source`: the engine, deployment and
 * content working trees, and the content artifact once it opens intact.
 * @param {object} params
 * @param {string} params.context - The build context.
 * @param {string} params.engineRoot
 * @param {string} params.deploymentRoot
 * @param {string} params.contentRoot
 * @returns {string} The staged source directory.
 * @memberof CyberiaLocalStack
 */
const stageLocalEngineSource = ({ context, engineRoot, deploymentRoot, contentRoot }) => {
  openContentArtifact(contentRoot);
  const source = nodePath.join(context, 'source');
  fs.removeSync(source);
  copyWorkingTree(engineRoot, nodePath.join(source, 'engine'));
  copyWorkingTree(deploymentRoot, nodePath.join(source, 'cyberia-deployment'));
  copyWorkingTree(contentRoot, nodePath.join(source, 'cyberia-content'));
  fs.copySync(nodePath.join(contentRoot, 'dist'), nodePath.join(source, 'cyberia-content', 'dist'));
  return source;
};

/**
 * Refuses a command line with `--docker-stack` outside a container of the Docker stack: the flag names no protected
 * operation, so it must reach no other database.
 * @param {string[]} argv - The command line after the CLI name.
 * @param {{env?:object, marker?:string}} [options] - `marker` is the file Docker puts in each container.
 * @throws {Error} When this process runs on a host or in a Kubernetes pod.
 * @memberof CyberiaLocalStack
 */
const assertDockerStack = (argv, { env = process.env, marker = '/.dockerenv' } = {}) => {
  if (!argv.some((word) => word.split('=')[0] === '--docker-stack')) return;
  if (env.KUBERNETES_SERVICE_HOST || !fs.existsSync(marker))
    throw new Error('--docker-stack runs only in a container of the Docker stack (cyberia run-workflow dev-env)');
};

/**
 * The universe the stack bootstrap seeds: every release world on its default cell, and a two-way
 * link from the world at `/` to each other world.
 * @returns {{code:string, name:string, instances:Object[], links:Object[]}}
 * @memberof CyberiaLocalStack
 */
const stackUniverse = () => {
  const codes = RELEASE_CONTENT.instances.map(({ instanceCode }) => instanceCode);
  const [root, ...others] = codes;
  return {
    code: 'cyberia',
    name: 'Cyberia',
    instances: resolveGraphLayout(codes, [], 'instanceCode'),
    links: others.map((target) => ({ sourceInstanceCode: root, targetInstanceCode: target, bidirectional: true })),
  };
};

/**
 * The ways this host runs the Cyberia runtimes, with the env file that names the admin account of each: `debug` runs
 * them as processes over the services of the sandbox (`cyberia debug`), `docker` as containers (`dev-env`).
 * @memberof CyberiaLocalStack
 */
const LOCAL_RUNTIMES = Object.freeze({
  debug: 'engine-private/conf/dd-cyberia/.env.development',
  docker: 'engine-private/conf/dd-cyberia/docker-compose/cyberia/compose.env',
});

/**
 * The requests that show the running stack serves: Studio, its assets, the content, the seeded universe and the
 * website, then the client page, the server and the WebSocket of each world.
 * @param {string} [runtime='docker'] - One of {@link LOCAL_RUNTIMES}. The gateway of a debug run answers every world
 *   on the port of the first one.
 * @returns {Array<{name:string, url:string}>}
 * @memberof CyberiaLocalStack
 */
const stackProbes = (runtime = 'docker') => {
  const { hosts, dataPlane, client, worlds } = stackAddresses('dd-cyberia');
  const studio = hosts[dataPlane];
  return [
    { name: 'cyberia-studio', url: `${studio}/` },
    { name: 'cyberia-assets', url: `${studio}/assets/ui-icons/bag.png` },
    { name: 'cyberia-content', url: `${studio}/${API_BASE_PATH}/cyberia-content-release/active` },
    {
      name: 'cyberia-universe',
      url: `${studio}/${API_BASE_PATH}/cyberia-universe/instance/${worlds[0].instanceCode}`,
    },
    { name: 'cyberia-public', url: `${hosts[CYBERIA_PUBLIC_HOST]}/` },
    ...worlds.flatMap(({ path, instanceCode, server: container }) => {
      const server = runtime === 'debug' ? `${worlds[0].server}${path === '/' ? '' : path}` : container;
      return [
        { name: `cyberia-client ${instanceCode}`, url: `${client}${path}` },
        { name: `cyberia-server ${instanceCode}`, url: `${server}${SERVER_READY_PATH}` },
        { name: `cyberia-server socket ${instanceCode}`, url: `${server.replace(/^http/, 'ws')}/ws` },
      ];
    }),
  ];
};

/** Opens and closes a WebSocket: `101` when the server takes the upgrade. */
const upgradeStatus = (url, signal) =>
  new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    signal.addEventListener('abort', () => reject(signal.reason));
    socket.addEventListener('error', () => reject(new Error('upgrade refused')));
    socket.addEventListener('open', () => {
      socket.close();
      resolve(101);
    });
  });

/**
 * Sends one probe.
 * @param {{url:string}} probe - An entry of {@link stackProbes}.
 * @returns {Promise<{status:number|string, ok:boolean}>}
 * @memberof CyberiaLocalStack
 */
const requestProbe = async ({ url }) => {
  const signal = AbortSignal.timeout(10000);
  try {
    if (url.startsWith('ws:')) return { status: await upgradeStatus(url, signal), ok: true };
    const { status, ok } = await fetch(url, { signal });
    return { status, ok };
  } catch (error) {
    return { status: error.cause?.code || error.message, ok: false };
  }
};

export {
  LOCAL_RUNTIMES,
  STACK_BUILDER_STAGE,
  STACK_IMAGE_IDS,
  STACK_SOURCES,
  STACK_WORKDIR,
  assertDockerStack,
  assertStackImages,
  assertStackSource,
  copyWorkingTree,
  engineCloneArgs,
  localImage,
  localImageEnv,
  requestProbe,
  stackProbes,
  stackUniverse,
  stageLocalEngineSource,
};
