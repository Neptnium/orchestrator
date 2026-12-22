#!/usr/bin/env bash
set -euo pipefail

out=${1:?usage: package-release.sh output-directory}
mkdir -p "$out"
out=$(cd -- "$out" && pwd)
version=$(node scripts/release.mjs version)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

helm package deploy/helm --version "$version" --app-version "$version" --destination "$out"
chart="$out/orch-$version.tgz"
helm template smoke "$chart" --set-string database.existingSecret=smoke-db \
  --set sandbox.enabled=true > "$work/rendered.yaml"
for image in server sandbox sandbox-agents; do
  grep -Fq "ghcr.io/neptnium/orchestrator-$image:$version\"" "$work/rendered.yaml"
done

mkdir -p "$work/compose/deploy/compose" "$work/compose/scripts" "$work/compose/docs"
cp deploy/compose/.env.example deploy/compose/.env.secrets.example \
  deploy/compose/docker-compose.yml deploy/compose/restricted.yml \
  "$work/compose/deploy/compose/"
cp scripts/install.sh scripts/backup.sh scripts/restore.sh "$work/compose/scripts/"
cp docs/install.md docs/upgrade.md docs/runner-tls.md docs/backup-recovery.md "$work/compose/docs/"
printf '%s\n' "$version" > "$work/compose/VERSION"
tar -czf "$out/orch-compose-$version.tar.gz" -C "$work/compose" VERSION deploy scripts docs

if [[ -f apps/cli/package.json ]]; then
  corepack enable
  pnpm install --frozen-lockfile
  pnpm --filter ./apps/cli... build
  pnpm --filter ./apps/cli --prod deploy --legacy "$work/cli"
  tar -czf "$out/orch-cli-$version.tar.gz" -C "$work/cli" .
fi
