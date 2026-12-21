# syntax=docker/dockerfile:1.7
# JARVIS core server image for the cloud VM (Oracle Cloud Always Free, Ubuntu 24.04, arm64).
# Multi-arch: builds for linux/arm64 and linux/amd64. Build from the repository root:
#   docker build -f deploy/oracle/Dockerfile -t jarvis-core:local .
#   docker buildx build --platform linux/arm64 -f deploy/oracle/Dockerfile -t jarvis-core:arm64 .
# The context filter is deploy/oracle/Dockerfile.dockerignore (secrets, data and the apps never enter the image).

# Base image pinned by its multi-arch index digest (linux/amd64 + linux/arm64), as the organization image policy
# requires (Configuration IIP-3/IIP-4). To upgrade, change all three FROM lines together and record the approval.

# 1) Compile TypeScript once on the build machine's own architecture (the output is plain JavaScript).
FROM --platform=$BUILDPLATFORM node:24.24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS compile
WORKDIR /src
COPY package.json tsconfig.json ./
RUN npm install --no-audit --no-fund --ignore-scripts
COPY src ./src
# Plain .js modules that TypeScript code imports (e.g. src/studio/training.js) are not emitted by tsc: copy them.
RUN npx tsc -p tsconfig.json \
 && cd src && find . \( -name '*.js' -o -name '*.mjs' \) -not -path './companion/*' -exec cp --parents {} ../dist/ \;

# 2) Production dependencies for the target architecture (no install scripts run).
FROM node:24.24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS deps
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund --ignore-scripts && npm cache clean --force

# 3) Runtime: non-root, no build tools, state on volumes.
# LOCALAPPDATA points the encrypted integration secret stores (Telegram, social accounts) into the state volume.
FROM node:24.24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS runtime
ENV NODE_ENV=production \
    PORT=3001 \
    JARVIS_STANDALONE_STUDIO=false \
    JARVIS_DEVICE_STATE_PATH=/app/state/devices.json \
    JARVIS_AUDIT_PATH=/app/data/audit.log \
    LOCALAPPDATA=/app/state/appdata
WORKDIR /app
COPY --from=deps --chown=root:root /app/node_modules ./node_modules
COPY --from=compile --chown=root:root /src/dist ./dist
# Static HUD/companion/Studio assets are read from src/ at runtime; the .ts sources are not needed.
COPY --chown=root:root src/companion ./src/companion
COPY --chown=root:root src/studio ./src/studio
COPY --chown=root:root package.json ./
COPY --chown=root:root scripts/owner-bootstrap-link.mjs scripts/owner-recovery.mjs ./scripts/
RUN find ./src -name '*.ts' -delete \
 && mkdir -p /app/data /app/state \
 && chown node:node /app/data /app/state \
 && chmod 0700 /app/state
USER node
# Only the loopback listener (PORT) exists unless JARVIS_EDGE_PORT is set (compose sets 3000 for the proxy).
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3001)+'/api/status').then(r=>r.json()).then(b=>process.exit(b.status==='ONLINE'?0:1),()=>process.exit(1))"]
CMD ["node", "dist/index.js"]
# Last, so a new commit does not invalidate the cached layers above. The VM upgrade passes the checked-out commit
# (see README.md); `docker inspect` then shows which commit is running. Not served over HTTP.
ARG JARVIS_GIT_COMMIT=unknown
LABEL org.opencontainers.image.source="https://github.com/ASAA1229/JARVIS" \
      org.opencontainers.image.revision="${JARVIS_GIT_COMMIT}"
