# AGENTS.md — Polyglot Live Monorepo

Workspace instructions for Antigravity and coding agents working in this monorepo.

## Project Summary
- **Polyglot Live** (`BUSL-1.1`, open-core): single monorepo housing both clients in feature, DSP, hygiene, and eval parity:
  - `apps/desktop/` — **Windows Electron app** (`com.polyglotlive.desktop`): real-time multilingual captions, Gemini translation, offline 2-stage audio refinement, multi-level summarization, Google Drive sync, NSIS installer.
  - `apps/ios/` — **iOS app** (`com.polyglotlive.ios`): Capacitor 7 (SPM) + native Swift (`AVAudioSession`, Keychain, `ASWebAuthenticationSession`) + Safari PWA fallback targeting **iPhone 13–17** (`iOS 15.0+`).

## Repository Layout
- `packages/core/` — **single source of truth** for platform-agnostic ESM modules (`core.mjs`, `vad.mjs`, `speech.mjs`, `drive-sync.mjs`, `audio-dsp.mjs`, `audio-worklet.mjs`).
- `packages/eval/` — **single source of truth** for shared evaluation modules (`scoring.mjs`, `cases.mjs`, `references.mjs`, `live-eval.mjs`).
- `apps/desktop/` — Electron `src/` (thin CJS shims into `packages/core` + Electron main/UI), `test/`, `eval/`, `docs/`, `build/`, `scripts/`, `package.json`.
- `apps/ios/` — Capacitor/PWA `www/` (generated core copies + iOS UI/storage/bridge), native Xcode `ios/`, `test/`, `eval/`, `docs/`, `scripts/`, `capacitor.config.json`, `package.json`.
- `scripts/` — unified `sync-shared.mjs`, `check-packages.mjs`, `ci-hygiene.mjs`, `pr-workflow.ps1`, and `pr-workflow.sh`.
- `.github/workflows/` — `eval.yml` (Desktop + iOS strict CI & eval + sync drift check) and `build-ios-ipa.yml` (path-filtered unsigned `.ipa` build on `macos-latest`).
- Root `LICENSE` (`BUSL-1.1`), `COMMERCIAL_LICENSE.md`, `README.md`, `CONTRIBUTING.md`, `package.json`, `pnpm-workspace.yaml`.

> **Single Source of Truth Rule:** Never hand-edit generated copies in `apps/ios/www/js/{core,vad,speech,drive-sync,audio-dsp,audio-worklet}.js` or `apps/desktop/src/ui/{audio-dsp,audio-worklet}.js`. Edit `packages/core/*.mjs` and run `node scripts/sync-shared.mjs`. CI enforces `node scripts/sync-shared.mjs --check`.

## Core Commands (From Monorepo Root)
- Syntax & JSON checks (Desktop + iOS + Root):
  ```bash
  npm run check
  ```
- Repo hygiene & secret scan:
  ```bash
  npm run hygiene
  ```
- Full test suites:
  ```bash
  npm run test:desktop
  npm run test:ios
  ```
- Strict zero-regression evaluations (`maxDrop = 0`):
  ```bash
  npm run eval:strict
  ```
- PR workflow helper (Windows PowerShell):
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\scripts\pr-workflow.ps1 start feat/my-change
  powershell -ExecutionPolicy Bypass -File .\scripts\pr-workflow.ps1 verify
  powershell -ExecutionPolicy Bypass -File .\scripts\pr-workflow.ps1 push
  ```

## Feature & PR Workflow (Mandatory)
For every new feature, bug fix, refactor, or improvement:
1. **Branch from up-to-date `main`** — never commit features directly to `main`. Use prefixes: `feat/<slug>`, `fix/<slug>`, `perf/<slug>`, `eval/<slug>`, `chore/<slug>`.
2. **Implement & add/update tests** — keep `apps/desktop` and `apps/ios` in 100% parity where applicable.
3. **Verify locally with strict eval against `origin/main`'s baselines** — run `scripts/pr-workflow.ps1 verify` (or `.sh verify`). All 8 CI Gate suites on **both** apps must pass and **no eval score may get worse** (`delta >= 0.00`, `maxDrop = 0`).
4. **Ratchet baselines only upward** — if capability scores genuinely improved (never by memorizing or gaming `unseen_hygiene_holdout`), run `--update-baseline` and re-verify `--strict`.
5. **Push branch & open a PR targeting `main`** — `scripts/pr-workflow.ps1 push` / `.sh push` auto-opens the PR via `gh` (or prints the Compare URL if `gh` is unavailable). Use `.github/pull_request_template.md`.
6. **Wait for green CIs before merging** — `Code & Unit Checks` and `Eval Gate (No Regressions)` must pass. Human review is optional; squash-merge once green (auto-deletes head branch).

## iOS Build & Signing Notes
- Signing uses a **free Apple ID (Personal Team)** — no paid \$99/year Apple Developer Program required.
- Before opening `apps/ios/ios/App/App.xcodeproj` in Xcode:
  ```bash
  cd apps/ios
  npm install --no-save @capacitor/core@7 @capacitor/cli@7 @capacitor/ios@7
  npx cap sync ios
  ```
- Free Personal Team installs expire every **7 days**; re-run from Xcode without deleting the app to preserve Keychain keys and IndexedDB history.

## Security Rules
- **Never** commit, log, decrypt, print, or expose plaintext API keys, `encryptedKeys`, or `settings.json` contents.
- **Never** commit private recordings (`*.m4a`, root `*.wav`/`*.mp3`, `Scrum*-script.txt`), `local-tracks.json`, `latest-report.json`, or `latest-report.md`.
- `--live` evaluation strictly reads `process.env.GEMINI_API_KEY`.
