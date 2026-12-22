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

# Values that left values.yaml. The chart always rendered these entries, and an
# entry wins over the same name in server.existingSecret: they are still
# rendered, with their former default when the values file is silent, so that
# a key of the Secret they masked does not start to apply after an upgrade.
rendered() {
  local file=$1 variable=$2 value=$3
  grep -A1 -F "name: $variable" "$file" | grep -Fq "value: \"$value\"" || {
    printf 'Expected %s=%s in %s.\n' "$variable" "$value" "${file##*/}" >&2
    exit 1
  }
}
rendered "$tests/external.snap" ORCH_FAKE_AGENT_ENABLED false
rendered "$tests/bundled.snap" ORCH_FAKE_AGENT_ENABLED false
rendered "$tests/bundled.snap" ORCH_SANDBOX_PROFILE standard
rendered "$tests/bundled.snap" ORCH_SANDBOX_CPUS 2
rendered "$tests/bundled.snap" ORCH_SANDBOX_MEMORY_MB 2048
rendered "$tests/bundled.snap" ORCH_MAX_SANDBOXES 5
rendered "$tests/bundled.snap" ORCH_SANDBOX_ORPHAN_STOP_MINUTES 0
# The bundled scenario has an existing Secret (envFrom): with the values file
# silent, a stale ORCH_SANDBOX_PROFILE or ORCH_FAKE_AGENT_ENABLED key of that
# Secret loses to the entries above, as it did with the previous chart.
grep -A2 -F 'envFrom:' "$tests/bundled.snap" | grep -Fq 'name: "test-app-settings"' || {
  printf '%s\n' 'Expected the bundled scenario to read an existing Secret.' >&2
  exit 1
}
# With nothing set, a variable the server refuses when empty is never rendered empty.
for scenario in external bundled; do
  for variable in ORCH_SANDBOX_PROFILE ORCH_SESSION_TTL_HOURS ORCH_MODEL_GATEWAY_ONLY \
    ORCH_MODEL_GATEWAY_ANTHROPIC_URL ORCH_MODEL_GATEWAY_OPENAI_URL; do
    if grep -A1 -F "name: $variable" "$tests/$scenario.snap" | grep -Eq "value: (\"\"|'')\$"; then
      printf 'Expected %s not to be rendered empty in the %s scenario.\n' "$variable" "$scenario" >&2
      exit 1
    fi
  done
done

# A values file that still sets them installs, and its values are rendered,
# an explicit false or 0 included.
helm template chart "$chart" --namespace chart-app --kube-version "$kube_version" \
  -f "$tests/external.yaml" \
  --set sandbox.orphanStopMinutes=0,server.fakeAgentEnabled=true > "$temp/deprecated.snap"
rendered "$temp/deprecated.snap" ORCH_SANDBOX_ORPHAN_STOP_MINUTES 0
rendered "$temp/deprecated.snap" ORCH_FAKE_AGENT_ENABLED true
helm template chart "$chart" --namespace chart-app --kube-version "$kube_version" \
  -f "$tests/external.yaml" --set server.fakeAgentEnabled=false > "$temp/fake-off.snap"
diff -u "$tests/external.snap" "$temp/fake-off.snap"

# Sandbox sizes and isolation are settings of the app now: a value that
# differs from the former default is imported once by the server. Hardened
# isolation set in the chart still needs the kubelet's limit.
helm template chart "$chart" --namespace chart-app --kube-version "$kube_version" \
  -f "$tests/bundled.yaml" \
  --set sandbox.cpus=4,sandbox.memoryMiB=4096,sandbox.maxActive=9 \
  --set sandbox.profile=hardened,sandbox.podPidsLimit=512 \
  --set sandbox.resourceMax.cpus=8,sandbox.resourceMax.memoryBytes=8589934592 \
  > "$temp/sandbox-values.snap"
rendered "$temp/sandbox-values.snap" ORCH_SANDBOX_CPUS 4
rendered "$temp/sandbox-values.snap" ORCH_SANDBOX_MEMORY_MB 4096
rendered "$temp/sandbox-values.snap" ORCH_MAX_SANDBOXES 9
rendered "$temp/sandbox-values.snap" ORCH_SANDBOX_PROFILE hardened
grep -Fq 'name: ORCH_SANDBOX_RESOURCE_MAX' "$temp/sandbox-values.snap" || {
  printf '%s\n' 'Expected a set sandbox.resourceMax to be passed.' >&2
  exit 1
}
reject bundled sandbox.profile=hardened 'sandbox.podPidsLimit must declare the kubelet podPidsLimit'
reject bundled sandbox.profile=invalid /sandbox/profile

reject external database.url=inline-value 'additional properties'
reject external server.fakeAgentEnabled=invalid /server/fakeAgentEnabled
reject external sandbox.enabled=true 'sandbox.image must name the sandbox image'
reject external ingress.enabled=true /ingress/host
reject bundled postgresql.auth.existingSecret= /postgresql/auth/existingSecret
printf '%s\n' 'Helm lint, render snapshots and schema checks passed.'
