#!/bin/sh
set -eu

snapshot() (
  umask 077
  # The dump is taken while the parent psql connection prevents blob deletion.
  pg_dump --format=custom --no-owner --no-acl --file="$ORCH_BACKUP_STAGE/postgres.dump"
  tar --exclude='./.staging' -czf "$ORCH_BACKUP_STAGE/blobs.tar.gz" -C /blobs .
  cd "$ORCH_BACKUP_STAGE"
  sha256sum postgres.dump blobs.tar.gz > SHA256SUMS
)

backup() (
  blob_store=${ORCH_BLOB_STORE:-}
  if [ -z "$blob_store" ]; then
    # Chosen like the server (docs/upgrade.md, "Blob store and event bus"):
    # with a bucket, S3 once it holds objects, else the local store while it
    # holds blobs, else S3 (a fresh installation).
    blob_store=local
    if [ -n "${ORCH_S3_BUCKET:-}" ]; then
      used=$(psql -XAtq -c 'select exists (select 1 from blob_objects)' 2>/dev/null || echo f)
      local_blob=$(find /blobs -type f -not -path '/blobs/.staging/*' 2>/dev/null | head -n 1)
      if [ "$used" = t ] || [ -z "$local_blob" ]; then blob_store=s3; fi
    fi
  fi
  if [ "$blob_store" != local ]; then
    echo 'This backup requires the local Compose blob store' >&2
    exit 2
  fi
  retention=${ORCH_BACKUP_RETENTION_DAYS:-14}
  case "$retention" in ''|*[!0-9]*) echo 'Invalid backup retention in days' >&2; exit 2;; esac
  umask 077
  stage=$(mktemp -d "/backups/.pending-XXXXXXXX")
  trap 'rm -rf "$stage"' EXIT
  trap 'exit 1' HUP INT TERM
  export ORCH_BACKUP_STAGE="$stage"
  # Blob deletion takes a row lock before touching disk. EXCLUSIVE blocks
  # those locks and new intents, while pg_dump can still use ACCESS SHARE.
  # Regular database reads continue. Finished blob keys are immutable.
  psql -X -v ON_ERROR_STOP=1 -q <<'SQL'
BEGIN;
SET LOCAL lock_timeout = '30s';
LOCK TABLE public.blob_deletions IN EXCLUSIVE MODE;
\! sh /ops/backup.sh snapshot
\if :SHELL_ERROR
  \quit
\endif
COMMIT;
SQL
  # psql's \quit is successful, so require a completed snapshot separately.
  (cd "$stage" && sha256sum -c SHA256SUMS)
  name="backup-$(date -u +%Y%m%dT%H%M%SZ)-${stage##*-}"
  mv "$stage" "/backups/$name"
  echo "Saved $name"
  # Keep at least the new snapshot, even with retention set to zero.
  find /backups -mindepth 1 -maxdepth 1 -type d \
    -name 'backup-????????T??????Z-????????' ! -name "$name" \
    -mtime "+$retention" -exec rm -rf {} +
)

case "${1:-}" in
  snapshot) snapshot ;;
  run) backup ;;
  schedule)
    interval=${ORCH_BACKUP_INTERVAL_SECONDS:-86400}
    case "$interval" in ''|*[!0-9]*) echo 'Invalid backup interval in seconds' >&2; exit 2;; esac
    [ "$interval" -gt 0 ] || exit 2
    trap 'exit 0' HUP INT TERM
    while :; do
      sh /ops/backup.sh run || echo 'Backup failed; will retry on the next interval' >&2
      sleep "$interval" &
      wait "$!"
    done
    ;;
  *)
    root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
    exec docker compose -f "$root/deploy/compose/docker-compose.yml" "$@" run --rm -T backup run
    ;;
esac
