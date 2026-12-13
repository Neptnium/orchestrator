# syntax=docker/dockerfile:1.29.0@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
#
# Egress proxy image: the proxy bundle on Node, nothing else. Sandboxes in
# restricted egress mode reach the internet only through it (docs/docker.md,
# "Network egress"). It holds no policy and no baked-in secret: it asks the server
# about each destination. Build context: the repository root.
#
#   docker build -f images/egress-proxy/Dockerfile -t orch-egress-proxy:<tag> .

ARG NODE_IMAGE=node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8

# ---------------------------------------------------------------------------
# builder: install the proxy's workspace dependencies and bundle it into a
# single ESM file (apps/egress-proxy/dist/egress-proxy.mjs).
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS builder

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    PNPM_HOME=/pnpm \
    CI=true
RUN corepack enable && corepack prepare pnpm@11.25.0 --activate

WORKDIR /build

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json ./
COPY patches patches
COPY packages/protocol packages/protocol
COPY apps/egress-proxy apps/egress-proxy

RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm config set store-dir /pnpm/store \
 && pnpm install --frozen-lockfile --filter @app/egress-proxy...

RUN pnpm --filter @app/egress-proxy bundle \
 && test -s apps/egress-proxy/dist/egress-proxy.mjs

# ---------------------------------------------------------------------------
# runtime: Node and the bundle, run as the unprivileged `node` user.
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime

ARG VERSION=dev
ARG REVISION=unknown
LABEL org.opencontainers.image.title="egress-proxy" \
      org.opencontainers.image.description="Egress proxy of restricted sandboxes: HTTP CONNECT and plain HTTP to allowed hosts" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.base.name="docker.io/library/node:24.24.0-bookworm-slim" \
      orch.role="egress-proxy-image"

ENV NODE_ENV=production

# Created first: a directory created implicitly by COPY --chmod would get
# 0644 and not be traversable.
RUN mkdir -p /opt/egress-proxy
COPY --from=builder --chown=root:root --chmod=0644 /build/apps/egress-proxy/dist/egress-proxy.mjs /opt/egress-proxy/egress-proxy.mjs

USER node
EXPOSE 3128
HEALTHCHECK --interval=5s --timeout=3s --start-period=10s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3128/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

ENTRYPOINT ["node", "/opt/egress-proxy/egress-proxy.mjs"]
