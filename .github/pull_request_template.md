## Summary
<!-- Concise summary of what this PR changes and why. -->

## Affected Areas
- [ ] `packages/core` / `packages/eval` (shared single source of truth — ran `node scripts/sync-shared.mjs`)
- [ ] `apps/desktop` (Windows Electron)
- [ ] `apps/ios` (iPhone 13–17 · Capacitor 7 + Swift + PWA)
- [ ] Shared CI / Docs / Root config

## Scope / Type
- [ ] `feat` — new feature
- [ ] `fix` — bug fix
- [ ] `perf` — performance or latency improvement
- [ ] `eval` — evaluation suite / baseline update
- [ ] `chore` — CI, tooling, docs, or refactor

## Verification Checklist
- [ ] Branched from up-to-date `main` (not committed directly to `main`)
- [ ] `scripts/pr-workflow.ps1 verify` (or `.sh verify`) passes for both Desktop & iOS
- [ ] `node scripts/ci-hygiene.mjs` passes (no secrets, local reports, or private recordings)
- [ ] Strict eval passes against `origin/main` baselines (`maxDrop = 0`, zero regressions)
- [ ] Desktop & iOS parity kept in sync (or N/A explained below)
- [ ] `unseen_hygiene_holdout` was NOT memorized or gamed; `baseline.json` only moved upward (if changed)

## Eval Notes
<!-- Optional: paste key metric deltas or live `--live` results here. CI will also post the combined Desktop & iOS scorecard comment below. -->
