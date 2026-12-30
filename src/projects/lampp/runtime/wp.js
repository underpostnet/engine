/**
 * WordPress runtime for the Underpost engine.
 * Manages WordPress installations backed by LAMPP (Apache + PHP 8+) and MariaDB.
 *
 * Two provisioning modes:
 *   - **clone**  — `conf.repository` is set: clones that GitHub repo as the wp root.
 *   - **fresh**  — no `conf.repository`: unpacks the pinned WordPress archive, creates
 *                  the database if it does not exist, and writes wp-config.php.
 *
 * @module src/projects/lampp/runtime/wp.js
 * @namespace WpService
 */

import fs from 'fs-extra';
import os from 'node:os';
import path from 'path';
import {
  chownHostPath,
  hostOwner,
  installHostFile,
  moveHostPath,
  removeHostPath,
  runCommandSync,
  shellExec,
  writeHostFile,
} from '../../../server/runtime/process.js';
import { loggerFactory } from '../../../server/ops/logger.js';
import { ARTIFACTS, WORDPRESS_PLUGINS, pluginArtifact, systemToolPath, withVerifiedArtifact } from './artifacts.js';
import { Lampp } from './lampp.js';
import { withClientOptionFile } from './mysql-option-file.js';
import { initLocalRepo, persistSiteRoot, provisionSiteRoot } from '../../../server/git/site-root.js';

const logger = loggerFactory(import.meta);

const WP_BASE_DIR = '/opt/lampp/htdocs/wp';
// XAMPP ships its own PHP binary under /opt/lampp/bin which is not on the default
// PATH for non-login shells spawned by shellExec. Prepend it to every wp-cli call.
const LAMPP_BIN = '/opt/lampp/bin';
/** The owner and mode of wp-config.php: root writes it, the Apache group of XAMPP reads it. */
const WP_CONFIG_OWNER = 'root:daemon';
const WP_CONFIG_MODE = 0o640;

/**
 * @class WpService
 * @description Manages WordPress provisioning and Apache virtual-host wiring
 * on top of the LAMPP service.  Each server conf entry with `runtime: 'wp'`
 * is handled here.
 * @memberof WpService
 */
class WpService {
  /**
   * Ensures the base WordPress hosting directory exists.
   */
  static ensureBaseDir() {
    if (!fs.existsSync(WP_BASE_DIR)) fs.mkdirSync(WP_BASE_DIR, { recursive: true });
  }

  /**
   * Returns the on-disk root path for a WordPress site.
   * @param {string} host  - Virtual-host name (used as folder name).
   * @returns {string}
   */
  static siteDir(host) {
    return path.join(WP_BASE_DIR, host);
  }

  /**
   * Ensures WP-CLI is at the path of the catalog: installs the pinned release there when it is not.
   */
  static ensureWpCli() {
    const target = systemToolPath('wp-cli');
    try {
      fs.accessSync(target, fs.constants.X_OK);
      return;
    } catch {
      logger.info(`WP-CLI not found: installing ${ARTIFACTS['wp-cli'].version} to ${target}`);
    }
    withVerifiedArtifact(ARTIFACTS['wp-cli'], (phar) => installHostFile({ source: phar, target, mode: '0755' }));
  }

  /**
   * Ensures a no-op sendmail stub exists at /usr/sbin/sendmail so WP plugins
   * that invoke sendmail directly do not crash when a real MTA is absent.
   * Mirrors the Dockerfile `RUN printf '#!/bin/sh\ncat > /dev/null\n' > /usr/sbin/sendmail`
   * line but guards against older container images that pre-date that layer.
   */
  static ensureSendmail() {
    const sendmailPath = '/usr/sbin/sendmail';
    try {
      fs.accessSync(sendmailPath, fs.constants.X_OK);
      return;
    } catch {
      logger.info('sendmail stub missing — creating no-op at /usr/sbin/sendmail');
    }
    writeHostFile({ target: sendmailPath, content: '#!/bin/sh\ncat > /dev/null\n', mode: '0755' });
  }

