import { expect } from 'chai';
import fs from 'fs-extra';
import nodePath from 'node:path';
import {
  PACKAGE_PROJECTIONS,
  projectionBoundaryFactory,
  projectionContractProblems,
  releaseSetProblems,
  rootPublicationProblems,
} from '../../../packages/underpost-cli/src/server/release/package-projection.js';
import { unslicedTree } from '../../support/tree.js';
import { WORKSPACE_MODULES } from '../../../packages/underpost-cli/src/server/runtime/workspace-contract.js';

const ROOT = fs.realpathSync(nodePath.resolve(import.meta.dirname, '../../..'));

/** The modules of each projection that may compute an import: each one loads what a declared contract names. */
const COMPUTED = {
  underpost: [
    'packages/underpost-cli/src/cli/event.js',
    'packages/underpost-cli/src/server/build/package.js',
    'packages/underpost-cli/src/server/runtime/conf.js',
    'packages/underpost-cli/src/server/runtime/workspace-contract.js',
  ],
  'pwa-builder': ['packages/pwa-builder/src/builder-host.js'],
  'underpost-runtime': ['packages/underpost-runtime/src/catalog.js', 'packages/underpost-runtime/src/launcher.js'],
};

describe('package projection boundaries', () => {
  for (const [id, computed] of Object.entries(COMPUTED))
    it(`${id}: imports no file outside its sources and no private subpath of a workspace package`, async () => {
      const boundary = await projectionBoundaryFactory({ root: ROOT, id });
      expect(boundary.edges).to.deep.equal([]);
      expect(
        boundary.computed.filter((file) => !computed.includes(file)),
        'new computed imports',
      ).to.deep.equal([]);
    }, 120000);

  it('underpost: reads each workspace module through the workspace contract only', () => {
    const offenders = fs
      .globSync('packages/underpost-cli/{bin,src}/**/*.js', { cwd: ROOT })
      .flatMap((file) =>
        Object.values(WORKSPACE_MODULES)
          .filter(({ path }) =>
            new RegExp(`(?:from|import\\()\\s*'[^']*/${path.replaceAll('.', '\\.')}'`).test(
              fs.readFileSync(nodePath.join(ROOT, file), 'utf8'),
            ),
          )
          .map(({ path }) => `${file}: ${path}`),
      );
    expect(offenders).to.deep.equal([]);
  });

  for (const { id, name } of PACKAGE_PROJECTIONS)
    it(`${name}: meets its publication contract (name, version, exports, files, engines, license, repository)`, () => {
      expect(projectionContractProblems({ root: ROOT, id })).to.deep.equal([]);
    });

  // A module of Core imports with no provider installed: a provider loads through server/runtime/provider.js.
  it('underpost: imports an optional provider statically only behind the Builder provider gate', () => {
    const manifest = fs.readJsonSync(nodePath.join(ROOT, 'packages/underpost-cli/package.json'));
    const providers = Object.keys(manifest.peerDependenciesMeta ?? {}).filter(
      (name) => manifest.peerDependenciesMeta[name].optional,
    );
    const gated = ['packages/underpost-cli/src/server/build/pwa-builder.js'];
    const offenders = fs
      .globSync('packages/underpost-cli/{bin,src}/**/*.js', { cwd: ROOT })
      .filter((file) => !gated.includes(file))
      .flatMap((file) =>
        [...fs.readFileSync(nodePath.join(ROOT, file), 'utf8').matchAll(/^import\s[^;]*?from\s+'([^']+)'/gm)]
          .map(([, specifier]) => specifier)
          .filter((specifier) => providers.some((name) => specifier === name || specifier.startsWith(`${name}/`)))
          .map((specifier) => `${file}: ${specifier}`),
      );
    expect(offenders).to.deep.equal([]);
  });

  it('loads an optional package through the provider only, which names it when it is absent', () => {
    for (const directory of ['packages/underpost-cli', 'packages/underpost-runtime']) {
      const { peerDependencies } = fs.readJsonSync(nodePath.join(ROOT, directory, 'package.json'));
      const offenders = fs
        .globSync(`${directory}/{bin,src}/**/*.js`, { cwd: ROOT })
        .flatMap((file) =>
          [...fs.readFileSync(nodePath.join(ROOT, file), 'utf8').matchAll(/^.*(?:await|=>) import\('([^']+)'\)/gm)]
            .filter(([line, specifier]) => peerDependencies[specifier] && !line.includes('load: () => import('))
            .map(([, specifier]) => `${file}: ${specifier}`),
        );
      expect(offenders).to.deep.equal([]);
    }
  });

  // A product repository publishes its root.
  it.skipIf(!unslicedTree)('keeps the canonical root private, and no projection is the root', () => {
    expect(rootPublicationProblems(ROOT)).to.deep.equal([]);
  });

  it('releases the workspace packages as one set: the root version, ranged as ^<version>', () => {
    expect(releaseSetProblems(ROOT)).to.deep.equal([]);
  });

  // The Builder runs without Core and without the runtime package: its host installs its capabilities.
  it('pwa-builder: imports only its own modules, Node built-ins and npm packages', () => {
    const outside = fs.globSync('packages/pwa-builder/{bin,src}/*.js', { cwd: ROOT }).flatMap((file) =>
      [...fs.readFileSync(nodePath.join(ROOT, file), 'utf8').matchAll(/(?:from|import\()\s*'([^']+)'/g)]
        .map(([, specifier]) => specifier)
        .filter((specifier) => specifier.startsWith('../../') || specifier.startsWith('@underpostnet/'))
        .map((specifier) => `${file}: ${specifier}`),
    );
    expect(outside).to.deep.equal([]);
  });
});
