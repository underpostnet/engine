# PWA and SSR Views

How per-deploy SSR views are declared and how they drive the PWA offline lifecycle.

---

## Source of truth

The PWA pipeline has two inputs:

- the deploy `ssr` configuration in `underpost.config.dd-*.js` or `conf.ssr.json`
- the service worker source in `src/client/sw/CoreServiceWorker.js`

Everything else is generated from those inputs during the client build. Do not hand-edit generated `index.html` files, `sw.js`, or precache output.

Every generated `index.html` inlines the [Underpost Build Manifest](../reference/build-manifest.md) of its build and links the `underpost.manifest` written beside it.

## Root state

`src/client/ssr/RootDocument.js` validates `sessionState` and `theme` inputs.
The root attributes use `log-in` or `log-out`, and `dark` or `light`.
Unknown inputs select `log-out` and `dark`.
Static builds have no request session. They contain public shells with the safe defaults.

The login and logout controllers update `data-session` after session resolution.
All six session classes retain their display values. `.hide` keeps elements hidden.
These classes control presentation. Server authorization protects private data.

The root stylesheet and the theme stylesheet live in `<head>`.
The DOM `append` helper inserts head components before the root stylesheet to preserve their order.
The theme controller updates one stylesheet and `data-theme`.
The splash reads the same `_theme` storage entry before its first paint.
No consumer needs a `.session` or `.theme` marker container.

SSR components must return HTML strings. The factory rejects other values before document assembly.
The CSP sanitizer assigns one response nonce to each script and style tag.
Swagger uses its native theme controls. The API Docs frame follows the PWA theme on load and theme changes.

---

## SSR config shape

Each deploy's `conf.ssr.json` (or the public `ssr` block in `underpost.config.dd-<conf-id>.js`) declares an app-shell entry per client. A typical entry:

```js
ssr: {
  Default: {
    head: ['Seo', 'PwaDefault', 'Css', 'DefaultScripts', 'Production'],
    body: ['CacheControl', 'DefaultSplashScreen', '404', '500'],
    mailer: { userVerifyEmail: 'DefaultVerifyEmail', userRecoverEmail: 'DefaultRecoverEmail' },
    views: [
      {
        path: '/offline',
        title: 'No Network Connection',
        client: 'NoNetworkConnection',
        head: [],
        body: [],
        offlineDefault: true,
      },
      {
        path: '/maintenance',
        title: 'Server Maintenance',
        client: 'Maintenance',
        head: [],
        body: [],
        maintenanceDefault: true,
      },
      { path: '/test', title: 'Test', client: 'Test', head: [], body: [] },
    ],
  },
}
```

### Field reference

| Field    | Type       | Notes                                                                                                             |
| -------- | ---------- | ----------------------------------------------------------------------------------------------------------------- |
| `head`   | `string[]` | SSR component basenames under `src/client/ssr/head/<Name>.js`, injected into `<head>` in order. Always evaluated. |
| `body`   | `string[]` | SSR component basenames under `src/client/ssr/body/<Name>.js`, injected at the end of `<body>` in order.          |
| `mailer` | `object`   | Maps a logical mail template name to a component basename under `src/client/ssr/mailer/`.                         |
| `views`  | `object[]` | All SSR-rendered views for this app — pages **and** fallback shells. See below.                                   |

### `views[]` entry

| Field                | Type       | Notes                                                                                                                          |
| -------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `path`               | `string`   | URL path (proxy-relative). Built as `${rootClientPath}${path}/index.html`.                                                     |
| `title`              | `string`   | `<title>` text.                                                                                                                |
| `client`             | `string`   | SSR component basename under `src/client/ssr/views/<client>.js`. Single directory — no `offline/` vs `pages/` split.           |
| `head`, `body`       | `string[]` | Per-view head/body overrides. Empty array = inherit the app-level lists.                                                       |
| `offlineDefault`     | `boolean`  | Marks this view as the **offline fallback**. The SW precaches it on install and serves it when `navigator.onLine === false`.   |
| `maintenanceDefault` | `boolean`  | Marks this view as the **maintenance fallback**. Precached and served when the origin returns 5xx or is otherwise unreachable. |
| `headers`            | `object`   | Response headers the runtime sets on the view, such as `Cache-Control` or `X-Robots-Tag`.                                      |

