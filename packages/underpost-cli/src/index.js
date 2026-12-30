/**
 * Underpost index npm package
 * @module packages/underpost-cli/src/index.js
 * @namespace Underpost
 */

import UnderpostBaremetal from './cli/baremetal.js';
import UnderpostApp from './cli/app.js';
import UnderpostHost from './cli/host.js';
import UnderpostCloudInit from './cli/cloud-init.js';
import UnderpostKickStart from './cli/kickstart.js';
import UnderpostCluster from './cli/cluster.js';
import UnderpostDB from './cli/db.js';
import UnderpostDeploy from './cli/deploy.js';
import UnderpostDockerCompose from './cli/docker-compose.js';
import UnderpostEvent from './cli/event.js';
import UnderpostKubectl from './cli/kubectl.js';
import UnderpostFileStorage from './cli/fs.js';
import UnderpostGithub from './cli/github.js';
import UnderpostGraphify from './cli/graphify.js';
import UnderpostIPFS from './cli/ipfs.js';
import UnderpostImage from './cli/image.js';
import UnderpostIngress from './cli/ingress.js';
import UnderpostLxd from './cli/lxd.js';
import UnderpostMonitor from './cli/monitor.js';
import UnderpostNamespace from './cli/namespace.js';
import UnderpostContract from './cli/contract.js';
import UnderpostPackage from './cli/package.js';
import UnderpostRepository from './cli/repository.js';
import UnderpostRun from './cli/run.js';
import UnderpostSandbox from './cli/sandbox.js';
import UnderpostSecret from './cli/secrets.js';
import UnderpostSite from './cli/site.js';
import UnderpostSocketSecurity from './cli/socketsecurity.js';
import UnderpostSSH from './cli/ssh.js';
import UnderpostState from './cli/state.js';
import UnderpostTest from './cli/test.js';
import UnderpostTls from './cli/tls.js';
import UnderpostRelease from './cli/release.js';
import UnderpostSourceRelease from './cli/source-release.js';
import UnderpostDeployment from './cli/deployment.js';
import UnderpostSystemProvisionig from './cli/system.js';
import UnderpostVultr from './cli/vultr.js';
import UnderpostWireguard from './cli/wireguard.js';

import UnderpostDns from './server/network/dns.js';
import UnderpostFirewall from './server/network/firewall.js';
import UnderpostIp from './server/network/ip.js';
import UnderpostBackup from './server/storage/backup.js';
import UnderpostCron from './server/ops/cron.js';
import UnderpostStartUp from './server/runtime/start.js';
import { importProvider } from './server/runtime/provider.js';

/** The client build module: it loads on the first call. */
const clientBuildApi = async () =>
  (
    await importProvider({
      feature: 'the client build',
      name: '@underpostnet/pwa-builder',
      load: () => import('./cli/client.js'),
    })
  ).default.API;

/** The client build domain. */
const clientBuildDomain = {
  callback: async (...args) => (await clientBuildApi()).callback(...args),
  syncDataDeploy: async () => (await clientBuildApi()).syncDataDeploy(),
};

/** The static site domain: its module loads on the first call. */
const staticSiteDomain = {
  callback: async (...args) =>
    (
      await importProvider({
        feature: 'the static site build',
        name: '@underpostnet/pwa-builder',
        load: () => import('./cli/static.js'),
      })
    ).default.API.callback(...args),
};

/**
 * Underpost main module methods
 * @class Underpost
 * @memberof Underpost
 */
class Underpost {
  /**
   * Underpost engine version
   * @static
   * @type {String}
   * @memberof Underpost
   */
  static version = 'v4.5.0';

  /**
   * Required Node.js major version
   * @static
   * @type {String}
   * @memberof Underpost
   */
  static majorNodejsVersion = 'v24';

  /**
   * Repository cli API
   * @static
   * @type {UnderpostRepository.API}
   * @memberof Underpost
   */
  static get repo() {
    return UnderpostRepository.API;
  }
  /**
   * GitHub cli API
   * @static
   * @type {UnderpostGithub.API}
   * @memberof Underpost
   */
  static get github() {
    return UnderpostGithub.API;
  }
  /**
   * Client build cli API. It loads on its first call, so a command that builds no client never loads
   * the client build or its dependencies.
   * @static
   * @type {{callback: Function}}
   * @memberof Underpost
   */
  static get client() {
    return clientBuildDomain;
  }
  /**
   * Static site cli API. It loads on its first call, as {@link Underpost.client} does.
   * @static
   * @type {{callback: Function}}
   * @memberof Underpost
   */
  static get static() {
    return staticSiteDomain;
  }

