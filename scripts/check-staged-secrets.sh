#!/usr/bin/env bash
# Refuses a commit whose staged diff contains a secret.
# Checks the literal value of every variable in ./.env.secrets (never printed)
# and a few generic token patterns. Installed as the git pre-commit hook by
# `pnpm hooks:install`; can also be run by hand.
set -euo pipefail
root="$(git rev-parse --show-toplevel)"
diff="$(git diff --cached --no-color -U0 || true)"
fail=0
if [[ -f "$root/.env.secrets" ]]; then
  while IFS= read -r line; do
    [[ -z "$line" || "$line" == \#* ]] && continue
    value="${line#*=}"
    [[ ${#value} -lt 12 ]] && continue
    if grep -qF -- "$value" <<<"$diff"; then
      echo "check-staged-secrets: staged diff contains the value of ${line%%=*} from .env.secrets" >&2
      fail=1
    fi
  done < "$root/.env.secrets"
fi
if grep -E '^\+' <<<"$diff" | grep -qE 'sk-ant-(oat|api)[0-9]{2}-[A-Za-z0-9_-]{20,}|gh[opsu]_[A-Za-z0-9]{30,}|_password=[A-Za-z0-9+/=]{8,}'; then
  echo "check-staged-secrets: staged diff matches a token pattern" >&2
  fail=1
fi
if git diff --cached --name-only | grep -qE '(^|/)\.env(\.secrets)?$'; then
  echo "check-staged-secrets: an .env file is staged" >&2
  fail=1
fi
exit $fail
