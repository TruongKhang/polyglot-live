<div align="center">
  <img src="apps/desktop/src/ui/mark.svg" width="80" height="80" alt="Polyglot Live Logo" />

  <h1>Polyglot Live</h1>

  <p><strong>Real-time multilingual captions, room-range audio capture, offline diarized refinement, and multi-level AI summaries — on Windows &amp; iOS.</strong></p>

  <p>
    <a href="https://github.com/TruongKhang/polyglot-live/actions/workflows/eval.yml">
      <img src="https://github.com/TruongKhang/polyglot-live/actions/workflows/eval.yml/badge.svg" alt="CI &amp; Eval Status" />
    </a>
    <a href="https://github.com/TruongKhang/polyglot-live/actions/workflows/build-ios-ipa.yml">
      <img src="https://github.com/TruongKhang/polyglot-live/actions/workflows/build-ios-ipa.yml/badge.svg" alt="Build Unsigned iOS IPA" />
    </a>
    <img src="https://img.shields.io/badge/Platforms-Windows%2010%2F11%20%C2%B7%20iPhone%2013--17-0f766e" alt="Windows and iOS" />
    <img src="https://img.shields.io/badge/Languages-34%20Languages-2563eb" alt="34 Languages" />
    <a href="LICENSE">
      <img src="https://img.shields.io/badge/License-BSL--1.1-f59e0b" alt="License: BSL-1.1" />
    </a>
  </p>

  <p>
    <a href="#why-polyglot-live">Why Polyglot Live</a> ·
    <a href="#speech-to-text-providers">STT Providers</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="#monorepo-layout">Layout</a> ·
    <a href="#engineering--quality-bar">Quality &amp; Eval</a> ·
    <a href="#license">License</a>
  </p>
</div>

---

**Polyglot Live** turns any live meeting, lecture, interview, or cross-language conversation into clean, readable bilingual paragraphs — powered by Google Gemini and your choice of real-time speech-to-text engines, with **zero middleman servers** and **full local privacy**.

Built for real conference rooms and everyday workflows on both **Windows Desktop (`apps/desktop`)** and **iPhone 13–17 (`apps/ios`)**: quiet speakers across the table, noisy backgrounds, fast code-switching, long hour-plus meetings, and post-meeting review.

---

## Why Polyglot Live?

| Feature | What It Delivers |
| --- | --- |
| **Smooth Paragraph-First Live Translation** | Editorial bilingual paragraphs instead of choppy word-by-word boxes. **`LocalAgreement-2`** prefix stabilization stops caption flicker, rolling context refines phrasing, and auto-scroll pauses cleanly when you scroll up (**Jump to latest ↓**). |
| **Hears Across the Room (Far-Field DSP)** | Zero-dependency pure-JS **256-pt STFT Wiener denoiser**, spectral-flatness VAD, and **Voice-Aware Adaptive AGC** (up to **+21.6 dB** lift with a `tanh` soft limiter). Switch between **Voice focus**, **Room / Far-field**, and **Raw dialogue**. |
| **Source-Locked Hygiene (No Foreign-Language Bleed)** | Source-locked streaming ASR paired with multi-layer anti-hallucination and non-speech/music filters keeps meeting scripts clean — even during silence, hum, clicks, or background audio. |
| **Studio-Grade Offline Refinement from Saved Audio** | Every conversation records local WAV audio. Click **Improve script from audio** for a **2-stage offline pipeline** (verbatim speaker-diarized transcription → full-context dialogue translation), with 1-click **Restore original** safety. |
| **Multi-Level AI Summaries** | Instant cached switching between **Brief**, **Standard**, and **Detailed** summaries with hierarchical map-reduce chunking (up to **160,000 characters**), timestamped topic breakdowns, action items, open questions, and Markdown copy. |
| **Privacy-First BYOK + Cross-Device Google Drive Sync** | Direct client-to-API calls — your audio never touches a third-party server. Keys are encrypted with **Windows DPAPI** on Desktop and **iOS Keychain / WebCrypto AES-GCM-256** on iPhone. Optional **PKCE Google Drive sync** keeps transcripts and on-demand audio synced inside **your own** Drive. |

**iOS-native highlights (`apps/ios`):**
- Native Swift **`AVAudioSession`** (`.playAndRecord`, Bluetooth + speaker routing, `.videoRecording` + `setInputGain(1.0)` + `.omnidirectional` polar pattern for Far-Field mode).
- Safe-area layout verified across **all 12 iPhone 13–17 portrait and landscape viewports**, native **Share Sheet** (`UIActivityViewController`) export, and zero-expiry **Safari Home Screen PWA** fallback.

---

## Speech-to-Text Providers

