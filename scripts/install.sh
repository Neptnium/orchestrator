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

while (( $# )); do
  [[ -n ${2:-} ]] || fail 'Usage: install.sh [--version X.Y.Z] [--sandbox-profile standard|hardened]'
  case $1 in
    --version) export ORCH_VERSION="$2" ;;
    --sandbox-profile) export ORCH_SANDBOX_PROFILE="$2" ;;
    *) fail 'Usage: install.sh [--version X.Y.Z] [--sandbox-profile standard|hardened]' ;;
  esac
  shift 2
done
case ${ORCH_SANDBOX_PROFILE:-standard} in
  standard|hardened) ;;
  *) fail 'Use standard or hardened for ORCH_SANDBOX_PROFILE.' ;;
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
docker_status=$(docker info --format '{{.OperatingSystem}}|{{json .SecurityOptions}}|{{.CgroupVersion}}|{{.CgroupDriver}}|{{.CPUCfsQuota}} {{.MemoryLimit}} {{.SwapLimit}} {{.PidsLimit}}') ||
  fail 'Start Docker and check that your user can access it.'
IFS='|' read -r docker_os docker_security docker_cgroup_version docker_cgroup_driver docker_limits <<< "$docker_status"
if [[ $docker_security == *'"name=rootless"'* ]]; then
  [[ $docker_cgroup_version == 2 && $docker_cgroup_driver == systemd ]] ||
    fail 'Rootless Docker needs cgroup v2 with the systemd driver. See docs/docker.md.'
fi
[[ $docker_limits == 'true true true true' ]] ||
  fail 'Docker must enforce CPU, memory, swap and PID limits. For rootless Docker, delegate cpu, memory and pids. See docs/docker.md.'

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
  docker_socket=${ORCH_DOCKER_SOCKET_SOURCE:-/var/run/docker.sock}
  docker_socket_user=${ORCH_DOCKER_SOCKET_USER:-}
  docker_socket_userns_mode=${ORCH_DOCKER_SOCKET_USERNS_MODE:-}
  if [[ $(uname -s) == Linux && $docker_os != 'Docker Desktop' ]]; then
    if [[ -z ${ORCH_DOCKER_SOCKET_SOURCE:-} ]]; then
      docker_endpoint=${DOCKER_HOST:-}
      if [[ -n ${DOCKER_CONTEXT:-} || -z $docker_endpoint ]]; then
        docker_endpoint=$(docker context inspect --format '{{(index .Endpoints "docker").Host}}') ||
          fail 'Could not determine the Docker socket. Set ORCH_DOCKER_SOCKET_SOURCE to its path.'
      fi
      [[ $docker_endpoint == unix:///* ]] ||
        fail 'The installer requires a local Docker Unix socket. See docs/docker.md.'
      docker_socket=${docker_endpoint#unix://}
    fi
    [[ -S $docker_socket ]] || fail "No Docker Unix socket at $docker_socket."
  fi
  if [[ $docker_security == *'"name=rootless"'* ]]; then
    docker_socket_user=${docker_socket_user:-0:0}
  elif [[ $docker_security == *'"name=userns"'* ]]; then
    docker_socket_userns_mode=${docker_socket_userns_mode:-host}
  fi
  docker_gid=${ORCH_DOCKER_GID:-0}
  if [[ -z ${ORCH_DOCKER_GID:-} && $(uname -s) == Linux && $docker_os != 'Docker Desktop' ]]; then
    docker_gid=$(stat -Lc '%g' "$docker_socket") ||
      fail 'Could not determine the Docker socket group. Set ORCH_DOCKER_GID to its numeric group ID.'
  fi
  [[ $docker_gid =~ ^[0-9]+$ ]] || fail 'ORCH_DOCKER_GID must be a numeric group ID.'
  secrets_file=${ORCH_SECRETS_FILE:-../../.env.secrets}
  if [[ $secrets_file != /* ]]; then
    secrets_file="$compose_dir/$secrets_file"
  fi
  create_settings "$secrets_file" ORCH_ENVIRONMENT_KEY -base64
  env_settings=(ORCH_DOCKER_GID "$docker_gid")
  # Hardened isolation chosen at install: the first start imports it into
  # Settings > Sandboxes, where it is changed afterwards.
  if [[ ${ORCH_SANDBOX_PROFILE:-standard} == hardened ]]; then
    env_settings+=(ORCH_SANDBOX_PROFILE hardened)
  fi
  if [[ $docker_socket != /var/run/docker.sock ]]; then
    env_settings+=(ORCH_DOCKER_SOCKET_SOURCE "$docker_socket")
  fi
  if [[ -n $docker_socket_user ]]; then
    env_settings+=(ORCH_DOCKER_SOCKET_USER "$docker_socket_user")
  fi
  if [[ -n $docker_socket_userns_mode ]]; then
    env_settings+=(ORCH_DOCKER_SOCKET_USERNS_MODE "$docker_socket_userns_mode")
  fi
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