  /**
   * Provisions a WordPress site and registers it with the LAMPP virtual-host router.
   *
   * Directory layout (e.g. host='test.nexodev.org', pathRoute='/wp'):
   *   - DocumentRoot (vhostDir): /opt/lampp/htdocs/wp/test.nexodev.org
   *   - WordPress files (wpDir): /opt/lampp/htdocs/wp/test.nexodev.org/wp
   *   - Root .htaccess rewrites / → /wp/ so Apache serves WordPress transparently.
   *
   * When pathRoute='/' the DocumentRoot and wpDir are the same directory.
   *
   * @param {object} opts
   * @param {number}      opts.port            - Apache VirtualHost listen port.
   * @param {string}      opts.host            - Server name / virtual host.
   * @param {string}      opts.path            - URL path (e.g. '/wp' or '/').
   * @param {string|null} [opts.repository]    - GitHub HTTPS clone URL. When set the
   *                                             site root is cloned instead of downloading WordPress.
   * @param {object|null} [opts.db]            - MariaDB connection config:
   *                                             `{ host, name, user, password }`.
   *                                             Required for fresh installs; ignored when
   *                                             `repository` is set (wp-config.php is assumed
   *                                             to be part of the repo).
   * @param {object|null} [opts.wp]            - WordPress install config:
   *                                             `{ title, adminUser, adminPassword, adminEmail }`.
   * @param {boolean}     [opts.redirect]      - If true, enables Apache RewriteEngine redirection.
   * @param {string}      [opts.redirectTarget] - Target URL for the redirect rule.
   * @param {boolean}     [opts.resetRouter]   - Clear LAMPP router before appending.
   * @returns {{ disabled: boolean }}
   */
  static createApp({ port, host, path: pathRoute, repository, db, wp, redirect, redirectTarget, resetRouter }) {
    if (!Lampp.enabled()) {
      logger.warn(`LAMPP not installed — skipping ${host}`);
      return { disabled: true };
    }

    WpService.ensureBaseDir();

    // DocumentRoot for the Apache VirtualHost — always under WP_BASE_DIR/<host>
    const vhostDir = WpService.siteDir(host);

    // When pathRoute is a subdirectory (e.g. '/wp'), WordPress files live one level deeper.
    // When pathRoute is '/' they share the same directory as the DocumentRoot.
    const subDir = pathRoute && pathRoute !== '/' ? pathRoute.replace(/^\/+/, '').replace(/\/+$/, '') : '';
    const wpDir = subDir ? path.join(vhostDir, subDir) : vhostDir;

    let freshInstall = false;
    if (repository) {
      ({ freshInstall } = WpService.provisionClone({ host, siteRoot: wpDir, repository, db, wp, subDir }));
    } else {
      ({ freshInstall } = WpService.provisionFresh({ host, siteRoot: wpDir, db, wp, subDir }));
    }

    if (repository) initLocalRepo({ path: wpDir, origin: repository });

    // Write a root .htaccess that rewrites / → /subDir/ when running in subdirectory mode
    if (subDir) {
      WpService.ensureSubdirHtaccess({ vhostDir, subDir });
    }

    // Write security rules into the WordPress root .htaccess
    WpService.ensureSecurityHtaccess({ dir: wpDir });

    // Make the site writable by the XAMPP Apache process (runs as daemon:daemon).
    // This is required for plugins like Wordfence WAF and Sucuri that write config/upload files.
    chownHostPath(vhostDir, {
      owner: hostOwner('daemon:daemon'),
      modes: { directory: '0755', file: '0644' },
      reason: 'gives the site to the Apache user of XAMPP',
    });
    WpService.protectWpConfig({ siteRoot: wpDir });

    // Wire up Apache VirtualHost via Lampp — DocumentRoot is always vhostDir;
    // Lampp.createApp uses `directory` directly as the DocumentRoot.
    const { disabled } = Lampp.createApp({
      port,
      host,
      path: pathRoute,
      directory: vhostDir,
      redirect,
      redirectTarget,
      resetRouter,
    });

    // Immediately commit and push all generated files (wp-config.php, .htaccess,
    // security rules, plugins, etc.) so that on rollout/restart the clone will
    // have a complete working state and won't fall back to fresh install again.
    if (repository && freshInstall) {
      WpService.persistToRepo({ siteRoot: wpDir, repository, host });
    }

    return { disabled };
  }

