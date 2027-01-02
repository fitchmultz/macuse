#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$repo_root"

tmp_dirs=()
cleanup() {
  local status=$?
  if [[ "${#tmp_dirs[@]}" -gt 0 ]]; then
    rm -rf -- "${tmp_dirs[@]}"
  fi
  trap - EXIT INT TERM
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

select_xcode_27() {
  if [[ -z "${DEVELOPER_DIR:-}" && -d /Applications/Xcode_27.3.app/Contents/Developer ]]; then
    export DEVELOPER_DIR=/Applications/Xcode_27.3.app/Contents/Developer
  fi
}

ensure_node() {
  if command -v node >/dev/null 2>&1; then
    return 0
  fi
  if [[ -x /opt/homebrew/bin/node ]]; then
    export PATH="/opt/homebrew/bin:$PATH"
    return 0
  fi
  if command -v brew >/dev/null 2>&1; then
    brew install node
    command -v node >/dev/null 2>&1 || export PATH="/opt/homebrew/bin:$PATH"
    return 0
  fi
  if [[ -x /opt/homebrew/bin/brew ]]; then
    /opt/homebrew/bin/brew install node
    export PATH="/opt/homebrew/bin:$PATH"
    return 0
  fi
  echo "node is required to run macOS CI suites" >&2
  return 1
}

ensure_reviewed_npm() {
  local pm expected current
  pm="$(node -p 'require("./package.json").packageManager')"
  if [[ ! "$pm" =~ ^npm@[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "Unsupported packageManager in package.json: $pm" >&2
    return 1
  fi
  expected="${pm#npm@}"
  current="$(npm --version 2>/dev/null || true)"
  if [[ "$current" == "$expected" ]]; then
    return 0
  fi
  local work_dir prefix_dir
  work_dir="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/macuse-npm-work.XXXXXXXX")"
  prefix_dir="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/macuse-npm-prefix.XXXXXXXX")"
  tmp_dirs+=("$work_dir" "$prefix_dir")
  (
    cd "$work_dir"
    npm exec --yes --package="$pm" -- \
      npm install --global --prefix "$prefix_dir" --ignore-scripts "$pm"
  )
  export PATH="$prefix_dir/bin:$PATH"
}

run_vision() {
  ensure_node
  xcrun swiftc --version
  node tools/check-compat.mjs vision
}

run_observation() {
  select_xcode_27
  ensure_node
  xcrun swiftc --version
  node tools/check-compat.mjs observation
}

run_helper() {
  select_xcode_27
  ensure_node
  xcodebuild -version
  xcrun swiftc --version
  ensure_reviewed_npm
  npm ci --ignore-scripts
  node tools/check-engineering-policy.mjs
  node tools/check-compat.mjs helper
}

if [[ "$#" -ne 1 ]]; then
  echo "Usage: scripts/ci-mac.sh <vision|observation|helper>" >&2
  exit 1
fi

case "$1" in
  vision) run_vision ;;
  observation) run_observation ;;
  helper) run_helper ;;
  *)
    echo "Unknown macOS CI suite: $1" >&2
    exit 1
    ;;
esac
