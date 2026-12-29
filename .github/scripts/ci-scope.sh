#!/usr/bin/env bash
set -euo pipefail

docs_only() {
  local path seen=false
  while IFS= read -r -d '' path; do
    case "$path" in
      AGENTS.md|CHANGELOG.md|LICENSE|PRIVACY.md|README.md|roam/README.md|docs/*.md|\
      skills/macuse/SKILL.md|skills/macuse/evals/evals.json|skills/macuse/evals/trigger-evals.json)
        seen=true ;;
      *) return 1 ;;
    esac
  done
  [[ "$seen" == true ]]
}

# Check both sides of renames. A missing base, empty diff or Git error runs all lanes.
if [[ "$GITHUB_EVENT_NAME" == pull_request || "$GITHUB_EVENT_NAME" == push ]] &&
  [[ "$BASE_SHA" =~ ^[0-9a-f]{40}$ && "$GITHUB_SHA" =~ ^[0-9a-f]{40}$ ]] &&
  git diff --no-renames --name-only -z "$BASE_SHA" "$GITHUB_SHA" -- | docs_only; then
  echo 'docs-only=true' >> "$GITHUB_OUTPUT"
else
  echo 'docs-only=false' >> "$GITHUB_OUTPUT"
fi