Views with neither flag are SSR-rendered and reachable by URL, but **not** precached. Lazy runtime caching still applies via the SW's navigation strategy.

---

## Edge-served views

Some views carry no request-time logic at all, so the gateway answers them and the application pods never see the request. Which views those are is derived from the same `views[]` array — no path is named a second time:

| Selector                                      | Becomes                       | Placed at                                            |
| --------------------------------------------- | ----------------------------- | ---------------------------------------------------- |
| `path` is a bare status code (`/404`, `/503`) | a status page                 | `<host>/<sub-path>/status-pages/<status>/index.html` |
| `offlineDefault` or `maintenanceDefault`      | an intercepted static context | `<host>/<sub-path>/<context>/index.html`             |

`<sub-path>` is the client's proxy sub-path with `/` written as `root`, so the `CyberiaPortal` `/404` view on `services.cyberiaonline.com` lands at `services.cyberiaonline.com/root/status-pages/404/index.html`.

`deploy --build-manifest` emits one HTTPRoute rule per entry, rewriting the request prefix onto that **directory** — so `/404` resolves the document through `index.html` and `/404/logo.png` resolves the asset beside it, from one rule. `deploy --sync-static` places the documents those rules point at. Both read the same selectors, so a new edge-served view needs nothing beyond its `views[]` entry.

The documents are not carried in the gateway configuration. Envoy substitutes only an inline body, capped at 4096 bytes for both inline and ConfigMap sources, and it cannot re-dispatch a request to another cluster once the upstream has answered. They are held instead by the `underpost-gateway` Nginx workload — see [Deploy to K8S](../how-to/deploy-to-kubernetes.md) for the placement commands.

### How a wrong path is answered

The application runtime does nothing. It returns a bare 404 and no more; no runtime renders a status page, redirects to one, or fetches one over HTTP.

The gateway proxies the site path through `underpost-gateway`, whose Nginx has `proxy_intercept_errors on` and an `error_page` per declared status. When the workload answers 404, Nginx swaps in the declared document from disk. Three things hold as a result:

- the client keeps its own URI — `https://services.cyberiaonline.com/no-exist-page` stays in the address bar
- the response keeps the workload's status code — a true `404`, not a `200` carrying an error page
- the document has no size limit, because it is read from disk rather than inlined into the gateway config

`error_page 404 @location` preserves the intercepted status; the `error_page 404 = @location` form would replace it with the status of the page itself, and is deliberately never emitted.

The same interception answers `502`, `503` and `504` from the `maintenance` context, so a workload that is dead or unreachable shows the maintenance page with its true status and no application involvement.

API sub-paths are routed straight to the workload, bypassing the interception entirely — an API's own status and body are its contract, and a client parsing JSON must never receive an HTML page.

If a document is missing from the tree, the request falls through to a shared default page that answers **404** with `Cache-Control: no-store`. That is deliberate: a 200 would let the service worker's navigation cache store the placeholder as the host's own page and keep serving it for hours after the real document landed.

---

## Search indexing

Each client view of `conf.client.json` states its indexing policy, and the build applies it:

| View field         | Effect                                                                                     |
| ------------------ | ------------------------------------------------------------------------------------------ |
| none               | Indexable, in the sitemap of its host.                                                     |
| `"noindex": true`  | `<meta name="robots" content="noindex">` in its document; never in a sitemap.              |
| `"sitemap": false` | Indexable, but not in the sitemap: a shell whose own path is no page, such as a namespace. |

The canonical URL of a view is the absolute HTTPS URL of the host that builds it, with a trailing
slash, and the sitemap lists that same URL, so no sitemap entry redirects. A view with both
`noindex` and `"sitemap": true` stops the build.

An SSR view of `conf.ssr.json` is never in a sitemap. To keep one out of search, set the
`X-Robots-Tag: noindex` response header in its `headers`.