  /**
   * Cluster cli API
   * @static
   * @type {UnderpostCluster.API}
   * @memberof Underpost
   */
  static get cluster() {
    return UnderpostCluster.API;
  }
  /**
   * Image cli API
   * @static
   * @type {UnderpostImage.API}
   * @memberof Underpost
   */
  static get image() {
    return UnderpostImage.API;
  }
  /**
   * Secrets cli API
   * @static
   * @type {UnderpostSecret.API}
   * @memberof Underpost
   */
  static get host() {
    return UnderpostHost.API;
  }
  /**
   * App deployment environment domain cli API
   * @static
   * @type {UnderpostApp.API}
   * @memberof Underpost
   */
  static get app() {
    return UnderpostApp.API;
  }
  /**
   * Workload secret store domain cli API
   * @static
   * @type {UnderpostSecret.API}
   * @memberof Underpost
   */
  static get state() {
    return UnderpostState.API;
  }
  /**
   * Workload secret store domain cli API
   * @static
   * @type {UnderpostSecret.API}
   * @memberof Underpost
   */
  static get secret() {
    return UnderpostSecret.API;
  }
  /**
   * Database cli API
   * @static
   * @type {UnderpostDB.API}
   * @memberof Underpost
   */
  static get db() {
    return UnderpostDB.API;
  }
  /**
   * Kubectl cli API
   * @static
   * @type {UnderpostKubectl.API}
   * @memberof Underpost
   */
  static get kubectl() {
    return UnderpostKubectl.API;
  }
  /**
   * Deployment cli API
   * @static
   * @type {UnderpostDeploy.API}
   * @memberof Underpost
   */
  static get deploy() {
    return UnderpostDeploy.API;
  }
  /**
   * Docker Compose pipeline cli API
   * @static
   * @type {UnderpostDockerCompose.API}
   * @memberof Underpost
   */
  static get dockerCompose() {
    return UnderpostDockerCompose.API;
  }
  /**
   * File Storage cli API
   * @static
   * @type {UnderpostFileStorage.API}
   * @memberof Underpost
   */
  static get fs() {
    return UnderpostFileStorage.API;
  }
  /**
   * IPFS cli API
   * @static
   * @type {UnderpostIPFS.API}
   * @memberof Underpost
   */
  static get ipfs() {
    return UnderpostIPFS.API;
  }
  /**
   * Ingress cli API: host ownership, the routing object of each host and routing reconciliation
   * @static
   * @type {UnderpostIngress.API}
   * @memberof Underpost
   */
  static get ingress() {
    return UnderpostIngress.API;
  }
  /**
   * Machine contract cli API: the versioned capabilities another program runs as a subprocess
   * @static
   * @type {UnderpostContract.API}
   * @memberof Underpost
   */
  static get contract() {
    return UnderpostContract.API;
  }
  /**
   * Kubernetes namespace placement cli API
   * @static
   * @type {UnderpostNamespace.API}
   * @memberof Underpost
   */
  static get namespace() {
    return UnderpostNamespace.API;
  }
  /**
   * Development Sandbox cli API
   * @static
   * @type {UnderpostSandbox.API}
   * @memberof Underpost
   */
  static get sandbox() {
    return UnderpostSandbox.API;
  }
  /**
   * Monitor cli API
   * @static
   * @type {UnderpostMonitor.API}
   * @memberof Underpost
   */
  static get monitor() {
    return UnderpostMonitor.API;
  }
  /**
   * Operational event dispatcher cli API
   * @static
   * @type {UnderpostEvent.API}
   * @memberof Underpost
   */
  static get event() {
    return UnderpostEvent.API;
  }
  /**
   * SSH cli API
   * @static
   * @type {UnderpostSSH.API}
   * @memberof Underpost
   */
  static get ssh() {
    return UnderpostSSH.API;
  }
  /**
   * LXD cli API
   * @static
   * @type {UnderpostLxd.API}
   * @memberof Underpost
   */
  static get lxd() {
    return UnderpostLxd.API;
  }

  /**
   * Cloud Init cli API
   * @static
   * @type {UnderpostCloudInit.API}
   * @memberof Underpost
   */
  static get cloudInit() {
    return UnderpostCloudInit.API;
  }

  /**
   * KickStart cli API
   * @static
   * @type {UnderpostKickStart.API}
   * @memberof Underpost
   */
  static get kickstart() {
    return UnderpostKickStart.API;
  }

  /**
   * Run cli API
   * @static
   * @type {UnderpostRun.API}
   * @memberof Underpost
   */
  static get run() {
    return UnderpostRun.API;
  }

  /**
   * Baremetal cli API
   * @static
   * @type {UnderpostBaremetal.API}
   * @memberof Underpost
   */
  static get baremetal() {
    return UnderpostBaremetal.API;
  }

  /**
   * System Provisioning cli API
   * @static
   * @type {UnderpostSystemProvisionig.API}
   * @memberof Underpost
   */
  static get system() {
    return UnderpostSystemProvisionig.API;
  }

