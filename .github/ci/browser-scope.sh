#!/usr/bin/env bash
set -eu -o pipefail

# All unknown changes and manual dispatches keep full browser coverage.
mode=full
if [[ "$GITHUB_EVENT_NAME" == pull_request ||
      ( "$GITHUB_EVENT_NAME" == push && "$GITHUB_REF" == refs/heads/main &&
        "$PREVIOUS" == "$(git rev-parse --verify HEAD^1 2>/dev/null || true)" && -n "$PREVIOUS" ) ]]; then
  if git diff --name-only --no-renames -z HEAD^1 HEAD > "$RUNNER_TEMP/changed"; then
    mode=none
    while IFS= read -r -d '' file; do
      case "$file" in
        docs/*.md|README.md|LICENSE|AGENTS.md|RECORD_ID_ANALYSIS.md) continue ;;
        backend/wrangler.jsonc|tests/worker.test.mjs) candidate=worker ;;
        tests/password-ui.browser.cjs|backend/recovery-mail.mjs) candidate=password ;;
        *) mode=full; break ;;
      esac
      if [[ "$mode" != none && "$mode" != "$candidate" ]]; then
        mode=full
        break
      fi
      mode=$candidate
    done < "$RUNNER_TEMP/changed"
    if [[ ! -s "$RUNNER_TEMP/changed" ]]; then mode=full; fi
  fi
fi
echo "mode=$mode" >> "$GITHUB_OUTPUT"
