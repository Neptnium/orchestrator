# syntax=docker/dockerfile:1.29.0@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
#
# Sandbox image: the runner bundle plus a non-root `agent` user.
# Build context: the repository root (its .dockerignore keeps .env*, .git,
# node_modules and dist out of the context).
#
#   docker build -f images/sandbox/Dockerfile -t orch-sandbox:<tag> .
#
# Nothing secret is ever baked in: the runner token is passed as a container
# environment variable when the server creates a sandbox, and the runner
# fetches the agent credential from the server when it starts the agent.

ARG NODE_IMAGE=node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8

# ---------------------------------------------------------------------------
# builder: install the runner's workspace dependencies and bundle it into a
# single ESM file (apps/runner/dist/runner.mjs).
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS builder

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    PNPM_HOME=/pnpm \
    CI=true
RUN corepack enable && corepack prepare pnpm@11.25.0 --activate

WORKDIR /build

# Workspace manifests first, then only the packages the runner needs, so the
# install layer is reused while dependencies do not change.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json ./
COPY patches patches
COPY packages/protocol packages/protocol
COPY apps/runner apps/runner

RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm config set store-dir /pnpm/store \
 && pnpm install --frozen-lockfile --filter @app/runner...

RUN pnpm --filter @app/runner bundle \
 && test -s apps/runner/dist/runner.mjs \
 && test -s apps/runner/dist/tools.mjs \
 && test -d apps/runner/dist/tool-chunks \
 && test -s apps/runner/dist/orch-browser.cjs \
 && test -s apps/runner/dist/orch-resources.cjs

# The experimental Claude worker needs a fail-closed Linux execution boundary.
FROM ${NODE_IMAGE} AS agent-host-confinement
RUN --mount=type=bind,source=images/sandbox/debian-snapshot.sources,target=/etc/apt/sources.list.d/debian.sources \
    apt-get -o APT::Update::Error-Mode=any update \
 && apt-get install -y --no-install-recommends gcc=4:12.2.0-3 libc6-dev=2.36-9+deb12u15
COPY images/sandbox/agent-host-confine.c /build/agent-host-confine.c
RUN cc -std=c17 -O2 -Wall -Wextra -Werror -o /build/orch-agent-confine /build/agent-host-confine.c

FROM ${NODE_IMAGE} AS agent-host-claude-tools
COPY images/sandbox/package.json images/sandbox/package-lock.json /opt/agent-cli/
RUN npm ci --prefix /opt/agent-cli --ignore-scripts --no-fund --no-audit \
 && arch="$(dpkg --print-architecture | sed 's/^amd64$/x64/')" \
 && mv "/opt/agent-cli/node_modules/@anthropic-ai/claude-agent-sdk-linux-${arch}/claude" /opt/agent-cli/native-claude \
 && rm -rf /opt/agent-cli/node_modules/@google/gemini-cli \
           /opt/agent-cli/node_modules/@openai/codex* /opt/agent-cli/node_modules/opencode-*

# Agent host supervisor and confined fake process. No workspace tools are
# installed in this image.
FROM ${NODE_IMAGE} AS agent-host
RUN install -d -m 0755 /opt/runner
COPY --from=builder --chown=root:root --chmod=0644 /build/apps/runner/dist/runner.mjs /opt/runner/runner.mjs
ENV ORCH_AGENT_HOST_ROLE=host NODE_ENV=production
USER node
RUN test -r /opt/runner/runner.mjs
ENTRYPOINT ["node", "/opt/runner/runner.mjs"]

FROM agent-host AS agent-host-claude
COPY --from=agent-host-claude-tools /opt/agent-cli/node_modules /opt/agent-cli/node_modules
COPY --from=agent-host-claude-tools --chmod=0755 /opt/agent-cli/native-claude /opt/runner/claude
COPY --from=agent-host-confinement --chmod=0755 /build/orch-agent-confine /opt/runner/orch-agent-confine


# ---------------------------------------------------------------------------
# runtime: Node, git, sudo and the bundle. No build tools, no agent CLIs.
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime

ARG DEBIAN_FRONTEND=noninteractive
ARG VERSION=dev
ARG REVISION=unknown

# Keep the epoch in sync with packages/protocol/src/sandbox-compatibility.ts.
LABEL org.opencontainers.image.title="sandbox" \
      org.opencontainers.image.description="Sandbox image: runner bundle and a non-root agent user with passwordless sudo" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.base.name="docker.io/library/node:24.24.0-bookworm-slim" \
      orch.role="sandbox-image" \
      orch.runner.epoch="1"

