#!/usr/bin/env bash
set -euo pipefail

ACTION="${1:-help}"
BRANCH_ARG="${2:-}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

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

run_verify() {
  echo "==> Step 1/3: Syntax checks (scripts/check.cjs)"
  node scripts/check.cjs

  echo "==> Step 2/3: Repo hygiene & secret scan (scripts/ci-hygiene.cjs)"
  node scripts/ci-hygiene.cjs

  echo "==> Step 3/3: Strict zero-regression eval vs origin/main baseline"
  TMP_BASE="$(mktemp)"
  trap 'rm -f "$TMP_BASE"' EXIT
  if git show origin/main:eval/baseline.json > "$TMP_BASE" 2>/dev/null && [ -s "$TMP_BASE" ]; then
    echo "Comparing against origin/main:eval/baseline.json"
  else
    echo "origin/main:eval/baseline.json not found locally; comparing against eval/baseline.json"
    cp eval/baseline.json "$TMP_BASE"
  fi
  node eval/run-eval.cjs --strict --baseline "$TMP_BASE" --verify-pr-baseline eval/baseline.json
  rm -f "$TMP_BASE"
  trap - EXIT
  echo "All local PR verification checks PASSED."
}

case "$ACTION" in
  start)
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
    CURRENT="$(git rev-parse --abbrev-ref HEAD)"
    if [ "$CURRENT" = "main" ] || [ "$CURRENT" = "master" ] || [ -z "$CURRENT" ]; then
      echo "Refusing to push directly from '$CURRENT'. Create a feature branch first." >&2
      exit 1
    fi
    if ! git remote | grep -qx origin; then
      echo "No 'origin' remote is configured yet. Run: git remote add origin <repo-url>" >&2
      exit 1
    fi
    if [ "$BRANCH_ARG" != "--skip-verify" ]; then
      run_verify
    fi
    git push -u origin "$CURRENT"
    PR_URL="$(github_compare_url "$CURRENT")"
    echo ""
    echo "Branch '$CURRENT' pushed to origin."
    if [ -n "$PR_URL" ]; then
      echo "Open Pull Request: $PR_URL"
    else
      echo "Open a Pull Request on your remote targeting 'main' for branch '${CURRENT}'."
    fi
    ;;
  *)
    echo "Polyglot Live Desktop PR Workflow Helper"
    echo "  start <branch-name>  Create a new feature branch from up-to-date main"
    echo "  verify               Run check.cjs, ci-hygiene.cjs, and strict eval vs origin/main"
    echo "  push [--skip-verify] Push current feature branch and print the GitHub PR creation URL"
    ;;
esac
