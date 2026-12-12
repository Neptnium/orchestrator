#!/usr/bin/env bash
# Real Claude Code check (uses your Claude subscription: 2 real turns).
#
# Starts an isolated stack (project "orch-real", port 18082) with the agents
# image and the token from ./.env.secrets, runs scripts/e2e/real-claude.mjs,
# checks that the token appears in no container log, and tears down.
#
#   scripts/real-claude-check.sh
#
# Requires ./.env.secrets with CLAUDE_CODE_OAUTH_TOKEN=... (see
# docs/real-agents.md). The token is never printed.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROJECT=orch-real
PORT=18082
SECRETS="$ROOT/.env.secrets"
COMPOSE_FILE="$ROOT/deploy/compose/docker-compose.yml"
ENV_FILE="$(mktemp -t orch-real-env.XXXXXX)"

if ! grep -q '^CLAUDE_CODE_OAUTH_TOKEN=.' "$SECRETS" 2>/dev/null; then
  echo "real-claude: $SECRETS with CLAUDE_CODE_OAUTH_TOKEN is required" >&2
  exit 2
fi

cat > "$ENV_FILE" <<EOF
ORCH_APP_SLUG=$PROJECT
ORCH_HTTP_PORT=$PORT
ORCH_ADMIN_EMAIL=admin@example.com
ORCH_ADMIN_PASSWORD=real-check-password
ORCH_POSTGRES_PASSWORD=real-check-postgres
ORCH_INSTANCE_ID=$PROJECT
ORCH_SANDBOX_NETWORK=$PROJECT-sandboxes
ORCH_SECRETS_FILE=$SECRETS
EOF

compose() {
  docker compose -p "$PROJECT" --env-file "$ENV_FILE" -f "$COMPOSE_FILE" --profile agents "$@"
}

remove_sandboxes() {
  local ids
  ids="$(docker ps -aq --filter "label=orch.managed=true" --filter "label=orch.instance=$PROJECT")"
  if [[ -n "$ids" ]]; then docker rm -f $ids >/dev/null; fi
  ids="$(docker volume ls -q --filter "label=orch.managed=true" --filter "label=orch.instance=$PROJECT")"
  if [[ -n "$ids" ]]; then docker volume rm -f $ids >/dev/null; fi
}

# Fails if the token's value appears in any log of this stack.
check_no_token_in_logs() {
  local token logs
  token="$(sed -n 's/^CLAUDE_CODE_OAUTH_TOKEN=//p' "$SECRETS" | head -1)"
  logs="$(compose logs --no-color 2>&1 || true)"
  if grep -qF -- "$token" <<<"$logs"; then
    echo "real-claude: FAILED: the token appears in the stack logs" >&2
    return 1
  fi
  echo "real-claude: the token appears in no stack log"
}

teardown() {
  local status=$?
  check_no_token_in_logs || status=1
  if [[ $status -ne 0 ]]; then
    compose logs --no-color --tail 40 server 2>&1 | grep -vF -- "$(sed -n 's/^CLAUDE_CODE_OAUTH_TOKEN=//p' "$SECRETS")" >&2 || true
  fi
  remove_sandboxes
  compose down -v --remove-orphans >/dev/null 2>&1 || true
  rm -f "$ENV_FILE"
  exit $status
}
trap teardown EXIT

remove_sandboxes
compose down -v --remove-orphans >/dev/null 2>&1 || true
compose up -d --build >/dev/null 2>&1
E2E_BASE_URL="http://127.0.0.1:$PORT" E2E_ADMIN_PASSWORD=real-check-password E2E_SECRETS_FILE="$SECRETS" \
  node "$ROOT/scripts/e2e/real-claude.mjs"
echo "real-claude: PASSED"
