# syntax=docker/dockerfile:1

# Vigil in one image: UI, API, engine, the built-in check location, headless Chromium for browser
# checks and ping for ICMP checks.
#
#   docker build -t vigil .
#   docker run -d -p 3000:3000 -v vigil-data:/data vigil
#
# The same image runs a private-location runner:
#
#   docker run -d -e VIGIL_URL=https://vigil.example.com -e VIGIL_RUNNER_TOKEN=vgr_... \
#     vigil node --import tsx src/runner/agent.ts

FROM node:20-bookworm-slim AS base
RUN npm install --global pnpm@10.28.2 && npm cache clean --force
WORKDIR /app

# ---- Web UI ------------------------------------------------------------------------------------
FROM base AS build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/sdk-node/package.json packages/sdk-node/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --store-dir /pnpm/store --filter @vigil/web
# The UI imports the API's shared types.
COPY apps/server/src/shared apps/server/src/shared
COPY apps/server/src/agent apps/server/src/agent
COPY apps/server/src/version.ts apps/server/src/version.ts
COPY apps/server/src/telemetry/hosts/collect*.ts apps/server/src/telemetry/hosts/
COPY apps/web apps/web
RUN pnpm --filter @vigil/web build
RUN pnpm --filter @vigil/web build:site

# ---- Runtime -----------------------------------------------------------------------------------
FROM base AS runtime
ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    VIGIL_DATA_DIR=/data
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/sdk-node/package.json packages/sdk-node/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --prod --store-dir /pnpm/store --filter @vigil/server
# tini reaps the processes Chromium leaves behind. Playwright installs Chromium's system libraries.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates iputils-ping tini \
 && pnpm --filter @vigil/server exec playwright-core install --with-deps --only-shell chromium \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /data \
 && chown node:node /data
COPY apps/server apps/server
COPY --from=build /app/apps/server/dist/agent apps/server/dist/agent
# Served as an npm tarball at /sdk/node (see apps/server/src/sdk/node.ts).
COPY packages/sdk-node packages/sdk-node
# The server builds the Python SDK wheel from these sources (GET /sdk/python).
COPY sdks/python sdks/python
# vigilctl, downloaded from /api/v1/gitops/cli/vigilctl.mjs (see apps/server/src/api/gitops.ts).
COPY tools/vigilctl tools/vigilctl
# vigil-scan, downloaded from /api/v1/code-security/cli/vigil-scan.mjs (see apps/server/src/api/codesec.ts).
COPY tools/vigil-scan tools/vigil-scan
# The built-in "Vigil examples" plugin registry (see apps/server/src/plugins/sample-registry.ts).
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
