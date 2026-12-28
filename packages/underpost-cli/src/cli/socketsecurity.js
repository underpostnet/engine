/**
 * Socket security domain: the security audit of a checkout — the packages it installs and its own
 * source code — and the patches it carries.
 *
 * {@link module:packages/underpost-cli/src/server/security/socketsecurity.js} owns the Socket CLI integration and the
 * report; this domain is the operator surface over it: the audit a person or a workflow runs,
 * the remediation pass, and the `prepare` hook that replays the patch manifest.
 * @module packages/underpost-cli/src/cli/socketsecurity.js
 * @namespace UnderpostSocketSecurity
 */

import fs from 'fs-extra';
import nodePath from 'node:path';
import { auditRuntimeDependencies } from '../server/build/package.js';
import { loggerFactory } from '@underpostnet/runtime/logging';
import SocketSecurityService, {
  npmAudit,
  packageAlerts,
  npmAuditFix,
  patchApply,
  patchGet,
  patchManifestFactory,
  patchScan,
  patchSelectionFactory,
  patchSetup,
  publishedPackagesFactory,
  reportViolates,
  scan,
  securityReportFactory,
  socketEnvFactory,
  socketVersion,
  writeSecurityReports,
} from '../server/security/socketsecurity.js';
import Underpost from '../index.js';
import { workingTreeChanges } from '../server/git/git.js';

const logger = loggerFactory(import.meta);

/**
 * Runs the remediation pass as one change. It refuses to start over uncommitted changes to the files it
 * rewrites, and it restores those files when the audit after it does not pass the gate. `node_modules`
 * keeps the remediated packages until `npm ci` installs the restored lockfile again.
 * @param {object} params
 * @param {string} params.root - Checkout root.
 * @param {Function} params.remediate - `() => Promise<object>`: the remediation pass.
 * @param {Function} params.audit - `(remediation) => Promise<object>`: the audit after it.
 * @param {Function} params.passes - `(report) => boolean`: the gate.
 * @returns {Promise<{report: object, kept: boolean, restored: string[]}>}
 * @memberof UnderpostSocketSecurity
 */
const remediationTransaction = async ({ root, remediate, audit, passes }) => {
  // The files the remediation pass rewrites.
  const files = ['package.json', 'package-lock.json', SocketSecurityService.MANIFEST_PATH];
  let dirty = [];
  try {
    dirty = files.flatMap((file) => workingTreeChanges(root, { scope: file }).map(({ path }) => path));
  } catch {
    // Not a repository: nothing tells an operator edit from a remediation, and the snapshot still restores.
  }
  if (dirty.length > 0)
    throw Object.assign(
      new Error(
        `[socketsecurity] --fix rewrites ${dirty.join(', ')}, which hold uncommitted changes: commit or stash them`,
      ),
      { expected: true },
    );
  const snapshot = files.map((file) => {
    const path = nodePath.join(root, file);
    return [path, file, fs.existsSync(path) ? fs.readFileSync(path) : null];
  });
  const report = await audit(await remediate());
  if (passes(report)) return { report, kept: true, restored: [] };
  const restored = [];
  for (const [path, file, content] of snapshot) {
    const current = fs.existsSync(path) ? fs.readFileSync(path) : null;
    if (content === null ? current === null : current?.equals(content)) continue;
    if (content === null) fs.removeSync(path);
    else fs.writeFileSync(path, content);
    restored.push(file);
  }
  return { report, kept: false, restored };
};

/**
 * @class UnderpostSocketSecurity
 * @description Audits a checkout's dependencies and source code through Socket, and remediates and patches its dependencies.
 * @memberof UnderpostSocketSecurity
 */