# git: agents clone and commit. ca-certificates: HTTPS for git and package
# managers. sudo: the agent may install what it needs (owner decision,
# DECISIONS.md Phase 1 answer 5). bash is part of the base image.
RUN --mount=type=bind,source=images/sandbox/debian-snapshot.sources,target=/etc/apt/sources.list.d/debian.sources \
    apt-get -o APT::Update::Error-Mode=any update \
 && apt-get install -y --no-install-recommends \
      git=1:2.39.5-0+deb12u3 \
      ca-certificates=20250419~deb12u2 \
      sudo=1.9.13p3-1+deb12u4 \
 && rm -rf /var/lib/apt/lists/*

# The GitHub CLI is in bookworm; the pinned GitLab CLI also runs on bookworm's libc.
RUN --mount=type=bind,source=images/sandbox/debian-snapshot.sources,target=/etc/apt/sources.list.d/debian.sources \
    --mount=type=bind,source=images/sandbox/debian-cli.sources,target=/etc/apt/sources.list.d/cli.sources \
    apt-get -o APT::Update::Error-Mode=any update \
 && apt-get install -y --no-install-recommends --target-release=bookworm gh=2.23.0+dfsg1-1 glab=1.53.0-1+b3 \
 && /usr/bin/gh --version && /usr/bin/glab --version \
 && rm -rf /var/lib/apt/lists/*

# Headless Chromium for the live browser (docs/protocol.md, "Live browser"):
# Debian's headless-only build and one font family, from the same snapshot.
# Its own layer, before anything that changes with the runner's source.
# chromium-common depends on x11-utils, which pulls Mesa and LLVM (208 MB)
# that a headless browser never loads: a placeholder with a lower version
# satisfies the dependency, and installing the real package with apt
# replaces it.
RUN --mount=type=bind,source=images/sandbox/debian-snapshot.sources,target=/etc/apt/sources.list.d/debian.sources \
    apt-get -o APT::Update::Error-Mode=any update \
 && mkdir -p /tmp/x11-utils/DEBIAN \
 && printf 'Package: x11-utils\nVersion: 7.7+5~orch0\nArchitecture: all\nMaintainer: sandbox image\nDescription: placeholder; install x11-utils with apt to replace it\n' > /tmp/x11-utils/DEBIAN/control \
 && dpkg-deb --build /tmp/x11-utils /tmp/x11-utils.deb \
 && dpkg -i /tmp/x11-utils.deb \
 && rm -rf /tmp/x11-utils /tmp/x11-utils.deb \
 && apt-get install -y --no-install-recommends \
      chromium-headless-shell=156.0.8078.129-1~deb12u1 \
      chromium-common=156.0.8078.129-1~deb12u1 \
      fonts-liberation=1:1.07.4-11 \
 && rm -rf /var/lib/apt/lists/* \
 && /usr/lib/chromium/chromium-headless-shell --version

# uid 1001: the base image already uses 1000 for `node`. sudo keeps the
# egress proxy variables the server sets in restricted egress mode, so
# `sudo apt-get install` goes through the proxy like everything else.
RUN groupadd --gid 1001 agent \
 && useradd --uid 1001 --gid 1001 --create-home --home-dir /home/agent --shell /bin/bash agent \
 && printf 'Defaults env_keep += "http_proxy https_proxy HTTP_PROXY HTTPS_PROXY no_proxy NO_PROXY NODE_USE_ENV_PROXY"\nagent ALL=(ALL) NOPASSWD:ALL\n' > /etc/sudoers.d/agent \
 && chmod 0440 /etc/sudoers.d/agent \
 && visudo -cf /etc/sudoers.d/agent \
 && mkdir -p /data/workspace /data/runner /opt/runner /agent-home \
 && chown -R agent:agent /data /agent-home

# Root-owned and read-only for the agent user (it can still sudo; this only
# avoids accidental edits). /opt/runner is created above: a directory created
# implicitly by COPY --chmod would get 0644 and not be traversable.
COPY --from=builder --chown=root:root --chmod=0644 /build/apps/runner/dist/runner.mjs /opt/runner/runner.mjs
# The runner's tools: git's credential helper and the pull request command
# (the runner puts `orch-pr` on the agent's PATH). They talk to the runner
# over a Unix socket; no credential is ever written to the image or the volume.
COPY --from=builder --chown=root:root --chmod=0644 /build/apps/runner/dist/tools.mjs /opt/runner/tools.mjs
COPY --from=builder --chown=root:root /build/apps/runner/dist/tool-chunks/ /opt/runner/tool-chunks/
# Keep the worker command on the default shell PATH, including in login shells.
RUN printf '#!/bin/sh\nexec node /opt/runner/tools.mjs orch-worker "$@"\n' > /usr/local/bin/orch-worker \
 && chmod 0755 /usr/local/bin/orch-worker
# How an agent drives the sandbox's browser: `orch-browser --help`.
COPY --from=builder --chown=root:root --chmod=0755 /build/apps/runner/dist/orch-browser.cjs /usr/local/bin/orch-browser
COPY --from=builder --chown=root:root --chmod=0755 /build/apps/runner/dist/orch-resources.cjs /usr/local/bin/orch-resources

# /data is where the provider mounts the sandbox volume. A fresh named volume
# copies this directory's content and ownership on first mount, so `agent`
# owns it. /agent-home is where it mounts an agent account's credential
# volume (docs/protocol.md, "Agent accounts"), owned by `agent` the same way. No VOLUME instruction: it would create unlabeled anonymous volumes
# whenever the image runs without the provider's mount.

# ORCH_BROWSER_NO_SANDBOX: with Docker's default seccomp profile and
# capabilities Chromium's own sandbox cannot start; the container is the
# boundary (ARCHITECTURE.md, "Security model").
ENV ORCH_DATA_DIR=/data \
    ORCH_BROWSER_EXECUTABLE=/usr/lib/chromium/chromium-headless-shell \
    ORCH_BROWSER_NO_SANDBOX=1 \
    NODE_ENV=production

USER agent
WORKDIR /data/workspace

ENTRYPOINT ["node", "/opt/runner/runner.mjs"]

# ---------------------------------------------------------------------------
# agents: the runtime plus the real agent CLIs, pinned to exact versions.
# Used for sessions that use a real driver
# (ORCH_SANDBOX_AGENTS_IMAGE). Built with `--target agents`.
#
# - @agentclientprotocol/claude-agent-acp: Claude Code over ACP. It bundles
#   the Claude Code binary through the Claude Agent SDK's platform package
#   (no install script, no separate `claude` install needed).
# - @openai/codex: the Codex CLI (`codex app-server`), native binary from its
#   platform package (no install script).
# - Gemini CLI and OpenCode: ACP over stdio. OpenCode ships a native binary.
# - Aider: the pinned Python package in a dedicated virtual environment.
# - `claude`: the same bundled Claude Code binary, unmodified, on the PATH for
#   the agent account sign-in (`claude auth login`, run by the runner's
#   sign-in mode under `script` from util-linux, part of the base image).
#
# Credentials are never baked in: the runner fetches CLAUDE_CODE_OAUTH_TOKEN
# from the server when it starts the agent and sets it in the agent process's
# environment only (never the container's); Codex logs in with a device code
# and keeps its credentials on the sandbox volume.
# ---------------------------------------------------------------------------
FROM runtime AS agents

USER root
COPY images/sandbox/package.json images/sandbox/package-lock.json /opt/agent-cli/
RUN npm ci --prefix /opt/agent-cli --ignore-scripts --no-fund --no-audit \
 && ln -s /opt/agent-cli/node_modules/.bin/gemini /usr/local/bin/gemini \
 && case "$(dpkg --print-architecture)" in \
      amd64) opencode_arch=x64-baseline ;; \
      arm64) opencode_arch=arm64 ;; \
    esac \
 && ln -s "/opt/agent-cli/node_modules/opencode-linux-${opencode_arch}/bin/opencode" /usr/local/bin/opencode \
 && test -x /usr/local/bin/gemini \
 && test -x /usr/local/bin/opencode \
 && ln -s /opt/agent-cli/node_modules/.bin/claude-agent-acp /usr/local/bin/claude-agent-acp \
 && ln -s /opt/agent-cli/node_modules/.bin/codex /usr/local/bin/codex \
 && arch="$(dpkg --print-architecture | sed 's/^amd64$/x64/')" \
 && ln -s "/opt/agent-cli/node_modules/@anthropic-ai/claude-agent-sdk-linux-${arch}/claude" /usr/local/bin/claude \
 && test -x /usr/local/bin/claude \
 && command -v script \
 && npm cache clean --force \
 && command -v claude-agent-acp \
 && test -x /usr/local/bin/codex

RUN --mount=type=bind,source=images/sandbox/debian-snapshot.sources,target=/etc/apt/sources.list.d/debian.sources \
    apt-get -o APT::Update::Error-Mode=any update \
 && apt-get install -y --no-install-recommends python3-venv=3.11.2-1+b1 \
 && rm -rf /var/lib/apt/lists/* \
 && python3 -m venv /opt/aider \
 && /opt/aider/bin/python -m pip install --disable-pip-version-check --no-cache-dir --only-binary=:all: aider-chat==0.86.2 \
 && ln -s /opt/aider/bin/aider /usr/local/bin/aider \
 && test -x /usr/local/bin/aider

# Unattended container: no auto-update, no non-essential traffic. The
# onboarding flag only matters to the interactive CLI; it is harmless here.
ENV DISABLE_AUTOUPDATER=1 \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
RUN printf '{"hasCompletedOnboarding": true}\n' > /home/agent/.claude.json \
 && chown agent:agent /home/agent/.claude.json

LABEL orch.role="sandbox-agents-image"
USER agent
