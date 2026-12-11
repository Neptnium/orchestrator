#!/usr/bin/env bash
# End-to-end test of the compose deployment. Run under the Docker host's e2e
# lock: lockf -k /tmp/orch-e2e.lock scripts/e2e.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROJECT_PREFIX="${E2E_PROJECT:-orch-e2e}"
if [[ ! "$PROJECT_PREFIX" =~ ^orch-e2e([-_][a-z0-9]+)*$ ]]; then
  echo 'e2e: E2E_PROJECT must use the orch-e2e prefix and Compose project syntax' >&2
  exit 1
fi
PROJECT="$PROJECT_PREFIX-$(node -e 'process.stdout.write(require("node:crypto").randomBytes(8).toString("hex"))')"
PORT="${E2E_PORT:-18080}"
COMPOSE_FILE="$ROOT/deploy/compose/docker-compose.yml"

# Compose gives shell variables precedence over --env-file. Remove any
# deployment settings inherited from the shell before supplying test settings.
# The Docker socket's group is a host setting shared by deployments and tests.
while IFS= read -r name; do
  [[ "$name" == ORCH_DOCKER_GID ]] || unset "$name"
done < <(compgen -e ORCH_; compgen -e COMPOSE_)
export ORCH_APP_SLUG="$PROJECT"
export ORCH_SANDBOX_IMAGE_PREFIX="$PROJECT"
export ORCH_HTTP_PORT="$PORT"
export ORCH_ADMIN_EMAIL=admin@example.com
export ORCH_ADMIN_PASSWORD=e2e-password-123
export ORCH_POSTGRES_PASSWORD=e2e-postgres
export ORCH_SANDBOX_MEMORY_MB=1024
export ORCH_FAKE_SPEED="${E2E_FAKE_SPEED:-1}"
export ORCH_SECRETS_FILE=/dev/null

compose() {
  docker compose -p "$PROJECT" --env-file /dev/null -f "$COMPOSE_FILE" "$@"
}

check_resources() {
  node "$ROOT/scripts/e2e/check-resources.mjs" "$1" "$PROJECT"
}

deployment_sandbox_id() {
  docker image ls --no-trunc --filter reference=orch-sandbox:local --format '{{.ID}}'
}

teardown() {
  local status=$?
  local after
  if [[ $status -ne 0 ]]; then
    echo "e2e: FAILED (exit $status). Server logs (last 80 lines):" >&2
    compose logs --no-color --tail 80 server >&2 || true
  fi
  check_resources remove || status=1
  check_resources empty || status=1
  if ! after="$(deployment_sandbox_id)" || [[ "$after" != "$DEPLOYMENT_SANDBOX_ID" ]]; then
    echo 'e2e: deployment image orch-sandbox:local changed or could not be checked' >&2
    status=1
  elif [[ -n "$after" ]]; then
    echo "e2e: deployment image orch-sandbox:local preserved ($after)"
  fi
  if [[ $status -eq 0 ]]; then echo "e2e: PASSED (cleaned up $PROJECT)"; fi
  exit "$status"
}

dependencies="$(compose --profile agents config --format json | node "$ROOT/scripts/e2e/check-compose.mjs" "$PROJECT")"
while IFS= read -r image; do
  if [[ -n "$image" ]] && ! docker image inspect "$image" >/dev/null 2>&1; then
    echo "e2e: required local dependency image is missing ($image)" >&2
    exit 1
  fi
done <<< "$dependencies"
check_resources empty
DEPLOYMENT_SANDBOX_ID="$(deployment_sandbox_id)"

trap teardown EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

echo "e2e: building and starting the stack (project $PROJECT, port $PORT)"
compose build server sandbox-image
compose up -d --no-build --pull never
check_resources audit

echo "e2e: checking that the default sandbox image has no agent CLI"
"$ROOT/scripts/check-sandbox-image.sh" "$PROJECT-sandbox:local" "$PROJECT"

echo "e2e: running scenario"
E2E_BASE_URL="http://127.0.0.1:$PORT" \
E2E_PROJECT="$PROJECT" \
E2E_COMPOSE_FILE="$COMPOSE_FILE" \
  node "$ROOT/scripts/e2e/scenario.mjs"
