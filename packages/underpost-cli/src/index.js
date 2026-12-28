/**
 * Underpost index npm package
 * @module packages/underpost-cli/src/index.js
 * @namespace Underpost
 */

import UnderpostBaremetal from './cli/baremetal.js';
import UnderpostApp from './cli/app.js';
import UnderpostHost from './cli/host.js';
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
import UnderpostClusterLifecycle from './cli/lifecycle.js';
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
import UnderpostPrivateRelease from './cli/private-release.js';
import UnderpostAuth from './cli/auth.js';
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
import { guardedApi } from './server/auth/use-case-guard.js';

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
    return guardedApi('repo', UnderpostRepository.API);
  }
  /**
   * GitHub cli API
   * @static
   * @type {UnderpostGithub.API}
   * @memberof Underpost
   */
  static get github() {
    return guardedApi('github', UnderpostGithub.API);
  }
  /**
   * Client build cli API. It loads on its first call, so a command that builds no client never loads
   * the client build or its dependencies.
   * @static
   * @type {{callback: Function}}
   * @memberof Underpost
   */
  static get client() {
    return guardedApi('client', clientBuildDomain);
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
    return guardedApi('cluster', UnderpostCluster.API);
  }
  /**
   * Image cli API
   * @static
   * @type {UnderpostImage.API}
   * @memberof Underpost
   */
  static get image() {
    return guardedApi('image', UnderpostImage.API);
  }
  /**
   * Secrets cli API
   * @static
   * @type {UnderpostSecret.API}
   * @memberof Underpost
   */
  static get host() {
    return guardedApi('host', UnderpostHost.API);
  }
  /**
   * App deployment environment domain cli API
   * @static
   * @type {UnderpostApp.API}
   * @memberof Underpost
   */
  static get app() {
    return guardedApi('app', UnderpostApp.API);
  }
  /**
   * Workload secret store domain cli API
   * @static
   * @type {UnderpostSecret.API}
   * @memberof Underpost
   */
  static get state() {
    return guardedApi('state', UnderpostState.API);
  }
  /**
   * Workload secret store domain cli API
   * @static
   * @type {UnderpostSecret.API}
   * @memberof Underpost
   */
  static get secret() {
    return guardedApi('secret', UnderpostSecret.API);
  }
  /**
   * Database cli API
   * @static
   * @type {UnderpostDB.API}
   * @memberof Underpost
   */
  static get db() {
    return guardedApi('db', UnderpostDB.API);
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
    return guardedApi('deploy', UnderpostDeploy.API);
  }
  /**
   * Docker Compose pipeline cli API
   * @static
   * @type {UnderpostDockerCompose.API}
   * @memberof Underpost
   */
  static get dockerCompose() {
    return guardedApi('dockerCompose', UnderpostDockerCompose.API);
  }
  /**
   * File Storage cli API
   * @static
   * @type {UnderpostFileStorage.API}
   * @memberof Underpost
   */
  static get fs() {
    return guardedApi('fs', UnderpostFileStorage.API);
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
    return guardedApi('ingress', UnderpostIngress.API);
  }
  /**
   * Cluster lifecycle cli API: the status of a kubeadm cluster and its signed lifecycle plans
   * @static
   * @type {UnderpostClusterLifecycle.API}
   * @memberof Underpost
   */
  static get lifecycle() {
    return guardedApi('lifecycle', UnderpostClusterLifecycle.API);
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
    return guardedApi('namespace', UnderpostNamespace.API);
  }
  /**
   * Development Sandbox cli API
   * @static
   * @type {UnderpostSandbox.API}
   * @memberof Underpost
   */
  static get sandbox() {
    return guardedApi('sandbox', UnderpostSandbox.API);
  }
  /**
   * Monitor cli API
   * @static
   * @type {UnderpostMonitor.API}
   * @memberof Underpost
   */
  static get monitor() {
    return guardedApi('monitor', UnderpostMonitor.API);
  }
  /**
   * Operational event dispatcher cli API
   * @static
   * @type {UnderpostEvent.API}
   * @memberof Underpost
   */
  static get event() {
    return guardedApi('event', UnderpostEvent.API);
  }
  /**
   * SSH cli API
   * @static
   * @type {UnderpostSSH.API}
   * @memberof Underpost
   */
  static get ssh() {
    return guardedApi('ssh', UnderpostSSH.API);
  }
  /**
   * LXD cli API
   * @static
   * @type {UnderpostLxd.API}
   * @memberof Underpost
   */
  static get lxd() {
    return guardedApi('lxd', UnderpostLxd.API);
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
    return guardedApi('run', UnderpostRun.API);
  }

  /**
   * Baremetal cli API
   * @static
   * @type {UnderpostBaremetal.API}
   * @memberof Underpost
   */
  static get baremetal() {
    return guardedApi('baremetal', UnderpostBaremetal.API);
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
    return guardedApi('wireguard', UnderpostWireguard.API);
  }

  /**
   * Vultr bandwidth guard cli API
   * @static
   * @type {UnderpostVultr.API}
   * @memberof Underpost
   */
  static get vultr() {
    return guardedApi('vultr', UnderpostVultr.API);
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
    return guardedApi('ip', UnderpostIp.API);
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
    return guardedApi('cron', UnderpostCron.API);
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
    return guardedApi('tls', UnderpostTls.API);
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
    return guardedApi('sourceRelease', UnderpostSourceRelease.API);
  }

  /**
   * Deployment descriptor cli API
   * @static
   * @type {UnderpostDeployment.API}
   * @memberof Underpost
   */
  static get deployment() {
    return guardedApi('deployment', UnderpostDeployment.API);
  }

  /**
   * Private production release: signed plan, private sources, offline build, private transfer.
   * @static
   * @type {UnderpostPrivateRelease.API}
   * @memberof Underpost
   */
  static get privateRelease() {
    return guardedApi('privateRelease', UnderpostPrivateRelease.API);
  }

  /**
   * Auth: the root-workstation authority, account bindings, roles, sessions and their OpenSSH projection.
   * @static
   * @type {UnderpostAuth.API}
   * @memberof Underpost
   */
  static get auth() {
    return UnderpostAuth.API;
  }

  /**
   * Test runner cli API
   * @static
   * @type {UnderpostTest.API}
   * @memberof Underpost
   */
  static get test() {
    return guardedApi('test', UnderpostTest.API);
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
