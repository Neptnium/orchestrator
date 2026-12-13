#!/usr/bin/env bash
# Keep generated values out of the trace, even with bash -x.
set +x
set -euo pipefail

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
compose_dir="$root/deploy/compose"
env_file="$compose_dir/.env"

case $# in
  0) ;;
  2) [[ $1 == --version && -n $2 ]] || fail 'Usage: install.sh [--version X.Y.Z]'
     export ORCH_VERSION="$2" ;;
  *) fail 'Usage: install.sh [--version X.Y.Z]' ;;
esac
# A release bundle ships its version. Existing Compose settings can select a
# different release, and an explicit --version takes precedence over both.
if [[ ! -f $env_file && ! ${ORCH_VERSION+x} && -f $root/VERSION ]]; then
  read -r ORCH_VERSION < "$root/VERSION"
  export ORCH_VERSION
fi
semver='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
[[ -z ${ORCH_VERSION:-} || $ORCH_VERSION =~ $semver ]] || fail 'Use a release version in X.Y.Z format.'

for executable in docker openssl; do
  command -v "$executable" >/dev/null || fail "Install $executable before running this script."
done
compose_version=$(docker compose version --short) || fail 'Install the Docker Compose plugin.'
if [[ ! $compose_version =~ ^v?([0-9]+)\.([0-9]+) ]] ||
  (( BASH_REMATCH[1] < 2 || (BASH_REMATCH[1] == 2 && BASH_REMATCH[2] < 24) )); then
  fail 'Docker Compose 2.24 or newer is required.'
fi
docker_os=$(docker info --format '{{.OperatingSystem}}') || fail 'Start Docker and check that your user can access it.'

compose() {
  docker compose --project-directory "$compose_dir" --env-file "$env_file" \
    -f "$compose_dir/docker-compose.yml" "$@"
}

umask 077
temp_file=''
trap 'if [[ -n $temp_file ]]; then rm -f -- "$temp_file"; fi' EXIT

create_settings() {
  local destination=$1 name=$2 encoding=$3 value
  shift 3
  [[ ! -f $destination ]] || return 0
  [[ ! -e $destination && ! -L $destination ]] || fail "Expected a file at $destination."
  temp_file=$(mktemp "$destination.tmp.XXXXXXXX")
  value=$(openssl rand "$encoding" 32)
  printf '%s=%s\n' "$name" "$value" "$@" > "$temp_file"
  # Publish the complete file without replacing a file another invocation created.
  if ! ln "$temp_file" "$destination"; then
    [[ -f $destination ]] || fail "Could not create $destination."
  fi
  rm -f -- "$temp_file"
  temp_file=''
}

if [[ ! -f $env_file ]]; then
  [[ ! -e $env_file && ! -L $env_file ]] || fail "Expected a file at $env_file."
  docker_gid=${ORCH_DOCKER_GID:-}
  if [[ -z $docker_gid ]]; then
    docker_gid=0
    if [[ $(uname -s) == Linux && $docker_os != 'Docker Desktop' ]]; then
      docker_gid=$(stat -Lc '%g' /var/run/docker.sock) ||
        fail 'Could not determine the Docker socket group. Set ORCH_DOCKER_GID to the numeric group ID of the mounted socket.'
    fi
  fi
  [[ $docker_gid =~ ^[0-9]+$ ]] || fail 'ORCH_DOCKER_GID must be a numeric group ID.'
  secrets_file=${ORCH_SECRETS_FILE:-../../.env.secrets}
  if [[ $secrets_file != /* ]]; then
    secrets_file="$compose_dir/$secrets_file"
  fi
  create_settings "$secrets_file" ORCH_ENVIRONMENT_KEY -base64
  env_settings=(ORCH_DOCKER_GID "$docker_gid")
  if [[ -n ${ORCH_VERSION:-} ]]; then
    env_settings+=(ORCH_VERSION "$ORCH_VERSION")
  fi
  create_settings "$env_file" ORCH_POSTGRES_PASSWORD -hex "${env_settings[@]}"
fi

images=$(compose config --images server)
if server_image=$(grep -m1 '^ghcr\.io/neptnium/orchestrator-server:' <<< "$images"); then
  [[ ${server_image##*:} =~ $semver ]] || fail 'Use a release version in X.Y.Z format.'
  compose up --no-build --pull missing --wait --wait-timeout 180
else
  docker buildx version >/dev/null || fail 'Install the Docker Buildx plugin.'
  compose up --build --wait --wait-timeout 180
fi
url=$(compose exec -T server printenv ORCH_PUBLIC_ORIGIN)
if [[ -z $url ]]; then
  binding=$(compose port server 3000)
  port=${binding##*:}
  [[ $port =~ ^[0-9]+$ ]] || fail 'Could not determine the published HTTP port.'
  url="http://localhost:$port"
fi
printf '\nOpen %s\n' "$url"
printf '%s\n' 'On first run, find the setup token in the server logs. See docs/install.md.'
