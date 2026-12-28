# The LAMP product image: XAMPP, Node and the LAMP runtime of dd-lampp, nothing of Core or the Builder.
# Build context: `underpost package dd-lampp --image-context <dir>`. Each base image is pinned by digest; each download
# is pinned in the catalog (`artifacts.json` in the context) and verified by `fetch-artifacts.py`.
ARG NODE_IMAGE=docker.io/library/node:24.15.0-bookworm-slim@sha256:4e6b70dd6cbfc88c8157ba19aa3d9f9cce6ba4703576d55459e45efcbc9c5f5d
ARG ROCKY_IMAGE=docker.io/library/rockylinux:9@sha256:03303863808e9cd79f0c58c833db3e5f9cde9f2abe16804a267b05dc54af86e4

# The production dependencies, from the lockfile only; a workspace package from its packed tarball in vendor/.
FROM ${NODE_IMAGE} AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
COPY vendor ./vendor
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# The pinned downloads: XAMPP, WP-CLI, WordPress and its plugins, each checked against its pin and its publisher.
FROM ${ROCKY_IMAGE} AS artifacts
COPY artifacts.json fetch-artifacts.py /build/
RUN python3 -I /build/fetch-artifacts.py /build/artifacts.json /opt/underpost/lampp

# XAMPP and WP-CLI: the installer stays in this stage.
FROM ${ROCKY_IMAGE} AS xampp
RUN dnf -y install --setopt=install_weak_deps=False libnsl net-tools perl
COPY --from=artifacts /opt/underpost/lampp/xampp-linux-x64-*-installer.run /tmp/xampp.run
COPY --from=artifacts /opt/underpost/lampp/wp-cli-*.phar /usr/local/bin/wp
RUN chmod 0755 /tmp/xampp.run /usr/local/bin/wp && /tmp/xampp.run --mode unattended && rm -f /tmp/xampp.run

# The runtime: the system tools of the catalog, the product modules and their dependencies.
FROM ${ROCKY_IMAGE}
# libatomic: the official Node 26 binary needs it.
RUN dnf -y install --setopt=install_weak_deps=False git libatomic libnsl libxcrypt-compat net-tools perl unzip && \
    dnf clean all && rm -rf /var/cache/dnf
COPY --from=xampp /opt/lampp /opt/lampp
COPY --from=xampp /usr/local/bin/wp /usr/local/bin/wp
COPY --from=artifacts /opt/underpost/lampp/wordpress-*.zip /opt/underpost/lampp/
COPY --from=artifacts /opt/underpost/lampp/plugins /opt/underpost/lampp/plugins
COPY --from=artifacts /opt/underpost/lampp/artifacts-verified.json /opt/underpost/lampp/
COPY --from=dependencies /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json package-lock.json image-manifest.json ./
COPY src ./src
ENV PATH=/opt/lampp/bin:/usr/local/bin:/usr/bin:/bin NODE_ENV=production
# Every dependency is installed, the LAMP runtime loads, and the XAMPP control script gets its edits once, here.
RUN node --input-type=module -e "import fs from 'node:fs'; \
      for (const name of Object.keys(JSON.parse(fs.readFileSync('package.json', 'utf8')).dependencies)) \
        if (!fs.existsSync('node_modules/' + name + '/package.json')) throw new Error(name + ' is not installed'); \
      const { Lampp } = await import('./src/projects/lampp/runtime/lampp.js'); Lampp.patchInstalledScript();"
# XAMPP starts Apache as root, then drops to its daemon user: the process keeps root.
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.UNDERPOST_INTERNAL_PORT||process.env.PORT)+'/_internal/ready').then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "src/projects/lampp/runtime/server.js"]