  /**
   * Clone mode — materializes `siteRoot` from `repository` via
   * {@link UnderpostRepository.provisionSiteRoot}, then verifies `wp-config.php` exists.
   * An unreachable remote or a checkout without `wp-config.php` falls back to a fresh install.
   * @param {object} opts
   * @param {string}      opts.host       - Virtual-host name (for logging).
   * @param {string}      opts.siteRoot   - Absolute path where the site should live.
   * @param {string}      opts.repository - HTTPS clone URL.
   * @param {object|null} [opts.db]       - MariaDB config used as fallback for fresh install.
   */
  static provisionClone({ host, siteRoot, repository, db, wp, subDir = '' }) {
    const { accessible } = provisionSiteRoot({ host, siteRoot, repository });
    if (!accessible) return WpService.provisionFresh({ host, siteRoot, db, wp, subDir });

    // A checkout without wp-config.php is not a WordPress site: discard it and install fresh.
    // initLocalRepo is left to createApp so both provisioning paths converge on one call.
    if (!fs.existsSync(path.join(siteRoot, 'wp-config.php'))) {
      logger.warn(`${host}: wp-config.php not found — wiping site root and running fresh install`);
      removeHostPath(siteRoot, { reason: 'removes a site root that holds no WordPress' });
      return WpService.provisionFresh({ host, siteRoot, db, wp, subDir });
    }

    return { freshInstall: false };
  }

