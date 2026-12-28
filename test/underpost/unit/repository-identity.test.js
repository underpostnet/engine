import { afterEach, describe, expect, it, vi } from 'vitest';
import { REPOSITORY_DEFAULTS, repositoryIdentityFactory } from '@underpostnet/runtime/git';
import { deployPackageReleaseUrl, organizationUrl } from '../../../src/client/components/core/Repository.js';
import { BUILD_MANIFEST_ELEMENT_ID } from '../../../src/client/components/core/BuildManifest.js';
import { buildManifestFactory } from '@underpostnet/pwa-builder/manifest';
import Underpost from '../../../packages/underpost-cli/src/index.js';
// The Builder runs with the services of the CLI.
import '../../../packages/underpost-cli/src/server/build/pwa-builder.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('repository identity', () => {
  it('names the organization the package repositories mirror into', () => {
    expect(REPOSITORY_DEFAULTS.organization).toBe('underpost');
    vi.stubEnv('GITHUB_ORG_NAME', 'fork-org');
    expect(repositoryIdentityFactory().organization).toBe('fork-org');
  });

  it('sets the commit identity from GITHUB_USERNAME and GITHUB_EMAIL', () => {
    vi.stubEnv('GITHUB_USERNAME', 'fork-owner');
    vi.stubEnv('GITHUB_EMAIL', 'ops@example.com');
    expect(Underpost.repo.gitIdentityCommands()).toEqual([
      "git config user.name 'fork-owner'",
      "git config user.email 'ops@example.com'",
    ]);
  });

  it('carries the package repository of the deploy the build names', () => {
    const identity = repositoryIdentityFactory({ deployPackage: Underpost.repo.ghpkgRepoFactory('dd-cyberia') });
    expect(identity.deployPackage).toBe('engine-ghpkg-cyberia');
  });

  it('links the release of the deploy package under the organization, whoever owns the source', () => {
    const manifest = buildManifestFactory({
      application: 'portal',
      documentation: {
        repository: { ...REPOSITORY_DEFAULTS, owner: 'someone-else', deployPackage: 'engine-ghpkg-cyberia' },
        coverage: [],
      },
    });
    vi.stubGlobal('document', {
      getElementById: (id) => (id === BUILD_MANIFEST_ELEMENT_ID ? { textContent: JSON.stringify(manifest) } : null),
    });
    expect(deployPackageReleaseUrl()).toBe(
      `https://github.com/underpost/engine-ghpkg-cyberia/releases/tag/${Underpost.version}`,
    );
    expect(organizationUrl()).toBe('https://github.com/underpost/');
  });
});
