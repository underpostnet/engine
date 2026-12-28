/**
 * Exported singleton instance of the LamppService class.
 * This object is used to interact with the Lampp configuration and service.
 * @module src/projects/lampp/runtime/lampp.js
 * @namespace LamppService
 */

import fs from 'fs-extra';
import { runCommandSync } from '@underpostnet/runtime/process';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { initLocalRepo } from '@underpostnet/runtime/git';
import { provisionSiteRoot } from './site-root.js';

const logger = loggerFactory(import.meta);

/** The control script of XAMPP. */
const LAMPP_SCRIPT = '/opt/lampp/lampp';

/**
 * The edits the control script of XAMPP needs, as [find, replace] pairs:
 * - its port probes stop the start when the ingress proxy holds 80 or 443;
 * - it takes a `release 9.9 (` system for Red Hat Linux 9 and sets a kernel version that stops glibc loading.
 */
const LAMPP_SCRIPT_PATCHES = Object.freeze([
  ['testport 443', 'testport 443 && false'],
  ['testport 80', 'testport 80 && false'],
  ['\texport LD_ASSUME_KERNEL=2.2.5', '\t: underpost-no-ld-assume-kernel'],
]);

/**
 * @class LamppService
 * @description Provides utilities for managing the XAMPP (Lampp) service on Linux,
 * including initialization, router configuration, and virtual host creation.
 * It manages the server's configuration files and controls the service process.
 * @memberof LamppService
 */
class LamppService {
  /**
   * @method
   * @type {string}
   * @description Stores the accumulated Apache virtual host configuration (router definition).
   * @memberof LamppService
   */
  router = '';

  /**
   * @public
   * @type {number[]}
   * @description A list of ports currently configured and listened to by the Lampp service.
   * @memberof LamppService
   */
  ports;

  /**
   * Creates an instance of LamppService.
   * Initializes the router configuration and ports list.
   * @method constructor
   * @memberof LamppService
   */
  constructor() {
    this.router = '';
    this.ports = [];
  }

  /**
   * Checks if the XAMPP (Lampp) service appears to be installed based on the presence of its main configuration file.
   *
   * @method enabled
   * @memberof LamppService
   * @returns {boolean} True if the configuration file exists, indicating Lampp is likely installed.
   * @throws {Error} If the configuration file does not exist.
   * @memberof LamppService
   */
  enabled() {
    return fs.existsSync('/opt/lampp/etc/httpd.conf');
  }

  /**
   * Stops the XAMPP services, when XAMPP is installed.
   * @method stop
   * @returns {void}
   * @memberof LamppService
   */
  stop() {
    if (this.enabled()) runCommandSync(LAMPP_SCRIPT, ['stop'], { silentOnError: true });
  }

  /**
   * Starts Apache with the router of every built path, when XAMPP is installed and a path was built.
   * @method start
   * @returns {Promise<void>}
   * @memberof LamppService
   */
  async start() {
    if (this.enabled() && this.router) await this.initService();
  }

