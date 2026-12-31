<div align="center">
  <img src="docs/media/hero-banner.svg" width="100%" alt="Polyglot Live — Real-time multilingual captions, +21.6 dB far-field room capture, offline diarized audio recovery, and 3-level AI summaries on Windows and iOS" />

  <br /><br />

  <p>
    <a href="https://truongkhang.github.io/polyglot-live/">
      <img src="https://img.shields.io/badge/Try%20Live%20PWA-Zero%20Install-234f42?style=for-the-badge&amp;logo=safari&amp;logoColor=d9e8ab" alt="Try Live Web / iPhone PWA" />
    </a>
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
    <a href="#product-tour">Product Tour</a> ·
    <a href="#how-it-compares">Compare</a> ·
    <a href="#how-it-works">Architecture</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="#speech-to-text-providers">STT Engines</a> ·
    <a href="#engineering--quality-bar">Quality &amp; Eval</a> ·
    <a href="#license">License</a>
  </p>
</div>

---

## Stop paying monthly for meeting bots that miss half the room.

Most real-time translation apps fail in real conversations: they break speech into choppy 3-word boxes, hallucinate foreign subtitles during silence, lose quiet speakers across the conference table, and route private audio through third-party subscription servers.

**Polyglot Live** fixes all four — on **Windows Desktop (`apps/desktop`)**, **native iPhone 13–17 (`apps/ios`)**, and as a **zero-install Safari/Web PWA**. Bring one free [Google AI Studio](https://aistudio.google.com/apikey) key and get **editorial bilingual paragraphs**, **+21.6 dB far-field room capture**, **2-stage diarized offline recovery from saved WAV audio**, and **Brief / Standard / Detailed AI summaries** — with **zero middleman servers**.

---

## Product Tour

### Live Bilingual Paragraphs &amp; Far-Field Room Capture (Windows)
Side-by-side multi-sentence paragraphs instead of flickering chunk boxes. **`LocalAgreement-2`** locks stable prefixes, rolling context refines phrasing (marked **`Refined`**), technical code-switching (`S3 catalog`, `API v1.2`, `p95 latency`) stays intact, and **Room / Far-field** DSP boosts distant voices across the table.

![Polyglot Live Windows Desktop — Live Korean to English bilingual paragraphs with Far-field boost active](docs/media/desktop-live-captions.png)

### Saved WAV Audio, 2-Stage Offline Refinement &amp; 3-Level Summaries
Every session saves clean, un-boosted **raw WAV audio** locally. Hit **End** for instant cached **Brief / Standard / Detailed** summaries with timestamped topic breakdowns — or click **Improve script from audio** to run a 2-stage verbatim diarized transcript + full-context translation pass (with 1-click **Restore original** safety).

![Polyglot Live Windows Desktop — Conversation Summary with Saved Audio player, Refined from Audio badge, and 3-level summary tabs](docs/media/desktop-summary-refine.png)

### Pocket Conference-Room Interpreter (iPhone 13–17 &amp; Web PWA)
Built on the exact same pure-JS DSP and bilingual UI core — paired with native Swift **`AVAudioSession`** far-field mic tuning, **iOS Keychain / WebCrypto AES-GCM-256** key storage, native Share Sheet export, and a **zero-expiry Safari PWA** fallback (no $99 Apple Developer account required).

![Polyglot Live on iPhone 16 Pro — Live Room Captions and Saved WAV 3-Level Summary](docs/media/iphone-mobile-views.png)

---

## Why Polyglot Live?

| Capability | What It Delivers |
| --- | --- |
| **Smooth Paragraph-First Live Translation** | Editorial bilingual paragraphs with **`LocalAgreement-2`** prefix stabilization, rolling context refinement, and smart auto-scroll that pauses cleanly whenever you scroll up (**Jump to latest ↓**). |
| **Hears Across the Room (Far-Field DSP)** | Zero-dependency pure-JS **256-pt STFT Wiener denoiser**, spectral-flatness VAD, and **Voice-Aware Adaptive AGC** (up to **+21.6 dB** lift with a `tanh` soft limiter and minimum-statistics noise un-latch). Switch between **Voice focus**, **Room / Far-field**, and **Raw dialogue**. |
| **Source-Locked Hygiene (No Foreign Bleed)** | Source-locked streaming ASR paired with multi-layer anti-hallucination and non-speech/music filters prevents random subtitle drift during silence, HVAC hum, clicks, or background audio. |
| **Studio-Grade Offline Recovery from Saved Audio** | Parallel clean pre-AGC WAV recording powers **Improve script from audio**: `55s` overlapping chunks (`4s` seam overlap + auto sparse-chunk retry), strict speaker-turn diarization, full-context batch translation, and 1-click **Restore original**. |
| **Multi-Level AI Summaries** | Instant cached switching between **Brief**, **Standard**, and **Detailed** summaries with hierarchical map-reduce chunking (up to **160,000 characters**), timestamped topic breakdowns, action items, open questions, and Markdown copy. |
| **Sticky Model Health Failover** | Shared **`ModelHealthTracker`** automatically cools down rate-limited or timing-out models across live captions, offline batches, and summaries — keeping long sessions responsive without repeated hangs. |
| **Privacy-First BYOK + Personal Google Drive Sync** | Direct device-to-API calls — your audio never touches a middleman server. Keys are encrypted with **Windows DPAPI** on Desktop and **iOS Keychain / AES-GCM-256** on iPhone. Optional **PKCE Google Drive sync** keeps transcripts and on-demand audio inside **your own** Drive folder (`My Drive / Polyglot Live/`). |

---

## Built for Real-World Rooms &amp; Workflows

- **Multilingual Engineering &amp; Product Standups** — Follow Korean, Japanese, Vietnamese, or Chinese engineering meetings in English (or any of 34 languages) while preserving acronyms, version numbers, and English code-switching.
- **Lectures, Conferences &amp; Town Halls** — Sit rows back with **Room / Far-field** boost, switch to **Presentation view** for large single-column captions, and export clean **TXT**, **SRT**, or **JSON** notes.
- **Confidential Client &amp; Field Interviews** — Keep NDA conversations strictly on your device and your own API keys, with zero third-party cloud bots joining the call or storing transcripts.
- **Teams &amp; B2B Commercial Deployments** — Open-core **BSL-1.1** codebase with clean shared ESM packages (`packages/core`, `packages/eval`) ready for commercial licensing via [COMMERCIAL_LICENSE.md](COMMERCIAL_LICENSE.md).

---

## How It Compares

| | **Polyglot Live** | Cloud Meeting Bots (Otter / Fireflies / etc.) | Basic Live Caption Apps |
| --- | :---: | :---: | :---: |
| **Software cost** | **$0** (personal BYOK; free Gemini tier) | $10–$30+ / user / month | Often freemium / paywalled |
| **Audio privacy** | **Direct device → API** (no middleman) | Uploaded to vendor cloud | Varies; often vendor-stored |
| **Works in-person across the room** | **Yes** (+21.6 dB STFT Wiener + AGC) | Call-link bots only | Struggles past ~1 m |
| **Readable bilingual paragraphs** | **Yes** (`LocalAgreement-2` + polish) | Post-call only | Choppy 1-line boxes |
| **Post-call raw audio re-transcription** | **Yes** (2-stage diarized + restore) | Limited / upsell tier | No |
| **3-level summaries (Brief / Std / Detailed)** | **Yes** (cached, up to 160k chars) | Usually 1 fixed template | No |
| **Windows + iPhone + Zero-Install PWA** | **Yes** (one shared monorepo) | Web / mobile wrapper | Single platform |

---

## How It Works

A **dual-tap audio pipeline** feeds low-latency room-boosted audio to real-time captions while simultaneously saving un-boosted raw WAV audio for studio-grade offline recovery:

```mermaid
flowchart LR
  Mic["Microphone (Windows / iOS / Web)"] --> Tap["AudioWorklet Dual Tap"]
  Tap --> DSP["STFT Wiener + Far-Field AGC (+21.6 dB)"]
  Tap --> Raw["Clean Pre-AGC Raw WAV"]
  DSP --> LiveASR["Live Streaming ASR (6 Providers)"]
  LiveASR --> Trans["LocalAgreement-2 Paragraph Translator"]
  Trans --> UI["Bilingual Paragraphs + Presentation View"]
  Raw --> Store["Local Encrypted History + WAV Store"]
  Store --> Offline["2-Stage Offline Diarized Recovery"]
  Offline --> Sum["3-Level AI Summaries (Brief / Std / Detailed)"]
  Store --> Drive["Optional PKCE Google Drive Sync (Your Drive)"]
```

---

## Quick Start

### 1. Instant Web &amp; iPhone Safari PWA (Zero Install)
Open **[https://truongkhang.github.io/polyglot-live/](https://truongkhang.github.io/polyglot-live/)** in Safari, Chrome, or Edge.
- On **iPhone**, tap **Share → Add to Home Screen** for a full-screen, zero-expiry app.
- Paste your free [Google AI Studio](https://aistudio.google.com/apikey) Gemini API key into **Connect your APIs** (stored encrypted on-device) and tap **Start listening**.

### 2. Windows 10/11 Desktop App (`apps/desktop`)
```powershell
pnpm install
node node_modules/electron/install.js
pnpm --dir apps/desktop start    # Launch app
pnpm --dir apps/desktop dist     # Build Windows NSIS installer (.exe)
```
- **Shortcuts:** `Ctrl+P` / `Ctrl+Enter` to Start or Pause (auto-flushes buffered speech), **End** to save history &amp; generate your **Brief / Standard / Detailed** summary.

### 3. Native iPhone 13–17 App (`apps/ios`, iOS 15+ — no $99 Apple Developer account)
1. **macOS + Xcode (Recommended):** Run `cd apps/ios && npm install --no-save @capacitor/core@7 @capacitor/cli@7 @capacitor/ios@7 && npx cap sync ios`, open `apps/ios/ios/App/App.xcodeproj`, pick your free Personal Team, and press **Play (▶)**. See [apps/ios/docs/HANDOFF.md](apps/ios/docs/HANDOFF.md).
2. **Windows + Unsigned `.ipa` (Sideloadly / AltStore / SideStore):** Download `PolyglotLive-unsigned.ipa` from the **[Build Polyglot Live iOS IPA](https://github.com/TruongKhang/polyglot-live/actions/workflows/build-ios-ipa.yml)** workflow. See [apps/ios/docs/INSTALL_WINDOWS_TO_IPHONE.md](apps/ios/docs/INSTALL_WINDOWS_TO_IPHONE.md).

---

## Speech-to-Text Providers

Bring your own key (**BYOK**) — start free with a single [Google AI Studio](https://aistudio.google.com/apikey) Gemini key, or swap engines anytime:

| Provider | Best For | Tier / Cost | Highlights |
| --- | --- | --- | --- |
| **Gemini Live Streaming** *(Default)* | Best accuracy &amp; source-locked meetings | Free tier · 1 key | Real-time `gemini-transcribe-live-1` WebSocket + Gemini SSE translation + sticky failover |
| **Gemini Live Translate** *(Experimental)* | Single-hop auto-detect speech-to-translation | Free tier · 1 key | `gemini-4-live-translate` direct audio-to-target translation; cascades cleanly on fallback |
| **Gemini Audio** | Pause-based single-call reliability | Free tier · 1 key | Adaptive local VAD + single-pass transcription &amp; translation |
| **Groq Whisper** | Fast open-weight Whisper transcription | Free daily tier | `whisper-large-v3-turbo` with local VAD and `no_speech_prob` filtering |
| **Deepgram Nova-3** | Sub-second streaming &amp; speaker labels | $200 free credit | Low-latency WebSocket streaming; select source language explicitly for Korean |
| **Soniox Real-Time** | Unified multilingual code-switching | Paid API | `stt-rt-v6` unified STT + translation with diarization |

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
├── docs/media/         # Hero banner, high-DPI product screenshots & GitHub social preview
├── scripts/            # sync-shared.mjs, check-packages.mjs, ci-hygiene.mjs, pr-workflow.{ps1,sh}
├── .github/workflows/  # eval.yml, build-ios-ipa.yml, deploy-pwa-pages.yml, live-eval.yml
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
- **Part 3 — Optional Live Real-Audio AI Eval (`--live`):** Runs real Gemini end-to-end (with worklet-in-the-loop `--with-worklet`) scoring **Live &amp; Offline STT Completeness** (content recall, deletion %, turn coverage), **Translation E2E &amp; Isolated** (term recall, chrF, code-switching, LLM judge), **Diarization Turn F1**, **Timestamp MAE**, and **3-level Summary Fact Recall**. Runs via GitHub Actions **`Live STT & Translation Eval (Optional)`** using encrypted `GEMINI_API_KEY` secret.

```powershell
# Verify syntax, sync drift, hygiene, and strict zero-regression evals for both Desktop & iOS
powershell -ExecutionPolicy Bypass -File .\scripts\pr-workflow.ps1 verify
```

Guides: [Desktop Eval Guide](apps/desktop/docs/EVAL_GUIDE.md) · [iOS Eval Guide](apps/ios/docs/EVAL_GUIDE.md) · [Google Drive Sync Setup](apps/desktop/docs/GOOGLE_DRIVE_SETUP.md) · [Contributing](CONTRIBUTING.md)

---

## License

Licensed under the **[Business Source License 1.1 (`BUSL-1.1`)](LICENSE)** — free for **personal, individual non-commercial use** and non-production development, testing, and evaluation.

- **Commercial / B2B production use**, paid redistribution (including commercial app stores/marketplaces), or offering Polyglot Live as a hosted/commercial service requires a separate **[Commercial License](COMMERCIAL_LICENSE.md)**.
- **Open-source conversion:** Each release automatically converts to **Apache License 2.0 (`Apache-2.0`)** on **2030-12-25** (or 4 years from its first public distribution under BSL 1.1, whichever comes first).

---

<div align="center">
  <strong>Find Polyglot Live useful?</strong> Give the repo a ⭐ — it helps others discover private, BYOK real-time translation!
</div>
