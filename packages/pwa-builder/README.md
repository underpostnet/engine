# @underpost/pwa-builder

Builds Underpost progressive web applications: client bundles, server-side rendering, the build manifest, icons,
documentation sites and release bundles. It depends on no other Underpost package.

## Entry points

| Subpath                            | Gives                                                                              |
| ---------------------------------- | ---------------------------------------------------------------------------------- |
| `@underpost/pwa-builder/host`      | `installBuilderHost`, `hostServices`, `loadApplicationContract`, `appContract`     |
| `@underpost/pwa-builder/build`     | `buildClient`, `unzipClientBuild`, `mergeClientBuildZip`, the build and bundle ids |
| `@underpost/pwa-builder/bundle`    | `pushClientBundle`, `pullClientBundle`, `verifyServedClientBundle`                 |
| `@underpost/pwa-builder/docs`      | `buildDocs`, `buildCoverage`, `runTypedoc`, `typedocSiteProblems`                  |
| `@underpost/pwa-builder/manifest`  | `buildManifestFactory`, `buildManifestHead`, `writeBuildManifest`                  |
| `@underpost/pwa-builder/ssr`       | `ssrFactory`, `ssrMiddlewareFactory`, `sanitizeHtml`                               |
| `@underpost/pwa-builder/icons`     | `buildIcons`, `rebaseIconManifests`                                                |
| `@underpost/pwa-builder/formatted` | `srcFormatted`, `JSONweb`, `transformClientJs`                                     |

No other path is exported.

## Host services

The Builder imports no host module. A host installs its services before it builds:

```js
import { installBuilderHost, loadApplicationContract } from '@underpost/pwa-builder/host';

installBuilderHost({ version, loggerFactory, readConfJson /* … */ });
await loadApplicationContract(applicationRoot);
```

The Underpost CLI is a host (`src/server/build/pwa-builder.js` of the engine). Standalone, the Builder has console
logs, the version of its process and no host lock; every other service refuses with its name.

## Application contract

The Builder conforms to the application it builds. `loadApplicationContract(root)` loads, from the application root:

- `src/client/components/core/BuildManifest.js`: the build manifest file, link relation, element id, schema and check;
- `src/client/components/core/CommonJs.js`: `documentationHref` and `getCapVariableName`.

## License

MIT