The build writes `robots.txt` for every client. It disallows the API path of the host and names the
sitemap when the host has a sitemap view. It never disallows a document: a crawler reads the
`noindex` of a view only when it can fetch the view.

A file named by its content digest (`<name>.<16 hex>.<ext>`) is served with
`Cache-Control: public, max-age=31536000, immutable`; every other file revalidates.

---

## Service worker lifecycle

The SW source lives at `src/client/sw/CoreServiceWorker.js`. The client build (`packages/pwa-builder/src/client-build.js`) bundles it via esbuild and writes the [build manifest](../reference/build-manifest.md#service-worker) of the instance before the bundle, as `self.buildManifest`. The worker reads its `serviceWorker` section, resolved from the `views` array:

| Manifest field              | Source                                                                              |
| --------------------------- | ----------------------------------------------------------------------------------- |
| `serviceWorker.precache`    | `index.html` URLs for every view with `offlineDefault` or `maintenanceDefault` set. |
| `serviceWorker.cachePrefix` | `engine-core-<scope>` where scope is `root` or the path with `/` → `_`.             |
| `serviceWorker.offline`     | Fully-resolved `index.html` URL of the view flagged `offlineDefault`.               |
| `serviceWorker.maintenance` | Fully-resolved `index.html` URL of the view flagged `maintenanceDefault`.           |
| `serviceWorker.origin`      | `https://<host>` of a production build. A development build has none.               |
| `runtime.basePath`          | The instance's mount path (`/`, `/foo`, …).                                         |

The client registers the worker only on the origin of `serviceWorker.origin`. A host that forwards
the views of another host with [path routes](../reference/path-routes.md) serves them without that
worker, and its own scope stays free. A redirect route sends the browser to the origin of the worker
instead.

A client whose views ship no bundle is a static build. Its `sw.js` is a retiring worker: it
replaces a worker an earlier build of the same base path installed, deletes the caches of the
`cachePrefix` of that base path, unregisters itself and reloads each page it took over. A page the old
worker served from its cache then loads from the network: a static document, or a redirect of the
host.

### Runtime strategies

| Request                                             | Strategy                | Cache                             |
| --------------------------------------------------- | ----------------------- | --------------------------------- |
| Same-origin static assets (script/style/image/font) | `StaleWhileRevalidate`  | `<prefix>-assets`, 30-day TTL     |
| `GET /api/*`                                        | `NetworkFirst` (5 s)    | `<prefix>-api-get`, 5-minute TTL  |
| `!GET /api/*`                                       | `NetworkOnly` + BG sync | replayed via `api-mutation-queue` |
| Navigation                                          | `NetworkFirst` (4 s)    | `<prefix>-pages`, 12-hour TTL     |

### Fallback selection

When a navigation request fails:

- `navigator.onLine === false` → serve `serviceWorker.offline`
- otherwise (server 5xx, DNS, TLS, timeout) → serve `serviceWorker.maintenance`

Falls through to the other if the primary is missing from cache, then `Response.error()`.

---

## Adding a new SSR view

1. Create `src/client/ssr/views/<MyView>.js` exporting an `SSRComponent` function (see `src/client/ssr/views/Test.js` for the minimum shape).
2. Append an entry to the relevant `ssr.<App>.views` array in `conf.ssr.json` / `underpost.config.dd-<conf-id>.js`.
3. Run `npm run build` (or `npm run dev`) — the build emits `<root>/<path>/index.html` for the new view.

To make the new view a fallback target, set `offlineDefault: true` or `maintenanceDefault: true`. Only one view per app should carry each flag — if multiple are set, the last one in `views[]` wins.

---

## Updating the service worker

`CoreServiceWorker.js` is bundled inline by esbuild and shipped as `sw.js` per host instance. After editing it, rebuild the client; the SW takes effect on the next page load (via `skipWaiting + clientsClaim`).

For manual cache invalidation during development, the Settings panel exposes a **clean-cache** action that calls `Worker.resetAndRestart()` — unregistering the SW, dropping all caches, clearing local/session storage, and re-registering.