class UnderpostSocketSecurity {
  static API = {
    /**
     * @method audit
     * @description Runs the audit and writes its reports. Dependency security: segregation,
     * `npm audit`, the Socket patch scan and, with an API token, the Socket full scan. Source code
     * risk: with an API token, the alerts Socket's registry analysis raises on this project's own
     * published package, as refactoring tasks at their locations.
     * @param {object} [params]
     * @param {string} [params.root] - Checkout to audit.
     * @param {string} [params.out] - Report directory.
     * @param {object} [params.remediation] - Actions a remediation pass took before this audit.
     * @returns {Promise<object>} The report, with the files written.
     * @memberof UnderpostSocketSecurity
     */
    async audit({
      root = process.cwd(),
      out = nodePath.join(root, SocketSecurityService.REPORT_DIRECTORY),
      remediation = {},
    } = {}) {
      const env = socketEnvFactory();
      const dependencies = await auditRuntimeDependencies({ root });
      const audit = npmAudit({ root });
      const patches = patchScan({ root, env });
      const scanResult = env.token ? scan({ root, env }) : null;
      const packageJson = fs.readJsonSync(nodePath.join(root, 'package.json'));
      const ownPackages = SocketSecurityService.ownPackageNamesFactory({ packageJson });
      const ownAlerts = env.token
        ? packageAlerts({ root, env, packages: publishedPackagesFactory({ root, packageJson, ownPackages }) })
        : null;
      const report = securityReportFactory({
        root,
        packageJson,
        ownPackages,
        dependencies,
        npmAudit: audit.summary,
        scan: scanResult,
        packageAlerts: ownAlerts,
        patchScan: patches,
        manifest: patchManifestFactory(root),
        remediation,
        env,
        cliVersion: socketVersion({ root }),
      });
      const files = writeSecurityReports({
        report,
        directory: out,
        artifacts: {
          npmAudit: audit.raw,
          scan: scanResult?.report ?? null,
          scanArtifacts: scanResult?.artifacts ?? null,
          packageAlerts: ownAlerts?.artifacts ?? null,
          patchScan: patches.data,
        },
      });
      const { dependencySecurity: dependency, sourceCodeRisk: source } = report;
      logger.info('Security audit complete', {
        scan: report.scan.skipped ?? { healthy: report.scan.healthy, url: report.scan.url },
        dependencySecurity: {
          findings: dependency.counts,
          misplacedDependencies: dependency.segregation.misplaced.map(({ name }) => name),
          patchesAvailable: dependency.patches.scan.available.length,
          patchesInManifest: dependency.patches.manifest.patches.length,
          deferred: dependency.deferred.length,
        },
        sourceCodeRisk: {
          status: source.status,
          analyzed: source.analyzed.map(({ name, version }) => `${name}@${version}`),
          findings: source.counts,
          tasks: source.tasks.map(({ label, locations }) => `${label}: ${locations.length}`),
        },
        files,
      });
      return { ...report, files };
    },

    /**
     * @method remediate
     * @description The non-breaking remediation pass: `npm audit fix`, every available free
     * Socket patch, and a final manifest apply.
     * @param {object} [params]
     * @param {string} [params.root] - Checkout to remediate.
     * @returns {Promise<object>} Results by action name.
     * @memberof UnderpostSocketSecurity
     */
    async remediate({ root = process.cwd() } = {}) {
      const env = socketEnvFactory();
      const actions = { 'npm audit fix': npmAuditFix({ root }) };
      const { selected, skipped } = patchSelectionFactory(patchScan({ root, env }).summary.available);
      actions['socket patch get'] = [
        ...selected.map(({ uuid, purl }) => {
          const { ok, message } = patchGet({ root, env, identifier: uuid });
          return { uuid, purl, ok, message };
        }),
        ...skipped.map(({ uuid, purl, reason }) => ({ uuid, purl, skipped: reason })),
      ];
      actions['socket patch apply'] = patchApply({ root, env });
      logger.info('Remediation pass complete', actions);
      return actions;
    },

    /**
     * @method applyPatches
     * @description Applies the patch manifest; the `prepare` hook. A host without the
     * Socket CLI and a checkout without a manifest are both no-ops, a patch that fails to apply
     * fails the install.
     * @param {object} [params]
     * @param {string} [params.root] - Checkout to patch.
     * @param {boolean} [params.dryRun] - Verify without writing.
     * @returns {object} The apply result.
     * @throws {Error} When a recorded patch does not apply.
     * @memberof UnderpostSocketSecurity
     */
    applyPatches({ root = process.cwd(), dryRun = false } = {}) {
      const result = patchApply({ root, dryRun });
      if (result.unavailable) {
        logger.info('Socket CLI not installed; patch manifest not applied', {
          install: `npm install -g ${SocketSecurityService.CLI_PACKAGE}`,
        });
        return result;
      }
      if (!result.ok || result.failed > 0)
        throw new Error(
          `[socketsecurity] patch apply failed: ${result.message || `${result.failed} patch(es) failed`}`,
        );
      logger.info(result.status === 'no_manifest' ? 'No patch manifest to apply' : 'Patch manifest applied', {
        manifest: SocketSecurityService.MANIFEST_PATH,
        patchesApplied: result.patchesApplied,
        alreadyPatched: result.alreadyPatched,
        dryRun,
      });
      return result;
    },

    /**
     * @method callback
     * @description `underpost socketsecurity` entrypoint. Without an operation flag it runs the
     * audit.
     * @param {object} [options]
     * @param {boolean} [options.audit] - Run the audit and write the reports.
     * @param {boolean} [options.ci] - Audit, then fail on a policy violation or an unaccepted finding at `--fail-on`.
     * @param {string} [options.failOn] - Severity `--ci` fails at.
     * @param {boolean} [options.fix] - Run the remediation pass before the audit.
     * @param {boolean} [options.patchScan] - Scan the installed packages for available patches.
     * @param {string} [options.patchGet] - Download and apply one patch.
     * @param {boolean} [options.patchApply] - Apply the patch manifest.
     * @param {boolean} [options.patchSetup] - Install the `prepare` hook.
     * @param {string} [options.out] - Report directory.
     * @param {boolean} [options.dryRun] - Preview `--patch-setup`; verify only for `--patch-apply`.
     * @returns {Promise<object>} The operation result.
     * @memberof UnderpostSocketSecurity
     */
    async callback(options = {}) {
      const root = process.cwd();
      const out = nodePath.resolve(root, options.out || SocketSecurityService.REPORT_DIRECTORY);
      const dryRun = options.dryRun === true;

      if (options.patchSetup) {
        const result = patchSetup({ root, dryRun });
        logger.info(
          result.changed ? `prepare hook ${dryRun ? 'to install' : 'installed'}` : 'prepare hook present',
          result,
        );
        return result;
      }
      if (options.patchApply) return Underpost.socketSecurity.applyPatches({ root, dryRun });
      if (options.patchGet) {
        const result = patchGet({ root, identifier: options.patchGet });
        if (!result.ok) throw new Error(`[socketsecurity] patch get failed: ${result.message}`);
        logger.info('Socket patch recorded and applied', result.data);
        return result;
      }
      if (options.patchScan) {
        const result = patchScan({ root });
        if (!result.ok) throw new Error(`[socketsecurity] patch scan failed: ${result.message}`);
        logger.info('Socket patches available', result.summary);
        return result;
      }

      const gateFailure = () =>
        new Error(
          `[socketsecurity] policy gate failed (fail-on ${options.failOn || 'high'}); ` +
            `see ${nodePath.join(out, SocketSecurityService.REPORT_FILES.markdown)}`,
        );
      if (options.fix) {
        const { report, kept, restored } = await remediationTransaction({
          root,
          remediate: () => Underpost.socketSecurity.remediate({ root }),
          audit: (remediation) => Underpost.socketSecurity.audit({ root, out, remediation }),
          passes: (audited) => !reportViolates(audited, options.failOn),
        });
        if (!kept)
          logger.warn('Remediation rolled back: the audit after it fails the gate', {
            failOn: options.failOn || 'high',
            restored,
            next: 'npm ci installs the restored lockfile into node_modules',
          });
        if (options.ci && !kept) throw gateFailure();
        return report;
      }
      const report = await Underpost.socketSecurity.audit({ root, out });
      if (options.ci && reportViolates(report, options.failOn)) throw gateFailure();
      return report;
    },
  };
}

export default UnderpostSocketSecurity;

export { remediationTransaction };
