# AGENTS.md — Polyglot Live Desktop

Workspace instructions for Antigravity and coding agents working in this repository.

## Project Summary
- **Polyglot Live Desktop** (`com.polyglotlive.desktop`): Electron desktop application providing real-time multilingual speech-to-text captions, Gemini translation, offline 2-stage audio refinement, multi-level summarization, and Google Drive sync.
- Keep feature behavior, DSP, hygiene filters, and evaluation benchmarks in **100% parity** with the iOS repo (`polyglot_live_ios`).

## Core Commands (Windows PowerShell)
- Syntax check:
  ```powershell
  npm run check
  ```
- Full test suite:
  ```powershell
  npm test
  ```
- Strict zero-regression evaluation (`maxDrop = 0`):
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\scripts\run-eval.ps1 --strict --verify-pr-baseline eval/baseline.json
  ```
- PR workflow helper:
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\scripts\pr-workflow.ps1 start feat/my-change
  powershell -ExecutionPolicy Bypass -File .\scripts\pr-workflow.ps1 verify
  powershell -ExecutionPolicy Bypass -File .\scripts\pr-workflow.ps1 push
  ```

## Feature & PR Workflow (Mandatory)
For every new feature, bug fix, refactor, or improvement:
1. **Branch from up-to-date `main`** — never commit features directly to `main`. Use prefixes: `feat/<slug>`, `fix/<slug>`, `perf/<slug>`, `eval/<slug>`, `chore/<slug>`.
2. **Implement & add/update tests** — keep Desktop and iOS in 100% parity where applicable.
3. **Verify locally with strict eval against `origin/main`'s baseline** — run `scripts/pr-workflow.ps1 verify` (or `scripts/pr-workflow.sh verify`), which runs syntax checks, `scripts/ci-hygiene.cjs`, and `eval/run-eval.cjs --strict --baseline <origin/main baseline> --verify-pr-baseline eval/baseline.json`. All 8 CI Gate suites must pass and **no eval score may get worse** (`delta >= 0.00`, `maxDrop = 0`).
4. **Ratchet baseline only upward** — if capability scores genuinely improved (never by memorizing or gaming `unseen_hygiene_holdout`), run `--update-baseline` and re-verify `--strict`.
5. **Push branch & open a PR targeting `main`** — `scripts/pr-workflow.ps1 push` / `scripts/pr-workflow.sh push` auto-opens the PR via `gh` (or prints the Compare URL if `gh` is unavailable). Use `.github/pull_request_template.md`.
6. **Wait for green CIs before merging** — `Code & Unit Checks` and `Eval Gate (No Regressions)` in `.github/workflows/eval.yml` must pass with zero eval regressions. Human review is optional; merge once CIs are green.

## Security Rules
- **Never** commit, log, decrypt, print, or expose plaintext API keys, `encryptedKeys`, or `settings.json` contents.
- **Never** commit private recordings (`*.m4a`, root `*.wav`/`*.mp3`, `Scrum*-script.txt`), `eval/local-tracks.json`, `eval/latest-report.json`, or `eval/latest-report.md`.
- `--live` evaluation strictly reads `process.env.GEMINI_API_KEY`.
