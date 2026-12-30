# @underpostnet/pwa-builder

Builds Underpost progressive web applications: client trees, server-side rendering, the build manifest, icons, static
pages, documentation sites and release bundles. It depends on no other Underpost package.

## Command line

```bash
pwa-builder --help
pwa-builder build <deploy-id> [--root <dir>] [--conf <dir>] [--env production|development]
pwa-builder static --page <ssr-component> --output-path <file> [--build-path /] [--title <title>]
pwa-builder bundle <deploy-id> [--root <dir>] [--conf <dir>] [--out <dir>]
pwa-builder bundle push|pull <deploy-id>
pwa-builder browser install
```

`build` reads `conf.client.json`, `conf.server.json`, `conf.ssr.json` and the optional `conf.instances.json` from
`engine-private/conf/<deploy-id>` of the application root, or from `--conf`. It writes the client trees into
`./public`. `bundle <deploy-id>` writes the built client trees of the deploy into one deterministic archive,
`build/bundles/<deploy-id>/bundle.tar.gz`, with `manifest.json`: each route, each file with its SHA-256, and the
archive digest. The same trees give the same bytes. `bundle push` and `bundle pull` publish and restore a release
bundle through a host. The Underpost CLI runs the same Builder with its own capabilities:
`underpost pwa build|static|bundle`.

`browser install` downloads the Chromium of the `playwright-core` that the application installs, for the user that runs it.

## Entry points

| Subpath                            | Gives                                                                                |
| ---------------------------------- | ------------------------------------------------------------------------------------ |
| `@underpostnet/pwa-builder/cli`       | `runBuilderCli`, the commands of the `pwa-builder` binary                            |
| `@underpostnet/pwa-builder/host`      | `installBuilderHost`, `hostCapability`, `assertOperation`, `loadApplicationContract` |
| `@underpostnet/pwa-builder/build`     | `buildClient`, `unzipClientBuild`, `mergeClientBuildZip`, the build and bundle ids   |
| `@underpostnet/pwa-builder/static`    | `staticOptionsFactory`, `generateStaticPage`, `serveStaticPreview`                   |
| `@underpostnet/pwa-builder/bundle`    | `pushClientBundle`, `pullClientBundle`, `verifyServedClientBundle`                   |
| `@underpostnet/pwa-builder/local-bundle` | `writeLocalBundle`, `verifyLocalBundle`, `localBundleRoutes`                      |
| `@underpostnet/pwa-builder/docs`      | `docsPlanFactory`, `buildDocs`, `buildCoverage`, `runTypedoc`, `typedocSiteProblems` |
| `@underpostnet/pwa-builder/manifest`  | `buildManifestFactory`, `buildManifestHead`, `writeBuildManifest`                    |
| `@underpostnet/pwa-builder/ssr`       | `ssrFactory`                                                                         |
| `@underpostnet/pwa-builder/icons`     | `buildIcons`, `rebaseIconManifests`                                                  |
| `@underpostnet/pwa-builder/playwright` | `launchBrowser`, `openJourney`, `browserExecutable`, `installBrowser`               |
| `@underpostnet/pwa-builder/formatted` | `srcFormatted`, `JSONweb`, `transformClientJs`                                       |

No other path is exported.

## Host capabilities

The Builder imports no host module. A host gives named capabilities; `CAPABILITIES` of `@underpostnet/pwa-builder/host`
lists the members of each one, and `installBuilderHost` refuses an unknown capability or a missing member.

| Capability      | Serves                                                   | Standalone          |
| --------------- | -------------------------------------------------------- | ------------------- |
| `identity`      | the version a build records                              | the application one |
| `logging`       | the logger of each module                                | the console         |
| `project`       | the configuration of the application project             | its directory       |
| `locks`         | one writer of a build root at a time on the host         | no lock             |
| `archive`       | zip archives of build trees                              | —                   |
| `publication`   | the atomic replacement of a published directory          | —                   |
| `documentation` | documents, coverage reports, TypeDoc and the repository  | —                   |
| `tasks`         | child processes under the resource budget of the host    | —                   |
| `release`       | the release id, the source revision and the bundle build | —                   |
| `transport`     | the object store that carries release bundles            | —                   |

`OPERATIONS` names what each operation needs. `build` needs `identity`, `logging`, `project` and `locks`; `--build-zip`
adds `archive`, and a TypeDoc build adds `documentation`, `publication` and `tasks`. A client with `docs` builds
without its documentation when no host gives it. The local `bundle` needs `identity`, `logging` and `project` only;
`bundle-push` and `bundle-pull` need `archive`, `publication`, `release` and `transport`, and the push adds `tasks`. A
missing capability refuses the operation before it starts, with the capability and the work that needs it.

## Browser journeys

`openJourney` opens a page in a visible browser of the host. `person` moves the pointer, clicks and types at the pace of a
person, and acts only on what the page shows. `step` names each part in the log, and a step that fails leaves a screenshot.
The application installs `playwright-core`; `UNDERPOST_BROWSER_BIN` selects another Chromium.

```js
import { openJourney } from '@underpostnet/pwa-builder/playwright';

const { page, person, step, close } = await openJourney({ name: 'shop', url: 'http://localhost:4001' });
await step('Search', async () => {
  await person.type('.search', 'lamp');
  await person.press('Enter');
  await page.locator('.result').first().waitFor();
});
await close();
```

`launchBrowser({ headless: true })` starts a hidden browser for a test that no person watches.

## Application contract

The Builder conforms to the application it builds. `loadApplicationContract(root)` loads, from the application root,
or from the packages the application installs:

- `src/client/components/core/BuildManifest.js`: the build manifest file, link relation, element id, schema and check;
  the schema must be one this Builder writes (`BUILD_MANIFEST_SCHEMAS`);
- `src/client/components/core/CommonJs.js`: `documentationHref` and `getCapVariableName`;
- `@underpostnet/runtime/routes`, as the application installs it: `API_BASE_PATH`, `apiPathOf`, the public tree of a
  client, the status pages, the views that ship a bundle and the origins of the custom instances. The Builder declares
  no dependency on it.

## Release

This package is the projection of `packages/pwa-builder` of the canonical repository `underpostnet/engine`. An
export copies it, with Core and the other package, to `packages/pwa-builder` of `underpostnet/underpost` (public source
channel) or `underpostnet/underpost-private` (private source channel), with the source commit in `export.json`. The projection repository publishes the package
after its own CI passes. The canonical root manifest, `underpost-engine`, is private and is never published.

- The version is the `version` of this manifest; the export manifest is `export.json` of the projection.
- The package registry and its visibility are release inputs (`UNDERPOST_PACKAGE_REGISTRY`,
  `UNDERPOST_PACKAGE_VISIBILITY`). The source channel and the environment never select them.
- The release manifest of an `underpost run template-deploy` run records the version, the tarball integrity and the
  range checks of the set: `underpost`, `@underpostnet/runtime` and `@underpostnet/pwa-builder`.

## Tests

```bash
npm ci
npm test
```

## License

MIT
