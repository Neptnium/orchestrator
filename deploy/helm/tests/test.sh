#!/usr/bin/env bash
set -euo pipefail

expected_version=v4.3.1
if ! command -v helm >/dev/null; then
  if [[ ${CI:-} == true ]]; then
    printf '%s\n' 'Skipping Helm chart tests: helm is not installed.'
    exit 0
  fi
  printf 'Install Helm %s to run the chart tests.\n' "$expected_version" >&2
  exit 1
fi

version=$(helm version --template '{{.Version}}')
if [[ $version != "$expected_version" ]]; then
  printf 'Helm chart tests require %s; found %s.\n' "$expected_version" "$version" >&2
  exit 1
fi

tests=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
chart="$tests/.."
kube_version=1.30.0
temp=$(mktemp -d)
trap 'rm -rf -- "$temp"' EXIT

for scenario in external bundled; do
  values="$tests/$scenario.yaml"
  helm lint "$chart" --strict --kube-version "$kube_version" -f "$values"
  helm template chart "$chart" --namespace chart-app --kube-version "$kube_version" \
    -f "$values" > "$temp/$scenario.snap"
  if [[ ${1:-} == --update ]]; then
    cp "$temp/$scenario.snap" "$tests/$scenario.snap"
  else
    diff -u "$tests/$scenario.snap" "$temp/$scenario.snap"
  fi
done

reject() {
  local scenario=$1 setting=$2 property=$3
  if helm template chart "$chart" --kube-version "$kube_version" \
    -f "$tests/$scenario.yaml" --set "$setting" > "$temp/rejection" 2>&1; then
    printf 'Expected the chart to reject %s.\n' "$property" >&2
    exit 1
  fi
  if ! grep -Fq "$property" "$temp/rejection"; then
    cat "$temp/rejection" >&2
    exit 1
  fi
}

# Values written for the removed agent host mode still install and change nothing.
helm template chart "$chart" --namespace chart-app --kube-version "$kube_version" \
  -f "$tests/external.yaml" --set agentHost.enabled=true,agentHost.existingSecret=host \
  > "$temp/legacy.snap"
diff -u "$tests/external.snap" "$temp/legacy.snap"

# Values that left the chart's defaults still install. One that is set is
# passed on, for the server to apply or report; unset, nothing is passed.
helm template chart "$chart" --namespace chart-app --kube-version "$kube_version" \
  -f "$tests/external.yaml" \
  --set sandbox.orphanStopMinutes=0,server.fakeAgentEnabled=true > "$temp/deprecated.snap"
for variable in ORCH_SANDBOX_ORPHAN_STOP_MINUTES ORCH_FAKE_AGENT_ENABLED; do
  grep -Fq "name: $variable" "$temp/deprecated.snap" || {
    printf 'Expected a set value to be passed as %s.\n' "$variable" >&2
    exit 1
  }
  for scenario in external bundled; do
    if grep -Fq "name: $variable" "$tests/$scenario.snap"; then
      printf 'Expected %s to be absent from the %s scenario.\n' "$variable" "$scenario" >&2
      exit 1
    fi
  done
done
# An explicit false is rendered too: the entry wins over the same name in
# server.existingSecret, as it did when the chart always rendered it.
helm template chart "$chart" --namespace chart-app --kube-version "$kube_version" \
  -f "$tests/external.yaml" --set server.fakeAgentEnabled=false > "$temp/fake-off.snap"
grep -A1 -F 'name: ORCH_FAKE_AGENT_ENABLED' "$temp/fake-off.snap" | grep -Fq 'value: "false"' || {
  printf '%s\n' 'Expected server.fakeAgentEnabled=false to render ORCH_FAKE_AGENT_ENABLED=false.' >&2
  exit 1
}
grep -A1 -F 'name: ORCH_FAKE_AGENT_ENABLED' "$temp/deprecated.snap" | grep -Fq 'value: "true"' || {
  printf '%s\n' 'Expected server.fakeAgentEnabled=true to render ORCH_FAKE_AGENT_ENABLED=true.' >&2
  exit 1
}

# Sandbox sizes and isolation are settings of the app now. The chart passes
# what an older values file still sets, for the one-time import, and nothing
# otherwise; hardened isolation set there still needs the kubelet's limit.
helm template chart "$chart" --namespace chart-app --kube-version "$kube_version" \
  -f "$tests/bundled.yaml" \
  --set sandbox.cpus=4,sandbox.memoryMiB=4096,sandbox.maxActive=9 \
  --set sandbox.profile=hardened,sandbox.podPidsLimit=512 \
  --set sandbox.resourceMax.cpus=8,sandbox.resourceMax.memoryBytes=8589934592 \
  > "$temp/sandbox-values.snap"
for variable in ORCH_SANDBOX_CPUS ORCH_SANDBOX_MEMORY_MB ORCH_SANDBOX_RESOURCE_MAX \
  ORCH_MAX_SANDBOXES ORCH_SANDBOX_PROFILE; do
  grep -Fq "name: $variable" "$temp/sandbox-values.snap" || {
    printf 'Expected a set value to be passed as %s.\n' "$variable" >&2
    exit 1
  }
  if grep -Fq "name: $variable" "$tests/bundled.snap"; then
    printf 'Expected %s to be absent from the bundled scenario.\n' "$variable" >&2
    exit 1
  fi
done
reject bundled sandbox.profile=hardened 'sandbox.podPidsLimit must declare the kubelet podPidsLimit'
reject bundled sandbox.profile=invalid /sandbox/profile

reject external database.url=inline-value 'additional properties'
reject external server.fakeAgentEnabled=invalid /server/fakeAgentEnabled
reject external sandbox.enabled=true 'sandbox.image must name the sandbox image'
reject external ingress.enabled=true /ingress/host
reject bundled postgresql.auth.existingSecret= /postgresql/auth/existingSecret
printf '%s\n' 'Helm lint, render snapshots and schema checks passed.'
