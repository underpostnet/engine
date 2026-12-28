# The Core Job image: Node, the `underpost` package from the locked image manifest, the job entry and the ssh client of
# the backup job. No Builder, no Express or product module, no engine checkout and no global installation.
# Build context: `underpost package <cron-deploy-id> --image-context <dir>`. The base image is pinned by digest.
# The CronJob mounts the deploy lists and the cron configuration read only at /app/engine-private, the job Secrets,
# and the writable paths of the catalog; it starts `job.js <job> [<deploy-list>]`, never a shell.
ARG NODE_IMAGE=docker.io/library/node:24.15.0-bookworm-slim@sha256:4e6b70dd6cbfc88c8157ba19aa3d9f9cce6ba4703576d55459e45efcbc9c5f5d

# The dependencies, from the lockfile only; a workspace package from its packed tarball in vendor/.
FROM ${NODE_IMAGE} AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
COPY vendor ./vendor
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM ${NODE_IMAGE}
RUN apt-get update \
  && apt-get install --yes --no-install-recommends openssh-client \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json package-lock.json image-manifest.json ./
COPY src ./src
ENV NODE_ENV=production
ENV UNDERPOST_CONFIG_DIR=/var/lib/underpost
# Every dependency is installed, the allowlist refuses an unknown job, and Core loads with its static imports.
RUN node --input-type=module -e "import fs from 'node:fs'; \
      for (const name of Object.keys(JSON.parse(fs.readFileSync('package.json', 'utf8')).dependencies)) \
        if (!fs.existsSync('node_modules/' + name + '/package.json')) throw new Error(name + ' is not installed'); \
      const { jobRequestOf } = await import('./src/runtime/core-job/job.js'); \
      try { jobRequestOf(['--cmd']); throw new Error('the allowlist accepted --cmd'); } catch (error) { if (!error.expected) throw error; } \
      await import('underpost');" \
  && ssh -V
USER node
ENTRYPOINT ["node", "src/runtime/core-job/job.js"]
