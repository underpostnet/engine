# BUILD_MODE: RELEASE | DEBUG
ARG BUILD_MODE=RELEASE

# --- Build Image ---
FROM emscripten/emsdk:5.0.6 AS builder

ARG BUILD_MODE=RELEASE

WORKDIR /cyberia-client

COPY . .

RUN make -f Web.mk clean all BUILD_MODE=${BUILD_MODE} OUTPUT_DIR=bin/

# --- Runtime Image ---
FROM rockylinux/rockylinux:9 AS runtime
ARG NODE_VERSION=24.15.0
# The pinned Node archive of the dependency policy, for the platform of the build.
ARG NODE_SHA256

RUN set -eux; \
    sed -i -e 's|^mirrorlist=|#mirrorlist=|' -e 's|^#baseurl=http://dl.rockylinux.org|baseurl=https://dl.rockylinux.org|' \
      /etc/yum.repos.d/rocky*.repo; \
    dnf install -y python3 git tar xz; \
    arch="$(uname -m)"; \
    case "$arch" in \
      x86_64) node_arch=x64 ;; \
      aarch64) node_arch=arm64 ;; \
      *) echo "unsupported arch: $arch" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/node.tar.xz \
      "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${node_arch}.tar.xz"; \
    echo "${NODE_SHA256:?the pinned sha256 of the Node archive of this platform}  /tmp/node.tar.xz" | sha256sum -c -; \
    tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1; \
    rm -f /tmp/node.tar.xz; \
    node --version; npm --version; \
    dnf clean all; rm -rf /var/cache/dnf


COPY underpost-cli.tgz /tmp/underpost-cli.tgz
RUN set -eux; \
    npm install -g /tmp/underpost-cli.tgz --omit=dev; \
    rm -f /tmp/underpost-cli.tgz; \
    npm cache clean --force; \
    underpost --version

# Path + server layout is the contract with conf.instances.json mmo-client cmd,
# which execs `python3 /home/dd/engine/cyberia-client/wasm-driver.py --port=<port>
# --directory=/home/dd/engine/cyberia-client/bin --data-server-url=<url>` in both
# development and production.
# Keep this identical to Dockerfile.dev so prod and dev images are interchangeable.
WORKDIR /home/dd/engine/cyberia-client

COPY --from=builder /cyberia-client/wasm-driver.py ./wasm-driver.py
COPY --from=builder /cyberia-client/bin              ./bin/

ENV PYTHONUNBUFFERED=1
ENV CYBERIA_PORT=8081
# CYBERIA_DATA_SERVER_URL and CYBERIA_WS_ORIGIN (or CYBERIA_WORLDS) come from the env; the driver refuses to start without them.

EXPOSE 8081

CMD ["sh", "-c", "exec python3 wasm-driver.py --port=${CYBERIA_PORT} --directory=bin --data-server-url=${CYBERIA_DATA_SERVER_URL}"]
