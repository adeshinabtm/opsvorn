# syntax=docker/dockerfile:1

# Opsvorn in one image: UI, API, engine, the built-in check location, headless Chromium for browser
# checks, ping for ICMP checks and traceroute for network paths.
#
#   docker build -t opsvorn .
#   docker run -d -p 3000:3000 -v opsvorn-data:/data opsvorn
#
# Private location runners have their own small image: see deploy/runner/Dockerfile.

FROM node:24-bookworm-slim AS base
RUN npm install --global pnpm@10.28.2 && npm cache clean --force
WORKDIR /app

# ---- Web UI ------------------------------------------------------------------------------------
FROM base AS build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/sdk-node/package.json packages/sdk-node/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --store-dir /pnpm/store --filter @opsvorn/web --filter @opsvorn/server
# The UI imports the API's shared types; the agent and runner downloads are bundled from the server.
COPY apps/server/src apps/server/src
COPY apps/web apps/web
RUN pnpm --filter @opsvorn/web build
RUN pnpm --filter @opsvorn/web build:site

# ---- Runtime -----------------------------------------------------------------------------------
FROM base AS runtime
LABEL org.opencontainers.image.title="Opsvorn" \
      org.opencontainers.image.description="Open-source observability and incident response" \
      org.opencontainers.image.url="https://opsvorn.com" \
      org.opencontainers.image.source="https://github.com/adeshinabtm/opsvorn" \
      org.opencontainers.image.vendor="Cloudvorn" \
      org.opencontainers.image.licenses="Apache-2.0"
ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    OPSVORN_DATA_DIR=/data
COPY LICENSE NOTICE package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/sdk-node/package.json packages/sdk-node/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --prod --store-dir /pnpm/store --filter @opsvorn/server
# ping is for ICMP monitors and traceroute for network paths. tini reaps the processes Chromium leaves
# behind. Playwright installs Chromium's system libraries.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates iputils-ping tini traceroute \
 && pnpm --filter @opsvorn/server exec playwright-core install --with-deps --only-shell chromium \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /data \
 && chown node:node /data
COPY apps/server apps/server
COPY --from=build /app/apps/server/dist apps/server/dist
# Downloads for setup guides at /install (see apps/server/src/install/files.ts). Never deploy/hosted.
COPY deploy/agent deploy/agent
COPY deploy/argocd deploy/argocd
COPY deploy/azure/bicep/main.json deploy/azure/bicep/main.json
COPY deploy/flux deploy/flux
COPY deploy/gcp deploy/gcp
COPY deploy/github-action deploy/github-action
COPY deploy/helm deploy/helm
COPY deploy/kubernetes deploy/kubernetes
COPY deploy/runner deploy/runner
COPY tools/opsvorn-gpu tools/opsvorn-gpu
COPY tools/create-opsvorn-plugin tools/create-opsvorn-plugin
COPY examples/github-action examples/github-action
# Served as an npm tarball at /sdk/node (see apps/server/src/sdk/node.ts).
COPY packages/sdk-node packages/sdk-node
# The server builds the Python SDK wheel from these sources (GET /sdk/python).
COPY sdks/python sdks/python
# opsvornctl, downloaded from /api/v1/gitops/cli/opsvornctl.mjs (see apps/server/src/api/gitops.ts).
COPY tools/opsvornctl tools/opsvornctl
# opsvorn-scan, downloaded from /api/v1/code-security/cli/opsvorn-scan.mjs (see apps/server/src/api/codesec.ts).
COPY tools/opsvorn-scan tools/opsvorn-scan
# The built-in "Opsvorn examples" plugin registry (see apps/server/src/plugins/sample-registry.ts).
COPY examples/plugins examples/plugins
COPY --from=build /app/apps/web/dist apps/web/dist
COPY --from=build /app/apps/web/site/dist apps/web/site/dist

USER node
WORKDIR /app/apps/server
EXPOSE 3000
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "--import", "tsx", "src/index.ts"]
