#!/bin/sh
set -eu

if [ "${1:-}" != apply ]; then
  root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
  if [ "$#" -eq 0 ]; then
    echo 'Usage: scripts/restore.sh BACKUP_NAME [compose options]' >&2
    exit 2
  fi
  name=$1
  shift
  server=$(docker compose -f "$root/deploy/compose/docker-compose.yml" "$@" ps --status running -q server)
  if [ -n "$server" ]; then
    echo 'Restore requires a fresh stack with the server stopped' >&2
    exit 1
  fi
  exec docker compose -f "$root/deploy/compose/docker-compose.yml" "$@" run --rm -T restore apply "$name"
fi

blob_store=${ORCH_BLOB_STORE:-}
if [ -z "$blob_store" ]; then
  # Deduced like the server: S3 whenever a bucket is set.
  if [ -n "${ORCH_S3_BUCKET:-}" ]; then blob_store=s3; else blob_store=local; fi
fi
if [ "$blob_store" != local ]; then
  echo 'This restore requires the local Compose blob store' >&2
  exit 2
fi

name=${2:-}
case "$name" in
  backup-????????T??????Z-????????) ;;
  *) echo 'Expected a backup directory name from backup.sh' >&2; exit 2 ;;
esac
case "$name" in *[!A-Za-z0-9-]*) echo 'Invalid backup directory name' >&2; exit 2;; esac

cd "/backups/$name"
sha256sum -c SHA256SUMS
pg_restore --list postgres.dump >/dev/null
if [ -n "$(ls -A /blobs)" ]; then
  echo 'Restore requires a fresh, empty blob volume' >&2
  exit 1
fi
empty=$(psql -XAt -v ON_ERROR_STOP=1 -c "
  select not exists (
    select from pg_namespace where nspname not in ('public', 'information_schema')
      and nspname !~ '^pg_'
  ) and not exists (
    select from pg_class where relnamespace = 'public'::regnamespace
  )")
if [ "$empty" != t ]; then
  echo 'Restore requires a fresh, empty database' >&2
  exit 1
fi

# The blob volume was empty. Roll back extraction on normal failures, including
# a failed single-transaction database restore.
trap 'find /blobs -mindepth 1 -maxdepth 1 -exec rm -rf {} +' EXIT
trap 'exit 1' HUP INT TERM
tar -xzf blobs.tar.gz -C /blobs
pg_restore --exit-on-error --single-transaction --no-owner --no-acl --dbname="$PGDATABASE" postgres.dump
trap - EXIT
echo "Restored $name"
