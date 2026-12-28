# The Express runtime image of one deploy: Node, the locked runtime dependencies of its plan, the runtime modules and
# files, and the built clients of its hosts. Nothing of Core or the Builder, and no global installation.
# Build context: `underpost package <deploy-id> --image-context <dir>`. The base image is pinned by digest.
# The deploy configuration mounts read only at /app/engine-private/conf/<deploy-id>; the environment comes from the
# deploy Secret.
ARG NODE_IMAGE=docker.io/library/node:24.15.0-bookworm-slim@sha256:4e6b70dd6cbfc88c8157ba19aa3d9f9cce6ba4703576d55459e45efcbc9c5f5d

# The runtime dependencies, from the lockfile only; a workspace package from its packed tarball in vendor/.
FROM ${NODE_IMAGE} AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
COPY vendor ./vendor
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM ${NODE_IMAGE}
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json package-lock.json image-manifest.json ./
COPY src ./src
COPY public ./public
ENV NODE_ENV=production
# Every dependency is installed, and the runtime module loads with its static imports.
RUN node --input-type=module -e "import fs from 'node:fs'; \
      for (const name of Object.keys(JSON.parse(fs.readFileSync('package.json', 'utf8')).dependencies)) \
        if (!fs.existsSync('node_modules/' + name + '/package.json')) throw new Error(name + ' is not installed'); \
      await import('./src/runtime/express/express.js');"
USER node
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.UNDERPOST_INTERNAL_PORT||process.env.PORT)+'/_internal/ready').then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "src/runtime/express/server.js"]
