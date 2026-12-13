#!/usr/bin/env bash
# Keep generated values out of the trace, even with bash -x.
set +x
set -euo pipefail

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

for executable in docker openssl; do
  command -v "$executable" >/dev/null || fail "Install $executable before running this script."
done
compose_version=$(docker compose version --short) || fail 'Install the Docker Compose plugin.'
if [[ ! $compose_version =~ ^v?([0-9]+)\.([0-9]+) ]] ||
  (( BASH_REMATCH[1] < 2 || (BASH_REMATCH[1] == 2 && BASH_REMATCH[2] < 24) )); then
  fail 'Docker Compose 2.24 or newer is required.'
fi
docker buildx version >/dev/null || fail 'Install the Docker Buildx plugin.'
docker info --format '{{.ServerVersion}}' >/dev/null || fail 'Start Docker and check that your user can access it.'

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
compose_dir="$root/deploy/compose"
env_file="$compose_dir/.env"

compose() {
  docker compose --project-directory "$compose_dir" --env-file "$env_file" \
    -f "$compose_dir/docker-compose.yml" "$@"
}

umask 077
temp_file=''
trap 'if [[ -n $temp_file ]]; then rm -f -- "$temp_file"; fi' EXIT

create_setting() {
  local destination=$1 name=$2 encoding=$3 value
  [[ ! -f $destination ]] || return 0
  [[ ! -e $destination && ! -L $destination ]] || fail "Expected a file at $destination."
  temp_file=$(mktemp "$destination.tmp.XXXXXXXX")
  value=$(openssl rand "$encoding" 32)
  printf '%s=%s\n' "$name" "$value" > "$temp_file"
  # Publish the complete file without replacing a file another invocation created.
  if ! ln "$temp_file" "$destination"; then
    [[ -f $destination ]] || fail "Could not create $destination."
  fi
  rm -f -- "$temp_file"
  temp_file=''
}

if [[ ! -f $env_file ]]; then
  [[ ! -e $env_file && ! -L $env_file ]] || fail "Expected a file at $env_file."
  secrets_file=${ORCH_SECRETS_FILE:-../../.env.secrets}
  if [[ $secrets_file != /* ]]; then
    secrets_file="$compose_dir/$secrets_file"
  fi
  create_setting "$secrets_file" ORCH_ENVIRONMENT_KEY -base64
  create_setting "$env_file" ORCH_POSTGRES_PASSWORD -hex
fi

compose up --build --wait --wait-timeout 180
url=$(compose exec -T server printenv ORCH_PUBLIC_ORIGIN)
if [[ -z $url ]]; then
  binding=$(compose port server 3000)
  port=${binding##*:}
  [[ $port =~ ^[0-9]+$ ]] || fail 'Could not determine the published HTTP port.'
  url="http://localhost:$port"
fi
printf '\nOpen %s\n' "$url"
printf '%s\n' 'On first run, find the setup token in the server logs. See docs/install.md.'
