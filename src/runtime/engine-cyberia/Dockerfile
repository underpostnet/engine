# syntax=docker/dockerfile:1.7
#
# engine-cyberia — PRODUCTION image (underpost/engine-cyberia).
#
# ---------------------------------------------------------------------------
# Stage 1 — builder: clone the private deploy, build it, then scrub secrets.
# ---------------------------------------------------------------------------
FROM rockylinux/rockylinux:9 AS builder
ARG UNDERPOST_VERSION=4.5.0
# Pin Node to an exact patch: dnf's nodejs:24 module lags (24.14.1) while
# underpost's dependencies require >=24.15.0, so install the official binary.
ARG NODE_VERSION=24.15.0
ENV NODE_ENV=production

RUN set -eux; \
    # `sudo` is required because underpost's build steps shell out to
    # `sudo cp`/`sudo rm` (packages/underpost-cli/src/server/runtime/start.js); the build runs as root so sudo
    # is just a passthrough, but the binary must exist.
    dnf install -y git openssl tar xz sudo; \
    arch="$(uname -m)"; \
    case "$arch" in \
      x86_64) node_arch=x64 ;; \
      aarch64) node_arch=arm64 ;; \
      *) echo "unsupported arch: $arch" >&2; exit 1 ;; \
    esac; \
    curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${node_arch}.tar.xz" \
      | tar -xJ -C /usr/local --strip-components=1; \
    node --version; npm --version; \
    dnf clean all; rm -rf /var/cache/dnf; \
    npm cache clean --force


# The builder's own `underpost clone` calls below run on this same CLI, and the runtime stage
# inherits it through `COPY --from=builder /usr/local/`.
COPY underpost-cli.tgz /tmp/underpost-cli.tgz
RUN set -eux; \
    npm install -g /tmp/underpost-cli.tgz --omit=dev; \
    rm -f /tmp/underpost-cli.tgz; \
    npm cache clean --force; \
    underpost --version; \
    # The staged package must be the pinned release: a drift here would ship a CLI the
    # deployment manifests were not built against.
    underpost --version | grep -Fq "${UNDERPOST_VERSION}"

WORKDIR /home/dd

# The source channel: empty takes the public repositories of the github_username owner; the private
# channel names its repositories, the engine revision, and passes the github_token secret.
ARG ENGINE_REPOSITORY=""
ARG ENGINE_REVISION=""
ARG DEPLOYMENT_REPOSITORY=""
ARG CONTENT_REPOSITORY=""

