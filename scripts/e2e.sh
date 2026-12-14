#!/usr/bin/env bash
# End-to-end test of the compose deployment. Run under the Docker host's e2e
# lock: lockf -k /tmp/orch-e2e.lock scripts/e2e.sh
set -euo pipefail

RUN_UI=false
RECOVERY_ONLY=false
if [[ "${1:-}" == --ui && $# -eq 1 ]]; then
  RUN_UI=true
elif [[ "${1:-}" == --recovery && $# -eq 1 ]]; then
  RECOVERY_ONLY=true
elif [[ $# -ne 0 ]]; then
  echo 'Usage: scripts/e2e.sh [--ui|--recovery]' >&2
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
RESTORE_PROJECT="orch-e2e-restore-${PROJECT##*-}"
BACKUP_TEMP=''

# Compose gives shell variables precedence over --env-file. Remove any
# deployment settings inherited from the shell before supplying test settings.
# The Docker socket's group is a host setting shared by deployments and tests.
while IFS= read -r name; do
  case "$name" in
    ORCH_DOCKER_GID|ORCH_DOCKER_SOCKET_SOURCE|ORCH_DOCKER_SOCKET_USER|ORCH_DOCKER_SOCKET_USERNS_MODE) ;;
    *) unset "$name" ;;
  esac
done < <(compgen -e ORCH_; compgen -e COMPOSE_)
export ORCH_APP_SLUG="$PROJECT"
export ORCH_SANDBOX_IMAGE_PREFIX="$PROJECT"
export ORCH_HTTP_PORT="$PORT"
export ORCH_PREVIEW_PORT="${E2E_PREVIEW_PORT:-18083}"
export ORCH_ADMIN_EMAIL=admin@example.com
export ORCH_ADMIN_PASSWORD=e2e-password-123
export ORCH_POSTGRES_PASSWORD=e2e-postgres
export ORCH_SANDBOX_MEMORY_MB=1024
export ORCH_SANDBOX_PROFILE="${E2E_SANDBOX_PROFILE:-standard}"
export ORCH_FAKE_AGENT_ENABLED=true
export ORCH_FAKE_SPEED="${E2E_FAKE_SPEED:-1}"
export ORCH_RUNNER_TLS_MODE=required
export ORCH_SECRETS_FILE=/dev/null
# The agents image is the default image, which has no agent CLI: a
# claude-code session can fetch its credential but never runs an agent.
export ORCH_SANDBOX_AGENTS_IMAGE="$PROJECT-sandbox:local"
E2E_SECRETS_DIR=''
UI_DIAGNOSTICS=''
E2E_AGENT_HOST="${E2E_AGENT_HOST:-0}"

compose() {
  docker compose -p "$PROJECT" --env-file /dev/null -f "$COMPOSE_FILE" "$@"
}

# The default file and the restricted egress overlay: checked and built
# together; the stack starts in open mode and the scenario adds the overlay.
compose_all() {
  docker compose -p "$PROJECT" --env-file /dev/null -f "$COMPOSE_FILE" -f "$RESTRICTED_FILE" "$@"
}

check_resources() {
  node "$ROOT/scripts/e2e/check-resources.mjs" "$1" "${2:-$PROJECT}"
}

teardown() {
  local status=$?
  if [[ $status -ne 0 ]]; then
    echo "e2e: FAILED (exit $status). Server logs (last 80 lines):" >&2
    compose logs --no-color --tail 80 server >&2 || true
  fi
  if [[ -n "$BACKUP_TEMP" ]]; then
    check_resources remove "$RESTORE_PROJECT" || status=1
    check_resources empty "$RESTORE_PROJECT" || status=1
    rm -rf "$BACKUP_TEMP"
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

dependencies="$(compose_all --profile agents --profile backup --profile restore --profile agent-host config --format json | node "$ROOT/scripts/e2e/check-compose.mjs" "$PROJECT")"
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
if [[ "$E2E_AGENT_HOST" == 1 ]]; then
  export ORCH_AGENT_HOST_TOKEN="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
  export ORCH_AGENT_HOST_CA_FILE="$E2E_SECRETS_DIR/host-ca.pem"
  : > "$ORCH_AGENT_HOST_CA_FILE"
fi

echo "e2e: building and starting the stack (project $PROJECT, port $PORT)"
if "$RECOVERY_ONLY"; then
  compose build server sandbox-image
elif [[ "$E2E_AGENT_HOST" == 1 ]]; then
  compose_all --profile agent-host build server sandbox-image egress-proxy agent-host
else
  compose_all build server sandbox-image egress-proxy
fi
compose up -d --no-build --pull never
check_resources audit

echo "e2e: checking that the default sandbox image has no agent CLI"
"$ROOT/scripts/check-sandbox-image.sh" "$PROJECT-sandbox:local" "$PROJECT"

if ! "$RECOVERY_ONLY"; then
  echo "e2e: running scenario"
  E2E_BASE_URL="http://127.0.0.1:$PORT" \
  E2E_PROJECT="$PROJECT" \
  E2E_COMPOSE_FILE="$COMPOSE_FILE" \
  E2E_RESTRICTED_FILE="$RESTRICTED_FILE" E2E_AGENT_HOST="$E2E_AGENT_HOST" \
    node "$ROOT/scripts/e2e/scenario.mjs"
fi

echo 'e2e: recovering a lost buffer and restoring into a fresh stack'
check_resources empty "$RESTORE_PROJECT"
BACKUP_TEMP="$(mktemp -d "${TMPDIR:-/tmp}/orch-e2e-backup.XXXXXXXX")"
mkdir "$BACKUP_TEMP/archives"
export ORCH_BACKUP_DIR="$BACKUP_TEMP/archives"
export ORCH_BACKUP_RETENTION_DAYS=2
export E2E_BASE_URL="http://127.0.0.1:$PORT"
export E2E_PROJECT="$PROJECT" E2E_COMPOSE_FILE="$COMPOSE_FILE"
node "$ROOT/scripts/e2e/recovery.mjs" source > "$BACKUP_TEMP/fixture.json"
"$ROOT/scripts/backup.sh" -p "$PROJECT" --env-file /dev/null

# The scheduled container runs once on startup and prunes an expired archive.
expired="$ORCH_BACKUP_DIR/backup-20000101T000000Z-expired0"
mkdir "$expired"
touch -t 200001010000 "$expired"
compose --profile backup up -d --no-build --pull never backup
for ((attempt=0; attempt<60; attempt++)); do
  [[ ! -e "$expired" ]] && break
  sleep 1
done
[[ ! -e "$expired" ]] || { echo 'Scheduled backup did not prune the expired archive' >&2; exit 1; }
compose stop backup
archives=("$ORCH_BACKUP_DIR"/backup-*)
[[ ${#archives[@]} -eq 2 ]] || { echo 'Expected manual and scheduled backups' >&2; exit 1; }
backup=${archives[1]##*/}

cat > "$BACKUP_TEMP/restore.compose.yml" <<YAML
services:
  server:
    image: $PROJECT-server:local
    # The recovery fixture only calls the app listener. The primary stack
    # keeps the published preview port while this stack runs alongside it.
    ports: !override
      - '127.0.0.1:0:3000'
YAML
restore_compose() {
  ORCH_APP_SLUG="$RESTORE_PROJECT" ORCH_SANDBOX_IMAGE="$PROJECT-sandbox:local" \
    docker compose -p "$RESTORE_PROJECT" --env-file /dev/null \
    -f "$COMPOSE_FILE" -f "$BACKUP_TEMP/restore.compose.yml" "$@"
}
ORCH_APP_SLUG="$RESTORE_PROJECT" ORCH_SANDBOX_IMAGE="$PROJECT-sandbox:local" \
  "$ROOT/scripts/restore.sh" "$backup" \
  -p "$RESTORE_PROJECT" --env-file /dev/null -f "$BACKUP_TEMP/restore.compose.yml"
restore_compose up -d --no-build --pull never
check_resources audit "$RESTORE_PROJECT"
E2E_BASE_URL="http://$(restore_compose port server 3000)" \
  node "$ROOT/scripts/e2e/recovery.mjs" restored < "$BACKUP_TEMP/fixture.json"

if "$RUN_UI"; then
  UI_DIAGNOSTICS="$(mktemp -d "${TMPDIR:-/tmp}/orch-e2e-ui.XXXXXXXX")"
  E2E_BASE_URL="http://127.0.0.1:$PORT" E2E_UI_DIAGNOSTICS="$UI_DIAGNOSTICS" \
    node "$ROOT/scripts/e2e/ui.mjs"
fi
