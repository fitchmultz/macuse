#!/usr/bin/env bash
set -euo pipefail

[[ "$GITHUB_EVENT_NAME" == push && "$GITHUB_REF" == refs/heads/main ]] || exit 0
case "$WORKFLOW_REF" in
  "$GITHUB_REPOSITORY/.github/workflows/ci.yml@refs/heads/main") workflow=ci.yml ;;
  "$GITHUB_REPOSITORY/.github/workflows/pi-compatibility.yml@refs/heads/main") workflow=pi-compatibility.yml ;;
  *) exit 0 ;;
esac

active_runs() {
  local status
  for status in queued in_progress pending requested waiting; do
    gh api --paginate \
      "repos/$GITHUB_REPOSITORY/actions/workflows/$workflow/runs?branch=main&event=push&status=$status&per_page=100" \
      --jq '.workflow_runs[] | [.id, .head_sha] | @tsv' || return
  done
}

runs=$(active_runs | sort -u)
while IFS=$'\t' read -r id sha; do
  if [[ "$id" =~ ^[0-9]+$ && "$sha" =~ ^[0-9a-f]{40}$ && "$sha" != "$GITHUB_SHA" ]] &&
    git merge-base --is-ancestor "$sha" "$GITHUB_SHA" 2>/dev/null; then
    if gh api --method POST "repos/$GITHUB_REPOSITORY/actions/runs/$id/cancel" >/dev/null; then
      printf 'Requested cancellation of superseded %s push run %s (%s)\n' "$workflow" "$id" "$sha"
    fi
  fi
done <<< "$runs"
