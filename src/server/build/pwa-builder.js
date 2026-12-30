/**
 * The PWA Builder as Core uses it: loading this module installs the services of the CLI into the Builder and loads
 * the application contract from the CLI root. Core reaches the Builder through this module only.
 * @module src/server/build/pwa-builder.js
 * @namespace PwaBuilder
 */

import nodePath from 'node:path';
import { loggerFactory } from '@underpost/runtime/logging';
import { readConfJson } from '@underpost/runtime/config';
import { repositoryIdentityFactory } from '@underpost/runtime/git';
import Underpost from '../../index.js';
import { appContract, installBuilderHost, loadApplicationContract } from '@underpost/pwa-builder/host';
import { CLI_ROOT } from '../runtime/environment.js';
import { fetchPackageBin } from '../runtime/process.js';
import {
  INTERRUPT_SIGNALS,
  WARNING_EVENTS,
  runManagedProcess,
  runMetricsFactory,
  taskAdmissionFactory,
  terminationReason,
} from '../runtime/managed-process.js';
import {
  MEMORY_RESERVE_ENV,
  megabytes,
  memoryRequirementFactory,
  reserveOverrideNotice,
  resourceHistoryFactory,
  resourceProfileFactory,
} from '../runtime/resource-governor.js';
import { acquireHostLock, hostLockName } from '../runtime/host-lock.js';
import { loadProjectExport, publicClientIdFactory, readConfInstances } from '../runtime/conf.js';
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
  TYPEDOC_DIRECTORY,
  TYPEDOC_PREVIEW,
  docsDocumentsFactory,
  docsNavigationFactory,
  docsPlanFactory,
  docsReferencesFactory,
  frontMatterOf,
  typedocOptionsFactory,
  typedocPackageFactory,
} from './docs.js';
import { extractZipTo, findZipEntry, isZipBuffer, loadZip, zipFromLocalFiles } from '../storage/zip.js';
import { statusPageBuildSegment } from '../network/underpost-gateway.js';
import { statusPageRoutesFactory, viewShipsBundle } from '../network/view-routes.js';
import { instanceOriginsFactory, localHostAddress } from '../network/router.js';
import { API_BASE_PATH, apiPathOf } from '../domain/api-contract.js';
import { loadConfServerJson, loadReplicas } from '@underpost/runtime/config';
import { git } from '../release/release-workspace.js';
import { assertReleaseId } from '../release/source-release.js';
import { objectStore } from '../storage/object-store.js';

const CLI_ENTRY = nodePath.join(CLI_ROOT, 'bin/index.js');

installBuilderHost({
  get version() {
    return Underpost.version;
  },
  ghpkgRepoFactory: (deployId) => Underpost.repo.ghpkgRepoFactory(deployId),
  readAppEnv: ({ env, deployId }) => Underpost.app.read({ env, args: { 'deploy-id': deployId } }),
  clientBuildCommand: ({ deployId, env, splitMb, buildId }) => ({
    command: process.execPath,
    args: [
      CLI_ENTRY,
      ...['client', deployId, '--env', env, '--docs', 'build', '--build-zip'],
      ...(splitMb ? ['--split', `${splitMb}`] : []),
      ...['--build-id', buildId],
    ],
  }),
  loadConfServerJson,
  loadReplicas,
  git,
  assertReleaseId,
  objectStore,
  loggerFactory,
  readConfJson,
  repositoryIdentityFactory,
  fetchPackageBin,
  INTERRUPT_SIGNALS,
  WARNING_EVENTS,
  runManagedProcess,
  runMetricsFactory,
  taskAdmissionFactory,
  terminationReason,
  MEMORY_RESERVE_ENV,
  megabytes,
  memoryRequirementFactory,
  reserveOverrideNotice,
  resourceHistoryFactory,
  resourceProfileFactory,
  acquireHostLock,
  hostLockName,
  loadProjectExport,
  publicClientIdFactory,
  readConfInstances,
  publishDirectory,
  recoverPublication,
  recoverPublications,
  stagingDirectoryFactory,
  coverageReportCandidates,
  coverageReportsFactory,
  coverageUnavailablePage,
  resolveCoverageReportPath,
  DEFAULT_TYPEDOC_CONFIG_PATH,
  DOCS_DOMAINS,
  DOCS_VIEWS,
  TYPEDOC_DIRECTORY,
  TYPEDOC_PREVIEW,
  docsDocumentsFactory,
  docsNavigationFactory,
  docsPlanFactory,
  docsReferencesFactory,
  frontMatterOf,
  typedocOptionsFactory,
  typedocPackageFactory,
  extractZipTo,
  findZipEntry,
  isZipBuffer,
  loadZip,
  zipFromLocalFiles,
  statusPageBuildSegment,
  statusPageRoutesFactory,
  viewShipsBundle,
  instanceOriginsFactory,
  localHostAddress,
  API_BASE_PATH,
  apiPathOf,
});
await loadApplicationContract(CLI_ROOT);

export { appContract };
export {
  buildClient,
  clientBuildIdFactory,
  clientBundleIdFactory,
  getZipPartPaths,
  mergeClientBuildZip,
  unzipClientBuild,
} from '@underpost/pwa-builder/build';
export { TYPEDOC_RUN_RECORD, typedocSiteProblems } from '@underpost/pwa-builder/docs';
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
} from '@underpost/pwa-builder/bundle';
export { buildManifestFactory, buildManifestHead, writeBuildManifest } from '@underpost/pwa-builder/manifest';
export { ssrFactory, ssrMiddlewareFactory } from '@underpost/pwa-builder/ssr';
export { JSONweb } from '@underpost/pwa-builder/formatted';
