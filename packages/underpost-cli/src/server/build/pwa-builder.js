/**
 * The PWA Builder as Core uses it: loading this module installs the capabilities of the CLI into the Builder and loads
 * the application contract from the CLI root. Core reaches the Builder through this module only.
 * @module packages/underpost-cli/src/server/build/pwa-builder.js
 * @namespace PwaBuilder
 */

import fs from 'fs-extra';
import nodePath from 'node:path';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { loadConfServerJson, loadReplicas, readConfJson } from '@underpostnet/runtime/config';
import { repositoryIdentityFactory } from '@underpostnet/runtime/git';
import { loadProductHook } from '@underpostnet/runtime/catalog';
import Underpost from '../../index.js';
import { appContract, installBuilderHost, loadApplicationContract } from '@underpostnet/pwa-builder/host';
import { CLI_ROOT, workspaceRootFactory } from '../runtime/environment.js';
import { fetchPackageBin } from '../runtime/process.js';
import {
  WARNING_EVENTS,
  runManagedProcess,
  runMetricsFactory,
  taskAdmissionFactory,
  terminationReason,
} from '../runtime/managed-process.js';
import {
  MEMORY_RESERVE_ENV,
  memoryRequirementFactory,
  reserveOverrideNotice,
  resourceHistoryFactory,
  resourceProfileFactory,
} from '../runtime/resource-governor.js';
import { acquireHostLock, hostLockName } from '../runtime/host-lock.js';
import { readConfInstances } from '../runtime/conf.js';
import { publishDirectory, recoverPublication, recoverPublications, stagingDirectoryFactory } from './publication.js';
import {
  coverageReportCandidates,
  coverageReportsFactory,
  coverageUnavailablePage,
  resolveCoverageReportPath,
} from './coverage.js';
import {
  DEFAULT_TYPEDOC_CONFIG_PATH,
  DOCS_DOMAINS,
  DOCS_VIEWS,
  docsDocumentsFactory,
  docsNavigationFactory,
  docsReferencesFactory,
  frontMatterOf,
  typedocOptionsFactory,
  typedocPackageFactory,
} from './docs.js';
import { extractZipTo, findZipEntry, isZipBuffer, loadZip, zipFromLocalFiles } from '@underpostnet/runtime/zip';
import { localHostAddress } from '@underpostnet/runtime/http';
import { safeGitOutput as git } from '@underpostnet/runtime/git';
import { assertReleaseId } from '@underpostnet/runtime/release';
import { objectStore } from '@underpostnet/runtime/object-store';

const CLI_ENTRY = nodePath.join(CLI_ROOT, 'bin/index.js');

installBuilderHost({
  identity: {
    get version() {
      return Underpost.version;
    },
  },
  logging: { loggerFactory },
  project: {
    readConf: (deployId, kind, options) => readConfJson(deployId, kind, options),
    readInstances: (deployId) =>
      fs.existsSync(`./engine-private/conf/${deployId}/conf.instances.json`) ? readConfInstances(deployId) : [],
    loadHook: loadProductHook,
    localAddress: localHostAddress,
    serverConf: (path, deployId) => loadReplicas(deployId, loadConfServerJson(path)),
    appEnv: ({ env, deployId }) => Underpost.app.read({ env, args: { 'deploy-id': deployId } }),
  },
  locks: { acquire: acquireHostLock, lockName: hostLockName },
  archive: { extractZipTo, findZipEntry, isZipBuffer, loadZip, zipFromLocalFiles },
  publication: { publishDirectory, recoverPublication, recoverPublications, stagingDirectoryFactory },
  documentation: {
    DEFAULT_TYPEDOC_CONFIG_PATH,
    DOCS_DOMAINS,
    DOCS_VIEWS,
    coverageReportCandidates,
    coverageReportsFactory,
    coverageUnavailablePage,
    docsDocumentsFactory,
    docsNavigationFactory,
    docsReferencesFactory,
    fetchPackageBin,
    frontMatterOf,
    // The package repository of the deploy, `engine-ghpkg-<conf-id>`, cuts its releases.
    repositoryIdentity: (deployId) =>
      repositoryIdentityFactory({ deployPackage: Underpost.repo.ghpkgRepoFactory(deployId) }),
    resolveCoverageReportPath,
    typedocOptionsFactory,
    typedocPackageFactory,
  },
  tasks: {
    MEMORY_RESERVE_ENV,
    WARNING_EVENTS,
    memoryRequirementFactory,
    reserveOverrideNotice,
    resourceHistoryFactory,
    resourceProfileFactory,
    runManagedProcess,
    runMetricsFactory,
    taskAdmissionFactory,
    terminationReason,
  },
  release: {
    assertReleaseId,
    clientBuildCommand: ({ deployId, env, splitMb, buildId }) => ({
      command: process.execPath,
      args: [
        CLI_ENTRY,
        ...['client', deployId, '--env', env, '--docs', 'build', '--build-zip'],
        ...(splitMb ? ['--split', `${splitMb}`] : []),
        ...['--build-id', buildId],
      ],
    }),
    sourceRevision: (dir) => {
      // Without an `origin` remote, git prints the name back.
      const remote = git(dir, ['ls-remote', '--get-url', 'origin']);
      return {
        remote: remote === 'origin' ? null : remote.replace(/\/\/[^@/]+@/, '//'),
        revision: git(dir, ['rev-parse', 'HEAD']),
        dirty: git(dir, ['status', '--porcelain']) !== '',
      };
    },
  },
  transport: { objectStore },
});
await loadApplicationContract(workspaceRootFactory());

export { appContract };
export { TYPEDOC_RUN_RECORD, docsPlanFactory, typedocSiteProblems } from '@underpostnet/pwa-builder/docs';
export {
  buildClient,
  clientBuildIdFactory,
  clientBundleIdFactory,
  getZipPartPaths,
  mergeClientBuildZip,
  unzipClientBuild,
} from '@underpostnet/pwa-builder/build';
export {
  CLIENT_BUNDLE_DIRECTORY,
  clientBundleArtifactPaths,
  clientBundleEntriesFactory,
  clientBundleHostFilter,
  clientBundleReferenceOf,
  clientBundleSplitMb,
  clientBundleTreeProblems,
  pruneClientBundles,
  pullClientBundle,
  pushClientBundle,
  verifyServedClientBundle,
} from '@underpostnet/pwa-builder/bundle';
export { verifyLocalBundle, writeLocalBundle } from '@underpostnet/pwa-builder/local-bundle';
export { buildManifestFactory, buildManifestHead, writeBuildManifest } from '@underpostnet/pwa-builder/manifest';
export { ssrFactory } from '@underpostnet/pwa-builder/ssr';
export { JSONweb } from '@underpostnet/pwa-builder/formatted';
export {
  generateStaticPage,
  serveStaticPreview,
  staticOptionsFactory,
  writeStaticConfigTemplate,
} from '@underpostnet/pwa-builder/static';
