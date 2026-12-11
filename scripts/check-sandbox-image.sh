#!/usr/bin/env bash
# Checks that the default sandbox image contains no real agent CLI.
# The CLIs belong only to the agents image (compose profile "agents").
#
#   scripts/check-sandbox-image.sh [image] [instance]   # default image: orch-sandbox:local
set -euo pipefail
IMAGE="${1:-orch-sandbox:local}"
# Labelled like every Docker resource created by tests (orch.managed).
labels=(--label "orch.instance=${2:-image-check}")
if [[ -n "${AO_SESSION_ID:-}" ]]; then labels+=(--label "ao.session=$AO_SESSION_ID"); fi
found="$(docker run --rm --pull never --network none --label orch.managed=true "${labels[@]}" \
  --label orch.purpose=image-check --entrypoint sh "$IMAGE" -c \
  'for cli in claude-agent-acp codex claude; do command -v "$cli" || true; done')"
if [[ -n "$found" ]]; then
  echo "check-sandbox-image: $IMAGE contains agent CLIs:" >&2
  echo "$found" >&2
  exit 1
fi
echo "check-sandbox-image: $IMAGE contains no agent CLI"
