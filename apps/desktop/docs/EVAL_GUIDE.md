# Polyglot Live Evaluation Guide

Polyglot Live separates **correctness** from **real capability** so scores stay honest and never saturate at a misleading `100.0`.

## Architecture (2 Layers + Optional Live AI)

### Part 1 — CI Regression Gate (`PASS / FAIL`)
All 8 deterministic invariant suites must stay **PASS** on every commit:
- Audio DSP & Far-Field (6 Scrum 261223 gates)
- STT Hygiene & Anti-Hallucination (28 known Scrum/music regression cases + 2 blip cases)
- Live Streaming Pipeline (LocalAgreement-2, bleed guard, failover, retry order, swap)
- Offline Refinement 2-Stage (75s split, `MMSS` repair & clamping, 2-stage flow, same-language skip)
- Multi-Level Summarization (brief/standard/detailed, map-reduce, `TimeoutError` fallback)
- History, Audio & Export (summary cache, `originalSegments` backup/restore, export, eviction, traversal guard)
- Drive Sync & Security (settings sanitization, PKCE, Drive sync)
- UI, IPC & Full Test Suite (DOM/CSP, IPC parity, syntax check, all unit tests)

### Part 2 — Offline Capability Benchmark (`0–100`, continuous headroom)
- **`acoustic_headroom` (50%):** Continuous physical DSP scoring on real `Scrum 261223` WAVs + hard stress tests (`-15 dB` ultra-far-field, `250 ms` handoff recovery, `200 ms` quiet reply, `120 BPM` beat immunity, 3-speaker balance, burst limiter headroom, harmonic fidelity).
- **`unseen_hygiene_holdout` (50%):** 24 adversarial holdout cases NOT used to tune `src/core.cjs` filters (accented loanwords/names, natural repetitions, auto-detect code-switching, YouTube/news outros, Portuguese/German/Chinese/Arabic bleed, subtle music fillers).
  - **Rule:** Never hand-patch regexes just to memorize holdout cases — keep this score honest to track real generalization!

### Part 3 — Live Real-Audio AI Capability (`--live`, `GEMINI_API_KEY`)
Evaluates real audio with real Gemini (zero mocks):
- **Live Streaming AI (`--live-mode stream|both`):** Live CER, Purity, TTFT ms, Translation Lag ms, Prefix Churn, Cohesion.
- **Offline Refinement AI (`--live-mode offline|both`):** Offline CER (+ uplift vs Live in `both`), Purity, Diarization Turn-Boundary F1, Timestamp MAE, continuous Intro False-Speech Seconds, RTF.
- **Translation Quality AI:** chrF 4-gram F1 + Key-Term Recall (40%) + Gemini Rubric Judge (60%).
- **Summary Quality (3-Level):** Scaling/structure (20%) + Gold Fact-Checklist Recall (50%) + Grounding/no-hallucination (30%).

## Commands (Windows PowerShell)

```powershell
# CI Gate + Offline Capability Benchmark (0 API calls)
powershell -ExecutionPolicy Bypass -File .\scripts\run-eval.ps1

# Strict zero-regression check (maxDrop = 0)
powershell -ExecutionPolicy Bypass -File .\scripts\run-eval.ps1 --strict --verify-pr-baseline eval/baseline.json

# Compare against an explicit baseline file (e.g. extracted from main)
powershell -ExecutionPolicy Bypass -File .\scripts\run-eval.ps1 --strict --baseline path\to\main-baseline.json --verify-pr-baseline eval/baseline.json

# Fast check (skip subprocess full test suite)
powershell -ExecutionPolicy Bypass -File .\scripts\run-eval.ps1 --fast

# Live Real-Audio AI eval (Offline + Translation Judge + 3-Level Summary Fact Recall)
$env:GEMINI_API_KEY="YOUR_KEY"
powershell -ExecutionPolicy Bypass -File .\scripts\run-eval.ps1 --live

# Full Live Streaming + Offline Uplift eval
powershell -ExecutionPolicy Bypass -File .\scripts\run-eval.ps1 --live --live-mode both --tracks scrum-261223

# Evaluate a custom local recording (without committing private audio)
powershell -ExecutionPolicy Bypass -File .\scripts\run-eval.ps1 --live --audio "C:\path\to\meeting.wav" --source en --target vi

# Update eval/baseline.json after verified improvements
powershell -ExecutionPolicy Bypass -File .\scripts\run-eval.ps1 --update-baseline
```

Optional: create a gitignored `eval/local-tracks.json` listing private local recordings to include automatically in `--live` runs.

> **Strict Non-Regression Policy:** `eval/baseline.json` stores `maxDrop: 0` on all dimensions and overall score. Using `--strict` enforces zero regression (`delta >= 0.00`), `--baseline <path>` compares against an external baseline (e.g. `origin/main`), and `--verify-pr-baseline eval/baseline.json` rejects lowering scores, loosening `maxDrop`, removing dimensions, or claiming scores above what was actually measured. See [CONTRIBUTING.md](../CONTRIBUTING.md).

> **Security:** `--live` strictly reads `process.env.GEMINI_API_KEY` and never reads saved keys from `settings.json`.
