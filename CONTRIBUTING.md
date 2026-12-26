# Contributing to Polyglot Live

Every new feature, bug fix, performance improvement, or eval change follows a **Branch → Verify → PR → Strict CI → Squash Merge** workflow across the monorepo (`apps/desktop` and `apps/ios`).

## 1. Branch Naming
Always branch from up-to-date `main` (never commit directly to `main`):
- `feat/<short-slug>` — new feature
- `fix/<short-slug>` — bug fix
- `perf/<short-slug>` — speed, latency, or DSP improvement
- `eval/<short-slug>` — eval benchmark or baseline updates
- `chore/<short-slug>` — CI, tooling, docs, or refactors

## 2. Standard Workflow

### Windows PowerShell
```powershell
# 1. Start a fresh branch from origin/main
powershell -ExecutionPolicy Bypass -File .\scripts\pr-workflow.ps1 start feat/my-feature

# 2. Implement changes + tests (edit shared logic once in packages/core/ or packages/eval/)
node scripts/sync-shared.mjs   # only needed when editing packages/core/*.mjs

# 3. Verify locally (Desktop + iOS + Packages checks, sync drift check, hygiene scan, both strict evals vs origin/main)
powershell -ExecutionPolicy Bypass -File .\scripts\pr-workflow.ps1 verify

# 4. If capability scores genuinely improved, ratchet baselines upward & re-verify
powershell -ExecutionPolicy Bypass -File .\apps\desktop\scripts\run-eval.ps1 --update-baseline
powershell -ExecutionPolicy Bypass -File .\apps\ios\scripts\run-eval.ps1 --update-baseline
powershell -ExecutionPolicy Bypass -File .\scripts\pr-workflow.ps1 verify

# 5. Commit, push branch, and auto-open the PR via gh (falls back to printing the Compare URL)
git add -A
git commit -m "feat: describe your change"
powershell -ExecutionPolicy Bypass -File .\scripts\pr-workflow.ps1 push -SkipVerify
```

### macOS / Linux
```bash
./scripts/pr-workflow.sh start feat/my-feature
# ... implement changes + tests ...
./scripts/pr-workflow.sh verify
git add -A && git commit -m "feat: describe your change"
./scripts/pr-workflow.sh push --skip-verify
```

## 3. What CI Checks on Every PR
1. **`Code & Unit Checks`** (`.github/workflows/eval.yml`) — installs `ws`, runs syntax/JSON checks for Desktop + iOS + packages + root, verifies `node scripts/sync-shared.mjs --check`, runs `node scripts/ci-hygiene.mjs`, Desktop unit tests, and iOS unit tests.
2. **`Eval Gate (No Regressions)`** (`.github/workflows/eval.yml`) — extracts `origin/main` baselines for both apps, runs strict `maxDrop = 0` + ratchet-integrity checks for **Desktop and iOS**, uploads all report artifacts, and posts a single combined **Eval Scorecard** comment on the PR.
3. **`Build Unsigned iOS IPA (iPhone 13-17)`** (`.github/workflows/build-ios-ipa.yml`) — runs only when `apps/ios/**`, `packages/**`, or the workflow file changes, producing `PolyglotLive-unsigned.ipa` on `macos-latest`.

> **Honesty Rule:** Never memorize or hard-patch `unseen_hygiene_holdout` cases just to raise the score. Only genuine generalization improvements should raise `baseline.json`.
>
> **Licensing / CLA:** This repository is licensed under `BUSL-1.1` (see [LICENSE](LICENSE) and [COMMERCIAL_LICENSE.md](COMMERCIAL_LICENSE.md)). External contributors may be asked to sign a CLA before merge.
