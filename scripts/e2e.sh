#!/usr/bin/env bash
# End-to-end test of the compose deployment.
#
# Brings up an isolated stack (compose project "orch-e2e", port 18080, its own
# sandbox network and instance id) from a clean state, runs goal steps 1 to 8
# through the API (plus a crash check), and tears everything down.
# Exits non-zero on any failure.
#
#   scripts/e2e.sh            # full run
#   E2E_KEEP=1 scripts/e2e.sh # leave the stack running afterwards
#
# Requirements: Docker with Compose v2, Node 24.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROJECT="${E2E_PROJECT:-orch-e2e}"
PORT="${E2E_PORT:-18080}"
COMPOSE_FILE="$ROOT/deploy/compose/docker-compose.yml"
ENV_FILE="$(mktemp -t orch-e2e-env.XXXXXX)"

cat > "$ENV_FILE" <<EOF
ORCH_APP_SLUG=$PROJECT
ORCH_HTTP_PORT=$PORT
ORCH_ADMIN_EMAIL=admin@example.com
ORCH_ADMIN_PASSWORD=e2e-password-123
ORCH_POSTGRES_PASSWORD=e2e-postgres
ORCH_INSTANCE_ID=$PROJECT
ORCH_SANDBOX_NETWORK=$PROJECT-sandboxes
ORCH_SANDBOX_IMAGE=orch-sandbox:local
ORCH_SANDBOX_MEMORY_MB=1024
ORCH_FAKE_SPEED=${E2E_FAKE_SPEED:-1}
ORCH_LOG_LEVEL=info
# The e2e stack never receives agent credentials.
ORCH_SECRETS_FILE=/dev/null
EOF

compose() {
  docker compose -p "$PROJECT" --env-file "$ENV_FILE" -f "$COMPOSE_FILE" "$@"
}

remove_sandboxes() {
  # Only this stack's sandboxes, selected by their instance label.
  local ids
  ids="$(docker ps -aq --filter "label=orch.managed=true" --filter "label=orch.instance=$PROJECT")"
  if [[ -n "$ids" ]]; then docker rm -f $ids >/dev/null; fi
  ids="$(docker volume ls -q --filter "label=orch.managed=true" --filter "label=orch.instance=$PROJECT")"
  if [[ -n "$ids" ]]; then docker volume rm -f $ids >/dev/null; fi
}

teardown() {
  local status=$?
  if [[ $status -ne 0 ]]; then
    echo "e2e: FAILED (exit $status). Server logs (last 80 lines):" >&2
    compose logs --no-color --tail 80 server >&2 || true
  fi
  if [[ "${E2E_KEEP:-0}" != "1" ]]; then
    remove_sandboxes
    compose down -v --remove-orphans >/dev/null 2>&1 || true
  fi
  rm -f "$ENV_FILE"
  exit $status
}
trap teardown EXIT

echo "e2e: clean state"
remove_sandboxes
compose down -v --remove-orphans >/dev/null 2>&1 || true

echo "e2e: building and starting the stack (project $PROJECT, port $PORT)"
compose up -d --build

echo "e2e: checking that the default sandbox image has no agent CLI"
"$ROOT/scripts/check-sandbox-image.sh" orch-sandbox:local

echo "e2e: running scenario"
E2E_BASE_URL="http://127.0.0.1:$PORT" \
E2E_PROJECT="$PROJECT" \
E2E_ENV_FILE="$ENV_FILE" \
E2E_COMPOSE_FILE="$COMPOSE_FILE" \
  node "$ROOT/scripts/e2e/scenario.mjs"

echo "e2e: PASSED"