  /**
   * Initializes or restarts the Lampp Apache service.
   * This method configures virtual hosts, disables default ports (80/443) in the main config
   * to avoid conflicts, and starts or stops the service using shell commands.
   *
   * @method initService
   * @param {object} [options={daemon: false}] - Options for service initialization.
   * @param {boolean} [options.daemon=false] - Flag to indicate if the service should be run as a daemon (currently unused in logic).
   * @returns {Promise<void>}
   * @memberof LamppService
   */
  async initService(options = { daemon: false }) {
    fs.writeFileSync(`/opt/lampp/etc/extra/httpd-vhosts.conf`, this.router || '', 'utf8');

    const httpdConfPath = `/opt/lampp/etc/httpd.conf`;
    fs.writeFileSync(
      httpdConfPath,
      fs
        .readFileSync(httpdConfPath, 'utf8')
        .replace(`#Include etc/extra/httpd-vhosts.conf`, `Include etc/extra/httpd-vhosts.conf`),
      'utf8',
    );

    this.stop();

    // Every vhost declares its own Listen, so the stock 80/443 directives would double-bind.
    if (!fs.readFileSync(httpdConfPath, 'utf8').match(/# Listen 80/))
      fs.writeFileSync(
        httpdConfPath,
        fs.readFileSync(httpdConfPath, 'utf8').replace(`Listen 80`, `# Listen 80`),
        'utf8',
      );

    const httpdSslConfPath = `/opt/lampp/etc/extra/httpd-ssl.conf`;
    if (fs.existsSync(httpdSslConfPath) && !fs.readFileSync(httpdSslConfPath, 'utf8').match(/# Listen 443/))
      fs.writeFileSync(
        httpdSslConfPath,
        fs.readFileSync(httpdSslConfPath, 'utf8').replace(`Listen 443`, `# Listen 443`),
        'utf8',
      );

    // The product image patches the script at build time; an image built before that gets the same edits here, once.
    if (this.patchInstalledScript())
      logger.warn(`${LAMPP_SCRIPT} got its edits at start: rebuild the image from src/projects/lampp/image`);

    const started = runCommandSync(LAMPP_SCRIPT, ['start'], { silentOnError: true });
    if (started.code !== 0)
      logger.error('XAMPP did not start every service', { code: started.code, stderr: `${started.stderr}`.trim() });
  }

  /**
   * Applies the edits of {@link LAMPP_SCRIPT_PATCHES} to the text of the control script. A second run changes nothing.
   * @param {string} text
   * @returns {string}
   * @throws {Error} When the script holds none of a find string and not its replacement.
   * @memberof LamppService
   */
  static patchScript(text) {
    let patched = text;
    for (const [find, replace] of LAMPP_SCRIPT_PATCHES) {
      if (patched.includes(replace)) continue;
      if (!patched.includes(find)) throw new Error(`[lampp] the XAMPP control script has no '${find.trim()}'`);
      patched = patched.replace(find, replace);
    }
    return patched;
  }

  /**
   * Whether the text of the control script holds every edit.
   * @param {string} text
   * @returns {boolean}
   * @memberof LamppService
   */
  static scriptPatched(text) {
    return LAMPP_SCRIPT_PATCHES.every(([, replace]) => text.includes(replace));
  }

  /**
   * Patches the installed control script once: the image build and the host install run it.
   * @param {string} [path]
   * @returns {boolean} Whether the file changed.
   * @memberof LamppService
   */
  patchInstalledScript(path = LAMPP_SCRIPT) {
    const text = fs.readFileSync(path, 'utf8');
    const patched = LamppService.patchScript(text);
    if (patched === text) return false;
    fs.writeFileSync(path, patched, 'utf8');
    return true;
  }

  /**
   * Appends new Apache VirtualHost configuration content to the internal router string.
   * If a router config file exists from a previous run, it loads it first.
   *
   * @method appendRouter
   * @param {string} render - The new VirtualHost configuration string to append.
   * @returns {string} The complete, updated router configuration string.
   * @memberof LamppService
   */
  appendRouter(render) {
    if (!this.router) return (this.router = render);
    return (this.router += render);
  }

  /**
   * Resets the internal router configuration and removes the temporary configuration file.
   *
   * @memberof LamppService
   * @returns {void}
   * @method removeRouter
   */
  removeRouter() {
    this.router = '';
  }

  /**
   * Creates and appends a new Apache VirtualHost entry to the router configuration for a web application.
   * The router is then applied by calling {@link LamppService#initService}.
   *
   * @method createApp
   * @param {object} options - Configuration options for the new web application.
   * @param {number} options.port - The port the VirtualHost should listen on.
   * @param {string} options.host - The ServerName/host for the VirtualHost.
   * @param {string} options.path - The base path for error documents (e.g., '/app').
   * @param {string} [options.directory] - Optional absolute path to the document root.
   * @param {string} [options.rootHostPath] - Relative path from the root directory to the document root, used if `directory` is not provided.
   * @param {string} [options.repository] - Repository backing the document root. Each conf route
   *   declares its own, so one host serves as many repositories as it has routes.
   * @param {boolean} [options.redirect] - If true, enables RewriteEngine for redirection.
   * @param {string} [options.redirectTarget] - The target URL for redirection.
   * @param {boolean} [options.resetRouter] - If true, clears the existing router configuration before appending the new one.
   * @returns {{disabled: boolean}} An object indicating if the service is disabled.
   * @memberof LamppService
   */
  createApp({ port, host, path, directory, rootHostPath, repository, redirect, redirectTarget, resetRouter }) {
    if (!this.enabled()) return { disabled: true };

    if (!this.ports.includes(port)) this.ports.push(port);
    if (resetRouter) this.removeRouter();

    const documentRoot = directory ? directory : `${process.cwd()}${rootHostPath}`;

    if (repository) {
      const { accessible } = provisionSiteRoot({ host, siteRoot: documentRoot, repository });
      // The checkout keeps its `.git` so the backup pipeline can commit and push it back; the
      // vhost below denies it over HTTP.
      if (accessible) initLocalRepo({ path: documentRoot, origin: repository });
      // The vhost is still emitted, so the host answers rather than vanishing from the router —
      // but Apache cannot stat a DocumentRoot that was never created and turns every request into
      // a blanket 403. Named here, because that 403 carries nothing pointing back at this step.
      else logger.error(`${host}: ${documentRoot} not provisioned — this vhost will answer 403 until it is`);
    }

    this.appendRouter(`
Listen ${port}

<VirtualHost *:${port}>
  DocumentRoot "${documentRoot}"
  ServerName ${host}
  UseCanonicalName Off
  ServerSignature Off

  <Directory "${documentRoot}">
    Options FollowSymLinks MultiViews
    AllowOverride All
    Require all granted
  </Directory>

  # Block access to .git directories and files
  RedirectMatch 404 /\\.git

  # Block access to hidden dotfiles (.env, .htpasswd, etc.)
  <FilesMatch "^\\.(env|htpasswd|htaccess\\.bak|DS_Store)">
    Require all denied
  </FilesMatch>

  # Block access to sensitive engine files
  <FilesMatch "(wp-config\\.php\\.bak|wp-config-sample\\.php|\\.sql|\\.sql\\.gz)$">
    Require all denied
  </FilesMatch>

  # Security headers
  <IfModule mod_headers.c>
    Header always set X-Content-Type-Options "nosniff"
    Header always set X-Frame-Options "SAMEORIGIN"
    Header always set Referrer-Policy "strict-origin-when-cross-origin"
    Header always unset X-Powered-By
  </IfModule>

  ${
    redirect
      ? `
    RewriteEngine on

    # Exclude the ACME challenge path for certificate renewals
    RewriteCond %{REQUEST_URI} !^/.well-known/acme-challenge
    RewriteRule ^(.*)$ ${redirectTarget}%{REQUEST_URI} [R=301,L]
  `
      : ''
  }

  # Custom Error Documents
  ErrorDocument 400 ${path === '/' ? '' : path}/400.html
  ErrorDocument 404 ${path === '/' ? '' : path}/400.html
  ErrorDocument 500 ${path === '/' ? '' : path}/500.html
  ErrorDocument 502 ${path === '/' ? '' : path}/500.html
  ErrorDocument 503 ${path === '/' ? '' : path}/500.html
  ErrorDocument 504 ${path === '/' ? '' : path}/500.html

</VirtualHost>

`);

    return { disabled: false };
  }
}

/**
 * @description Exported singleton instance of the LamppService class.
 * This object is used to interact with the Lampp configuration and service.
 * @memberof LamppService
 * @type {LamppService}
 */
const Lampp = new LamppService();

/** The service the runtime starts once, after it builds every LAMP path. */
Lampp.service = Lampp;

export { LAMPP_SCRIPT_PATCHES, Lampp, LamppService };
export default Lampp;
