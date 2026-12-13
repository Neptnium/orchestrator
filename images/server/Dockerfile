# syntax=docker/dockerfile:1.29.0@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
#
# Server image: the NestJS API server plus the built web app (served at /).
# Build context: the repository root.
#
#   docker build -f images/server/Dockerfile -t orch-server:<tag> .
#
# No secret is baked in: configuration comes from ORCH_* environment variables.

ARG NODE_IMAGE=node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8

# ---------------------------------------------------------------------------
# builder: install, build protocol + server + web, then `pnpm deploy` the
# server with production dependencies only.
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS builder

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    PNPM_HOME=/pnpm \
    CI=true
RUN corepack enable && corepack prepare pnpm@11.25.0 --activate

WORKDIR /build

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json ./
COPY patches patches
COPY packages/protocol/package.json packages/protocol/package.json
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json

RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm config set store-dir /pnpm/store \
 && pnpm install --frozen-lockfile --filter @app/server... --filter @app/web...

COPY packages/protocol packages/protocol
COPY apps/server apps/server
COPY apps/web apps/web

RUN pnpm --filter @app/protocol build \
 && pnpm --filter @app/server build \
 && pnpm --filter @app/web build \
 && test -s apps/web/dist/index.html

RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm --filter @app/server deploy --prod --legacy /out

# ---------------------------------------------------------------------------
# runtime
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime

RUN --mount=type=bind,source=images/sandbox/debian-snapshot.sources,target=/etc/apt/sources.list.d/debian.sources \
    apt-get -o APT::Update::Error-Mode=any update \
 && apt-get install -y --no-install-recommends git=1:2.39.5-0+deb12u3 ca-certificates=20250419~deb12u2 \
 && command -v openssl \
 && rm -rf /var/lib/apt/lists/*

ARG VERSION=dev
ARG REVISION=unknown
LABEL org.opencontainers.image.title="server" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.base.name="docker.io/library/node:24.24.0-bookworm-slim" \
      orch.role="server-image"

ENV NODE_ENV=production \
    ORCH_WEB_DIST=/app/web \
    ORCH_BLOB_DIR=/var/lib/orch/blobs \
    ORCH_LISTEN_PORT=3000

WORKDIR /app
COPY --from=builder --chown=root:root /out /app
COPY --from=builder --chown=root:root /build/apps/web/dist /app/web
# /var/lib/orch/egress: the egress proxy's credential; a fresh named volume
# mounted there copies this ownership, so the server can write it.
RUN mkdir -p /var/lib/orch/blobs /var/lib/orch/egress \
 && chown node:node /var/lib/orch/blobs /var/lib/orch/egress

USER node
EXPOSE 3000 3001
HEALTHCHECK --interval=5s --timeout=3s --start-period=20s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/health/ready').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

CMD ["node", "dist/main.js"]