  /**
   * Edge hub WireGuard/HAProxy cli API
   * @static
   * @type {UnderpostWireguard.API}
   * @memberof Underpost
   */
  static get wireguard() {
    return UnderpostWireguard.API;
  }

  /**
   * Vultr bandwidth guard cli API
   * @static
   * @type {UnderpostVultr.API}
   * @memberof Underpost
   */
  static get vultr() {
    return UnderpostVultr.API;
  }

  /**
   * Dynamic DNS API
   * @static
   * @type {UnderpostDns.API}
   * @memberof Underpost
   */
  static get dns() {
    return UnderpostDns.API;
  }

  /**
   * IP address and IPv4 binding API
   * @static
   * @type {UnderpostIp.API}
   * @memberof Underpost
   */
  static get ip() {
    return UnderpostIp.API;
  }

  /**
   * Host firewall API
   * @static
   * @type {UnderpostFirewall.API}
   * @memberof Underpost
   */
  static get firewall() {
    return UnderpostFirewall.API;
  }

  /**
   * BackUp server API
   * @static
   * @type {UnderpostBackup.API}
   * @memberof Underpost
   */
  static get backup() {
    return UnderpostBackup.API;
  }

  /**
   * Cron server API
   * @static
   * @type {UnderpostCron.API}
   * @memberof Underpost
   */
  static get cron() {
    return UnderpostCron.API;
  }

  /**
   * Start Up server API
   * @static
   * @type {UnderpostStartUp.API}
   * @memberof Underpost
   */
  static get start() {
    return UnderpostStartUp.API;
  }

  /**
   * TLS lifecycle cli API: Certificates, TLS Secrets, the ACME issuer and self-signed TLS
   * @static
   * @type {UnderpostTls.API}
   * @memberof Underpost
   */
  static get tls() {
    return UnderpostTls.API;
  }

  /**
   * Release orchestrator cli API
   * @static
   * @type {UnderpostRelease.API}
   * @memberof Underpost
   */
  static get release() {
    return UnderpostRelease.API;
  }

  /**
   * Source release primitive cli API
   * @static
   * @type {UnderpostSourceRelease.API}
   * @memberof Underpost
   */
  static get sourceRelease() {
    return UnderpostSourceRelease.API;
  }

  /**
   * Deployment descriptor cli API
   * @static
   * @type {UnderpostDeployment.API}
   * @memberof Underpost
   */
  static get deployment() {
    return UnderpostDeployment.API;
  }

  /**
   * Test runner cli API
   * @static
   * @type {UnderpostTest.API}
   * @memberof Underpost
   */
  static get test() {
    return UnderpostTest.API;
  }

  /**
   * Deploy package manifest cli API
   * @static
   * @type {UnderpostPackage.API}
   * @memberof Underpost
   */
  static get package() {
    return UnderpostPackage.API;
  }

  /**
   * Site provisioning cli API
   * @static
   * @type {UnderpostSite.API}
   * @memberof Underpost
   */
  static get site() {
    return UnderpostSite.API;
  }

  /**
   * Socket supply-chain security cli API
   * @static
   * @type {UnderpostSocketSecurity.API}
   * @memberof Underpost
   */
  static get socketSecurity() {
    return UnderpostSocketSecurity.API;
  }

  /**
   * Graphify code graph cli API
   * @static
   * @type {UnderpostGraphify.API}
   * @memberof Underpost
   */
  static get graphify() {
    return UnderpostGraphify.API;
  }
}

if (!process.version || !process.version.startsWith(`${Underpost.majorNodejsVersion}.`))
  console.warn(
    `${`Underpost Warning: Required Node.js version is `.red}${`${Underpost.majorNodejsVersion}.x`.bgBlue.bold.white}${`, you are using `.red}${process.version.bgRed.bold.white}`,
  );

const up = Underpost;

const underpost = Underpost;

export {
  underpost,
  up,
  Underpost,
  UnderpostBaremetal,
  UnderpostCloudInit,
  UnderpostCluster,
  UnderpostDB,
  UnderpostDeploy,
  UnderpostDockerCompose,
  UnderpostEvent,
  UnderpostKubectl,
  UnderpostFileStorage,
  UnderpostGithub,
  UnderpostGraphify,
  UnderpostImage,
  UnderpostIngress,
  UnderpostTest,
  UnderpostLxd,
  UnderpostKickStart,
  UnderpostIPFS,
  UnderpostMonitor,
  UnderpostPackage,
  UnderpostApp,
  UnderpostHost,
  UnderpostRepository,
  UnderpostRun,
  UnderpostSecret,
  UnderpostSocketSecurity,
  UnderpostSSH,
  UnderpostState,
  UnderpostDns,
  UnderpostFirewall,
  UnderpostIp,
  UnderpostBackup,
  UnderpostCron,
  UnderpostStartUp,
  UnderpostRelease,
  UnderpostTls,
  UnderpostVultr,
  UnderpostWireguard,
};

export default Underpost;