Bring your own key (**BYOK**) — start free with a single [Google AI Studio](https://aistudio.google.com/apikey) Gemini key, or swap in your preferred STT engine anytime:

| Provider | Best For | Tier / Cost | Highlights |
| --- | --- | --- | --- |
| **Gemini Live Streaming** *(Default)* | Best accuracy &amp; source-locked meetings | Free tier · 1 key | Real-time `gemini-transcribe-live-1` WebSocket + Gemini SSE translation + sticky failover |
| **Gemini Live Translate** *(Experimental)* | Single-hop auto-detect speech-to-translation | Free tier · 1 key | `gemini-4-live-translate` direct audio-to-target translation; cascades cleanly on fallback |
| **Gemini Audio** | Pause-based single-call reliability | Free tier · 1 key | Adaptive local VAD + `gemini-3.6-flash` single-pass transcription &amp; translation |
| **Groq Whisper** | Fast open-weight Whisper transcription | Free daily tier | `whisper-large-v3-turbo` with local VAD and `no_speech_prob` filtering |
| **Deepgram Nova-3** | Sub-second streaming &amp; speaker labels | $200 free credit | Low-latency WebSocket streaming; select source language explicitly for Korean |
| **Soniox Real-Time** | Unified multilingual code-switching | Paid API | `stt-rt-v6` unified STT + translation with diarization |

---

## Quick Start

### Windows 10/11 Desktop (`apps/desktop`)
```powershell
pnpm install
node node_modules/electron/install.js
pnpm --dir apps/desktop start    # Launch app
pnpm --dir apps/desktop dist     # Build Windows NSIS installer (.exe)
```
1. Open **Connect your APIs** → **Get free Gemini key ↗** → paste your key → **Save &amp; test**.
2. Choose **Spoken language** (34 supported languages or **Auto-detect**), **Translate into**, and **Listening range**.
3. Press **Start listening** (`Ctrl+P` / `Ctrl+Enter`), **Pause** (`Ctrl+P`) to auto-flush, and **End** for the **Brief / Standard / Detailed** summary + optional offline refinement.

### iPhone 13–17 (`apps/ios`, iOS 15+ — no $99/year Apple Developer account needed)
1. **macOS + Xcode (Recommended):** Run `cd apps/ios && npm install --no-save @capacitor/core@7 @capacitor/cli@7 @capacitor/ios@7 && npx cap sync ios`, open `apps/ios/ios/App/App.xcodeproj`, choose your free Personal Team, and press **Play (▶)**. See [apps/ios/docs/HANDOFF.md](apps/ios/docs/HANDOFF.md).
2. **Windows + Unsigned `.ipa` (Sideloadly / AltStore / SideStore):** Download `PolyglotLive-unsigned.ipa` from the **Build Polyglot Live iOS IPA** workflow. See [apps/ios/docs/INSTALL_WINDOWS_TO_IPHONE.md](apps/ios/docs/INSTALL_WINDOWS_TO_IPHONE.md).
3. **Zero-Expiry Safari PWA:** Host `apps/ios/www/` over HTTPS → **Share → Add to Home Screen**.

---

## Monorepo Layout

```text
polyglot-live/
├── packages/
│   ├── core/           # Single source of truth: core, vad, speech, drive-sync, audio-dsp, audio-worklet (pure ESM)
│   └── eval/           # Shared eval modules: scoring, cases, references, live-eval
├── apps/
│   ├── desktop/        # Windows Electron app (thin shims + main/UI, test, eval, docs, build, scripts)
│   └── ios/            # Capacitor 7 + Swift iOS app & PWA (synced core + iOS UI/bridge, ios, test, eval, docs)
├── scripts/            # sync-shared.mjs, check-packages.mjs, ci-hygiene.mjs, pr-workflow.{ps1,sh}
├── .github/workflows/  # eval.yml (Desktop + iOS strict CI + sync drift check) & build-ios-ipa.yml
├── LICENSE             # Business Source License 1.1 (BUSL-1.1)
├── COMMERCIAL_LICENSE.md
├── CONTRIBUTING.md
└── AGENTS.md
```

---

## Engineering &amp; Quality Bar

Every pull request is gated by **2-layer automated evaluation suites** for **both Desktop and iOS** with **strict zero-regression CI (`maxDrop = 0`)**:

- **Part 1 — CI Regression Gate (`PASS / FAIL`):** 8 deterministic suites per app covering Far-Field DSP (6 real-room gates), STT Hygiene &amp; Anti-Hallucination (28 regression + 2 blip cases), Live Streaming Pipeline, Offline 2-Stage Refinement, Multi-Level Summarization, History/Audio/Export, Drive Sync &amp; Security, and UI/IPC/12-iPhone-Viewport/Xcode integrity.
- **Part 2 — Continuous Capability Benchmark (`0–100`):** Tracks honest headroom on hard stress tests (`acoustic_headroom`: `-15 dB` ultra-far-field, `250 ms` handoff, `200 ms` quiet replies, `120 BPM` beat immunity) and an untouched 24-case adversarial holdout (`unseen_hygiene_holdout`).
- **Part 3 — Optional Live Real-Audio AI Eval (`--live`):** Runs real Gemini end-to-end with CER, Diarization Turn-Boundary F1, Timestamp MAE, chrF 4-gram F1, and Gemini rubric/fact-checklist judges (reads `process.env.GEMINI_API_KEY` only).

```powershell
# Verify syntax, hygiene, and strict zero-regression evals for both Desktop & iOS
powershell -ExecutionPolicy Bypass -File .\scripts\pr-workflow.ps1 verify
```

Guides: [Desktop Eval Guide](apps/desktop/docs/EVAL_GUIDE.md) · [iOS Eval Guide](apps/ios/docs/EVAL_GUIDE.md) · [Google Drive Sync Setup](apps/desktop/docs/GOOGLE_DRIVE_SETUP.md) · [Contributing](CONTRIBUTING.md)

---

## License

Licensed under the **[Business Source License 1.1 (`BUSL-1.1`)](LICENSE)** — free for **personal, individual non-commercial use** and non-production development, testing, and evaluation.

- **Commercial / B2B production use**, paid redistribution (including commercial app stores/marketplaces), or offering Polyglot Live as a hosted/commercial service requires a separate **[Commercial License](COMMERCIAL_LICENSE.md)**.
- **Open-source conversion:** Each release automatically converts to **Apache License 2.0 (`Apache-2.0`)** on **2030-12-25** (or 4 years from its first public distribution under BSL 1.1, whichever comes first).