RUN --mount=type=secret,id=github_username \
    --mount=type=secret,id=github_token \
    set -eu; \
    export GITHUB_USERNAME="$(cat /run/secrets/github_username)"; \
    GITHUB_TOKEN="$(cat /run/secrets/github_token 2>/dev/null || true)"; \
    export GITHUB_TOKEN; \
    ENGINE_REPOSITORY="${ENGINE_REPOSITORY:-$GITHUB_USERNAME/engine-cyberia}"; \
    DEPLOYMENT_REPOSITORY="${DEPLOYMENT_REPOSITORY:-$GITHUB_USERNAME/cyberia-deployment}"; \
    CONTENT_REPOSITORY="${CONTENT_REPOSITORY:-$GITHUB_USERNAME/cyberia-content}"; \
    export ENGINE_CYBERIA_REPO="${ENGINE_REPOSITORY##*/}"; \
    cd /home/dd; \
    underpost clone "$ENGINE_REPOSITORY"; \
    [ -z "$ENGINE_REVISION" ] || git -C ./"$ENGINE_CYBERIA_REPO" checkout -q --detach "$ENGINE_REVISION"; \
    mkdir -p /home/dd/engine; \
    cp -a ./"$ENGINE_CYBERIA_REPO"/. /home/dd/engine/; \
    # The workload commit of the image: a production pod checks it against its deployment before it starts.
    printf '{"repository":"%s","commit":"%s"}\n' "$ENGINE_REPOSITORY" \
      "$(git -C ./"$ENGINE_CYBERIA_REPO" rev-parse HEAD)" > /home/dd/engine/.underpost-image.json; \
    rm -rf ./"$ENGINE_CYBERIA_REPO"; \
    cd /home/dd; \
    underpost clone "$DEPLOYMENT_REPOSITORY"; \
    [ "${DEPLOYMENT_REPOSITORY##*/}" = cyberia-deployment ] || mv ./"${DEPLOYMENT_REPOSITORY##*/}" ./cyberia-deployment; \
    rm -rf /home/dd/engine/engine-private; \
    mkdir -p /home/dd/engine/engine-private/conf/dd-cyberia; \
    cp -a ./cyberia-deployment/conf/dd-cyberia/. /home/dd/engine/engine-private/conf/dd-cyberia/.; \
    cp -a /home/dd/engine/engine-private/conf/dd-cyberia/package.json /home/dd/engine/package.json; \
    cd /home/dd/engine; \
    # --- install deps + env, then replay build-safe itc provisioning ----------
    npm install; \
    # cyberia-content at the revision the deployment lock pins: its artifact, built by cyberia-content
    # itself and checked against the lock, beside its sources and runtime dependencies, so the Saga
    # Engine runs its CLI. The scrub below removes its history: the image applies no saga.
    CONTENT_REVISION="$(CYBERIA_DEPLOYMENT_ROOT=/home/dd/cyberia-deployment node bin/cyberia release list --locked \
      | awk '$1 == "cyberia-content" { print $4 }')"; \
    ( cd /home/dd && underpost clone "$CONTENT_REPOSITORY" \
      && { [ "${CONTENT_REPOSITORY##*/}" = cyberia-content ] || mv ./"${CONTENT_REPOSITORY##*/}" ./cyberia-content; } \
      && git -C ./cyberia-content checkout --detach "$CONTENT_REVISION" \
      && cd ./cyberia-content && npm ci --include=dev && node bin/cyberia-content.js build && npm prune --omit=dev ); \
    mkdir -p /home/dd/engine/cyberia-content; \
    cp -a /home/dd/cyberia-content/. /home/dd/engine/cyberia-content/; \
    rm -rf /home/dd/cyberia-content; \
    CYBERIA_DEPLOYMENT_ROOT=/home/dd/cyberia-deployment node bin/cyberia release verify; \
    node bin app load --env production --args deploy-id=dd-cyberia; \
    # --- build the client bundle (assets are now in place) --------------------
    cd /home/dd/engine; \
    node bin client dd-cyberia; \
    # --- CREDENTIAL SCRUB (defense in depth, while secrets are still in scope) -
    # 1) Redact every real secret value from any file it may have reached.
    for _secret in "$GITHUB_USERNAME" "$GITHUB_TOKEN"; do \
      [ -n "$_secret" ] || continue; \
      grep -rlF --exclude-dir=node_modules --exclude-dir=.git "$_secret" /home/dd/engine 2>/dev/null \
        | xargs -r sed -i "s#${_secret}#__REDACTED__#g" || true; \
    done; \
    unset GITHUB_TOKEN GITHUB_USERNAME; \
    # 2) Every .git dir — clone URLs embed the token in .git/config, and the
    #    private history itself must not ship.
    find /home/dd/engine -type d -name .git -prune -exec rm -rf {} + 2>/dev/null || true; \
    # 3) User-level credential stores possibly written during the build.
    rm -rf /root/.gitconfig /root/.git-credentials /root/.config/git \
           /root/.netrc /root/.ssh /root/.npm /root/.cache /root/.node-gyp; \
    # 4) The underpost global env store may hold GITHUB_TOKEN.
    rm -f "$(underpost root)/underpost/.env" 2>/dev/null || true; \
    # 5) Build caches and temp.
    npm cache clean --force 2>/dev/null || true; \
    rm -rf /home/dd/cyberia-deployment \
           /home/dd/engine/.npm /tmp/* /var/tmp/* /var/cache/dnf

# ---------------------------------------------------------------------------
# Stage 2 — runtime: clean base + pinned Node toolchain + scrubbed app tree.
# ---------------------------------------------------------------------------
FROM rockylinux/rockylinux:9 AS runtime
ENV NODE_ENV=production

# Node + npm + the underpost CLI (exact pinned version) from the builder — no
# re-download, no git/build toolchain. libstdc++ is the only runtime lib the
# prebuilt Node binary needs beyond the base image.
COPY --from=builder /usr/local/ /usr/local/
RUN dnf install -y libstdc++ git sudo && dnf clean all && rm -rf /var/cache/dnf && \
    useradd --create-home --home-dir /home/dd --shell /usr/sbin/nologin dd && \
    # The runtime runs as `dd`, but `underpost start --build` shells out to `sudo cp`/`sudo rm`
    # (packages/underpost-cli/src/server/runtime/start.js). Grant passwordless sudo so those succeed without a TTY/password.
    printf 'dd ALL=(ALL) NOPASSWD:ALL\n' > /etc/sudoers.d/dd && chmod 0440 /etc/sudoers.d/dd && \
    # underpost persists its global env and container state under
    # `$(npm root -g)/underpost` (getUnderpostRootPath). That path is a STORE directory, not
    # the CLI package tree: the staged package installs under its own package name, and
    # `underpost start --build` re-links the bin at the pulled checkout without moving the
    # store (packages/underpost-cli/src/server/runtime/start.js#linkRuntimeCli). Create it here — the non-root
    # runtime user cannot mkdir inside /usr/local itself (EACCES on the first state write).
    mkdir -p "$(npm root -g)/underpost" && chown -R dd:dd "$(npm root -g)/underpost"

# Copy ONLY the scrubbed runtime tree — no .git, no token, no caches.
COPY --from=builder --chown=dd:dd /home/dd/engine /home/dd/engine

RUN chmod +x /home/dd/engine/packages/underpost-cli/scripts/rpmfusion-ffmpeg-setup.sh && \
    /home/dd/engine/packages/underpost-cli/scripts/rpmfusion-ffmpeg-setup.sh

# Explicit re-chown: PVC-backed mounts under src/client/public land here at
# pod start and may override the COPY --chown above with root ownership.
RUN chown -R dd:dd /home/dd/engine/src/client/public

USER dd
WORKDIR /home/dd/engine

# The gRPC data service. The PORT of the deploy env sets the host ports; compose and the cluster publish them.
EXPOSE 50051

CMD ["/bin/sh", "-c", "underpost start --run dd-cyberia production"]