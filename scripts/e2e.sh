#!/usr/bin/env bash
# End-to-end test of the compose deployment. Run under the Docker host's e2e
# lock: lockf -k /tmp/orch-e2e.lock scripts/e2e.sh
set -euo pipefail

RUN_UI=false
if [[ "${1:-}" == --ui && $# -eq 1 ]]; then
  RUN_UI=true
elif [[ $# -ne 0 ]]; then
  echo 'Usage: scripts/e2e.sh [--ui]' >&2
  exit 2
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROJECT_PREFIX="${E2E_PROJECT:-orch-e2e}"
if [[ ! "$PROJECT_PREFIX" =~ ^orch-e2e([-_][a-z0-9]+)*$ ]]; then
  echo 'e2e: E2E_PROJECT must use the orch-e2e prefix and Compose project syntax' >&2
  exit 1
fi
PROJECT="$PROJECT_PREFIX-$(node -e 'process.stdout.write(require("node:crypto").randomBytes(8).toString("hex"))')"
PORT="${E2E_PORT:-18080}"
COMPOSE_FILE="$ROOT/deploy/compose/docker-compose.yml"
RESTRICTED_FILE="$ROOT/deploy/compose/restricted.yml"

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
export ORCH_RUNNER_TLS_MODE=required
export ORCH_SECRETS_FILE=/dev/null
# The agents image is the default image, which has no agent CLI: a
# claude-code session can fetch its credential but never runs an agent.
export ORCH_SANDBOX_AGENTS_IMAGE="$PROJECT-sandbox:local"
E2E_SECRETS_DIR=''
UI_DIAGNOSTICS=''

compose() {
  docker compose -p "$PROJECT" --env-file /dev/null -f "$COMPOSE_FILE" "$@"
}

# The default file and the restricted egress overlay: checked and built
# together; the stack starts in open mode and the scenario adds the overlay.
compose_all() {
  docker compose -p "$PROJECT" --env-file /dev/null -f "$COMPOSE_FILE" -f "$RESTRICTED_FILE" "$@"
}

check_resources() {
  node "$ROOT/scripts/e2e/check-resources.mjs" "$1" "$PROJECT"
}

teardown() {
  local status=$?
  if [[ $status -ne 0 ]]; then
    echo "e2e: FAILED (exit $status). Server logs (last 80 lines):" >&2
    compose logs --no-color --tail 80 server >&2 || true
  fi
  check_resources remove || status=1
  check_resources empty || status=1
  if [[ -n "$E2E_SECRETS_DIR" ]]; then rm -rf "$E2E_SECRETS_DIR"; fi
  if [[ -n "$UI_DIAGNOSTICS" ]]; then
    if [[ $status -eq 0 ]]; then
      rmdir "$UI_DIAGNOSTICS" || status=1
    else
      echo "e2e: browser diagnostics in $UI_DIAGNOSTICS" >&2
    fi
  fi
  if [[ $status -eq 0 ]]; then echo "e2e: PASSED (cleaned up $PROJECT)"; fi
  exit "$status"
}

dependencies="$(compose_all --profile agents config --format json | node "$ROOT/scripts/e2e/check-compose.mjs" "$PROJECT")"
while IFS= read -r image; do
  if [[ -n "$image" ]] && ! docker image inspect "$image" >/dev/null 2>&1; then
    echo "e2e: required local dependency image is missing ($image)" >&2
    exit 1
  fi
done <<< "$dependencies"
check_resources empty

trap teardown EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# A dummy agent credential, generated for this run (never a real one): the
# scenario checks that it reaches the runner and nothing it must not.
E2E_SECRETS_DIR="$(mktemp -d "${TMPDIR:-/tmp}/orch-e2e-secrets.XXXXXXXX")"
export E2E_AGENT_CREDENTIAL="e2e-dummy-agent-credential-$(node -e 'process.stdout.write(require("node:crypto").randomBytes(16).toString("hex"))')"
printf 'CLAUDE_CODE_OAUTH_TOKEN=%s\n' "$E2E_AGENT_CREDENTIAL" > "$E2E_SECRETS_DIR/agent.env"
node -e 'console.log("ORCH_ENVIRONMENT_KEY=" + require("node:crypto").randomBytes(32).toString("base64"))' \
  >> "$E2E_SECRETS_DIR/agent.env"
export ORCH_SECRETS_FILE="$E2E_SECRETS_DIR/agent.env"

echo "e2e: building and starting the stack (project $PROJECT, port $PORT)"
compose_all build server sandbox-image egress-proxy
compose up -d --no-build --pull never
check_resources audit

echo "e2e: checking that the default sandbox image has no agent CLI"
"$ROOT/scripts/check-sandbox-image.sh" "$PROJECT-sandbox:local" "$PROJECT"

echo "e2e: running scenario"
E2E_BASE_URL="http://127.0.0.1:$PORT" \
E2E_PROJECT="$PROJECT" \
E2E_COMPOSE_FILE="$COMPOSE_FILE" \
E2E_RESTRICTED_FILE="$RESTRICTED_FILE" \
  node "$ROOT/scripts/e2e/scenario.mjs"

if "$RUN_UI"; then
  UI_DIAGNOSTICS="$(mktemp -d "${TMPDIR:-/tmp}/orch-e2e-ui.XXXXXXXX")"
  E2E_BASE_URL="http://127.0.0.1:$PORT" E2E_UI_DIAGNOSTICS="$UI_DIAGNOSTICS" \
    node "$ROOT/scripts/e2e/ui.mjs"
fi
