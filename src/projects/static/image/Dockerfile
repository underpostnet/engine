# syntax=docker/dockerfile:1.7
#
# The image of a static HTTP deployment, built from a staged context:
#   engine/            the workload source
#   sites/routes.json  the routes of the server configuration
#   sites/<name>/      each repository a route names, at its exact commit
#   sites/conf/        the Builder configuration of the clients the routes name, when a route names one
# The context holds no .git, no .env* and no credential. This file clones nothing.

FROM node:24.15.0-alpine AS sites
COPY engine/src/projects/static/image/sync-sites.js /build/sync-sites.js
COPY sites/ /build/sites/
RUN node /build/sync-sites.js /build/sites /out

# The clients, built from the workload source by the Builder package alone: the last stage takes their files only.
FROM node:24.15.0-alpine AS clients
COPY engine/ /build/engine/
COPY sites/ /build/sites/
WORKDIR /build/engine
RUN set -eu; \
    mkdir -p public; \
    [ -d /build/sites/conf ] || exit 0; \
    npm ci --omit=dev --ignore-scripts; \
    node packages/pwa-builder/bin/pwa-builder.js build --root /build/engine --conf /build/sites/conf static

FROM caddy:2.11.9-alpine
# The server binds unprivileged ports only: the binary needs no file capability.
RUN setcap -r /usr/bin/caddy
COPY engine/src/projects/static/image/Caddyfile /etc/caddy/Caddyfile
COPY --chmod=0755 engine/src/projects/static/image/serve.sh /usr/local/bin/serve
COPY --from=sites /out/routes.caddy /out/servers.caddy /etc/caddy/
COPY --from=sites /out/sites/ /srv/sites/
COPY --from=clients /build/engine/public/ /home/dd/engine/public/
ENV UNDERPOST_INTERNAL_PORT=8080
USER 65534:65534
RUN serve validate
ENTRYPOINT ["serve"]