  /**
   * Fresh-install mode — unpacks the pinned WordPress archive,
   * creates the MariaDB database, and writes wp-config.php.
   * @param {object}      opts
   * @param {string}      opts.host     - Virtual-host name (for logging).
   * @param {string}      opts.siteRoot - Absolute path where WordPress should live.
   * @param {object|null} opts.db       - `{ host, name, user, password }`.
   */
  static provisionFresh({ host, siteRoot, db, wp, subDir = '' }) {
    // Validator: wp-config.php presence means installation is complete/valid
    if (fs.existsSync(path.join(siteRoot, 'wp-config.php'))) {
      logger.info(`${host}: wp-config.php found at ${siteRoot}, skipping fresh install`);
      return { freshInstall: false };
    }

    logger.info(`${host}: fresh install → ${siteRoot}`);

    const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'underpost-wp-'));
    try {
      withVerifiedArtifact(ARTIFACTS.wordpress, (zip) => runCommandSync('unzip', ['-q', zip, '-d', extractDir]));
      // The archive holds one directory: wordpress/.
      const extracted = path.join(extractDir, 'wordpress');
      const reason = 'installs WordPress into the site root';
      removeHostPath(siteRoot, { reason });
      fs.mkdirSync(path.dirname(siteRoot), { recursive: true });
      moveHostPath(extracted, siteRoot, { reason });
    } finally {
      fs.removeSync(extractDir);
    }
    chownHostPath(siteRoot, {
      owner: hostOwner('daemon:daemon'),
      modes: { directory: '0755', file: '0755' },
      reason: 'gives the WordPress files to the Apache user of XAMPP',
    });

    if (db) {
      WpService.createDatabase(db);
      WpService.writeWpConfig({ siteRoot, db, host, subDir, wp });
      WpService.wpCliInstall({ siteRoot, db, host, wp, subDir });
    } else {
      logger.warn(`${host}: no db config provided — wp-config.php not written`);
    }

    return { freshInstall: true };
  }

  /**
   * Runs WP-CLI to complete the WordPress installation non-interactively,
   * then installs the pinned plugins of the catalog.
   * Safe to call on an already-installed site — wp-cli will detect it and skip.
   * @param {object} opts
   * @param {string} opts.siteRoot - Absolute path to the WordPress installation.
   * @param {object} opts.db       - MariaDB config (unused here but kept for signature consistency).
   * @param {string} opts.host     - Virtual-host name.
   * @param {object|null} [opts.wp] - WordPress install config from server conf:
   *                                  `{ title, adminUser, adminPassword, adminEmail }`.
   * @param {string} [opts.subDir] - Subdirectory name (e.g. 'wp').
   */
  static wpCliInstall({ siteRoot, db, host, wp, subDir = '' }) {
    WpService.ensureWpCli();
    WpService.ensureSendmail();
    const siteUrl = subDir ? `https://${host}/${subDir}` : `https://${host}`;
    const adminUser = (wp && wp.adminUser) || process.env.WP_ADMIN_USER || 'admin';
    const adminPassword =
      (wp && wp.adminPassword) ||
      process.env.WP_ADMIN_PASSWORD ||
      'ChangeMe_' + Math.random().toString(36).slice(2, 10);
    const adminEmail = (wp && wp.adminEmail) || process.env.WP_ADMIN_EMAIL || `admin@${host}`;
    const siteTitle = (wp && wp.title) || process.env.WP_SITE_TITLE || host;
    // Step 1 — install WordPress core (skipped automatically by WP-CLI if already installed)
    logger.info(`${host}: running wp core install`);
    WpService.coreInstall({ siteRoot, siteUrl, siteTitle, adminUser, adminPassword, adminEmail });

    // Step 2 — the pinned plugins: the required ones, and each optional one its setting enables.
    for (const plugin of WORDPRESS_PLUGINS.filter(({ when }) => !when || (wp && wp[when])))
      WpService.installPlugin({ siteRoot, host, plugin });

    logger.info(`${host}: WP-CLI provisioning complete`, { siteUrl, adminUser, adminEmail });
  }

  /**
   * Installs a pinned plugin from its verified archive, activates it and turns on its auto-updates. A required plugin
   * that does not end active at its pinned version stops the install; an optional one logs a warning.
   * @param {{siteRoot: string, host: string, plugin: {slug: string, version: string, sha256: string,
   *   required: boolean}}} params
   * @param {string} [wp] - The WP-CLI program.
   * @param {object} [artifactOptions] - {@link withVerifiedArtifact} options.
   * @returns {boolean} Whether the plugin is active at its pinned version.
   */
  static installPlugin({ siteRoot, host, plugin }, wp = 'wp', artifactOptions = {}) {
    const run = (args) =>
      runCommandSync(wp, ['--allow-root', `--path=${siteRoot}`, ...args], {
        env: { ...process.env, PATH: `${LAMPP_BIN}:${process.env.PATH}` },
        silentOnError: true,
        disableLog: true,
      });
    const label = `${host}: the ${plugin.slug} ${plugin.version} plugin`;
    let problem = '';
    try {
      logger.info(`${label}: installing`);
      const installed = withVerifiedArtifact(
        pluginArtifact(plugin),
        (zip) => run(['plugin', 'install', zip, '--activate', '--force']),
        artifactOptions,
      );
      if (installed.code !== 0) problem = 'did not install';
      else if (run(['plugin', 'get', plugin.slug, '--field=version']).stdout.trim() !== plugin.version)
        problem = 'is not at its pinned version';
      else if (run(['plugin', 'is-active', plugin.slug]).code !== 0) problem = 'is not active';
    } catch (error) {
      problem = error.message;
    }
    if (problem) {
      if (plugin.required) throw new Error(`[wp] ${label} ${problem}: the site stays down`);
      logger.warn(`${label} ${problem}: skipped`);
      return false;
    }
    run(['plugin', 'auto-updates', 'enable', plugin.slug]);
    return true;
  }

  /**
   * Gives wp-config.php to root with the Apache group of XAMPP as reader, at mode 0640.
   * @param {{siteRoot: string}} params
   * @returns {boolean} Whether the file exists.
   */
  static protectWpConfig({ siteRoot }) {
    const target = path.join(siteRoot, 'wp-config.php');
    if (!fs.existsSync(target)) return false;
    const { uid, gid } = hostOwner(WP_CONFIG_OWNER);
    fs.chownSync(target, uid, gid);
    fs.chmodSync(target, WP_CONFIG_MODE);
    return true;
  }

  /**
   * Appends rewrite rules for a WordPress subdirectory to the root .htaccess.
   * Each subdirectory gets its own scoped RewriteRule block so multiple
   * WordPress installs under the same host do not overwrite each other.
   * @param {{ vhostDir: string, subDir: string }} opts
   */
  static ensureSubdirHtaccess({ vhostDir, subDir }) {
    if (!fs.existsSync(vhostDir)) fs.mkdirSync(vhostDir, { recursive: true });
    const htaccessPath = path.join(vhostDir, '.htaccess');

    // Marker comments to identify each subDir block
    const marker = `# -- wp-subdir: ${subDir} --`;
    const block = `${marker}
RewriteCond %{REQUEST_URI} ^\\/${subDir}(\\/|$) [NC]
RewriteCond %{REQUEST_FILENAME} !-f
RewriteCond %{REQUEST_FILENAME} !-d
RewriteRule ^${subDir}\\/?(.*)?$ \\/${subDir}\\/index.php [L]
${marker} end`;

    let existing = '';
    if (fs.existsSync(htaccessPath)) {
      existing = fs.readFileSync(htaccessPath, 'utf8');
    }

    // If this subDir block already exists, replace it; otherwise append
    const markerRegex = new RegExp(
      `${marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} end`,
    );

    if (markerRegex.test(existing)) {
      existing = existing.replace(markerRegex, block);
    } else {
      // Ensure the RewriteEngine directive and IfModule wrapper exist
      if (!existing.includes('RewriteEngine on')) {
        existing = `<IfModule mod_rewrite.c>\nRewriteEngine on\n\n</IfModule>\n`;
      }
      // Insert the new block before the closing </IfModule>
      existing = existing.replace('</IfModule>', `${block}\n</IfModule>`);
    }

    fs.writeFileSync(htaccessPath, existing, 'utf8');
    logger.info(`subdirectory .htaccess updated`, { vhostDir, subDir });
  }

  /**
   * Writes security rules into the WordPress site root `.htaccess`.
   * Protects `.git` directories, sensitive config files, and SQL dumps
   * from being served by Apache. Idempotent — uses marker comments to
   * detect and replace existing blocks on re-runs.
   * @param {{ dir: string }} opts
   * @param {string} opts.dir - Absolute path to the WordPress root (where .htaccess lives).
   */
  static ensureSecurityHtaccess({ dir }) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const htaccessPath = path.join(dir, '.htaccess');

    const marker = '# -- wp-security --';
    const block = `${marker}
# Block access to .git directories and files
RedirectMatch 404 /\\.git

# Block access to sensitive dotfiles
<FilesMatch "^\\.(env|htpasswd|htaccess\\.bak|DS_Store)">
  Require all denied
</FilesMatch>

# Block access to WordPress config backups and SQL dumps
<FilesMatch "(wp-config\\.php\\.bak|wp-config-sample\\.php|\\.sql|\\.sql\\.gz)$">
  Require all denied
</FilesMatch>

# Block direct access to PHP files in uploads
<IfModule mod_rewrite.c>
  RewriteEngine On
  RewriteRule ^wp-content/uploads/.*\\.php$ - [F,L]
</IfModule>

# Block access to xmlrpc.php (common attack vector)
<Files "xmlrpc.php">
  Require all denied
</Files>

# Block access to readme.html and license.txt (version disclosure)
<FilesMatch "^(readme\\.html|license\\.txt)$">
  Require all denied
</FilesMatch>
${marker} end`;

    let existing = '';
    if (fs.existsSync(htaccessPath)) {
      existing = fs.readFileSync(htaccessPath, 'utf8');
    }

    const markerRegex = new RegExp(
      `${marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} end`,
    );

    if (markerRegex.test(existing)) {
      existing = existing.replace(markerRegex, block);
    } else {
      existing = existing ? `${existing}\n${block}\n` : `${block}\n`;
    }

    fs.writeFileSync(htaccessPath, existing, 'utf8');
    logger.info(`security .htaccess updated`, { dir });
  }

  /**
   * Ensures a WordPress-specific `.gitignore` exists in the site root so that
   * large/transient files are excluded from the backup repository while
   * wp-config.php and security .htaccess ARE tracked.
   * Idempotent — only writes when the file is missing.
   * @param {{ dir: string }} opts
   */
  static ensureGitignore({ dir }) {
    const gitignorePath = path.join(dir, '.gitignore');
    if (fs.existsSync(gitignorePath)) return;
    const content = `# WordPress .gitignore
# Cache and temp
wp-content/cache/
wp-content/upgrade/
wp-content/backup-db/
wp-content/backups/
wp-content/blogs.dir/
wp-content/advanced-cache.php
wp-content/wp-cache-config.php
wp-content/debug.log

# OS / editor
.DS_Store
Thumbs.db
*.swp
*.swo
*~
`;
    fs.writeFileSync(gitignorePath, content, 'utf8');
    logger.info(`.gitignore written`, { dir });
  }

  /**
   * Commits all files in the WordPress site root and pushes to the remote
   * repository. This persists wp-config.php, .htaccess security rules,
   * installed plugins, and theme files so that on pod rollout/restart a
   * `git clone` yields a fully working site without needing a fresh install.
   *
   * Safe to call repeatedly — `git commit` is a no-op when the working tree
   * is clean (`silentOnError: true` swallows the non-zero exit gracefully).
   *
   * @param {object} opts
   * @param {string}      opts.siteRoot   - Absolute path to the WordPress root.
   * @param {string}      opts.repository - Git remote URL.
   * @param {string}      opts.host       - Virtual-host name (for logging/commit msg).
   */
  static persistToRepo({ siteRoot, repository, host }) {
    if (!fs.existsSync(path.join(siteRoot, '.git'))) {
      logger.warn(`persistToRepo: .git missing at ${siteRoot} — skipping`);
      return;
    }

    WpService.ensureGitignore({ dir: siteRoot });

    logger.info(`${host}: persisting site to repository`);
    const { revision } = persistSiteRoot({
      siteRoot,
      repository: WpService.siteRepository(repository),
      message: `wp provision ${host} ${new Date().toISOString()}`,
      force: true,
    });
    logger.info(`${host}: initial commit pushed`, { revision });
  }

  /**
   * Runs `wp core install`. WP-CLI reads the admin password from its standard input (`--prompt`), so no process
   * argument holds it.
   * @param {{ siteRoot: string, siteUrl: string, siteTitle: string, adminUser: string, adminPassword: string,
   *   adminEmail: string }} params
   * @param {string} [wp] - The WP-CLI program.
   */
  static coreInstall({ siteRoot, siteUrl, siteTitle, adminUser, adminPassword, adminEmail }, wp = 'wp') {
    const result = runCommandSync(
      wp,
      [
        '--allow-root',
        `--path=${siteRoot}`,
        'core',
        'install',
        `--url=${siteUrl}`,
        `--title=${siteTitle}`,
        `--admin_user=${adminUser}`,
        `--admin_email=${adminEmail}`,
        '--skip-email',
        '--prompt=admin_password',
      ],
      { env: { ...process.env, PATH: `${LAMPP_BIN}:${process.env.PATH}` }, input: `${adminPassword}\n` },
    );
    if (result.stdout) logger.info(result.stdout.trim());
  }

  /**
   * Drops and recreates a MariaDB database to ensure a clean state for fresh installs. The client reads the
   * credentials from an option file; its arguments hold only the file path and the SQL.
   * @param {{ host: string, name: string, user: string, password: string }} db
   * @param {string} [client] - The MySQL client program.
   */
  static createDatabase({ host, name, user, password }, client = `${LAMPP_BIN}/mysql`) {
    logger.info(`Dropping and recreating database "${name}" on ${host}`);
    const database = `\`${`${name}`.replaceAll('`', '``')}\``;
    withClientOptionFile({ host, user, password }, (file) => {
      for (const sql of [
        `DROP DATABASE IF EXISTS ${database}`,
        `CREATE DATABASE ${database} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
      ])
        runCommandSync(client, [`--defaults-extra-file=${file}`, '-e', sql]);
    });
  }

  /**
   * Writes a minimal `wp-config.php` from `wp-config-sample.php`.
   * When `wp.wpMailSmtp` is provided, injects WP Mail SMTP plugin constants
   * (WPMS_ON, WPMS_SMTP_HOST, etc.) so the plugin is pre-configured on first boot.
   * @param {{ siteRoot: string, db: { host: string, name: string, user: string, password: string }, host?: string, subDir?: string, wp?: object }} opts
   */
  static writeWpConfig({ siteRoot, db, host = '', subDir = '', wp }) {
    const sample = path.join(siteRoot, 'wp-config-sample.php');
    const target = path.join(siteRoot, 'wp-config.php');
    if (!fs.existsSync(sample)) {
      logger.warn(`wp-config-sample.php not found at ${siteRoot}`);
      return;
    }
    let cfg = fs.readFileSync(sample, 'utf8');
    cfg = cfg
      .replace("define( 'DB_NAME', 'database_name_here' );", `define( 'DB_NAME', '${db.name}' );`)
      .replace("define( 'DB_USER', 'username_here' );", `define( 'DB_USER', '${db.user}' );`)
      .replace("define( 'DB_PASSWORD', 'password_here' );", `define( 'DB_PASSWORD', '${db.password}' );`)
      .replace("define( 'DB_HOST', 'localhost' );", `define( 'DB_HOST', '${db.host}' );`)
      .replace("define( 'DB_CHARSET', 'utf8' );", `define( 'DB_CHARSET', 'utf8mb4' );`);
    // When WordPress is installed in a subdirectory, WP_HOME and WP_SITEURL must be set
    if (host && subDir) {
      const wpSiteUrl = `https://${host}/${subDir}`;
      cfg = cfg.replace(
        '/** Absolute path to the WordPress directory. */',
        `define( 'WP_HOME', '${wpSiteUrl}' );\ndefine( 'WP_SITEURL', '${wpSiteUrl}' );\n\n/** Absolute path to the WordPress directory. */`,
      );
    }
    // Inject reverse-proxy HTTPS detection (needed behind Contour/envoy)
    const httpsSnippet = `
if (isset($_SERVER['HTTP_X_FORWARDED_PROTO']) && $_SERVER['HTTP_X_FORWARDED_PROTO'] === 'https') {
  $_SERVER['HTTPS'] = 'on';
}
`;
    cfg = cfg.replace('<?php', `<?php\n${httpsSnippet}`);

    // Inject WP Mail SMTP constants when wpMailSmtp config is provided
    const wpMailSmtp = wp && wp.wpMailSmtp;
    if (wpMailSmtp) {
      const smtp = wpMailSmtp.smtp || {};
      const wpmsLines = [
        `define( 'WPMS_ON', true );`,
        wpMailSmtp.fromEmail ? `define( 'WPMS_MAIL_FROM', '${wpMailSmtp.fromEmail}' );` : null,
        wpMailSmtp.fromName ? `define( 'WPMS_MAIL_FROM_NAME', '${wpMailSmtp.fromName}' );` : null,
        `define( 'WPMS_MAIL_FROM_FORCE', true );`,
        `define( 'WPMS_MAIL_FROM_NAME_FORCE', false );`,
        wpMailSmtp.mailer ? `define( 'WPMS_MAILER', '${wpMailSmtp.mailer}' );` : null,
        wpMailSmtp.returnPath !== undefined ? `define( 'WPMS_SET_RETURN_PATH', ${wpMailSmtp.returnPath} );` : null,
        smtp.host ? `define( 'WPMS_SMTP_HOST', '${smtp.host}' );` : null,
        smtp.port ? `define( 'WPMS_SMTP_PORT', ${smtp.port} );` : null,
        smtp.encryption ? `define( 'WPMS_SSL', '${smtp.encryption}' );` : null,
        smtp.auth !== undefined ? `define( 'WPMS_SMTP_AUTH', ${smtp.auth} );` : null,
        `define( 'WPMS_SMTP_AUTOTLS', true );`,
        smtp.user ? `define( 'WPMS_SMTP_USER', '${smtp.user}' );` : null,
        smtp.pass ? `define( 'WPMS_SMTP_PASS', '${smtp.pass}' );` : null,
      ]
        .filter(Boolean)
        .join('\n');
      cfg = cfg.replace(
        '/** Absolute path to the WordPress directory. */',
        `// WP Mail SMTP plugin constants\n${wpmsLines}\n\n/** Absolute path to the WordPress directory. */`,
      );
      logger.info(`${host}: WP Mail SMTP constants injected into wp-config.php`);
    }

    fs.writeFileSync(target, cfg, { encoding: 'utf8', mode: WP_CONFIG_MODE });
    WpService.protectWpConfig({ siteRoot });
    logger.info(`wp-config.php written for ${db.name}`);
  }

  /**
   * The `owner/repo` a site pushes to: the repository name, up to its first dot, under `GITHUB_USERNAME`.
   * @param {string} repository - A clone URL or `owner/repo`.
   * @returns {string}
   */
  static siteRepository(repository) {
    const name = `${repository}`.split('/').pop().split('.')[0];
    return `${process.env.GITHUB_USERNAME || 'underpostnet'}/${name}`;
  }

  /**
   * Backs up a WordPress site: commits all changes and pushes the
   * site directory to its git remote.
   * If no `.git` directory exists but `repository` is provided, git is
   * initialized first so subsequent cron-triggered backups can push.
   * @param {object} opts
   * @param {string}      opts.host       - Virtual-host name.
   * @param {string|null} [opts.repository] - Git remote URL; used to initialize git if missing.
   */
  static backup({ host, repository }) {
    const siteRoot = WpService.siteDir(host);
    if (!fs.existsSync(siteRoot)) {
      logger.warn(`backup: site root does not exist — ${siteRoot}`);
      return;
    }
    logger.info(`backup: ${host}`);

    // Ensure git is initialized when a repository is configured
    if (repository && !fs.existsSync(path.join(siteRoot, '.git'))) {
      initLocalRepo({ path: siteRoot, origin: repository });
    }

    // MariaDB export is handled by the shared db.js backup flow — no duplicate dump here.
    if (fs.existsSync(path.join(siteRoot, '.git')) && repository) {
      persistSiteRoot({
        siteRoot,
        repository: WpService.siteRepository(repository),
        message: `wp backup ${new Date().toISOString()}`,
      });
      logger.info(`backup: git push done for ${siteRoot}`);
    } else {
      logger.warn(`backup: no .git and no repository configured for ${host} — skipping git push`);
    }
  }
}

/** The Apache service of the WordPress sites: the LAMP service. */
WpService.service = Lampp;

export { WpService };
export default WpService;
