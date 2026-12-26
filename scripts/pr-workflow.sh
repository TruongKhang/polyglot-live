#!/usr/bin/env bash
set -euo pipefail

ACTION="${1:-help}"
shift || true
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

resolve_gh() {
  if [ -x "${HOME}/.gemini/config/plugins/github/skills/github/scripts/gh" ]; then
    echo "${HOME}/.gemini/config/plugins/github/skills/github/scripts/gh"
  elif [ -x "/opt/antigravity/bin/gh" ]; then
    echo "/opt/antigravity/bin/gh"
  elif command -v gh >/dev/null 2>&1; then
    command -v gh
  fi
}

github_compare_url() {
  local branch="$1"
  local remote
  remote="$(git remote get-url origin 2>/dev/null || true)"
  if [[ "$remote" =~ ^git@github\.com:([^/]+)/([^/]+?)(\.git)?$ ]]; then
    echo "https://github.com/${BASH_REMATCH[1]}/${BASH_REMATCH[2]}/compare/main...${branch}?expand=1"
  elif [[ "$remote" =~ ^https?://github\.com/([^/]+)/([^/]+?)(\.git)?$ ]]; then
    echo "https://github.com/${BASH_REMATCH[1]}/${BASH_REMATCH[2]}/compare/main...${branch}?expand=1"
  fi
}

extract_base_baseline() {
  local out="$1"
  local fallback="$2"
  shift 2
  for ref in "$@"; do
    if git show "$ref" > "$out" 2>/dev/null && [ -s "$out" ]; then
      echo "Comparing against $ref"
      return 0
    fi
  done
  echo "No base baseline on origin/main; comparing against $fallback"
  cp "$fallback" "$out"
}

run_verify() {
  echo "==> Step 1/5: Syntax & JSON checks (Desktop + iOS + Packages + Root)"
  node apps/desktop/scripts/check.cjs
  node apps/ios/scripts/check.mjs
  node scripts/check-packages.mjs

  echo "==> Step 2/5: Verify shared core sync (scripts/sync-shared.mjs --check)"
  node scripts/sync-shared.mjs --check

  echo "==> Step 3/5: Repo hygiene & secret scan (scripts/ci-hygiene.mjs)"
  node scripts/ci-hygiene.mjs

  TMP_DESKTOP="$(mktemp)"
  TMP_IOS="$(mktemp)"
  trap 'rm -f "$TMP_DESKTOP" "$TMP_IOS"' EXIT

  echo "==> Step 4/5: Desktop strict zero-regression eval"
  extract_base_baseline "$TMP_DESKTOP" "apps/desktop/eval/baseline.json" \
    "origin/main:apps/desktop/eval/baseline.json" \
    "origin/main:eval/baseline.json"
  node apps/desktop/eval/run-eval.cjs --strict --baseline "$TMP_DESKTOP" --verify-pr-baseline apps/desktop/eval/baseline.json

  echo "==> Step 5/5: iOS strict zero-regression eval"
  extract_base_baseline "$TMP_IOS" "apps/ios/eval/baseline.json" \
    "origin/main:apps/ios/eval/baseline.json"
  node apps/ios/eval/run-eval.mjs --strict --baseline "$TMP_IOS" --verify-pr-baseline apps/ios/eval/baseline.json

  rm -f "$TMP_DESKTOP" "$TMP_IOS"
  trap - EXIT
  echo "All monorepo PR verification checks PASSED."
}

case "$ACTION" in
  start)
    BRANCH_ARG="${1:-}"
    if [ -z "$BRANCH_ARG" ]; then
      echo "Usage: ./scripts/pr-workflow.sh start <branch-name>" >&2
      exit 1
    fi
    if [ -n "$(git status --porcelain)" ]; then
      echo "Working tree is not clean. Commit or stash changes before starting a new branch." >&2
      exit 1
    fi
    HAS_ORIGIN=0
    if git remote | grep -qx origin; then HAS_ORIGIN=1; fi
    if [ "$HAS_ORIGIN" = "1" ]; then git fetch origin; fi
    git checkout main
    if [ "$HAS_ORIGIN" = "1" ]; then git pull --ff-only origin main; fi
    git checkout -b "$BRANCH_ARG"
    echo "Created and switched to branch '$BRANCH_ARG' from main."
    ;;
  verify)
    run_verify
    ;;
  push)
    SKIP_VERIFY=0
    NO_PR=0
    for arg in "$@"; do
      case "$arg" in
        --skip-verify) SKIP_VERIFY=1 ;;
        --no-pr) NO_PR=1 ;;
      esac
    done
    CURRENT="$(git rev-parse --abbrev-ref HEAD)"
    if [ "$CURRENT" = "main" ] || [ "$CURRENT" = "master" ] || [ -z "$CURRENT" ]; then
      echo "Refusing to push directly from '$CURRENT'. Create a feature branch first." >&2
      exit 1
    fi
    if ! git remote | grep -qx origin; then
      echo "No 'origin' remote is configured yet. Run: git remote add origin <repo-url>" >&2
      exit 1
    fi
    if [ "$SKIP_VERIFY" = "0" ]; then
      run_verify
    fi
    git push -u origin "$CURRENT"
    echo ""
    echo "Branch '$CURRENT' pushed to origin."

    OPENED_PR_URL=""
    if [ "$NO_PR" = "0" ]; then
      GH_BIN="$(resolve_gh || true)"
      if [ -n "$GH_BIN" ]; then
        EXISTING_URL="$("$GH_BIN" pr view "$CURRENT" --json url --jq .url 2>/dev/null || true)"
        if [ -n "$EXISTING_URL" ]; then
          OPENED_PR_URL="$EXISTING_URL"
          echo "Pull Request already open: $OPENED_PR_URL"
        else
          CREATED_URL="$("$GH_BIN" pr create --base main --head "$CURRENT" --fill 2>/dev/null || true)"
          if [ -n "$CREATED_URL" ]; then
            OPENED_PR_URL="$CREATED_URL"
            echo "Opened Pull Request: $OPENED_PR_URL"
          fi
        fi
      fi
    fi

    if [ -z "$OPENED_PR_URL" ]; then
      PR_URL="$(github_compare_url "$CURRENT")"
      if [ -n "$PR_URL" ]; then
        echo "Open Pull Request: $PR_URL"
      else
        echo "Open a Pull Request on your remote targeting 'main' for branch '${CURRENT}'."
      fi
    fi
    ;;
  *)
    echo "Polyglot Live Monorepo PR Workflow Helper"
    echo "  start <branch-name>             Create a new feature branch from up-to-date main"
    echo "  verify                          Run checks, hygiene, and Desktop + iOS strict evals"
    echo "  push [--skip-verify] [--no-pr]  Push branch and auto-open PR via gh (or print URL)"
    ;;
esac
